//! A position value fitted to the results of self-play
//! (`awbrn-ai-diagnostics`, examples `selfplay` and `fit_value.py`).

use std::sync::OnceLock;

use awvm::commander::{PowerLevel, power_activation_cost};
use awvm::ruleset::{self, Terrain, TerrainTrait, UnitKind};
use awvm::semantic::{Location, PlayerIdx, PowerState, State, TileOwner};
use awvm::session::Session;

use crate::planner::reply_features;
use crate::replay_score::{Reading, ReplayReader};

mod fronts;
use fronts::{FRONTS, fronts};

const PROPERTIES: [Terrain; 7] = [
    Terrain::City,
    Terrain::Base,
    Terrain::Airport,
    Terrain::Port,
    Terrain::ComTower,
    Terrain::Lab,
    Terrain::Hq,
];

/// The features of one side: 15 values, the properties, and the health of
/// each unit kind.
const SIDE: usize = 15 + PROPERTIES.len() + UnitKind::COUNT;
const SHARED: usize = 12;
/// The first value of the front features of both sides.
const FRONT_START: usize = 2 * SIDE + SHARED;
/// The number of values of [`features`].
pub const FEATURES: usize = FRONT_START + 2 * FRONTS;

/// The features of the position from the view of the active seat, the mover.
///
/// The first block is the mover, the second the other seat, then come the
/// shared values and the front features of the mover and of the other seat. The
/// fit read them with the reader of
/// [`PlannerConfig::V10`](crate::planner::PlannerConfig::V10).
pub fn features(reader: &mut ReplayReader, session: &Session) -> Option<[f32; FEATURES]> {
    let state = session.state();
    let mover = state.players.seat(&state.turn.active_player)?;
    let other = state
        .players
        .seats()
        .map(|(seat, _)| seat)
        .find(|seat| *seat != mover)?;
    let Reading {
        sides,
        terms,
        value,
        distances,
        threats,
    } = reader.read(session, mover, other);
    let mut out = [0.0_f32; FEATURES];
    for (index, (seat, rival)) in [(mover, other), (other, mover)].into_iter().enumerate() {
        let side = &sides[index];
        let block = &mut out[index * SIDE..(index + 1) * SIDE];
        let [meter, cop, scop, active] = power(state, seat);
        let [
            headquarters,
            all_headquarters,
            rival_property,
            neutral_property,
        ] = nearest_capturers(state, seat, rival);
        for (slot, value) in block.iter_mut().zip([
            side.material / 10_000.0,
            side.income / 1_000.0,
            side.bank / 10_000.0,
            side.unit_count / 10.0,
            side.capture_progress,
            side.immediate_threat / 10_000.0,
            side.deferred_threat / 10_000.0,
            meter,
            cop,
            scop,
            active,
            headquarters,
            all_headquarters,
            rival_property,
            neutral_property,
        ]) {
            *slot = value as f32;
        }
        for tile in state
            .board
            .tiles()
            .filter(|tile| tile.owner.is_owned_by(seat))
        {
            if let Some(slot) = PROPERTIES.iter().position(|kind| *kind == tile.terrain) {
                block[15 + slot] += 0.25;
            }
        }
        for unit in state.units.iter().filter(|unit| unit.owner == seat) {
            block[15 + PROPERTIES.len() + unit.kind.index()] += f32::from(unit.hp) / 100.0;
        }
    }
    let neutral = |value| {
        state
            .board
            .tiles()
            .filter(|tile| {
                tile.owner == TileOwner::Neutral && ruleset::terrain_has(tile.terrain, value)
            })
            .count() as f64
    };
    let [unit_loss, destroyed, property_loss, headquarters_lost] = reply_features(session, other);
    for (slot, value) in out[2 * SIDE..].iter_mut().zip([
        value / 10_000.0,
        terms.front / 10_000.0,
        terms.capture / 10_000.0,
        terms.production / 10_000.0,
        unit_loss / 10_000.0,
        destroyed,
        (property_loss / 10_000.0).min(10.0),
        headquarters_lost,
        state.turn.day as f64 / 20.0,
        neutral(TerrainTrait::Income) / 10.0,
        state.board.dimensions().len() as f64 / 400.0,
        f64::from(state.turn.position as u32),
    ]) {
        *slot = value as f32;
    }
    let fronts = fronts(state, [mover, other], distances, threats);
    for (slot, value) in out[FRONT_START..].iter_mut().zip(fronts.as_flattened()) {
        *slot = *value as f32;
    }
    Some(out)
}

/// The power meter share, whether each power is available, and whether one
/// is active.
fn power(state: &State, seat: PlayerIdx) -> [f64; 4] {
    let player = state.player(seat);
    let Some(co) = player.commanders.iter().find(|co| co.active) else {
        return [0.0; 4];
    };
    let cost = |level| {
        power_activation_cost(co.id, level, co.power_uses)
            .ok()
            .flatten()
    };
    let (cop, scop) = (cost(PowerLevel::Cop), cost(PowerLevel::Scop));
    let full = scop.or(cop).unwrap_or(u64::MAX).max(1);
    let ready = |cost: Option<u64>| f64::from(cost.is_some_and(|cost| co.power_charge >= cost));
    [
        (co.power_charge as f64 / full as f64).min(1.0),
        ready(cop),
        ready(scop),
        f64::from(player.power_state != PowerState::None),
    ]
}

/// How close the capturers of `seat` are to the headquarters of `rival` and
/// to property: the closeness of the nearest one to the headquarters, the
/// sum for all, the sum for the nearest enemy property of each, and the sum
/// for the nearest neutral property of each. The closeness is `1 / (1 + d / 4)`
/// for the distance `d` in tiles.
fn nearest_capturers(state: &State, seat: PlayerIdx, rival: PlayerIdx) -> [f64; 4] {
    let mut headquarters = Vec::new();
    let mut enemy = Vec::new();
    let mut neutral = Vec::new();
    let dimensions = state.board.dimensions();
    for (index, tile) in state.board.tiles().enumerate() {
        if !ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable) {
            continue;
        }
        let width = usize::from(dimensions.width());
        let at = (index % width, index / width);
        if tile.owner.is_owned_by(rival) {
            enemy.push(at);
            if tile.terrain == Terrain::Hq {
                headquarters.push(at);
            }
        } else if tile.owner == TileOwner::Neutral {
            neutral.push(at);
        }
    }
    let mut out = [0.0; 4];
    for unit in state
        .units
        .iter()
        .filter(|unit| unit.owner == seat && ruleset::profile(unit.kind).can_capture)
    {
        let Location::Board { position } = unit.location else {
            continue;
        };
        let close = |targets: &[(usize, usize)]| {
            targets
                .iter()
                .map(|(x, y)| {
                    x.abs_diff(usize::from(position.x)) + y.abs_diff(usize::from(position.y))
                })
                .min()
                .map_or(0.0, |distance| 4.0 / (4.0 + distance as f64))
        };
        let head = close(&headquarters);
        out[0] = f64::max(out[0], head);
        out[1] += head / 4.0;
        out[2] += close(&enemy) / 4.0;
        out[3] += close(&neutral) / 4.0;
    }
    out
}

const HIDDEN: usize = 32;
/// The funds of one unit of the network output. It sets the weight of the
/// terms in funds that the race adds to a position value: the contest terms
/// and the penalty of a line.
pub(crate) const SCALE: f64 = 40_000.0;
/// The largest magnitude of a scaled input.
const CLIP: f32 = 6.0;

/// The chance to win of a value in funds, from -1 to 1. The fit uses `tanh` of
/// the network output. Play uses this curve near it, because the square root
/// is exact on every host and `tanh` is not.
pub(crate) fn chance(value: f64) -> f64 {
    let value = value / SCALE;
    value / (1.0 + value * value).sqrt()
}

/// Small networks over [`features`], averaged.
///
/// The networks use only additions, products and comparisons of `f32` in a
/// fixed order, so native and Wasm builds give the same value.
pub struct PositionValue {
    identifier: String,
    shift: Vec<f32>,
    scale: Vec<f32>,
    networks: Vec<Network>,
}

/// Where the planner takes its position value from.
#[derive(Clone, Copy, Debug)]
pub enum ValueModel {
    /// The model of play, `assets/ai-diagnostics/position-value/value.bin`.
    Fitted,
    /// A model of an experiment.
    Loaded(&'static PositionValue),
}

impl ValueModel {
    pub(crate) fn get(self) -> &'static PositionValue {
        static FITTED: OnceLock<PositionValue> = OnceLock::new();
        match self {
            Self::Fitted => FITTED.get_or_init(|| {
                PositionValue::from_bytes(include_bytes!(
                    "../../../assets/ai-diagnostics/position-value/value.bin"
                ))
                .expect("the position value is valid")
            }),
            Self::Loaded(value) => value,
        }
    }
}

impl PartialEq for ValueModel {
    fn eq(&self, other: &Self) -> bool {
        self.get().identifier == other.get().identifier
    }
}

impl serde::Serialize for ValueModel {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.get().identifier)
    }
}

struct Network {
    /// Rows of `HIDDEN` weights for each input, then the bias row.
    first: Vec<[f32; HIDDEN]>,
    second: Vec<[f32; HIDDEN]>,
    output: [f32; HIDDEN],
    direct: Vec<f32>,
    bias: f32,
}

impl PositionValue {
    /// Read the little-endian `f32` values that `fit_value.py` writes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        let (chunks, rest) = bytes.as_chunks::<4>();
        let mut values = chunks.iter().map(|chunk| f32::from_le_bytes(*chunk));
        let count = values.next().unwrap_or(0.0) as usize;
        let size = 1
            + 2 * FEATURES
            + count * ((FEATURES + 1) * HIDDEN + (HIDDEN + 1) * HIDDEN + HIDDEN + FEATURES + 1);
        if count == 0 || !rest.is_empty() || chunks.len() != size {
            return Err(format!(
                "a position value of {count} networks has {size} values, not {}",
                chunks.len()
            ));
        }
        let mut take = |count: usize| values.by_ref().take(count).collect::<Vec<f32>>();
        let rows = |values: Vec<f32>| values.as_chunks::<HIDDEN>().0.to_vec();
        let shift = take(FEATURES);
        let scale = take(FEATURES);
        let networks = (0..count)
            .map(|_| Network {
                first: rows(take((FEATURES + 1) * HIDDEN)),
                second: rows(take((HIDDEN + 1) * HIDDEN)),
                output: rows(take(HIDDEN))[0],
                direct: take(FEATURES),
                bias: take(1)[0],
            })
            .collect();
        Ok(Self {
            identifier: format!("{:016x}", crate::fingerprint::fnv1a(bytes)),
            shift,
            scale,
            networks,
        })
    }

    /// The value of an active duel for the mover, in funds.
    pub(crate) fn value(&self, reader: &mut ReplayReader, session: &Session) -> Option<f64> {
        features(reader, session).map(|features| self.score(&features))
    }

    fn score(&self, features: &[f32; FEATURES]) -> f64 {
        let mut inputs = [0.0_f32; FEATURES];
        for index in 0..SIDE {
            let (own, other) = (features[index], features[SIDE + index]);
            inputs[index] = own - other;
            inputs[SIDE + index] = own + other;
        }
        inputs[2 * SIDE..FRONT_START].copy_from_slice(&features[2 * SIDE..FRONT_START]);
        for index in FRONT_START..FRONT_START + FRONTS {
            let (own, other) = (features[index], features[FRONTS + index]);
            inputs[index] = own - other;
            inputs[FRONTS + index] = own + other;
        }
        for ((input, shift), scale) in inputs.iter_mut().zip(&self.shift).zip(&self.scale) {
            *input = ((*input - shift) * scale).clamp(-CLIP, CLIP);
        }
        let total: f64 = self
            .networks
            .iter()
            .map(|network| f64::from(network.score(&inputs)))
            .sum();
        SCALE * total / self.networks.len() as f64
    }
}

impl Network {
    fn score(&self, inputs: &[f32; FEATURES]) -> f32 {
        let hidden = layer(&self.first, inputs);
        let hidden = layer(&self.second, &hidden);
        let mut sum = self.bias;
        for (input, weight) in inputs.iter().zip(&self.direct) {
            sum += input * weight;
        }
        for (input, weight) in hidden.iter().zip(&self.output) {
            sum += input * weight;
        }
        sum
    }
}

fn layer(rows: &[[f32; HIDDEN]], inputs: &[f32]) -> [f32; HIDDEN] {
    let mut out = rows[inputs.len()];
    for (row, input) in rows.iter().zip(inputs) {
        for (out, weight) in out.iter_mut().zip(row) {
            *out += weight * input;
        }
    }
    out.map(|value| value.max(0.0))
}

impl std::fmt::Debug for PositionValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PositionValue({})", self.identifier)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planner::PlannerConfig;
    use awvm::semantic::{Pos, UnitId};

    /// `value.rows` has feature rows of the fit with the output of its own
    /// forward pass.
    #[test]
    fn the_network_scores_as_the_fit() {
        let bytes = include_bytes!("../../../assets/ai-diagnostics/position-value/value.rows");
        let values: Vec<f32> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|chunk| f32::from_le_bytes(*chunk))
            .collect();
        let (rows, rest) = values.as_chunks::<{ FEATURES + 1 }>();
        assert!(!rows.is_empty() && rest.is_empty());
        for row in rows {
            let (features, expected) = row.split_first_chunk::<FEATURES>().unwrap();
            let score = ValueModel::Fitted.get().score(features) / SCALE;
            assert!(
                (score - f64::from(expected[0])).abs() < 1e-4,
                "{score} is {}",
                expected[0]
            );
        }
    }

    /// The features of play are those of the fit. A change of them needs a new
    /// fit, so do not update the fingerprint alone. The position is edited so
    /// that no front or shared feature is zero for both seats.
    #[test]
    fn the_features_are_those_of_the_fit() {
        let mut state = crate::planner::tests::replay_fixture("amber-valley-day10");
        let board = |x, y| Location::Board {
            position: Pos { x, y },
        };
        let hold = Location::Cargo {
            transport: UnitId::new(45),
            slot: 0,
        };
        for (id, kind, location) in [
            (39, UnitKind::Infantry, board(5, 13)),
            (40, UnitKind::Tank, board(7, 3)),
            (41, UnitKind::Infantry, board(14, 6)),
            (42, UnitKind::Infantry, board(17, 15)),
            (44, UnitKind::Artillery, board(15, 8)),
            (45, UnitKind::Lander, board(11, 19)),
            (46, UnitKind::Infantry, hold),
        ] {
            let unit = state.units.get_mut(UnitId::new(id)).unwrap();
            (unit.kind, unit.location) = (kind, location);
        }
        state.units.get_mut(UnitId::new(40)).unwrap().ammo = 0;
        state.board.get_mut(Pos { x: 8, y: 18 }).unwrap().owner = TileOwner::Neutral;
        for (x, y) in [(5, 13), (7, 3), (14, 6)] {
            state.board.get_mut(Pos { x, y }).unwrap().capture_points = Some(8);
        }
        let row = features(&mut PlannerConfig::V10.reader(), &Session::new(state)).unwrap();
        let (shared, fronts) = row[2 * SIDE..].split_at(SHARED);
        assert!(!shared.contains(&0.0), "{shared:?}");
        let (own, rival) = fronts.split_at(FRONTS);
        let both: Vec<f32> = own
            .iter()
            .zip(rival)
            .map(|(a, b)| a.abs() + b.abs())
            .collect();
        assert!(!both.contains(&0.0), "{both:?}");
        let bytes = row.map(f32::to_le_bytes);
        let fingerprint = crate::fingerprint::fnv1a(bytes.as_flattened());
        assert_eq!(format!("{fingerprint:016x}"), "dbc4389610310fef");
    }
}
