//! The features of the fronts, the races for property and the captures.

use awvm::ruleset::{self, FireMode, MovementClass, Terrain, TerrainTrait, UnitKind};
use awvm::semantic::{CAPTURE_REQUIRED_POINTS, CellIdx, Location, PlayerIdx, State, Tile, Unit};

use crate::distances::{Distances, FAR, class_of};
use crate::threat::ThreatMap;

/// The features of one side.
pub(super) const FRONTS: usize = 36;

/// The features of one side. Money is in units of 10,000 funds.
#[derive(Clone, Copy, Debug, Default)]
struct Front {
    /// What the rival can destroy in its next turn: for all units, the units
    /// that fall, their count, the largest loss of a unit, and the capturers.
    loss: f64,
    falling: f64,
    falling_count: f64,
    highest_loss: f64,
    capturer_loss: f64,
    /// What it can destroy in the turn after that.
    later_loss: f64,
    /// The army in each of these states.
    weak: f64,
    indirect: f64,
    aircraft: f64,
    ships: f64,
    /// Only of the kinds that the fit counted, which are not all with ammo.
    out_of_ammo: f64,
    /// Transports with cargo.
    loaded: f64,
    captures: Captures,
    decisive_captures: Captures,
    /// Units on a base of the rival, without capturers, and on their own.
    on_rival_base: f64,
    on_own_base: f64,
    /// The army near the decisive properties of its own side and the rival.
    at_own_decisive: f64,
    at_rival_decisive: f64,
    /// Whether the units stand where their own army is the stronger one.
    local_control: f64,
    /// How soon a decisive property of the rival can be captured, and reached
    /// by a unit that fights. One is at once.
    capture_closeness: f64,
    fighter_closeness: f64,
    /// The control of the own properties, and what the rival controls of them.
    control: f64,
    lost_control: f64,
    half_captured: f64,
    base_control: f64,
    bases: f64,
    neutral: Prospects,
    rival: Prospects,
    /// Neutral properties that this side can capture before the rival.
    first_captures: f64,
    decisive_control: f64,
}

/// The captures under way: their progress, those that end in the next turn, and
/// those of them whose unit survives until then.
#[derive(Clone, Copy, Debug, Default)]
struct Captures {
    progress: f64,
    ending: f64,
    safe: f64,
}

impl Captures {
    fn add(&mut self, other: Self, weigh: impl Fn(f64) -> f64) {
        self.progress += weigh(other.progress);
        self.ending += weigh(other.ending);
        self.safe += weigh(other.safe);
    }
}

/// The properties to capture, by how near a capturer is, and the same with the
/// control of the way.
#[derive(Clone, Copy, Debug, Default)]
struct Prospects {
    near: f64,
    held: f64,
}

impl Front {
    /// The values in the order of the fit.
    fn values(self) -> [f64; FRONTS] {
        let Self {
            loss,
            falling,
            falling_count,
            highest_loss,
            capturer_loss,
            later_loss,
            weak,
            indirect,
            aircraft,
            ships,
            out_of_ammo,
            loaded,
            captures,
            decisive_captures,
            on_rival_base,
            on_own_base,
            at_own_decisive,
            at_rival_decisive,
            local_control,
            capture_closeness,
            fighter_closeness,
            control,
            lost_control,
            half_captured,
            base_control,
            bases,
            neutral,
            rival,
            first_captures,
            decisive_control,
        } = self;
        [
            loss,
            falling,
            falling_count,
            later_loss,
            highest_loss,
            capturer_loss,
            weak,
            indirect,
            aircraft,
            ships,
            out_of_ammo,
            loaded,
            captures.progress,
            captures.ending,
            captures.safe,
            decisive_captures.progress,
            decisive_captures.ending,
            decisive_captures.safe,
            on_rival_base,
            on_own_base,
            at_own_decisive,
            at_rival_decisive,
            local_control,
            capture_closeness,
            fighter_closeness,
            control,
            lost_control,
            half_captured,
            base_control,
            bases,
            neutral.near,
            neutral.held,
            rival.near,
            rival.held,
            first_captures,
            decisive_control,
        ]
    }
}

/// A property and what both sides have near it.
struct Site {
    /// The side of the owner.
    owner: Option<usize>,
    base: bool,
    at: (u8, u8),
    points: u8,
    /// A headquarters, or a lab of a side without one.
    decisive: bool,
    worth: f64,
    /// The army in reach, falling with the turns of the way.
    army: [f64; 2],
    /// The turns of the nearest fighter, and to the end of the first capture.
    nearest: [f64; 2],
    captured: [f64; 2],
    capturer: [f64; 2],
}

/// A unit on the board.
struct Piece {
    kind: UnitKind,
    side: usize,
    at: (u8, u8),
    cell: CellIdx,
    /// The health as a share, and as the player sees it.
    hp: f64,
    shown: u8,
    worth: f64,
    fire: FireMode,
    /// The class of its routes ([`class_of`]).
    class: Option<usize>,
    no_ammo: bool,
    loaded: bool,
}

impl Piece {
    fn fights(&self) -> bool {
        self.fire != FireMode::None
    }
}

fn far(left: (u8, u8), right: (u8, u8)) -> f64 {
    f64::from(left.0.abs_diff(right.0)) + f64::from(left.1.abs_diff(right.1))
}

/// `count` as 0 or 1.
fn one(count: bool) -> f64 {
    f64::from(u8::from(count))
}

/// The front features of each of `seats`, with the threats to each.
pub(super) fn fronts(
    state: &State,
    seats: [PlayerIdx; 2],
    distances: &Distances,
    threats: [&ThreatMap; 2],
) -> [[f64; FRONTS]; 2] {
    let pieces = pieces(state, seats);
    let mut sites = sites(state, seats, distances.width);
    let mut out = [Front::default(); 2];
    for piece in &pieces {
        let front = &mut out[piece.side];
        let falls = add_unit(front, piece, threats[piece.side]);
        front.local_control += local_control(piece, &pieces);
        for (site, points) in sites.iter_mut().zip(&distances.points) {
            let points = piece
                .class
                .map(|class| points[class][usize::from(piece.cell.get())]);
            add_approach(front, site, piece, points, falls);
        }
    }
    for (side, front) in out.iter_mut().enumerate() {
        add_sites(front, &sites, side);
    }
    out.map(Front::values)
}

/// The units of `seats` on the board.
fn pieces(state: &State, seats: [PlayerIdx; 2]) -> Vec<Piece> {
    let dimensions = state.board.dimensions();
    let on_board = |unit: &Unit| {
        let Location::Board { position } = unit.location else {
            return None;
        };
        let profile = ruleset::profile(unit.kind);
        let hp = f64::from(unit.hp) / 100.0;
        Some(Piece {
            kind: unit.kind,
            side: seats.iter().position(|seat| *seat == unit.owner)?,
            at: (position.x, position.y),
            cell: dimensions.cell_index(position)?,
            hp,
            shown: unit.hp.div_ceil(10),
            worth: profile.cost as f64 / 10_000.0 * hp,
            fire: profile.fire_mode,
            class: class_of(profile.movement_class),
            no_ammo: unit.ammo == 0,
            loaded: state.units.iter().any(|cargo| {
                matches!(cargo.location, Location::Cargo { transport, .. } if transport == unit.id)
            }),
        })
    };
    state.units.iter().filter_map(on_board).collect()
}

/// The properties, in board order.
fn sites(state: &State, seats: [PlayerIdx; 2], width: usize) -> Vec<Site> {
    let properties = || {
        let tiles = state.board.tiles().enumerate();
        tiles.filter(|(_, tile)| ruleset::terrain_has(tile.terrain, TerrainTrait::Capturable))
    };
    let headquarters = seats.map(|seat| {
        properties().any(|(_, tile)| tile.terrain == Terrain::Hq && tile.owner.is_owned_by(seat))
    });
    let site = |(cell, tile): (usize, &Tile)| {
        let owner = seats.iter().position(|seat| tile.owner.is_owned_by(*seat));
        Site {
            owner,
            base: tile.terrain == Terrain::Base,
            at: ((cell % width) as u8, (cell / width) as u8),
            points: tile.capture_points.unwrap_or(CAPTURE_REQUIRED_POINTS),
            decisive: owner.is_some_and(|owner| {
                tile.terrain == Terrain::Hq
                    || (tile.terrain == Terrain::Lab && !headquarters[owner])
            }),
            worth: match tile.terrain {
                Terrain::Hq | Terrain::Lab => 0.0,
                Terrain::Base => 3.0,
                Terrain::Airport | Terrain::Port => 1.5,
                _ => 1.0,
            },
            army: [0.0; 2],
            nearest: [99.0; 2],
            captured: [99.0; 2],
            capturer: [0.0; 2],
        }
    };
    properties().map(site).collect()
}

/// Add the threats to a unit and its state. Returns whether it falls in the next
/// rival turn.
fn add_unit(front: &mut Front, piece: &Piece, threats: &ThreatMap) -> bool {
    let &Piece {
        kind,
        cell,
        hp,
        worth,
        ..
    } = piece;
    let profile = ruleset::profile(kind);
    let cost = profile.cost as f64 / 10_000.0;
    // As whole percents of the price.
    let share = |funds: f64| ((funds / profile.cost as f64 * 100.0).trunc() / 100.0).min(1.0);
    let now = share(threats.immediate(cell, kind));
    let later = share(threats.deferred(cell, kind));
    let falls = now >= hp;
    let loss = now.min(hp) * cost;
    front.loss += loss;
    front.falling += worth * one(falls);
    front.falling_count += one(falls) * 0.2;
    front.later_loss += later.min(hp) * cost;
    front.highest_loss = front.highest_loss.max(loss);
    if profile.can_capture {
        front.capturer_loss += now.min(hp) * 0.25;
    }
    if hp < 0.45 {
        front.weak += worth;
    }
    let indirect = piece.fire == FireMode::Indirect;
    if indirect {
        front.indirect += worth;
    }
    match profile.movement_class {
        MovementClass::Air => front.aircraft += worth,
        MovementClass::Sea | MovementClass::Lander => front.ships += worth,
        _ => {}
    }
    let needs_ammo = indirect
        || matches!(
            kind,
            UnitKind::MdTank
                | UnitKind::MegaTank
                | UnitKind::NeoTank
                | UnitKind::Tank
                | UnitKind::BCopter
                | UnitKind::AntiAir
        );
    if piece.no_ammo && needs_ammo {
        front.out_of_ammo += worth;
    }
    if piece.loaded {
        front.loaded += 0.5;
    }
    falls
}

/// The balance of the armies around a unit, times its worth.
fn local_control(piece: &Piece, pieces: &[Piece]) -> f64 {
    let mut near = [0.0; 2];
    for other in pieces.iter().filter(|other| other.fights()) {
        let reach = 1.0 + far(other.at, piece.at) / 3.0;
        near[other.side] += other.worth / (reach * reach);
    }
    let (own, rival) = (near[piece.side], near[1 - piece.side]);
    piece.worth * (own - rival) / (own + rival + 0.3)
}

/// Add a unit to what its side has near `site`, and to `front` what it does
/// there. `points` is the way for its class, or `None` for a straight one.
fn add_approach(
    front: &mut Front,
    site: &mut Site,
    piece: &Piece,
    points: Option<u8>,
    falls: bool,
) {
    let &Piece {
        side, hp, worth, ..
    } = piece;
    let profile = ruleset::profile(piece.kind);
    let own = site.owner == Some(side);
    let here = piece.at == site.at;
    let distance = points.map_or_else(|| far(site.at, piece.at), f64::from);
    let turns = distance / profile.movement as f64;
    if piece.fights() {
        site.army[side] += worth / ((1.0 + turns) * (1.0 + turns));
        site.nearest[side] = site.nearest[side].min(turns);
        if site.decisive && turns <= 2.0 {
            if own {
                front.at_own_decisive += worth;
            } else {
                front.at_rival_decisive += worth;
            }
        }
    }
    if here && own && site.base {
        front.on_own_base += 1.0 / 3.0;
    }
    if !profile.can_capture {
        if here && site.owner == Some(1 - side) && site.base {
            front.on_rival_base += 1.0;
        }
        return;
    }
    if distance < f64::from(FAR) {
        site.capturer[side] = site.capturer[side].max(hp / (1.0 + turns));
    }
    if own {
        return;
    }
    let left = if distance == 0.0 {
        site.points
    } else {
        CAPTURE_REQUIRED_POINTS
    };
    let captures = (f64::from(left) / f64::from(piece.shown.max(1))).ceil();
    site.captured[side] = site.captured[side].min(turns.ceil() + captures);
    if here && site.points < CAPTURE_REQUIRED_POINTS {
        let whole = f64::from(CAPTURE_REQUIRED_POINTS);
        let ending = one(site.points <= piece.shown);
        let capture = Captures {
            progress: (whole - f64::from(site.points)) / whole,
            ending,
            safe: ending * one(!falls),
        };
        let worth = site.worth;
        front.captures.add(capture, |value| value * worth / 3.0);
        if site.decisive {
            front.decisive_captures.add(capture, |value| value);
        }
    }
}

/// Add what `side` controls, and what it can capture.
fn add_sites(front: &mut Front, sites: &[Site], side: usize) {
    let (mut captured, mut reached) = (30.0, 30.0);
    for site in sites {
        let [own, rival] = [site.army[side], site.army[1 - side]];
        let control = (own - rival) / (own + rival + 0.3);
        let worth = site.worth;
        if site.owner == Some(side) {
            front.control += worth * control / 10.0;
            front.lost_control += worth * (-control).max(0.0) / 5.0;
            if site.points < CAPTURE_REQUIRED_POINTS {
                front.half_captured += worth / 3.0;
            }
            if site.base {
                front.base_control += control / 3.0;
                front.bases += 1.0 / 3.0;
            }
            continue;
        }
        let near = site.capturer[side];
        let prospects = if site.owner.is_none() {
            &mut front.neutral
        } else {
            &mut front.rival
        };
        prospects.near += worth * near / 5.0;
        prospects.held += worth * near * (1.0 + control) / 10.0;
        if site.owner.is_none() && site.captured[side] < site.captured[1 - side] {
            front.first_captures += worth / 5.0;
        }
        if site.decisive {
            captured = f64::min(captured, site.captured[side]);
            reached = f64::min(reached, site.nearest[side]);
            front.decisive_control += control;
        }
    }
    front.capture_closeness = 3.0 / (3.0 + captured);
    front.fighter_closeness = 1.0 / (1.0 + reached);
}
