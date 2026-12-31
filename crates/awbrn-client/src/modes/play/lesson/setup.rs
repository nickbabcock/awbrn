//! A lesson's position, from the setup a page writes by hand.

use std::num::NonZeroU8;

use awbrn_game::{GameSetup, MatchSeed, PlayerSetup, semantic_player_id};
use awbrn_map::{AwbrnMap, Pos, Tile, ValidatedMapDocument};
use awbrn_types::{Co, FactionCode, PlayerFaction};
use awvm::commander::PowerLevel;
use awvm::ruleset::{UnitKind, profile};
use awvm::semantic::{
    CAPTURE_REQUIRED_POINTS, Concealment, Location, PlayerId, PowerState, State, Unit, UnitAction,
    UnitId, UnitStore, WeatherKind,
};
use serde::{Deserialize, Serialize};

use crate::loading::LiveMatchPlayer;
use crate::modes::planner::PlannerLuck;

/// A position to open a lesson on. The map draws the ground, who owns what,
/// and the units; the rest says how the position differs from a fresh match.
/// The first army has the turn.
///
/// A unit's id is its place on the map, counted from 1, row by row. Cargo is
/// counted on from there, as `units` lists it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonSetup {
    #[cfg_attr(target_family = "wasm", tsify(type = "unknown"))]
    pub map: ValidatedMapDocument,
    /// In turn order. An army's place here is its player id.
    pub armies: Vec<LessonArmy>,
    /// The player's place in `armies`: the first unless given.
    #[serde(default)]
    pub player: usize,
    #[serde(default)]
    pub fog: bool,
    #[serde(default)]
    pub weather: Option<WeatherKind>,
    /// Units nobody can build.
    #[serde(default)]
    pub unit_bans: Vec<UnitKind>,
    /// Units that need a Lab to build.
    #[serde(default)]
    pub lab_units: Vec<UnitKind>,
    #[serde(default)]
    pub units: Vec<LessonUnit>,
    #[serde(default)]
    pub captures: Vec<LessonCapture>,
    /// Where every luck roll lands in its range: average unless given.
    #[serde(default)]
    #[cfg_attr(
        target_family = "wasm",
        tsify(type = "\"low\" | \"average\" | \"high\"")
    )]
    pub luck: PlannerLuck,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonArmy {
    /// The army's code, as the map document names it.
    pub faction: String,
    #[cfg_attr(target_family = "wasm", tsify(type = "CommanderKind"))]
    pub co: Co,
    /// Armies with the same team are allies.
    #[serde(default)]
    #[cfg_attr(target_family = "wasm", tsify(type = "number"))]
    pub team: Option<NonZeroU8>,
    #[serde(default)]
    pub funds: u32,
    #[serde(default)]
    pub power_charge: u32,
    /// The powers used before, each of which raises the cost of a star.
    #[serde(default)]
    pub power_uses: u32,
    /// The power that is on.
    #[serde(default)]
    pub power_on: Option<PowerLevel>,
}

/// How the unit the map puts at `at` differs from a fresh one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonUnit {
    pub at: Tile,
    /// Exact, out of 100.
    #[serde(default)]
    pub hp: Option<u8>,
    #[serde(default)]
    pub fuel: Option<u32>,
    #[serde(default)]
    pub ammo: Option<u32>,
    /// Dived, or a stealth hidden.
    #[serde(default)]
    pub hidden: bool,
    /// It has acted this turn.
    #[serde(default)]
    pub acted: bool,
    #[serde(default)]
    pub cargo: Vec<LessonCargo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonCargo {
    pub unit: UnitKind,
    /// Exact, out of 100.
    #[serde(default)]
    pub hp: Option<u8>,
}

/// A property partly captured.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonCapture {
    pub at: Tile,
    /// What is left to capture, from 1 to 20.
    pub left: u8,
}

/// A lesson's first position, and who plays it.
pub(super) struct Opening {
    pub state: State,
    pub viewer: PlayerId,
    pub players: Vec<LiveMatchPlayer>,
}

pub(super) fn open(setup: &LessonSetup) -> Result<Opening, String> {
    let factions = factions(setup)?;
    let mut state = awbrn_game::state_from_setup(&GameSetup {
        map: AwbrnMap::from_map(setup.map.map()),
        players: setup
            .armies
            .iter()
            .zip(&factions)
            .map(|(army, &faction)| PlayerSetup {
                faction,
                team: army.team,
                starting_funds: army.funds,
                co: army.co,
                unit_bans: Vec::new(),
            })
            .collect(),
        fog_enabled: setup.fog,
        rng_seed: MatchSeed::from_u64(0),
        unit_bans: setup.unit_bans.clone(),
        lab_units: setup.lab_units.clone(),
    })
    .map_err(|error| error.to_string())?;

    state.weather.kind = setup.weather.unwrap_or(state.weather.kind);

    let seats: Vec<_> = state.players.seats().map(|(seat, _)| seat).collect();
    for (seat, army) in seats.into_iter().zip(&setup.armies) {
        let player = state.player_mut(seat);
        // The first army's day-one income is paid by now.
        player.funds = u64::from(army.funds);
        for commander in &mut player.commanders {
            commander.power_charge = u64::from(army.power_charge);
            commander.power_uses = u64::from(army.power_uses);
        }
        player.power_state = match army.power_on {
            None => PowerState::None,
            Some(PowerLevel::Cop) => PowerState::Cop { commander_slot: 0 },
            Some(PowerLevel::Scop) => PowerState::Scop { commander_slot: 0 },
        };
    }

    // A first turn repairs and supplies the first army's units.
    for unit in state.units.iter_mut() {
        let Location::Board { position } = unit.location else {
            continue;
        };
        if let Some(deployed) = setup.map.map().deployments().get(position) {
            unit.hp = deployed.hp.get() * 10;
        }
        unit.fuel = profile(unit.kind).max_fuel;
        unit.ammo = profile(unit.kind).max_ammo;
    }
    let mut units = state.units.as_slice().to_vec();
    for change in &setup.units {
        change_unit(&mut units, change)?;
    }
    state.next_unit_id = units.iter().map(|unit| unit.id.get() + 1).max();
    state.units = UnitStore::new(units).map_err(|error| error.to_string())?;

    for LessonCapture { at, left } in &setup.captures {
        let points = state
            .board
            .get_mut((*at).into())
            .and_then(|tile| tile.capture_points.as_mut())
            .filter(|_| (1..=CAPTURE_REQUIRED_POINTS).contains(left))
            .ok_or_else(|| format!("{}, {} has no {left} left to capture", at.x, at.y))?;
        *points = *left;
    }

    state.validate().map_err(|error| error.to_string())?;
    Ok(Opening {
        viewer: semantic_player_id(setup.player),
        players: factions
            .iter()
            .enumerate()
            .map(|(seat, faction)| LiveMatchPlayer {
                player_id: seat as u32,
                faction_id: faction.id(),
            })
            .collect(),
        state,
    })
}

fn factions(setup: &LessonSetup) -> Result<Vec<PlayerFaction>, String> {
    let mut factions = Vec::new();
    for army in &setup.armies {
        let faction = FactionCode::parse(&army.faction)
            .ok_or_else(|| format!("no army has the code \"{}\"", army.faction))?
            .faction();
        if factions.contains(&faction) {
            return Err(format!("two armies have the code \"{}\"", army.faction));
        }
        factions.push(faction);
    }
    if setup.player >= factions.len() {
        return Err(format!(
            "the player has army {}, and there are {}",
            setup.player,
            factions.len()
        ));
    }
    // The board would hand the holdings of an army nobody plays to another.
    if let Some(unplayed) = setup
        .map
        .map()
        .factions()
        .into_iter()
        .find(|faction| !factions.contains(faction))
    {
        return Err(format!(
            "the map has {}, and no army plays it",
            unplayed.name()
        ));
    }
    Ok(factions)
}

fn change_unit(units: &mut Vec<Unit>, change: &LessonUnit) -> Result<(), String> {
    let at = Pos::from(change.at);
    let mut next_id = units.iter().map(|unit| unit.id.get() + 1).max();
    let unit = units
        .iter_mut()
        .find(|unit| unit.location == Location::Board { position: at })
        .ok_or_else(|| format!("the map has no unit at {}, {}", at.x, at.y))?;
    if change.hidden {
        if profile(unit.kind).concealment.is_none() {
            return Err(format!("the unit at {}, {} cannot hide", at.x, at.y));
        }
        unit.concealment = Concealment::Hidden;
    }
    if change.acted {
        unit.action = UnitAction::Spent;
    }
    unit.hp = change.hp.unwrap_or(unit.hp);
    unit.fuel = change.fuel.map_or(unit.fuel, u64::from);
    unit.ammo = change.ammo.map_or(unit.ammo, u64::from);
    let transport = *unit;
    for (slot, cargo) in change.cargo.iter().enumerate() {
        let id = next_id.expect("the transport is a unit");
        next_id = Some(id + 1);
        units.push(Unit {
            id: UnitId::new(id),
            kind: cargo.unit,
            hp: cargo.hp.unwrap_or(100),
            fuel: profile(cargo.unit).max_fuel,
            ammo: profile(cargo.unit).max_ammo,
            action: UnitAction::Ready,
            concealment: Concealment::Exposed,
            location: Location::Cargo {
                transport: transport.id,
                slot,
            },
            ..transport
        });
    }
    Ok(())
}
