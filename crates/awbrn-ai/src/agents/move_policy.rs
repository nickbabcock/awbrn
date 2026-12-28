//! A unit order policy fitted to the unit orders of human players.
//!
//! One decision is one order of one unit: a destination and an action there
//! (wait, attack a target, capture, load, join, supply, unload). The choices
//! are all the legal orders of that unit. The model is a conditional logit
//! over the features of each order ([`MOVE_FEATURES`]). The greedy score of
//! the order is one group of features, so the model can keep the greedy
//! choice where the other features do not disagree.
//!
//! The greedy policy uses the model in this way: the greedy scores still
//! decide which unit acts next and when the turn ends, and the model decides
//! the order of the unit. The order that the model chooses gets the highest
//! greedy score of the orders of the unit, and the other orders of the unit
//! get zero. This is the same method as the build model
//! ([`crate::build_policy`]).
//!
//! The tool that extracts the human orders for the fit (`awbrn-ai-diagnostics`,
//! example `move_policy`) calls [`GreedyAgent::move_candidates`], so the fit
//! and the play read the same values.
//!
//! [`GreedyAgent::move_candidates`]: super::GreedyAgent::move_candidates

use std::sync::LazyLock;

use awvm::combat::Forecast;
use awvm::ruleset::{self, Domain, FireMode, TerrainTrait, UnitKind};
use awvm::semantic::{CellIdx, Location, Pos, TileOwner, UnitId};
use awvm::session::{Order, OrderKind};

use super::GreedyScoreBreakdown;
use super::greedy::{Board, CaptureTurn, Scorer, WHOLE_PROPERTY, capture_strength, cost};

/// The names of the features of one unit order, in order.
pub const MOVE_FEATURES: [&str; 50] = [
    // The greedy score. The extractor and the policy set these three after
    // all the orders of the unit are scored.
    "greedy",
    "greedy_gap",
    "greedy_top",
    // The action. Wait is the reference.
    "act_capture",
    "act_attack",
    "act_load",
    "act_join",
    "act_supply",
    "act_unload",
    "act_other",
    // The movement.
    "stay",
    "move_share",
    // The attack.
    "dealt_value",
    "taken_value",
    "kill_certain",
    "kill_possible",
    "attacker_lost",
    "denial",
    "target_indirect",
    "target_hp",
    "no_counter",
    "threat_reduction",
    // The threat at the destination.
    "threat_share",
    "deferred_share",
    "threat_value",
    // The destination tile.
    "defense",
    "own_property",
    "own_factory",
    "other_property",
    "heal",
    // The capture.
    "capture_completes",
    "capture_hq",
    "capture_factory",
    "capture_income",
    "capture_continue",
    // The distances.
    "pull_gain",
    "enemy_distance_change",
    "enemy_distance",
    "hq_distance_change",
    "property_distance_change",
    // The support.
    "friends_adjacent",
    "enemies_adjacent",
    "friends_near",
    // The interactions.
    "indirect_moved",
    "foot_threat",
    "lead_threat",
    "lead_dealt",
    "late_threat",
    "guard",
    "unit_hp",
];

/// The number of move features.
pub const MOVE_FEATURE_COUNT: usize = MOVE_FEATURES.len();

/// The features of one order.
pub type MoveFeatures = [f64; MOVE_FEATURE_COUNT];

/// A move feature in the precision of its model: double for the linear model,
/// single for the trees ([`super::move_policy2`]), whose values are those of
/// the double features in single precision.
pub(super) trait FeatureValue: Copy {
    fn new(value: f64) -> Self;
    fn asinh(value: f64) -> Self;
}

impl FeatureValue for f64 {
    fn new(value: f64) -> Self {
        value
    }

    fn asinh(value: f64) -> Self {
        value.asinh()
    }
}

impl FeatureValue for f32 {
    fn new(value: f64) -> Self {
        value as f32
    }

    fn asinh(value: f64) -> Self {
        value.asinh() as f32
    }
}

const GREEDY: usize = 0;
pub(super) const GREEDY_GAP: usize = 1;
const GREEDY_TOP: usize = 2;
/// The first feature that is not a greedy score feature.
const OWN_START: usize = 3;

/// The scale of the greedy score in the greedy features, in score points.
const GREEDY_SCALE: f64 = 50.0;

/// One legal order of a unit with its greedy score and its features.
#[derive(Clone, Debug, PartialEq)]
pub struct MoveCandidate {
    /// The legal order.
    pub order: Order,
    /// The unit that acts.
    pub unit: UnitId,
    /// The greedy score and its terms.
    pub breakdown: GreedyScoreBreakdown,
    /// The features ([`MOVE_FEATURES`]).
    pub features: MoveFeatures,
}

/// The values of a combat forecast that the features read. A forecast holds
/// a vector, so the policy keeps these values and not the forecast.
#[derive(Clone, Copy, Debug)]
pub(super) struct ForecastValues {
    attack_low: u16,
    attack_high: u16,
    counter: Option<(u16, u16)>,
    attacker_hp: u8,
    target_hp: u8,
}

impl From<&Forecast> for ForecastValues {
    fn from(forecast: &Forecast) -> Self {
        Self {
            attack_low: forecast.attack.low,
            attack_high: forecast.attack.high,
            counter: forecast.counter.map(|counter| (counter.low, counter.high)),
            attacker_hp: forecast.attacker_hp.high,
            target_hp: forecast.target_hp.high,
        }
    }
}

/// The board values that the features read, calculated once for each
/// position when a unit first needs them ([`MoveContext::prepare`]).
///
/// The vectors stay in place from one position to the next, so that a new
/// position does not allocate.
#[derive(Debug)]
pub(super) struct MoveContext {
    /// Whether the values other than `property_distance` are for the
    /// current position.
    built: bool,
    /// Whether the acting seat owns the observation, so that the known map
    /// of the fog features applies ([`MoveContext::clear`]).
    viewer: bool,
    /// The fog positions that read the known map, and those that did not.
    #[cfg(test)]
    pub(super) fog_builds: (u64, u64),
    /// Whether `property_distance` is for the current position.
    properties_built: bool,
    width: usize,
    height: usize,
    /// The distance from each tile to the nearest enemy unit, capped.
    enemy_distance: DistanceField,
    /// The distance from each tile to the nearest enemy headquarters or, on
    /// a map with no headquarters, the nearest enemy factory, capped.
    hq_distance: DistanceField,
    /// The distance from each tile to the nearest property that we can
    /// capture, capped. Only the features of a unit that can capture read
    /// it.
    property_distance: DistanceField,
    /// The number of our units next to each tile.
    friends_adjacent: Vec<u8>,
    /// The number of our units at most three tiles from each tile.
    friends_near: Vec<u8>,
    /// The number of enemy units next to each tile.
    enemies_adjacent: Vec<u8>,
    /// Our share of the army value on the board, less one half.
    lead: f64,
    /// Whether the day is 15 or later.
    late: bool,
    /// The positions of the enemy units.
    enemies: Vec<Pos>,
    /// The positions of the enemy units that can capture.
    capturers: Vec<Pos>,
    /// The positions that the other distance fields start from.
    headquarters: Vec<Pos>,
    factories: Vec<Pos>,
    properties: Vec<Pos>,
}

/// The cap of the distance fields.
const FAR: u8 = 40;

impl MoveContext {
    pub(super) const fn new() -> Self {
        Self {
            built: false,
            viewer: false,
            #[cfg(test)]
            fog_builds: (0, 0),
            properties_built: false,
            width: 0,
            height: 0,
            enemy_distance: DistanceField::new(),
            hq_distance: DistanceField::new(),
            property_distance: DistanceField::new(),
            friends_adjacent: Vec::new(),
            friends_near: Vec::new(),
            enemies_adjacent: Vec::new(),
            lead: 0.0,
            late: false,
            enemies: Vec::new(),
            capturers: Vec::new(),
            headquarters: Vec::new(),
            factories: Vec::new(),
            properties: Vec::new(),
        }
    }

    /// Mark the values as out of date, for a new position. `viewer` tells
    /// whether the acting seat owns the observation.
    pub(super) fn clear(&mut self, viewer: bool) {
        self.built = false;
        self.properties_built = false;
        self.viewer = viewer;
    }

    /// Calculate the values that the features of a unit read, if they are
    /// out of date. `capturer` tells whether the unit can capture.
    pub(super) fn prepare(&mut self, board: &Board<'_>, capturer: bool) {
        if !self.built {
            self.build(board);
            self.built = true;
        }
        if capturer && !self.properties_built {
            self.property_distance
                .build(&self.properties, self.width, self.height);
            self.properties_built = true;
        }
    }

    fn build(&mut self, board: &Board<'_>) {
        let state = board.state;
        let seat = board.seat;
        let cells = state.board.dimensions().len();
        let width = usize::from(state.board.width());
        let height = usize::from(state.board.height());
        self.width = width;
        self.height = height;
        for field in [
            &mut self.friends_adjacent,
            &mut self.friends_near,
            &mut self.enemies_adjacent,
        ] {
            field.clear();
            field.resize(cells, 0);
        }
        self.enemies.clear();
        self.capturers.clear();
        let (mut ours, mut theirs) = (0.0, 0.0);
        for unit in state.units.iter() {
            let Location::Board { position } = unit.location else {
                continue;
            };
            let value = cost(unit.kind) * f64::from(unit.hp) / 100.0;
            if unit.owner == seat {
                ours += value;
                count(&mut self.friends_adjacent, width, height, position, 1, true);
                count(&mut self.friends_near, width, height, position, 3, false);
            } else if board.hostile(unit.owner) {
                self.enemies.push(position);
                theirs += value;
                count(&mut self.enemies_adjacent, width, height, position, 1, true);
                if ruleset::profile(unit.kind).can_capture {
                    self.capturers.push(position);
                }
            }
        }
        self.lead = if ours + theirs > 0.0 {
            ours / (ours + theirs) - 0.5
        } else {
            0.0
        };
        self.late = state.turn.day >= 15;
        self.headquarters.clear();
        self.factories.clear();
        self.properties.clear();
        // In fog, a tile out of sight has no owner in the observation. The
        // features read the map that the player knows: the properties of
        // this player are always in sight, so a property in fog is an enemy
        // or neutral property, and a headquarters in fog is an enemy
        // headquarters. A factory or a lab in fog does not become a goal,
        // because it can be neutral. This is true only for the seat that
        // owns the observation. For a simulated reply of the other seat, a
        // tile in fog can be its own, so the features read only the tiles in
        // sight.
        let fog_map = state.settings.fog && self.viewer;
        #[cfg(test)]
        if state.settings.fog {
            if fog_map {
                self.fog_builds.0 += 1;
            } else {
                self.fog_builds.1 += 1;
            }
        }
        for (position, tile) in state.board.iter() {
            if !ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable) {
                continue;
            }
            if fog_map && tile.owner == TileOwner::NotOwnable {
                if ruleset::terrain_has(tile.terrain, TerrainTrait::CaptureDefeatsOwner) {
                    self.headquarters.push(position);
                }
                self.properties.push(position);
                continue;
            }
            let enemy = matches!(tile.owner, TileOwner::Owned(holder) if board.hostile(holder));
            if enemy && ruleset::terrain_has(tile.terrain, TerrainTrait::CaptureDefeatsOwner) {
                self.headquarters.push(position);
            }
            if enemy && ruleset::terrain_has(tile.terrain, TerrainTrait::ProducesGround) {
                self.factories.push(position);
            }
            if board.capturable(tile) {
                self.properties.push(position);
            }
        }
        let goals = if self.headquarters.is_empty() {
            &self.factories
        } else {
            &self.headquarters
        };
        self.enemy_distance.build(&self.enemies, width, height);
        self.hq_distance.build(goals, width, height);
    }

    /// Whether an enemy unit that can capture is at most three tiles from
    /// `position`.
    fn capturer_near(&self, position: Pos) -> bool {
        self.capturers
            .iter()
            .any(|capturer| capturer.distance(position) <= 3)
    }

    fn at(field: &[u8], cell: usize) -> f64 {
        f64::from(field.get(cell).copied().unwrap_or(FAR))
    }
}

/// Add one to each tile at most `radius` tiles from `center`. With `ring`,
/// add only to the tiles at exactly `radius` tiles.
fn count(field: &mut [u8], width: usize, height: usize, center: Pos, radius: i32, ring: bool) {
    let (cx, cy) = (i32::from(center.x), i32::from(center.y));
    for dy in -radius..=radius {
        let rest = radius - dy.abs();
        for dx in -rest..=rest {
            if ring && dx.abs() + dy.abs() != radius {
                continue;
            }
            let (x, y) = (cx + dx, cy + dy);
            if x < 0 || y < 0 || x as usize >= width || y as usize >= height {
                continue;
            }
            let cell = y as usize * width + x as usize;
            field[cell] = field[cell].saturating_add(1);
        }
    }
}

/// A [`distance_field`] that is kept while its targets stay the same, which
/// they do for most decisions of a turn.
#[derive(Debug)]
struct DistanceField {
    width: usize,
    height: usize,
    targets: Vec<Pos>,
    values: Vec<u8>,
}

impl DistanceField {
    const fn new() -> Self {
        Self {
            width: 0,
            height: 0,
            targets: Vec::new(),
            values: Vec::new(),
        }
    }

    fn build(&mut self, targets: &[Pos], width: usize, height: usize) {
        if self.width == width && self.height == height && self.targets == targets {
            return;
        }
        self.width = width;
        self.height = height;
        self.targets.clear();
        self.targets.extend_from_slice(targets);
        distance_field(targets, width, height, &mut self.values);
    }
}

/// The Manhattan distance from each tile to the nearest target, capped at
/// [`FAR`]. Two passes over the grid give the exact distance. All values stay
/// at or below [`FAR`], so one more step cannot overflow.
fn distance_field(targets: &[Pos], width: usize, height: usize, out: &mut Vec<u8>) {
    out.clear();
    out.resize(width * height, FAR);
    if width == 0 {
        return;
    }
    for target in targets {
        let (x, y) = (usize::from(target.x), usize::from(target.y));
        if x < width && y < height {
            out[y * width + x] = 0;
        }
    }
    // From the top left: the tile above, then the tile to the left.
    for y in 0..height {
        let (done, rest) = out.split_at_mut(y * width);
        let row = &mut rest[..width];
        if y > 0 {
            for (value, above) in row.iter_mut().zip(&done[(y - 1) * width..]) {
                *value = (*value).min(above + 1);
            }
        }
        for x in 1..width {
            row[x] = row[x].min(row[x - 1] + 1);
        }
    }
    // From the bottom right: the tile below, then the tile to the right.
    for y in (0..height).rev() {
        let (rest, done) = out.split_at_mut((y + 1) * width);
        let row = &mut rest[y * width..];
        if y + 1 < height {
            for (value, below) in row.iter_mut().zip(&done[..width]) {
                *value = (*value).min(below + 1);
            }
        }
        for x in (0..width - 1).rev() {
            row[x] = row[x].min(row[x + 1] + 1);
        }
    }
}

/// The values of one unit that all its orders read.
#[derive(Clone, Copy, Debug)]
pub(super) struct UnitBasis {
    pub(super) origin: Pos,
    pub(super) origin_cell: CellIdx,
    allowance: f64,
    origin_pull: f64,
}

impl Scorer<'_> {
    /// Whether the move features of `order` are defined: the order has a
    /// unit on the board, and its destination is a tile.
    pub(super) fn has_move_features(&self, order: Order) -> bool {
        let Some(unit) = order.unit().and_then(|index| self.unit(index)) else {
            return false;
        };
        let dimensions = self.board.state.board.dimensions();
        matches!(unit.location, Location::Board { position } if dimensions.cell_index(position).is_some())
            && dimensions
                .position_of(order.destination())
                .and_then(|position| self.board.state.board.get(position))
                .is_some()
    }

    /// The values of the unit of `order` that all its orders read. Call it
    /// only when [`Scorer::has_move_features`] is true for the order.
    pub(super) fn unit_basis(&self, order: Order) -> Option<UnitBasis> {
        let index = order.unit()?;
        let unit = self.unit(index)?;
        let Location::Board { position: origin } = unit.location else {
            return None;
        };
        let dimensions = self.board.state.board.dimensions();
        let origin_index = dimensions.cell_index(origin)?;
        let profile = ruleset::profile(unit.kind);
        let allowance = awvm::commander::effective_move(
            self.board.state,
            unit,
            profile.movement,
            profile.domain,
        )
        .max(1);
        Some(UnitBasis {
            origin,
            origin_cell: origin_index,
            allowance: allowance as f64,
            origin_pull: self.pull(Order::new(index, origin_index, OrderKind::Wait)),
        })
    }

    /// Set the features of one unit order, without those of
    /// [`set_score_features`], and return the values for these. `out` is all
    /// zero before, and also after when [`Scorer::has_move_features`] is
    /// false.
    pub(super) fn move_features<T: FeatureValue>(
        &self,
        context: &MoveContext,
        basis: &UnitBasis,
        order: Order,
        forecast: Option<&ForecastValues>,
        breakdown: &GreedyScoreBreakdown,
        out: &mut [T; MOVE_FEATURE_COUNT],
    ) -> AsinhInputs {
        let mut asinh = AsinhInputs::default();
        let Some(unit) = order.unit().and_then(|index| self.unit(index)) else {
            return asinh;
        };
        let origin = basis.origin;
        let board = &self.board.state.board;
        let Some(destination) = board.dimensions().position_of(order.destination()) else {
            return asinh;
        };
        let Some(tile) = board.get(destination) else {
            return asinh;
        };
        let cell = usize::from(order.destination().get());
        let origin_cell = usize::from(basis.origin_cell.get());
        let profile = ruleset::profile(unit.kind);
        let unit_cost = cost(unit.kind).max(1.0);
        let hp = f64::from(unit.hp) / 100.0;
        let flag = |value: bool| if value { 1.0 } else { 0.0 };
        let mut dealt_value = 0.0;
        let mut set = |name: Feature, value: f64| out[name as usize] = T::new(value);

        match order.kind() {
            OrderKind::Wait => {}
            OrderKind::Capture => set(Feature::ActCapture, 1.0),
            OrderKind::Attack(_) => set(Feature::ActAttack, 1.0),
            OrderKind::Load => set(Feature::ActLoad, 1.0),
            OrderKind::Join => set(Feature::ActJoin, 1.0),
            OrderKind::Supply => set(Feature::ActSupply, 1.0),
            OrderKind::Unload(_) => set(Feature::ActUnload, 1.0),
            _ => set(Feature::ActOther, 1.0),
        }
        let moved = destination != origin;
        set(Feature::Stay, flag(!moved));
        set(
            Feature::MoveShare,
            origin.distance(destination) as f64 / basis.allowance,
        );

        // The attack.
        if let OrderKind::Attack(target) = order.kind()
            && let Some(defender) = self.unit_at(target)
        {
            let defender_profile = ruleset::profile(defender.kind);
            set(
                Feature::TargetIndirect,
                flag(defender_profile.fire_mode == FireMode::Indirect),
            );
            set(Feature::TargetHp, f64::from(defender.hp) / 100.0);
            if let Some(forecast) = forecast {
                let mean = |low: u16, high: u16| f64::from(low + high) / 2.0;
                let target_hp = f64::from(forecast.target_hp);
                let dealt = mean(forecast.attack_low, forecast.attack_high).min(target_hp) / 100.0;
                let taken = forecast.counter.map_or(0.0, |(low, high)| {
                    mean(low, high).min(f64::from(forecast.attacker_hp)) / 100.0
                });
                dealt_value = dealt * cost(defender.kind) / 1000.0;
                set(Feature::DealtValue, dealt_value);
                set(Feature::TakenValue, taken * unit_cost / 1000.0);
                set(
                    Feature::KillCertain,
                    flag(f64::from(forecast.attack_low) >= target_hp),
                );
                set(
                    Feature::KillPossible,
                    flag(f64::from(forecast.attack_high) >= target_hp),
                );
                set(
                    Feature::AttackerLost,
                    flag(taken * 100.0 >= f64::from(forecast.attacker_hp)),
                );
                set(Feature::NoCounter, flag(forecast.counter.is_none()));
            } else {
                // A strike that the position cannot forecast: the greedy
                // blind value, in thousands of funds.
                dealt_value = self.weights().blind_attack * cost(defender.kind) / 1000.0;
                set(Feature::DealtValue, dealt_value);
            }
            if let Some(attack) = breakdown.attack {
                set(Feature::Denial, flag(attack.capture_denial > 0.0));
            }
        }

        // The threat at the destination. A unit that loads or joins leaves
        // the board or merges, so its own threat is not counted.
        let on_board = !matches!(order.kind(), OrderKind::Load | OrderKind::Join);
        let (immediate, deferred) = if on_board {
            (
                self.threat.immediate(order.destination(), unit.kind),
                self.threat.deferred(order.destination(), unit.kind),
            )
        } else {
            (0.0, 0.0)
        };
        let threat_share = (immediate / unit_cost).min(1.0);
        set(Feature::ThreatShare, threat_share);
        set(Feature::DeferredShare, (deferred / unit_cost).min(1.0));
        set(Feature::ThreatValue, immediate.min(unit_cost) * hp / 1000.0);

        // The destination tile.
        if profile.domain != Domain::Air {
            set(
                Feature::Defense,
                f64::from(ruleset::defense_stars(tile.terrain)) / 4.0,
            );
        }
        let property = ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable);
        let own = property && tile.owner == TileOwner::Owned(self.board.seat);
        set(Feature::OwnProperty, flag(own));
        let factory = [
            TerrainTrait::ProducesGround,
            TerrainTrait::ProducesAir,
            TerrainTrait::ProducesSea,
        ]
        .into_iter()
        .any(|value| ruleset::terrain_has(tile.terrain, value));
        set(Feature::OwnFactory, flag(own && factory));
        set(
            Feature::OtherProperty,
            flag(property && !own && !matches!(order.kind(), OrderKind::Capture)),
        );
        if own && ruleset::terrain_has(tile.terrain, profile.domain.repairs()) && on_board {
            set(Feature::Heal, 1.0 - hp);
        }
        set(
            Feature::Guard,
            flag(own && context.capturer_near(destination)),
        );

        // The capture.
        if matches!(order.kind(), OrderKind::Capture) {
            let points = tile.capture_points.unwrap_or(WHOLE_PROPERTY);
            let strength = capture_strength(
                self.board.state,
                unit,
                unit.hp.div_ceil(10),
                CaptureTurn::Now,
            );
            set(Feature::CaptureCompletes, flag(strength >= points));
            let has = |value| ruleset::terrain_has(tile.terrain, value);
            if has(TerrainTrait::CaptureDefeatsOwner) {
                set(Feature::CaptureHq, 1.0);
            } else if factory {
                set(Feature::CaptureFactory, 1.0);
            } else {
                set(Feature::CaptureIncome, 1.0);
            }
            set(
                Feature::CaptureContinue,
                flag(!moved && points < WHOLE_PROPERTY),
            );
        }

        // The distances.
        let enemy_after = MoveContext::at(&context.enemy_distance.values, cell);
        let enemy_before = MoveContext::at(&context.enemy_distance.values, origin_cell);
        set(
            Feature::EnemyDistanceChange,
            (enemy_after - enemy_before) / 10.0,
        );
        set(Feature::EnemyDistance, enemy_after.min(20.0) / 10.0);
        set(
            Feature::HqDistanceChange,
            (MoveContext::at(&context.hq_distance.values, cell)
                - MoveContext::at(&context.hq_distance.values, origin_cell))
                / 10.0,
        );
        if profile.can_capture {
            set(
                Feature::PropertyDistanceChange,
                (MoveContext::at(&context.property_distance.values, cell)
                    - MoveContext::at(&context.property_distance.values, origin_cell))
                    / 10.0,
            );
        }

        // The support.
        // The counts include the unit itself at its origin, so it is taken
        // out where its origin is in the range.
        let gap = origin.distance(destination);
        let at = |field: &[u8]| f64::from(field.get(cell).copied().unwrap_or(0));
        let adjacent = at(&context.friends_adjacent) - if gap == 1 { 1.0 } else { 0.0 };
        let near = at(&context.friends_near) - if gap <= 3 { 1.0 } else { 0.0 };
        let enemies_adjacent = at(&context.enemies_adjacent);
        set(Feature::FriendsAdjacent, adjacent / 4.0);
        set(Feature::EnemiesAdjacent, enemies_adjacent / 4.0);
        set(Feature::FriendsNear, (near / 8.0).min(2.0));

        // The interactions.
        set(
            Feature::IndirectMoved,
            flag(profile.fire_mode == FireMode::Indirect && moved),
        );
        set(
            Feature::FootThreat,
            if profile.can_capture {
                threat_share
            } else {
                0.0
            },
        );
        set(Feature::LeadThreat, context.lead * threat_share);
        set(Feature::LeadDealt, context.lead * dealt_value);
        set(
            Feature::LateThreat,
            if context.late { threat_share } else { 0.0 },
        );
        set(Feature::UnitHp, hp);
        if let Some(attack) = breakdown.attack {
            asinh.threat_reduction = attack.target_threat_reduction / 20.0;
        }
        asinh.pull_gain = (self.pull(order) - basis.origin_pull) / 20.0;
        asinh
    }
}

/// The values of one order whose features are an inverse hyperbolic sine.
/// The next-unit model reads only the highest over the orders of a unit and
/// two orders of it, so its other orders need no sine.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct AsinhInputs {
    pub(super) pull_gain: f64,
    pub(super) threat_reduction: f64,
}

/// The index of each feature in [`MOVE_FEATURES`].
#[derive(Clone, Copy)]
#[repr(usize)]
enum Feature {
    ActCapture = 3,
    ActAttack,
    ActLoad,
    ActJoin,
    ActSupply,
    ActUnload,
    ActOther,
    Stay,
    MoveShare,
    DealtValue,
    TakenValue,
    KillCertain,
    KillPossible,
    AttackerLost,
    Denial,
    TargetIndirect,
    TargetHp,
    NoCounter,
    ThreatReduction,
    ThreatShare,
    DeferredShare,
    ThreatValue,
    Defense,
    OwnProperty,
    OwnFactory,
    OtherProperty,
    Heal,
    CaptureCompletes,
    CaptureHq,
    CaptureFactory,
    CaptureIncome,
    CaptureContinue,
    PullGain,
    EnemyDistanceChange,
    EnemyDistance,
    HqDistanceChange,
    PropertyDistanceChange,
    FriendsAdjacent,
    EnemiesAdjacent,
    FriendsNear,
    IndirectMoved,
    FootThreat,
    LeadThreat,
    LeadDealt,
    LateThreat,
    Guard,
    UnitHp,
}

/// Set the features of one order that are an inverse hyperbolic sine, and the
/// other greedy score feature, from its greedy score and the highest greedy
/// score of the orders of its unit.
pub(super) fn set_score_features<T: FeatureValue>(
    best: f64,
    score: f64,
    asinh: AsinhInputs,
    features: &mut [T; MOVE_FEATURE_COUNT],
) {
    features[GREEDY] = T::asinh(score / GREEDY_SCALE);
    features[GREEDY_GAP] = T::asinh((best - score) / GREEDY_SCALE);
    features[Feature::PullGain as usize] = T::asinh(asinh.pull_gain);
    features[Feature::ThreatReduction as usize] = T::asinh(asinh.threat_reduction);
    features[GREEDY_TOP] = T::new(if score >= best { 1.0 } else { 0.0 });
}

/// Which unit group a coefficient vector of the model is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MoveGroup {
    /// Infantry and mech.
    Foot,
    /// Direct ground units that cannot capture.
    Direct,
    /// Indirect units.
    Indirect,
    /// Air and naval units, and transports.
    Other,
}

impl MoveGroup {
    pub(crate) const ALL: [Self; 4] = [Self::Foot, Self::Direct, Self::Indirect, Self::Other];

    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Foot => "foot",
            Self::Direct => "direct",
            Self::Indirect => "indirect",
            Self::Other => "other",
        }
    }

    pub(crate) fn of(kind: UnitKind) -> Self {
        let profile = ruleset::profile(kind);
        if profile.can_capture {
            Self::Foot
        } else if profile.domain != Domain::Ground || profile.transport.is_some() {
            Self::Other
        } else if profile.fire_mode == FireMode::Indirect {
            Self::Indirect
        } else {
            Self::Direct
        }
    }
}

/// The name of the unit group of `kind` that gives the coefficients of its
/// orders: `foot`, `direct`, `indirect` or `other`. The extractor writes this
/// name in each row, so that the fit uses the same groups as the policy.
pub fn group_name(kind: UnitKind) -> &'static str {
    MoveGroup::of(kind).name()
}

/// A fitted move model: one coefficient vector over [`MOVE_FEATURES`] for
/// each unit group.
#[derive(Clone, Debug, PartialEq)]
pub struct MoveModel {
    groups: [MoveFeatures; 4],
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveModelFile {
    schema_version: u32,
    features: Vec<String>,
    /// The coefficients of each group, by group name. A group that the file
    /// does not name uses `all`.
    groups: std::collections::BTreeMap<String, Vec<f64>>,
    /// Notes of the fit. The policy does not read them.
    #[serde(default, rename = "notes")]
    _notes: serde::de::IgnoredAny,
}

impl MoveModel {
    /// Read a model file. A feature that the file does not name has a
    /// coefficient of zero.
    fn from_json(text: &str) -> Result<Self, String> {
        let file: MoveModelFile = serde_json::from_str(text).map_err(|error| error.to_string())?;
        if file.schema_version != 1 {
            return Err(format!("unknown schema version {}", file.schema_version));
        }
        let mut index = Vec::with_capacity(file.features.len());
        for name in &file.features {
            let position = MOVE_FEATURES
                .iter()
                .position(|known| known == name)
                .ok_or_else(|| format!("unknown move feature {name}"))?;
            index.push(position);
        }
        let read = |values: &Vec<f64>| -> Result<MoveFeatures, String> {
            if values.len() != index.len() {
                return Err("a coefficient vector has the wrong length".into());
            }
            let mut out = [0.0; MOVE_FEATURE_COUNT];
            for (value, position) in values.iter().zip(&index) {
                if !value.is_finite() {
                    return Err("a coefficient is not finite".into());
                }
                out[*position] = *value;
            }
            Ok(out)
        };
        let all = file.groups.get("all").map(read).transpose()?;
        let mut groups = [[0.0; MOVE_FEATURE_COUNT]; 4];
        for (slot, group) in groups.iter_mut().zip(MoveGroup::ALL) {
            *slot = match file.groups.get(group.name()) {
                Some(values) => read(values)?,
                None => all.ok_or_else(|| format!("no coefficients for {}", group.name()))?,
            };
        }
        Ok(Self { groups })
    }

    /// The utility of one order. `strength` multiplies the part of the
    /// utility that does not come from the greedy score.
    pub fn utility(&self, kind: UnitKind, features: &MoveFeatures, strength: f64) -> f64 {
        let coefficients = &self.groups[MoveGroup::of(kind) as usize];
        let greedy: f64 = coefficients[..OWN_START]
            .iter()
            .zip(&features[..OWN_START])
            .map(|(beta, value)| beta * value)
            .sum();
        let own: f64 = coefficients[OWN_START..]
            .iter()
            .zip(&features[OWN_START..])
            .map(|(beta, value)| beta * value)
            .sum();
        greedy + strength * own
    }
}

/// The move model of this crate (`human-move-v1-blend.json`).
pub fn model() -> &'static MoveModel {
    static MODEL: LazyLock<MoveModel> =
        LazyLock::new(|| MoveModel::from_json(MODEL_JSON).expect("the move model is valid"));
    &MODEL
}

const MODEL_JSON: &str =
    include_str!("../../../../assets/ai-diagnostics/move-policy/human-move-v1-blend.json");

/// The move model of this crate for games with fog (`human-move-fog.json`).
/// The fit read the decisions of games with fog, with the features of the
/// observation of the acting player and the known map.
pub fn fog_model() -> &'static MoveModel {
    static MODEL: LazyLock<MoveModel> = LazyLock::new(|| {
        MoveModel::from_json(FOG_MODEL_JSON).expect("the fog move model is valid")
    });
    &MODEL
}

const FOG_MODEL_JSON: &str =
    include_str!("../../../../assets/ai-diagnostics/move-policy/human-move-fog.json");

// Each feature index agrees with its name in `MOVE_FEATURES`.
const _: () = assert!(Feature::ActCapture as usize == OWN_START);
const _: () = assert!(Feature::DealtValue as usize == 12);
const _: () = assert!(Feature::PullGain as usize == 35);
const _: () = assert!(Feature::UnitHp as usize == MOVE_FEATURE_COUNT - 1);

#[cfg(test)]
mod tests {
    use super::*;

    use awvm::semantic::{AwbwVisibility, State, observe};
    use awvm::session::Session;

    /// The first fog view of Amber Valley, as the agent reads it, and the
    /// true state.
    /// An infantry of the acting seat stands on its headquarters, so that
    /// the seat has orders.
    fn fog_view() -> (State, State, awvm::semantic::Observation) {
        let mut truth = crate::board::amber_valley(true, 1);
        let seat = truth.players.seat(&truth.turn.active_player).expect("seat");
        let home = truth
            .board
            .iter()
            .find(|(_, tile)| {
                tile.terrain == ruleset::Terrain::Hq && tile.owner == TileOwner::Owned(seat)
            })
            .map(|(position, _)| position)
            .expect("our headquarters");
        let mut unit = *truth.units.iter().next().expect("a unit");
        unit.id = UnitId::new(9_999);
        unit.kind = UnitKind::Infantry;
        unit.owner = seat;
        unit.hp = 100;
        unit.action = awvm::semantic::UnitAction::Ready;
        unit.location = Location::Board { position: home };
        truth.units.push(unit);
        truth.next_unit_id = Some(10_000);
        let view = observe(&AwbwVisibility, &truth, &truth.turn.active_player).expect("observe");
        let session = Session::from_observation(&view).expect("session");
        (truth, session.state().clone(), view)
    }

    /// The goals and capture targets of the move context for `state`.
    /// `viewer` tells whether the acting seat owns the observation.
    fn targets(state: &State, viewer: bool) -> (Vec<Pos>, Vec<Pos>, MoveContext) {
        let weights = crate::profile::V8_MOVE_GREEDY_CONFIG.weights;
        let seat = state.players.seat(&state.turn.active_player).expect("seat");
        let board = Board {
            state,
            seat,
            weights: &weights,
        };
        let mut context = MoveContext::new();
        context.clear(viewer);
        context.prepare(&board, true);
        let (mut goals, mut properties) =
            (context.headquarters.clone(), context.properties.clone());
        goals.sort();
        properties.sort();
        (goals, properties, context)
    }

    fn fogged(state: &State, position: Pos) -> bool {
        state
            .board
            .get(position)
            .is_some_and(|tile| tile.owner == TileOwner::NotOwnable)
    }

    /// For the seat that owns the observation, the enemy headquarters in
    /// fog is a goal of the distance feature, and a city in fog is a
    /// capture target. The tiles in sight do not change. A simulated reply
    /// of the other seat reads only the tiles in sight, because a tile in
    /// fog can be its own.
    #[test]
    fn only_the_viewer_reads_the_known_map_in_fog() {
        let (truth, state, _) = fog_view();
        let seat = truth.players.seat(&truth.turn.active_player).expect("seat");
        let hq = truth
            .board
            .iter()
            .find(|(_, tile)| {
                tile.terrain == ruleset::Terrain::Hq
                    && matches!(tile.owner, TileOwner::Owned(owner) if owner != seat)
            })
            .map(|(position, _)| position)
            .expect("an enemy headquarters");
        assert!(fogged(&state, hq), "the enemy headquarters is in fog");
        let city = state
            .board
            .iter()
            .find(|(position, tile)| {
                tile.terrain == ruleset::Terrain::City && fogged(&state, *position)
            })
            .map(|(position, _)| position)
            .expect("a city in fog");

        let (goals_reply, properties_reply, reply) = targets(&state, false);
        let (goals_viewer, properties_viewer, viewer) = targets(&state, true);
        assert!(goals_viewer.contains(&hq));
        assert!(properties_viewer.contains(&city));
        let cell = |position: Pos| {
            usize::from(
                state
                    .board
                    .dimensions()
                    .cell_index(position)
                    .expect("cell")
                    .get(),
            )
        };
        assert_eq!(viewer.hq_distance.values[cell(hq)], 0);
        assert_eq!(viewer.property_distance.values[cell(city)], 0);

        // The reply reads no tile in fog.
        assert!(
            goals_reply
                .iter()
                .all(|position| !fogged(&state, *position))
        );
        assert!(
            properties_reply
                .iter()
                .all(|position| !fogged(&state, *position))
        );
        assert_ne!(reply.hq_distance.values[cell(hq)], 0);
        assert_ne!(reply.property_distance.values[cell(city)], 0);

        // The rule adds only tiles in fog: the tiles in sight are the same.
        let visible = |list: &[Pos]| -> Vec<Pos> {
            list.iter()
                .copied()
                .filter(|position| !fogged(&state, *position))
                .collect()
        };
        assert_eq!(visible(&goals_viewer), goals_reply);
        assert_eq!(visible(&properties_viewer), properties_reply);
    }

    /// A decision from an observation reads the known map: the acting seat
    /// is the recipient of the observation.
    #[test]
    fn a_decision_from_an_observation_reads_the_known_map() {
        let (_, _, view) = fog_view();
        let mut agent = crate::profile::V8_MOVE_GREEDY_CONFIG.build_greedy(1);
        assert!(!agent.move_candidates(&view).expect("candidates").is_empty());
        let (known, plain) = agent.fog_feature_builds();
        assert!(known > 0);
        assert_eq!(plain, 0);
    }

    /// The move model reads the fog model in fog games and the other model
    /// in games without fog.
    #[test]
    fn fog_games_use_the_fog_model() {
        assert_ne!(fog_model(), model());
    }

    #[test]
    fn the_distance_field_is_the_capped_distance_to_the_nearest_target() {
        type Grid = (usize, usize, &'static [(u8, u8)]);
        // Each grid follows the one before it in one field, so a field that
        // is kept too long shows: some differ only in size or in targets.
        let grids: [Grid; 6] = [
            (1, 1, &[]),
            (7, 3, &[(0, 0)]),
            (3, 7, &[(0, 0)]),
            (3, 7, &[(2, 5)]),
            (22, 18, &[(3, 4), (20, 1), (11, 17)]),
            (60, 50, &[(0, 0)]),
        ];
        let mut field = DistanceField::new();
        for (width, height, targets) in grids {
            let targets: Vec<Pos> = targets.iter().map(|(x, y)| Pos::new(*x, *y)).collect();
            field.build(&targets, width, height);
            for y in 0..height {
                for x in 0..width {
                    let here = Pos::new(x as u8, y as u8);
                    let expected = targets
                        .iter()
                        .map(|target| target.distance(here))
                        .min()
                        .map_or(FAR, |distance| distance.min(u64::from(FAR)) as u8);
                    assert_eq!(
                        field.values[y * width + x],
                        expected,
                        "{width}x{height} at {x},{y}"
                    );
                }
            }
        }
    }
}
