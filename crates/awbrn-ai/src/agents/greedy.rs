//! An agent that scores every legal play and takes the best one.
//!
//! One decision at a time, and the best one it can name from the position in
//! front of it. There is no plan for the turn and no search: the harness asks
//! again after every command, and the agent scores the new action space from
//! nothing. A unit that acts is spent, so a turn is the sequence of plays this
//! policy ranked highest, most valuable first.
//!
//! The ranking is a weighted sum, and the weights are ordered so that the
//! objectives above dominate the objectives below:
//!
//! 1. Capture a property that produces land units, and the nearer the better.
//! 2. Capture a property that produces air units.
//! 3. Finish a capture of a property that pays income.
//! 4. Unit value, in funds, won and lost in an exchange.
//! 5. Unit count.
//! 6. Capture a property that produces naval units.
//! 7. A capture that can finish within two turns, weighted heavily.
//!
//! Proximity is a decay over Manhattan distance rather than over movement
//! cost. A shortest-path field for each target on each play is what tier 2
//! pays for; a straight-line decay puts a unit on the tile of its reachable
//! set that is nearest its best target, which is the same answer on open
//! ground and a slightly worse one across a mountain.
//!
//! Against that sum the agent prices what a tile is exposed to. The threat
//! map ([`crate::threat`]) says what the enemy can take off each tile, by the
//! kind of unit that stands there, and every arrival pays it. That is what
//! stops the agent parking an artillery where a tank can reach it, and it is
//! what prices the reply to a trade: a tank that kills a weak soldier and
//! stops where three tanks can answer made a bad exchange, and the forecast
//! alone scores it as a good one.
//!
//! Under fog it also prices what a tile does to what either side can see. The
//! vision map ([`crate::vision`]) says which tiles are dark, so a play is
//! scored for the dark it lights — the mountain a soldier climbs, the ground a
//! recon covers — and for the cover it takes, which is the woods. Both are
//! zero with the board lit, and the map is not built there.

use std::collections::HashMap;
use std::sync::Arc;

use awvm::combat::{self, Forecast, Side};
use awvm::commander;
use awvm::ruleset::{self, MovementClass, Terrain, TerrainTrait, UnitKind};
use awvm::semantic::{
    CellIdx, Location, Observation, PlayerIdx, Pos, State, Tile, TileOwner, Unit,
};
use awvm::session::{
    AttackCandidate, LegalScope, LegalVisitor, Order, OrderKind, OrderMask, PositionKey, Session,
    TargetKind, UnitIdx,
};

use crate::agent::{Agent, NodeBudget, Play};
use crate::build_policy::BuildContext;
use crate::fog::FogEstimate;
use crate::map::ContestMap;
use crate::power::PowerUse;
use crate::rng::Rng;
use crate::threat::{self, ThreatMap};
use crate::vision::{Needs, VisionMap};

use super::move_policy::{self, ForecastValues, MoveCandidate, MoveContext, MoveModel, UnitBasis};
use super::move_policy2::{
    self, LogEntry, Move2Candidate, Move2Model, Policy2Context, Policy2Features, Policy2Outputs,
    TurnLog, UnitFeatures, UnitModel,
};

/// The minimum funds that make saving the final production opportunity useful.
const LATE_SAVE_MIN_FUNDS: u64 = 10_000;
/// The score of a useful save at the day limit.
const LATE_SAVE_SCORE: f64 = 100_000.0;
/// The score of a power that the power policy uses first. It is above the
/// score of every other order, also the capture of a headquarters.
const POWER_FIRST: f64 = 1.0e12;

/// What each objective is worth, in one place.
///
/// Every field is a score rather than a quantity, and only the ratios between
/// them mean anything. They are listed in the order of the priorities the
/// agent plays to, and a field below is smaller than the field above it by
/// enough that no sum of the lower ones outranks a single higher one.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Weights {
    /// A headquarters, once a unit is standing on it. Completing this capture
    /// wins the match outright, so it is not on the same scale as the
    /// properties below it and is not meant to be.
    pub hq: f64,
    /// A headquarters, as a place to walk to.
    ///
    /// The walk is scored separately from the capture, and far lower. An
    /// infantry that arrives alone at a defended headquarters captures
    /// nothing, so the match-winning weight belongs to the capture it
    /// completes and not to every tile pointed at it. At zero, which is the
    /// Amber Valley baseline, the headquarters has no
    /// general approach pull: it matters when a capturer can finish the
    /// capture, not merely because the tile is the match-winning objective.
    /// Positive values can restore an HQ rush when a different board calls
    /// for one.
    pub hq_approach: f64,
    /// A property that produces land units: the base.
    pub land: f64,
    /// A property that produces air units: the airport.
    pub air: f64,
    /// A property that pays income and produces nothing: the city.
    pub income: f64,
    /// A property that produces naval units: the port.
    pub naval: f64,
    /// A capturable property that neither produces nor pays: the com tower
    /// and the lab. The priorities do not name these, so they sit between the
    /// income properties and the naval ones.
    pub other_property: f64,

    /// How much of a property's weight standing on it and capturing is worth.
    pub capture: f64,
    /// The share of a property's weight added when the capture completes on
    /// this play. This is the "finish" in "finish capturing income": the
    /// property pays from the turn it changes hands, and a capture left half
    /// done pays nothing at all.
    pub capture_completion: f64,
    /// The share added when the capture cannot complete now but will complete
    /// on the next turn. Heavily weighted on purpose: it is the difference
    /// between a unit that is two turns from paying and one that is three.
    pub capture_two_turn: f64,
    /// The decay for each step between a tile and what pulls it, which is
    /// what "in close proximity" means here.
    ///
    /// The two fields do not measure a step the same way. [`CaptureFields`]
    /// measures turns, through the movement points a route really costs;
    /// [`Board::advance_field`] measures tiles of Manhattan distance, because
    /// its targets are enemy units, which move and can be of any class. A turn
    /// is worth several tiles, so one number serving both is a compromise and
    /// is the first thing to split if the sweep asks for it.
    pub proximity_decay: f64,
    /// The decay for each turn the enemy reaches a property before we do.
    ///
    /// This is the whole of what the contest map ([`crate::map::ContestMap`])
    /// prices. The capture field measures the distance from us and nothing
    /// else, so a property four turns away behind the enemy headquarters and
    /// one four turns away behind ours pull the same. They are not the same
    /// property: our soldier arrives at the first of them after theirs has
    /// taken it, with a base of theirs behind it building what kills him.
    ///
    /// One at no discount, which is the reading the agent shipped with and
    /// which builds no map at all. Below one a property the enemy stands
    /// nearer to pulls less, one decay for each turn of the deficit, and the
    /// deficit is capped at [`crate::map::MAX_DEFICIT`] turns.
    pub contest_decay: f64,

    /// One point of funds, as a score. This prices an exchange: damage dealt
    /// is the defender's cost scaled by the health removed, and damage taken
    /// is the same for the attacker.
    pub funds: f64,
    /// A unit gained or lost, on top of what it is worth in funds. This is
    /// what makes two half-health kills beat one whole-health one.
    pub unit_count: f64,
    /// What a strike is worth when the position cannot forecast it, as a
    /// share of the target's cost. A fogged defender's health is unknown, and
    /// a forecast against a guessed health would be a lie.
    pub blind_attack: f64,

    /// A capture-capable unit that has no property to walk to is worth less
    /// than one that has. This is added for each property that is neither
    /// held nor already claimed by a capturer of ours, over the number of
    /// capturers we hold, so it falls to nothing once the board is covered.
    pub capturer_shortfall: f64,
    /// The pull a unit that cannot capture feels toward the nearest enemy,
    /// scaled by that enemy's cost. Without it an army with no target in
    /// range stands still, and a greedy agent that never closes never trades.
    pub advance: f64,
    /// Stopping an enemy capturer, as a share of the weight of the property
    /// it stands on.
    ///
    /// A property is worth what it is worth whichever way it changes hands,
    /// so this is priced against the same weights a capture of ours is. It is
    /// what makes an enemy soldier standing on our base worth killing, when
    /// the funds it costs to replace say it is worth almost nothing: an
    /// infantry is 1000 funds and a base is not.
    ///
    /// The headquarters needs no special arm. `property_weight` already
    /// answers `hq` for it, so a soldier one turn from taking our
    /// headquarters outranks every other play on the board, which is what it
    /// is.
    pub deny: f64,
    /// The share of that when the property is neutral rather than ours.
    ///
    /// Denying a neutral property is worth less than holding one we already
    /// have: they gain it, but we have not lost anything we held.
    pub deny_neutral: f64,
    /// The decay for each further turn an enemy needs to finish its capture.
    ///
    /// A soldier that completes on its next turn is the emergency. One that
    /// needs four more turns is a problem for a later turn, and the board may
    /// answer it without a strike.
    pub deny_decay: f64,

    /// Standing on one of our own capturable properties, as a share of the
    /// weight of that property.
    ///
    /// This is the other half of [`Weights::deny`]. Denial pays to strike an
    /// enemy capturer that has already arrived; this pays to be there first.
    /// A property with a unit on it cannot be captured at all, so occupancy
    /// refuses a capture outright and costs nothing but a turn of that unit's
    /// time.
    ///
    /// The headquarters needs no special arm, exactly as denial needs none:
    /// `property_weight` already answers `hq` for it.
    pub hold: f64,
    /// The decay for each tile between the property and the nearest enemy
    /// unit that can capture it.
    ///
    /// Guarding everything is guarding nothing. A property no enemy capturer
    /// is near is worth almost nothing to stand on, and this is what says so
    /// without a cutoff that a unit one tile beyond steps over. Distance is
    /// measured in tiles, because step 5 measured turns against tiles for the
    /// capture field and the two tied.
    pub hold_decay: f64,

    /// One point of funds a tile is exposed to, as a score. It is priced
    /// level with a point of funds won in an exchange: ground the enemy can
    /// take a whole tank off is worth as much to avoid as a whole tank is
    /// worth to kill.
    pub threat: f64,
    /// The share of the deferred threat layer that is counted.
    ///
    /// The deferred layer is the ring an indirect unit opens only after it
    /// has spent a turn walking to a firing position, so it is ground that is
    /// safe to hold for one turn. Counting it whole gives an agent that never
    /// closes on an artillery, which is the one thing that answers one.
    pub deferred_threat: f64,

    /// One dark tile a play lights, as a score. **Fog only.**
    ///
    /// The count comes from the ruleset's own vision operators, so one weight
    /// prices every reading of vision the board holds: a soldier on a mountain
    /// counts the mountain's bonus, a recon counts its five tiles against a
    /// tank's three, and rain takes a tile off both. A tile that is already
    /// lit counts for nothing, so this pays to walk into the dark and not to
    /// stand in the light.
    ///
    /// It is priced per tile, and a recon in the open lights twenty or more of
    /// them, so the weight that pays for one scouting move is far below what
    /// a property is worth.
    pub scout: f64,
    /// Ending a move on terrain that hides the unit standing on it: the woods
    /// and the reef. **Fog only.**
    ///
    /// The threat map cannot state this. It prices what the enemy can take off
    /// a tile if it goes there, and a unit the enemy cannot see is one it does
    /// not go at. This is the other half of the vision term: the first pays to
    /// see, and this pays not to be seen.
    pub conceal: f64,
    /// How much of a dark tile's worth is where it is. **Fog only.**
    ///
    /// Measured at nothing on this board. A sweep over `scout` under fog read
    /// 0.5292, 0.5583, 0.5458 and 0.5000 at a quarter, a half, three quarters
    /// and the whole of it over 60 pairs, and the plateau at a half read
    /// 0.5417, 0.5433 and 0.4717 over three seeds of 150 — three readings that
    /// do not agree, which is the file's own test of a term that is not there.
    /// It is kept at nothing rather than deleted because the mechanism is one
    /// file and a rerun, and because the map analysis prices the same ground
    /// from the other side.
    ///
    /// At nothing every dark tile counts one: the fog in front of our
    /// headquarters and the fog in the corner behind us are the same tile, and
    /// a recon that walks away from the game lights as many of them as one
    /// that walks into it. At one a dark tile is worth only its nearness to a
    /// property, which is the ground both sides have to stand on. Between the
    /// two the term is a blend of the two readings.
    pub scout_focus: f64,
    /// The decay for each tile between a dark tile and the nearest property.
    ///
    /// Read only where [`Weights::scout_focus`] prices it. Tiles rather than
    /// turns, on the same reading as [`Weights::hold_decay`]: the question is
    /// how far the dark is from the ground worth holding, and a tile of it is
    /// a tile of it whatever walks there.
    pub scout_decay: f64,
    /// What one tile of a kind's vision is worth to build. **Fog only.**
    ///
    /// A recon sees five tiles and costs four thousand funds, and no other
    /// term in the scorer can tell it from a tank that sees three. Priced
    /// against the funds the build spends, on the same reading as
    /// [`Weights::funds_efficiency`], so that the vision is bought where it is
    /// cheap rather than on the dearest hull that carries it.
    pub scout_build: f64,

    /// What one point of the price of a unit is worth to build.
    ///
    /// This is the whole of what a build used to be worth, and it ranks the
    /// kinds by cost: the dearest kind a factory offers wins every time. It
    /// is kept as a weight rather than deleted because the two modes want
    /// different answers from it — a standard game is a race that cheap
    /// capturers win, and a fog game is a war that army value wins.
    pub build_cost: f64,
    /// What one point of funds an exchange is expected to win is worth when
    /// a unit is bought rather than when it fires.
    ///
    /// This is what a unit is *for*, and without it a unit is worth what it
    /// costs. Pricing a build by its price buys the dearest kind the factory
    /// offers: a mech where an infantry captures the same property at the
    /// same rate, and a missile — which has no weapon that reaches a ground
    /// unit at all — over an anti-air that answers the infantry the enemy
    /// actually fields.
    pub counter: f64,
    /// How much of a build is priced against the funds it spends.
    ///
    /// At nothing a kind is worth what it does. At one it is worth what it
    /// does for each thousand funds, which is what makes three infantry beat
    /// one mech. Between the two because both readings are true: funds are
    /// the constraint early, and the factories are the constraint late. It is
    /// nothing in every weighting below `army`, so that the weighting a
    /// published number was taken at reads the same as it did.
    pub funds_efficiency: f64,

    /// A commander power, whenever the position offers one. The power is
    /// worth more on some turns than on others, and reading which is a term
    /// this tier does not carry.
    pub power: f64,
    /// Resupplying the units around an APC.
    pub supply: f64,
    /// The lowest score that a legal build can have, when it is above zero.
    ///
    /// A build that scores at or below zero is never played, so its factory
    /// stays empty for the turn. The counter term reads the exchange of one
    /// strike against the enemy army, and a cheap kind can read below zero
    /// against an army of tanks. The unit is still worth more on the board
    /// than an empty factory. With a floor above zero, a build score below the
    /// floor maps onto a curve between zero and the floor. The curve keeps the
    /// order of the kinds, so the counter term still chooses the kind, but a
    /// build always beats the end of the turn. Zero turns the floor off.
    ///
    /// The field is left out of the serialized weights at zero, so the
    /// fingerprints of the earlier weightings do not change.
    #[serde(skip_serializing_if = "is_zero")]
    pub build_floor: f64,
    /// Whether the build model fitted to human builds chooses the unit kind
    /// at each production site ([`crate::build_policy`]).
    ///
    /// The greedy scores still decide whether and when a site builds. The
    /// model only decides which kind. See the production arm of the scorer.
    /// The field is left out of the serialized weights when it is false, so
    /// the fingerprints of the earlier weightings do not change.
    #[serde(skip_serializing_if = "is_false")]
    pub build_model: bool,
    /// The strength of the range term of the build model.
    ///
    /// When it is not zero, the utility of each indirect kind gets this value
    /// times the natural logarithm of the ratio of its maximum attack range
    /// under our commander to the range of its profile
    /// ([`crate::build_policy::range_bias`]). Grit thus buys more indirect
    /// units, and Max fewer. A commander that does not change the range is
    /// not changed. The field is left out of the serialized weights at zero.
    #[serde(skip_serializing_if = "is_zero")]
    pub build_range: f64,
    /// Whether the estimates read the rules of each commander from the
    /// engine.
    ///
    /// - The capture estimates read the capture bonus of the commander
    ///   ([`capture_strength`]). Sami takes 1.5 times her visible health,
    ///   and her super power takes a property in one turn. When false, a
    ///   unit takes its visible health off a property in each turn.
    /// - The threat maps of this policy and of the planner score read the
    ///   day-to-day attack, defense and range of each commander
    ///   ([`ThreatMap::set_commander_effects`]).
    ///
    /// A commander with no such rule is not changed. The field is left out
    /// of the serialized weights when it is false.
    #[serde(skip_serializing_if = "is_false")]
    pub commander_effects: bool,
    /// Whether the power policy decides when and where in the turn a legal
    /// commander power is used ([`crate::power::power_use`]).
    ///
    /// When true, a commander whose human players save for the super power
    /// holds the normal power. This policy uses each other power before all
    /// its other orders, except a power that lets units act again, which
    /// goes last. The planner adds plans with the power at later positions,
    /// and takes one only when it is better by a margin ([`crate::planner`]).
    /// The field is left out of the serialized weights when it is false.
    #[serde(skip_serializing_if = "is_false")]
    pub power_policy: bool,
    /// The value of a firing position of our indirect units, for each fund
    /// of the best strike that the unit can make from the tile on its next
    /// turn.
    ///
    /// An indirect unit cannot move and fire in one turn. Thus the tile where
    /// it stops at the end of the turn sets the targets of the next turn.
    /// The term adds to the pull of each tile the best expected damage, in
    /// funds, against one enemy unit in the attack range of the unit from
    /// that tile ([`Board::fire_fields`]). The exposure term still applies, so
    /// a tile that an enemy can attack costs the unit its threat. The term
    /// always reads the day-to-day attack and range of our commander; it does
    /// not need [`Weights::commander_effects`]. Zero turns the term off. The
    /// field is left out of the serialized weights at zero.
    #[serde(skip_serializing_if = "is_zero")]
    pub firing_positions: f64,
    /// The strength of the move model fitted to human unit orders
    /// ([`super::move_policy`]). Zero turns the model off.
    ///
    /// When it is not zero, the model chooses the order of each unit, and
    /// the greedy scores still decide which unit acts next. The utility of
    /// an order is the greedy part of the model plus this value times the
    /// other part. At one, the utility is the fitted model. The field is left
    /// out of the serialized weights at zero.
    ///
    /// In fog games, the policy uses the fog model
    /// ([`super::move_policy::fog_model`]) at the same strength.
    #[serde(skip_serializing_if = "is_zero")]
    pub move_policy: f64,
    /// Whether the policy keeps playing on the last two days.
    ///
    /// The generic tactical policy otherwise ends the turn at once on the
    /// day before the day limit and on the last day when the funds are at
    /// least 10,000, to save them. A game that reaches the day limit is
    /// decided by the properties held ([`awvm`] `day_limit_outcome`), so the
    /// funds are worth nothing then, and the turns that the rule skips can
    /// still capture, attack and defend. The field is left out of the
    /// serialized weights when it is false.
    #[serde(skip_serializing_if = "is_false")]
    pub play_last_days: bool,
    /// Whether every lab counts as a headquarters on a map with no
    /// headquarters.
    ///
    /// On such a map, a player who loses the last lab loses the match.
    /// Without this switch, a lab counts as a property that neither pays nor
    /// builds ([`Weights::other_property`]). With it, every lab on such a
    /// map, of any owner and whether or not it is a last lab, gets the
    /// headquarters weights wherever the scores weigh a property: the
    /// capture of a lab and the denial of an enemy capture of one
    /// ([`Weights::hq`]), the walk to one ([`Weights::hq_approach`]), and
    /// the guard of an own lab that an enemy capturer nears. A map with a
    /// headquarters does not change. The field is left out of the serialized
    /// weights when it is false.
    #[serde(skip_serializing_if = "is_false")]
    pub decisive_labs: bool,
    /// Whether the tree move model chooses the order of each unit: trees
    /// over the move features, the unit group, the other orders of the unit,
    /// the turn so far and the board near each destination
    /// ([`super::move_policy2`]).
    ///
    /// When true, the order of a unit is the one with the highest tree
    /// score, and the first model ([`Weights::move_policy`]) is not read. In
    /// fog games, the policy uses the fog model. The field is left out of
    /// the serialized weights when it is false.
    #[serde(skip_serializing_if = "is_false")]
    pub move2: bool,
    /// Whether the next-unit model chooses which unit acts next
    /// ([`super::move_policy2::UnitModel`]).
    ///
    /// When true, the policy scores every ready unit at each decision. Of
    /// the units whose best greedy score is above zero, the model takes the
    /// unit with the highest utility. That unit plays the order that the
    /// move model chooses ([`Weights::move2`]), with the highest greedy
    /// score of those units, so the orders that belong to no unit compare
    /// with it as before. Read only with [`Weights::move2`]. The field is left
    /// out of the serialized weights when it is false.
    #[serde(skip_serializing_if = "is_false")]
    pub move2_order: bool,
    /// Whether the build model reads every live hostile commander, weighted
    /// by army ([`crate::build_policy::BuildContext::new_with`]).
    #[serde(skip_serializing_if = "is_false")]
    pub team_commanders: bool,
}

impl Weights {
    /// Whether the policy reads the turn so far ([`super::move_policy2`]).
    pub const fn uses_turn_log(&self) -> bool {
        self.move2
    }

    /// The ordering the agent was asked for.
    pub const DEFAULT: Self = Self {
        hq: 100_000.0,
        hq_approach: 500.0,
        land: 1_000.0,
        air: 800.0,
        income: 600.0,
        naval: 100.0,
        other_property: 300.0,

        capture: 1.0,
        capture_completion: 1.0,
        capture_two_turn: 0.2,
        proximity_decay: 0.6,
        contest_decay: 1.0,

        funds: 0.02,
        unit_count: 20.0,
        blind_attack: 0.3,

        capturer_shortfall: 0.0,
        advance: 0.01,
        deny: 1.0,
        deny_neutral: 0.5,
        deny_decay: 0.5,
        hold: 0.0,
        hold_decay: 0.5,
        build_cost: 0.02,
        counter: 0.0,
        funds_efficiency: 0.0,
        threat: 0.02,
        deferred_threat: 0.35,
        scout: 0.0,
        scout_focus: 0.0,
        scout_decay: 0.75,
        conceal: 0.0,
        scout_build: 0.0,
        power: 200.0,
        supply: 10.0,
        build_floor: 0.0,
        build_model: false,
        build_range: 0.0,
        commander_effects: false,
        power_policy: false,
        firing_positions: 0.0,
        move_policy: 0.0,
        play_last_days: false,
        decisive_labs: false,
        move2: false,
        move2_order: false,
        team_commanders: false,
    };

    /// Tier 1 as it landed: neither the threat map, nor the denial term,
    /// nor the garrison term.
    ///
    /// A term priced at nothing is never built, so this is also the fastest
    /// weighting the agent holds.
    pub const TIER1: Self = Self {
        threat: 0.0,
        deferred_threat: 0.0,
        deny: 0.0,
        hold: 0.0,
        counter: 0.0,
        ..Self::DEFAULT
    };

    /// Tier 1 and the threat map, and nothing else.
    ///
    /// The baseline the denial term is measured against.
    pub const THREAT: Self = Self {
        threat: Self::DEFAULT.threat,
        deferred_threat: Self::DEFAULT.deferred_threat,
        ..Self::TIER1
    };

    /// The threat map and the denial term: the weighting the agent ships.
    pub const DENY: Self = Self::DEFAULT;

    /// The denial term and the garrison term.
    ///
    /// The baseline the garrison term is measured against is
    /// [`Weights::DENY`], which is the same weighting with `hold` at nothing.
    pub const DEFEND: Self = Self {
        hold: 0.75,
        ..Self::DENY
    };

    /// The garrison term, and a build priced against the funds it spends.
    ///
    /// An infantry and a mech take the same capture points a turn, and one
    /// costs three times the other. This is the weighting that knows it.
    pub const ARMY: Self = Self {
        funds_efficiency: 1.0,
        ..Self::DEFEND
    };

    /// The same again, and a build priced against the army in front of us.
    ///
    /// **Standard only.** The table is worth about 91 Elo in a standard game
    /// and loses about 62 under fog, where most of what it reads is the
    /// guess, not the enemy. See the handoff note.
    pub const COUNTER: Self = Self {
        counter: 7.5,
        funds_efficiency: 0.5,
        ..Self::ARMY
    };

    /// The promoted standard-game production preset.
    pub const CAPTURER_SHORTFALL_50: Self = Self {
        capturer_shortfall: 50.0,
        ..Self::BASELINE
    };

    /// The counter table and the cover half of the vision term. **Fog only.**
    ///
    /// A unit that ends its move in the woods or on a reef is one the enemy
    /// cannot see, cannot price and does not walk at. This is the half of the
    /// vision term that carries the gain, and it is built on
    /// [`Weights::COUNTER`] and not on [`Weights::ARMY`] for a reason worth
    /// stating: the counter table loses under fog on its own, because what it
    /// reads there is the guess about the unseen enemy rather than the enemy.
    /// Given eyes it is the strongest weighting the arena holds.
    pub const VEIL: Self = Self {
        conceal: 2.0,
        ..Self::COUNTER
    };

    /// The cover half, and the disclosure half. **Fog only.**
    ///
    /// Walking into the dark, priced per tile lit. It is worth about 60 Elo
    /// laid over [`Weights::ARMY`] and **loses about 25 Elo** over
    /// [`Weights::VEIL`]: 0.4567 and 0.4733 over two seeds of 150 pairs. The
    /// shape table says which of the two stories is true, and it is the
    /// unkinder one — the scouts die. This weighting builds slightly more than
    /// `veil` and takes slightly more property, and loses 42.1 units a game
    /// against 37.4, ending on a fifth less unit value. Walking into the dark
    /// is a trade, and at this weight the agent takes it at a loss.
    pub const SCOUT: Self = Self {
        scout: 0.05,
        // Measured at nothing. A recon is five tiles of vision for four
        // thousand funds, and every reading of this weight from 1 to 360 lost
        // to the same weighting without it, so what the term buys is not the
        // eyes but the hull under them, and the hull is a bad one. It is kept
        // at nothing rather than deleted because the sweep that says so is
        // one file and a rerun.
        scout_build: 0.0,
        ..Self::VEIL
    };

    /// The current standard Amber Valley winner. It is kept as a named
    /// baseline so future tuning rounds can keep it in the opponent pool.
    /// R8 kept the counter and funds-efficiency terms, but removed the
    /// garrison hold that `COUNTER` inherits from `ARMY`.
    pub const BASELINE: Self = Self {
        hold: 0.0,
        ..Self::COUNTER
    };

    /// The cover half, and the board's own reading of whose the properties
    /// are. **Fog only.**
    ///
    /// The contest map discounts a property the enemy's production stands
    /// nearer to than ours, one decay for each turn of the deficit. Worth
    /// about 77 Elo over [`Weights::VEIL`] under fog — 0.6117, 0.5917 and
    /// 0.6250 over three seeds of 150 pairs — and a loss of about 91 in a
    /// standard game, where the same discount read 0.3725 over 200 pairs. The
    /// two modes disagree about it as plainly as they disagree about the
    /// counter table.
    pub const CONTEST: Self = Self {
        contest_decay: 0.5,
        ..Self::VEIL
    };

    /// The weightings this crate names, weakest first.
    ///
    /// Each one adds one term to the one before it, so any adjacent pair is
    /// the measurement of that term and nothing else. They are weightings and
    /// not agents: one greedy agent reads any of them, which is what stops a
    /// new term from needing a new agent to seat it.
    ///
    /// The chain forks once, at [`Weights::VEIL`]: `scout` and `contest` each
    /// add one term to it and neither adds anything to the other, so each of
    /// them is measured against `veil` and not against the name above it in
    /// this list.
    pub const PRESETS: [(&'static str, Self); 12] = [
        ("default", Self::DEFAULT),
        ("tier1", Self::TIER1),
        ("threat", Self::THREAT),
        ("deny", Self::DENY),
        ("defend", Self::DEFEND),
        ("army", Self::ARMY),
        ("counter", Self::COUNTER),
        ("capturer-shortfall-50", Self::CAPTURER_SHORTFALL_50),
        ("baseline", Self::BASELINE),
        ("veil", Self::VEIL),
        ("scout", Self::SCOUT),
        ("contest", Self::CONTEST),
    ];

    /// The weighting of this name, or `None` for a name this crate does not
    /// hold.
    pub fn preset(name: &str) -> Option<Self> {
        Self::PRESETS
            .into_iter()
            .find(|(known, _)| *known == name)
            .map(|(_, weights)| weights)
    }

    /// The names [`Weights::preset`] answers, for a usage message.
    pub fn preset_names() -> String {
        Self::PRESETS.map(|(name, _)| name).join(", ")
    }
}

impl Default for Weights {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Optional generic tactical corrections used by a promoted weighting.
#[derive(Clone, Copy, Debug, PartialEq)]
struct TacticalPolicy {
    /// Do not reward an attack for moving when its forecast loses the attacker.
    suppress_attack_pull_on_loss: bool,
    /// Keep a losing attack when its capture denial covers the unit loss.
    preserve_denial_sacrifice: bool,
    /// Price immediate enemy threat after a surviving attack.
    price_attack_reply_exposure: bool,
    /// Minimum replacement-cost ratio before reply exposure is priced.
    price_attack_reply_exposure_min_ratio: f64,
    /// Reward damage that removes threat from other friendly units.
    target_threat_reduction: bool,
    /// Prefer saving high funds at the final production opportunity.
    preserve_late_save: bool,
}

impl TacticalPolicy {
    const DEFAULT: Self = Self {
        suppress_attack_pull_on_loss: false,
        preserve_denial_sacrifice: false,
        price_attack_reply_exposure: false,
        price_attack_reply_exposure_min_ratio: 0.0,
        target_threat_reduction: false,
        preserve_late_save: false,
    };

    const GENERIC: Self = Self {
        suppress_attack_pull_on_loss: true,
        preserve_denial_sacrifice: true,
        price_attack_reply_exposure: true,
        price_attack_reply_exposure_min_ratio: 1.0,
        target_threat_reduction: true,
        preserve_late_save: true,
    };
}

#[derive(Debug, PartialEq)]
struct AdvanceContext {
    dimensions: awvm::semantic::Dimensions,
    weight: f64,
    decay: Vec<f64>,
    enemies: Vec<(UnitKind, Pos, u8)>,
}

/// What the firing position fields of [`Board::fire_fields`] read.
#[derive(Clone, Debug, PartialEq)]
struct FireContext {
    seat: PlayerIdx,
    dimensions: awvm::semantic::Dimensions,
    weight: f64,
    kinds: Vec<UnitKind>,
    enemies: Vec<(UnitKind, Pos, u8, bool)>,
    commander: Option<awvm::ruleset::CommanderKind>,
}

#[derive(Debug)]
pub struct GreedyAgent {
    /// Ties are common — a mirror board answers the same score from two
    /// tiles — and breaking them the same way every time makes an agent that
    /// walks one flank. The draw is seeded, so a game still repeats.
    rng: Rng,
    weights: Weights,
    policy: TacticalPolicy,
    /// The pull each tile feels toward the properties worth capturing, one
    /// field for each movement class that can capture, and the pull it feels
    /// toward the enemy. One entry for each tile of the board, rebuilt once
    /// for each play rather than once for each candidate.
    capture_fields: CaptureFields,
    advance_field: Vec<f64>,
    advance_for: Option<AdvanceContext>,
    advance_revision: u64,
    /// The firing position field of each of our indirect kinds
    /// ([`Board::fire_fields`]). Empty when [`Weights::firing_positions`] is zero.
    fire_fields: Vec<(UnitKind, Vec<f64>)>,
    fire_for: Option<FireContext>,
    movement_bounds: std::cell::RefCell<MovementBounds>,
    enemy_units: Vec<(usize, Pos)>,
    target_reductions:
        std::cell::RefCell<Vec<(awvm::semantic::UnitId, awvm::semantic::UnitId, f64)>>,
    /// What standing on each tile is worth to hold it, which is nothing
    /// anywhere except on a property of ours an enemy capturer is near.
    hold_field: Vec<f64>,
    /// `proximity_decay` raised to each turn a field can hold, so that
    /// building the fields is a multiply rather than a power.
    decay: Vec<f64>,
    /// The unit standing on each tile, by its index in the roster.
    occupant: Vec<Option<u16>>,
    /// What each kind is worth to build against the army in front of us.
    counter: CounterTable,
    /// How many turns the enemy is ahead of us at each tile, which is what
    /// says whether a property is ours to take. Built once for each position,
    /// and reused across every position that did not move it.
    contest: ContestMap,
    /// What this player can see, and what it would see from each tile it can
    /// reach. Built once for each position, for the same reason the threat map
    /// is: a play moves a unit, so a map held across calls is a map of a board
    /// that is gone. Never built with fog off, where it answers the same for
    /// every tile.
    vision: VisionMap,
    /// What the enemy can take off each tile. Built once for each position,
    /// which is once for each play: the harness applies one command between
    /// calls, and a command moves a unit, so a map held across calls would be
    /// a map of a board that is gone.
    threat: ThreatMap,
    /// What the fog memory of the seat that owns this policy estimates of
    /// the enemy it cannot see. It is read only for that seat, so a policy
    /// that also plays the simulated enemy reply does not use it there.
    fog: Option<Arc<FogEstimate>>,
    /// The powers that a plan holds for one seat. `None` holds nothing.
    power_hold: Option<crate::power::PowerHold>,
    /// Keep query buffers and terrain tables across observed decisions.
    session: Option<Session>,
    selection: Selection,
    /// The legal production sites of the position and the kind that the
    /// build model chose at each. Empty when the build model is off.
    build_sites: Vec<BuildSite>,
    /// The board values of the move features. Built only when the move
    /// model is on or the features are collected.
    move_context: MoveContext,
    /// The seat that owns the observation in the session of the decision.
    /// The known map of the fog move features is the map of this seat, so
    /// only the decisions of this seat read it. A decision of another seat,
    /// such as a simulated enemy reply on the observation of this player,
    /// reads only the tiles in sight. `None` (the default) is no seat: no
    /// decision reads the known map.
    viewer: Option<PlayerIdx>,
    /// The buffers of the orders and the move features of one unit, kept
    /// across decisions so that a decision does not allocate them.
    move_buffers: (Vec<UnitOrder>, Vec<move_policy::MoveFeatures>),
    /// The unit orders of the acting player in this turn so far, which the
    /// second move model reads ([`super::move_policy2`]). The planner sets
    /// it for each simulated line. A decision from an observation keeps it
    /// itself ([`GreedyAgent::act`]).
    turn_log: TurnLog,
    /// The turn of the log that [`GreedyAgent::act`] keeps, and the entry of
    /// the order that it played last, which joins the log when the host
    /// reports it accepted ([`Agent::refresh`]).
    auto_log: Option<(awvm::semantic::PlayerId, u64)>,
    auto_pending: Option<LogEntry>,
    /// The units of the position that the second model reads.
    policy2_context: Policy2Context,
    /// The buffers of the second model, kept across decisions.
    policy2_buffers: Policy2Buffers,
    /// Where the features of the second model go, when the extractor or a
    /// check asks for them.
    policy2_out: Option<Policy2Outputs>,
    /// Calculate the move features of every unit, also when the choice of
    /// the model cannot change the selection. A test compares this with the
    /// lazy calculation.
    #[cfg(test)]
    eager_move_features: bool,
    /// The choices that a memo answered, each checked against the decision
    /// ([`GreedyAgent::check_memo_choice`]).
    #[cfg(test)]
    pub(crate) memo_checks: u64,
}

/// One production site with legal builds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BuildSite {
    cell: CellIdx,
    /// The legal kinds, one bit for each [`UnitKind::index`].
    legal: u32,
    /// The kind that the build model chose. `None` when the model holds no
    /// legal kind here, so the greedy score decides.
    choice: Option<UnitKind>,
}

/// Collects the legal production orders of a position by site.
struct SiteCollector<'a>(&'a mut Vec<BuildSite>);

impl LegalVisitor for SiteCollector<'_> {
    fn order(&mut self, order: Order) {
        let OrderKind::Produce(kind) = order.kind() else {
            return;
        };
        let cell = order.destination();
        let bit = 1_u32 << kind.index();
        match self.0.iter_mut().find(|site| site.cell == cell) {
            Some(site) => site.legal |= bit,
            None => self.0.push(BuildSite {
                cell,
                legal: bit,
                choice: None,
            }),
        }
    }
}

/// Find the legal production sites of `session` and let the build model
/// choose a kind at each.
///
/// The features come from [`BuildContext::site`], the same function that
/// reads the human replays for the fit.
fn choose_builds(session: &Session, seat: PlayerIdx, weights: &Weights, out: &mut Vec<BuildSite>) {
    out.clear();
    if !weights.build_model {
        return;
    }
    let model = crate::build_policy::model();
    session.legal().visit_scoped(
        LegalScope {
            units: &[],
            unitless: true,
        },
        &mut SiteCollector(out),
    );
    if out.is_empty() {
        return;
    }
    let state = session.state();
    let context = BuildContext::new_with(state, seat, weights.team_commanders);
    let dimensions = state.board.dimensions();
    let bias = crate::build_policy::range_bias(state, seat, weights.build_range);
    let mut legal = Vec::with_capacity(UnitKind::COUNT);
    for site in out.iter_mut() {
        let Some(position) = dimensions.position_of(site.cell) else {
            continue;
        };
        legal.clear();
        legal.extend(
            UnitKind::ALL
                .into_iter()
                .filter(|kind| site.legal & (1 << kind.index()) != 0),
        );
        site.choice = model.choose(&context.site(position), &legal, bias.as_ref());
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct MovementKey {
    kind: UnitKind,
    owner: PlayerIdx,
    origin: Pos,
    hp: u8,
    radius: u64,
    revision: u64,
}

#[derive(Clone, Copy, Debug)]
struct MovementMaximum {
    key: MovementKey,
    movement: f64,
    pull: f64,
    sight: f64,
}

/// Reuse movement bounds when unit inputs, board state and pull fields match.
/// The board key includes capture progress. Team keys cover property relations.
/// Use this cache only when fog is off and the hold weight is zero.
#[derive(Debug)]
struct MovementBounds {
    board: Option<awvm::semantic::Board>,
    teams: Vec<awvm::semantic::TeamId>,
    entries: Vec<Option<MovementMaximum>>,
}

impl MovementBounds {
    const fn new() -> Self {
        Self {
            board: None,
            teams: Vec::new(),
            entries: Vec::new(),
        }
    }

    fn prepare(&mut self, state: &State) {
        if self
            .board
            .as_ref()
            .is_none_or(|board| *board != state.board)
            || !self
                .teams
                .iter()
                .eq(state.players.iter().map(|player| &player.team))
        {
            self.entries.fill(None);
            self.board = Some(state.board.clone());
            self.teams.clear();
            self.teams
                .extend(state.players.iter().map(|player| player.team.clone()));
        }
        self.entries
            .resize(state.units.len().min(usize::from(u16::MAX) + 1), None);
    }
}

#[derive(Debug)]
struct Selection {
    position: Option<PositionKey>,
    /// The key of the turn log of the selection ([`TurnLog`]), or zero for
    /// a policy that does not read the log.
    log: u64,
    ready: bool,
    units: Option<Vec<awvm::semantic::UnitId>>,
    unitless: bool,
    choice: Choice,
}

/// What one decision selects from, with the tie draws it makes on the way,
/// so that the decision can be made again without scoring the position.
#[derive(Clone, Debug, Default, PartialEq)]
struct Choice {
    initial: Option<Order>,
    /// Keep every tie draw, including ties before a later higher score.
    draws: Vec<(u64, Order)>,
    /// Only draws at or after this index can change the final order.
    final_start: usize,
    sacrifice: Option<Order>,
}

impl Choice {
    fn clear(&mut self) {
        self.initial = None;
        self.draws.clear();
        self.final_start = 0;
        self.sacrifice = None;
    }

    /// The order of the decision. It draws from `rng` as the decision does.
    fn choose(&self, rng: &mut Rng) -> Option<Order> {
        let mut chosen = self.initial;
        for (index, (range, order)) in self.draws.iter().enumerate() {
            let selected = rng.below(*range) == 0;
            if index >= self.final_start && selected {
                chosen = Some(*order);
            }
        }
        match (chosen, self.sacrifice) {
            (Some(order), Some(sacrifice)) if matches!(order.kind(), OrderKind::Wait) => {
                Some(sacrifice)
            }
            (Some(order), _) => Some(order),
            (None, sacrifice) => sacrifice,
        }
    }
}

/// The decisions of one planning call ([`crate::planner`]), so that a
/// decision that repeats an earlier one of the call takes its choice instead
/// of scoring the position again.
///
/// The lines and rollouts of a call often reach one position with one turn
/// so far. A decision reads the position, the turn so far, the fog
/// estimate, the viewer and the held powers, and it draws from the
/// tie-break stream once for each tie ([`Choice::choose`]). An entry keeps
/// each of these. It does not keep the policy, so a memo serves one policy.
/// Fields and maps that the agent keeps across decisions do not change the
/// choice, so a decision that the memo answers leaves them as they are.
#[derive(Debug, Default)]
pub(crate) struct DecisionMemo {
    /// The last entry of each hash ([`position_hash`]).
    last: HashMap<u64, usize>,
    entries: Vec<MemoEntry>,
}

#[derive(Debug)]
struct MemoEntry {
    /// The entry before this one with the same hash.
    earlier: Option<usize>,
    state: State,
    log: TurnLog,
    fog: Option<Arc<FogEstimate>>,
    viewer: Option<PlayerIdx>,
    power_hold: Option<crate::power::PowerHold>,
    choice: Choice,
}

impl MemoEntry {
    fn answers(&self, agent: &GreedyAgent, state: &State) -> bool {
        // The entry holds its estimate, so an equal pointer is the same
        // estimate.
        let same_fog = match (&self.fog, &agent.fog) {
            (Some(entry), Some(agent)) => Arc::ptr_eq(entry, agent),
            (entry, agent) => entry.is_none() && agent.is_none(),
        };
        same_fog
            && self.viewer == agent.viewer
            && self.power_hold == agent.power_hold
            && self.log == agent.turn_log
            && self.state == *state
    }
}

impl DecisionMemo {
    /// The most entries of a memo, which starts again empty when it is full.
    /// It holds the decisions of a planning call of planner-v9 that are not
    /// repeats. An entry is mostly the units of its position.
    const ENTRIES: usize = 4096;

    fn find(&self, hash: u64, agent: &GreedyAgent, state: &State) -> Option<&Choice> {
        let mut at = self.last.get(&hash).copied();
        while let Some(index) = at {
            let entry = &self.entries[index];
            if entry.answers(agent, state) {
                return Some(&entry.choice);
            }
            at = entry.earlier;
        }
        None
    }

    fn insert(&mut self, hash: u64, agent: &GreedyAgent, state: &State) {
        if self.entries.len() == Self::ENTRIES {
            self.entries.clear();
            self.last.clear();
        }
        let index = self.entries.len();
        self.entries.push(MemoEntry {
            earlier: self.last.insert(hash, index),
            state: state.clone(),
            log: agent.turn_log.clone(),
            fog: agent.fog.clone(),
            viewer: agent.viewer,
            power_hold: agent.power_hold,
            choice: agent.selection.choice.clone(),
        });
    }
}

/// A hash of the turn and the units of `state`, for [`DecisionMemo`]. The
/// positions that differ only elsewhere share it, which costs a comparison.
fn position_hash(state: &State) -> u64 {
    let turn = state.turn.day ^ ((state.turn.position as u64) << 32);
    state.units.iter().fold(Rng::mix(turn), |hash, unit| {
        let hash = Rng::mix(
            hash ^ u64::from(unit.id.get()) ^ u64::from(unit.hp) << 32 ^ (unit.action as u64) << 40,
        );
        let location = match unit.location {
            Location::Board { position } => u64::from(position.x) << 8 | u64::from(position.y),
            Location::Cargo { transport, .. } => u64::from(transport.get()) << 16,
        };
        Rng::mix(hash ^ location)
    })
}

impl Selection {
    const fn new() -> Self {
        Self {
            position: None,
            log: 0,
            ready: false,
            units: None,
            unitless: true,
            choice: Choice {
                initial: None,
                draws: Vec::new(),
                final_start: 0,
                sacrifice: None,
            },
        }
    }

    fn matches(&self, position: PositionKey, log: u64, scope: Option<LegalScope<'_>>) -> bool {
        self.position == Some(position)
            && self.log == log
            && self.units.as_deref() == scope.map(|scope| scope.units)
            && self.unitless == scope.is_none_or(|scope| scope.unitless)
    }

    fn begin(&mut self, position: PositionKey, log: u64, scope: Option<LegalScope<'_>>) {
        self.position = Some(position);
        self.log = log;
        self.ready = false;
        match scope {
            Some(scope) => {
                let units = self.units.get_or_insert_default();
                units.clear();
                units.extend_from_slice(scope.units);
            }
            None => self.units = None,
        }
        self.unitless = scope.is_none_or(|scope| scope.unitless);
        self.choice.clear();
    }
}

/// The score and typed production terms for one legal order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScoredOrder {
    /// Stable identity for the order in this position.
    pub candidate_id: u64,
    /// The legal order.
    pub order: Order,
    /// The exact score used by the production selector.
    pub score: f64,
    /// The capture contribution inside `score`.
    pub capture: f64,
    /// The named production terms.
    pub breakdown: GreedyScoreBreakdown,
}

/// Scores from one legal-order pass.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ScoredOrders {
    candidates: Vec<ScoredOrder>,
}

impl ScoredOrders {
    /// Return candidates in stable legal visitation order.
    pub fn candidates(&self) -> &[ScoredOrder] {
        &self.candidates
    }
}

/// The production score of one legal order and its named terms.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct GreedyScoreBreakdown {
    /// The exact production score.
    pub total: f64,
    /// The capture contribution inside `total`.
    pub capture: f64,
    /// The named terms of an attack, when the order is an attack.
    pub attack: Option<GreedyAttackBreakdown>,
}

/// The named terms of the production attack score.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct GreedyAttackBreakdown {
    /// Funds-weighted damage exchange.
    pub exchange: f64,
    /// Bonus for guaranteed target removal.
    pub guaranteed_removal: f64,
    /// Penalty for guaranteed attacker loss.
    pub attacker_loss: f64,
    /// Value of denying a capture.
    pub capture_denial: f64,
    /// Penalty for residual immediate threat after an attack.
    pub reply_exposure: f64,
    /// Value of reducing the target's threat to other friendly units.
    pub target_threat_reduction: f64,
    /// Immediate threat at the attack destination.
    pub immediate_reply_threat: f64,
    /// Value of the target tile.
    pub pull: f64,
    /// Value of newly seen tiles.
    pub sight: f64,
    /// Sum of all named terms.
    pub total: f64,
}

impl GreedyAgent {
    pub const fn from_seed(seed: u64) -> Self {
        Self::with_weights(seed, Weights::BASELINE)
    }

    pub const fn with_weights(seed: u64, weights: Weights) -> Self {
        Self {
            rng: Rng::from_seed(seed),
            weights,
            policy: TacticalPolicy::DEFAULT,
            capture_fields: CaptureFields::new(),
            advance_field: Vec::new(),
            advance_for: None,
            advance_revision: 0,
            fire_fields: Vec::new(),
            fire_for: None,
            movement_bounds: std::cell::RefCell::new(MovementBounds::new()),
            enemy_units: Vec::new(),
            target_reductions: std::cell::RefCell::new(Vec::new()),
            hold_field: Vec::new(),
            decay: Vec::new(),
            occupant: Vec::new(),
            counter: CounterTable::new(),
            contest: ContestMap::new(),
            vision: VisionMap::new(),
            threat: ThreatMap::new(),
            fog: None,
            power_hold: None,
            session: None,
            selection: Selection::new(),
            build_sites: Vec::new(),
            move_context: MoveContext::new(),
            viewer: None,
            move_buffers: (Vec::new(), Vec::new()),
            turn_log: TurnLog::new(),
            auto_log: None,
            auto_pending: None,
            policy2_context: Policy2Context::new(),
            policy2_buffers: Policy2Buffers::new(),
            policy2_out: None,
            #[cfg(test)]
            eager_move_features: false,
            #[cfg(test)]
            memo_checks: 0,
        }
    }

    /// Reset tie selection and keep the derived fields.
    pub(crate) fn restart(&mut self, seed: u64) {
        self.rng = Rng::from_seed(seed);
    }

    /// Read the hidden enemy that `estimate` describes in the decisions of
    /// its seat. `None` reads only what is visible.
    pub fn set_fog(&mut self, estimate: Option<Arc<FogEstimate>>) {
        self.fog = estimate;
        self.selection.position = None;
    }

    /// The fog positions whose move features read the known map, and those
    /// whose features did not.
    #[cfg(test)]
    pub(crate) fn fog_feature_builds(&self) -> (u64, u64) {
        self.move_context.fog_builds
    }

    /// Set the seat that owns the observation in the sessions of the next
    /// decisions ([`GreedyAgent::viewer`]). A decision from an observation
    /// sets it to the recipient of the observation.
    pub(crate) fn set_viewer(&mut self, viewer: Option<PlayerIdx>) {
        if self.viewer != viewer {
            self.viewer = viewer;
            self.selection.position = None;
        }
    }

    /// Hold the powers that `hold` names for its seat. `None` holds nothing.
    pub(crate) fn set_power_hold(&mut self, hold: Option<crate::power::PowerHold>) {
        if self.power_hold != hold {
            self.power_hold = hold;
            self.selection.position = None;
        }
    }

    /// Build the weighting with generic tactical corrections enabled.
    pub const fn with_generic_tactical_policy(seed: u64, weights: Weights) -> Self {
        let mut agent = Self::with_weights(seed, weights);
        agent.policy = TacticalPolicy::GENERIC;
        agent
    }

    /// Return the tie-break generator state.
    pub const fn tie_break_state(&self) -> u64 {
        self.rng.state()
    }

    pub const fn weights(&self) -> &Weights {
        &self.weights
    }

    /// Select only orders owned by the supplied units.
    ///
    /// Unitless actions are independently controlled because production and
    /// powers belong to the rear stratum rather than to a unit role.
    pub fn act_for_units(
        &mut self,
        view: &Observation,
        budget: NodeBudget,
        units: &[awvm::semantic::UnitId],
        allow_unitless: bool,
    ) -> Option<Play> {
        let _ = budget;
        self.with_observation(view, |agent, session| {
            agent.act_in_session_for_units(session, units, allow_unitless)
        })
        .flatten()
    }

    /// Score each legal unit order of the view and calculate its move
    /// features ([`super::move_policy::MOVE_FEATURES`]). The orders of one unit are
    /// together. The tie-break stream does not change.
    pub fn move_candidates(&mut self, view: &Observation) -> Option<Vec<MoveCandidate>> {
        self.with_observation(view, |agent, session| {
            let mut candidates = Vec::new();
            let mut moves = Vec::new();
            agent.act_in_session_scoped::<true>(
                session,
                None,
                Some(&mut candidates),
                Some(&mut moves),
                None,
            );
            moves
        })
    }

    /// Score each legal unit order of the view and calculate the features of
    /// the second move model ([`super::move_policy2`]) with `log` as the
    /// turn so far. The tie-break stream does not change.
    pub fn policy2_candidates(
        &mut self,
        view: &Observation,
        log: &TurnLog,
    ) -> Option<(Vec<MoveCandidate>, Policy2Outputs)> {
        self.turn_log.clone_from(log);
        self.policy2_out = Some(Policy2Outputs::default());
        let moves = self.with_observation(view, |agent, session| {
            let mut candidates = Vec::new();
            let mut moves = Vec::new();
            agent.act_in_session_scoped::<true>(
                session,
                None,
                Some(&mut candidates),
                Some(&mut moves),
                None,
            );
            moves
        });
        let out = self.policy2_out.take().unwrap_or_default();
        moves.map(|moves| (moves, out))
    }

    /// Set the turn so far of the next decisions ([`TurnLog`]).
    pub fn set_turn_log(&mut self, log: &TurnLog) {
        self.turn_log.clone_from(log);
    }

    /// Add one order to the turn so far.
    pub fn push_turn_log(&mut self, entry: LogEntry) {
        self.turn_log.push(entry);
    }

    /// Start an empty turn so far.
    pub fn clear_turn_log(&mut self) {
        self.turn_log.clear();
    }

    /// The turn so far of the next decision.
    pub const fn turn_log(&self) -> &TurnLog {
        &self.turn_log
    }

    /// Collect the features of the second model of each decision in play,
    /// for every unit, until [`GreedyAgent::take_policy2_capture`]. The
    /// selections do not change.
    #[cfg(test)]
    pub(crate) fn capture_policy2(&mut self) {
        self.policy2_out = Some(Policy2Outputs::default());
        self.selection.position = None;
    }

    /// The features that the decisions in play calculated since
    /// [`GreedyAgent::capture_policy2`], and stop collecting.
    #[cfg(test)]
    pub(crate) fn take_policy2_capture(&mut self) -> Option<Policy2Outputs> {
        self.selection.position = None;
        self.policy2_out.take()
    }

    /// Score the visible legal orders without changing the tie-break stream.
    pub fn scored_orders(&mut self, view: &Observation) -> Option<ScoredOrders> {
        self.with_observation(view, |agent, session| agent.score_in_session(session))
    }

    /// Score the visible legal orders that belong to no unit: production,
    /// powers and the end of the turn. The tie-break stream does not change.
    #[cfg(test)]
    pub(crate) fn scored_unitless_orders(&mut self, view: &Observation) -> Option<ScoredOrders> {
        self.with_observation(view, |agent, session| {
            let mut candidates = Vec::new();
            agent.act_in_session_scoped::<true>(
                session,
                Some(LegalScope {
                    units: &[],
                    unitless: true,
                }),
                Some(&mut candidates),
                None,
                None,
            );
            ScoredOrders { candidates }
        })
    }

    /// The kind that the build model chooses at each legal production site
    /// of the view. A site where the model holds no legal kind is not in the
    /// list. The list is empty when the build model is off.
    #[cfg(test)]
    pub(crate) fn model_build_choices(&mut self, view: &Observation) -> Vec<(Pos, UnitKind)> {
        let weights = self.weights;
        let mut sites = std::mem::take(&mut self.build_sites);
        let choices = self
            .with_observation(view, |_, session| {
                let state = session.state();
                let Some(seat) = state.players.seat(&state.turn.active_player) else {
                    return Vec::new();
                };
                choose_builds(session, seat, &weights, &mut sites);
                let dimensions = state.board.dimensions();
                sites
                    .iter()
                    .filter_map(|site| Some((dimensions.position_of(site.cell)?, site.choice?)))
                    .collect()
            })
            .unwrap_or_default();
        sites.clear();
        self.build_sites = sites;
        choices
    }

    fn with_observation<R>(
        &mut self,
        view: &Observation,
        read: impl FnOnce(&mut Self, &Session) -> R,
    ) -> Option<R> {
        let session = match self.session.take() {
            Some(mut session) => {
                if session.reset_from_observation(view).is_err() {
                    self.session = Some(session);
                    return None;
                }
                session
            }
            None => Session::from_observation(view).ok()?,
        };
        self.set_viewer(
            view.recipient
                .as_ref()
                .and_then(|recipient| session.state().players.seat(recipient)),
        );
        let result = read(self, &session);
        self.session = Some(session);
        Some(result)
    }
}

/// The pull toward capturable property, measured in turns rather than tiles.
///
/// Manhattan distance says a mountain and a road are the same distance apart,
/// and that a river is no further than the bridge over it. On a board twenty
/// tiles wide that is most of what the pull field is deciding, so the field
/// asks [`awvm::query::Travel`] what a route really costs and divides by what a unit
/// can spend in a turn.
///
/// One field for each movement class that can capture, because the two classes
/// that can — foot at three points a turn and boot at two — are not the same
/// distance from anything. Both fields are read by tile, so the extra work is
/// all in the building.
///
/// The searches are grouped by what a property is worth and not run once for
/// each property. A group's pull is `weight * decay^turns` and the field takes
/// the best of them, so the best over the targets of one weight is that weight
/// at the nearest of them — which is one search seeded at all of them at once.
/// The board holds at most a handful of distinct weights, so this is a
/// handful of searches rather than one for each of the thirty-eight
/// properties.
#[derive(Debug)]
struct CaptureFields {
    /// One field for each movement class, filled only for those that capture
    /// and only while our side holds a unit of the class.
    fields: [Vec<f64>; MovementClass::COUNT],
    /// What each field in hand was built from, so that a play which changed
    /// none of it reads the field again instead of searching for it again.
    /// `None` for a class holding no field.
    built: [Option<Built>; MovementClass::COUNT],
    /// A changed pull field gets a new revision.
    revisions: [u64; MovementClass::COUNT],
    /// The targets of each distinct approach weight, rebuilt each play.
    groups: Vec<(f64, Vec<Pos>)>,
    property_board: Option<awvm::semantic::Board>,
    properties: Vec<(usize, Pos)>,
    /// Movement points to the nearest target of the group being walked.
    points: Vec<Option<u16>>,
    distances: [Option<CaptureDistances>; MovementClass::COUNT],
    point_decay: Vec<f64>,
}

#[derive(Debug)]
struct CaptureDistances {
    allowance: u16,
    costs: Arc<[Option<u16>]>,
    targets: Vec<(Vec<Pos>, Vec<Option<u16>>)>,
}

/// Everything one class's field was derived from.
///
/// The agent is asked for a play after every command, and rebuilds this field
/// each time, but a command moves one unit and most commands move nothing the
/// field reads. Over the fixture match the inputs take 47 distinct values
/// across 150 rebuilds, so about seven in ten searches recompute an answer
/// already in hand.
///
/// Keeping one is only sound while it names every input, so it names them by
/// holding them rather than by summarising them:
///
/// - `costs` is [`awvm::query::Travel::costs`], the table the search reads. Terrain,
///   weather, the seat's commander and its power are folded into it already,
///   which is why this is the table and not a list of those four. A rule added
///   to any of them moves this table and invalidates the field, without this
///   code knowing the rule exists.
/// - `targets` and `allowance` are the search's other two arguments.
/// - `decay` turns the search's answer into the pull that is stored. It comes
///   from the weights, which do not change while an agent plays, but a field
///   that outlived a weight change would be wrong in a way nothing else here
///   would catch.
///
/// Those are the whole input of the loop below. Comparing them costs a walk
/// over the board and a handful of positions, against the several full
/// searches it decides not to run.
#[derive(Clone, Debug, PartialEq)]
struct Built {
    allowance: u16,
    costs: Arc<[Option<u16>]>,
    targets: Vec<(f64, Vec<Pos>)>,
    decay: Vec<f64>,
}

impl Built {
    /// Whether a field built from this still answers for these inputs.
    fn still_answers(
        &self,
        allowance: u16,
        costs: &Arc<[Option<u16>]>,
        targets: &[(f64, Vec<Pos>)],
        decay: &[f64],
    ) -> bool {
        self.allowance == allowance
            && self.costs == *costs
            && self.targets == targets
            && self.decay == decay
    }
}

/// The movement classes that can capture, and what one of them spends in a
/// turn.
///
/// Only two unit profiles carry `can_capture`, so the whole table is two
/// classes wide however many kinds the ruleset grows. The field uses the
/// effective movement allowance, including the active commander's power.
/// Fuel is unit-specific and can change after resupply, so it is not a route
/// property and does not limit this multi-turn estimate.
const CAPTURE_CLASSES: [MovementClass; 2] = [MovementClass::Foot, MovementClass::Boot];

/// Map movement points to the existing turn decay values.
fn point_decay_table(decay: &[f64], allowance: u16, out: &mut Vec<f64>) {
    out.clear();
    if allowance == 0 {
        out.push(*decay.last().expect("the decay table has an origin"));
        return;
    }
    let limit = (1 + usize::from(allowance) * (decay.len() - 1)).min(usize::from(u16::MAX) + 1);
    out.reserve(limit);
    out.push(decay[0]);
    for value in decay.iter().skip(1) {
        let length = (out.len() + usize::from(allowance)).min(limit);
        out.resize(length, *value);
        if length == limit {
            break;
        }
    }
}

impl CaptureFields {
    const fn new() -> Self {
        Self {
            fields: [const { Vec::new() }; MovementClass::COUNT],
            built: [const { None }; MovementClass::COUNT],
            revisions: [0; MovementClass::COUNT],
            groups: Vec::new(),
            property_board: None,
            properties: Vec::new(),
            points: Vec::new(),
            distances: [const { None }; MovementClass::COUNT],
            point_decay: Vec::new(),
        }
    }

    /// Drop every field, so that the next play searches for all of them.
    fn forget(&mut self) {
        for index in 0..MovementClass::COUNT {
            self.clear_field(index);
        }
    }

    fn clear_field(&mut self, index: usize) {
        if self.built[index].take().is_some() || !self.fields[index].is_empty() {
            self.revisions[index] += 1;
        }
        self.fields[index].clear();
    }

    /// The field a unit of this class reads. Empty for a class that cannot
    /// capture, which answers no pull rather than a wrong one.
    fn of(&self, class: MovementClass) -> &[f64] {
        &self.fields[class.index()]
    }

    /// Rebuild both fields for the position in front of the agent.
    ///
    /// A property already carrying a capturer of ours pulls nothing. Without
    /// that, every capturer on the board walks at the same property, and the
    /// ones that arrive second stand next to it doing nothing at all.
    fn build(
        &mut self,
        session: &Session,
        board: &Board<'_>,
        decay: &[f64],
        occupant: &[Option<u16>],
        contest: &ContestMap,
    ) {
        let cells = board.cells();
        for (_, targets) in &mut self.groups {
            targets.clear();
        }
        let mut groups = 0;
        if self.property_board.as_ref() != Some(&board.state.board) {
            self.properties.clear();
            self.properties
                .extend(board.state.board.iter().filter_map(|(position, tile)| {
                    if !ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable) {
                        return None;
                    }
                    board.cell(position).map(|cell| (cell, position))
                }));
            self.property_board = Some(board.state.board.clone());
        }
        for &(cell, position) in &self.properties {
            let tile = board.state.board.tile(position);
            if !board.capturable(tile) {
                continue;
            }
            if occupant[cell].is_some_and(|index| board.is_our_capturer(index)) {
                continue;
            }
            // What the property is worth, less what the board says about
            // whose it is. A property the enemy reaches first is one we would
            // arrive at second, and the contest map is the only thing here
            // that knows the difference.
            let weight = board.approach_weight(tile.terrain)
                * board
                    .weights
                    .contest_decay
                    .powi(i32::from(contest.deficit(cell)));
            let index = match self.groups[..groups]
                .iter()
                .position(|(known, _)| *known == weight)
            {
                Some(index) => index,
                None => {
                    if groups == self.groups.len() {
                        self.groups.push((weight, Vec::new()));
                    }
                    self.groups[groups].0 = weight;
                    groups += 1;
                    groups - 1
                }
            };
            self.groups[index].1.push(position);
        }
        self.groups.truncate(groups);
        if self.groups.is_empty() {
            self.forget();
            return;
        }

        // The session's own entry-cost grids, which the legal-order walk and
        // the threat sweep read as well. Opening a travel of its own would
        // build the same grid for every class a second time.
        let Some(mut travel) = session.travel(board.seat) else {
            self.forget();
            return;
        };
        for class in CAPTURE_CLASSES {
            let index = class.index();
            // A class our side does not field costs a search for each weight
            // on the board and is read by nothing.
            let Some(allowance) = board.capture_allowance(class) else {
                self.clear_field(index);
                continue;
            };
            // Ask for the table before the searches, because deciding not to
            // run them is what this is for.
            let costs = travel.shared_costs(class);
            if self.built[index]
                .as_ref()
                .is_some_and(|built| built.still_answers(allowance, &costs, &self.groups, decay))
            {
                continue;
            }
            self.revisions[index] += 1;
            self.built[index] = Some(Built {
                allowance,
                costs: Arc::clone(&costs),
                targets: self.groups.clone(),
                decay: decay.to_vec(),
            });

            let target_count: usize = self.groups.iter().map(|(_, targets)| targets.len()).sum();
            let use_distances =
                target_count <= 128 && target_count.saturating_mul(cells) <= 1_000_000;
            if use_distances {
                if !self.distances[index]
                    .as_ref()
                    .is_some_and(|cached| cached.allowance == allowance && cached.costs == costs)
                {
                    self.distances[index] = Some(CaptureDistances {
                        allowance,
                        costs: Arc::clone(&costs),
                        targets: Vec::new(),
                    });
                }
                let cached = self.distances[index].as_mut().unwrap();
                cached.targets.retain(|(positions, _)| {
                    self.groups.iter().any(|(_, targets)| targets == positions)
                });
            } else {
                self.distances[index] = None;
            }

            let field = &mut self.fields[index];
            field.clear();
            field.resize(cells, 0.0);
            point_decay_table(decay, allowance, &mut self.point_decay);
            for (weight, targets) in &self.groups {
                if let Some(cached) = &mut self.distances[index] {
                    let distance = match cached
                        .targets
                        .iter()
                        .position(|(positions, _)| positions == targets)
                    {
                        Some(index) => index,
                        None => {
                            let mut points = Vec::new();
                            travel.points_to(
                                class,
                                allowance,
                                targets.iter().copied(),
                                &mut points,
                            );
                            cached.targets.push((targets.clone(), points));
                            cached.targets.len() - 1
                        }
                    };
                    self.points.clone_from(&cached.targets[distance].1);
                } else {
                    travel.points_to(class, allowance, targets.iter().copied(), &mut self.points);
                }
                for (cell, value) in field.iter_mut().enumerate() {
                    let Some(Some(points)) = self.points.get(cell).copied() else {
                        continue;
                    };
                    let step =
                        self.point_decay[usize::from(points).min(self.point_decay.len() - 1)];
                    let pull = weight * step;
                    if pull > *value {
                        *value = pull;
                    }
                }
            }
        }
    }
}

/// What each kind of unit is worth to build against the army in front of us.
///
/// A build is the one play this agent makes that nothing on the board argues
/// for. A capture is worth the property, an attack is worth the forecast, and
/// a build was worth its own price — which ranks the kinds by cost and buys
/// the dearest one the factory offers. This ranks them by what they do to the
/// units the enemy actually fields.
///
/// One entry for each kind, in funds: what a whole one of that kind takes off
/// the average enemy unit in one strike, less what that enemy takes back. A
/// missile against an army of soldiers reads a loss, because no weapon it
/// carries reaches one; an anti-air against the same army reads most of a
/// thousand funds.
///
/// It is rebuilt only when the army it reads moves. Most commands change
/// nobody's roster, and the table is `UnitKind::COUNT` rows over the kinds
/// the enemy fields.
#[derive(Debug)]
struct CounterTable {
    /// The enemy roster this was built from: one entry for each kind they
    /// field, holding the health of all of them as a share of a whole unit.
    army: Vec<(UnitKind, f64)>,
    seen: Vec<(UnitKind, f64)>,
    values: Vec<f64>,
}

impl CounterTable {
    const fn new() -> Self {
        Self {
            army: Vec::new(),
            seen: Vec::new(),
            values: Vec::new(),
        }
    }

    /// What one strike of `kind` is worth against that army, in funds.
    /// Zero while no enemy is in sight, which is an answer and not a guess.
    fn of(&self, kind: UnitKind) -> f64 {
        self.values.get(kind.index()).copied().unwrap_or(0.0)
    }

    fn build(&mut self, board: &Board<'_>) {
        board.enemy_army(&mut self.seen);
        if self.seen == self.army && !self.values.is_empty() {
            return;
        }
        std::mem::swap(&mut self.army, &mut self.seen);

        self.values.clear();
        self.values.resize(UnitKind::COUNT, 0.0);
        let whole: f64 = self.army.iter().map(|(_, health)| health).sum();
        if whole <= 0.0 {
            return;
        }

        for kind in UnitKind::ALL {
            let ours = cost(kind);
            let value: f64 = self
                .army
                .iter()
                .map(|(theirs, health)| {
                    let dealt = strike(kind, *theirs) * cost(*theirs);
                    // What the average enemy of that kind does back. A unit
                    // is not worth building because it kills what cannot
                    // answer it only; it is worth building for the exchange.
                    let taken = strike(*theirs, kind) * ours;
                    health * (dealt - taken)
                })
                .sum();
            self.values[kind.index()] = value / whole;
        }
    }
}

/// The share of a whole unit of `defender` that one strike of `attacker`
/// removes, on flat ground against a commander with no combat rule.
///
/// Both sides are read at whole health and a full magazine, which is the
/// unit this table is about: the one that has not been built yet.
pub(crate) fn strike(attacker: UnitKind, defender: UnitKind) -> f64 {
    static STRIKES: std::sync::LazyLock<[[f64; UnitKind::COUNT]; UnitKind::COUNT]> =
        std::sync::LazyLock::new(|| {
            let mut values = [[0.0; UnitKind::COUNT]; UnitKind::COUNT];
            for attacker in UnitKind::ALL {
                for defender in UnitKind::ALL {
                    values[attacker.index()][defender.index()] = neutral_strike(attacker, defender);
                }
            }
            values
        });
    STRIKES[attacker.index()][defender.index()]
}

fn neutral_strike(attacker: UnitKind, defender: UnitKind) -> f64 {
    /// The attack and defense a commander with no combat rule presents.
    const NEUTRAL: i64 = 100;

    let side = |kind: UnitKind, ammo| Side {
        kind,
        hp: 100,
        ammo,
        attack: NEUTRAL,
        defense: NEUTRAL,
        terrain_stars: 0,
    };
    let ammo = ruleset::profile(attacker).max_ammo;
    combat::damage(side(attacker, ammo), side(defender, 0), 0)
        .map_or(0.0, |hit| f64::from(hit.damage) / 100.0)
}

impl Agent for GreedyAgent {
    fn act(&mut self, view: &Observation, _budget: NodeBudget) -> Option<Play> {
        if !self.weights.uses_turn_log() {
            // A projection this player may not act on reports nothing legal,
            // so the session answers the question rather than an error path.
            return self
                .with_observation(view, |agent, session| agent.act_in_session(session))
                .flatten();
        }
        // The policy keeps the log of its own orders in this turn. The order
        // that it played last joins the log when the host reports it
        // accepted; an order still pending here was not accepted.
        let turn = (view.turn.active_player.clone(), view.turn.day);
        if self.auto_log.as_ref() != Some(&turn) {
            self.auto_log = Some(turn);
            self.turn_log.clear();
        }
        self.auto_pending = None;
        let result = self
            .with_observation(view, |agent, session| {
                let play = agent.act_in_session(session)?;
                Some((play, LogEntry::of_play(session.state(), &play)))
            })
            .flatten();
        self.auto_pending = result.and_then(|(_, entry)| entry);
        result.map(|(play, _)| play)
    }

    fn start_match(&mut self) {
        self.auto_log = None;
        self.auto_pending = None;
        self.turn_log.clear();
    }

    fn refresh(&mut self, view: &Observation) {
        let turn = (view.turn.active_player.clone(), view.turn.day);
        if self.auto_log.as_ref() == Some(&turn)
            && let Some(entry) = self.auto_pending.take()
        {
            self.turn_log.push(entry);
        }
    }

    fn reject(&mut self, _view: &Observation) {
        self.auto_pending = None;
    }
}

impl GreedyAgent {
    /// Select a play from a session that already contains the policy's view.
    ///
    /// Rollouts use this entry point when the authoritative position discloses
    /// all facts that this policy reads. It avoids an observation projection
    /// and a second session for each simulated command.
    pub(crate) fn act_in_session(&mut self, session: &Session) -> Option<Play> {
        self.order_in_session(session)
            .and_then(|order| Play::from_order(session, order))
    }

    /// Select an order for the current session without constructing its command.
    pub(crate) fn order_in_session(&mut self, session: &Session) -> Option<Order> {
        self.act_in_session_scoped::<false>(session, None, None, None, None)
    }

    /// [`GreedyAgent::order_in_session`], which takes the choice of an
    /// earlier decision of `memo` with the same inputs and keeps the choice
    /// of a new one there. The order and the draws from the tie-break stream
    /// are those of the decision without the memo.
    pub(crate) fn order_in_session_with(
        &mut self,
        session: &Session,
        memo: &mut DecisionMemo,
    ) -> Option<Order> {
        self.act_in_session_scoped::<false>(session, None, None, None, Some(memo))
    }

    /// Select a play for part of a turn from an existing session.
    pub(crate) fn act_in_session_for_units(
        &mut self,
        session: &Session,
        units: &[awvm::semantic::UnitId],
        allow_unitless: bool,
    ) -> Option<Play> {
        self.act_in_session_scoped::<false>(
            session,
            Some(LegalScope {
                units,
                unitless: allow_unitless,
            }),
            None,
            None,
            None,
        )
        .and_then(|order| Play::from_order(session, order))
    }

    /// Score every legal order without consuming the tie-break stream.
    pub(crate) fn score_in_session(&mut self, session: &Session) -> ScoredOrders {
        let mut candidates = Vec::new();
        self.act_in_session_scoped::<true>(session, None, Some(&mut candidates), None, None);
        ScoredOrders { candidates }
    }

    /// Return a stable identity for a legal order.
    pub fn order_candidate_id(order: Order) -> u64 {
        let unit = order.unit().map_or(u16::MAX, |unit| unit.get());
        let kind = match order.kind() {
            OrderKind::Wait => 1,
            OrderKind::Capture => 2,
            OrderKind::Supply => 3,
            OrderKind::Hide => 4,
            OrderKind::Reveal => 5,
            OrderKind::Explode => 6,
            OrderKind::Join => 7,
            OrderKind::Load => 8,
            OrderKind::Attack(target) => 0x10000 + u64::from(target.get()),
            OrderKind::Repair(target) => 0x20000 + u64::from(target.get()),
            OrderKind::Launch(target) => 0x30000 + u64::from(target.get()),
            OrderKind::Delete => 9,
            OrderKind::Produce(kind) => 0x40000 + u64::from(kind as u8),
            OrderKind::Unload(slot) => 0x50000 + u64::from(slot),
            OrderKind::EndTurn => 10,
            OrderKind::Tag => 11,
            OrderKind::Resign => 12,
            OrderKind::Timeout => 13,
            OrderKind::Power(level) => match level {
                awvm::commander::PowerLevel::Cop => 14,
                awvm::commander::PowerLevel::Scop => 15,
            },
        };
        (u64::from(unit) << 48) | (u64::from(order.destination().get()) << 32) | kind
    }

    fn act_in_session_scoped<const RECORD: bool>(
        &mut self,
        session: &Session,
        scope: Option<LegalScope<'_>>,
        scored: Option<&mut Vec<ScoredOrder>>,
        moves: Option<&mut Vec<MoveCandidate>>,
        memo: Option<&mut DecisionMemo>,
    ) -> Option<Order> {
        if !session.is_commandable() {
            return None;
        }
        awvm::benchmark::record_greedy_action();
        let log_key = if self.weights.uses_turn_log() {
            self.turn_log.key()
        } else {
            0
        };
        if !RECORD {
            if self.policy2_out.is_some() {
                // A check reads the features of every decision.
                self.selection.position = None;
            }
            if self
                .selection
                .matches(session.position_key(), log_key, scope)
            {
                if self.selection.ready {
                    return self.selection.choice.choose(&mut self.rng);
                }
                self.selection.ready = true;
            } else {
                self.selection.begin(session.position_key(), log_key, scope);
            }
        }
        // A decision for some units only, one that collects features or
        // orders, and one in a session with guessed health read more than an
        // entry keeps.
        let mut memo = memo
            .filter(|_| {
                !RECORD
                    && scope.is_none()
                    && self.policy2_out.is_none()
                    && session.knows_all_health()
            })
            .map(|memo| (position_hash(session.state()), memo));
        if let Some((hash, memo)) = memo.as_mut() {
            self.selection.ready = true;
            if let Some(choice) = memo.find(*hash, self, session.state()) {
                self.selection.choice.clone_from(choice);
                #[cfg(test)]
                self.check_memo_choice(session);
                return self.selection.choice.choose(&mut self.rng);
            }
        }
        let order = self.score_position::<RECORD>(session, scope, scored, moves);
        if let Some((hash, memo)) = memo {
            memo.insert(hash, self, session.state());
        }
        order
    }

    /// Score the position of a choice that a memo answered, and check that
    /// the decision selects and draws from the tie-break stream as the
    /// choice does. Test builds check each choice that a memo answers.
    #[cfg(test)]
    fn check_memo_choice(&mut self, session: &Session) {
        self.memo_checks += 1;
        let remembered = std::mem::take(&mut self.selection.choice);
        let rng = self.rng.clone();
        let order = self.score_position::<false>(session, None, None, None);
        assert_eq!(self.selection.choice, remembered, "the choice of the memo");
        let mut replay = rng.clone();
        assert_eq!(
            remembered.choose(&mut replay),
            order,
            "the order of the memo"
        );
        assert_eq!(
            replay.state(),
            self.rng.state(),
            "the tie draws of the memo"
        );
        self.rng = rng;
    }

    /// Score the legal orders of the position in `session` and select one,
    /// for [`GreedyAgent::act_in_session_scoped`]. With the selection ready,
    /// the selection keeps the choice.
    fn score_position<const RECORD: bool>(
        &mut self,
        session: &Session,
        scope: Option<LegalScope<'_>>,
        scored: Option<&mut Vec<ScoredOrder>>,
        moves: Option<&mut Vec<MoveCandidate>>,
    ) -> Option<Order> {
        let state = session.state();
        let seat = state.players.seat(&state.turn.active_player)?;
        let mut capture_needed = RECORD;
        let mut advance_needed = RECORD;
        for unit in state.units.iter().filter(|unit| unit.owner == seat) {
            let included = scope.is_none_or(|scope| scope.units.contains(&unit.id));
            match unit.location {
                Location::Board { .. }
                    if included && unit.action == awvm::semantic::UnitAction::Ready =>
                {
                    if ruleset::profile(unit.kind).can_capture {
                        capture_needed = true;
                    } else {
                        advance_needed = true;
                    }
                }
                Location::Cargo { .. } => {
                    capture_needed = true;
                    advance_needed = true;
                }
                _ => {}
            }
        }
        let unit_fields_needed = capture_needed || advance_needed;
        #[cfg(test)]
        let eager = self.eager_move_features;

        let Self {
            rng,
            weights,
            policy,
            capture_fields,
            advance_field,
            advance_for,
            advance_revision,
            fire_fields,
            fire_for,
            movement_bounds,
            enemy_units,
            target_reductions,
            hold_field,
            decay,
            occupant,
            counter,
            contest,
            vision,
            threat,
            fog,
            power_hold,
            selection,
            build_sites,
            move_context,
            viewer,
            move_buffers,
            turn_log,
            policy2_context,
            policy2_buffers,
            policy2_out,
            ..
        } = self;
        let fog = fog.as_deref().filter(|estimate| estimate.seat == seat);

        let board = Board {
            state,
            seat,
            weights,
        };
        if unit_fields_needed {
            board.decay_table(decay);
        }
        board.occupants(occupant);
        // A map priced at nothing is never built, and a contest at no discount
        // is priced at nothing: every property then reads the weight its
        // terrain gives it, which is the reading the field shipped with.
        if capture_needed && weights.contest_decay != 1.0 {
            contest.build_in(session, seat);
        } else {
            contest.forget();
        }
        if capture_needed {
            capture_fields.build(session, &board, decay, occupant, contest);
        }
        if advance_needed && board.advance_field(advance_field, advance_for, decay) {
            *advance_revision += 1;
        }
        // The firing position fields change the pull of our indirect units,
        // so a change also changes the revision that the movement bounds
        // read.
        if advance_needed
            && weights.firing_positions != 0.0
            && board.fire_fields(fire_fields, fire_for)
        {
            *advance_revision += 1;
        }
        // A term priced at nothing decides nothing, so the field it reads is
        // not built. That is what keeps every weighting below `defend` at the
        // throughput its numbers were taken at.
        if unit_fields_needed && weights.hold != 0.0 {
            board.hold_field(hold_field);
        } else {
            hold_field.clear();
        }
        // A map priced at nothing is never read, so it is never built. That
        // is what keeps the threatless weighting at the throughput it was
        // measured at, and it is what makes the two a comparison of one term.
        // The move model reads the map for its threat features, so a weighting
        // with the model builds the map also when the threat term is zero.
        if unit_fields_needed
            && (weights.threat != 0.0 || weights.move_policy != 0.0 || weights.uses_turn_log())
        {
            threat.set_commander_effects(weights.commander_effects);
            threat.set_overlay(fog.map(|estimate| Arc::clone(&estimate.threat)));
            threat.build(session, seat);
        }
        // A table priced at nothing decides nothing, so a weighting without
        // this term never pays to build one.
        if weights.counter != 0.0 {
            counter.build(&board);
        }
        // With fog off every tile is lit and every unit is seen, so the whole
        // of the vision term is zero however it is weighted. Not building the
        // map there is what keeps a standard game at the throughput its
        // numbers were taken at.
        let needs = Needs {
            focus: weights.scout_focus,
            focus_decay: weights.scout_decay,
            // The build term reads a kind's own vision and not the board, but
            // it is a fog term all the same, and it is priced beside the tiles
            // a play lights.
            disclosure: weights.scout != 0.0 || weights.scout_build != 0.0,
            cover: weights.conceal != 0.0,
        };
        if state.settings.fog {
            vision.build(state, seat, needs);
        } else {
            vision.forget();
        }

        let mut min_step = [0; MovementClass::COUNT];
        if !RECORD && let Some(travel) = session.travel(seat) {
            let mut checked = [false; MovementClass::COUNT];
            for unit in state.units.iter().filter(|unit| {
                unit.owner == seat
                    && unit.action == awvm::semantic::UnitAction::Ready
                    && scope.is_none_or(|scope| scope.units.contains(&unit.id))
            }) {
                let class = ruleset::profile(unit.kind).movement_class;
                let index = class.index();
                if !checked[index] {
                    min_step[index] = travel.minimum_entry_cost(class);
                    checked[index] = true;
                }
            }
        }
        let bound_weights_valid = !RECORD && Scorer::bound_weights_valid(weights);
        enemy_units.clear();
        if bound_weights_valid && unit_fields_needed {
            enemy_units.extend(state.units.iter().enumerate().filter_map(|(index, unit)| {
                let Location::Board { position } = unit.location else {
                    return None;
                };
                board.hostile(unit.owner).then_some((index, position))
            }));
        }
        let movement_bounds = if bound_weights_valid && !state.settings.fog && weights.hold == 0.0 {
            movement_bounds.borrow_mut().prepare(state);
            Some(&*movement_bounds)
        } else {
            None
        };
        target_reductions.borrow_mut().clear();
        if scope.is_none_or(|scope| scope.unitless) {
            choose_builds(session, seat, weights, build_sites);
        } else {
            build_sites.clear();
        }
        let fog_game = state.settings.fog;
        let policy2_model = (!RECORD && weights.move2).then(|| {
            if fog_game {
                move_policy2::fog_tree_model()
            } else {
                move_policy2::tree_model()
            }
        });
        // The next-unit model chooses among all units, so it plays only in a
        // decision over the whole position.
        let order_model = (!RECORD && weights.move2 && weights.move2_order && scope.is_none())
            .then(|| {
                if fog_game {
                    move_policy2::fog_unit_model()
                } else {
                    move_policy2::unit_model()
                }
            });
        let model = (!RECORD && weights.move_policy != 0.0 && policy2_model.is_none()).then(|| {
            let model = if state.settings.fog {
                move_policy::fog_model()
            } else {
                move_policy::model()
            };
            (model, weights.move_policy)
        });
        move_context.clear(*viewer == Some(seat));
        policy2_context.clear();
        let policy2 = (policy2_model.is_some() || order_model.is_some() || policy2_out.is_some())
            .then(|| {
                policy2_buffers.units.clear();
                policy2_buffers.unit_orders.clear();
                policy2_buffers.unit_moves.clear();
                policy2_buffers.rows.clear();
                policy2_buffers.ids.clear();
                Policy2Run {
                    model: policy2_model,
                    order_model,
                    context: policy2_context,
                    log: turn_log,
                    buffers: policy2_buffers,
                    all_units: order_model.is_some() || policy2_out.is_some(),
                    out: policy2_out.as_mut(),
                }
            });
        let scorer = Scorer {
            board: &board,
            movement_bounds,
            enemy_units,
            advance_revision: *advance_revision,
            capture_fields,
            advance_field,
            fire_fields,
            hold_field,
            occupant,
            counter,
            vision,
            threat,
            shortfall: std::cell::Cell::new(None),
            bound_weights_valid,
            production: [const { std::cell::Cell::new(None) }; UnitKind::COUNT],
            policy: *policy,
            min_step: &min_step,
            target_reductions,
            build_sites,
            power_hold: *power_hold,
        };

        let mut visitor = GreedyVisitor::<RECORD> {
            scorer,
            rng,
            scored,
            best: 0.0,
            tied: 0,
            chosen: None,
            preserve_denial_sacrifice: policy.preserve_denial_sacrifice,
            denial_sacrifice: None,
            selection,
            features: model.is_some() || moves.is_some() || policy2.is_some(),
            model,
            policy2,
            moves,
            context: move_context,
            unit_orders: std::mem::take(&mut move_buffers.0),
            unit_features: std::mem::take(&mut move_buffers.1),
            #[cfg(test)]
            eager,
        };
        match scope {
            Some(scope) => session.legal().visit_scoped(scope, &mut visitor),
            None => session.legal().visit_orders(&mut visitor),
        }
        visitor.flush();
        visitor.finish_policy2();
        *move_buffers = (
            std::mem::take(&mut visitor.unit_orders),
            std::mem::take(&mut visitor.unit_features),
        );
        if !RECORD && visitor.selection.ready {
            visitor.selection.choice.sacrifice = visitor.denial_sacrifice.map(|value| value.order);
        }

        // Nothing scores above zero when every unit has acted and nothing is
        // left worth doing, which is what ends the turn.
        match (visitor.chosen, visitor.denial_sacrifice) {
            (Some(order), Some(sacrifice)) if matches!(order.kind(), OrderKind::Wait) => {
                Some(sacrifice.order)
            }
            (Some(order), _) => Some(order),
            (None, Some(sacrifice)) => Some(sacrifice.order),
            (None, None) => None,
        }
    }
}

/// The unit that acts next, from the best greedy score of each unit and its
/// utility in the next-unit model: of the units whose best greedy score is
/// above zero (the greedy policy would play each of them in this turn), the
/// first with the highest utility. Also the highest best greedy score of
/// those units, which the order of the unit gets, so that it compares with
/// the orders that belong to no unit as the best unit order would. `None`
/// when no best greedy score is above zero.
fn next_unit(bests: impl Iterator<Item = f64>, utilities: &[f64]) -> Option<(usize, f64)> {
    let mut pick: Option<(usize, f64)> = None;
    let mut high = f64::NEG_INFINITY;
    for (index, (best, utility)) in bests.zip(utilities).enumerate() {
        if best <= 0.0 {
            continue;
        }
        high = high.max(best);
        if pick.is_none_or(|(_, value)| *utility > value) {
            pick = Some((index, *utility));
        }
    }
    pick.map(|(index, _)| (index, high))
}

/// The index of the first highest value, or `None` for no values.
fn argmax(values: &[f64]) -> Option<usize> {
    let mut chosen: Option<(usize, f64)> = None;
    for (index, value) in values.iter().enumerate() {
        if chosen.is_none_or(|(_, best)| *value > best) {
            chosen = Some((index, *value));
        }
    }
    chosen.map(|(index, _)| index)
}

/// Return the stable identity used for one scored order.
pub fn order_candidate_id(order: Order) -> u64 {
    GreedyAgent::order_candidate_id(order)
}

/// The board as the scoring reads it, with the seat that is asking.
pub(super) struct Board<'a> {
    pub(super) state: &'a State,
    pub(super) seat: PlayerIdx,
    pub(super) weights: &'a Weights,
}

impl Board<'_> {
    fn cells(&self) -> usize {
        self.state.board.dimensions().len()
    }

    fn cell(&self, position: Pos) -> Option<usize> {
        self.state
            .board
            .dimensions()
            .cell_index(position)
            .map(|cell| usize::from(cell.get()))
    }

    fn position(&self, cell: CellIdx) -> Option<Pos> {
        self.state.board.dimensions().position_of(cell)
    }

    /// Whether `seat` is one this player is at war with.
    pub(super) fn hostile(&self, other: PlayerIdx) -> bool {
        threat::hostile(self.state, self.seat, other)
    }

    /// Whether `terrain` is a lab that counts as a headquarters
    /// ([`Weights::decisive_labs`]): the switch is on, and the map has no
    /// headquarters.
    fn decisive_lab(&self, terrain: Terrain) -> bool {
        self.weights.decisive_labs
            && ruleset::terrain_has(terrain, TerrainTrait::LabVictory)
            && !has_headquarters(self.state)
    }

    /// What one property is worth as a place to walk to.
    ///
    /// The same as [`Board::property_weight`] except for the headquarters,
    /// which is worth the match when it is captured and one more property
    /// while it is still being walked at.
    fn approach_weight(&self, terrain: Terrain) -> f64 {
        if ruleset::terrain_has(terrain, TerrainTrait::CaptureDefeatsOwner)
            || self.decisive_lab(terrain)
        {
            self.weights.hq_approach
        } else {
            self.property_weight(terrain)
        }
    }

    /// What one property is worth to this agent, before proximity.
    ///
    /// The arms are tested in the order of the priorities, so a property that
    /// carries several traits is scored by the highest of them: an airport
    /// pays income as well, and is worth the air weight rather than the
    /// income one.
    fn property_weight(&self, terrain: Terrain) -> f64 {
        let has = |value| ruleset::terrain_has(terrain, value);
        if has(TerrainTrait::CaptureDefeatsOwner) || self.decisive_lab(terrain) {
            self.weights.hq
        } else if has(TerrainTrait::ProducesGround) {
            self.weights.land
        } else if has(TerrainTrait::ProducesAir) {
            self.weights.air
        } else if has(TerrainTrait::ProducesSea) {
            self.weights.naval
        } else if has(TerrainTrait::Income) {
            self.weights.income
        } else {
            self.weights.other_property
        }
    }

    /// Whether the property on this tile is one this player may capture.
    pub(super) fn capturable(&self, tile: &Tile) -> bool {
        if !ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable) {
            return false;
        }
        match tile.owner {
            TileOwner::NotOwnable => false,
            TileOwner::Neutral => true,
            TileOwner::Owned(holder) => self.hostile(holder),
        }
    }

    /// `proximity_decay` for each turn, and for each tile of the board's
    /// span, which is longer than any field needs and short enough to build.
    ///
    /// [`CaptureFields`] reads it by turns and [`Board::advance_field`] by
    /// tiles, and the two are not the same unit. Both clamp at the end of the
    /// table, where the pull is already smaller than anything that decides a
    /// play.
    fn decay_table(&self, out: &mut Vec<f64>) {
        let span = usize::from(self.state.board.width()) + usize::from(self.state.board.height());
        out.clear();
        let mut value = 1.0;
        for _ in 0..=span {
            out.push(value);
            value *= self.weights.proximity_decay;
        }
    }

    /// The unit standing on each tile, by roster index.
    fn occupants(&self, out: &mut Vec<Option<u16>>) {
        out.clear();
        out.resize(self.cells(), None);
        for (index, unit) in self.state.units.iter().enumerate() {
            let Location::Board { position } = unit.location else {
                continue;
            };
            if let (Some(cell), Ok(index)) = (self.cell(position), u16::try_from(index)) {
                out[cell] = Some(index);
            }
        }
    }

    /// The effective allowance of our capturer in this movement class.
    ///
    /// A pull field is read only by capturers, so a class without one is a
    /// search for each weight on the board that answers nobody.
    fn capture_allowance(&self, class: MovementClass) -> Option<u16> {
        self.state.units.iter().find_map(|unit| {
            let profile = ruleset::profile(unit.kind);
            (matches!(unit.location, Location::Board { .. })
                && unit.owner == self.seat
                && profile.can_capture
                && profile.movement_class == class)
                .then(|| {
                    commander::effective_move(self.state, unit, profile.movement, profile.domain)
                        .min(u64::from(u16::MAX)) as u16
                })
        })
    }

    /// Build the firing position field of each indirect kind that we hold on
    /// the board. Return whether a field changed.
    ///
    /// The value of a tile for a kind is [`Weights::firing_positions`] times the
    /// best expected damage, in funds, that one strike of a whole unit of the
    /// kind does from the tile to one enemy unit on the board. The strike is
    /// the neutral strike ([`strike`]) times the day-to-day attack of our
    /// commander, and at most the whole enemy unit. The tiles are those in
    /// the attack range of the kind, with the range that our commander adds
    /// day to day ([`crate::threat::seat_day_to_day`]). An enemy unit that can capture
    /// and stands on a property that is ours or neutral counts 1.5 times,
    /// because the strike stops a capture.
    fn fire_fields(
        &self,
        out: &mut Vec<(UnitKind, Vec<f64>)>,
        built: &mut Option<FireContext>,
    ) -> bool {
        let state = self.state;
        let mut kinds: Vec<UnitKind> = state
            .units
            .iter()
            .filter(|unit| {
                unit.owner == self.seat
                    && matches!(unit.location, Location::Board { .. })
                    && ruleset::profile(unit.kind).fire_mode == ruleset::FireMode::Indirect
            })
            .map(|unit| unit.kind)
            .collect();
        kinds.sort_by_key(|kind| kind.index());
        kinds.dedup();
        let enemies: Vec<(UnitKind, Pos, u8, bool)> = state
            .units
            .iter()
            .filter_map(|unit| {
                let Location::Board { position } = unit.location else {
                    return None;
                };
                if !self.hostile(unit.owner) {
                    return None;
                }
                let tile = state.board.tile(position);
                let contested = ruleset::profile(unit.kind).can_capture
                    && ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable)
                    && tile.owner.player().is_none_or(|owner| !self.hostile(owner));
                Some((unit.kind, position, unit.hp, contested))
            })
            .collect();
        let context = FireContext {
            seat: self.seat,
            dimensions: state.board.dimensions(),
            weight: self.weights.firing_positions,
            kinds,
            enemies,
            commander: state
                .players
                .get(self.seat.get())
                .and_then(|player| player.commanders.iter().find(|co| co.active))
                .map(|co| co.id),
        };
        if built.as_ref() == Some(&context) {
            return false;
        }
        let dimensions = context.dimensions;
        out.clear();
        for kind in &context.kinds {
            let profile = ruleset::profile(*kind);
            let Some(range) = profile.indirect_range else {
                continue;
            };
            let values = crate::threat::seat_day_to_day(state, self.seat, *kind);
            let attack = values.attack as f64 / 100.0;
            let maximum = range
                .maximum
                .saturating_add_signed(values.range_add)
                .max(range.minimum);
            let reach = i16::try_from(maximum).unwrap_or(i16::MAX);
            let mut field = vec![0.0; dimensions.len()];
            for (target, position, hp, contested) in &context.enemies {
                let share = (strike(*kind, *target) * attack).min(1.0);
                if share <= 0.0 {
                    continue;
                }
                let mut value = context.weight * share * cost(*target) * f64::from(*hp) / 100.0;
                if *contested {
                    value *= 1.5;
                }
                for dy in -reach..=reach {
                    let span = reach - dy.abs();
                    for dx in -span..=span {
                        let Some(tile) = position.offset(dx, dy) else {
                            continue;
                        };
                        if position.distance(tile) < range.minimum {
                            continue;
                        }
                        let Some(cell) = dimensions.cell_index(tile) else {
                            continue;
                        };
                        let slot = &mut field[usize::from(cell.get())];
                        if value > *slot {
                            *slot = value;
                        }
                    }
                }
            }
            out.push((*kind, field));
        }
        *built = Some(context);
        true
    }

    /// How much each tile wants a unit that fights.
    ///
    /// The nearest enemy, priced by what it costs to build. This is the term
    /// that keeps an army walking when nothing is in range of it yet.
    fn advance_field(
        &self,
        out: &mut Vec<f64>,
        built: &mut Option<AdvanceContext>,
        decay: &[f64],
    ) -> bool {
        let enemies = || {
            self.state.units.iter().filter_map(|unit| {
                let Location::Board { position } = unit.location else {
                    return None;
                };
                self.hostile(unit.owner)
                    .then_some((unit.kind, position, unit.hp))
            })
        };
        if built.as_ref().is_some_and(|context| {
            context.dimensions == self.state.board.dimensions()
                && context.weight == self.weights.advance
                && context.decay == decay
                && context.enemies.iter().copied().eq(enemies())
        }) {
            return false;
        }
        let context = AdvanceContext {
            dimensions: self.state.board.dimensions(),
            weight: self.weights.advance,
            decay: decay.to_vec(),
            enemies: enemies().collect(),
        };
        out.clear();
        out.resize(self.cells(), 0.0);
        let width = usize::from(self.state.board.width());
        let mut pulls = Vec::with_capacity(decay.len());
        for (kind, target, hp) in &context.enemies {
            let weight = self.weights.advance * cost(*kind) * (f64::from(*hp) / 100.0);
            if usize::from(target.x) >= width {
                for (y, row) in out.chunks_mut(width).enumerate() {
                    for (x, value) in row.iter_mut().enumerate() {
                        let distance =
                            usize::from(target.x).abs_diff(x) + usize::from(target.y).abs_diff(y);
                        let pull = weight * decay[distance];
                        if pull > *value {
                            *value = pull;
                        }
                    }
                }
                continue;
            }
            pulls.clear();
            pulls.extend(decay.iter().map(|decay| weight * decay));
            for (y, row) in out.chunks_mut(width).enumerate() {
                let vertical = usize::from(target.y).abs_diff(y);
                let pivot = usize::from(target.x);
                let (left, right) = row.split_at_mut(pivot);
                let left_start = vertical + 1;
                for (value, pull) in left.iter_mut().rev().zip(&pulls[left_start..]) {
                    *value = if *pull > *value { *pull } else { *value };
                }
                for (value, pull) in right.iter_mut().zip(&pulls[vertical..]) {
                    *value = if *pull > *value { *pull } else { *value };
                }
            }
        }
        *built = Some(context);
        true
    }

    /// What standing on each tile is worth as a garrison.
    ///
    /// Only a property of ours can be garrisoned, and only one an enemy
    /// capturer is near is worth a unit's turn. The value is the property's
    /// own weight, decayed by the tiles between it and the nearest enemy that
    /// could take it, so a headquarters with a soldier beside it outbids a
    /// city on the far side of the board without either being named.
    ///
    /// Distance is the straight line and not the route, which is the fidelity
    /// [`Board::advance_field`] already has. The nearest enemy capturer is
    /// what decides the deadline, so this is a walk over our properties
    /// against the enemy capturers on the board, and not a search.
    fn hold_field(&self, out: &mut Vec<f64>) {
        out.clear();
        out.resize(self.cells(), 0.0);
        for (position, tile) in self.state.board.iter() {
            if !ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable) {
                continue;
            }
            if tile.owner != TileOwner::Owned(self.seat) {
                continue;
            }
            let Some(cell) = self.cell(position) else {
                continue;
            };
            let Some(distance) = self.nearest_hostile_capturer(position) else {
                continue;
            };
            let decay = self
                .weights
                .hold_decay
                .powi(i32::try_from(distance).unwrap_or(i32::MAX));
            out[cell] = self.weights.hold * self.property_weight(tile.terrain) * decay;
        }
    }

    /// The tiles between `position` and the nearest enemy unit that captures,
    /// or `None` when the enemy fields none we can see.
    fn nearest_hostile_capturer(&self, position: Pos) -> Option<u64> {
        self.state
            .units
            .iter()
            .filter_map(|unit| {
                let Location::Board { position: from } = unit.location else {
                    return None;
                };
                (self.hostile(unit.owner) && ruleset::profile(unit.kind).can_capture)
                    .then(|| from.distance(position))
            })
            .min()
    }

    /// The army to price a build against, one entry for each kind in it.
    ///
    /// The health of every unit of a kind, added up as shares of a whole
    /// unit, so a damaged army counts for less than a whole one and a kind
    /// nobody fields is not in the list at all.
    ///
    /// **What is not seen is assumed to look like us.** Under fog the enemy
    /// units in sight are a handful of the ones they hold, and an army priced
    /// against a handful is priced against nothing: every kind reads the same
    /// value and the factory draws one at random. Where our own army is
    /// larger than what we can see of theirs, the difference is filled in
    /// with our own composition. It is the one guess on the board that costs
    /// nothing to make and is wrong in the same direction for both players.
    fn enemy_army(&self, out: &mut Vec<(UnitKind, f64)>) {
        out.clear();
        let mut seen = 0.0;
        let mut ours = 0.0;
        for unit in self.state.units.iter() {
            if !matches!(unit.location, Location::Board { .. }) {
                continue;
            }
            if unit.owner == self.seat {
                ours += health_of(unit);
                continue;
            }
            if !self.hostile(unit.owner) {
                continue;
            }
            seen += health_of(unit);
            add_to(out, unit.kind, health_of(unit));
        }

        let missing = ours - seen;
        if missing <= 0.0 || ours <= 0.0 {
            out.sort_unstable_by_key(|(kind, _)| kind.index());
            return;
        }
        let share = missing / ours;
        for unit in self.state.units.iter() {
            if unit.owner != self.seat || !matches!(unit.location, Location::Board { .. }) {
                continue;
            }
            add_to(out, unit.kind, health_of(unit) * share);
        }
        // The roster order is the board's own, so a list that is the same
        // army must read the same both times it is compared.
        out.sort_unstable_by_key(|(kind, _)| kind.index());
    }

    fn is_our_capturer(&self, index: u16) -> bool {
        self.state
            .units
            .at(usize::from(index))
            .is_some_and(|unit| unit.owner == self.seat && ruleset::profile(unit.kind).can_capture)
    }

    /// The properties this player could still take, less the capturers it
    /// already holds.
    ///
    /// This is what makes an infantry worth building. It falls as the board
    /// fills, so production moves to the units that fight once every property
    /// has somebody walking at it.
    fn capturer_shortfall(&self, occupant: &[Option<u16>]) -> f64 {
        let open = self
            .state
            .board
            .iter()
            .filter(|(position, tile)| {
                self.capturable(tile)
                    && self.cell(*position).is_some_and(|cell| {
                        !occupant[cell].is_some_and(|index| self.is_our_capturer(index))
                    })
            })
            .count();
        let capturers = self
            .state
            .units
            .iter()
            .filter(|unit| unit.owner == self.seat && ruleset::profile(unit.kind).can_capture)
            .count();
        f64::from(u32::try_from(open.saturating_sub(capturers)).unwrap_or(u32::MAX))
    }
}

/// Add one kind's health to a roster summary, in place.
fn add_to(army: &mut Vec<(UnitKind, f64)>, kind: UnitKind, health: f64) {
    match army.iter_mut().find(|(known, _)| *known == kind) {
        Some((_, held)) => *held += health,
        None => army.push((kind, health)),
    }
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero(value: &f64) -> bool {
    *value == 0.0
}

#[allow(clippy::trivially_copy_pass_by_ref)]
const fn is_false(value: &bool) -> bool {
    !*value
}

/// `score`, or a value between zero and `floor` when `score` is below
/// `floor`.
///
/// The map is continuous and increasing, so it keeps the order of scores. A
/// floor of zero returns `score`.
fn floored(score: f64, floor: f64) -> f64 {
    /// The score difference that divides the floored value by e.
    const SCALE: f64 = 1_000.0;
    if floor <= 0.0 || score >= floor {
        return score;
    }
    floor * ((score - floor) / SCALE).exp()
}

/// What one unit costs to replace, in funds.
pub(super) fn cost(kind: UnitKind) -> f64 {
    ruleset::profile(kind).cost as f64
}

/// A unit's health as a share of a whole one.
fn health_of(unit: &Unit) -> f64 {
    f64::from(unit.hp) / 100.0
}

/// Capture progress one turn of this unit puts into a property.
///
/// The ruleset spends the unit's visible health, so a unit at half health
/// takes twice as long. This value does not read the commander capture bonus.
/// [`capture_strength`] reads it.
fn capture_progress(unit: &Unit) -> u8 {
    unit.hp.div_ceil(10)
}

/// When a capture estimate applies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CaptureTurn {
    /// The current turn, with the power that is active now.
    Now,
    /// The next turn of the owner of the unit.
    ///
    /// A power ends at the start of the next turn of its owner, so the power
    /// that is active now does not apply. The owner can use a power before
    /// the capture, so the estimate is the largest rate of no power and each
    /// power that the meter of the owner can pay for now.
    Next,
}

/// Whether the board has a headquarters.
pub(crate) fn has_headquarters(state: &State) -> bool {
    state
        .board
        .tiles()
        .any(|tile| ruleset::terrain_has(tile.terrain, TerrainTrait::CaptureDefeatsOwner))
}

/// The capture points that `unit` takes off a property in one turn, at
/// `visual_hp` visible health, with the capture bonus of its commander.
///
/// The value comes from [`commander::effective_capture_points`] and
/// [`commander::capture_points_with_power`], so it agrees with the engine.
pub(crate) fn capture_strength(state: &State, unit: &Unit, visual_hp: u8, turn: CaptureTurn) -> u8 {
    let hp = u64::from(visual_hp);
    let points = match turn {
        CaptureTurn::Now => commander::effective_capture_points(state, unit, hp),
        CaptureTurn::Next => {
            let mut best = commander::capture_points_with_power(state, unit, hp, None);
            let owner = state
                .players
                .get(unit.owner.get())
                .and_then(|player| player.commanders.iter().find(|co| co.active));
            if let Some(co) = owner {
                for level in [commander::PowerLevel::Cop, commander::PowerLevel::Scop] {
                    let affordable = commander::power_activation_cost(co.id, level, co.power_uses)
                        .ok()
                        .flatten()
                        .is_some_and(|cost| co.power_charge >= cost);
                    if affordable {
                        best = best.max(commander::capture_points_with_power(
                            state,
                            unit,
                            hp,
                            Some(level),
                        ));
                    }
                }
            }
            best
        }
    };
    u8::try_from(points).unwrap_or(u8::MAX)
}

/// The `capture_points` of a property nobody is capturing.
pub(super) const WHOLE_PROPERTY: u8 = 20;

/// What one turn of capturing a property of `weight` is worth.
///
/// `points` is what the property has left and `progress` is what this unit
/// takes off it this turn. The two bonuses are the whole of the "finish"
/// clause of the priorities: a capture that completes now pays from this turn,
/// one that completes on the next turn pays soon, and one that leaves the
/// property still standing pays nothing yet.
fn capture_value(weights: &Weights, weight: f64, points: u8, progress: u8) -> f64 {
    let remaining = points.saturating_sub(progress);
    let bonus = if remaining == 0 {
        weights.capture_completion
    } else if remaining <= progress {
        weights.capture_two_turn
    } else {
        0.0
    };
    weight * (weights.capture + bonus)
}

/// Everything one play is scored against.
struct GreedyVisitor<'a, const RECORD: bool> {
    scorer: Scorer<'a>,
    rng: &'a mut Rng,
    scored: Option<&'a mut Vec<ScoredOrder>>,
    best: f64,
    tied: u64,
    chosen: Option<Order>,
    preserve_denial_sacrifice: bool,
    denial_sacrifice: Option<DenialSacrifice>,
    selection: &'a mut Selection,
    /// Whether the orders of each unit go through the move features: when
    /// the first or the second move model is on, or when the move candidates
    /// or the features of the second model are collected.
    features: bool,
    /// The move model and its strength, when the model chooses the order of
    /// each unit.
    model: Option<(&'static MoveModel, f64)>,
    /// The second move model, the next-unit model and their features, when
    /// they play or their features are collected.
    policy2: Option<Policy2Run<'a>>,
    /// Where the move candidates go when they are collected.
    moves: Option<&'a mut Vec<MoveCandidate>>,
    /// The board values of the move features. They are calculated when the
    /// first unit needs them.
    context: &'a mut MoveContext,
    /// The scored orders of the current unit, until all its orders are
    /// scored.
    unit_orders: Vec<UnitOrder>,
    /// The move features of the orders of the current unit.
    unit_features: Vec<move_policy::MoveFeatures>,
    /// [`GreedyAgent::eager_move_features`].
    #[cfg(test)]
    eager: bool,
}

/// Put the utility of each candidate order of a unit in `scores` and return
/// the index of the highest.
fn choose_order(
    model: &Move2Model,
    features: &[Policy2Features],
    scores: &mut Vec<f64>,
) -> Option<usize> {
    model.utilities(features, scores);
    argmax(scores)
}

/// The state of the second model in one decision.
struct Policy2Run<'a> {
    /// The tree move model ([`Weights::move2`]), or `None` when it is off.
    model: Option<&'static Move2Model>,
    /// The next-unit model, when it chooses the unit ([`Weights::move2_order`]).
    order_model: Option<&'static UnitModel>,
    context: &'a mut Policy2Context,
    log: &'a TurnLog,
    buffers: &'a mut Policy2Buffers,
    /// Whether every unit gets its features: for the next-unit model, a
    /// check or the extractor.
    all_units: bool,
    /// Where the features go, when they are collected.
    out: Option<&'a mut Policy2Outputs>,
}

/// The buffers of the second model, kept across decisions so that a
/// decision does not allocate them.
#[derive(Debug, Default)]
struct Policy2Buffers {
    orders: Vec<Order>,
    moves: Vec<move_policy::MoveFeatures>,
    totals: Vec<f64>,
    indices: Vec<usize>,
    features: Vec<Policy2Features>,
    /// The utility of each candidate order, or of each unit.
    scores: Vec<f64>,
    /// For the next-unit model, each unit with candidate orders: the range
    /// of its candidate orders in `unit_orders` and `unit_moves`, its highest
    /// greedy score and its identity.
    units: Vec<(usize, usize, f64, awvm::semantic::UnitId)>,
    unit_orders: Vec<UnitOrder>,
    unit_moves: Vec<move_policy::MoveFeatures>,
    /// The next-unit features of those units, and their identities.
    rows: Vec<UnitFeatures>,
    ids: Vec<awvm::semantic::UnitId>,
}

impl Policy2Buffers {
    const fn new() -> Self {
        Self {
            orders: Vec::new(),
            moves: Vec::new(),
            totals: Vec::new(),
            indices: Vec::new(),
            features: Vec::new(),
            scores: Vec::new(),
            units: Vec::new(),
            unit_orders: Vec::new(),
            unit_moves: Vec::new(),
            rows: Vec::new(),
            ids: Vec::new(),
        }
    }
}

/// One scored order of the unit that [`GreedyVisitor`] holds back for the
/// move model.
#[derive(Clone, Debug)]
struct UnitOrder {
    order: Order,
    breakdown: GreedyScoreBreakdown,
    forecast: Option<ForecastValues>,
}

/// A losing attack that delays an enemy capture by enough to cover its unit
/// loss.
#[derive(Clone, Copy)]
struct DenialSacrifice {
    order: Order,
    score: f64,
    denial: f64,
}

impl<const RECORD: bool> GreedyVisitor<'_, RECORD> {
    fn consider(&mut self, order: Order, forecast: Option<&Forecast>) {
        let breakdown = self.scorer.score_breakdown(order, forecast);
        if self.features {
            // The orders of one unit are one choice group. The unload orders
            // of a transport are a separate group: the legal orders give them
            // after the orders of all units, so they follow the other orders
            // of the transport that the legal orders give last.
            let unload = |order: Order| matches!(order.kind(), OrderKind::Unload(_));
            if self.unit_orders.first().is_some_and(|first| {
                first.order.unit() != order.unit() || unload(first.order) != unload(order)
            }) {
                self.flush();
            }
            if self.scorer.has_move_features(order) {
                self.unit_orders.push(UnitOrder {
                    order,
                    breakdown,
                    forecast: forecast.map(ForecastValues::from),
                });
                return;
            }
        }
        self.take(order, breakdown);
    }

    /// Give the scored orders of the current unit to the selection. With the
    /// move model, the order that the model chooses gets the highest greedy
    /// score of the unit, and the other orders get zero.
    ///
    /// The other orders also lose their attack terms, so they cannot be a
    /// denial sacrifice ([`TacticalPolicy::preserve_denial_sacrifice`]): the
    /// model chooses the order of the unit, and a sacrifice of the unit is
    /// kept only when the model chooses it. In six games of `planner-v8-move`
    /// without fog (all decisions, with the simulated ones), 17 of about
    /// 300,000 decisions lost a sacrifice that the policy would have played
    /// without the model.
    fn flush(&mut self) {
        if self.unit_orders.is_empty() {
            return;
        }
        let mut orders = std::mem::take(&mut self.unit_orders);
        let best = orders
            .iter()
            .map(|entry| entry.breakdown.total)
            .fold(f64::NEG_INFINITY, f64::max);
        #[cfg(test)]
        let lazy = !self.eager;
        #[cfg(not(test))]
        let lazy = true;
        let all_units = self.policy2.as_ref().is_some_and(|run| run.all_units);
        if lazy
            && self.moves.is_none()
            && !all_units
            && !self.model_can_change_selection(best, &orders)
        {
            // The model choice cannot change the selection, so the features
            // are not calculated. The orders of the unit change nothing.
            orders.clear();
            self.unit_orders = orders;
            return;
        }
        self.evaluate(&mut orders, best);
        self.unit_orders = orders;
    }

    /// Calculate the features of the orders of one unit, let the model
    /// choose, and give the orders to the selection.
    fn evaluate(&mut self, orders: &mut Vec<UnitOrder>, best: f64) {
        let first = orders[0].order;
        let basis = self.scorer.unit_basis(first);
        let unit = first.unit().and_then(|index| self.scorer.unit(index));
        let capturer = unit.is_some_and(|unit| ruleset::profile(unit.kind).can_capture);
        self.context.prepare(self.scorer.board, capturer);
        // Without the first move model and the collection, only the second
        // model reads the move features: of its candidate orders, whose
        // greedy score features it sets again.
        let all_orders = self.model.is_some() || self.moves.is_some();
        let mut features = std::mem::take(&mut self.unit_features);
        features.clear();
        features.extend(orders.iter().map(|entry| {
            if !all_orders && !move_policy2::is_candidate(entry.order.kind()) {
                return [0.0; move_policy::MOVE_FEATURE_COUNT];
            }
            let mut features = basis
                .as_ref()
                .and_then(|basis| self.move_features(basis, entry))
                .unwrap_or([0.0; move_policy::MOVE_FEATURE_COUNT]);
            if all_orders {
                move_policy::set_greedy_features(best, entry.breakdown.total, &mut features);
            }
            features
        }));
        if let Some(moves) = self.moves.as_deref_mut()
            && let Some(unit) = unit
        {
            for (entry, features) in orders.iter().zip(&features) {
                moves.push(MoveCandidate {
                    order: entry.order,
                    unit: unit.id,
                    breakdown: entry.breakdown,
                    features: *features,
                });
            }
        }
        let mut chosen = None;
        if let Some((model, strength)) = self.model
            && let Some(kind) = unit.map(|unit| unit.kind)
        {
            let mut index_chosen = 0;
            let mut chosen_utility = f64::NEG_INFINITY;
            for (index, features) in features.iter().enumerate() {
                let utility = model.utility(kind, features, strength);
                if utility > chosen_utility {
                    index_chosen = index;
                    chosen_utility = utility;
                }
            }
            chosen = Some(index_chosen);
        }
        // The second model: the candidate orders of a unit on the board. The
        // unloads of a transport are a group of their own, which the greedy
        // scores decide.
        let mut deferred = false;
        if let Some(run) = self.policy2.as_mut()
            && let Some(unit) = unit
            && !matches!(first.kind(), OrderKind::Unload(_))
            && let Location::Board { position: origin } = unit.location
            && let Some(origin_cell) = self
                .scorer
                .board
                .state
                .board
                .dimensions()
                .cell_index(origin)
        {
            let state = self.scorer.board.state;
            let seat = self.scorer.board.seat;
            let buffers = &mut *run.buffers;
            buffers.indices.clear();
            buffers.orders.clear();
            buffers.moves.clear();
            buffers.totals.clear();
            for (index, entry) in orders.iter().enumerate() {
                if move_policy2::is_candidate(entry.order.kind()) {
                    buffers.indices.push(index);
                    buffers.orders.push(entry.order);
                    buffers.moves.push(features[index]);
                    buffers.totals.push(entry.breakdown.total);
                }
            }
            if !buffers.indices.is_empty() {
                // The greedy score features read the best of the candidate
                // orders. The extractor sees the other orders of a unit too
                // (a deletion, for one), which play does not visit.
                let candidate_best = buffers
                    .totals
                    .iter()
                    .copied()
                    .fold(f64::NEG_INFINITY, f64::max);
                for (features, total) in buffers.moves.iter_mut().zip(&buffers.totals) {
                    move_policy::set_greedy_features(candidate_best, *total, features);
                }
                run.context.prepare(state, seat);
                // With the next-unit model, the move model scores only the
                // unit that it takes ([`Self::finish_policy2`]), unless the
                // features of every unit are collected.
                let scored = run.order_model.is_none() || run.out.is_some();
                if scored {
                    move_policy2::order_features(
                        run.context,
                        run.log,
                        state,
                        seat,
                        unit,
                        origin,
                        &buffers.orders,
                        &buffers.moves,
                        &mut buffers.features,
                    );
                }
                // With the next-unit model, the move model chooses only for
                // the unit that it takes ([`Self::finish_policy2`]).
                let model = run.model.filter(|_| run.order_model.is_none());
                let choice = model
                    .and_then(|model| choose_order(model, &buffers.features, &mut buffers.scores));
                if let Some(choice) = choice {
                    chosen = Some(buffers.indices[choice]);
                }
                let wants_rows = run.order_model.is_some() || run.out.is_some();
                if wants_rows {
                    buffers.rows.push(move_policy2::unit_row(
                        run.context,
                        run.log,
                        unit,
                        origin,
                        &buffers.orders,
                        &buffers.moves,
                        &buffers.totals,
                        origin_cell,
                    ));
                    buffers.ids.push(unit.id);
                }
                if let Some(out) = run.out.as_deref_mut() {
                    for (order, x) in buffers.orders.iter().zip(&buffers.features) {
                        out.orders.push(Move2Candidate {
                            order: *order,
                            unit: unit.id,
                            features: *x,
                        });
                    }
                }
                if run.order_model.is_some() {
                    // Keep the candidate orders and their move features for
                    // the move model of the unit that the next-unit model
                    // takes.
                    let start = buffers.unit_orders.len();
                    buffers
                        .unit_orders
                        .extend(buffers.indices.iter().map(|index| orders[*index].clone()));
                    buffers.unit_moves.extend_from_slice(&buffers.moves);
                    buffers
                        .units
                        .push((start, buffers.unit_orders.len(), best, unit.id));
                    deferred = true;
                }
            }
        }
        if let Some(chosen) = chosen {
            for (index, entry) in orders.iter_mut().enumerate() {
                if index == chosen {
                    entry.breakdown.total = best;
                } else {
                    entry.breakdown.total = 0.0;
                    entry.breakdown.attack = None;
                }
            }
        }
        self.unit_features = features;
        if deferred {
            // The next-unit model takes the unit after all units are scored
            // ([`Self::finish_policy2`]).
            orders.clear();
        }
        for entry in orders.drain(..) {
            self.take(entry.order, entry.breakdown);
        }
    }

    /// After the visit: let the next-unit model choose the unit, and give the
    /// next-unit features to the extractor.
    fn finish_policy2(&mut self) {
        let Some(run) = self.policy2.as_mut() else {
            return;
        };
        if run.buffers.rows.is_empty() {
            return;
        }
        move_policy2::finish_unit_rows(run.context, run.log, &mut run.buffers.rows);
        if let Some(out) = run.out.as_deref_mut() {
            out.units.extend(
                run.buffers
                    .ids
                    .iter()
                    .copied()
                    .zip(run.buffers.rows.iter().copied()),
            );
        }
        let Some(model) = run.order_model else {
            return;
        };
        let buffers = &mut *run.buffers;
        model.utilities(&buffers.rows, &mut buffers.scores);
        let Some((index, high)) = next_unit(
            buffers.units.iter().map(|(_, _, best, _)| *best),
            &buffers.scores,
        ) else {
            return;
        };
        // The move model chooses the order of that unit.
        let (start, end, _, id) = buffers.units[index];
        let state = self.scorer.board.state;
        let seat = self.scorer.board.seat;
        let Some(unit) = state.units.get(id) else {
            return;
        };
        let Location::Board { position: origin } = unit.location else {
            return;
        };
        buffers.orders.clear();
        buffers.orders.extend(
            buffers.unit_orders[start..end]
                .iter()
                .map(|entry| entry.order),
        );
        move_policy2::order_features(
            run.context,
            run.log,
            state,
            seat,
            unit,
            origin,
            &buffers.orders,
            &buffers.unit_moves[start..end],
            &mut buffers.features,
        );
        let choice = run
            .model
            .and_then(|model| choose_order(model, &buffers.features, &mut buffers.scores));
        // Without a choice, the order with the best greedy score.
        let chosen = choice.unwrap_or_else(|| {
            buffers.unit_orders[start..end]
                .iter()
                .enumerate()
                .fold((0, f64::NEG_INFINITY), |(at, high), (index, entry)| {
                    if entry.breakdown.total > high {
                        (index, entry.breakdown.total)
                    } else {
                        (at, high)
                    }
                })
                .0
        });
        let entry = &buffers.unit_orders[start + chosen];
        let order = entry.order;
        let mut breakdown = entry.breakdown;
        breakdown.total = high;
        self.take(order, breakdown);
    }

    fn move_features(
        &self,
        basis: &UnitBasis,
        entry: &UnitOrder,
    ) -> Option<move_policy::MoveFeatures> {
        self.scorer.move_features(
            self.context,
            basis,
            entry.order,
            entry.forecast.as_ref(),
            &entry.breakdown,
        )
    }

    /// Whether the order that the move model chooses for a unit can change
    /// the selection. `best` is the highest greedy score of the unit.
    ///
    /// The chosen order gets `best` and the other orders get zero. An order
    /// with zero never changes the selection: the selected score is above
    /// zero, or nothing is selected yet. So only the chosen order can change
    /// the selection: when `best` is above the selected score or equal to
    /// it, or when the chosen order is a denial sacrifice ([`Self::flush`]).
    /// The choice is not known before the features are calculated, so the
    /// check is true when any order of the unit can be a sacrifice.
    fn model_can_change_selection(&self, best: f64, orders: &[UnitOrder]) -> bool {
        if best > self.best || (best == self.best && self.chosen.is_some()) {
            return true;
        }
        self.preserve_denial_sacrifice
            && orders.iter().any(|entry| {
                entry.breakdown.attack.is_some_and(|attack| {
                    attack.attacker_loss < 0.0 && attack.capture_denial >= -attack.attacker_loss
                })
            })
    }

    fn take(&mut self, order: Order, breakdown: GreedyScoreBreakdown) {
        if RECORD && let Some(scored) = self.scored.as_deref_mut() {
            scored.push(ScoredOrder {
                candidate_id: GreedyAgent::order_candidate_id(order),
                order,
                score: breakdown.total,
                capture: breakdown.capture,
                breakdown,
            });
        }
        if !RECORD {
            if self.preserve_denial_sacrifice
                && let Some(attack) = breakdown.attack
                && attack.attacker_loss < 0.0
                && attack.capture_denial >= -attack.attacker_loss
            {
                let replacement = self.denial_sacrifice.is_none_or(|current| {
                    attack.capture_denial > current.denial
                        || (attack.capture_denial == current.denial
                            && breakdown.total > current.score)
                });
                if replacement {
                    self.denial_sacrifice = Some(DenialSacrifice {
                        order,
                        score: breakdown.total,
                        denial: attack.capture_denial,
                    });
                }
            }
            let score = breakdown.total;
            if score > self.best {
                self.best = score;
                self.tied = 1;
                self.chosen = Some(order);
                if self.selection.ready {
                    let choice = &mut self.selection.choice;
                    choice.initial = Some(order);
                    choice.final_start = choice.draws.len();
                }
            } else if score == self.best && self.chosen.is_some() {
                self.tied += 1;
                if self.selection.ready {
                    self.selection.choice.draws.push((self.tied, order));
                }
                if self.rng.below(self.tied) == 0 {
                    self.chosen = Some(order);
                }
            }
        }
    }
}

impl<const RECORD: bool> LegalVisitor for GreedyVisitor<'_, RECORD> {
    const ATTACK_CONTEXT: bool = true;
    const ACTIONS: OrderMask = if RECORD {
        OrderMask::ALL
    } else {
        OrderMask::from_untargeted(&[
            OrderKind::Wait,
            OrderKind::Capture,
            OrderKind::Supply,
            OrderKind::Join,
            OrderKind::Load,
        ])
        .with_targets(TargetKind::Attack)
    };
    const DELETE: bool = RECORD;

    fn visit_unit(&mut self, unit: UnitIdx) -> bool {
        self.flush();
        if RECORD || self.chosen.is_none() || self.policy2.as_ref().is_some_and(|run| run.all_units)
        {
            return true;
        }
        let Some(bound) = self.scorer.unit_score_bound(unit, self.best) else {
            return true;
        };
        let visit = bound >= self.best;
        #[cfg(debug_assertions)]
        if !visit {
            self.scorer.check_unit_score_bound(unit, bound);
        }
        visit
    }

    fn order(&mut self, order: Order) {
        self.consider(order, None);
    }

    fn attack(&mut self, candidate: AttackCandidate<'_>) {
        self.consider(candidate.order, candidate.forecast.as_ref());
    }
}

/// Everything one play is scored against.
pub(super) struct Scorer<'a> {
    pub(super) board: &'a Board<'a>,
    movement_bounds: Option<&'a std::cell::RefCell<MovementBounds>>,
    enemy_units: &'a [(usize, Pos)],
    advance_revision: u64,
    capture_fields: &'a CaptureFields,
    advance_field: &'a [f64],
    fire_fields: &'a [(UnitKind, Vec<f64>)],
    hold_field: &'a [f64],
    occupant: &'a [Option<u16>],
    counter: &'a CounterTable,
    vision: &'a VisionMap,
    pub(super) threat: &'a ThreatMap,
    shortfall: std::cell::Cell<Option<f64>>,
    bound_weights_valid: bool,
    production: [std::cell::Cell<Option<f64>>; UnitKind::COUNT],
    policy: TacticalPolicy,
    min_step: &'a [u16; MovementClass::COUNT],
    target_reductions:
        &'a std::cell::RefCell<Vec<(awvm::semantic::UnitId, awvm::semantic::UnitId, f64)>>,
    build_sites: &'a [BuildSite],
    power_hold: Option<crate::power::PowerHold>,
}

impl Scorer<'_> {
    fn bound_weights_valid(weights: &Weights) -> bool {
        [
            weights.funds,
            weights.unit_count,
            weights.threat,
            weights.deferred_threat,
            weights.scout,
            weights.conceal,
            weights.blind_attack,
            weights.deny,
            weights.deny_neutral,
            weights.hq,
            weights.land,
            weights.air,
            weights.income,
            weights.naval,
            weights.other_property,
        ]
        .iter()
        .all(|value| value.is_finite() && *value >= 0.0)
            && (0.0..=1.0).contains(&weights.deny_decay)
            && (0.0..=1.0).contains(&weights.scout_focus)
            && (0.0..=1.0).contains(&weights.scout_decay)
    }

    /// Bound every scored action of one unit without a movement search.
    /// Terrain and blockers can only remove destinations from this bound.
    fn unit_score_bound(&self, index: UnitIdx, threshold: f64) -> Option<f64> {
        let weights = self.weights();
        if !self.bound_weights_valid {
            return None;
        }
        let unit = self.unit(index)?;
        let Location::Board { position: origin } = unit.location else {
            return None;
        };
        let state = self.board.state;
        let dimensions = state.board.dimensions();
        let profile = ruleset::profile(unit.kind);
        let budget = commander::effective_move(state, unit, profile.movement, profile.domain)
            .min(unit.fuel)
            .min(u64::from(u16::MAX));
        let minimum = self.min_step[profile.movement_class.index()];
        let radius = if minimum == 0 {
            u64::from(dimensions.width()) + u64::from(dimensions.height())
        } else {
            budget / u64::from(minimum)
        };
        let key = MovementKey {
            kind: unit.kind,
            owner: unit.owner,
            origin,
            hp: unit.hp,
            radius,
            revision: if profile.can_capture {
                self.capture_fields.revisions[profile.movement_class.index()]
            } else {
                self.advance_revision
            },
        };
        let cached = self.movement_bounds.and_then(|cache| {
            cache.borrow().entries[usize::from(index.get())].filter(|cached| cached.key == key)
        });
        let mut movement = 0.0_f64;
        let mut pull = 0.0_f64;
        let mut sight = 0.0_f64;
        if let Some(cached) = cached {
            movement = cached.movement;
            pull = cached.pull;
            sight = cached.sight;
        } else {
            let axis = radius.min(u64::from(u8::MAX)) as u8;
            let supply = if profile.supply.is_some() {
                weights.supply.max(0.0)
            } else {
                0.0
            };
            for y in origin.y.saturating_sub(axis)
                ..=origin.y.saturating_add(axis).min(dimensions.height() - 1)
            {
                let reach = radius
                    .saturating_sub(u64::from(origin.y.abs_diff(y)))
                    .min(u64::from(u8::MAX)) as u8;
                for x in origin.x.saturating_sub(reach)
                    ..=origin.x.saturating_add(reach).min(dimensions.width() - 1)
                {
                    let position = Pos::new(x, y);
                    let cell = dimensions.cell_index(position)?;
                    let order = Order::new(index, cell, OrderKind::Wait);
                    let at_pull = self.pull(order);
                    let at_sight = self.sight(order);
                    pull = pull.max(at_pull);
                    sight = sight.max(at_sight);
                    movement = movement.max((at_pull + supply) + at_sight).max(at_pull);
                    if profile.can_capture
                        && state
                            .board
                            .tile(position)
                            .owner
                            .player()
                            .is_none_or(|owner| self.board.hostile(owner))
                        && ruleset::terrain_has(
                            state.board.tile(position).terrain,
                            TerrainTrait::Capturable,
                        )
                    {
                        movement = movement.max(self.capture(order) + at_sight);
                    }
                    if self.movement_bounds.is_none() && movement >= threshold {
                        return None;
                    }
                }
            }
            if let Some(cache) = self.movement_bounds {
                cache.borrow_mut().entries[usize::from(index.get())] = Some(MovementMaximum {
                    key,
                    movement,
                    pull,
                    sight,
                });
            }
        }
        if movement >= threshold {
            return None;
        }
        let mut bound = movement;
        let range = profile.indirect_range.map(|range| {
            commander::effective_attack_range(
                state,
                unit,
                range.maximum,
                profile.domain,
                ruleset::FireMode::Indirect,
            )
        });
        let attack_reach = range.unwrap_or_else(|| radius.saturating_add(1));
        for (index, position) in self.enemy_units {
            let defender = &state.units[*index];
            if origin.distance(*position) > attack_reach
                || combat::select_weapon(unit.kind, defender.kind, unit.ammo).is_none()
            {
                continue;
            }
            let cell = dimensions.cell_index(*position)?;
            let perfect = Forecast {
                attack: combat::DamageRange {
                    low: u16::from(defender.hp),
                    high: u16::from(defender.hp),
                },
                counter: None,
                counter_steps: Vec::new(),
                counter_first: false,
                attacker_hp: unit.hp,
                target_hp: defender.hp,
            };
            let denial = self.denial(cell, defender, &perfect).max(0.0).next_up();
            if self.policy.preserve_denial_sacrifice
                && weights.unit_count > 0.0
                && denial >= weights.unit_count
            {
                return None;
            }
            let exchange = (weights.funds
                * ((f64::from(defender.hp) / 100.0) * cost(defender.kind)))
            .next_up();
            let mut attack = exchange + weights.unit_count;
            attack += denial;
            attack += self
                .target_threat_reduction_score(unit, defender, 1.0)
                .next_up();
            let blind = weights.blind_attack * weights.funds * cost(defender.kind);
            bound = bound.max((attack.max(blind) + pull) + sight);
            if bound >= threshold {
                return None;
            }
        }
        if bound.is_finite() {
            Some(bound.next_up())
        } else {
            None
        }
    }

    #[cfg(debug_assertions)]
    fn check_unit_score_bound(&self, unit: UnitIdx, bound: f64) {
        let session = Session::new(self.board.state.clone());
        let legal = session.legal();
        let mut orders = Vec::new();
        legal.unit_orders(unit, &mut orders);
        for order in orders {
            let forecast = match order.kind() {
                OrderKind::Attack(target) => legal.forecast(unit, order.destination(), target),
                _ => None,
            };
            let score = self.score_breakdown(order, forecast.as_ref()).total;
            assert!(
                score <= bound,
                "unit score {score} exceeds bound {bound}: {order:?}"
            );
        }
    }

    pub(super) fn weights(&self) -> &Weights {
        self.board.weights
    }

    pub(super) fn unit(&self, index: UnitIdx) -> Option<&Unit> {
        self.board.state.units.at(usize::from(index.get()))
    }

    pub(super) fn unit_at(&self, cell: CellIdx) -> Option<&Unit> {
        let index = self.occupant.get(usize::from(cell.get()))?.as_ref()?;
        self.board.state.units.at(usize::from(*index))
    }

    #[inline(always)]
    fn score_breakdown(&self, order: Order, forecast: Option<&Forecast>) -> GreedyScoreBreakdown {
        let mut capture = 0.0;
        let mut attack = None;
        let total = match order.kind() {
            OrderKind::Capture => {
                capture = self.capture(order);
                capture + self.sight(order)
            }
            OrderKind::Attack(target) => {
                let breakdown = self.attack_breakdown(order, target, forecast);
                attack = Some(breakdown);
                breakdown.total
            }
            OrderKind::Wait | OrderKind::Unload(_) => self.arrival(order) + self.sight(order),
            // Both cost a unit from the roster and give its health to another,
            // so both are scored as the arrival less what the count is worth.
            // Neither is scored for vision: a unit that joins another adds no
            // eye the tile does not already hold, and one that loads into a
            // transport is cargo, which sees nothing at all.
            OrderKind::Join | OrderKind::Load => self.arrival(order) - self.weights().unit_count,
            OrderKind::Supply => self.arrival(order) + self.weights().supply + self.sight(order),
            OrderKind::Produce(kind) => self.produce_at(order.destination(), kind),
            OrderKind::Power(level) => self.power(level),
            // Nothing below is scored. Resignation and deletion decide a game
            // for a reason no policy holds; ending the turn is what `None`
            // means, so an order for it would end a turn twice; and the rest
            // are plays this tier cannot price — a launch and an explosion
            // both need the damage over an area, and hiding needs to know
            // what is hunting.
            OrderKind::Delete
            | OrderKind::Resign
            | OrderKind::Timeout
            | OrderKind::Tag
            | OrderKind::Explode
            | OrderKind::Hide
            | OrderKind::Reveal
            | OrderKind::Repair(_)
            | OrderKind::Launch(_) => 0.0,
            OrderKind::EndTurn => self.late_save_score(),
        };
        GreedyScoreBreakdown {
            total,
            capture,
            attack,
        }
    }

    fn late_save_score(&self) -> f64 {
        let Some(day_limit) = self.board.state.settings.day_limit else {
            return 0.0;
        };
        let Some(player) = self.board.state.players.get(self.board.seat.get()) else {
            return 0.0;
        };
        if self.policy.preserve_late_save
            && !self.weights().play_last_days
            && self.board.state.turn.day.saturating_add(1) >= day_limit
            && player.funds >= LATE_SAVE_MIN_FUNDS
        {
            LATE_SAVE_SCORE
        } else {
            0.0
        }
    }

    /// A legal commander power.
    ///
    /// The power policy can hold the power, which scores nothing, use it
    /// first, with a score above all other orders, or keep it for last. A
    /// power kept for last has a score above zero that is below every other
    /// order that scores above zero.
    fn power(&self, level: awvm::commander::PowerLevel) -> f64 {
        if self
            .power_hold
            .is_some_and(|hold| hold.holds(self.board.seat, level))
        {
            return 0.0;
        }
        match crate::power::power_use(
            self.weights().power_policy,
            self.board.state,
            self.board.seat,
            level,
        ) {
            PowerUse::Now => self.weights().power,
            PowerUse::Last => f64::MIN_POSITIVE,
            PowerUse::First => POWER_FIRST,
            PowerUse::Hold => 0.0,
        }
    }

    /// Standing on a property and turning the crank.
    #[inline(always)]
    fn capture(&self, order: Order) -> f64 {
        let Some(unit) = order.unit().and_then(|index| self.unit(index)) else {
            return 0.0;
        };
        let Some(position) = self.board.position(order.destination()) else {
            return 0.0;
        };
        let Some(tile) = self.board.state.board.get(position) else {
            return 0.0;
        };

        capture_value(
            self.weights(),
            self.board.property_weight(tile.terrain),
            tile.capture_points.unwrap_or(WHOLE_PROPERTY),
            if self.weights().commander_effects {
                capture_strength(
                    self.board.state,
                    unit,
                    unit.hp.div_ceil(10),
                    CaptureTurn::Now,
                )
            } else {
                capture_progress(unit)
            },
        )
    }

    fn attack_breakdown(
        &self,
        order: Order,
        target: CellIdx,
        forecast: Option<&Forecast>,
    ) -> GreedyAttackBreakdown {
        let mut parts = GreedyAttackBreakdown::default();
        let Some(index) = order.unit() else {
            return parts;
        };
        let (Some(attacker), Some(defender)) = (self.unit(index), self.unit_at(target)) else {
            return parts;
        };
        let weights = self.weights();
        let reply_threat = self.threat.immediate(order.destination(), attacker.kind);
        parts.immediate_reply_threat = reply_threat;

        let Some(forecast) = forecast else {
            // A fogged defender has no exact health, so there is nothing to
            // forecast against. A strike is still usually worth making, and
            // this says so without pretending to know how much.
            parts.exchange = weights.blind_attack * weights.funds * cost(defender.kind);
            parts.pull = self.pull(order);
            parts.sight = self.sight(order);
            parts.total = parts.exchange + parts.pull + parts.sight;
            return parts;
        };

        let mean = |low: u16, high: u16| f64::from(low + high) / 2.0;
        let target_hp = f64::from(forecast.target_hp);
        let dealt_damage = mean(forecast.attack.low, forecast.attack.high).min(target_hp);
        let damage_fraction = if target_hp > 0.0 {
            (dealt_damage / target_hp).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let dealt = dealt_damage / 100.0;
        let taken = forecast
            .counter
            .map(|counter| {
                mean(counter.low, counter.high).min(f64::from(forecast.attacker_hp)) / 100.0
            })
            .unwrap_or(0.0);

        parts.exchange =
            weights.funds * (dealt * cost(defender.kind) - taken * cost(attacker.kind));
        let mut score = parts.exchange;
        // A kill is worth the count as well as the funds, and only the worst
        // roll proves one. The best roll destroying it is a hope.
        if f64::from(forecast.attack.low) >= f64::from(forecast.target_hp) {
            parts.guaranteed_removal = weights.unit_count;
            score += weights.unit_count;
        }
        let attacker_is_lost = taken * 100.0 >= f64::from(forecast.attacker_hp);
        if attacker_is_lost {
            parts.attacker_loss = -weights.unit_count;
            score -= weights.unit_count;
        }
        parts.capture_denial = self.denial(target, defender, forecast);
        score += parts.capture_denial;
        parts.target_threat_reduction =
            self.target_threat_reduction_score(attacker, defender, damage_fraction);
        score += parts.target_threat_reduction;
        let exposure_threat = if self.policy.target_threat_reduction {
            let target_reply_threat =
                self.threat
                    .immediate_contribution(defender.id, order.destination(), attacker.kind);
            (reply_threat - target_reply_threat * damage_fraction).max(0.0)
        } else {
            reply_threat
        };
        if self.policy.price_attack_reply_exposure
            && !attacker_is_lost
            && exposure_threat
                >= cost(attacker.kind) * self.policy.price_attack_reply_exposure_min_ratio
        {
            parts.reply_exposure = -weights.threat * exposure_threat;
            score += parts.reply_exposure;
        }
        // The pull of the tile, and not the arrival: a strike is not charged
        // for what the tile it fires from is exposed to. The forecast above
        // already prices the reply, and charging the exposure on top prices
        // the same exchange twice. The arena is plain about it — the more of
        // the exposure an attack pays, the worse the agent plays, and it is
        // worst at the whole of it.
        parts.pull = if attacker_is_lost && self.policy.suppress_attack_pull_on_loss {
            0.0
        } else {
            self.pull(order)
        };
        parts.sight = self.sight(order);
        parts.total = score + parts.pull + parts.sight;
        parts
    }

    /// Return the value of reducing one target's threat to other friendly
    /// units.
    fn target_threat_reduction_score(
        &self,
        attacker: &Unit,
        defender: &Unit,
        damage_fraction: f64,
    ) -> f64 {
        if !self.policy.target_threat_reduction || damage_fraction <= 0.0 {
            return 0.0;
        }
        if let Some((_, _, threat)) = self
            .target_reductions
            .borrow()
            .iter()
            .find(|(source, target, _)| *source == attacker.id && *target == defender.id)
        {
            return self.weights().threat * threat * damage_fraction;
        }
        let contribution = self.threat.immediate_contributions(defender.id);
        let mut threat = 0.0;
        for unit in self.board.state.units.iter() {
            if unit.owner != self.board.seat || unit.id == attacker.id {
                continue;
            }
            let Location::Board { position } = unit.location else {
                continue;
            };
            let Some(cell) = self.board.state.board.dimensions().cell_index(position) else {
                continue;
            };
            threat += contribution(cell, unit.kind);
        }
        self.target_reductions
            .borrow_mut()
            .push((attacker.id, defender.id, threat));
        self.weights().threat * threat * damage_fraction
    }

    /// What stopping this defender's capture is worth.
    ///
    /// Only a capture-capable enemy standing on a property counts, and only a
    /// property we would rather it did not have. The value is the property's
    /// own weight, scaled by how much later this strike makes the capture:
    /// destroying the unit resets the tile to whole (`reset_capture_on_removal`
    /// in `transition/attack.rs`), and merely damaging it slows the unit,
    /// because the ruleset spends visible health for capture points.
    ///
    /// The worst roll is what proves a kill, the same rule the unit count
    /// above plays by. A strike that only might destroy the capturer is
    /// scored as the damage it certainly does.
    fn denial(&self, target: CellIdx, defender: &Unit, forecast: &Forecast) -> f64 {
        let weights = self.weights();
        if !ruleset::profile(defender.kind).can_capture {
            return 0.0;
        }
        let Some(position) = self.board.position(target) else {
            return 0.0;
        };
        let Some(tile) = self.board.state.board.get(position) else {
            return 0.0;
        };
        if !ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable) {
            return 0.0;
        }
        // A property of ours is a loss. A neutral one is a gain we are denied.
        // One held by somebody else at war with us is neither.
        let stake = match tile.owner {
            TileOwner::Owned(holder) if holder == self.board.seat => 1.0,
            TileOwner::Neutral => weights.deny_neutral,
            _ => return 0.0,
        };

        let points = tile.capture_points.unwrap_or(WHOLE_PROPERTY);
        // With the capture bonus, the rate is that of the next enemy turn,
        // when the capture continues.
        let bonus = self.weights().commander_effects;
        let rate = |visual_hp: u8| {
            if bonus {
                capture_strength(self.board.state, defender, visual_hp, CaptureTurn::Next)
            } else {
                visual_hp
            }
        };
        let before = self.urgency(points, rate(capture_progress(defender)));
        // A kill resets the tile, so the whole of the urgency goes away. The
        // worst roll is what proves one.
        let after = if f64::from(forecast.attack.low) >= f64::from(forecast.target_hp) {
            0.0
        } else {
            let dealt = u8::try_from(forecast.attack.low).unwrap_or(u8::MAX);
            self.urgency(
                points,
                rate(forecast.target_hp.saturating_sub(dealt).div_ceil(10)),
            )
        };

        weights.deny * stake * self.board.property_weight(tile.terrain) * (before - after)
    }

    /// How near a capture of `points` is, for a unit taking `progress` a turn.
    ///
    /// One at the next turn, and `deny_decay` for each turn after that. A unit
    /// that takes nothing a turn never finishes and is worth nothing to stop.
    fn urgency(&self, points: u8, progress: u8) -> f64 {
        if progress == 0 {
            return 0.0;
        }
        let turns = points.div_ceil(progress);
        self.weights()
            .deny_decay
            .powi(i32::from(turns.saturating_sub(1)))
    }

    /// What arriving on a tile is worth, whatever the unit does there.
    ///
    /// The pull of the destination, less what the enemy can take off it. This
    /// is the whole of the agent's movement.
    #[inline(always)]
    fn arrival(&self, order: Order) -> f64 {
        let Some(unit) = order.unit().and_then(|index| self.unit(index)) else {
            return 0.0;
        };
        self.pull(order) - self.exposure(order.destination(), unit)
    }

    /// How much the destination wants this unit, before any exposure.
    ///
    /// A unit that captures walks at properties; a unit that fights walks at
    /// the enemy. The destination of the reachable set with the strongest
    /// pull is where the unit goes.
    #[inline(always)]
    pub(super) fn pull(&self, order: Order) -> f64 {
        let Some(unit) = order.unit().and_then(|index| self.unit(index)) else {
            return 0.0;
        };
        let cell = usize::from(order.destination().get());
        let profile = ruleset::profile(unit.kind);
        let field = if profile.can_capture {
            self.capture_fields.of(profile.movement_class)
        } else {
            self.advance_field
        };
        // Holding a property of ours is added rather than taken the best of.
        // The two answer different questions — where this unit is going, and
        // what it is worth for it to stop where it is — and a tile that is
        // both a garrison and a step toward the next property is worth both.
        let hold = self.hold_field.get(cell).copied().unwrap_or(0.0);
        let value = field.get(cell).copied().unwrap_or(0.0) + hold;
        if self.weights().firing_positions == 0.0
            || profile.fire_mode != ruleset::FireMode::Indirect
        {
            return value;
        }
        let fire = self
            .fire_fields
            .iter()
            .find(|(kind, _)| *kind == unit.kind)
            .and_then(|(_, field)| field.get(cell).copied())
            .unwrap_or(0.0);
        value + fire * f64::from(unit.hp) / 100.0
    }

    /// What this play is worth for what it does to vision.
    ///
    /// The dark tiles the destination lights, and the cover the destination
    /// itself gives. Both are zero with fog off, where the map is not built
    /// at all, and both are zero for a weighting that prices them at nothing.
    #[inline(always)]
    fn sight(&self, order: Order) -> f64 {
        if !self.vision.is_built() {
            return 0.0;
        }
        let Some(unit) = order.unit().and_then(|index| self.unit(index)) else {
            return 0.0;
        };
        let Some(position) = self.board.position(order.destination()) else {
            return 0.0;
        };
        let weights = self.weights();
        let state = self.board.state;
        let mut score = if weights.scout != 0.0 {
            weights.scout * self.vision.reveal(state, unit, position)
        } else {
            0.0
        };
        if weights.conceal != 0.0 && self.vision.conceals(position) {
            score += weights.conceal;
        }
        score
    }

    /// What standing on `cell` costs this unit, in score.
    ///
    /// The two layers of the threat map are read apart and the deferred one
    /// is discounted, because ground an artillery can only shoot after it has
    /// walked to a firing position is ground this unit may safely hold for a
    /// turn. Merging them gives an agent that never closes.
    ///
    #[inline(always)]
    fn exposure(&self, cell: CellIdx, unit: &Unit) -> f64 {
        let weights = self.weights();
        let immediate = self.threat.immediate(cell, unit.kind);
        let deferred = self.threat.deferred(cell, unit.kind);
        weights.threat * (immediate + weights.deferred_threat * deferred)
    }

    /// What building `kind` at the site `cell` is worth, after the build
    /// floor.
    ///
    /// Without a build model this is the floored [`Scorer::produce`] score,
    /// which does not read the site. With a build model the greedy scores
    /// still decide whether and when the site builds, and the model decides
    /// the kind:
    ///
    /// - The chosen kind gets the highest floored greedy score of the legal
    ///   kinds at the site. Thus the build has the same rank against the
    ///   other orders as the build that the greedy policy would make there.
    /// - Each other kind at the site gets zero. A score of zero is never
    ///   played, so only the chosen kind can be built.
    ///
    /// The model utilities are not added to the scores. They are logits of a
    /// human choice, not funds, so they have no common scale with the other
    /// orders.
    fn produce_at(&self, cell: CellIdx, kind: UnitKind) -> f64 {
        let floor = self.weights().build_floor;
        let greedy = |kind: UnitKind| floored(self.produce(kind), floor);
        let Some(site) = self.build_sites.iter().find(|site| site.cell == cell) else {
            return greedy(kind);
        };
        match site.choice {
            None => greedy(kind),
            Some(chosen) if chosen == kind => UnitKind::ALL
                .into_iter()
                .filter(|legal| site.legal & (1 << legal.index()) != 0)
                .map(greedy)
                .fold(f64::NEG_INFINITY, f64::max),
            Some(_) => 0.0,
        }
    }

    /// What building this kind is worth.
    ///
    /// The unit is worth what it costs, less nothing: the funds it spends buy
    /// it, and a greedy agent that counted the price twice would never build
    /// anything. A capture-capable kind is worth more while properties are
    /// open that no capturer of ours is walking at.
    fn produce(&self, kind: UnitKind) -> f64 {
        if let Some(score) = self.production[kind.index()].get() {
            return score;
        }
        let weights = self.weights();
        let profile = ruleset::profile(kind);
        let mut score = weights.unit_count;
        // Both roles are priced against the funds the build spends, because
        // the question a factory asks is not which kind is strongest but
        // which kind is worth the money. An infantry and a mech take the same
        // capture points a turn and one of them costs three times the other.
        let efficiency = (1000.0 / cost(kind).max(1.0)).powf(weights.funds_efficiency);
        if profile.can_capture {
            let shortfall = if weights.capturer_shortfall == 0.0 {
                0.0
            } else {
                self.shortfall.get().unwrap_or_else(|| {
                    let value = self.board.capturer_shortfall(self.occupant);
                    self.shortfall.set(Some(value));
                    value
                })
            };
            score += weights.capturer_shortfall * shortfall * efficiency;
        }
        score += weights.build_cost * cost(kind);
        // The eyes a hull carries, priced where the map is dark. A recon is a
        // cheap five tiles of it and every other land kind is two or three,
        // which no other term here can tell apart.
        if self.vision.is_built() {
            let sight = f64::from(i32::try_from(profile.vision).unwrap_or(0)).max(0.0);
            score += weights.scout_build * sight * efficiency;
        }
        score += weights.counter * self.counter.of(kind) * efficiency;
        self.production[kind.index()].set(Some(score));
        score
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::{amber_valley, arena};
    use awvm::query;
    use awvm::ruleset::WeatherKind;
    use awvm::semantic::{AwbwVisibility, Concealment, UnitAction, UnitId, observe};

    /// One unit of `kind`, at whole health, standing where it is put.
    fn test_unit(kind: UnitKind, position: Pos, owner: PlayerIdx) -> Unit {
        let profile = ruleset::profile(kind);
        Unit {
            id: UnitId::new(1),
            kind,
            owner,
            hp: 100,
            fuel: profile.max_fuel,
            ammo: profile.max_ammo,
            action: UnitAction::Ready,
            concealment: Concealment::Exposed,
            location: Location::Board { position },
        }
    }

    /// An arena with one artillery of ours and one enemy tank on plains,
    /// `distance` steps apart. Both seats get the commander `co`.
    fn artillery_and_tank(
        co: awvm::ruleset::CommanderKind,
        distance: u64,
    ) -> Option<(State, UnitId, Pos)> {
        let mut state = arena(false, 1);
        let ours = state.players.seat(&state.turn.active_player)?;
        let theirs = state
            .players
            .seats()
            .map(|(seat, _)| seat)
            .find(|seat| *seat != ours)?;
        let seats: Vec<PlayerIdx> = state.players.seats().map(|(seat, _)| seat).collect();
        for seat in seats {
            for commander in state.player_mut(seat).commanders.iter_mut() {
                commander.id = co;
            }
        }
        state.units.retain(|_| false);
        let plains: Vec<Pos> = state
            .board
            .iter()
            .filter(|(_, tile)| tile.terrain == ruleset::Terrain::Plain)
            .map(|(position, _)| position)
            .collect();
        let (from, to) = plains.iter().find_map(|from| {
            plains
                .iter()
                .find(|to| from.distance(**to) == distance && from.y == to.y)
                .map(|to| (*from, *to))
        })?;
        let mut artillery = test_unit(UnitKind::Artillery, from, ours);
        artillery.id = UnitId::new(1);
        let mut tank = test_unit(UnitKind::Tank, to, theirs);
        tank.id = UnitId::new(2);
        state.units.push(artillery);
        state.units.push(tank);
        state.next_unit_id = Some(3);
        Some((state, artillery.id, to))
    }

    /// The distance from the tank to where the artillery goes in its turn.
    fn artillery_distance(state: &State, weights: Weights, tank: Pos) -> Option<u64> {
        let mut state = state.clone();
        let seat = state.players.seat(&state.turn.active_player)?;
        state.player_mut(seat).funds = 0;
        let mut session = Session::new(state);
        let mut agent = GreedyAgent::with_weights(1, weights);
        let mut entropy = Rng::from_seed(7);
        for _ in 0..8 {
            let state = session.state();
            let view = observe(&AwbwVisibility, state, &state.turn.active_player).ok()?;
            let play = agent.act(&view, NodeBudget::FOUR)?;
            if play.unit() == Some(UnitId::new(1)) {
                let position = state.board.dimensions().position_of(play.destination())?;
                return Some(position.distance(tank));
            }
            let command = play.command(&session)?;
            session
                .apply_command::<()>(command, &mut entropy, &mut ())
                .ok()?;
        }
        None
    }

    /// With the firing position term, an artillery that is out of range goes
    /// to a tile from where it can fire at the enemy on its next turn. The
    /// range of Grit is one more, and the term reads it.
    #[test]
    fn the_firing_position_term_moves_an_indirect_unit_into_range() {
        use awvm::ruleset::CommanderKind;
        let base = Weights {
            firing_positions: 0.0,
            commander_effects: false,
            ..crate::profile::V8_GREEDY_CONFIG.weights
        };
        let firing = Weights {
            firing_positions: 0.05,
            ..base
        };
        let (state, _, tank) = artillery_and_tank(CommanderKind::Andy, 7).unwrap();
        let without = artillery_distance(&state, base, tank).unwrap();
        let with = artillery_distance(&state, firing, tank).unwrap();
        assert!(
            (2..=3).contains(&with),
            "with the term: {with}, without: {without}"
        );
        assert!(!(2..=3).contains(&without), "without the term: {without}");
        // The range of a Grit artillery is one more, and the field reads it:
        // a tile four steps from the tank has a value for Grit, and none for
        // Andy.
        for (co, at_four) in [(CommanderKind::Andy, false), (CommanderKind::Grit, true)] {
            let (state, _, tank) = artillery_and_tank(co, 7).unwrap();
            let seat = state.players.seat(&state.turn.active_player).unwrap();
            let board = Board {
                state: &state,
                seat,
                weights: &firing,
            };
            let mut fields = Vec::new();
            assert!(board.fire_fields(&mut fields, &mut None));
            let (_, field) = fields
                .iter()
                .find(|(kind, _)| *kind == UnitKind::Artillery)
                .unwrap();
            let dimensions = state.board.dimensions();
            let value_at = |distance: u64| {
                let tile = dimensions
                    .positions()
                    .find(|tile| tile.distance(tank) == distance)
                    .unwrap();
                field[usize::from(dimensions.cell_index(tile).unwrap().get())]
            };
            assert!(value_at(3) > 0.0, "{co:?}");
            assert_eq!(value_at(4) > 0.0, at_four, "{co:?}");
        }
    }

    #[test]
    fn advance_rows_match_the_ordered_enemy_scan() {
        let mut state = arena(false, 19);
        let seat = state.players.seat(&state.turn.active_player).unwrap();
        let other = state
            .players
            .seats()
            .map(|(seat, _)| seat)
            .find(|other| *other != seat)
            .unwrap();
        state.units.retain(|_| false);
        let dimensions = state.board.dimensions();
        for (index, kind) in [
            UnitKind::Infantry,
            UnitKind::Tank,
            UnitKind::Recon,
            UnitKind::Artillery,
        ]
        .into_iter()
        .enumerate()
        {
            let position = Pos::new(
                (index * 3 % usize::from(dimensions.width())) as u8,
                (index * 5 % usize::from(dimensions.height())) as u8,
            );
            let mut unit = test_unit(kind, position, other);
            unit.id = UnitId::new(index as u32 + 1);
            unit.hp = [1, 61, 99, 100][index];
            state.units.push(unit);
        }
        for advance in [0.0, -0.0, -1.0, 0.015, f64::INFINITY, f64::NAN] {
            let weights = Weights {
                advance,
                ..Weights::DEFAULT
            };
            let board = Board {
                state: &state,
                seat,
                weights: &weights,
            };
            let mut decay = Vec::new();
            board.decay_table(&mut decay);
            let mut actual = Vec::new();
            let mut context = None;
            board.advance_field(&mut actual, &mut context, &decay);
            let mut expected = vec![0.0; dimensions.len()];
            for unit in state.units.iter() {
                let Location::Board { position } = unit.location else {
                    continue;
                };
                let weight = advance * cost(unit.kind) * (f64::from(unit.hp) / 100.0);
                for target in dimensions.positions() {
                    let pull = weight * decay[position.distance(target) as usize];
                    let index = dimensions.index(target).unwrap();
                    if pull > expected[index] {
                        expected[index] = pull;
                    }
                }
            }
            assert_eq!(
                actual
                    .iter()
                    .map(|value| value.to_bits())
                    .collect::<Vec<_>>(),
                expected
                    .iter()
                    .map(|value| value.to_bits())
                    .collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn point_decay_lookup_matches_turn_division() {
        for decay in [vec![1.0_f64], vec![1.0, 0.75, 0.5, 0.0], vec![0.25; 511]] {
            for allowance in [0, 1, 2, 3, 7, u16::MAX] {
                let mut table = Vec::new();
                point_decay_table(&decay, allowance, &mut table);
                for points in 0..=u16::MAX {
                    let turns = usize::from(query::Travel::turns(points, allowance));
                    let expected = decay[turns.min(decay.len() - 1)];
                    let actual = table[usize::from(points).min(table.len() - 1)];
                    assert_eq!(actual.to_bits(), expected.to_bits());
                }
            }
        }
    }

    #[test]
    fn filtered_selection_keeps_the_full_order_choice_and_tie_stream() {
        for fog in [false, true] {
            for kind in UnitKind::ALL {
                let mut state = arena(fog, 7);
                let seat = state
                    .players
                    .seat(&state.turn.active_player)
                    .expect("the player has a seat");
                let other = state
                    .players
                    .seats()
                    .map(|(seat, _)| seat)
                    .find(|other| *other != seat)
                    .expect("the opponent has a seat");
                state.player_mut(seat).funds = 0;
                let origin = Pos::new(3, 3);
                if ruleset::profile(kind).domain == ruleset::Domain::Sea {
                    for position in origin.orthogonal().chain(std::iter::once(origin)) {
                        state.board.tile_mut(position).terrain = Terrain::Sea;
                    }
                }
                state.board.tile_mut(origin).silo = Some(awvm::semantic::Silo::Ready);
                state.units.retain(|_| false);
                state.units.push(test_unit(kind, origin, seat));
                let mut enemy = test_unit(UnitKind::BCopter, Pos::new(4, 3), other);
                enemy.id = UnitId::new(2);
                state.units.push(enemy);
                state.next_unit_id = Some(3);
                let view = observe(&AwbwVisibility, &state, &state.turn.active_player)
                    .expect("the player observes");
                let session = Session::from_observation(&view).expect("the observation reifies");
                for weights in [
                    Weights::TIER1,
                    Weights::THREAT,
                    Weights::SCOUT,
                    Weights {
                        advance: 0.0,
                        threat: 0.0,
                        ..Weights::TIER1
                    },
                ] {
                    let mut reference = GreedyAgent::with_weights(19, weights);
                    let scored = reference
                        .scored_orders(&view)
                        .expect("the orders are scored");
                    let mut filtered = GreedyAgent::with_weights(19, weights);
                    for _ in 0..8 {
                        let mut best = 0.0;
                        let mut tied = 0;
                        let mut chosen = None;
                        for candidate in scored.candidates() {
                            if candidate.score > best {
                                best = candidate.score;
                                tied = 1;
                                chosen = Some(candidate.order);
                            } else if candidate.score == best && chosen.is_some() {
                                tied += 1;
                                if reference.rng.below(tied) == 0 {
                                    chosen = Some(candidate.order);
                                }
                            }
                        }
                        let expected = chosen.and_then(|order| Play::from_order(&session, order));
                        assert_eq!(
                            filtered.act(&view, NodeBudget::FOUR),
                            expected,
                            "{kind:?}, fog {fog}"
                        );
                        assert_eq!(filtered.tie_break_state(), reference.tie_break_state());
                    }
                }
            }
        }
    }

    #[test]
    fn retained_movement_bounds_match_fresh_decisions_after_rewinds() {
        let initial = amber_valley(false, 7);
        let mut session = Session::new(initial.clone());
        let mut retained = GreedyAgent::with_generic_tactical_policy(19, Weights::BASELINE);
        let mut entropy = Rng::from_seed(17);
        let mut snapshots = vec![initial.clone()];
        let mut populated = false;
        for step in 0..400 {
            if !matches!(
                session.state().match_state,
                awvm::semantic::Match::Active { .. }
            ) {
                session.reset(initial.clone());
            }
            if step % 64 == 0 {
                snapshots.push(session.state().clone());
            }
            if step % 128 == 127 {
                session.reset(snapshots[(step / 128) % snapshots.len()].clone());
            }
            let reference = Session::new(session.state().clone());
            let mut fresh = GreedyAgent::with_generic_tactical_policy(
                retained.tie_break_state(),
                Weights::BASELINE,
            );
            let actual = retained.order_in_session(&session);
            assert_eq!(
                actual,
                fresh.order_in_session(&reference),
                "decision {step}"
            );
            assert_eq!(retained.tie_break_state(), fresh.tie_break_state());
            populated |= retained
                .movement_bounds
                .borrow()
                .entries
                .iter()
                .any(Option::is_some);
            let order = actual.unwrap_or_else(|| {
                session
                    .resolve(&awvm::transition::Command::EndTurn {
                        player: session.state().turn.active_player.clone(),
                    })
                    .unwrap()
            });
            session.apply(order, &mut entropy, &mut ()).unwrap();
        }
        assert!(populated);
    }

    #[test]
    fn retained_selection_matches_fresh_across_scopes() {
        let mut state = arena(false, 7);
        let seat = state.player_index(&state.turn.active_player).unwrap();
        state.units.retain(|_| false);
        for (index, position) in [Pos::new(2, 2), Pos::new(3, 3), Pos::new(4, 4)]
            .into_iter()
            .enumerate()
        {
            let mut unit = test_unit(UnitKind::Infantry, position, seat);
            unit.id = UnitId::new(u32::try_from(index).unwrap() + 1);
            state.units.push(unit);
        }
        state.next_unit_id = Some(4);
        let view = observe(&AwbwVisibility, &state, &state.turn.active_player)
            .expect("the player observes");
        let session = Session::from_observation(&view).expect("the observation reifies");
        let mut units = Vec::new();
        session.legal().units(&mut units);
        let ids: Vec<_> = units
            .iter()
            .map(|unit| {
                session
                    .state()
                    .units
                    .at(usize::from(unit.get()))
                    .unwrap()
                    .id
            })
            .collect();
        let move_weights = crate::profile::V8_MOVE_GREEDY_CONFIG.weights;
        for (generic, weights) in [
            (false, Weights::THREAT),
            (true, Weights::THREAT),
            (true, move_weights),
        ] {
            let make = |seed| {
                if generic {
                    GreedyAgent::with_generic_tactical_policy(seed, weights)
                } else {
                    GreedyAgent::with_weights(seed, weights)
                }
            };
            let mut retained = make(19);
            for selected in [ids.as_slice(), &ids[..1], &ids[1..], ids.as_slice()] {
                for unitless in [true, false, true] {
                    let scope = Some(LegalScope {
                        units: selected,
                        unitless,
                    });
                    for _ in 0..3 {
                        let mut fresh = make(retained.tie_break_state());
                        assert_eq!(
                            retained
                                .act_in_session_scoped::<false>(&session, scope, None, None, None),
                            fresh.act_in_session_scoped::<false>(&session, scope, None, None, None),
                        );
                        assert_eq!(retained.tie_break_state(), fresh.tie_break_state());
                    }
                }
            }
        }
    }

    /// A kept capture field says exactly what a field with no memory says.
    ///
    /// The field is rebuilt after every command in the fixture match, and
    /// most commands change nothing it reads, so the play a cached field
    /// chooses must be the play a rebuilt one chooses — every time, not
    /// mostly. This plays a whole match and compares the two at every
    /// decision, and refuses to pass unless the cache was actually reused,
    /// because a cache that never hits agrees with anything.
    #[test]
    fn a_kept_capture_field_answers_what_a_rebuilt_one_answers() {
        struct Checker {
            inner: GreedyAgent,
            fresh: CaptureFields,
            contest: ContestMap,
            last: [Option<Built>; MovementClass::COUNT],
            decay: Vec<f64>,
            occupant: Vec<Option<u16>>,
            compared: u32,
            reused: u32,
        }

        impl Agent for Checker {
            fn act(&mut self, view: &Observation, budget: NodeBudget) -> Option<Play> {
                let mut reference =
                    GreedyAgent::with_weights(self.inner.tie_break_state(), self.inner.weights);
                let expected = reference.act(view, budget);
                let play = self.inner.act(view, budget);
                assert_eq!(play, expected);
                assert_eq!(self.inner.tie_break_state(), reference.tie_break_state());

                let Ok(session) = Session::from_observation(view) else {
                    return play;
                };
                if !session.is_commandable() {
                    return play;
                }
                let state = session.state();
                let Some(seat) = state.players.seat(&state.turn.active_player) else {
                    return play;
                };
                if !state.units.iter().any(|unit| {
                    unit.owner == seat
                        && match unit.location {
                            Location::Board { .. } => {
                                unit.action == UnitAction::Ready
                                    && ruleset::profile(unit.kind).can_capture
                            }
                            Location::Cargo { .. } => true,
                        }
                }) {
                    return play;
                }
                let board = Board {
                    state,
                    seat,
                    weights: self.inner.weights(),
                };
                board.decay_table(&mut self.decay);
                board.occupants(&mut self.occupant);

                // No memory at all: every search run again from nothing.
                self.fresh = CaptureFields::new();
                self.fresh
                    .build(&session, &board, &self.decay, &self.occupant, &self.contest);

                for class in CAPTURE_CLASSES {
                    assert_eq!(
                        self.inner.capture_fields.of(class),
                        self.fresh.of(class),
                        "a kept {class:?} field disagrees with a rebuilt one"
                    );
                    let index = class.index();
                    if self.inner.capture_fields.built[index].is_some()
                        && self.last[index] == self.inner.capture_fields.built[index]
                    {
                        self.reused += 1;
                    }
                    self.last[index] = self.inner.capture_fields.built[index].clone();
                }
                self.compared += 1;
                play
            }
        }

        let state = amber_valley(false, crate::rng::Rng::mix(9));
        let mut session = Session::new(state.clone());
        let mut entropy = crate::rng::Rng::from_seed(17);
        let mut checker = Checker {
            inner: GreedyAgent::from_seed(23),
            fresh: CaptureFields::new(),
            contest: ContestMap::new(),
            last: [const { None }; MovementClass::COUNT],
            decay: Vec::new(),
            occupant: Vec::new(),
            compared: 0,
            reused: 0,
        };
        let mut opponent = GreedyAgent::from_seed(29);
        {
            let mut agents: [&mut dyn Agent; 2] = [&mut checker, &mut opponent];
            crate::harness::play(
                state,
                &mut session,
                &mut agents,
                &mut entropy,
                crate::harness::Limits::DEFAULT,
            )
            .expect("test game executes")
        };

        assert!(
            checker.compared > 50,
            "the match offered {} decisions to compare",
            checker.compared
        );
        assert!(
            checker.reused > 0,
            "the cache never hit, so the comparison proves nothing"
        );
    }

    /// The key names every input, and a real rule change moves it.
    ///
    /// The fixture match never changes the weather, the commander or an
    /// allowance, so the match-long comparison above can only prove the
    /// target set. These two pin the rest: the first that each field of the
    /// key is compared at all, the second that a rule change outside this
    /// crate — snow, which reprices every tile — actually reaches the key and
    /// throws the field away.
    #[test]
    fn a_capture_key_names_every_input_it_reads() {
        let built = Built {
            allowance: 3,
            costs: Arc::from([Some(1), None]),
            targets: vec![(2.0, vec![Pos { x: 1, y: 1 }])],
            decay: vec![1.0, 0.75],
        };
        assert!(built.still_answers(3, &built.costs, &built.targets, &built.decay));
        assert!(
            !built.still_answers(4, &built.costs, &built.targets, &built.decay),
            "the allowance divides the search into turns"
        );
        assert!(
            !built.still_answers(3, &Arc::from([Some(2), None]), &built.targets, &built.decay),
            "the entry costs are what the search walks"
        );
        assert!(
            !built.still_answers(3, &built.costs, &[(2.0, vec![])], &built.decay),
            "the targets are what the search is seeded with"
        );
        assert!(
            !built.still_answers(3, &built.costs, &built.targets, &[1.0, 0.5]),
            "the decay turns the search into the pull that is stored"
        );
    }

    #[test]
    fn snow_throws_away_a_capture_field_built_under_clear_skies() {
        let build = |state: State, fields: &mut CaptureFields| {
            let session = Session::new(state);
            let state = session.state();
            let seat = state
                .players
                .seats()
                .nth(1)
                .map(|(seat, _)| seat)
                .expect("the second seat holds the predeployed unit");
            let weights = Weights::DEFAULT;
            let board = Board {
                state,
                seat,
                weights: &weights,
            };
            let (mut decay, mut occupant) = (Vec::new(), Vec::new());
            board.decay_table(&mut decay);
            board.occupants(&mut occupant);
            fields.build(&session, &board, &decay, &occupant, &ContestMap::new());
            fields.of(MovementClass::Foot).to_vec()
        };

        let clear = amber_valley(false, 5);
        let mut snowy = clear.clone();
        snowy.weather.kind = WeatherKind::Snow;

        let mut kept = CaptureFields::new();
        let under_clear = build(clear, &mut kept);
        // The same fields again, now over snow. A key that did not carry the
        // entry costs would hand back the clear-weather answer here.
        let after_snow = build(snowy.clone(), &mut kept);
        let from_nothing = build(snowy, &mut CaptureFields::new());

        assert_eq!(after_snow, from_nothing, "a kept field survived the thaw");
        assert_ne!(
            under_clear, after_snow,
            "snow reprices the board, so the field must move"
        );
    }

    /// A property the enemy reaches first pulls less than the same property
    /// on our own half of the board.
    #[test]
    fn the_contest_map_discounts_the_properties_behind_the_enemy() {
        let state = amber_valley(false, 5);
        let session = Session::new(state);
        let state = session.state();
        let seat = state
            .players
            .seats()
            .nth(1)
            .map(|(seat, _)| seat)
            .expect("the second seat holds the predeployed unit");

        let field = |contest_decay: f64| {
            let weights = Weights {
                contest_decay,
                ..Weights::DEFAULT
            };
            let board = Board {
                state,
                seat,
                weights: &weights,
            };
            let (mut decay, mut occupant) = (Vec::new(), Vec::new());
            board.decay_table(&mut decay);
            board.occupants(&mut occupant);
            let mut contest = ContestMap::new();
            if weights.contest_decay != 1.0 {
                contest.build(state, seat);
            }
            let mut fields = CaptureFields::new();
            fields.build(&session, &board, &decay, &occupant, &contest);
            fields.of(MovementClass::Foot).to_vec()
        };

        let flat = field(1.0);
        let contested = field(0.5);
        let discounted = flat
            .iter()
            .zip(contested.iter())
            .filter(|(open, held)| *held < *open)
            .count();
        let raised = flat
            .iter()
            .zip(contested.iter())
            .filter(|(open, held)| *held > *open)
            .count();
        assert!(
            discounted > 0,
            "no tile of the board reads the enemy as nearer to anything"
        );
        assert_eq!(raised, 0, "a discount may not make a property pull harder");
        assert_eq!(
            flat,
            field(1.0),
            "a contest at no discount reads what no contest reads"
        );
    }

    /// The priorities, read back off the weights.
    #[test]
    fn the_weights_rank_the_objectives_in_the_order_they_were_given() {
        let weights = Weights::DEFAULT;
        assert!(weights.land > weights.air, "land units before air units");
        assert!(
            weights.air > weights.income,
            "air units before plain income"
        );
        assert!(
            weights.income > weights.naval,
            "income before naval production"
        );
        // A capture that wins the match is not one objective among several.
        assert!(weights.hq > weights.land * 10.0);
        // The Amber Valley baseline does not send every new unit toward the
        // enemy headquarters from turn one. HQ capture still outranks every
        // ordinary objective once it can actually be completed.
        assert!(weights.hq_approach < weights.land);
    }

    /// The two capture bonuses, in the order the priorities put them.
    #[test]
    fn a_capture_is_worth_more_the_sooner_it_finishes() {
        let weights = Weights {
            capture_completion: 0.8,
            capture_two_turn: 0.5,
            ..Weights::DEFAULT
        };
        let value = |points, progress| capture_value(&weights, weights.income, points, progress);

        // A whole soldier takes ten points off a whole property, so it
        // finishes on the second turn.
        let finishes_now = value(10, 10);
        let finishes_next_turn = value(WHOLE_PROPERTY, 10);
        // A soldier at three health takes three points off, which is five
        // turns away from a property nobody has started.
        let slow = value(WHOLE_PROPERTY, 3);

        assert!(finishes_now > finishes_next_turn);
        assert!(finishes_next_turn > slow);
        // The heavy weighting the priorities asked for: two turns is worth
        // half a property more than a capture that takes longer.
        assert!(finishes_next_turn - slow >= weights.income * 0.4);
    }

    /// The first play of the match, on a board that starts with no units.
    ///
    /// Nothing can move, so production is the whole action space, and every
    /// property on the board is open. That is the position the capturer
    /// shortfall was written for: the answer is a soldier, not the most
    /// expensive vehicle a base will sell.
    #[test]
    fn the_first_play_of_the_arena_buys_a_capturer() {
        let state = arena(false, 1);
        let view = observe(&AwbwVisibility, &state, &state.turn.active_player)
            .expect("the active player observes their own position");
        let play = GreedyAgent::from_seed(1)
            .act(&view, NodeBudget::FOUR)
            .expect("the opening position offers a play");

        let OrderKind::Produce(kind) = play.kind() else {
            panic!("the opening play was {:?}, not a build", play.kind());
        };
        assert!(
            ruleset::profile(kind).can_capture,
            "the opening build was a {kind:?}, which captures nothing"
        );
    }

    /// The whole reason for measuring turns: terrain is what a route costs.
    ///
    /// Manhattan distance says a mountain and a road are the same distance
    /// apart, so a property behind a mountain range pulled exactly as hard as
    /// one along a road. The field now asks what the route costs, so a tile
    /// the terrain puts further away is further away.
    ///
    /// This drives the real board rather than a fixture, because the claim is
    /// about a field built from a whole position. It asserts the two things
    /// that separate the new field from the old one: it disagrees with a
    /// straight line somewhere, and a foot unit and a boot unit — three points
    /// a turn against two — do not read the same field.
    #[test]
    fn the_capture_field_measures_the_route_and_not_the_line() {
        let mut state = amber_valley(false, 1);
        let seat = state
            .players
            .seats()
            .nth(1)
            .map(|(seat, _)| seat)
            .expect("the second seat holds the predeployed unit");
        // The opening position fields no mech, and a class we hold nothing of
        // is skipped rather than searched for. Give the seat one, so that both
        // fields are built and the two allowances can be compared.
        let home = state
            .units
            .iter()
            .find(|unit| unit.owner == seat)
            .and_then(|unit| match unit.location {
                Location::Board { position } => Some(position),
                Location::Cargo { .. } => None,
            })
            .expect("the seat opens with a unit on the board");
        let mut mech = test_unit(UnitKind::Mech, home, seat);
        mech.id = UnitId::new(u32::from(u16::MAX));
        state.units.push(mech);
        let session = Session::new(state);
        let weights = Weights::DEFAULT;
        let board = Board {
            state: session.state(),
            seat,
            weights: &weights,
        };
        let mut decay = Vec::new();
        let mut occupant = Vec::new();
        board.decay_table(&mut decay);
        board.occupants(&mut occupant);
        let mut fields = CaptureFields::new();
        fields.build(&session, &board, &decay, &occupant, &ContestMap::new());

        let foot = fields.of(MovementClass::Foot);
        let boot = fields.of(MovementClass::Boot);
        assert_eq!(foot.len(), board.cells(), "a foot field covers the board");
        assert_eq!(boot.len(), board.cells(), "a boot field covers the board");
        assert!(
            foot.iter().any(|pull| *pull > 0.0),
            "a board with open property pulls somewhere"
        );

        // Two classes, two allowances, two fields. Equal fields would mean the
        // allowance is not being read at all.
        assert!(
            foot != boot,
            "foot spends three points a turn and boot two, so the two classes \
             are not the same number of turns from the same property"
        );

        // And the field is not the old one under another name. A tile whose
        // best pull differs from what a Manhattan field would give is a tile
        // the terrain moved, which is the entire change.
        let mut manhattan = vec![0.0; board.cells()];
        for (target, tile) in board.state.board.iter() {
            if !board.capturable(tile) {
                continue;
            }
            let Some(cell) = board.cell(target) else {
                continue;
            };
            if occupant[cell].is_some_and(|index| board.is_our_capturer(index)) {
                continue;
            }
            let weight = board.approach_weight(tile.terrain);
            for (from, value) in board.state.board.positions().zip(&mut manhattan) {
                let pull = weight * decay[target.distance(from) as usize];
                if pull > *value {
                    *value = pull;
                }
            }
        }
        let moved = foot
            .iter()
            .zip(manhattan.iter())
            .filter(|(route, line)| (*route - *line).abs() > f64::EPSILON)
            .count();
        assert!(
            moved > 0,
            "the route field agreed with a straight line everywhere"
        );
    }

    #[test]
    fn travel_rejects_an_entry_cost_above_the_turn_allowance() {
        let mut state = amber_valley(false, 1);
        state.weather.kind = awvm::ruleset::WeatherKind::Snow;
        let seat = state
            .players
            .seat(&state.turn.active_player)
            .expect("the active player holds a seat");
        let mountain = state
            .board
            .iter()
            .find_map(|(position, tile)| (tile.terrain == Terrain::Mountain).then_some(position))
            .expect("Amber Valley contains a mountain");
        let dimensions = state.board.dimensions();
        let cell = dimensions
            .cell_index(mountain)
            .expect("the mountain is on the board");
        let mut travel = query::Travel::open(&state, seat).expect("the seat has travel tables");
        let mut points = Vec::new();

        // Foot movement pays four points for a snowy mountain. Infantry can
        // spend only three, so waiting for another turn cannot make it enter.
        travel.points_to(MovementClass::Foot, 3, [mountain], &mut points);
        assert_eq!(points[usize::from(cell.get())], None);

        travel.points_to(MovementClass::Foot, 4, [mountain], &mut points);
        assert_eq!(points[usize::from(cell.get())], Some(0));
    }

    /// The emergency the priorities did not name: an enemy soldier standing
    /// on our headquarters, one turn from winning the match.
    ///
    /// Tier 1 scored that strike at what an infantry costs to replace, which
    /// is 1000 funds and loses to walking one tile nearer a property. So the
    /// one unit that could answer spent its turn capturing something else and
    /// the headquarters fell. Production is not what was in the way — a build
    /// costs no unit its turn, and the agent still built. What was in the way
    /// is that a unit acts once, and capture outbid defence.
    ///
    /// This drives the whole turn rather than reading the first play, because
    /// the first play is not the question. The question is what the one unit
    /// beside the headquarters did with its turn.
    #[test]
    fn the_unit_beside_our_headquarters_answers_instead_of_walking_away() {
        let (mut session, guard, raider) = headquarters_under_capture();
        let mut agent = GreedyAgent::from_seed(1);
        let mut entropy = Rng::from_seed(7);
        let mut answered = false;

        for _ in 0..12 {
            let state = session.state();
            let Ok(view) = observe(&AwbwVisibility, state, &state.turn.active_player) else {
                break;
            };
            let Some(play) = agent.act(&view, NodeBudget::FOUR) else {
                break;
            };
            if play.unit() == Some(guard) {
                answered = matches!(play.kind(), OrderKind::Attack(_));
            }
            let Some(command) = play.command(&session) else {
                break;
            };
            if session
                .apply_command::<()>(command, &mut entropy, &mut ())
                .is_err()
            {
                break;
            }
        }

        assert!(
            answered,
            "the unit beside our headquarters spent its turn on something \
             other than the soldier taking it"
        );
        // The strike does not have to kill. A damaged capturer takes fewer
        // capture points a turn, which is the whole of what denial buys here.
        assert!(
            session
                .state()
                .units
                .get(raider)
                .is_some_and(|unit| unit.hp < 100),
            "the raider was not touched"
        );
    }

    /// The build table answers the army in front of it, and not the price
    /// list.
    ///
    /// Against an army of soldiers an anti-air takes a whole one off in a
    /// strike, and a missile carries no weapon that reaches one at all — so
    /// the missile, which costs half again as much, must read a loss and the
    /// anti-air a gain. Pricing a build by its cost ranks them the other way
    /// round, which is what this pins.
    #[test]
    fn a_build_is_worth_what_it_answers_and_not_what_it_costs() {
        let (state, ours, _) = army_of(UnitKind::Infantry, 3);
        let weights = Weights::COUNTER;
        let board = Board {
            state: &state,
            seat: ours,
            weights: &weights,
        };
        let mut table = CounterTable::new();
        table.build(&board);

        assert!(
            table.of(UnitKind::AntiAir) > 0.0,
            "an anti-air answers an army of soldiers"
        );
        assert!(
            table.of(UnitKind::Missile) < 0.0,
            "a missile has no weapon that reaches a soldier"
        );
        assert!(table.of(UnitKind::AntiAir) > table.of(UnitKind::Missile));
    }

    /// What is not seen is assumed to look like us.
    ///
    /// Under fog the enemy in sight is a handful of what they hold, and a
    /// table built on a handful reads the same value for every kind, which
    /// leaves the factory drawing at random. The army our side fields fills
    /// the rest in.
    #[test]
    fn an_unseen_enemy_is_assumed_to_look_like_the_army_we_hold() {
        let (mut state, ours, _) = army_of(UnitKind::Infantry, 1);
        for index in 0..4 {
            let mut ours = test_unit(UnitKind::MdTank, Pos { x: 5, y: 5 }, ours);
            ours.id = UnitId::new(500 + index);
            state.units.push(ours);
        }
        let weights = Weights::COUNTER;
        let board = Board {
            state: &state,
            seat: ours,
            weights: &weights,
        };

        let mut army = Vec::new();
        board.enemy_army(&mut army);
        assert!(
            army.iter().any(|(kind, _)| *kind == UnitKind::MdTank),
            "the army we cannot see was left empty rather than guessed at"
        );
        let seen = army
            .iter()
            .find(|(kind, _)| *kind == UnitKind::Infantry)
            .map(|(_, health)| *health);
        assert_eq!(seen, Some(1.0), "the enemy in sight is counted as it is");
    }

    #[test]
    fn uncertain_army_composition_does_not_change_production_scores() {
        let (mut state, ours, _) = army_of(UnitKind::Infantry, 1);
        state.settings.fog = true;
        state.player_mut(ours).funds = 30_000;
        let mut tank = test_unit(UnitKind::MdTank, Pos::new(5, 5), ours);
        tank.id = UnitId::new(500);
        state.units.push(tank);
        let view = observe(&AwbwVisibility, &state, &state.turn.active_player)
            .expect("the active player has a view");
        let mut agent = GreedyAgent::with_weights(1, Weights::COUNTER);
        let builds = |scores: ScoredOrders| -> Vec<_> {
            scores
                .candidates()
                .iter()
                .copied()
                .filter(|row| matches!(row.order.kind(), OrderKind::Produce(_)))
                .collect()
        };
        let expected = builds(agent.scored_orders(&view).expect("the orders have scores"));
        assert!(
            expected.len() > 1,
            "the factory can build several unit kinds"
        );
        agent.set_fog(Some(Arc::new(FogEstimate {
            seat: ours,
            threat: Arc::new(crate::threat::ThreatOverlay::new(state.board.dimensions())),
            tracks: vec![(UnitKind::Infantry, 20.0)],
            residual: 100_000.0,
            enemies: Vec::new(),
        })));
        let actual = builds(agent.scored_orders(&view).expect("the orders have scores"));
        assert_eq!(actual, expected);
    }

    /// A board holding `count` enemy units of one kind, and nothing else,
    /// with the seat that is asking and the seat it is at war with.
    fn army_of(kind: UnitKind, count: u32) -> (State, PlayerIdx, PlayerIdx) {
        let mut state = arena(false, 1);
        let ours = state
            .players
            .seat(&state.turn.active_player)
            .expect("the active player holds a seat");
        let theirs = state
            .players
            .seats()
            .map(|(seat, _)| seat)
            .find(|seat| *seat != ours)
            .expect("the arena seats two players");
        state.units.retain(|_| false);
        for index in 0..count {
            let mut unit = test_unit(kind, Pos { x: 3, y: 3 }, theirs);
            unit.id = UnitId::new(400 + index);
            state.units.push(unit);
        }
        (state, ours, theirs)
    }

    /// The garrison weighting keeps a body on the headquarters. The shipped
    /// one walks off it.
    ///
    /// The position holds an enemy soldier two tiles from our headquarters
    /// and one soldier of ours standing on it. Denial cannot answer this:
    /// nothing is capturing yet, so there is nothing to strike. The only play
    /// that saves the headquarters is staying, because a property with a unit
    /// on it cannot be captured at all.
    #[test]
    fn a_garrison_holds_the_headquarters_an_enemy_capturer_is_near() {
        /// Where the guard's turn takes it, or `None` for a guard that
        /// never left the headquarters.
        fn guard_destination(weights: Weights) -> Option<CellIdx> {
            let (mut session, guard, hq) = headquarters_under_approach();
            let mut agent = GreedyAgent::with_weights(1, weights);
            let mut entropy = Rng::from_seed(7);
            let hq = session
                .state()
                .board
                .dimensions()
                .cell_index(hq)
                .expect("the headquarters is on the board");

            for _ in 0..12 {
                let state = session.state();
                let Ok(view) = observe(&AwbwVisibility, state, &state.turn.active_player) else {
                    break;
                };
                // The turn ends with the guard where it stands, which is one
                // of the two ways of holding the tile.
                let Some(play) = agent.act(&view, NodeBudget::FOUR) else {
                    break;
                };
                if play.unit() == Some(guard) && play.destination() != hq {
                    return Some(play.destination());
                }
                let Some(command) = play.command(&session) else {
                    break;
                };
                if session
                    .apply_command::<()>(command, &mut entropy, &mut ())
                    .is_err()
                {
                    break;
                }
            }
            None
        }

        assert!(
            guard_destination(Weights::DENY).is_some(),
            "the shipped weighting already holds the headquarters, so this \
             measures nothing"
        );
        assert_eq!(
            guard_destination(Weights::DEFEND),
            None,
            "the garrison weighting walked off the headquarters"
        );
    }

    /// Our headquarters with one soldier of ours on it, and an enemy capturer
    /// two tiles from it.
    fn headquarters_under_approach() -> (Session, UnitId, Pos) {
        let mut state = arena(false, 1);
        let ours = state
            .players
            .seat(&state.turn.active_player)
            .expect("the active player holds a seat");
        let theirs = state
            .players
            .seats()
            .map(|(seat, _)| seat)
            .find(|seat| *seat != ours)
            .expect("the arena seats two players");

        let hq = state
            .board
            .iter()
            .find(|(_, tile)| {
                ruleset::terrain_has(tile.terrain, TerrainTrait::CaptureDefeatsOwner)
                    && tile.owner == TileOwner::Owned(ours)
            })
            .map(|(position, _)| position)
            .expect("the arena gives each seat a headquarters");
        let approach = state
            .board
            .positions()
            .find(|position| {
                hq.distance(*position) == 2
                    && state.board.get(*position).is_some_and(|tile| {
                        ruleset::movement_cost(
                            tile.terrain,
                            state.weather.kind,
                            ruleset::profile(UnitKind::Infantry).movement_class,
                        )
                        .is_some()
                    })
            })
            .expect("the headquarters has a walkable tile two steps from it");

        let guard = UnitId::new(9_004);
        state.units.retain(|_| false);
        let mut raider = test_unit(UnitKind::Infantry, approach, theirs);
        raider.id = UnitId::new(9_003);
        state.units.push(raider);
        let mut ours_soldier = test_unit(UnitKind::Infantry, hq, ours);
        ours_soldier.id = guard;
        state.units.push(ours_soldier);

        (Session::new(state), guard, hq)
    }

    /// Our headquarters, one enemy turn from falling, and one unit of ours
    /// beside it. Every other unit is off the board so that the position asks
    /// exactly one question.
    fn headquarters_under_capture() -> (Session, UnitId, UnitId) {
        let mut state = arena(false, 1);
        let ours = state
            .players
            .seat(&state.turn.active_player)
            .expect("the active player holds a seat");
        let theirs = state
            .players
            .seats()
            .map(|(seat, _)| seat)
            .find(|seat| *seat != ours)
            .expect("the arena seats two players");

        let hq = state
            .board
            .iter()
            .find(|(_, tile)| {
                ruleset::terrain_has(tile.terrain, TerrainTrait::CaptureDefeatsOwner)
                    && tile.owner == TileOwner::Owned(ours)
            })
            .map(|(position, _)| position)
            .expect("the arena gives each seat a headquarters");
        let beside = hq
            .orthogonal()
            .find(|position| {
                state.board.get(*position).is_some_and(|tile| {
                    ruleset::movement_cost(
                        tile.terrain,
                        state.weather.kind,
                        ruleset::profile(UnitKind::Infantry).movement_class,
                    )
                    .is_some()
                })
            })
            .expect("the headquarters has a walkable neighbour");

        let (guard, raider) = (UnitId::new(9_002), UnitId::new(9_001));
        state.units.retain(|_| false);
        let mut soldier = test_unit(UnitKind::Infantry, hq, theirs);
        soldier.id = raider;
        state.units.push(soldier);
        let mut ours_soldier = test_unit(UnitKind::Infantry, beside, ours);
        ours_soldier.id = guard;
        state.units.push(ours_soldier);
        state.board.tile_mut(hq).capture_points = Some(10);

        (Session::new(state), guard, raider)
    }

    /// The urgency ramp, and what it is multiplied by.
    #[test]
    fn a_capture_is_worth_more_to_stop_the_sooner_it_lands() {
        let weights = Weights::DEFAULT;
        // A property is worth what it is worth whichever way it changes hands,
        // so stopping a capture of our base is priced against making one.
        assert_eq!(weights.deny, weights.capture);
        // Denying a neutral property is worth less than keeping one we hold.
        assert!(weights.deny_neutral < 1.0);
        // Each further turn the enemy needs is worth less.
        assert!(weights.deny_decay < 1.0);
        // The headquarters needs no arm of its own: it carries `hq`, which is
        // not on the same scale as the properties below it.
        assert!(weights.hq > weights.land * 10.0);
    }

    /// The guard that skips an unpriced map must be invisible.
    ///
    /// The threatless weighting is the baseline every measurement of the
    /// threat map is read against, so it has to play the game tier 1 played.
    /// A map priced at nothing and a map never built must give the same game.
    #[test]
    fn the_vision_terms_decide_nothing_with_fog_off() {
        use crate::harness::{Limits, play};
        use awvm::session::Session;

        fn game(weights: Weights, fog: bool) -> String {
            let mut first = GreedyAgent::with_weights(1, weights);
            let mut second = GreedyAgent::with_weights(2, weights);
            let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
            let state = amber_valley(fog, 1);
            let mut session = Session::new(state.clone());
            let record = play(
                state,
                &mut session,
                &mut agents,
                &mut Rng::from_seed(3),
                Limits {
                    days: 20,
                    ..Limits::default()
                },
            )
            .expect("test game executes");
            let end = session.state();
            format!(
                "{:?} {} {:?}",
                record.days,
                end.units.iter().count(),
                end.players
                    .seats()
                    .map(|(_, player)| player.funds)
                    .collect::<Vec<_>>()
            )
        }

        // With the board lit there is no dark tile to disclose and no terrain
        // that hides anything, so the whole of the vision term is zero however
        // it is weighted. The map is not built there, and this is what says the
        // gate holds.
        assert_eq!(
            game(Weights::SCOUT, false),
            game(Weights::COUNTER, false),
            "the vision terms are fog only"
        );
        // The same weighting under fog does not play the same game, which is
        // what makes the equality above a gate and not a term that reads
        // nothing anywhere.
        assert_ne!(game(Weights::SCOUT, true), game(Weights::COUNTER, true));
    }

    #[test]
    fn a_map_priced_at_nothing_changes_no_decision() {
        use crate::harness::{Limits, play};
        use awvm::session::Session;

        fn game(weights: Weights) -> String {
            let mut first = GreedyAgent::with_weights(1, weights);
            let mut second = GreedyAgent::with_weights(2, weights);
            let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
            let state = arena(false, 1);
            let mut session = Session::new(state.clone());
            let record = play(
                state,
                &mut session,
                &mut agents,
                &mut Rng::from_seed(3),
                Limits {
                    days: 20,
                    ..Limits::default()
                },
            )
            .expect("test game executes");
            let end = session.state();
            format!(
                "{:?} {} {:?}",
                record.days,
                end.units.iter().count(),
                end.players
                    .seats()
                    .map(|(_, player)| player.funds)
                    .collect::<Vec<_>>()
            )
        }

        // A threat priced too low to outrank anything still builds the map
        // and still reads it, which is the half of the guard under test.
        let read = game(Weights {
            threat: f64::MIN_POSITIVE,
            deferred_threat: 0.0,
            ..Weights::TIER1
        });
        assert_eq!(game(Weights::TIER1), read);
    }

    /// A board with nothing left to take is a board that builds soldiers no
    /// faster than it needs them.
    #[test]
    fn production_stops_favouring_capturers_once_the_board_is_covered() {
        let weights = Weights {
            capturer_shortfall: 150.0,
            funds_efficiency: 1.0,
            ..Weights::DEFAULT
        };
        let with_shortfall = |kind| {
            weights.capturer_shortfall
                * 4.0
                * (1000.0 / cost(kind).max(1.0)).powf(weights.funds_efficiency)
        };
        // An infantry against a medium tank, with four properties open and
        // with none.
        let soldier = weights.funds * cost(UnitKind::Infantry) + weights.unit_count;
        let tank = weights.funds * cost(UnitKind::MdTank) + weights.unit_count;
        assert!(
            soldier + with_shortfall(UnitKind::Infantry) > tank + with_shortfall(UnitKind::MdTank),
            "open properties buy soldiers"
        );
        assert!(tank > soldier, "a covered board buys what fights");
    }

    #[test]
    fn the_move_model_plays_legal_games_and_changes_them() {
        use crate::harness::{Limits, play};
        use awvm::session::Session;

        fn game(weights: Weights, fog: bool) -> String {
            let mut first = GreedyAgent::with_generic_tactical_policy(1, weights);
            let mut second = GreedyAgent::with_generic_tactical_policy(2, weights);
            let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
            let state = amber_valley(fog, 1);
            let mut session = Session::new(state.clone());
            let record = play(
                state,
                &mut session,
                &mut agents,
                &mut Rng::from_seed(3),
                Limits {
                    days: 12,
                    ..Limits::default()
                },
            )
            .expect("test game executes");
            let end = session.state();
            format!(
                "{:?} {} {:?}",
                record.days,
                end.units.iter().count(),
                end.players
                    .seats()
                    .map(|(_, player)| player.funds)
                    .collect::<Vec<_>>()
            )
        }

        let plain = crate::profile::V8_GREEDY_CONFIG.weights;
        let blend = Weights {
            move_policy: 1.0,
            ..plain
        };
        assert_ne!(
            game(plain, false),
            game(blend, false),
            "the move model changes the play"
        );
        assert_ne!(
            game(plain, true),
            game(blend, true),
            "the fog move model changes a fog game"
        );
    }

    /// A loaded transport next to a neutral city, as the last unit of the
    /// acting seat in the roster. The legal orders give its unload orders
    /// immediately after its other orders.
    fn transport_by_a_city() -> Option<State> {
        let mut state = amber_valley(false, 1);
        let ours = state.players.seat(&state.turn.active_player)?;
        state.player_mut(ours).funds = 0;
        let free = |state: &State, position: Pos| {
            !state
                .units
                .iter()
                .any(|unit| unit.location == Location::Board { position })
        };
        let stand = state.board.iter().find_map(|(city, tile)| {
            if tile.terrain != Terrain::City || tile.owner != TileOwner::Neutral {
                return None;
            }
            let stand = city.orthogonal().into_iter().find(|next| {
                state
                    .board
                    .get(*next)
                    .is_some_and(|tile| matches!(tile.terrain, Terrain::Plain | Terrain::Road))
                    && free(&state, *next)
            })?;
            free(&state, city).then_some(stand)
        })?;
        let mut transport = test_unit(UnitKind::Apc, stand, ours);
        transport.id = UnitId::new(50);
        let mut cargo = test_unit(UnitKind::Infantry, stand, ours);
        cargo.id = UnitId::new(51);
        cargo.location = Location::Cargo {
            transport: transport.id,
            slot: 0,
        };
        state.units.push(transport);
        state.units.push(cargo);
        state.next_unit_id = Some(52);
        Some(state)
    }

    /// The unload orders of the transport that the legal orders give last
    /// are their own choice group, so the move model can choose one.
    #[test]
    fn the_unloads_of_the_last_transport_are_their_own_choice_group() {
        use move_policy::MOVE_FEATURES;
        let state = transport_by_a_city().expect("the setup");
        let view = observe(&AwbwVisibility, &state, &state.turn.active_player).unwrap();
        let top = MOVE_FEATURES
            .iter()
            .position(|name| *name == "greedy_top")
            .unwrap();
        let candidates = crate::profile::V8_MOVE_GREEDY_CONFIG
            .build_greedy(1)
            .move_candidates(&view)
            .unwrap();
        let transport = UnitId::new(50);
        let best = |unload: bool| {
            candidates
                .iter()
                .filter(|candidate| {
                    candidate.unit == transport
                        && matches!(candidate.order.kind(), OrderKind::Unload(_)) == unload
                })
                .map(|candidate| candidate.features[top])
                .fold(f64::NEG_INFINITY, f64::max)
        };
        assert_eq!(best(true), 1.0, "the best unload is the top of its group");
        assert_eq!(best(false), 1.0, "the best move is the top of its group");

        // In play, the policy with the move model unloads the infantry.
        let mut session = Session::new(state);
        let mut agent = crate::profile::V8_MOVE_GREEDY_CONFIG.build_greedy(1);
        let mut entropy = Rng::from_seed(7);
        let mut unloaded = false;
        for _ in 0..8 {
            let state = session.state();
            let view = observe(&AwbwVisibility, state, &state.turn.active_player).unwrap();
            let Some(play) = agent.act(&view, NodeBudget::FOUR) else {
                break;
            };
            if matches!(play.kind(), OrderKind::EndTurn) {
                break;
            }
            unloaded |= matches!(play.kind(), OrderKind::Unload(_));
            let command = play.command(&session).unwrap();
            session
                .apply_command::<()>(command, &mut entropy, &mut ())
                .unwrap();
        }
        assert!(unloaded, "the transport unloads");
    }

    /// The move features are calculated only when the choice of the model
    /// can change the selection. The games are the same as with the
    /// features of every unit, without fog and in fog.
    #[test]
    fn the_lazy_move_features_choose_as_the_eager_ones() {
        use crate::harness::{Limits, play};
        fn game(eager: bool, fog: bool) -> String {
            let weights = crate::profile::V8_MOVE_GREEDY_CONFIG.weights;
            let mut first = GreedyAgent::with_generic_tactical_policy(1, weights);
            let mut second = GreedyAgent::with_generic_tactical_policy(2, weights);
            first.eager_move_features = eager;
            second.eager_move_features = eager;
            let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
            let state = amber_valley(fog, 1);
            let mut session = Session::new(state.clone());
            let record = play(
                state,
                &mut session,
                &mut agents,
                &mut Rng::from_seed(3),
                Limits {
                    days: 12,
                    ..Limits::default()
                },
            )
            .expect("test game executes");
            format!("{:?} {:?}", record.days, session.state())
        }
        for fog in [false, true] {
            assert_eq!(game(true, fog), game(false, fog), "fog {fog}");
        }
    }

    /// The next-unit model takes the first unit with the highest utility of
    /// those whose best greedy score is above zero, and its order gets the
    /// highest best greedy score of those units.
    #[test]
    fn the_next_unit_is_the_best_unit_with_a_positive_score() {
        let next = |bests: &[f64], utilities: &[f64]| next_unit(bests.iter().copied(), utilities);
        // The unit with the highest utility has a best score of zero.
        assert_eq!(next(&[5.0, 0.0, 3.0], &[0.1, 9.0, 0.4]), Some((2, 5.0)));
        // A tie of utilities keeps the first unit.
        assert_eq!(next(&[2.0, 7.0], &[1.0, 1.0]), Some((0, 7.0)));
        // A negative best score never acts, nor counts for the high score.
        assert_eq!(next(&[-4.0, 1.0], &[5.0, 0.0]), Some((1, 1.0)));
        assert_eq!(next(&[0.0, -1.0], &[1.0, 2.0]), None);
        assert_eq!(next(&[], &[]), None);
    }

    #[test]
    fn at_strength_zero_the_move_model_ranks_orders_as_the_greedy_score() {
        use move_policy::{MOVE_FEATURE_COUNT, set_greedy_features};
        let model = move_policy::model();
        let scores = [-40.0, 3.0, 119.0, 120.0, 800.0];
        let best = 800.0;
        let utilities: Vec<f64> = scores
            .iter()
            .map(|score| {
                let mut features = [0.0; MOVE_FEATURE_COUNT];
                features[12] = 5.0;
                set_greedy_features(best, *score, &mut features);
                model.utility(UnitKind::Tank, &features, 0.0)
            })
            .collect();
        assert!(utilities.windows(2).all(|pair| pair[0] < pair[1]));
    }

    /// The floor keeps the order of build scores and puts each of them above
    /// zero.
    #[test]
    fn the_build_floor_keeps_the_order_above_zero() {
        let scores = [-5_000.0, -900.0, -1.0, 0.0, 0.5, 1.0, 40.0, 320.0];
        let mapped: Vec<f64> = scores.iter().map(|score| floored(*score, 1.0)).collect();
        assert!(mapped.iter().all(|score| *score > 0.0));
        assert!(mapped.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(mapped[5..], scores[5..]);
        assert_eq!(floored(-900.0, 0.0), -900.0);
    }
}
