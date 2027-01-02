//! The second move model: boosted trees over the move features, the unit
//! group, the other orders of the unit, the turn so far and the board near
//! each destination, and a model of which unit acts next.
//!
//! One decision is the orders of one unit, as for the first model
//! ([`super::move_policy`]). The candidate orders are those that the greedy
//! policy plays: wait, capture, attack, load, join and supply. The tool that
//! extracts the human decisions for the fit (`awbrn-ai-diagnostics`, example
//! `move_policy`, `extract-policy2`) calls
//! [`super::GreedyAgent::policy2_candidates`], which runs the code of play.
//! The extractor reads the greedy weights of `planner-v8` and has no fog
//! estimate, so a policy with other greedy weights, or with a fog estimate,
//! computes some move features from other values than the fit saw.
//!
//! The features of one order ([`POLICY2_FEATURE_COUNT`] in all, in this
//! order):
//!
//! - **b**: the 50 move features ([`super::move_policy::MOVE_FEATURES`]).
//! - **l**: 18 features of the board near the destination
//!   ([`LOCAL_FEATURES`]). They read the units in the position of the
//!   decision, which is the observation of the acting player.
//! - **g**: the unit group, one-hot.
//! - **r**: each order against the other orders of the unit: the difference
//!   to the highest, the lowest and the mean value of 16 move features, the
//!   rank of the greedy score, its share of the order count, and the
//!   logarithm of the order count.
//! - **t**: the turn so far ([`TURN_FEATURES`]), from the [`TurnLog`] of the
//!   decision and the counts of units.
//!
//! The turn so far is the unit orders that the acting player gave in this
//! turn before the decision: wait, capture, attack, load, join, supply,
//! hide, reveal, repair and explode. Unloads, builds and powers do not count.
//! In a game the agent keeps the log of the orders that it played; in a
//! planner simulation the log is the orders of the simulated line.

use std::sync::LazyLock;

use awvm::ruleset::UnitKind;
use awvm::semantic::{Location, PlayerIdx, Pos, State, Unit, UnitAction, UnitId};
use awvm::session::{Order, OrderKind};

use super::forest::{Forest, ForestBuffers};
use super::greedy::{Board, Candidate};
use super::move_policy::{
    AsinhInputs, GREEDY_GAP, MOVE_FEATURE_COUNT, MoveGroup, UnitBasis, set_score_features,
};

/// The board features of one order.
pub const LOCAL_FEATURES: [&str; 18] = [
    "ctx_dist_od",
    "ctx_friend_d1",
    "ctx_friend_d2",
    "ctx_friend_d3",
    "ctx_moved_d2",
    "ctx_ready_d2",
    "ctx_enemy_d1",
    "ctx_enemy_d2",
    "ctx_enemy_d3",
    "ctx_enemy_d5",
    "ctx_enemy_hp_d3",
    "ctx_enemy_indirect_d6",
    "ctx_last_dest_dist",
    "ctx_target_attacked",
    "ctx_attacked_adjacent",
    "ctx_dest_enemy_property",
    "ctx_dest_neutral_property",
    "ctx_orders_same_dest",
];

/// The move features that the sibling comparison reads, by index in
/// [`super::move_policy::MOVE_FEATURES`].
const RELATIVE: [usize; 16] = [
    0,  // greedy
    12, // dealt_value
    13, // taken_value
    24, // threat_value
    22, // threat_share
    37, // enemy_distance
    36, // enemy_distance_change
    38, // hq_distance_change
    39, // property_distance_change
    25, // defense
    42, // friends_near
    40, // friends_adjacent
    41, // enemies_adjacent
    35, // pull_gain
    11, // move_share
    21, // threat_reduction
];

/// The turn features of one decision. They are the same for each order.
pub const TURN_FEATURES: [&str; 25] = [
    "d_step",
    "d_prev_wait",
    "d_prev_capture",
    "d_prev_attack",
    "d_prev_other",
    "d_prev_foot",
    "d_prev_direct",
    "d_prev_indirect",
    "d_prev_othergrp",
    "d_last_none",
    "d_last_wait",
    "d_last_capture",
    "d_last_attack",
    "d_last_other",
    "d_lastgrp_foot",
    "d_lastgrp_direct",
    "d_lastgrp_indirect",
    "d_lastgrp_other",
    "d_same_kind_prev",
    "d_day",
    "d_count",
    "d_units_ready",
    "d_moved",
    "d_own_units",
    "d_enemy_units",
];

const LOCAL_START: usize = MOVE_FEATURE_COUNT;
const GROUP_START: usize = LOCAL_START + LOCAL_FEATURES.len();
const RELATIVE_START: usize = GROUP_START + 4;
const TURN_START: usize = RELATIVE_START + 3 * RELATIVE.len() + 3;

/// The number of features of one order.
pub const POLICY2_FEATURE_COUNT: usize = TURN_START + TURN_FEATURES.len();

/// The move features of one order in the precision of the trees.
pub(super) type MoveValues = [f32; MOVE_FEATURE_COUNT];

/// The features of one order ([`policy2_feature_names`]).
pub type Policy2Features = [f32; POLICY2_FEATURE_COUNT];

/// The names of the features of one order, in order.
pub fn policy2_feature_names() -> Vec<String> {
    let moves = super::move_policy::MOVE_FEATURES;
    let mut names: Vec<String> = moves.iter().map(|name| (*name).to_owned()).collect();
    names.extend(LOCAL_FEATURES.iter().map(|name| (*name).to_owned()));
    names.extend(
        MoveGroup::ALL
            .iter()
            .map(|group| format!("grp_{}", group.name())),
    );
    for index in RELATIVE {
        let name = moves[index];
        names.push(format!("rel_max_{name}"));
        names.push(format!("rel_min_{name}"));
        names.push(format!("rel_mean_{name}"));
    }
    names.extend(
        ["rel_greedy_rank", "rel_greedy_rank_share", "log_count"]
            .iter()
            .map(|name| (*name).to_owned()),
    );
    names.extend(TURN_FEATURES.iter().map(|name| (*name).to_owned()));
    debug_assert_eq!(names.len(), POLICY2_FEATURE_COUNT);
    names
}

/// The per-unit fields of the next-unit model, before the three blocks of
/// move features (the highest value over the orders of the unit, the order
/// with the best greedy score, and the order that stays).
pub const UNIT_FIELDS: [&str; 14] = [
    "u_foot",
    "u_direct",
    "u_indirect",
    "u_other",
    "u_hp",
    "u_max_greedy",
    "u_orders",
    "u_friend_o2",
    "u_enemy_o3",
    "u_enemy_o6",
    "u_last_dest_dist",
    "u_has_stay",
    "u_nearest_enemy",
    "u_attacked_adjacent",
];

/// The comparisons of each unit with the other units of the decision.
const UNIT_RELATIVE: [&str; 6] = [
    "rel_greedy_gap",
    "greedy_rank",
    "greedy_rank_share",
    "list_pos",
    "list_pos_share",
    "log_units",
];

/// The move features of the highest-value block that the unit comparison
/// reads, by index in [`super::move_policy::MOVE_FEATURES`].
const UNIT_RELATIVE_MAX: [usize; 6] = [
    12, // dealt_value
    14, // kill_certain
    30, // capture_completes
    24, // threat_value
    37, // enemy_distance
    34, // capture_continue
];

/// The turn features that the next-unit model reads: all but the order
/// count of the acting unit and whether its kind repeats the last one, which
/// name the unit that acts.
const UNIT_TURN: [usize; 23] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 21, 22, 23, 24,
];

const UNIT_BLOCKS: usize = UNIT_FIELDS.len();
const UNIT_RELATIVE_START: usize = UNIT_BLOCKS + 3 * MOVE_FEATURE_COUNT;
const UNIT_TURN_START: usize = UNIT_RELATIVE_START + UNIT_RELATIVE.len() + UNIT_RELATIVE_MAX.len();

/// The number of features of one unit.
pub const UNIT_FEATURE_COUNT: usize = UNIT_TURN_START + UNIT_TURN.len();

/// The features of one unit ([`unit_feature_names`]).
pub type UnitFeatures = [f32; UNIT_FEATURE_COUNT];

/// The names of the features of one unit, in order.
pub fn unit_feature_names() -> Vec<String> {
    let moves = super::move_policy::MOVE_FEATURES;
    let mut names: Vec<String> = UNIT_FIELDS.iter().map(|name| (*name).to_owned()).collect();
    for block in ["max", "best", "stay"] {
        names.extend(moves.iter().map(|name| format!("{block}_{name}")));
    }
    names.extend(UNIT_RELATIVE.iter().map(|name| (*name).to_owned()));
    names.extend(
        UNIT_RELATIVE_MAX
            .iter()
            .map(|index| format!("rel_max_{}", moves[*index])),
    );
    names.extend(
        UNIT_TURN
            .iter()
            .map(|index| TURN_FEATURES[*index].to_owned()),
    );
    debug_assert_eq!(names.len(), UNIT_FEATURE_COUNT);
    names
}

/// The cap of the distances of the board features.
const FAR: u32 = 40;

/// The kind of action of one order of the turn so far.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ActionClass {
    Wait,
    Capture,
    Attack,
    /// Load, join, supply, hide, reveal, repair and explode.
    Other,
}

impl ActionClass {
    /// The class of an order kind, or `None` for an order that the log does
    /// not keep.
    pub const fn of(kind: OrderKind) -> Option<Self> {
        Some(match kind {
            OrderKind::Wait => Self::Wait,
            OrderKind::Capture => Self::Capture,
            OrderKind::Attack(_) => Self::Attack,
            OrderKind::Load
            | OrderKind::Join
            | OrderKind::Supply
            | OrderKind::Hide
            | OrderKind::Reveal
            | OrderKind::Repair(_)
            | OrderKind::Explode => Self::Other,
            _ => return None,
        })
    }

    /// The class of the action name of a replay row (`wait`, `attack`, ...).
    pub fn of_name(name: &str) -> Self {
        match name {
            "wait" => Self::Wait,
            "capture" => Self::Capture,
            "attack" => Self::Attack,
            _ => Self::Other,
        }
    }

    const fn index(self) -> usize {
        match self {
            Self::Wait => 0,
            Self::Capture => 1,
            Self::Attack => 2,
            Self::Other => 3,
        }
    }
}

/// One unit order of the turn so far.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct LogEntry {
    pub class: ActionClass,
    pub kind: UnitKind,
    pub destination: Pos,
    /// The tile that an attack targets.
    pub target: Option<Pos>,
}

impl LogEntry {
    /// The entry of `order` in the position `state` before the order, or
    /// `None` for an order that the log does not keep.
    pub fn of_order(state: &State, order: Order) -> Option<Self> {
        let unit = state.units.at(usize::from(order.unit()?.get()))?;
        Self::of_kind(state, unit.kind, order.destination(), order.kind())
    }

    /// The entry of `play` in the position `state` before the play.
    pub fn of_play(state: &State, play: &crate::agent::Play) -> Option<Self> {
        let unit = state.units.get(play.unit()?)?;
        Self::of_kind(state, unit.kind, play.destination(), play.kind())
    }

    fn of_kind(
        state: &State,
        kind: UnitKind,
        destination: awvm::semantic::CellIdx,
        order: OrderKind,
    ) -> Option<Self> {
        let class = ActionClass::of(order)?;
        let dimensions = state.board.dimensions();
        let target = match order {
            OrderKind::Attack(cell) => dimensions.position_of(cell),
            _ => None,
        };
        Some(Self {
            class,
            kind,
            destination: dimensions.position_of(destination)?,
            target,
        })
    }
}

/// An empty turn so far, for tests that build a planner by hand.
#[cfg(test)]
pub(crate) static EMPTY_TURN_LOG: TurnLog = TurnLog::new();

/// The unit orders of the acting player in this turn so far, oldest first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TurnLog {
    entries: Vec<LogEntry>,
}

impl TurnLog {
    pub const fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn push(&mut self, entry: LogEntry) {
        self.entries.push(entry);
    }

    pub fn entries(&self) -> &[LogEntry] {
        &self.entries
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// A key of the log for the selection memory of the greedy policy.
    pub(super) fn key(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::hash::DefaultHasher::new();
        self.entries.hash(&mut hasher);
        // Zero is the key of a policy without the log.
        hasher.finish() | 1
    }

    fn last_destination(&self) -> Option<Pos> {
        self.entries.last().map(|entry| entry.destination)
    }

    fn attacked(&self, position: Pos) -> bool {
        self.entries
            .iter()
            .any(|entry| entry.target == Some(position))
    }
}

fn manhattan(a: Pos, b: Pos) -> u32 {
    u32::from(a.x.abs_diff(b.x)) + u32::from(a.y.abs_diff(b.y))
}

/// The units of the position that the board and turn features read, built
/// once for each position when a unit first needs them.
#[derive(Debug, Default)]
pub(super) struct Policy2Context {
    built: bool,
    /// Our units on the board: position, identity and whether it is ready.
    own: Vec<(Pos, UnitId, bool)>,
    /// The enemy units on the board: position, health in tenths and whether
    /// the unit is in the indirect group.
    enemy: Vec<(Pos, f32, bool)>,
    ready: u32,
    day: u64,
}

impl Policy2Context {
    pub(super) const fn new() -> Self {
        Self {
            built: false,
            own: Vec::new(),
            enemy: Vec::new(),
            ready: 0,
            day: 0,
        }
    }

    pub(super) fn clear(&mut self) {
        self.built = false;
    }

    pub(super) fn prepare(&mut self, state: &State, seat: PlayerIdx) {
        if self.built {
            return;
        }
        self.built = true;
        self.own.clear();
        self.enemy.clear();
        self.ready = 0;
        self.day = state.turn.day;
        for unit in state.units.iter() {
            let Location::Board { position } = unit.location else {
                continue;
            };
            if unit.owner == seat {
                let ready = unit.action == UnitAction::Ready;
                self.ready += u32::from(ready);
                self.own.push((position, unit.id, ready));
            } else if crate::threat::hostile(state, seat, unit.owner) {
                self.enemy.push((
                    position,
                    f32::from(unit.hp) / 10.0,
                    MoveGroup::of(unit.kind) == MoveGroup::Indirect,
                ));
            }
        }
    }
}

/// Whether the policy plays an order of this kind, so that the order is one
/// candidate of the second model.
pub(super) const fn is_candidate(kind: OrderKind) -> bool {
    matches!(
        kind,
        OrderKind::Wait
            | OrderKind::Capture
            | OrderKind::Attack(_)
            | OrderKind::Load
            | OrderKind::Join
            | OrderKind::Supply
    )
}

/// The turn features of a decision of `unit` with `count` orders.
fn turn_features(
    context: &Policy2Context,
    log: &TurnLog,
    unit: &Unit,
    count: usize,
) -> [f32; TURN_FEATURES.len()] {
    let mut d = [0.0_f32; TURN_FEATURES.len()];
    d[0] = log.len() as f32;
    for entry in log.entries() {
        d[1 + entry.class.index()] += 1.0;
        d[5 + MoveGroup::of(entry.kind) as usize] += 1.0;
    }
    match log.entries().last() {
        None => d[9] = 1.0,
        Some(last) => {
            d[10 + last.class.index()] = 1.0;
            d[14 + MoveGroup::of(last.kind) as usize] = 1.0;
            d[18] = f32::from(last.kind == unit.kind);
        }
    }
    d[19] = context.day as f32;
    d[20] = count as f32;
    d[21] = context.ready as f32;
    d[22] = context.own.iter().filter(|(_, _, ready)| !ready).count() as f32;
    d[23] = context.own.len() as f32;
    d[24] = context.enemy.len() as f32;
    d
}

/// The features of the orders of one unit. `orders` are the candidate orders of
/// the unit, in the order of the legal orders, and `best` is their highest
/// greedy score. The features go to `out`, one entry for each order.
pub(super) fn order_features(
    context: &Policy2Context,
    log: &TurnLog,
    board: &Board<'_>,
    unit: &Unit,
    best: f64,
    orders: &[Candidate],
    out: &mut Vec<Policy2Features>,
) {
    out.clear();
    let count = orders.len();
    let Location::Board { position: origin } = unit.location else {
        return;
    };
    if count == 0 {
        return;
    }
    let state = board.state;
    let dimensions = state.board.dimensions();
    let turn = turn_features(context, log, unit, count);
    let last = log.last_destination();
    let group = MoveGroup::of(unit.kind) as usize;
    for entry in orders {
        let order = entry.order;
        let mut x = [0.0_f32; POLICY2_FEATURE_COUNT];
        x[..MOVE_FEATURE_COUNT].copy_from_slice(&entry.features(best));
        if let Some(destination) = dimensions.position_of(order.destination()) {
            let l = &mut x[LOCAL_START..GROUP_START];
            l[0] = manhattan(origin, destination) as f32;
            for (position, id, ready) in &context.own {
                if *id == unit.id {
                    continue;
                }
                let d = manhattan(*position, destination);
                l[1] += f32::from(d <= 1);
                l[2] += f32::from(d <= 2);
                l[3] += f32::from(d <= 3);
                l[4] += f32::from(d <= 2 && !ready);
                l[5] += f32::from(d <= 2 && *ready);
            }
            for (position, hp, indirect) in &context.enemy {
                let d = manhattan(*position, destination);
                l[6] += f32::from(d <= 1);
                l[7] += f32::from(d <= 2);
                l[8] += f32::from(d <= 3);
                l[9] += f32::from(d <= 5);
                if d <= 3 {
                    l[10] += hp;
                }
                if d <= 6 && *indirect {
                    l[11] += 1.0;
                }
                if d <= 1 && log.attacked(*position) {
                    l[14] += 1.0;
                }
            }
            l[12] = last.map_or(FAR as f32, |last| {
                manhattan(last, destination).min(FAR) as f32
            });
            if let OrderKind::Attack(cell) = order.kind()
                && let Some(target) = dimensions.position_of(cell)
            {
                l[13] = f32::from(log.attacked(target));
            }
            if let Some(tile) = state.board.get(destination) {
                match tile.owner {
                    awvm::semantic::TileOwner::Owned(owner)
                        if crate::threat::hostile(state, board.seat, owner) =>
                    {
                        l[15] = 1.0;
                    }
                    awvm::semantic::TileOwner::Neutral => l[16] = 1.0,
                    _ => {}
                }
            }
            l[17] = orders
                .iter()
                .filter(|other| other.order.destination() == order.destination())
                .count() as f32;
        }
        x[GROUP_START + group] = 1.0;
        x[TURN_START..].copy_from_slice(&turn);
        out.push(x);
    }
    compare_orders(out);
    // The rank of the greedy score, highest first; a tie keeps the order of
    // the legal orders.
    let mut ranked: Vec<usize> = (0..count).collect();
    ranked.sort_by(|left, right| {
        out[*right][0]
            .partial_cmp(&out[*left][0])
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let at = RELATIVE_START + 3 * RELATIVE.len();
    let log_count = (count as f64).ln() as f32;
    for (rank, index) in ranked.into_iter().enumerate() {
        let x = &mut out[index];
        x[at] = rank as f32;
        x[at + 1] = (rank as f64 / count as f64) as f32;
        x[at + 2] = log_count;
    }
}

/// Set the difference of 16 move features to the highest, the lowest and the
/// mean value of the orders, in single precision as the fit computed it.
fn compare_orders(rows: &mut [Policy2Features]) {
    for (slot, index) in RELATIVE.iter().enumerate() {
        let column = RELATIVE_START + 3 * slot;
        let mut high = f32::NEG_INFINITY;
        let mut low = f32::INFINITY;
        let mut sum = 0.0_f64;
        for x in rows.iter() {
            let value = x[*index];
            high = high.max(value);
            low = low.min(value);
            sum += f64::from(value);
        }
        let mean = (sum / rows.len() as f64) as f32;
        for x in rows.iter_mut() {
            let value = x[*index];
            x[column] = value - high;
            x[column + 1] = value - low;
            x[column + 2] = value - mean;
        }
    }
}

/// The fields and move feature blocks of one unit for the next-unit model.
/// `best` is the highest greedy score of `orders`. The comparisons with the
/// other units and the turn features are set by [`finish_unit_rows`].
pub(super) fn unit_row(
    context: &Policy2Context,
    log: &TurnLog,
    unit: &Unit,
    basis: &UnitBasis,
    best: f64,
    orders: &[Candidate],
) -> UnitFeatures {
    let origin = basis.origin;
    let mut row = [0.0_f32; UNIT_FEATURE_COUNT];
    row[MoveGroup::of(unit.kind) as usize] = 1.0;
    row[4] = f32::from(unit.hp) / 10.0;
    let base = UNIT_BLOCKS;
    let mut worst = f64::INFINITY;
    let mut stay = None;
    let mut high = [f32::NEG_INFINITY; MOVE_FEATURE_COUNT];
    for entry in orders {
        for (slot, value) in high.iter_mut().zip(entry.moves.iter()) {
            *slot = if *value > *slot { *value } else { *slot };
        }
        worst = worst.min(entry.total);
        if entry.order.kind() == OrderKind::Wait && entry.order.destination() == basis.origin_cell {
            stay = Some(entry);
        }
    }
    row[5] = best as f32;
    row[6] = orders.len() as f32;
    let (max_block, rest) = row[base..].split_at_mut(MOVE_FEATURE_COUNT);
    let (best_block, rest) = rest.split_at_mut(MOVE_FEATURE_COUNT);
    // The inverse hyperbolic sine is monotone, so the highest feature is that
    // of the highest value. The highest gap to the best score is that of the
    // lowest score.
    let highest = |value: fn(&AsinhInputs) -> f64| {
        orders
            .iter()
            .map(|entry| value(&entry.asinh))
            .fold(f64::NEG_INFINITY, f64::max)
    };
    let asinh_high = AsinhInputs {
        pull_gain: highest(|values| values.pull_gain),
        threat_reduction: highest(|values| values.threat_reduction),
    };
    set_score_features(best, worst, asinh_high, &mut high);
    let gap = high[GREEDY_GAP];
    set_score_features(best, best, asinh_high, &mut high);
    high[GREEDY_GAP] = gap;
    max_block.copy_from_slice(&high);
    if let Some(entry) = orders.iter().find(|entry| entry.total == best) {
        best_block.copy_from_slice(&entry.features(best));
    }
    if let Some(entry) = stay {
        rest[..MOVE_FEATURE_COUNT].copy_from_slice(&entry.features(best));
        row[11] = 1.0;
    }
    row[7] = context
        .own
        .iter()
        .filter(|(position, id, _)| *id != unit.id && manhattan(*position, origin) <= 2)
        .count() as f32;
    let mut nearest = FAR;
    for (position, _, _) in &context.enemy {
        let d = manhattan(*position, origin);
        row[8] += f32::from(d <= 3);
        row[9] += f32::from(d <= 6);
        nearest = nearest.min(d);
        if d <= 1 && log.attacked(*position) {
            row[13] += 1.0;
        }
    }
    row[12] = nearest as f32;
    row[10] = log
        .last_destination()
        .map_or(FAR as f32, |last| manhattan(last, origin).min(FAR) as f32);
    row
}

impl Candidate {
    /// The move features. `best` is the highest greedy score of the unit.
    fn features(&self, best: f64) -> MoveValues {
        let mut features = self.moves;
        set_score_features(best, self.total, self.asinh, &mut features);
        features
    }
}

/// Set the comparisons of each unit with the other units of the decision,
/// and the turn features. `rows` are the units in the order of the legal
/// orders.
pub(super) fn finish_unit_rows(context: &Policy2Context, log: &TurnLog, rows: &mut [UnitFeatures]) {
    let count = rows.len();
    if count == 0 {
        return;
    }
    let units = count as f32;
    let high = rows
        .iter()
        .map(|row| row[5])
        .fold(f32::NEG_INFINITY, f32::max);
    let mut ranked: Vec<usize> = (0..count).collect();
    ranked.sort_by(|left, right| {
        rows[*right][5]
            .partial_cmp(&rows[*left][5])
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut ranks = vec![0.0_f32; count];
    for (rank, index) in ranked.into_iter().enumerate() {
        ranks[index] = rank as f32;
    }
    let mut highs = [f32::NEG_INFINITY; UNIT_RELATIVE_MAX.len()];
    for row in rows.iter() {
        for (slot, index) in highs.iter_mut().zip(UNIT_RELATIVE_MAX) {
            *slot = slot.max(row[UNIT_BLOCKS + index]);
        }
    }
    // The turn features; the order count and the kind of the acting unit
    // are not read.
    let mut turn = [0.0_f32; TURN_FEATURES.len()];
    turn[0] = log.len() as f32;
    for entry in log.entries() {
        turn[1 + entry.class.index()] += 1.0;
        turn[5 + MoveGroup::of(entry.kind) as usize] += 1.0;
    }
    match log.entries().last() {
        None => turn[9] = 1.0,
        Some(last) => {
            turn[10 + last.class.index()] = 1.0;
            turn[14 + MoveGroup::of(last.kind) as usize] = 1.0;
        }
    }
    turn[19] = context.day as f32;
    turn[21] = context.ready as f32;
    turn[22] = context.own.iter().filter(|(_, _, ready)| !ready).count() as f32;
    turn[23] = context.own.len() as f32;
    turn[24] = context.enemy.len() as f32;
    for (position, row) in rows.iter_mut().enumerate() {
        let at = UNIT_RELATIVE_START;
        row[at] = row[5] - high;
        row[at + 1] = ranks[position];
        row[at + 2] = ranks[position] / units;
        row[at + 3] = position as f32;
        row[at + 4] = position as f32 / units;
        row[at + 5] = units.ln();
        for (slot, index) in UNIT_RELATIVE_MAX.iter().enumerate() {
            row[at + 6 + slot] = row[UNIT_BLOCKS + index] - highs[slot];
        }
        for (slot, index) in UNIT_TURN.iter().enumerate() {
            row[UNIT_TURN_START + slot] = turn[*index];
        }
    }
}

/// A sum of regression trees, as LightGBM fits it.
///
/// A split sends a value that is at most its threshold to the left. The
/// features are single precision, as in the fit. LightGBM compares them in
/// double precision with a double threshold; for a single precision value
/// `x`, `f64(x) <= t` holds exactly when `x` is at most the largest single
/// precision value at or below `t`, so the trees keep that value and compare
/// in single precision with the same result.
///
/// The policy finds the best row with the [`Forest`] of the ensemble. The
/// exact scores decide between rows that are very close.
#[derive(Clone, Debug, PartialEq)]
struct TreeEnsemble {
    features: usize,
    trees: Vec<Tree>,
    nodes: Vec<Node>,
    leaves: Vec<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Tree {
    /// The first node and the first leaf of the tree.
    nodes: u32,
    leaves: u32,
    /// The root: a node of the tree, or the complement of a leaf of the
    /// tree for a tree with no split.
    root: i16,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Node {
    threshold: f32,
    feature: u16,
    /// A node of the tree, or the complement of a leaf of the tree.
    left: i16,
    right: i16,
}

/// The largest single precision value at or below `value`.
fn floor_f32(value: f64) -> f32 {
    let mut out = value as f32;
    if f64::from(out) > value {
        out = out.next_down();
    }
    out
}

impl TreeEnsemble {
    /// Build the trees from the roots, nodes and leaves of a model file,
    /// whose children are indices into all nodes and all leaves.
    fn new(
        features: usize,
        roots: &[i32],
        nodes: &[(u16, f64, i32, i32)],
        leaves: &[f64],
    ) -> Result<Self, String> {
        let mut out = Self {
            features,
            trees: Vec::with_capacity(roots.len()),
            nodes: Vec::with_capacity(nodes.len()),
            leaves: Vec::with_capacity(leaves.len()),
        };
        for root in roots {
            let tree = Tree {
                nodes: out.nodes.len() as u32,
                leaves: out.leaves.len() as u32,
                root: 0,
            };
            let root = out.copy(&tree, *root, nodes, leaves, 0)?;
            out.trees.push(Tree { root, ..tree });
        }
        Ok(out)
    }

    /// The trees as complete trees of one depth, for [`Forest::new`]. A leaf
    /// above the last level is a node that always goes left, down to a leaf
    /// with its value.
    fn forest(&self) -> Result<Forest, String> {
        let inner = (1 << Forest::DEPTH) - 1;
        let mut nodes = vec![(0, f32::INFINITY); inner * self.trees.len()];
        let mut leaves = vec![0.0; (inner + 1) * self.trees.len()];
        for ((tree, nodes), leaves) in self
            .trees
            .iter()
            .zip(nodes.chunks_exact_mut(inner))
            .zip(leaves.chunks_exact_mut(inner + 1))
        {
            // The place of each node and leaf in level order.
            let mut open = vec![(tree.root, 0)];
            while let Some((at, slot)) = open.pop() {
                if at >= 0 {
                    let node = &self.nodes[tree.nodes as usize + at as usize];
                    let place = nodes.get_mut(slot).ok_or("a model tree is too deep")?;
                    *place = (node.feature, node.threshold);
                    open.push((node.left, 2 * slot + 1));
                    open.push((node.right, 2 * slot + 2));
                } else if slot < inner {
                    open.push((at, 2 * slot + 1));
                } else {
                    leaves[slot - inner] = self.leaves[tree.leaves as usize + !at as usize];
                }
            }
        }
        Forest::new(self.features, &nodes, &leaves)
    }

    /// Copy the subtree at `at` (a global node, or the complement of a
    /// global leaf) into `tree`, and return its index in the tree.
    fn copy(
        &mut self,
        tree: &Tree,
        at: i32,
        nodes: &[(u16, f64, i32, i32)],
        leaves: &[f64],
        depth: usize,
    ) -> Result<i16, String> {
        if depth > 64 {
            return Err("a tree is too deep".into());
        }
        let local = |count: usize, start: u32| {
            i16::try_from(count - start as usize).map_err(|_| "a tree is too large".to_owned())
        };
        if at < 0 {
            let leaf = *leaves
                .get(!at as usize)
                .ok_or("a tree refers to a missing leaf")?;
            let index = local(self.leaves.len(), tree.leaves)?;
            self.leaves.push(leaf);
            return Ok(!index);
        }
        let (feature, threshold, left, right) = *nodes
            .get(at as usize)
            .ok_or("a tree refers to a missing node")?;
        if usize::from(feature) >= self.features {
            return Err("a tree refers to a missing feature".into());
        }
        let index = local(self.nodes.len(), tree.nodes)?;
        self.nodes.push(Node {
            threshold: floor_f32(threshold),
            feature,
            left: 0,
            right: 0,
        });
        let left = self.copy(tree, left, nodes, leaves, depth + 1)?;
        let right = self.copy(tree, right, nodes, leaves, depth + 1)?;
        let node = &mut self.nodes[tree.nodes as usize + index as usize];
        node.left = left;
        node.right = right;
        Ok(index)
    }

    #[inline]
    fn leaf(&self, tree: &Tree, x: &[f32]) -> f64 {
        let nodes = &self.nodes[tree.nodes as usize..];
        let mut at = tree.root;
        while at >= 0 {
            let node = &nodes[at as usize];
            at = if x[usize::from(node.feature)] <= node.threshold {
                node.left
            } else {
                node.right
            };
        }
        self.leaves[tree.leaves as usize + !at as usize]
    }

    /// The raw score of one row.
    fn score(&self, x: &[f32]) -> f64 {
        debug_assert_eq!(x.len(), self.features);
        self.trees.iter().map(|tree| self.leaf(tree, x)).sum()
    }
}

/// A reader of the little-endian model files.
struct Reader<'a> {
    bytes: &'a [u8],
}

impl Reader<'_> {
    fn take(&mut self, count: usize) -> Result<&[u8], String> {
        if self.bytes.len() < count {
            return Err("the model file ends early".into());
        }
        let (head, rest) = self.bytes.split_at(count);
        self.bytes = rest;
        Ok(head)
    }

    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }

    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn i32(&mut self) -> Result<i32, String> {
        Ok(i32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn f64(&mut self) -> Result<f64, String> {
        let value = f64::from_le_bytes(self.take(8)?.try_into().unwrap());
        if value.is_finite() {
            Ok(value)
        } else {
            Err("a model value is not finite".into())
        }
    }

    /// A count of items of at least `size` bytes each. A count that the
    /// rest of the file cannot hold is an error, so that a damaged file does
    /// not ask for a large allocation.
    fn count(&mut self, size: usize) -> Result<usize, String> {
        let count = self.u32()? as usize;
        if count.saturating_mul(size) > self.bytes.len() {
            return Err("the model file ends early".into());
        }
        Ok(count)
    }
}

/// A fitted model file: the feature names and the trees.
///
/// The layout, all little-endian: the magic `AWT1`; the feature count and
/// each name (a `u16` length and UTF-8); the extra value count and each
/// value (`f64`), which the models do not read; the tree count and the root
/// of each tree (`i32`); the node count and each node (feature `u16`,
/// threshold `f64`, left `i32`, right `i32`); the leaf count and each leaf
/// value (`f64`). A child or root that is negative is the complement of a
/// leaf index.
struct ModelFile {
    trees: TreeEnsemble,
}

impl ModelFile {
    fn parse(bytes: &[u8], expected: &[String]) -> Result<Self, String> {
        let mut reader = Reader { bytes };
        if reader.take(4)? != b"AWT1" {
            return Err("not a tree model file".into());
        }
        let count = reader.count(2)?;
        let mut names = Vec::with_capacity(count);
        for _ in 0..count {
            let length = usize::from(reader.u16()?);
            let name = std::str::from_utf8(reader.take(length)?)
                .map_err(|error| error.to_string())?
                .to_owned();
            names.push(name);
        }
        if names != expected {
            return Err("the model features are not the features of this policy".into());
        }
        for _ in 0..reader.count(8)? {
            reader.f64()?;
        }
        let roots = (0..reader.count(4)?)
            .map(|_| reader.i32())
            .collect::<Result<Vec<_>, _>>()?;
        // A node is a feature (2 bytes), a threshold (8) and two children (4
        // each).
        let node_count = reader.count(18)?;
        let mut nodes = Vec::with_capacity(node_count);
        for _ in 0..node_count {
            let feature = reader.u16()?;
            let threshold = reader.f64()?;
            let left = reader.i32()?;
            let right = reader.i32()?;
            nodes.push((feature, threshold, left, right));
        }
        let leaves = (0..reader.count(8)?)
            .map(|_| reader.f64())
            .collect::<Result<Vec<_>, _>>()?;
        if !reader.bytes.is_empty() {
            return Err("the model file has trailing bytes".into());
        }
        let trees = TreeEnsemble::new(count, &roots, &nodes, &leaves)?;
        Ok(Self { trees })
    }
}

/// A fitted model over rows of `N` features. The utility of a row is its tree
/// score, the log-odds of the human choice.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct TreeModel<const N: usize> {
    trees: TreeEnsemble,
    forest: Forest,
}

/// The second move model: trees over [`policy2_feature_names`].
pub(super) type Move2Model = TreeModel<POLICY2_FEATURE_COUNT>;

/// The next-unit model: trees over [`unit_feature_names`].
pub(super) type UnitModel = TreeModel<UNIT_FEATURE_COUNT>;

impl Move2Model {
    fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        Self::new(ModelFile::parse(bytes, &policy2_feature_names())?.trees)
    }
}

impl UnitModel {
    fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        Self::new(ModelFile::parse(bytes, &unit_feature_names())?.trees)
    }
}

impl<const N: usize> TreeModel<N> {
    fn new(trees: TreeEnsemble) -> Result<Self, String> {
        let forest = trees.forest()?;
        Ok(Self { trees, forest })
    }

    /// The first row with the highest utility, with `noise` added to each.
    pub(super) fn best(
        &self,
        rows: &[[f32; N]],
        noise: Option<impl Fn(usize) -> f64>,
        buffers: &mut ForestBuffers,
    ) -> Option<usize> {
        self.forest
            .best(rows, |row| self.trees.score(row), noise, buffers)
    }
}

macro_rules! asset {
    ($name:literal) => {
        concat!("../../../../assets/ai-diagnostics/move-policy2/", $name)
    };
}

/// A model file, or nothing in a build that seats no planner.
macro_rules! model_file {
    ($name:literal) => {
        if cfg!(feature = "tree-models") {
            include_bytes!(asset!($name)).as_slice()
        } else {
            &[]
        }
    };
}

/// The tree model for games without fog.
pub(super) fn tree_model() -> &'static Move2Model {
    static MODEL: LazyLock<Move2Model> = LazyLock::new(|| {
        Move2Model::from_bytes(model_file!("move2-nofog.awt")).expect("the move2 model is valid")
    });
    &MODEL
}

/// The tree model for games with fog.
pub(super) fn fog_tree_model() -> &'static Move2Model {
    static MODEL: LazyLock<Move2Model> = LazyLock::new(|| {
        Move2Model::from_bytes(model_file!("move2-fog.awt")).expect("the fog move2 model is valid")
    });
    &MODEL
}

/// The next-unit model for games without fog.
pub(super) fn unit_model() -> &'static UnitModel {
    static MODEL: LazyLock<UnitModel> = LazyLock::new(|| {
        UnitModel::from_bytes(model_file!("unit2-nofog.awt")).expect("the next-unit model is valid")
    });
    &MODEL
}

/// The next-unit model for games with fog.
pub(super) fn fog_unit_model() -> &'static UnitModel {
    static MODEL: LazyLock<UnitModel> = LazyLock::new(|| {
        UnitModel::from_bytes(model_file!("unit2-fog.awt"))
            .expect("the fog next-unit model is valid")
    });
    &MODEL
}

const _: () = assert!(POLICY2_FEATURE_COUNT == 148);
const _: () = assert!(UNIT_FEATURE_COUNT == 14 + 150 + 12 + 23);

/// One candidate order of a unit with the features of the second model.
#[derive(Clone, Debug, PartialEq)]
pub struct Move2Candidate {
    pub order: Order,
    pub unit: UnitId,
    pub features: Policy2Features,
}

/// The features of the second model in one position: the candidate orders
/// of each unit, and the next-unit features of each unit with a candidate
/// order, in the order of the legal orders.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Policy2Outputs {
    pub orders: Vec<Move2Candidate>,
    pub units: Vec<(UnitId, UnitFeatures)>,
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::agent::Agent;
    use crate::agents::GreedyAgent;
    use crate::board::amber_valley;
    use crate::rng::Rng;
    use awvm::semantic::{AwbwVisibility, Match, observe};
    use awvm::session::Session;

    /// The rows and raw LightGBM scores of a fixture that the fit wrote
    /// (`policy2/fit.py --fixture`).
    fn fixture(name: &str) -> (usize, Vec<f32>, Vec<f64>) {
        let path = format!(
            "{}/../../assets/ai-diagnostics/move-policy2/fixtures/{name}",
            env!("CARGO_MANIFEST_DIR")
        );
        let bytes = std::fs::read(&path).expect("the fixture is present");
        let rows = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
        let columns = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let mut at = 8;
        let x = (0..rows * columns)
            .map(|_| {
                let value = f32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
                at += 4;
                value
            })
            .collect();
        let raw = (0..rows)
            .map(|_| {
                let value = f64::from_le_bytes(bytes[at..at + 8].try_into().unwrap());
                at += 8;
                value
            })
            .collect();
        assert_eq!(at, bytes.len());
        (columns, x, raw)
    }

    fn assert_scores(trees: &TreeEnsemble, name: &str) {
        let (columns, x, raw) = fixture(name);
        assert!(raw.len() >= 50, "{name} has enough rows");
        for (row, expected) in x.chunks(columns).zip(&raw) {
            let score = trees.score(row);
            assert!(
                (score - expected).abs() <= 1e-9 * expected.abs().max(1.0),
                "{name}: {score} against LightGBM {expected}"
            );
        }
    }

    /// The Rust trees give the raw scores of LightGBM on held-out rows.
    #[test]
    fn the_trees_score_as_lightgbm() {
        assert_scores(&tree_model().trees, "move2-nofog.rows");
        assert_scores(&fog_tree_model().trees, "move2-fog.rows");
        assert_scores(&unit_model().trees, "unit2-nofog.rows");
        assert_scores(&fog_unit_model().trees, "unit2-fog.rows");
    }

    const NO_NOISE: Option<fn(usize) -> f64> = None;

    /// The model takes the first row with the highest exact score. The rows are
    /// fixture rows with some values replaced by a threshold of the model or a
    /// value next to it, so that many splits are decided by the smallest margin.
    /// A batch has up to 80 rows that share most features, with repeated rows
    /// (ties), and keeps the buffers of the batch before, also of another model.
    /// The second choice of a batch comes from memory.
    fn assert_best_rows<const N: usize>(
        model: &TreeModel<N>,
        name: &str,
        seed: u64,
        buffers: &mut ForestBuffers,
    ) {
        let (columns, x, _) = fixture(name);
        assert_eq!(columns, N);
        let base = x.as_chunks::<N>().0;
        let mut thresholds = vec![Vec::new(); N];
        for node in &model.trees.nodes {
            thresholds[usize::from(node.feature)].push(node.threshold);
        }
        let mut rng = Rng::from_seed(seed);
        let mut ties = 0;
        for _ in 0..400 {
            let mut rows = vec![base[rng.below(base.len() as u64) as usize]];
            for _ in 0..rng.below(80) {
                let mut row = rows[rng.below(rows.len() as u64) as usize];
                for _ in 0..rng.below(20) {
                    let feature = rng.below(N as u64) as usize;
                    let near = &thresholds[feature];
                    if near.is_empty() {
                        continue;
                    }
                    let threshold = near[rng.below(near.len() as u64) as usize];
                    row[feature] = match rng.below(3) {
                        0 => threshold.next_down(),
                        1 => threshold,
                        _ => threshold.next_up(),
                    };
                }
                rows.push(row);
            }
            let scores: Vec<f64> = rows.iter().map(|row| model.trees.score(row)).collect();
            let high = scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            let expected = scores.iter().position(|score| *score == high);
            ties += usize::from(scores.iter().filter(|score| **score == high).count() > 1);
            for choice in ["first", "second"] {
                let best = model.best(&rows, NO_NOISE, buffers);
                assert_eq!(best, expected, "{name}, {choice}");
            }
            // This noise leaves differences that fixed point cannot tell apart.
            let noise = |row: usize| (row * 7 % 11) as f64 * 1e-9 - scores[row];
            let sums: Vec<f64> = (0..rows.len())
                .map(|row| scores[row] + noise(row))
                .collect();
            let high = sums.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            let expected = sums.iter().position(|sum| *sum == high);
            assert_eq!(model.best(&rows, Some(noise), buffers), expected, "{name}");
        }
        assert!(ties > 10, "{name}: only {ties} ties");
    }

    #[test]
    fn the_best_row_has_the_highest_score() {
        let buffers = &mut ForestBuffers::new();
        assert_best_rows(tree_model(), "move2-nofog.rows", 1, buffers);
        assert_best_rows(unit_model(), "unit2-nofog.rows", 3, buffers);
        assert_best_rows(fog_tree_model(), "move2-fog.rows", 2, buffers);
        assert_best_rows(fog_unit_model(), "unit2-fog.rows", 4, buffers);
    }

    /// In fixed point, 1.4 units round to 1 and 1.2 units to 2, so the exact sums
    /// must decide. The two models have the same rows and share the memory.
    #[test]
    fn rows_that_are_very_close_compare_by_their_exact_scores() {
        let buffers = &mut ForestBuffers::new();
        let nodes = [(0, 0.5, !0, !1), (0, 0.5, !2, !3)];
        for (leaves, best) in [([0.6, 1.4, 0.6, 0.0], 1), ([1.4, 0.6, 0.0, 0.6], 0)] {
            let leaves = leaves.map(|value| value * 2.0_f64.powi(-29));
            let trees = TreeEnsemble::new(1, &[0, 1], &nodes, &leaves).expect("two trees");
            let model = TreeModel::<1>::new(trees).expect("a model");
            let chosen = model.best(&[[0.0], [1.0]], NO_NOISE, buffers);
            assert_eq!(chosen, Some(best));
        }
    }

    #[test]
    fn a_bad_model_file_is_refused() {
        Move2Model::from_bytes(b"AWT0").unwrap_err();
        UnitModel::from_bytes(include_bytes!(asset!("move2-nofog.awt"))).unwrap_err();
    }

    /// The bytes of a model file in the layout of [`ModelFile`].
    fn model_file(
        names: &[&str],
        roots: &[i32],
        nodes: &[(u16, f64, i32, i32)],
        leaves: &[f64],
    ) -> Vec<u8> {
        let mut out = b"AWT1".to_vec();
        out.extend((names.len() as u32).to_le_bytes());
        for name in names {
            out.extend((name.len() as u16).to_le_bytes());
            out.extend(name.as_bytes());
        }
        out.extend(1_u32.to_le_bytes());
        out.extend(0.5_f64.to_le_bytes());
        out.extend((roots.len() as u32).to_le_bytes());
        for root in roots {
            out.extend(root.to_le_bytes());
        }
        out.extend((nodes.len() as u32).to_le_bytes());
        for (feature, threshold, left, right) in nodes {
            out.extend(feature.to_le_bytes());
            out.extend(threshold.to_le_bytes());
            out.extend(left.to_le_bytes());
            out.extend(right.to_le_bytes());
        }
        out.extend((leaves.len() as u32).to_le_bytes());
        for leaf in leaves {
            out.extend(leaf.to_le_bytes());
        }
        out
    }

    /// A damaged model file gives an error, never a panic or a large
    /// allocation: every truncation, trailing bytes, a child, root or
    /// feature out of range, a node cycle and a huge count.
    #[test]
    fn a_damaged_model_file_is_refused() {
        let names = ["a", "b"];
        let expected: Vec<String> = names.iter().map(|name| (*name).to_owned()).collect();
        let parse = |bytes: &[u8]| ModelFile::parse(bytes, &expected).map(|file| file.trees);
        // Two trees: a split on feature 1 with two leaves, and a single leaf.
        let good = model_file(&names, &[0, !2], &[(1, 0.5, !0, !1)], &[1.0, 2.0, 3.0]);
        let trees = parse(&good).expect("the file is valid");
        assert_eq!(trees.score(&[0.0, 0.0]), 1.0 + 3.0);
        assert_eq!(trees.score(&[0.0, 1.0]), 2.0 + 3.0);
        for end in 0..good.len() {
            assert!(parse(&good[..end]).is_err(), "truncated at {end}");
        }
        let mut trailing = good.clone();
        trailing.push(0);
        assert!(parse(&trailing).is_err(), "trailing bytes");
        for (roots, nodes, what) in [
            (
                vec![0, !2],
                vec![(1, 0.5, 3, !1)],
                "a child node out of range",
            ),
            (
                vec![0, !2],
                vec![(1, 0.5, !0, !7)],
                "a child leaf out of range",
            ),
            (vec![4, !2], vec![(1, 0.5, !0, !1)], "a root out of range"),
            (
                vec![0, !2],
                vec![(2, 0.5, !0, !1)],
                "a feature out of range",
            ),
            (vec![0, !2], vec![(1, 0.5, 0, !1)], "a node cycle"),
        ] {
            let bytes = model_file(&names, &roots, &nodes, &[1.0, 2.0, 3.0]);
            assert!(parse(&bytes).is_err(), "{what}");
        }
        let mut huge = good.clone();
        huge[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(parse(&huge).is_err(), "a huge count");
    }

    /// Play a short game between two greedy agents that use the second
    /// model and keep their own turn so far. At each decision:
    ///
    /// - the turn so far of the agent is the log of the orders that it
    ///   played in this turn and the host accepted, which the test keeps;
    /// - the features that play calculated for every unit are the features
    ///   that the extractor reads for the same position and log, bit for bit.
    fn check_game(fog: bool, weights: crate::agents::Weights) -> usize {
        let mut agents = [
            GreedyAgent::with_generic_tactical_policy(1, weights),
            GreedyAgent::with_generic_tactical_policy(2, weights),
        ];
        let mut extractor = crate::profile::V8_GREEDY_CONFIG.build_greedy(9);
        let mut session = Session::new(amber_valley(fog, 1));
        let mut entropy = Rng::from_seed(3);
        let mut log = TurnLog::new();
        let mut turn = None;
        let mut compared = 0;
        let mut refused = 0;
        for _ in 0..600 {
            let state = session.state().clone();
            if !matches!(state.match_state, Match::Active { .. }) || state.turn.day > 6 {
                break;
            }
            let player = state.turn.active_player.clone();
            let key = (player.clone(), state.turn.day);
            if turn.as_ref() != Some(&key) {
                turn = Some(key);
                log.clear();
            }
            let seat = state.players.seat(&player).expect("seat").get();
            let view = observe(&AwbwVisibility, &state, &player).expect("observe");
            let agent = &mut agents[seat];
            agent.capture_policy2();
            let play = agent.act(&view, crate::agent::NodeBudget::ONE);
            let played = agent.take_policy2_capture().expect("captured");
            assert_eq!(agent.turn_log(), &log, "the agent keeps the turn so far");
            let (_, extracted) = extractor
                .policy2_candidates(&view, &log)
                .expect("candidates");
            for candidate in &played.orders {
                let found = extracted
                    .orders
                    .iter()
                    .find(|other| other.order == candidate.order && other.unit == candidate.unit)
                    .expect("the extractor has the order");
                assert!(
                    found
                        .features
                        .iter()
                        .zip(&candidate.features)
                        .all(|(a, b)| a.to_bits() == b.to_bits()),
                    "features of {:?}",
                    candidate.order
                );
                compared += 1;
            }
            if !played.units.is_empty() {
                assert_eq!(played.units, extracted.units, "next-unit features");
            }
            let command = match play {
                Some(play) => {
                    let entry = LogEntry::of_play(&state, &play);
                    // Refuse every seventh unit order the way the server does:
                    // no reject and no refresh, and the host asks again. The
                    // refused order must not join the turn so far.
                    if entry.is_some() && (compared + refused) % 7 == 3 {
                        refused += 1;
                        continue;
                    }
                    if let Some(entry) = entry {
                        log.push(entry);
                    }
                    play.command(&session).expect("command")
                }
                None => awvm::transition::Command::EndTurn {
                    player: player.clone(),
                },
            };
            let order = session.resolve(&command).expect("legal");
            session
                .apply(order, &mut entropy, &mut ())
                .expect("applies");
            // The host reports an accepted order that does not end the turn.
            let after = session.state();
            if matches!(after.match_state, Match::Active { .. })
                && after.turn.active_player == player
            {
                let view = observe(&AwbwVisibility, after, &player).expect("observe");
                agents[seat].refresh(&view);
            }
        }
        assert!(refused > 0, "the game has refused orders");
        compared
    }

    #[test]
    fn play_reads_the_features_that_the_extractor_writes() {
        let base = crate::profile::V8_GREEDY_CONFIG.weights;
        let weights = crate::agents::Weights {
            move2: true,
            ..base
        };
        assert!(check_game(false, weights) > 1_000);
        assert!(check_game(true, weights) > 1_000);
    }
}
