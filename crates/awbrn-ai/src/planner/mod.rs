//! A turn planner that chooses whole own turns, not single orders.
//!
//! The greedy policy (`ai-hard-v2`) scores one legal order, plays it, and
//! scores again. It does not compare complete turns. The planner does:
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
//!    - Power plans use a legal commander power before all other orders.
//!      With the power policy ([`crate::agents::Weights::power_policy`]),
//!      the seed plan uses the power first, and power plans also put it after
//!      the attacks, after the unit orders and after the builds
//!      ([`TurnPlanner::placements`]).
//!    - With [`PlannerConfig::march`], a capture that wins at once is played
//!      first, and a plan over many turns prepares a decisive capture with a
//!      commander power ([`march`]).
//! 3. Each complete turn gets a score: the position value from
//!    [`crate::eval`] at the start of the enemy turn, less a fast estimate of
//!    the enemy reply ([`reply`]). The best plans are then played against a
//!    simulated Hard reply. A plan can enter this check with a score below the
//!    seed plan when it is inside the reply window, because the fast estimate
//!    does not see how the enemy reply changes the board.
//!    With [`PlannerConfig::rollout`], this check plays more turns after the
//!    line, for both sides, and scores the position at the end
//!    ([`RolloutConfig`]).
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

use std::sync::Arc;

use awvm::commander::Domain;
use awvm::random::{Entropy, Luck, RandomError};
use awvm::ruleset::WeatherKind;
use awvm::semantic::{CellIdx, Location, Match, Observation, PlayerIdx, State, UnitId};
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
    /// Each greedy decision in a candidate turn or a simulated reply is
    /// one decision. When the turn has used this number, the planner starts
    /// no new candidate, and the agent plays Hard for the rest of the turn.
    /// A simulation that has started finishes and can exceed the threshold.
    /// Each combat search phase has a separate bound of 20,000 nodes.
    /// The threshold counts work and not time, so a turn is the same on every
    /// host. A Worker does not advance its clock during computation, so a
    /// wall-clock limit cannot stop a turn there.
    pub turn_work: Option<u64>,
    /// The threshold in place of [`PlannerConfig::turn_work`] in a match of
    /// two seats. `None` keeps that threshold.
    ///
    /// The maps for two seats hold fewer units, so a decision takes less time
    /// and a turn can use more of them. A larger match keeps the other
    /// threshold when only two seats are left, because its armies stay large.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duel_turn_work: Option<u64>,
    /// The score margin an alternative must have over the seed plan.
    pub seed_margin: f64,
    /// The number of best alternatives that a simulated Hard reply checks
    /// against the seed plan. Zero turns the check off.
    pub hard_reply_top: usize,
    /// The largest number of exposed units that get reroute plans in one
    /// decision.
    #[serde(skip_serializing_if = "is_zero")]
    pub reroute_units: usize,
    /// The largest number of reroute plans for one exposed unit.
    #[serde(skip_serializing_if = "is_zero")]
    pub reroute_orders: usize,
    /// How far below the seed score an alternative can be and still enter the
    /// simulated Hard reply check, in funds.
    ///
    /// Only the reply check can choose such an alternative. Without the
    /// check, an alternative must still be better than the seed plan.
    #[serde(skip_serializing_if = "is_zero_funds")]
    pub reply_window: f64,
    /// Whether the planner adds plans that use a commander power first.
    ///
    /// The Hard policy ranks a power below captures, so it can use a power
    /// after some of its attacks and moves. A power changes only the orders
    /// after it. For each legal power, the plan uses that power first and the
    /// Hard policy plays the rest of the turn.
    ///
    /// With the power policy ([`crate::agents::Weights::power_policy`]), the
    /// planner does not make these plans. [`TurnPlanner::placements`] makes the power
    /// plans.
    #[serde(skip_serializing_if = "is_false")]
    pub power_first: bool,
    /// The score of active duels without fog, fitted to human replays.
    ///
    /// When present, it replaces [`PlannerConfig::eval_weights`] at every
    /// search leaf and reroute screen of such a game. Terminal positions and
    /// other games keep the stock score.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_score: Option<ReplayScore>,
    /// Whether the agent remembers the enemy in fog ([`crate::fog`]).
    ///
    /// The Hard policy of each own turn, simulated or played, then reads the
    /// threat of enemy positions known in this turn. The planner models
    /// hidden captures and remembers property owners. Production keeps the
    /// v6 estimate of enemy composition. A game without fog does not change.
    #[serde(skip_serializing_if = "is_false")]
    pub fog_memory: bool,
    /// Continue a plan when unit names change and all game facts remain equal.
    #[serde(skip_serializing_if = "is_false")]
    pub reuse_equivalent_positions: bool,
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
    ///   power. If it finds one, it plays it. The reply check does the same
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
    /// drops its line from the reply check. With this switch, such a
    /// property has the points of an untouched property in the position of
    /// the planner, before it plans and before it compares the view with
    /// the plan. A game without fog does not change.
    #[serde(skip_serializing_if = "is_false")]
    pub fog_repair: bool,
    /// Whether the simulated enemy reply follows a line that ends with an
    /// explicit end of the turn.
    ///
    /// The reply check applies a second end of the turn after a line whose
    /// last play is the end of the turn, and that second end passes the
    /// enemy turn: the simulated enemy does nothing. The greedy policy plays
    /// such an end of the turn on the last two days of a game with a day
    /// limit when it saves its funds. With this switch, the reply check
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
    /// Whether the reply check values our capture of an enemy decisive
    /// property that completes in our next turn ([`contest::run_bonus`]).
    #[serde(skip_serializing_if = "is_false")]
    pub run: bool,
    /// The rollout check that replaces the simulated Hard reply check
    /// ([`RolloutConfig`]). `None` keeps the reply check.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollout: Option<RolloutConfig>,
    /// Whether a game of more than two live seats models every seat that
    /// moves before our next turn. Two live seats play as without it.
    #[serde(skip_serializing_if = "is_false")]
    pub rounds: bool,
}

/// A check of the best lines that plays more turns after each line.
///
/// It replaces the simulated Hard reply check of
/// [`PlannerConfig::hard_reply_top`]. The seed plan and the best
/// [`RolloutConfig::top`] other lines by score enter. From the end of each
/// line, the greedy policy of the planner ([`PlannerConfig::baseline`],
/// with the move model when its weights have one) plays
/// [`RolloutConfig::turns`] whole turns, alternating sides: the enemy, then
/// the own side, then the enemy. Each turn includes the builds and the
/// powers that the greedy policy plays. With [`RolloutConfig::openings`],
/// each turn first plays the opening plays that the planner would put before
/// the greedy policy in its seed plan for that side
/// ([`TurnPlanner::rollout_opening`]). The position after the last turn is
/// scored with the leaf score, and the line with the best value wins. With
/// two turns or more, when that position is at the start of an enemy turn,
/// the score subtracts the reply estimate, as the score of a line does. A
/// line ends at the start of the enemy turn, or with the game, so each
/// rollout turn is a new turn of its side and starts its own turn so far.
/// The first rollout turn is the enemy turn, unless the extra end of the
/// turn below passes it.
///
/// The check reads only the position that the planner plans on: in fog,
/// the observed position of the planning seat, as the reply check does.
/// Simulation uses mean luck, and the greedy policy takes the order with the
/// highest utility, so each line has one rollout.
///
/// With [`PlannerConfig::contest`] and [`PlannerConfig::run`], the value of
/// a position at the start of our turn, after a rollout of one or three
/// turns, has the contest terms of the reply check
/// ([`TurnPlanner::contest_value`]). A rollout of one turn with no opening
/// plays is that reply check. A rollout of two turns ends at the
/// start of an enemy turn, where the reply estimate subtracted from the
/// value has the contest terms of the estimate
/// ([`reply::ReplyOptions::contest`]).
///
/// With [`PlannerConfig::last_days`], a line that ends with an explicit end
/// of the turn gets no extra end of the turn, as in the reply check, so the
/// first rollout turn is the enemy turn. The rollouts do not spend the node
/// budget; [`RolloutConfig::top`] bounds them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct RolloutConfig {
    /// The whole turns played after the own turn of a line. One is the
    /// enemy reply only, two add an own turn, three add another enemy turn.
    pub turns: u8,
    /// The number of best lines other than the seed plan that get rollouts.
    /// Zero checks every line that is inside the reply window.
    pub top: usize,
    /// Whether each rollout turn plays the opening plays of the planner for
    /// its side before the greedy policy: a capture that wins at once, the
    /// power and the captures of a swing turn, the ferry plays and the moves
    /// of the march plan, with the powers that the march plan holds.
    pub openings: bool,
}

impl RolloutConfig {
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
    /// The first planner configuration.
    pub const V1: Self = Self {
        identifier: "planner-v1",
        baseline: crate::profile::HARD_V2_CONFIG,
        eval_weights: EvalWeights {
            exposure: 0.0,
            front: 0.25,
            ..EvalWeights::STANDARD
        },
        property_values: PropertyValues::STANDARD,
        reply_weight: 1.0,
        kill_plans: 6,
        safety_plans: 3,
        block_plans: 3,
        plans_per_turn: 12,
        turn_work: None,
        duel_turn_work: None,
        seed_margin: 0.0,
        hard_reply_top: 0,
        reroute_units: 0,
        reroute_orders: 0,
        reply_window: 0.0,
        power_first: false,
        replay_score: None,
        fog_memory: false,
        reuse_equivalent_positions: false,
        ferry: false,
        march: false,
        fog_repair: false,
        last_days: false,
        contest: false,
        march_guard: false,
        run: false,
        rollout: None,
        rounds: false,
    };

    /// The first configuration with a simulated Hard reply check.
    pub const V2: Self = Self {
        identifier: "planner-v2",
        hard_reply_top: 2,
        ..Self::V1
    };

    /// The production configuration: planner-v2 with a work limit for each
    /// turn.
    pub const V3: Self = Self {
        identifier: "planner-v3",
        turn_work: Some(TURN_WORK),
        ..Self::V2
    };

    /// planner-v3 with reroute plans and a wider simulated Hard reply check.
    ///
    /// It evaluates more plans than planner-v3. Use a node budget of
    /// [`NodeBudget::THIRTY_TWO`] and the work threshold
    /// [`TURN_WORK_V4`].
    pub const V4: Self = Self {
        identifier: "planner-v4",
        turn_work: Some(TURN_WORK_V4),
        hard_reply_top: 4,
        reroute_units: 3,
        reroute_orders: 3,
        reply_window: 5_000.0,
        ..Self::V3
    };

    /// planner-v4 with power plans, on the scoring of
    /// [`crate::profile::HARD_V3_CONFIG`], which adds a build floor.
    ///
    /// It uses the same node budget and work threshold as planner-v4.
    pub const V5: Self = Self {
        identifier: "planner-v5",
        baseline: crate::profile::HARD_V3_CONFIG,
        power_first: true,
        ..Self::V4
    };

    /// planner-v5 with the position score fitted to human replays.
    ///
    /// The plan generators, reply checks and work limits are those of
    /// planner-v5.
    pub const V6: Self = Self {
        identifier: "planner-v6",
        replay_score: Some(ReplayScore::CUP_3_4),
        ..Self::V5
    };

    /// Planner v6 with plan reuse after equivalent observation projections.
    pub const V6_CANONICAL: Self = Self {
        identifier: "planner-v6-canonical",
        reuse_equivalent_positions: true,
        ..Self::V6
    };

    /// Planner v6 with plan reuse after unit IDs change in an observation.
    pub const V7: Self = Self {
        identifier: "planner-v7",
        reuse_equivalent_positions: true,
        ..Self::V6
    };

    /// planner-v7 with no work threshold, and approximately four times as
    /// many plans and reply checks.
    ///
    /// One plan can use up to 212 nodes, so use a node budget of 256.
    pub(crate) const V7_WIDE: Self = Self {
        identifier: "planner-v7-wide",
        turn_work: None,
        plans_per_turn: 48,
        kill_plans: 24,
        safety_plans: 12,
        block_plans: 12,
        reroute_units: 12,
        reroute_orders: 12,
        hard_reply_top: 16,
        reply_window: 20_000.0,
        ..Self::V7
    };

    /// planner-v7-wide with these additions:
    ///
    /// - The greedy policy of the seed plan, the fallback and the simulated
    ///   replies uses [`crate::profile::V8_GREEDY_CONFIG`]: the build model
    ///   and its range term, the commander effects, the power policy and the
    ///   firing positions of indirect units.
    /// - The ferry ([`PlannerConfig::ferry`]).
    /// - The march plan ([`PlannerConfig::march`]).
    ///
    /// A power that the march plan holds gets no plan at a later
    /// position, and on a swing turn the power stays first. Use a node budget
    /// of 256.
    pub const V8: Self = Self {
        identifier: "planner-v8",
        baseline: crate::profile::V8_GREEDY_CONFIG,
        ferry: true,
        march: true,
        ..Self::V7_WIDE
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
    ///   move model with the next-unit model, which chooses
    ///   which unit acts next ([`crate::agents::Weights::move2`] and
    ///   [`crate::agents::Weights::move2_order`]), on the scoring of
    ///   planner-v8 that plays the last two days and, on a map with no
    ///   headquarters, gives every lab, of any owner, the headquarters
    ///   weights ([`crate::agents::Weights::decisive_labs`]). Each simulated
    ///   line, reply and rollout turn keeps its own turn so far.
    /// - The contest of decisive captures: [`PlannerConfig::fog_repair`],
    ///   [`PlannerConfig::last_days`], [`PlannerConfig::contest`],
    ///   [`PlannerConfig::march_guard`] and [`PlannerConfig::run`].
    /// - The rollout check of three turns ([`RolloutConfig::THREE_TURNS`]) in
    ///   place of the Hard reply check.
    /// - The work thresholds [`TURN_WORK_V9`] and [`DUEL_TURN_WORK_V9`].
    ///
    /// Use a node budget of 256. The rollouts do not spend it, and a turn
    /// takes several times as long as a turn of planner-v8-move.
    pub const V9: Self = Self {
        identifier: "planner-v9",
        turn_work: Some(TURN_WORK_V9),
        duel_turn_work: Some(DUEL_TURN_WORK_V9),
        baseline: crate::profile::V9_GREEDY_CONFIG,
        fog_repair: true,
        last_days: true,
        contest: true,
        march_guard: true,
        run: true,
        rollout: Some(RolloutConfig::THREE_TURNS),
        ..Self::V8
    };

    /// planner-v9 that models every seat of a round in games of more than
    /// two live seats. The same as planner-v9 with two.
    pub const V9_NSEAT: Self = Self {
        identifier: "planner-v9-nseat",
        baseline: crate::profile::V9_TEAMS_GREEDY_CONFIG,
        rounds: true,
        ..Self::V9
    };

    /// planner-v6 with the fog memory.
    pub const V6_FOG: Self = Self {
        identifier: "planner-v6-fog",
        fog_memory: true,
        ..Self::V6
    };

    /// The work threshold of a turn in `state`.
    fn work_limit(&self, state: &State) -> Option<u64> {
        self.duel_turn_work
            .filter(|_| state.players.len() <= 2)
            .or(self.turn_work)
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

/// The work threshold of [`PlannerConfig::V3`], in simulated greedy decisions.
pub const TURN_WORK: u64 = 1_000;

/// The work threshold of [`PlannerConfig::V4`], in simulated greedy decisions
/// and reroute screens.
pub const TURN_WORK_V4: u64 = 2_000;

/// The work threshold of [`PlannerConfig::V8_MOVE`], in simulated greedy
/// decisions and reroute screens.
///
/// It keeps the longest turns of maps for five and six seats below 5 seconds
/// in Wasm, where one decision takes up to 0.22 ms. Games of two seats rarely
/// reach it.
pub const TURN_WORK_V8_MOVE: u64 = 20_000;

/// The work threshold of [`PlannerConfig::V9`] with more than two seats, in
/// simulated greedy decisions and reroute screens.
///
/// It keeps the longest turns of maps for five and six seats near 10 seconds
/// in Wasm, where one decision of such a turn takes 0.4 to 0.7 ms, and up to
/// 1.2 ms in fog.
pub const TURN_WORK_V9: u64 = 8_000;

/// The work threshold of [`PlannerConfig::V9`] in a match of two seats, for
/// turns near the same time: one decision of the longest turns takes 0.4 ms.
pub const DUEL_TURN_WORK_V9: u64 = 16_000;

/// Which generator made a plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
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
    /// Plans where the seed won.
    pub chose_seed: u64,
    /// Plans where a kill plan won.
    pub chose_kill: u64,
    /// Plans where a safety plan won.
    pub chose_safety: u64,
    /// Plans where a block plan won.
    pub chose_block: u64,
    /// Plans where a reroute plan won.
    #[serde(default)]
    pub chose_reroute: u64,
    /// Plans where a power plan won.
    #[serde(default)]
    pub chose_power: u64,
    /// Plans where a winning capture of [`march::win_now`] won.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub chose_march: u64,
    /// Plans where a contest plan of [`contest::plays`] won.
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub chose_contest: u64,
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
    /// Plans with a rollout check ([`PlannerConfig::rollout`]).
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
            chose_seed,
            chose_kill,
            chose_safety,
            chose_block,
            chose_reroute,
            chose_power,
            chose_march,
            chose_contest,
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
        self.chose_seed += chose_seed;
        self.chose_kill += chose_kill;
        self.chose_safety += chose_safety;
        self.chose_block += chose_block;
        self.chose_reroute += chose_reroute;
        self.chose_power += chose_power;
        self.chose_march += chose_march;
        self.chose_contest += chose_contest;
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
    replay: Option<ReplayReader>,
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
    /// Build the planner with the first configuration.
    pub fn from_seed(seed: u64) -> Self {
        Self::with_config(seed, PlannerConfig::V1)
    }

    /// Build the planner with an explicit configuration.
    pub fn with_config(seed: u64, config: PlannerConfig) -> Self {
        Self {
            config,
            seed,
            fallback: config.baseline.build_greedy(seed),
            rollout: None,
            observed: None,
            evaluator: Evaluator::new(config.eval_weights),
            replay: config.replay_score.map(|score| {
                ReplayReader::new(score)
                    .with_commander_effects(config.baseline.weights.commander_effects)
            }),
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
        }
    }

    /// Read one view into the fog memory, when the configuration has one.
    fn remember(&mut self, view: &Observation) {
        if self.config.fog_memory {
            self.memory.update(view);
        }
    }

    /// The estimate of the fog memory for the position in `session`.
    ///
    /// The estimate is made again only after the memory changes.
    fn fog_estimate(&mut self, session: &Session) -> Option<Arc<FogEstimate>> {
        if !self.config.fog_memory || !session.state().settings.fog {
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

    fn may_plan(&self, state: &State) -> bool {
        if self.plans_this_turn >= self.config.plans_per_turn {
            return false;
        }
        self.config
            .work_limit(state)
            .is_none_or(|limit| self.work_this_turn < limit)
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
        let work_left = self
            .config
            .work_limit(session.state())
            .map(|limit| limit.saturating_sub(self.work_this_turn));
        let modeled = (self.config.fog_memory && session.state().settings.fog)
            .then(|| Session::new(self.memory.planning_state(session.state())));
        let planning = modeled.as_ref().unwrap_or(session);
        let mut planner = TurnPlanner {
            config: &self.config,
            played: &self.played,
            rollout: self.rollout.take(),
            seed: Rng::mix(self.seed ^ u64::from(self.plans_this_turn)),
            seat,
            evaluator: &mut self.evaluator,
            replay: self.replay.as_mut(),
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
        let positions = line_positions(planning, &line.plays, modeled.is_some())?;
        match line.generator {
            Generator::Seed => self.stats.chose_seed += 1,
            Generator::Kill => self.stats.chose_kill += 1,
            Generator::Safety => self.stats.chose_safety += 1,
            Generator::Block => self.stats.chose_block += 1,
            Generator::Reroute => self.stats.chose_reroute += 1,
            Generator::Power => self.stats.chose_power += 1,
            Generator::March => self.stats.chose_march += 1,
            Generator::Contest => self.stats.chose_contest += 1,
        }
        self.plan = line.plays;
        self.positions = positions;
        self.next = 0;
        Some(())
    }
}

impl PlannerAgent {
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
        let on_plan = self.positions.get(self.next).is_some_and(|expected| {
            if self.config.reuse_equivalent_positions {
                position::matches(expected, session.state())
            } else {
                expected == session.state()
            }
        });
        if !on_plan {
            if !self.positions.is_empty() {
                self.stats.mismatches += 1;
            }
            self.plan.clear();
            self.positions.clear();
            self.next = 0;
            let fog = self.fog_estimate(session);
            if !self.may_plan(session.state()) || self.build(session, budget, fog.clone()).is_none()
            {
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
                let modeled = (self.config.fog_memory && session.state().settings.fog)
                    .then(|| Session::new(self.memory.planning_state(session.state())));
                return self
                    .fallback
                    .act_in_session(modeled.as_ref().unwrap_or(session));
            }
        }
        let mut play = self.plan.get(self.next).copied();
        if on_plan && self.config.reuse_equivalent_positions {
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
    /// The unit orders of this turn before the position of the plan. Each
    /// own line starts from it, for a greedy policy that reads the turn so
    /// far.
    played: &'a TurnLog,
    seed: u64,
    seat: PlayerIdx,
    evaluator: &'a mut Evaluator,
    replay: Option<&'a mut ReplayReader>,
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
        let teams = self.rounds(session.state());
        match self.replay.as_deref_mut() {
            Some(replay) if ReplayScore::applies(session.state()) => {
                Evaluator::terminal_value(session.state(), self.seat)
                    .unwrap_or_else(|| replay.value_in(session, self.seat))
            }
            Some(replay) if teams && ReplayScore::applies_to_teams(session.state()) => {
                Evaluator::terminal_value(session.state(), self.seat)
                    .unwrap_or_else(|| replay.team_value_in(session, self.seat))
            }
            _ => self.evaluator.value_in(session, self.seat),
        }
    }

    /// [`PlannerConfig::rounds`] when `state` has more than two live seats.
    fn rounds(&self, state: &State) -> bool {
        self.config.rounds && live_seats(state) > 2
    }

    fn plan(&mut self, root: &Session) -> Option<Line> {
        let mut session = Session::new(root.state().clone());
        // The opening plays come first in the lines of this call. On a swing
        // turn they are the power and its captures, then the ferry plays.
        // On other turns they are the ferry plays, then the moves of the march
        // plan that steer capturers. The line of a capture that wins at once
        // has no opening plays. An alternative can leave out some opening
        // plays ([`alternative_plays`]). `fixed` is the number of opening plays
        // that every alternative keeps: the power and the captures of a swing
        // turn.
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
        let mut best = seed;
        let seed_score = best.score;

        // Each alternative is the generator, the prefix, whether the opening
        // plays that `alternative_plays` keeps go before the prefix, and
        // whether it puts the power later than the seed plan does. A prefix
        // that copies the seed plan already has the opening plays.
        let mut alternatives: Vec<(Generator, Vec<Play>, bool, bool)> = Vec::new();
        let placing = self.config.baseline.weights.power_policy;
        if placing && !self.out_of_work() {
            // The power plans come first: they are few, and a work limit must
            // not stop them.
            alternatives.extend(
                self.placements(&session, &best)
                    .into_iter()
                    .map(|(prefix, opening, later)| (Generator::Power, prefix, opening, later)),
            );
        }
        // With the power first, the other plans also use the power of the
        // seed plan before their own orders, except a plan that uses a power
        // of its own ([`alternative_plays`]). On a swing turn of the march
        // plan, the opening plays start with the power already, so the plans
        // do not add a second power.
        let swing_fired = self.march.swing_fired;
        let first_power = (placing && !swing_fired)
            .then(|| {
                best.plays.iter().find(|play| match play.kind() {
                    OrderKind::Power(level) => {
                        crate::power::power_use(true, session.state(), self.seat, level)
                            == crate::power::PowerUse::First
                    }
                    _ => false,
                })
            })
            .flatten()
            .copied();
        if !self.out_of_work() && self.config.kill_plans > 0 {
            let options = combat::attack_options(&session);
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
                        alternatives.push((Generator::Contest, plays, true, false));
                    }
                }
            }
            for mut plan in combat::plans(&kills, self.config.kill_plans) {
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
                    alternatives.push((Generator::Kill, plays, true, false));
                }
            }
        }
        if self.out_of_work() {
            return Some(best);
        }
        if self.config.power_first && !placing {
            // A power that the march plan holds gets no plan. With no
            // march plan, as in the earlier configurations, each power gets a
            // plan.
            let hold = self.march.hold;
            alternatives.extend(
                powers(&session)
                    .filter(|play| best.plays.first() != Some(play))
                    .filter(|play| match play.kind() {
                        OrderKind::Power(level) => {
                            !hold.is_some_and(|hold| hold.holds(self.seat, level))
                        }
                        _ => true,
                    })
                    .map(|play| (Generator::Power, vec![play], true, false)),
            );
        }
        for unit in best.reply.destroyed.iter().take(self.config.safety_plans) {
            if let Some(play) = hold(&session, *unit) {
                alternatives.push((Generator::Safety, vec![play], true, false));
            }
        }
        for cell in best.reply.threatened.iter().take(self.config.block_plans) {
            if let Some(play) = block(&session, self.seat, *cell) {
                alternatives.push((Generator::Block, vec![play], true, false));
            }
        }
        if self.config.contest {
            alternatives.extend(
                contest::plays(&session, self.seat, &best.reply.threatened)
                    .into_iter()
                    .filter(|play| best.plays.first() != Some(play))
                    .map(|play| (Generator::Contest, vec![play], true, false)),
            );
        }
        // Reroutes come last: a block can save the headquarters, and a work
        // limit must not stop it.
        for play in self.reroutes(&mut session, &best) {
            alternatives.push((Generator::Reroute, vec![play], true, false));
        }

        let better = seed_score + self.config.seed_margin;
        let mut contenders: Vec<Line> = Vec::new();
        let seed_meter = self.meter_term(&best.end_state);
        for (generator, prefix, opening_first, later) in alternatives {
            if self.out_of_work() {
                break;
            }
            // A prefix that puts the power later has no opening plays and no
            // seed power: it copies the seed plan.
            let prefix = if opening_first {
                let power = if later { None } else { first_power };
                alternative_plays(root.state(), &opening, fixed, power, prefix)
            } else {
                prefix
            };
            let Some(mut line) = self.line(&mut session, generator, &prefix) else {
                continue;
            };
            if later {
                line.penalty = POWER_LATER_MARGIN + self.meter_term(&line.end_state) - seed_meter;
                line.score -= line.penalty;
            }
            if line.score > better - self.config.reply_window {
                contenders.push(line);
            }
        }
        contenders.sort_by(|left, right| right.score.total_cmp(&left.score));
        // Without the reply check, only a contender above the seed can win.
        let unchecked = |contenders: Vec<Line>, seed: Line| {
            Some(
                contenders
                    .into_iter()
                    .find(|line| line.score > better)
                    .unwrap_or(seed),
            )
        };
        if contenders.is_empty() {
            return Some(best);
        }
        if let Some(rollout) = self.config.rollout {
            if self.work_left.is_some_and(|left| self.work >= left) {
                return unchecked(contenders, best);
            }
            return Some(self.rollout_check(&mut session, best, contenders, rollout));
        }
        if self.config.hard_reply_top == 0 {
            return unchecked(contenders, best);
        }

        // Play the Hard reply for the seed and the best contenders, and keep
        // the line with the best position after that reply. A line with a
        // later power position must also gain its penalty there.
        if self.out_of_work() || self.nodes_left < 2 {
            return unchecked(contenders, best);
        }
        contenders.truncate(self.config.hard_reply_top.min(self.nodes_left as usize - 1));
        let Some(mut best_value) = self.replied_value(&mut session, &best) else {
            return unchecked(contenders, best);
        };
        for line in contenders {
            if self.out_of_work() {
                break;
            }
            if let Some(value) = self.replied_value(&mut session, &line)
                && value - line.penalty > best_value
            {
                best_value = value - line.penalty;
                best = line;
            }
        }
        Some(best)
    }

    /// The power meter term of the replay score in `state`, or zero when the
    /// replay score does not apply.
    fn meter_term(&self, state: &State) -> f64 {
        match self.replay.as_deref() {
            Some(replay) if ReplayScore::applies(state) => replay.meter_term(state, self.seat),
            Some(replay) if self.rounds(state) && ReplayScore::applies_to_teams(state) => {
                replay.team_meter_term(state, self.seat)
            }
            _ => 0.0,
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
    /// Each prefix comes with two flags: whether the opening plays go before
    /// it, and whether it puts the power later than the seed plan does. A
    /// prefix that copies the seed plan has the opening plays already.
    ///
    /// Known limit: the prefixes after the attacks and after the unit orders
    /// keep only the first play of each unit, and no build. Thus they do not
    /// keep the unload of a ferry or the build of its transport, and the Hard
    /// policy must find these orders again.
    fn placements(&self, session: &Session, seed: &Line) -> Vec<(Vec<Play>, bool, bool)> {
        // On a swing turn of the march plan, the opening plays start with the
        // power and the captures that need it. The placement does not move
        // that power.
        if self.march.swing_fired {
            return Vec::new();
        }
        let mut prefixes: Vec<(Vec<Play>, bool, bool)> = Vec::new();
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
                prefixes.push((vec![power], true, false));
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
                prefixes.push((prefix, false, true));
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
                prefixes.push((prefix, false, true));
            }
            if !builds.is_empty() && !units.is_empty() {
                let mut prefix = units;
                prefix.extend(builds);
                prefix.push(power);
                prefixes.push((prefix, false, true));
            }
        }
        prefixes.dedup();
        prefixes
    }

    /// Other orders for the units that the seed plan leaves most exposed.
    ///
    /// For each exposed unit, the planner applies each legal wait, capture,
    /// and attack of that unit alone, ends the turn, and scores the position
    /// as a complete line is scored. Other units do not move in this screen.
    /// The screen keeps the best order of each kind: one wait, one capture,
    /// and one attack for each target. Many waits often get the same score,
    /// and the plans must not all be retreats. The best of these orders that
    /// are not in the seed plan are returned. Each screened order is one unit
    /// of work. The session is back at its start position when this returns.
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
        let mut plays = Vec::new();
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
                if self.work_left.is_some_and(|left| self.work >= left) {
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
            plays.extend(
                scored
                    .into_iter()
                    .take(self.config.reroute_orders)
                    .map(|(_, play)| play),
            );
        }
        plays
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
        self.nodes_left == 0 || self.work_left.is_some_and(|left| self.work >= left)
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
        if rollout.top > 0 {
            contenders.truncate(rollout.top);
        }
        let work = self.work;
        let Some(seed_value) = self.rolled_value(session, &seed, rollout) else {
            let better = seed.score + self.config.seed_margin;
            return contenders
                .into_iter()
                .find(|line| line.score > better)
                .unwrap_or(seed);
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
            if self.work_left.is_some_and(|left| self.work >= left) {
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
        let mut hard = self
            .rollout
            .take()
            .unwrap_or_else(|| self.config.baseline.build_greedy(self.seed));
        hard.restart(Rng::mix(self.seed ^ 0x5eed));
        hard.set_viewer(Some(self.seat));
        // For a greedy policy that reads the turn so far, each rollout turn
        // keeps its own log ([`TurnLog`]).
        let logged = self.config.baseline.weights.uses_turn_log();
        let mut entropy = MeanLuck;
        let root = session.state().clone();
        session.reset(line.end_state.clone());
        // A node is counted for the statistics only: the rollouts do not
        // spend the node budget.
        self.nodes_left = self.nodes_left.saturating_sub(1);
        let result = (|| {
            if !matches!(session.state().match_state, Match::Active { .. }) {
                return Some(self.leaf_value(session));
            }
            // Keep the extra boundary that command replay applies after
            // EndTurn, as the reply check does: without the last days switch
            // only ([`PlannerConfig::last_days`]).
            if !self.config.last_days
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
                session.apply(end, &mut entropy, &mut ()).ok()?;
            }
            // In rounds, the rollout plays the other seats up to our next turn.
            let rounds = self.rounds(session.state());
            let turns = if rounds {
                session.state().players.len()
            } else {
                usize::from(rollout.turns)
            };
            for _ in 0..turns {
                if !matches!(session.state().match_state, Match::Active { .. }) {
                    break;
                }
                let side = session.state().turn.active_player.clone();
                let seat = session.state().players.seat(&side)?;
                let own = seat == self.seat;
                if rounds && own {
                    break;
                }
                // Each rollout turn is a new turn of its side: a line ends
                // at the start of the enemy turn, or with the game. So the
                // turn so far starts empty.
                if logged {
                    hard.clear_turn_log();
                }
                hard.set_fog(if own { self.fog.clone() } else { None });
                let opening = if rollout.openings {
                    let (plays, hold) = self.rollout_opening(session, seat);
                    hard.set_power_hold(hold);
                    plays
                } else {
                    hard.set_power_hold(self.march.hold);
                    // As the reply check: the enemy plays a capture that
                    // wins at once before the greedy policy.
                    if self.config.march
                        && !own
                        && !march::decisive_powers(session.state(), seat).is_empty()
                    {
                        march::win_now(session, seat).unwrap_or_default()
                    } else {
                        Vec::new()
                    }
                };
                for play in opening {
                    if session.state().turn.active_player != side
                        || !matches!(session.state().match_state, Match::Active { .. })
                    {
                        break;
                    }
                    // A play can become illegal after an earlier one. Skip it.
                    let Some(order) = play_order(session, &play) else {
                        continue;
                    };
                    self.work += 1;
                    // The opening plays are part of the turn, so they join
                    // the turn so far of the greedy policy after them.
                    let entry = logged
                        .then(|| LogEntry::of_order(session.state(), order))
                        .flatten();
                    if session.apply(order, &mut entropy, &mut ()).is_err() {
                        continue;
                    }
                    if let Some(entry) = entry {
                        hard.push_turn_log(entry);
                    }
                }
                while session.state().turn.active_player == side
                    && matches!(session.state().match_state, Match::Active { .. })
                {
                    self.work += 1;
                    let order = match hard.order_in_session_with(session, &mut self.decisions) {
                        Some(order) => order,
                        None => session
                            .resolve(&Command::EndTurn {
                                player: side.clone(),
                            })
                            .ok()?,
                    };
                    let entry = logged
                        .then(|| LogEntry::of_order(session.state(), order))
                        .flatten();
                    session.apply(order, &mut entropy, &mut ()).ok()?;
                    if let Some(entry) = entry {
                        hard.push_turn_log(entry);
                    }
                }
            }
            let leaf = self.leaf_value(session);
            // At the start of our turn, the value has the contest terms of
            // the reply check ([`TurnPlanner::contest_value`]).
            let mut value = self.contest_value(session, leaf);
            // At the start of an enemy turn, the value subtracts the reply
            // estimate, as the score of a line does. One turn keeps the value
            // of the Hard reply check, which never subtracts it.
            if (rollout.turns > 1 || rounds)
                && matches!(session.state().match_state, Match::Active { .. })
                && session
                    .state()
                    .players
                    .seat(&session.state().turn.active_player)
                    != Some(self.seat)
            {
                value -= self.config.reply_weight * self.reply_estimate(session).total();
            }
            Some(value)
        })();
        session.reset(root);
        self.rollout = Some(hard);
        self.rollout_stats.failed += u64::from(result.is_none());
        result
    }

    /// The opening plays of a rollout turn of `seat`, the active seat in
    /// `session`, and the powers that the turn holds.
    ///
    /// This mirrors the opening plays of [`TurnPlanner::plan`] for that seat:
    /// a capture that wins at once when one exists; otherwise, on a swing
    /// turn, the power and its captures; then the ferry plays and the moves
    /// of the march plan that steer capturers. The march plan of the own seat
    /// reads the meter rate of the planning seat. The enemy has no measured
    /// rate, so its plan and its swing rule act only when its meter can pay
    /// for the decisive power now.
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
    /// contest terms of the reply check: minus the loss of a decisive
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

    /// Play a Hard reply from the end of `line`, and value the result.
    ///
    /// The session is back at its start position when this returns.
    fn replied_value(&mut self, session: &mut Session, line: &Line) -> Option<f64> {
        let mut hard = self
            .rollout
            .take()
            .unwrap_or_else(|| self.config.baseline.build_greedy(self.seed));
        hard.restart(Rng::mix(self.seed ^ 0x5eed));
        hard.set_fog(None);
        hard.set_viewer(Some(self.seat));
        hard.set_power_hold(self.march.hold);
        // The reply is a new turn of the enemy, so its turn so far starts
        // empty.
        let logged = self.config.baseline.weights.uses_turn_log();
        if logged {
            hard.clear_turn_log();
        }
        let mut entropy = MeanLuck;
        let root = session.state().clone();
        session.reset(line.end_state.clone());
        let result = (|| {
            if !matches!(session.state().match_state, Match::Active { .. }) {
                self.nodes_left -= 1;
                return Some(self.leaf_value(session));
            }
            // Keep the extra boundary that command replay applies after EndTurn.
            if !self.config.last_days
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
                session.apply(end, &mut entropy, &mut ()).ok()?;
            }
            let enemy = session.state().turn.active_player.clone();
            // With the march switch, the enemy plays a capture that wins at
            // once before the Hard policy. The Hard policy does not always
            // find such a capture with a power, and the check must not miss
            // it. Only an enemy with a power that takes a property in one
            // capture does this, so the games of other commanders do not
            // change.
            if self.config.march
                && matches!(session.state().match_state, Match::Active { .. })
                && let Some(seat) = session.state().players.seat(&enemy)
                && !march::decisive_powers(session.state(), seat).is_empty()
                && let Some(plays) = march::win_now(session, seat)
            {
                for play in plays {
                    let order = play_order(session, &play)?;
                    self.work += 1;
                    let entry = logged
                        .then(|| LogEntry::of_order(session.state(), order))
                        .flatten();
                    session.apply(order, &mut entropy, &mut ()).ok()?;
                    if let Some(entry) = entry {
                        hard.push_turn_log(entry);
                    }
                }
            }
            while session.state().turn.active_player == enemy
                && matches!(session.state().match_state, Match::Active { .. })
            {
                self.work += 1;
                let order = match hard.order_in_session_with(session, &mut self.decisions) {
                    Some(order) => order,
                    None => session
                        .resolve(&Command::EndTurn {
                            player: enemy.clone(),
                        })
                        .ok()?,
                };
                let entry = logged
                    .then(|| LogEntry::of_order(session.state(), order))
                    .flatten();
                session.apply(order, &mut entropy, &mut ()).ok()?;
                if let Some(entry) = entry {
                    hard.push_turn_log(entry);
                }
            }
            self.nodes_left -= 1;
            let value = self.leaf_value(session);
            Some(self.contest_value(session, value))
        })();
        session.reset(root);
        self.rollout = Some(hard);
        result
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
        let friendly = session.state().turn.active_player.clone();
        let mut entropy = MeanLuck;
        let mut hard = self
            .rollout
            .take()
            .unwrap_or_else(|| self.config.baseline.build_greedy(self.seed));
        hard.restart(self.seed);
        hard.set_fog(self.fog.clone());
        hard.set_viewer(Some(self.seat));
        hard.set_power_hold(self.march.hold);
        // The turn so far of the line: the orders played in this turn, then
        // the orders of the line.
        let logged = self.config.baseline.weights.uses_turn_log();
        if logged {
            hard.set_turn_log(self.played);
        }
        let mut plays = Vec::new();
        let mut root = None;
        let mut prefix = prefix.iter();
        // With the power policy, a later power position copies orders that
        // the seed plan made with the power active, and some of them fail
        // without it. The line skips them. A commander with a power that lets
        // units act again uses that power last, so its lines do not skip a
        // failed order.
        let lenient = self.config.baseline.weights.power_policy
            && !crate::power::has_refresh_power(session.state(), self.seat);
        let mut work = 0;
        let decisions = &mut work;
        let result = (|| {
            loop {
                let state = session.state();
                if state.turn.active_player != friendly
                    || !matches!(state.match_state, Match::Active { .. })
                {
                    break;
                }
                // The turn so far of the greedy policy is the orders played
                // in this turn, then the orders of this line: in debug
                // builds, one entry for each unit order of either.
                if cfg!(debug_assertions) && logged {
                    let unit_orders = plays
                        .iter()
                        .filter(|play: &&Play| is_unit_order(play.kind()))
                        .count();
                    debug_assert_eq!(
                        hard.turn_log().len(),
                        self.played.len() + unit_orders,
                        "the turn so far of a line"
                    );
                }
                let next = loop {
                    match prefix.next() {
                        Some(play) => {
                            // A prefix play can become illegal after an
                            // earlier one, for example when its target is
                            // already destroyed. Skip it.
                            if let Some(order) = play_order(session, play) {
                                break Some((*play, order));
                            }
                        }
                        None => break None,
                    }
                };
                if next.is_none() {
                    *decisions += 1;
                }
                let from_prefix = next.is_some();
                let (play, order) = match next {
                    Some(next) => next,
                    None => match hard.order_in_session_with(session, &mut self.decisions) {
                        Some(order) => (Play::from_order(session, order)?, order),
                        None => {
                            let order = session
                                .resolve(&Command::EndTurn {
                                    player: friendly.clone(),
                                })
                                .ok()?;
                            let mark = session.apply(order, &mut entropy, &mut ()).ok()?;
                            root.get_or_insert(mark);
                            break;
                        }
                    },
                };
                let entry = logged
                    .then(|| LogEntry::of_order(session.state(), order))
                    .flatten();
                let mark = match session.apply(order, &mut entropy, &mut ()) {
                    Ok(mark) => mark,
                    // With the power first by default, a later power position
                    // copies orders that the seed plan made with the power
                    // active. Some of them fail without the power. Skip
                    // them, as an illegal prefix play is skipped.
                    Err(_) if from_prefix && lenient => continue,
                    Err(_) => return None,
                };
                if let Some(entry) = entry {
                    hard.push_turn_log(entry);
                }
                plays.push(play);
                root.get_or_insert(mark);
            }
            Some(())
        })();
        self.rollout = Some(hard);
        self.work += work;
        let scored = result.map(|()| {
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
        if let Some(mark) = root {
            session.rewind(mark);
        }
        let (score, reply, end_state) = scored?;
        Some(Line {
            generator,
            plays,
            end_state,
            score,
            reply,
            penalty: 0.0,
        })
    }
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

/// Whether the turn so far keeps an order of this kind
/// ([`crate::agents::move_policy2::ActionClass`]).
fn is_unit_order(kind: OrderKind) -> bool {
    crate::agents::move_policy2::ActionClass::of(kind).is_some()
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
/// the player's view, so modeled facts do not enter the comparison. The other
/// positions hold each enemy health as the player's view will show it, which
/// has no exact value.
fn line_positions(root: &Session, plays: &[Play], projected: bool) -> Option<Vec<State>> {
    let mut session = Session::new(root.state().clone());
    let friendly = session.state().turn.active_player.clone();
    let mut entropy = MeanLuck;
    let mut positions = Vec::with_capacity(plays.len() + 1);
    let predicted = |state: &State| -> Option<State> {
        if projected {
            let view =
                awvm::semantic::observe(&awvm::semantic::AwbwVisibility, state, &friendly).ok()?;
            awvm::query::reify(&view).ok()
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

#[cfg(test)]
mod tests;
