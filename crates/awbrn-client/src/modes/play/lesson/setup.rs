//! A lesson's position, from the setup a page writes by hand.

use awbrn_game::{GameSetup, MatchSeed, PlayerSetup};
use awbrn_map::{AwbrnMap, Pos, Tile, ValidatedMapDocument};
use awbrn_types::{Co, FactionCode, PlayerFaction};
use awvm::ruleset::profile;
use awvm::semantic::{Concealment, Location, State, Unit};
use serde::{Deserialize, Serialize};

use crate::loading::LiveMatchPlayer;

/// A position to open a lesson on. The map draws the ground, who owns what,
/// and the units; the rest says how the position differs from a fresh match.
/// The first army is the player's, and has the turn.
///
/// A unit's id is its place on the map, counted from 1, row by row.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonSetup {
    #[cfg_attr(target_family = "wasm", tsify(type = "unknown"))]
    pub map: ValidatedMapDocument,
    /// In turn order. An army's place here is its player id.
    pub armies: Vec<LessonArmy>,
    #[serde(default)]
    pub fog: bool,
    #[serde(default)]
    pub units: Vec<LessonUnit>,
    /// What is left of every pipe seam, where it is not whole.
    #[serde(default)]
    pub seam_hp: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonArmy {
    /// The army's code, as the map document names it.
    pub faction: String,
    #[cfg_attr(target_family = "wasm", tsify(type = "CommanderKind"))]
    pub co: Co,
    #[serde(default)]
    pub funds: u32,
    #[serde(default)]
    pub power_charge: u32,
    /// The powers used before, each of which raises the cost of a star.
    #[serde(default)]
    pub power_uses: u32,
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
}

/// A lesson's first position, and who plays it.
pub(super) struct Opening {
    pub state: State,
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
                team: None,
                starting_funds: army.funds,
                co: army.co,
                unit_bans: Vec::new(),
            })
            .collect(),
        fog_enabled: setup.fog,
        rng_seed: MatchSeed::from_u64(0),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    })
    .map_err(|error| error.to_string())?;

    let seats: Vec<_> = state.players.seats().map(|(seat, _)| seat).collect();
    for (seat, army) in seats.into_iter().zip(&setup.armies) {
        let player = state.player_mut(seat);
        // The first army's day-one income is paid by now.
        player.funds = u64::from(army.funds);
        for commander in &mut player.commanders {
            commander.power_charge = u64::from(army.power_charge);
            commander.power_uses = u64::from(army.power_uses);
        }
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
    for change in &setup.units {
        change_unit(state.units.iter_mut(), change)?;
    }
    if let Some(hp) = setup.seam_hp {
        for position in state.board.positions() {
            if state.board.destructible_hp(position).is_some() {
                state.board.set_destructible_hp(position, Some(hp.into()));
            }
        }
    }

    state.validate().map_err(|error| error.to_string())?;
    Ok(Opening {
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

fn change_unit<'a>(
    mut units: impl Iterator<Item = &'a mut Unit>,
    change: &LessonUnit,
) -> Result<(), String> {
    let at = Pos::from(change.at);
    let unit = units
        .find(|unit| unit.location == Location::Board { position: at })
        .ok_or_else(|| format!("the map has no unit at {}, {}", at.x, at.y))?;
    if change.hidden {
        if profile(unit.kind).concealment.is_none() {
            return Err(format!("the unit at {}, {} cannot hide", at.x, at.y));
        }
        unit.concealment = Concealment::Hidden;
    }
    unit.hp = change.hp.unwrap_or(unit.hp);
    unit.fuel = change.fuel.map_or(unit.fuel, u64::from);
    unit.ammo = change.ammo.map_or(unit.ammo, u64::from);
    Ok(())
}
