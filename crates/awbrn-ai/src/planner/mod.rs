//! A turn planner that chooses whole own turns, not single orders.
//!
//! The greedy policy ([`PlannerConfig::baseline`]) scores one legal order,
//! plays it, and scores again. It does not compare complete turns. The planner
//! does:
//!
//! 1. It plays the Hard turn in a simulation. This is the seed plan, and the
//!    planner can always fall back to it.
//! 2. Generators propose other complete turns. Each one fixes some orders
//!    first, and the Hard policy then plays the rest of the turn.
//!    - Kill plans come from the combat solver ([`combat`]).
//!    - Safety plans keep a unit back when the seed plan leaves it where
//!      focused enemy fire can destroy it.
//!    - Block plans put a unit on one of our properties that an enemy
//!      capturer can reach.
//!    - Reroute plans give a different order to a unit that the seed plan
//!      leaves exposed to enemy fire. The planner plays each legal order of
//!      that unit alone, ends the turn, and scores the result with the reply
//!      estimate. The best orders become plans.
//!    - With the power policy ([`crate::agents::Weights::power_policy`]),
//!      the seed plan uses a commander power first, and power plans put it
//!      after the attacks, after the unit orders and after the builds
//!      ([`TurnPlanner::placements`]).
//!    - With [`PlannerConfig::march`], a capture that wins at once is played
//!      first, and a plan over many turns prepares a decisive capture with a
//!      commander power ([`march`]).
//!    - With [`PlannerConfig::silos`], silo plans fire a missile silo or walk
//!      to one ([`silo`]).
//! 3. Each complete turn gets a score: the position value from
//!    [`crate::eval`] at the start of the enemy turn, less a fast estimate of
//!    the enemy reply ([`reply`]). From the end of each of the best plans, the
//!    Hard policy then plays more turns of both sides, and the position at the
//!    end decides ([`RolloutConfig`]). A plan can enter this check with a score
//!    below the seed plan when it is inside the reply window, because the fast
//!    estimate does not see how the enemy reply changes the board.
//!    With [`PlannerConfig::duel`], in a match of two seats, turns sampled
//!    from the greedy policy join the lines, and a race of the lines takes the
//!    place of this check ([`SearchConfig`]).
//! 4. The agent plays the best turn one order at a time. Before each order it
//!    compares the observed position with the predicted one. A combat roll or
//!    a fog reveal changes the position, and the agent then plans again from
//!    the new position.
//!
//! Simulation uses the middle of each luck range, so a plan is deterministic.

mod combat;
mod contest;
mod ferry;
mod march;
mod position;
mod reply;
mod search;
mod silo;
mod turn;

use std::collections::BTreeMap;
use std::sync::Arc;

use awvm::commander::Domain;
use awvm::random::{Entropy, Luck, RandomError};
use awvm::ruleset::WeatherKind;
use awvm::semantic::{CellIdx, Location, Match, Observation, PlayerIdx, Settings, State, UnitId};
use awvm::session::{LegalScope, LegalVisitor, Order, OrderKind, OrderMask, Session, TargetKind};
use awvm::transition::Command;

use crate::agent::{Agent, NodeBudget, Play};
use crate::agents::GreedyAgent;
use crate::agents::greedy::DecisionMemo;
use crate::agents::move_policy2::{LogEntry, TurnLog};
use crate::baseline::BaselineConfig;
use crate::eval::{EvalWeights, Evaluator};
use crate::fog::{FogEstimate, FogMemory};
use crate::rng::Rng;

#[cfg(test)]
use ferry::ferry_plays;
use ferry::ferry_plays_with;
pub use reply::{PropertyValues, ReplyEstimate};
pub use search::{Duel, SearchConfig};
pub use turn::Playout;
use turn::play_turn;

use crate::position_value::ValueModel;
use crate::replay_score::{ReplayReader, ReplayScore};

/// Everything that decides how the planner plays.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct PlannerConfig {
    /// A stable name for match records.
    pub identifier: &'static str,
    /// The greedy policy that makes the seed plan and fills each turn.
    pub baseline: BaselineConfig,
    /// The position value weights.
    pub eval_weights: EvalWeights,
    /// The values of the reply estimate.
    #[serde(skip)]
    pub property_values: PropertyValues,
    /// How much of the reply estimate the score subtracts.
    pub reply_weight: f64,
    /// The largest number of kill plans for one decision.
    pub kill_plans: usize,
    /// The largest number of safety plans for one decision.
    pub safety_plans: usize,
    /// The largest number of block plans for one decision.
    pub block_plans: usize,
    /// The largest number of plans for one turn, counting each replan.
    pub plans_per_turn: u32,
    /// The threshold for simulated greedy decisions in one own turn.
    ///
    /// Each greedy decision in a candidate turn and each order of a simulated
    /// reply is one decision. When the turn has used this number, the planner
    /// starts no new candidate, and the agent plays Hard for the rest of the
    /// turn. A simulation that has started finishes and can exceed the threshold,
    /// as can the last turns of a race ([`TurnPlanner::race`]).
    /// Each combat search phase has a separate bound of 20,000 nodes.
    /// The threshold counts work and not time, so a turn is the same on every
    /// host. A Worker does not advance its clock during computation, so a
    /// wall-clock limit cannot stop a turn there.
    pub turn_work: Option<u64>,
    /// The score margin an alternative must have over the seed plan.
    pub seed_margin: f64,
    /// The largest number of exposed units that get reroute plans in one
    /// decision.
    #[serde(skip_serializing_if = "is_zero")]
    pub reroute_units: usize,
    /// The largest number of reroute plans for one exposed unit.
    #[serde(skip_serializing_if = "is_zero")]
    pub reroute_orders: usize,
    /// How far below the seed score an alternative can be and still enter the
    /// check of the best lines, in funds. When the check does not run, an
    /// alternative must be better than the seed plan.
    #[serde(skip_serializing_if = "is_zero_funds")]
    pub reply_window: f64,
    /// The score of active duels without fog, fitted to human replays.
    ///
    /// It replaces [`PlannerConfig::eval_weights`] at every
    /// search leaf and reroute screen of such a game. Terminal positions and
    /// other games keep the stock score.
    pub replay_score: ReplayScore,
    /// Whether the agent remembers the enemy in fog ([`crate::fog`]), in a
    /// match of two seats.
    ///
    /// The Hard policy of each own turn, simulated or played, then reads the
    /// threat of enemy positions known in this turn. The planner models
    /// hidden captures, remembers property owners, keeps its plan when a
    /// unit goes out of sight as predicted, and gives each enemy a unit out
    /// of sight ([`FogMemory::add_reserve`]). A game without fog does not
    /// change, nor does one with more seats, where the memory showed no
    /// gain. A host that builds the agent again for each turn keeps the
    /// memory for one turn only.
    #[serde(skip_serializing_if = "is_false")]
    pub fog_memory: bool,
    /// Whether spare capturers go by transport to properties that they cannot
    /// reach on foot ([`ferry`]).
    ///
    /// The ferry plays come before the plays of the plan generators in the
    /// seed plan, and in each other own line except as follows. On a swing
    /// turn of the march plan, the power and its captures come before the
    /// ferry plays. The line of a capture that wins at once has no ferry
    /// plays. A plan generator that gives an order to a unit of a ferry play,
    /// or to the transport that a ferry play loads, keeps that unit: the ferry
    /// play is left out of that plan ([`alternative_plays`]).
    #[serde(skip_serializing_if = "is_false")]
    pub ferry: bool,
    /// Whether the planner plays and prepares decisive captures, and reads
    /// the decisive captures of the enemy powers ([`march`]).
    ///
    /// When true:
    ///
    /// - When the seed plan does not win and a power of the seat lets a
    ///   capturer take a whole property in one capture, the planner looks for
    ///   a capture that wins in this turn, with no power and with each legal
    ///   power. If it finds one, it plays it. The rollouts do the same
    ///   for the enemy when it has such a power.
    /// - When a power of the seat lets a capturer take a whole property in
    ///   one capture, a plan over many turns holds the other powers and
    ///   steers one or two capturers near the enemy headquarters.
    /// - The swing rule ([`march::swing_turn`]): when the meter can pay for
    ///   the power and the properties that it takes in this turn, less those
    ///   taken without it, are worth at least 6% of the map's properties, the
    ///   power comes first in every line. An enemy property counts 1 and a
    ///   neutral property counts 0.5. When a capturer of the headquarters
    ///   plan is two turns or less from its staging tile, the power waits for
    ///   it unless the swing is 12% or more. When the meter pays within six
    ///   turns and the swing is large enough now, the other power is held.
    /// - The reply estimate reads the enemy captures of our properties that
    ///   an affordable enemy power of that kind makes possible.
    ///
    /// The moves that steer capturers come after the ferry plays in the seed
    /// plan and in the other own lines. A plan generator that gives an order
    /// to a steered capturer keeps that unit: the move is left out of that
    /// plan. The power and the captures of a swing turn stay in every
    /// alternative line ([`alternative_plays`]). The line of a capture that
    /// wins at once has no opening plays.
    ///
    /// A commander with no such power, against an enemy with no such power,
    /// plays as before.
    #[serde(skip_serializing_if = "is_false")]
    pub march: bool,
    /// Whether the planner fills in the capture points of properties that
    /// fog hides from its view.
    ///
    /// In fog, the position that the planner builds from its view has no
    /// capture points on a property out of sight, and the engine refuses a
    /// capture there. A simulated turn that captures such a property then
    /// fails: when the seed plan fails, the plan fails and the greedy policy
    /// plays the decision alone, and a simulated enemy reply that fails
    /// drops its line from the check. With this switch, such a
    /// property has the points of an untouched property in the position of
    /// the planner, before it plans and before it compares the view with
    /// the plan. A game without fog does not change.
    #[serde(skip_serializing_if = "is_false")]
    pub fog_repair: bool,
    /// Whether the simulated enemy reply follows a line that ends with an
    /// explicit end of the turn.
    ///
    /// The rollout check applies a second end of the turn after a line whose
    /// last play is the end of the turn, and that second end passes the
    /// enemy turn: the simulated enemy does nothing. The greedy policy plays
    /// such an end of the turn on the last two days of a game with a day
    /// limit when it saves its funds. With this switch, the check
    /// plays the enemy turn after every line. Use it with a greedy policy
    /// that plays the last two days ([`crate::agents::Weights::play_last_days`]).
    #[serde(skip_serializing_if = "is_false")]
    pub last_days: bool,
    /// Whether the planner contests the captures of decisive properties
    /// ([`contest`]).
    ///
    /// When true:
    ///
    /// - The reply estimate gives each decisive property its share of the
    ///   headquarters value, counts a capture that starts and completes with
    ///   the next capture at [`contest::TWO_TURN_SHARE`] or more, and does
    ///   not count a blocker that focused fire destroys
    ///   ([`reply::ReplyOptions::contest`]).
    /// - After the simulated enemy reply, the value also subtracts the loss
    ///   of a decisive property that our attacks cannot stop in time
    ///   ([`contest::danger`]).
    /// - The planner adds plans that attack a capturer, block with a unit
    ///   that is hard to destroy, attack from the decisive tile, or move
    ///   nearer to it ([`contest::plays`]).
    #[serde(skip_serializing_if = "is_false")]
    pub contest: bool,
    /// Whether the reply estimate reads the decisive powers of the enemy
    /// before the meter is full, and sees through a blocker that focused
    /// fire destroys ([`reply::ReplyOptions::march_guard`]). Only with
    /// [`PlannerConfig::march`].
    #[serde(skip_serializing_if = "is_false")]
    pub march_guard: bool,
    /// Whether the check of the lines values our capture of an enemy decisive
    /// property that completes in our next turn ([`contest::run_bonus`]).
    #[serde(skip_serializing_if = "is_false")]
    pub run: bool,
    /// The check of the best lines.
    pub rollout: RolloutConfig,
    /// Whether a game of more than two live seats models every seat that
    /// moves before our next turn. Two live seats play as without it.
    #[serde(skip_serializing_if = "is_false")]
    pub rounds: bool,
    /// Whether plans fire missile silos and walk to them, and rollout turns
    /// of both sides fire them ([`silo`]).
    #[serde(skip_serializing_if = "is_false")]
    pub silos: bool,
    /// What changes in a match of two seats. Other matches play without it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duel: Option<Duel>,
}

/// A check of the best lines that plays more turns after each line.
///
/// The seed plan and the best [`RolloutConfig::top`] other lines by score
/// enter. From the end of each line, the greedy policy of the planner plays
/// [`RolloutConfig::turns`] whole turns, alternating sides: the enemy, then
/// the own side, then the enemy. The position after the last turn is scored
/// with the leaf score and the contest terms
/// ([`TurnPlanner::contest_value`]), and the line with the best value wins.
/// With two turns or more, when that position is at the start of an enemy
/// turn, the score subtracts the reply estimate, as the score of a line does.
///
/// The check reads only the position that the planner plans on: in fog, the
/// observed position of the planning seat. Simulation uses mean luck, and the
/// greedy policy takes the order with the highest utility, so each line has
/// one rollout. The rollouts do not spend the node budget;
/// [`RolloutConfig::top`] bounds them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct RolloutConfig {
    /// The whole turns played after the own turn of a line. One is the
    /// enemy reply only, two add an own turn, three add another enemy turn.
    pub turns: u8,
    /// The number of best lines other than the seed plan that get rollouts.
    pub top: usize,
    /// Whether each rollout turn plays the opening plays of the planner for
    /// its side before the greedy policy: a capture that wins at once, the
    /// power and the captures of a swing turn, the ferry plays and the moves
    /// of the march plan, with the powers that the march plan holds.
    pub openings: bool,
}

impl RolloutConfig {
    /// The rollout of `planner-v8`: the enemy reply after the seed and the 16
    /// best lines.
    pub const REPLY: Self = Self {
        turns: 1,
        top: 16,
        openings: false,
    };

    /// The rollout of `planner-v9`: three turns after each line, the seed
    /// and the 16 best lines, with the opening plays.
    pub const THREE_TURNS: Self = Self {
        turns: 3,
        top: 16,
        openings: true,
    };
}

// The fields that later configurations add are left out of the fingerprint
// when they are zero, so the fingerprints of the earlier configurations do not
// change.
#[allow(clippy::trivially_copy_pass_by_ref)]
const fn is_zero(value: &usize) -> bool {
    *value == 0
}

#[allow(clippy::trivially_copy_pass_by_ref)]
const fn is_false(value: &bool) -> bool {
    !*value
}

#[allow(clippy::trivially_copy_pass_by_ref)]
const fn is_zero_count(value: &u64) -> bool {
    *value == 0
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero_funds(value: &f64) -> bool {
    *value == 0.0
}

impl PlannerConfig {
    /// What the seated planners share. No profile seats it.
    ///
    /// - The greedy policy of the seed plan, the fallback and the simulated
    ///   replies uses [`crate::profile::V8_GREEDY_CONFIG`]: the build model
    ///   and its range term, the commander effects, the power policy and the
    ///   firing positions of indirect units.
    /// - The position score of a duel without fog is fitted to human replays.
    /// - The ferry ([`PlannerConfig::ferry`]).
    /// - The march plan ([`PlannerConfig::march`]).
    ///
    /// A power that the march plan holds gets no plan at a later
    /// position, and on a swing turn the power stays first. Use a node budget
    /// of 256, which no plan reaches.
    pub(crate) const V8: Self = Self {
        identifier: "planner-v8",
        baseline: crate::profile::V8_GREEDY_CONFIG,
        eval_weights: EvalWeights {
            exposure: 0.0,
            front: 0.25,
            ..EvalWeights::STANDARD
        },
        property_values: PropertyValues::STANDARD,
        reply_weight: 1.0,
        kill_plans: 24,
        safety_plans: 12,
        block_plans: 12,
        plans_per_turn: 48,
        turn_work: None,
        seed_margin: 0.0,
        reroute_units: 12,
        reroute_orders: 12,
        reply_window: 20_000.0,
        replay_score: ReplayScore::CUP_3_4,
        fog_memory: false,
        ferry: true,
        march: true,
        fog_repair: false,
        last_days: false,
        contest: false,
        march_guard: false,
        run: false,
        rollout: RolloutConfig::REPLY,
        rounds: false,
        silos: false,
        duel: None,
    };

    /// planner-v8 with the move model fitted to human unit orders at
    /// strength 0.5 in its greedy policy
    /// ([`crate::profile::V8_MOVE_GREEDY_CONFIG`]). The greedy policy with
    /// the model plays the seed plan, completes the other own lines, makes
    /// the fallback and plays the simulated replies. In fog games, the
    /// greedy policy uses the fog model with the known map.
    ///
    /// A turn has the work threshold [`TURN_WORK_V8_MOVE`].
    pub const V8_MOVE: Self = Self {
        identifier: "planner-v8-move",
        turn_work: Some(TURN_WORK_V8_MOVE),
        baseline: crate::profile::V8_MOVE_GREEDY_CONFIG,
        ..Self::V8
    };

    /// planner-v8 with these additions:
    ///
    /// - The greedy policy [`crate::profile::V9_GREEDY_CONFIG`]: the tree
    ///   models, which choose which unit acts next and its order
    ///   ([`crate::agents::Weights::move2`]), on the scoring of
    ///   planner-v8 that plays the last two days and, on a map with no
    ///   headquarters, gives every lab, of any owner, the headquarters
    ///   weights ([`crate::agents::Weights::decisive_labs`]). Each simulated
    ///   line, reply and rollout turn keeps its own turn so far.
    /// - The contest of decisive captures: [`PlannerConfig::fog_repair`],
    ///   [`PlannerConfig::last_days`], [`PlannerConfig::contest`],
    ///   [`PlannerConfig::march_guard`] and [`PlannerConfig::run`].
    /// - Rollouts of three turns ([`RolloutConfig::THREE_TURNS`]).
    /// - The fog memory with two seats ([`PlannerConfig::fog_memory`]).
    /// - Missile silos ([`PlannerConfig::silos`]).
    /// - The work threshold [`TURN_WORK_V9`].
    ///
    /// Use a node budget of 256. The rollouts do not spend it, and a turn
    /// takes several times as long as a turn of planner-v8-move.
    pub const V9: Self = Self {
        identifier: "planner-v9",
        turn_work: Some(TURN_WORK_V9),
        baseline: crate::profile::V9_GREEDY_CONFIG,
        fog_repair: true,
        last_days: true,
        contest: true,
        march_guard: true,
        run: true,
        rollout: RolloutConfig::THREE_TURNS,
        fog_memory: true,
        silos: true,
        ..Self::V8
    };

    /// planner-v9 with these changes in a match of two seats. Other matches
    /// play as planner-v9.
    ///
    /// - Lines sampled from the greedy policy, the rest of the last plan as a
    ///   line, fewer kill and reroute plans, and a race of the lines in place
    ///   of the rollout check ([`SearchConfig`]).
    /// - The best line improves in one area at a time
    ///   ([`SearchConfig::refine`]), and one plan uses at most half of the work
    ///   left in the turn.
    /// - The fitted value of a position ([`Duel::value`]).
    /// - A plan goes on after a luck roll that changes no more than one shown
    ///   health point ([`SearchConfig::keep_within`]), and, without fog, after a
    ///   build or a kill, which rename the enemy units in the view.
    pub const V10: Self = Self {
        identifier: "planner-v10",
        duel: Some(Duel {
            search: SearchConfig {
                kill_plans: 3,
                reroutes: 3,
                samples: 8,
                noise: 0.4,
                lines: 12,
                finalists: 3,
                turns: 3,
                keep_within: 10,
                refine: 50,
            },
            value: ValueModel::Fitted,
        }),
        ..Self::V9
    };

    /// planner-v9 that models every seat of a round in games of more than
    /// two live seats. The same as planner-v9 with two.
    pub const V9_NSEAT: Self = Self {
        identifier: "planner-v9-nseat",
        baseline: crate::profile::V9_TEAMS_GREEDY_CONFIG,
        rounds: true,
        ..Self::V9
    };

    /// The reader of the replay score. The position value is fitted to the
    /// readings of that of planner-v10.
    pub fn reader(&self) -> ReplayReader {
        ReplayReader::new(self.replay_score, self.baseline.weights.commander_effects)
    }

    /// [`PlannerConfig::duel`] of a match with `seats` seats.
    fn duel(&self, seats: usize) -> Option<Duel> {
        self.duel.filter(|_| seats == 2)
    }

    /// Whether a match with these settings and seats uses the fog memory.
    const fn remembers(&self, settings: &Settings, seats: usize) -> bool {
        self.fog_memory && settings.fog && seats <= 2
    }

    /// Return a stable fingerprint of all configuration values.
    pub fn fingerprint(&self) -> String {
        let bytes = serde_json::to_vec(&(self, self.property_values_key()))
            .expect("planner configuration serializes");
        format!("{:016x}", crate::fingerprint::fnv1a(&bytes))
    }

    fn property_values_key(&self) -> [f64; 4] {
        let values = self.property_values;
        [
            values.income,
            values.production,
            values.headquarters,
            values.capture_share,
        ]
    }
}

/// The work threshold of [`PlannerConfig::V8_MOVE`], in simulated greedy
/// decisions and reroute screens.
///
/// It keeps the longest turns of maps for five and six seats below 5 seconds
/// in Wasm, where one decision takes up to 0.22 ms. Games of two seats rarely
/// reach it.
pub const TURN_WORK_V8_MOVE: u64 = 20_000;

/// The work threshold of [`PlannerConfig::V9`], in simulated greedy decisions
/// and reroute screens.
///
/// It keeps the longest turns of maps for five and six seats near 10 seconds
/// in Wasm, where one decision of such a turn takes 0.4 to 0.7 ms, and up to
/// 1.2 ms in fog.
pub const TURN_WORK_V9: u64 = 8_000;

/// Which generator made a plan.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "kebab-case")]
pub enum Generator {
    Seed,
    Kill,
    Safety,
    Block,
    Reroute,
    Power,
    /// A capture that wins the game in this turn ([`march::win_now`]).
    March,
    /// A play that contests a decisive capture ([`contest::plays`]).
    Contest,
    /// A silo strike or a move toward a silo ([`silo`]).
    Silo,
    /// The seed policy with noise ([`SearchConfig::samples`]).
    Sample,
    /// The rest of the last plan of the turn.
    Carry,
    /// The best line with other orders in one area ([`SearchConfig::refine`]).
    Refine,
}

/// Counters for one agent over a match.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PlannerStats {
    /// Plans built, counting each replan.
    pub plans: u64,
    /// Position evaluations, including simulated replies.
    pub evaluations: u64,
    /// Complete candidate turns scored.
    pub candidates: u64,
    /// The plans that each generator won.
    #[serde(default)]
    pub chosen: BTreeMap<Generator, u64>,
    /// Plans in which the march plan of [`march::prepare`] was live.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub march_live: u64,
    /// Plans in which the swing rule held the other powers.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub swing_live: u64,
    /// Plans in which the swing rule used the decisive power.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub swing_fired: u64,
    /// The sum over these plans of the properties that the rule expected
    /// to take.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub swing_expected: u64,
    /// Decisions where the observed position differed from the prediction.
    pub mismatches: u64,
    /// Decisions that the Hard policy made after the plan or work limit.
    pub fallbacks: u64,
    /// Rejected plays.
    pub rejections: u64,
    /// Simulated greedy decisions.
    pub work: u64,
    /// The most simulated greedy decisions in one own turn.
    pub max_turn_work: u64,
    /// Plans with a rollout check or a race.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub rollout_checks: u64,
    /// Rollouts that failed: a simulated order was refused.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub rollout_failed: u64,
}

impl PlannerStats {
    /// Add the counters of `other`, for one agent of a seat that the host
    /// builds again. The most work in one turn is the larger of the two.
    pub fn add(&mut self, other: &Self) {
        let Self {
            plans,
            evaluations,
            candidates,
            chosen,
            march_live,
            swing_live,
            swing_fired,
            swing_expected,
            mismatches,
            fallbacks,
            rejections,
            work,
            max_turn_work,
            rollout_checks,
            rollout_failed,
        } = other;
        self.plans += plans;
        self.evaluations += evaluations;
        self.candidates += candidates;
        for (generator, plans) in chosen {
            *self.chosen.entry(*generator).or_default() += plans;
        }
        self.march_live += march_live;
        self.swing_live += swing_live;
        self.swing_fired += swing_fired;
        self.swing_expected += swing_expected;
        self.mismatches += mismatches;
        self.fallbacks += fallbacks;
        self.rejections += rejections;
        self.work += work;
        self.max_turn_work = self.max_turn_work.max(*max_turn_work);
        self.rollout_checks += rollout_checks;
        self.rollout_failed += rollout_failed;
    }
}

/// Luck at the middle of each range. Weather stays clear.
pub(crate) struct MeanLuck;

impl Entropy for MeanLuck {
    fn luck(&mut self, _polarity: Luck, domain: Domain) -> Result<i64, RandomError> {
        Ok(domain.minimum + (domain.maximum - domain.minimum) / 2)
    }

    fn weather(&mut self) -> Result<WeatherKind, RandomError> {
        Ok(WeatherKind::Clear)
    }
}

/// One complete simulated turn.
struct Line {
    generator: Generator,
    /// The plays before the end of the turn, in order.
    plays: Vec<Play>,
    end_state: State,
    /// The score, less [`Line::penalty`].
    score: f64,
    reply: ReplyEstimate,
    /// What the line must gain before it can win: the margin of a later
    /// power position ([`POWER_LATER_MARGIN`]), or zero.
    penalty: f64,
}

/// Another plan before it is played.
#[derive(Debug, PartialEq)]
struct Alternative {
    generator: Generator,
    /// The plays that come before those of the Hard policy.
    prefix: Vec<Play>,
    start: Start,
}

/// What comes before the prefix of an [`Alternative`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Start {
    /// The opening plays and the power of the seed plan ([`alternative_plays`]).
    Opening,
    /// Nothing: the prefix copies the seed plan, but puts its power later. The
    /// line must gain [`POWER_LATER_MARGIN`].
    LaterPower,
    /// Nothing.
    Alone,
}

impl Alternative {
    const fn new(generator: Generator, prefix: Vec<Play>) -> Self {
        Self {
            generator,
            prefix,
            start: Start::Opening,
        }
    }
}

/// Without a check of the lines, only one with a score above `better` replaces
/// the seed plan. `contenders` are sorted by score.
fn unchecked(seed: Line, contenders: Vec<Line>, better: f64) -> Line {
    let best = contenders.into_iter().next();
    best.filter(|line| line.score > better).unwrap_or(seed)
}

/// How much better than the power first a later position of the power must
/// be, in funds, with [`crate::agents::Weights::power_policy`].
///
/// The difference in the power meter term of the replay score does not
/// count: the planner removes it before it compares. A player gets no meter
/// charge while a power is active, so attacks before the power give the
/// meter some charge. With an army of 80,000 funds and 25,000 funds of
/// damage before the power, that term is approximately 1,600 funds. Without
/// it, the margin must be above the small differences that come from the
/// order of the attacks only. One infantry, 1,000 funds, is enough.
pub(crate) const POWER_LATER_MARGIN: f64 = 1_000.0;

/// The planner agent.
#[derive(Debug)]
pub struct PlannerAgent {
    config: PlannerConfig,
    seed: u64,
    fallback: GreedyAgent,
    rollout: Option<GreedyAgent>,
    observed: Option<Session>,
    evaluator: Evaluator,
    replay: ReplayReader,
    plan: Vec<Play>,
    positions: Vec<State>,
    next: usize,
    turn: Option<(awvm::semantic::PlayerId, u64)>,
    plans_this_turn: u32,
    work_this_turn: u64,
    stats: PlannerStats,
    memory: FogMemory,
    /// The estimate of the memory, and the memory version it was made from.
    fog: Option<(u64, Arc<FogEstimate>)>,
    /// The own power meter at the start of the recent own turns.
    meter: MeterLog,
    /// The powers that the last plan of this turn holds.
    hold: Option<crate::power::PowerHold>,
    /// The unit orders that this agent played in this turn, for a greedy
    /// policy that reads the turn so far ([`crate::agents::Weights::uses_turn_log`]).
    /// The order of the last decision joins the log when the host reports
    /// it accepted ([`Agent::refresh`]). An order that is refused, or that
    /// the host drops without a report, does not.
    played: TurnLog,
    played_pending: Option<LogEntry>,
    /// The rest of the plan that a surprise ended.
    carry: Vec<Play>,
}

/// The own power meter at the start of the recent own turns, for the march
/// plan.
#[derive(Clone, Debug, Default)]
struct MeterLog {
    /// The own turn of the last entry.
    turn: Option<u64>,
    /// The power uses at the last entry. A change starts a new series.
    uses: u64,
    /// The meter charge at the start of each own turn since the last power,
    /// the most recent last.
    charges: Vec<u64>,
    /// The last charge in one own turn that the log measured.
    rate: Option<f64>,
    /// The own turns in a row in which a plan held an affordable
    /// decisive power.
    held: u32,
    /// Whether a plan of the current turn held an affordable decisive
    /// power.
    holding: bool,
}

impl MeterLog {
    /// The number of entries that the rate reads.
    const WINDOW: usize = 4;

    /// Read the meter of `seat` at the start of the own turn `day`.
    fn start_turn(&mut self, state: &State, seat: PlayerIdx, day: u64) {
        if self.turn == Some(day) {
            return;
        }
        self.turn = Some(day);
        self.held = if self.holding { self.held + 1 } else { 0 };
        self.holding = false;
        let Some(co) = state
            .players
            .get(seat.get())
            .and_then(|player| player.commanders.iter().find(|co| co.active))
        else {
            return;
        };
        if co.power_uses != self.uses {
            self.uses = co.power_uses;
            self.charges.clear();
        }
        self.charges.push(co.power_charge);
        if self.charges.len() > Self::WINDOW {
            self.charges.remove(0);
        }
        if let (Some(first), Some(last)) = (self.charges.first(), self.charges.last())
            && self.charges.len() >= 2
        {
            self.rate = Some((*last as f64 - *first as f64) / (self.charges.len() - 1) as f64);
        } else if self.rate.is_none() && co.power_uses == 0 && day > 1 {
            // With no measure yet, the meter has charged since the first day.
            self.rate = Some(co.power_charge as f64 / (day - 1) as f64);
        }
    }
}

impl PlannerAgent {
    /// Build the planner with an explicit configuration.
    pub fn with_config(seed: u64, config: PlannerConfig) -> Self {
        Self {
            config,
            seed,
            fallback: config.baseline.build_greedy(seed),
            rollout: None,
            observed: None,
            evaluator: Evaluator::new(config.eval_weights),
            replay: config.reader(),
            plan: Vec::new(),
            positions: Vec::new(),
            next: 0,
            turn: None,
            plans_this_turn: 0,
            work_this_turn: 0,
            stats: PlannerStats::default(),
            memory: FogMemory::new(),
            fog: None,
            meter: MeterLog::default(),
            hold: None,
            played: TurnLog::new(),
            played_pending: None,
            carry: Vec::new(),
        }
    }

    /// Return the configuration.
    pub const fn config(&self) -> &PlannerConfig {
        &self.config
    }

    /// Return the counters for the match so far.
    pub const fn stats(&self) -> &PlannerStats {
        &self.stats
    }

    fn begin_turn(&mut self, view: &Observation) {
        let turn = (view.turn.active_player.clone(), view.turn.day);
        if self.turn.as_ref() != Some(&turn) {
            self.turn = Some(turn);
            self.plans_this_turn = 0;
            self.work_this_turn = 0;
            self.plan.clear();
            self.positions.clear();
            self.next = 0;
            self.hold = None;
            self.played.clear();
            self.played_pending = None;
            self.carry.clear();
        }
    }

    fn remembers(&self, state: &State) -> bool {
        self.config.remembers(&state.settings, state.players.len())
    }

    /// Read one view into the fog memory, when the configuration has one.
    fn remember(&mut self, view: &Observation) {
        if self.config.remembers(&view.settings, view.players.len()) {
            self.memory.update(view);
        }
    }

    /// The estimate of the fog memory for the position in `session`.
    ///
    /// The estimate is made again only after the memory changes.
    fn fog_estimate(&mut self, session: &Session) -> Option<Arc<FogEstimate>> {
        if !self.remembers(session.state()) {
            return None;
        }
        let version = self.memory.version();
        if self.fog.as_ref().is_none_or(|(made, _)| *made != version) {
            self.fog = self
                .memory
                .estimate_for_policy(session.state())
                .map(|estimate| (version, Arc::new(estimate)));
        }
        self.fog.as_ref().map(|(_, estimate)| Arc::clone(estimate))
    }

    fn may_plan(&self) -> bool {
        self.plans_this_turn < self.config.plans_per_turn
            && self
                .config
                .turn_work
                .is_none_or(|limit| self.work_this_turn < limit)
    }

    /// The position with the hidden enemy that the fog memory models, when the
    /// agent plans on one.
    fn modeled(&self, session: &Session) -> Option<Session> {
        self.remembers(session.state()).then(|| {
            let mut state = self.memory.planning_state(session.state());
            self.memory.add_reserve(&mut state);
            Session::new(state)
        })
    }

    /// Build a plan for the position in `session` and keep it.
    fn build(
        &mut self,
        session: &Session,
        budget: NodeBudget,
        fog: Option<Arc<FogEstimate>>,
    ) -> Option<()> {
        let seat = session
            .state()
            .players
            .seat(&session.state().turn.active_player)?;
        let duel = self.config.duel(session.state().players.len());
        let share = duel.map_or(1, |_| search::PLAN_SHARE);
        let work_left = self
            .config
            .turn_work
            .map(|limit| limit.saturating_sub(self.work_this_turn).div_ceil(share));
        let modeled = self.modeled(session);
        let planning = modeled.as_ref().unwrap_or(session);
        let carry = std::mem::take(&mut self.carry);
        let mut planner = TurnPlanner {
            config: &self.config,
            duel: duel.map(|duel| duel.after(self.plans_this_turn, session.state().settings.fog)),
            played: &self.played,
            rollout: self.rollout.take(),
            seed: Rng::mix(self.seed ^ u64::from(self.plans_this_turn)),
            seat,
            evaluator: &mut self.evaluator,
            replay: &mut self.replay,
            candidates: 0,
            work: 0,
            work_left,
            nodes_left: budget.get(),
            fog,
            march: MarchTurn {
                rate: self.meter.rate,
                held: self.meter.held,
                ..MarchTurn::default()
            },
            rollout_stats: RolloutStats::default(),
            decisions: DecisionMemo::default(),
            carry: &carry,
        };
        let line = planner.plan(planning);
        self.hold = planner.march.hold;
        if planner.march.live {
            self.stats.march_live += 1;
            self.meter.holding |= planner.march.holding;
        }
        self.stats.swing_live += u64::from(planner.march.swing_live);
        self.stats.swing_fired += u64::from(planner.march.swing_fired);
        self.stats.swing_expected += u64::from(planner.march.swing_expected);
        self.stats.rollout_checks += planner.rollout_stats.checks;
        self.stats.rollout_failed += planner.rollout_stats.failed;
        self.rollout = planner.rollout.take();
        self.stats.evaluations += u64::from(budget.get() - planner.nodes_left);
        self.stats.candidates += planner.candidates;
        self.stats.work += planner.work;
        self.work_this_turn += planner.work;
        self.stats.max_turn_work = self.stats.max_turn_work.max(self.work_this_turn);
        self.plans_this_turn += 1;
        self.stats.plans += 1;
        let line = line?;
        let positions = line_positions(
            planning,
            &line.plays,
            modeled.is_some(),
            self.config.fog_repair,
        )?;
        *self.stats.chosen.entry(line.generator).or_default() += 1;
        self.plan = line.plays;
        self.positions = positions;
        self.next = 0;
        Some(())
    }
}

impl PlannerAgent {
    /// Keep the rest of the plan after a small luck change
    /// ([`SearchConfig::keep_within`]), when each of its plays is still legal.
    fn keep_plan(&mut self, session: &Session) -> bool {
        let within = self
            .config
            .duel(session.state().players.len())
            .map_or(0, |duel| duel.search.keep_within);
        let small = within > 0
            && self
                .positions
                .get(self.next)
                .is_some_and(|expected| position::luck_change(expected, session.state(), within));
        if !small || self.next >= self.plan.len() {
            return false;
        }
        let modeled = self.modeled(session);
        let rest = &self.plan[self.next..];
        let Some(positions) = line_positions(
            modeled.as_ref().unwrap_or(session),
            rest,
            modeled.is_some(),
            self.config.fog_repair,
        ) else {
            return false;
        };
        self.plan = rest.to_vec();
        self.positions = positions;
        self.next = 0;
        true
    }

    fn act_observed(
        &mut self,
        view: &Observation,
        budget: NodeBudget,
        session: &Session,
    ) -> Option<Play> {
        if !self.config.baseline.weights.uses_turn_log() {
            return self.act_unlogged(view, budget, session);
        }
        if !session.is_commandable() {
            return None;
        }
        self.begin_turn(view);
        // An order that is still pending was not accepted: the host asks
        // again without a refresh, as after a refusal that it does not
        // report ([`Agent::reject`]).
        self.played_pending = None;
        let play = self.act_unlogged(view, budget, session);
        self.played_pending = play
            .as_ref()
            .and_then(|play| LogEntry::of_play(session.state(), play));
        play
    }

    fn act_unlogged(
        &mut self,
        view: &Observation,
        budget: NodeBudget,
        session: &Session,
    ) -> Option<Play> {
        if !session.is_commandable() {
            return None;
        }
        self.begin_turn(view);
        self.remember(view);
        if self.config.march
            && let Some(seat) = session
                .state()
                .players
                .seat(&session.state().turn.active_player)
        {
            self.meter
                .start_turn(session.state(), seat, session.state().turn.day);
        }
        let cargo = self.config.duel(session.state().players.len()).is_some();
        let on_plan = self
            .positions
            .get(self.next)
            .is_some_and(|expected| position::matches(expected, session.state(), cargo));
        if !on_plan && !self.keep_plan(session) {
            if !self.positions.is_empty() {
                self.stats.mismatches += 1;
                self.carry = self.plan.split_off(self.next.min(self.plan.len()));
            }
            self.plan.clear();
            self.positions.clear();
            self.next = 0;
            let fog = self.fog_estimate(session);
            if !self.may_plan() || self.build(session, budget, fog.clone()).is_none() {
                self.stats.fallbacks += 1;
                self.fallback.set_fog(fog);
                self.fallback.set_power_hold(self.hold);
                self.fallback.set_viewer(
                    view.recipient
                        .as_ref()
                        .and_then(|recipient| session.state().players.seat(recipient)),
                );
                if self.config.baseline.weights.uses_turn_log() {
                    self.fallback.set_turn_log(&self.played);
                }
                let modeled = self
                    .remembers(session.state())
                    .then(|| Session::new(self.memory.planning_state(session.state())));
                return self
                    .fallback
                    .act_in_session(modeled.as_ref().unwrap_or(session));
            }
        }
        let mut play = self.plan.get(self.next).copied();
        if on_plan {
            play = play.and_then(|play| {
                position::remap(self.positions.get(self.next)?, session.state(), play)
            });
        }
        self.next += 1;
        play
    }
}

impl Agent for PlannerAgent {
    fn act(&mut self, view: &Observation, budget: NodeBudget) -> Option<Play> {
        let session = match self.observed.take() {
            Some(mut session) => {
                if session.reset_from_observation(view).is_err() {
                    self.observed = Some(session);
                    return None;
                }
                session
            }
            None => Session::from_observation(view).ok()?,
        };
        let mut session = session;
        if self.config.fog_repair {
            repair_fog_properties(&mut session);
        }
        let play = self.act_observed(view, budget, &session);
        self.observed = Some(session);
        play
    }

    fn planner_stats(&self) -> Option<PlannerStats> {
        Some(self.stats.clone())
    }

    fn start_match(&mut self) {
        let config = self.config;
        let seed = self.seed;
        *self = Self::with_config(seed, config);
    }

    fn start_turn(&mut self, view: &Observation) {
        self.begin_turn(view);
        self.remember(view);
    }

    fn refresh(&mut self, _view: &Observation) {
        if let Some(entry) = self.played_pending.take() {
            self.played.push(entry);
        }
    }

    fn reject(&mut self, _view: &Observation) {
        self.played_pending = None;
        self.stats.rejections += 1;
        self.plan.clear();
        self.positions.clear();
        self.next = 0;
        // A rejected plan must not be built again, so the rest of the turn
        // uses the Hard policy.
        self.plans_this_turn = self.config.plans_per_turn;
    }
}

/// The work of one planning call.
struct TurnPlanner<'a> {
    rollout: Option<GreedyAgent>,
    config: &'a PlannerConfig,
    /// [`PlannerConfig::duel`], for the plans of this turn so far.
    duel: Option<Duel>,
    /// The unit orders of this turn before the position of the plan. Each
    /// own line starts from it, for a greedy policy that reads the turn so
    /// far.
    played: &'a TurnLog,
    seed: u64,
    seat: PlayerIdx,
    evaluator: &'a mut Evaluator,
    replay: &'a mut ReplayReader,
    candidates: u64,
    /// Simulated greedy decisions in this call.
    work: u64,
    /// The decisions this call may use before it starts no new candidate.
    work_left: Option<u64>,
    nodes_left: u32,
    /// The fog estimate of the planning seat, for its own simulated turns.
    fog: Option<Arc<FogEstimate>>,
    /// The inputs and results of the march plan in this call.
    march: MarchTurn,
    /// The rollout counters of this call.
    rollout_stats: RolloutStats,
    /// The simulated greedy decisions of this call, for the decisions that
    /// repeat one of them.
    decisions: DecisionMemo,
    /// The rest of the last plan of this turn, or empty.
    carry: &'a [Play],
}

/// The rollout counters of one planning call.
#[derive(Clone, Copy, Debug, Default)]
struct RolloutStats {
    checks: u64,
    failed: u64,
}

/// The inputs and results of the march plan in one planning call.
#[derive(Clone, Copy, Debug, Default)]
struct MarchTurn {
    /// The own meter charge in one own turn.
    rate: Option<f64>,
    /// The own turns in a row in which a march plan held an affordable
    /// decisive power.
    held: u32,
    /// The powers that the march plan holds for the planning seat.
    hold: Option<crate::power::PowerHold>,
    /// Whether the march plan is live in this call.
    live: bool,
    /// Whether the march plan holds a decisive power that the meter
    /// can pay for.
    holding: bool,
    /// Whether the swing rule holds the other powers in this call.
    swing_live: bool,
    /// Whether the swing rule fires the decisive power in this call.
    swing_fired: bool,
    /// The properties that the swing rule expects to take when it fires.
    swing_expected: u32,
}

impl TurnPlanner<'_> {
    fn leaf_value(&mut self, session: &Session) -> f64 {
        let state = session.state();
        let terminal = || Evaluator::terminal_value(state, self.seat);
        if ReplayScore::applies(state) {
            terminal().unwrap_or_else(|| self.replay.value_in(session, self.seat))
        } else if self.rounds(state) && ReplayScore::applies_to_teams(state) {
            terminal().unwrap_or_else(|| self.replay.team_value_in(session, self.seat))
        } else {
            self.evaluator.value_in(session, self.seat)
        }
    }

    /// [`PlannerConfig::rounds`] when `state` has more than two live seats.
    fn rounds(&self, state: &State) -> bool {
        self.config.rounds && live_seats(state) > 2
    }

    /// The plays that come first in the lines of this call, and how many of them
    /// every alternative keeps ([`alternative_plays`]).
    ///
    /// On a swing turn they are the power and its captures, which every
    /// alternative keeps, then the ferry plays. On other turns they are the
    /// ferry plays, then the moves of the march plan that steer capturers.
    fn opening(&mut self, root: &Session) -> (Vec<Play>, usize) {
        let mut fixed = 0;
        let mut opening = if self.config.ferry {
            ferry_plays_with(root, self.rounds(root.state()))
        } else {
            Vec::new()
        };
        let march_plan = if self.config.march {
            march::prepare(root, self.seat, self.march.rate, self.march.held)
        } else {
            None
        };
        let swing = if self.config.march {
            march::swing_turn(root, self.seat, self.march.rate, march_plan.as_ref())
        } else {
            march::SwingTurn::None
        };
        if let Some(plan) = march_plan {
            self.march.live = true;
            self.march.hold = Some(plan.hold);
            self.march.holding = plan.holding;
            // On a swing turn the capturers take properties, so they are
            // not steered.
            if !matches!(swing, march::SwingTurn::Fire(..)) {
                opening.extend(plan.steer);
            }
        }
        match swing {
            march::SwingTurn::None => {}
            // A swing that the meter pays for soon holds the other powers.
            march::SwingTurn::Hold(hold) => {
                self.march.swing_live = true;
                let held = self.march.hold.get_or_insert(hold);
                held.cop |= hold.cop;
                held.scop |= hold.scop;
            }
            // The power comes first in every line, and no plan holds it.
            // The captures follow it, one capturer for each property.
            march::SwingTurn::Fire(play, captures) => {
                self.march.swing_fired = true;
                self.march.swing_expected = u32::try_from(captures.len()).unwrap_or(u32::MAX);
                self.march.hold = None;
                self.march.holding = false;
                fixed = 1 + captures.len();
                opening.splice(0..0, std::iter::once(play).chain(captures));
            }
        }
        (opening, fixed)
    }

    fn plan(&mut self, root: &Session) -> Option<Line> {
        let mut session = Session::new(root.state().clone());
        let (opening, fixed) = self.opening(root);
        let seed = self.line(&mut session, Generator::Seed, &opening)?;
        if self.config.march
            && Evaluator::terminal_value(&seed.end_state, self.seat)
                .is_none_or(|value| value <= 0.0)
            && !march::decisive_powers(session.state(), self.seat).is_empty()
            && self.nodes_left > 0
            && let Some(plays) = march::win_now(&mut session, self.seat)
            && let Some(line) = self.line(&mut session, Generator::March, &plays)
            && Evaluator::terminal_value(&line.end_state, self.seat)
                .is_some_and(|value| value > 0.0)
        {
            return Some(line);
        }
        let alternatives = self.alternatives(&mut session, &seed);
        if self.out_of_work() {
            return Some(seed);
        }
        // With the power first, the other plans also use the power of the
        // seed plan before their own orders, except a plan that uses a power
        // of its own ([`alternative_plays`]). On a swing turn of the march
        // plan, the opening plays start with the power already, so the plans
        // do not add a second power.
        let first_power = (self.config.baseline.weights.power_policy && !self.march.swing_fired)
            .then(|| {
                seed.plays.iter().find(|play| match play.kind() {
                    OrderKind::Power(level) => {
                        crate::power::power_use(true, session.state(), self.seat, level)
                            == crate::power::PowerUse::First
                    }
                    _ => false,
                })
            })
            .flatten()
            .copied();
        let better = seed.score + self.config.seed_margin;
        let floor = better - self.config.reply_window;
        let seed_meter = self.meter_term(&seed.end_state);
        let mut contenders: Vec<Line> = Vec::new();
        for Alternative {
            generator,
            prefix,
            start,
        } in alternatives
        {
            if self.out_of_work() {
                break;
            }
            let prefix = match start {
                Start::Opening => {
                    alternative_plays(root.state(), &opening, fixed, first_power, prefix)
                }
                Start::LaterPower | Start::Alone => prefix,
            };
            let Some(mut line) = self.line(&mut session, generator, &prefix) else {
                continue;
            };
            if start == Start::LaterPower {
                line.penalty = POWER_LATER_MARGIN + self.meter_term(&line.end_state) - seed_meter;
                line.score -= line.penalty;
            }
            contenders.push(line);
        }
        if let Some(duel) = self.duel {
            contenders.extend(self.samples(&mut session, &opening, &duel.search));
        }
        contenders.retain(|line| line.score > floor);
        if self.duel.is_some() {
            // The race has few lines, so each has its own end.
            for line in std::mem::take(&mut contenders) {
                if std::iter::once(&seed)
                    .chain(&contenders)
                    .all(|other| other.end_state != line.end_state)
                {
                    contenders.push(line);
                }
            }
        }
        contenders.sort_by(|left, right| right.score.total_cmp(&left.score));
        Some(if contenders.is_empty() {
            seed
        } else if self.work_spent() {
            unchecked(seed, contenders, better)
        } else if let Some(duel) = self.duel {
            self.race(&mut session, seed, contenders, &duel)
        } else {
            self.rollout_check(&mut session, seed, contenders, self.config.rollout)
        })
    }

    /// The other plans of this call, in the order that they play until the work
    /// ends.
    fn alternatives(&mut self, session: &mut Session, seed: &Line) -> Vec<Alternative> {
        let mut alternatives = Vec::new();
        if self.duel.is_some() && !self.carry.is_empty() {
            alternatives.push(Alternative {
                generator: Generator::Carry,
                prefix: self.carry.to_vec(),
                start: Start::Alone,
            });
        }
        // The power plans are few.
        if self.config.baseline.weights.power_policy && !self.out_of_work() {
            alternatives.extend(self.placements(session, seed));
        }
        if self.config.silos {
            alternatives.extend(
                silo::launches(session, self.seat)
                    .into_iter()
                    .chain(silo::approaches(session, self.seat))
                    .map(|play| Alternative::new(Generator::Silo, vec![play])),
            );
        }
        let kill_plans = self
            .duel
            .map_or(self.config.kill_plans, |duel| duel.search.kill_plans);
        if !self.out_of_work() && kill_plans > 0 {
            let options = combat::attack_options(session);
            let kills = combat::kills(&options);
            let capturers = if self.config.contest {
                contest::capturers_near(session.state(), self.seat)
            } else {
                Vec::new()
            };
            // With the contest switch, the kills of an enemy capturer on or
            // next to a decisive property of ours come first, each alone:
            // the kill plans rank kills by the value of the target, and a
            // capturer is cheap.
            if self.config.contest {
                for kill in kills
                    .iter()
                    .filter(|group| {
                        group
                            .first()
                            .and_then(|kill| kill.attacks.first())
                            .is_some_and(|attack| capturers.contains(&attack.target))
                    })
                    .flat_map(|group| group.iter().take(contest::KILL_PLANS))
                {
                    let plays = kill
                        .attacks
                        .iter()
                        .map(|attack| {
                            let target = target_cell(session.state(), attack.target)?;
                            Some(Play::new(
                                attack.attacker,
                                attack.destination,
                                OrderKind::Attack(target),
                            ))
                        })
                        .collect::<Option<Vec<_>>>();
                    if let Some(plays) = plays {
                        alternatives.push(Alternative::new(Generator::Contest, plays));
                    }
                }
            }
            for mut plan in combat::plans(&kills, kill_plans) {
                // With the contest switch, the kill of a capturer near a
                // decisive property comes first, so that the other units can
                // still finish it when a roll leaves it alive.
                if !capturers.is_empty() {
                    plan.kills.sort_by_key(|kill| {
                        !kill
                            .attacks
                            .first()
                            .is_some_and(|attack| capturers.contains(&attack.target))
                    });
                }
                let plays = plan
                    .orders()
                    .map(|attack| {
                        let target = target_cell(session.state(), attack.target)?;
                        Some(Play::new(
                            attack.attacker,
                            attack.destination,
                            OrderKind::Attack(target),
                        ))
                    })
                    .collect::<Option<Vec<_>>>();
                if let Some(plays) = plays {
                    alternatives.push(Alternative::new(Generator::Kill, plays));
                }
            }
        }
        if self.out_of_work() {
            return alternatives;
        }
        for unit in seed.reply.destroyed.iter().take(self.config.safety_plans) {
            if let Some(play) = hold(session, *unit) {
                alternatives.push(Alternative::new(Generator::Safety, vec![play]));
            }
        }
        for cell in seed.reply.threatened.iter().take(self.config.block_plans) {
            if let Some(play) = block(session, self.seat, *cell) {
                alternatives.push(Alternative::new(Generator::Block, vec![play]));
            }
        }
        if self.config.contest {
            alternatives.extend(
                contest::plays(session, self.seat, &seed.reply.threatened)
                    .into_iter()
                    .filter(|play| seed.plays.first() != Some(play))
                    .map(|play| Alternative::new(Generator::Contest, vec![play])),
            );
        }
        // Reroutes come last: a block can save the headquarters, and a work
        // limit must not stop it.
        for play in self.reroutes(session, seed) {
            alternatives.push(Alternative::new(Generator::Reroute, vec![play]));
        }
        alternatives
    }

    /// The power meter term of the replay score in `state`, or zero when the
    /// replay score does not apply.
    fn meter_term(&self, state: &State) -> f64 {
        if ReplayScore::applies(state) {
            self.replay.meter_term(state, self.seat)
        } else if self.rounds(state) && ReplayScore::applies_to_teams(state) {
            self.replay.team_meter_term(state, self.seat)
        } else {
            0.0
        }
    }

    /// The power plans of the power policy
    /// ([`crate::agents::Weights::power_policy`]).
    ///
    /// The greedy policy uses each power that the power policy does not hold
    /// before all other orders, so the seed plan uses such a power first.
    /// For each such legal power, this returns the prefixes that put it at
    /// later positions. The unit orders are those of the seed plan, with only
    /// the first order of each unit:
    ///
    /// 1. After the attacks: the unit orders up to the last attack, then the
    ///    power. The Hard policy then plays the other moves and the builds.
    ///    Only when a unit order that is not an attack comes after the last
    ///    attack.
    /// 2. Last: all the unit orders, then the power. The Hard policy then
    ///    plays the builds, and the units that the power lets act again.
    /// 3. After the builds, only when the seed plan builds: all the unit
    ///    orders, the builds, then the power.
    ///
    /// A legal power that the seed plan does not use, because it uses the
    /// other power first, gets one prefix: the power before all other
    /// orders. The opening plays go before it, as in the other plans.
    ///
    /// A power that the policy keeps for last ([`crate::power::PowerUse::Last`])
    /// gets no prefix. A power that the march plan holds
    /// ([`MarchTurn::hold`]) gets no prefix. On a swing turn of the march plan
    /// ([`MarchTurn::swing_fired`]), this returns no prefix.
    ///
    /// Known limit: the prefixes after the attacks and after the unit orders
    /// keep only the first play of each unit, and no build. Thus they do not
    /// keep the unload of a ferry or the build of its transport, and the Hard
    /// policy must find these orders again.
    fn placements(&self, session: &Session, seed: &Line) -> Vec<Alternative> {
        // On a swing turn of the march plan, the opening plays start with the
        // power and the captures that need it. The placement does not move
        // that power.
        if self.march.swing_fired {
            return Vec::new();
        }
        let mut plans = Vec::new();
        let later = |prefix| Alternative {
            generator: Generator::Power,
            prefix,
            start: Start::LaterPower,
        };
        for power in powers(session) {
            let OrderKind::Power(level) = power.kind() else {
                continue;
            };
            let use_ = crate::power::power_use(true, session.state(), self.seat, level);
            // A held power gets no plan, and a power that lets units act
            // again stays last.
            if matches!(
                use_,
                crate::power::PowerUse::Hold | crate::power::PowerUse::Last
            ) {
                continue;
            }
            // A power that the march plan holds gets no plan.
            if self
                .march
                .hold
                .is_some_and(|hold| hold.holds(self.seat, level))
            {
                continue;
            }
            if !seed.plays.contains(&power) {
                // The seed plan uses the other power first. This power is
                // tried first only.
                plans.push(Alternative::new(Generator::Power, vec![power]));
                continue;
            }
            let units = first_orders(&seed.plays);
            if let Some(last_attack) = units
                .iter()
                .rposition(|play| matches!(play.kind(), OrderKind::Attack(_)))
                && last_attack + 1 < units.len()
            {
                let mut prefix = units[..=last_attack].to_vec();
                prefix.push(power);
                plans.push(later(prefix));
            }
            let builds: Vec<Play> = seed
                .plays
                .iter()
                .filter(|play| matches!(play.kind(), OrderKind::Produce(_)))
                .copied()
                .collect();
            if !units.is_empty() {
                let mut prefix = units.clone();
                prefix.push(power);
                plans.push(later(prefix));
            }
            if !builds.is_empty() && !units.is_empty() {
                let mut prefix = units;
                prefix.extend(builds);
                prefix.push(power);
                plans.push(later(prefix));
            }
        }
        plans.dedup();
        plans
    }

    /// Other orders for the units that the seed plan leaves most exposed.
    ///
    /// For each exposed unit, the planner applies each legal wait, capture,
    /// and attack of that unit alone, ends the turn, and scores the position
    /// as a complete line is scored. Other units do not move in this screen.
    /// The screen keeps the best order of each kind: one wait, one capture,
    /// and one attack for each target. Many waits often get the same score,
    /// and the plans must not all be retreats. The best of these orders that
    /// are not in the seed plan are returned, the best of all units with
    /// [`SearchConfig::reroutes`]. Each screened order is one unit of work.
    /// The session is back at its start position when this returns.
    fn reroutes(&mut self, session: &mut Session, seed: &Line) -> Vec<Play> {
        if self.config.reroute_units == 0 || self.config.reroute_orders == 0 {
            return Vec::new();
        }
        let friendly = session.state().turn.active_player.clone();
        let mut orders = Vec::new();
        struct Options<'a>(&'a mut Vec<Order>);
        impl LegalVisitor for Options<'_> {
            const ACTIONS: OrderMask =
                OrderMask::from_untargeted(&[OrderKind::Wait, OrderKind::Capture])
                    .with_targets(TargetKind::Attack);
            const DELETE: bool = false;

            fn order(&mut self, order: Order) {
                self.0.push(order);
            }
        }
        session.legal().visit_scoped(
            LegalScope {
                units: &seed.reply.exposed,
                unitless: false,
            },
            &mut Options(&mut orders),
        );
        let mut plays: Vec<(f64, Play)> = Vec::new();
        let mut units = 0;
        for unit in &seed.reply.exposed {
            if units >= self.config.reroute_units || self.out_of_work() {
                break;
            }
            let options: Vec<(Order, Play)> = orders
                .iter()
                .filter(|order| {
                    matches!(
                        order.kind(),
                        OrderKind::Wait | OrderKind::Capture | OrderKind::Attack(_)
                    )
                })
                .filter_map(|order| Some((*order, Play::from_order(session, *order)?)))
                .filter(|(_, play)| play.unit() == Some(*unit) && !seed.plays.contains(play))
                .collect();
            if options.is_empty() {
                continue;
            }
            units += 1;
            let mut scored: Vec<(f64, Play)> = Vec::new();
            for (order, play) in options {
                if self.work_spent() {
                    break;
                }
                self.work += 1;
                if let Some(score) = self.screen(session, order, &friendly) {
                    scored.push((score, play));
                }
            }
            scored.sort_by(|left, right| right.0.total_cmp(&left.0));
            let mut kinds: Vec<OrderKind> = Vec::new();
            scored.retain(|(_, play)| {
                let kind = play.kind();
                if kinds.contains(&kind) {
                    return false;
                }
                kinds.push(kind);
                true
            });
            plays.extend(scored.into_iter().take(self.config.reroute_orders));
        }
        if let Some(duel) = self.duel {
            plays.sort_by(|left, right| right.0.total_cmp(&left.0));
            plays.truncate(duel.search.reroutes);
        }
        plays.into_iter().map(|(_, play)| play).collect()
    }

    /// The score of a turn that plays only `order` and then ends.
    ///
    /// This does not spend a node, because it is not a complete line. The
    /// session is back at its start position when this returns.
    fn screen(
        &mut self,
        session: &mut Session,
        order: Order,
        friendly: &awvm::semantic::PlayerId,
    ) -> Option<f64> {
        let mut entropy = MeanLuck;
        let root = session.apply(order, &mut entropy, &mut ()).ok()?;
        let score = (|| {
            if matches!(session.state().match_state, Match::Active { .. }) {
                let end = session
                    .resolve(&Command::EndTurn {
                        player: friendly.clone(),
                    })
                    .ok()?;
                session.apply(end, &mut entropy, &mut ()).ok()?;
            }
            let value = self.leaf_value(session);
            let reply = if matches!(session.state().match_state, Match::Active { .. }) {
                self.reply_estimate(session).total()
            } else {
                0.0
            };
            Some(value - self.config.reply_weight * reply)
        })();
        session.rewind(root);
        score
    }

    /// The reply estimate of the enemy turn that starts in `session`.
    fn reply_estimate(&self, session: &Session) -> ReplyEstimate {
        let options = reply::ReplyOptions {
            commander_effects: self.config.baseline.weights.commander_effects,
            march: self.config.march,
            contest: self.config.contest,
            march_guard: self.config.march_guard,
        };
        if self.rounds(session.state()) {
            reply::round_estimate(session, self.seat, self.config.property_values, options)
        } else {
            reply::estimate(session, self.seat, self.config.property_values, options)
        }
    }

    fn out_of_work(&self) -> bool {
        self.nodes_left == 0 || self.work_spent()
    }

    fn work_spent(&self) -> bool {
        self.work_left.is_some_and(|left| self.work >= left)
    }

    /// The rollout check ([`RolloutConfig`]) of the seed plan and the best
    /// contenders, sorted by score. It returns the line with the best value.
    ///
    /// The seed plan comes first, so a contender must be better than it to
    /// win. A contender whose rollouts all fail is left out. When the seed
    /// rollouts fail, the best contender above the seed score wins, as
    /// without the check.
    fn rollout_check(
        &mut self,
        session: &mut Session,
        seed: Line,
        mut contenders: Vec<Line>,
        rollout: RolloutConfig,
    ) -> Line {
        self.rollout_stats.checks += 1;
        contenders.truncate(rollout.top);
        let work = self.work;
        let Some(seed_value) = self.rolled_value(session, &seed, rollout) else {
            let better = seed.score + self.config.seed_margin;
            return unchecked(seed, contenders, better);
        };
        // The rollouts of one check share the policy, its seed, the fog
        // estimate and the march plan, and a rollout reads only the end
        // position of its line and whether the line ends with an explicit end
        // of the turn. A line that ends as an earlier line of the check does
        // takes the earlier result. It counts the work and the node of that
        // rollout again, so the counters and the work threshold do not change.
        // Each entry is the line (`None` for the seed), its value and its work.
        let mut rolled: Vec<(Option<usize>, Option<f64>, u64)> =
            vec![(None, Some(seed_value), self.work - work)];
        let mut best = None;
        let mut best_value = seed_value;
        for index in 0..contenders.len() {
            if self.work_spent() {
                break;
            }
            let line = &contenders[index];
            let earlier = rolled.iter().find(|(other, _, _)| {
                let other = other.map_or(&seed, |other| &contenders[other]);
                other.end_state == line.end_state
                    && ends_turn(&other.plays) == ends_turn(&line.plays)
            });
            let value = if let Some((_, value, work)) = earlier {
                self.work += work;
                self.nodes_left = self.nodes_left.saturating_sub(1);
                self.rollout_stats.failed += u64::from(value.is_none());
                *value
            } else {
                let work = self.work;
                let value = self.rolled_value(session, line, rollout);
                rolled.push((Some(index), value, self.work - work));
                value
            };
            let Some(value) = value else {
                continue;
            };
            if value - line.penalty > best_value {
                best_value = value - line.penalty;
                best = Some(index);
            }
        }
        match best {
            Some(index) => contenders.swap_remove(index),
            None => seed,
        }
    }

    /// Play [`RolloutConfig::turns`] whole turns from the end of `line`, and
    /// value the result.
    ///
    /// Returns `None` when a simulated order fails. The session is back at
    /// its start position when this returns.
    fn rolled_value(
        &mut self,
        session: &mut Session,
        line: &Line,
        rollout: RolloutConfig,
    ) -> Option<f64> {
        self.roll(session, line.end_state.clone(), |planner, session, hard| {
            if !matches!(session.state().match_state, Match::Active { .. }) {
                return Some(planner.leaf_value(session));
            }
            // Keep the extra boundary that command replay applies after
            // EndTurn, without the last days switch only
            // ([`PlannerConfig::last_days`]).
            if !planner.config.last_days
                && line
                    .plays
                    .last()
                    .is_some_and(|play| play.kind() == OrderKind::EndTurn)
            {
                let end = session
                    .resolve(&Command::EndTurn {
                        player: session.state().turn.active_player.clone(),
                    })
                    .ok()?;
                session.apply(end, &mut MeanLuck, &mut ()).ok()?;
            }
            // In rounds, the rollout plays the other seats up to our next turn.
            let rounds = planner.rounds(session.state());
            let turns = if rounds {
                session.state().players.len()
            } else {
                usize::from(rollout.turns)
            };
            for _ in 0..turns {
                if !matches!(session.state().match_state, Match::Active { .. }) {
                    break;
                }
                if rounds && active_seat(session.state()) == Some(planner.seat) {
                    break;
                }
                planner.roll_turn(session, hard, rollout.openings)?;
            }
            let leaf = planner.leaf_value(session);
            // At the start of our turn, the value has the contest terms of
            // [`TurnPlanner::contest_value`].
            let mut value = planner.contest_value(session, leaf);
            // At the start of an enemy turn, the value subtracts the reply
            // estimate, as the score of a line does.
            if (rollout.turns > 1 || rounds)
                && matches!(session.state().match_state, Match::Active { .. })
                && active_seat(session.state()) != Some(planner.seat)
            {
                value -= planner.config.reply_weight * planner.reply_estimate(session).total();
            }
            Some(value)
        })
    }

    /// Call `play` at the position `start` with the greedy policy of the
    /// rollouts. The session is back at its position when this returns.
    ///
    /// A node is counted for the statistics only: the rollouts do not spend the
    /// node budget.
    fn roll<T>(
        &mut self,
        session: &mut Session,
        start: State,
        play: impl FnOnce(&mut Self, &mut Session, &mut GreedyAgent) -> Option<T>,
    ) -> Option<T> {
        let mut hard = self
            .rollout
            .take()
            .unwrap_or_else(|| self.config.baseline.build_greedy(self.seed));
        hard.restart(Rng::mix(self.seed ^ 0x5eed));
        hard.set_viewer(Some(self.seat));
        self.nodes_left = self.nodes_left.saturating_sub(1);
        let root = session.state().clone();
        session.reset(start);
        let result = play(self, session, &mut hard);
        session.reset(root);
        self.rollout = Some(hard);
        self.rollout_stats.failed += u64::from(result.is_none());
        result
    }

    /// Play the turn of the active seat with `hard` and mean luck, with the
    /// opening plays of [`TurnPlanner::rollout_opening`] or without them.
    fn roll_turn(
        &mut self,
        session: &mut Session,
        hard: &mut GreedyAgent,
        openings: bool,
    ) -> Option<()> {
        let seat = active_seat(session.state())?;
        let own = seat == self.seat;
        hard.set_fog(self.fog.clone().filter(|_| own));
        let (opening, hold) = if openings {
            self.rollout_opening(session, seat)
        } else if self.config.march
            && !own
            && !march::decisive_powers(session.state(), seat).is_empty()
        {
            // The Hard policy does not always find a capture with a power that
            // wins at once, and the check must not miss it.
            let plays = march::win_now(session, seat).unwrap_or_default();
            (plays, self.march.hold)
        } else {
            (Vec::new(), self.march.hold)
        };
        hard.set_power_hold(hold);
        hard.clear_turn_log();
        let turn = play_turn(
            session,
            hard,
            &mut self.decisions,
            &opening,
            &mut MeanLuck,
            true,
        );
        self.work += turn.given + turn.decisions;
        turn.complete.then_some(())
    }

    /// The opening plays of a rollout turn of `seat`, the active seat in
    /// `session`, and the powers that the turn holds.
    ///
    /// This mirrors the opening plays of [`TurnPlanner::plan`] for that seat:
    /// a capture that wins at once when one exists; otherwise, on a swing
    /// turn, the power and its captures; then the ferry plays, a silo
    /// strike, and the moves of the march plan that steer capturers. The march
    /// plan of the own seat reads the meter rate of the planning seat. The
    /// enemy has no measured rate, so its plan and its swing rule act only
    /// when its meter can pay for the decisive power now.
    fn rollout_opening(
        &mut self,
        session: &mut Session,
        seat: PlayerIdx,
    ) -> (Vec<Play>, Option<crate::power::PowerHold>) {
        if self.config.march
            && !march::decisive_powers(session.state(), seat).is_empty()
            && let Some(plays) = march::win_now(session, seat)
        {
            return (plays, None);
        }
        let own = seat == self.seat;
        let rate = if own { self.march.rate } else { None };
        let held = if own { self.march.held } else { 0 };
        let mut opening = if self.config.ferry {
            ferry_plays_with(session, self.rounds(session.state()))
        } else {
            Vec::new()
        };
        if self.config.silos {
            opening.extend(silo::launches(session, seat).into_iter().take(1));
        }
        if !self.config.march {
            return (opening, None);
        }
        let plan = march::prepare(session, seat, rate, held);
        let swing = march::swing_turn(session, seat, rate, plan.as_ref());
        let mut hold = plan.as_ref().map(|plan| plan.hold);
        if let Some(plan) = plan
            && !matches!(swing, march::SwingTurn::Fire(..))
        {
            opening.extend(plan.steer);
        }
        match swing {
            march::SwingTurn::None => {}
            march::SwingTurn::Hold(swing) => {
                let held = hold.get_or_insert(swing);
                held.cop |= swing.cop;
                held.scop |= swing.scop;
            }
            march::SwingTurn::Fire(play, captures) => {
                hold = None;
                opening.splice(0..0, std::iter::once(play).chain(captures));
            }
        }
        (opening, hold)
    }

    /// `value`, the leaf value of the position in `session`, with the
    /// contest terms: minus the loss of a decisive
    /// property that our attacks cannot stop ([`PlannerConfig::contest`],
    /// [`contest::danger`]), plus our capture of an enemy decisive property
    /// that completes now ([`PlannerConfig::run`], [`contest::run_bonus`]).
    ///
    /// Both terms read only a position at the start of our turn, and they are
    /// zero elsewhere. An ended game keeps its value.
    fn contest_value(&self, session: &Session, mut value: f64) -> f64 {
        if matches!(session.state().match_state, Match::Active { .. }) {
            if self.config.contest {
                value -= self.config.reply_weight
                    * contest::danger(session, self.seat, self.config.property_values);
            }
            if self.config.run {
                value +=
                    contest::run_bonus(session.state(), self.seat, self.config.property_values);
            }
        }
        value
    }

    /// Play `prefix`, then let Hard finish the turn, and score the result.
    ///
    /// The session is back at its start position when this returns.
    fn line(
        &mut self,
        session: &mut Session,
        generator: Generator,
        prefix: &[Play],
    ) -> Option<Line> {
        self.noisy_line(session, generator, prefix, None)
    }

    /// [`TurnPlanner::line`] with noise in the choices of Hard.
    fn noisy_line(
        &mut self,
        session: &mut Session,
        generator: Generator,
        prefix: &[Play],
        noise: Option<crate::agents::Noise>,
    ) -> Option<Line> {
        let mut hard = self
            .rollout
            .take()
            .unwrap_or_else(|| self.config.baseline.build_greedy(self.seed));
        hard.restart(self.seed);
        hard.set_fog(self.fog.clone());
        hard.set_noise(noise);
        hard.set_viewer(Some(self.seat));
        hard.set_power_hold(self.march.hold);
        hard.set_turn_log(self.played);
        // With the power policy, a later power position copies orders that
        // the seed plan made with the power active, and some of them fail
        // without it. A commander with a power that lets units act again uses
        // that power last, so its lines do not skip a failed order.
        let lenient = self.config.baseline.weights.power_policy
            && !crate::power::has_refresh_power(session.state(), self.seat);
        let turn = play_turn(
            session,
            &mut hard,
            &mut self.decisions,
            prefix,
            &mut MeanLuck,
            lenient,
        );
        hard.set_noise(None);
        self.rollout = Some(hard);
        self.work += turn.decisions;
        let scored = turn.complete.then(|| {
            self.nodes_left -= 1;
            self.candidates += 1;
            let value = self.leaf_value(session);
            let reply = if matches!(session.state().match_state, Match::Active { .. }) {
                self.reply_estimate(session)
            } else {
                ReplyEstimate::default()
            };
            (
                value - self.config.reply_weight * reply.total(),
                reply,
                session.state().clone(),
            )
        });
        if let Some(mark) = turn.start {
            session.rewind(mark);
        }
        let (score, reply, end_state) = scored?;
        Some(Line {
            generator,
            plays: turn.plays,
            end_state,
            score,
            reply,
            penalty: 0.0,
        })
    }
}

/// The seat to move.
fn active_seat(state: &State) -> Option<PlayerIdx> {
    state.players.seat(&state.turn.active_player)
}

/// The seats still in the game.
fn live_seats(state: &State) -> usize {
    state
        .players
        .seats()
        .filter(|(_, player)| player.status == awvm::semantic::PlayerStatus::Active)
        .count()
}

/// Whether the last play of a line is an explicit end of the turn.
fn ends_turn(plays: &[Play]) -> bool {
    plays
        .last()
        .is_some_and(|play| play.kind() == OrderKind::EndTurn)
}

/// The plays of an alternative: the opening plays, then the power of the
/// seed plan `power` (when present, and when `prefix` uses no power), then
/// `prefix`.
///
/// The first `fixed` opening plays stay in every line: the power and the
/// captures of a swing turn. Another opening play of a unit that `prefix`
/// gives an order to is left out, so that a block, a safety plan or a kill
/// keeps its unit: the ferry or the march plan does not move or load the
/// unit first. The units of an opening play are its unit, its cargo and, for
/// a load, the transport on its destination in `root`.
///
/// With the power policy, the seed plan uses a power first, and the other
/// plans do the same. A prefix that already uses a power, such as the plan
/// that tries the other power first, gets no second power: the engine
/// refuses a second power in the same turn, so the prefix would play the
/// seed power and skip its own.
///
/// Known limit: this rule does not look at the first `fixed` plays. On a
/// swing turn they hold the swing power, and [`TurnPlanner::placements`]
/// gives no prefix with a power. But with the march plan and no power
/// policy, the plan generator for each power can give the other power a
/// prefix on a swing turn. The engine then refuses that power, and the
/// line repeats the seed plan. The seated configurations do not use
/// this combination.
fn alternative_plays(
    root: &State,
    opening: &[Play],
    fixed: usize,
    power: Option<Play>,
    prefix: Vec<Play>,
) -> Vec<Play> {
    let named = |unit: UnitId| {
        prefix
            .iter()
            .any(|play| play.unit() == Some(unit) || play.cargo() == Some(unit))
    };
    let uses_power = prefix
        .iter()
        .any(|play| matches!(play.kind(), OrderKind::Power(_)));
    let dimensions = root.board.dimensions();
    let transport = |play: &Play| {
        let position = (play.kind() == OrderKind::Load)
            .then(|| dimensions.position_of(play.destination()))??;
        root.units
            .iter()
            .find(|unit| unit.location == Location::Board { position })
            .map(|unit| unit.id)
    };
    let (kept, rest) = opening.split_at(fixed.min(opening.len()));
    let mut plays: Vec<Play> = kept.to_vec();
    plays.extend(rest.iter().copied().filter(|play| {
        !play
            .unit()
            .into_iter()
            .chain(play.cargo())
            .chain(transport(play))
            .any(named)
    }));
    if !uses_power {
        plays.extend(power);
    }
    plays.extend(prefix);
    plays
}

/// Give each capturable property with no capture points in the position of
/// `session` the points of an untouched property ([`PlannerConfig::fog_repair`]).
///
/// Only a fog view hides capture points, so a position without fog does not
/// change, and the position is copied only when a property needs points.
fn repair_fog_properties(session: &mut Session) {
    let state = session.state();
    let missing = |tile: &awvm::semantic::Tile| {
        tile.capture_points.is_none()
            && awvm::ruleset::terrain_has(tile.terrain, awvm::ruleset::TerrainTrait::Capturable)
    };
    if !state.settings.fog || !state.board.tiles().any(missing) {
        return;
    }
    let mut repaired = state.clone();
    let positions: Vec<awvm::semantic::Pos> = repaired
        .board
        .iter()
        .filter(|(_, tile)| missing(tile))
        .map(|(position, _)| position)
        .collect();
    for position in positions {
        repaired.board.tile_mut(position).capture_points =
            Some(awvm::semantic::CAPTURE_REQUIRED_POINTS);
    }
    session.reset(repaired);
}

/// The unit plays of `plays`, with only the first play of each unit.
fn first_orders(plays: &[Play]) -> Vec<Play> {
    let mut units: Vec<Play> = Vec::new();
    for play in plays {
        let Some(unit) = play.unit() else {
            continue;
        };
        if !units.iter().any(|other| other.unit() == Some(unit)) {
            units.push(*play);
        }
    }
    units
}

/// The order for `play` in `session`, if it is legal there.
fn play_order(session: &Session, play: &Play) -> Option<Order> {
    let command = play.command(session)?;
    session.resolve(&command).ok()
}

/// The cell where `unit` stands.
fn target_cell(state: &State, unit: UnitId) -> Option<CellIdx> {
    match state.units.get(unit)?.location {
        Location::Board { position } => state.board.dimensions().cell_index(position),
        Location::Cargo { .. } => None,
    }
}

/// The commander powers that are legal in `session`.
fn powers(session: &Session) -> impl Iterator<Item = Play> + '_ {
    let mut orders = Vec::new();
    struct Powers<'a>(&'a mut Vec<Order>);
    impl awvm::session::LegalVisitor for Powers<'_> {
        fn order(&mut self, order: Order) {
            if matches!(order.kind(), OrderKind::Power(_)) {
                self.0.push(order);
            }
        }
    }
    session.legal().visit_scoped(
        LegalScope {
            units: &[],
            unitless: true,
        },
        &mut Powers(&mut orders),
    );
    orders
        .into_iter()
        .filter_map(|order| Play::from_order(session, order))
}

/// A play that keeps `unit` where it stands.
fn hold(session: &Session, unit: UnitId) -> Option<Play> {
    let cell = target_cell(session.state(), unit)?;
    let play = Play::new(unit, cell, OrderKind::Wait);
    play_order(session, &play).map(|_| play)
}

/// A play that puts one of our units on `cell`.
///
/// The unit is the one with the lowest cost that can reach the cell, so the
/// block takes the least from the rest of the turn.
fn block(session: &Session, seat: PlayerIdx, cell: CellIdx) -> Option<Play> {
    let state = session.state();
    let mut candidates: Vec<(u64, UnitId)> = state
        .units
        .iter()
        .filter(|unit| unit.owner == seat)
        .map(|unit| (awvm::ruleset::profile(unit.kind).cost, unit.id))
        .collect();
    candidates.sort_unstable();
    candidates.into_iter().find_map(|(_, unit)| {
        let play = Play::new(unit, cell, OrderKind::Wait);
        play_order(session, &play).map(|_| play)
    })
}

/// `state` with each enemy health as a session on the view of `player` holds
/// it.
fn shown(state: &State, player: &awvm::semantic::PlayerId) -> State {
    let mut shown = state.clone();
    let Some(seat) = state.players.seat(player) else {
        return shown;
    };
    for unit in shown.units.iter_mut() {
        if crate::threat::hostile(state, seat, unit.owner) {
            unit.hp = awvm::semantic::ObservedUnitHp::disclosed(state, unit, false)
                .possible()
                .high;
        }
    }
    shown
}

/// The position before each play of a line, and one more before the end of
/// the turn if the turn is still active after the plays.
///
/// The planner scores many lines but keeps only one, so only that line keeps
/// its positions. The plays use mean luck, as in [`TurnPlanner::line`], so the
/// replay gets the same positions. Fog models record each position through
/// the player's view, so modeled facts do not enter the comparison. `repaired`
/// fills in the capture points there as [`PlannerConfig::fog_repair`] does in
/// the view of each decision. The other
/// positions hold each enemy health as the player's view will show it, which
/// has no exact value.
fn line_positions(
    root: &Session,
    plays: &[Play],
    projected: bool,
    repaired: bool,
) -> Option<Vec<State>> {
    let mut session = Session::new(root.state().clone());
    let friendly = session.state().turn.active_player.clone();
    let mut entropy = MeanLuck;
    let mut positions = Vec::with_capacity(plays.len() + 1);
    let predicted = |state: &State| -> Option<State> {
        if projected {
            let view =
                awvm::semantic::observe(&awvm::semantic::AwbwVisibility, state, &friendly).ok()?;
            let mut seen = Session::new(awvm::query::reify(&view).ok()?);
            if repaired {
                repair_fog_properties(&mut seen);
            }
            Some(seen.state().clone())
        } else {
            Some(shown(state, &friendly))
        }
    };
    for play in plays {
        let order = play_order(&session, play)?;
        positions.push(predicted(session.state())?);
        session.apply(order, &mut entropy, &mut ()).ok()?;
    }
    let state = session.state();
    if state.turn.active_player == friendly && matches!(state.match_state, Match::Active { .. }) {
        positions.push(predicted(state)?);
    }
    Some(positions)
}

/// What the active seat threatens against `ours`, for
/// [`crate::position_value`]: the unit loss in funds, the units destroyed,
/// the property loss in funds, and whether a headquarters falls.
pub(crate) fn reply_features(session: &Session, ours: PlayerIdx) -> [f64; 4] {
    let estimate = reply::estimate(
        session,
        ours,
        PropertyValues::STANDARD,
        reply::ReplyOptions {
            commander_effects: true,
            ..reply::ReplyOptions::default()
        },
    );
    [
        estimate.unit_loss,
        f64::from(estimate.units_destroyed),
        estimate.property_loss,
        f64::from(u8::from(estimate.headquarters_lost)),
    ]
}

#[cfg(test)]
pub(crate) mod tests;
