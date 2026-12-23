//! Recorded-outcome playback for historical AWBW archives.
//!
//! AWBW stores graphical post-action facts, not the entropy tape or exact HP
//! remainders needed to reproduce an AWVM execution. This reducer therefore
//! copies those recorded facts into a presentation state and derives typed
//! transition events from the before/after difference. It never calls
//! `awvm::transition::execute`.

use std::collections::{HashMap, HashSet};

use awbrn_map::AwbwMapData;
use awbrn_types::{AwbwTerrain, UnitExt};
use awbw_replay::AwbwGamePlayerId;
use awbw_replay::AwbwReplay;
use indexmap::IndexMap;

use awbw_replay::turn_models::{
    Action, CombatUnit, Coordinate, EliminatedInfo, EndInfo, FireAction, GameOverAction, HpEffect,
    MoveAction, PowerAction, RepairedUnit, TargetedPlayer, UnitChange, UnitMap, UnitProperty,
    UpdatedInfo, WeatherCode,
};
use awvm::commander::{self, AreaStrikePolicy, PowerLevel};
use awvm::event::Event;
use awvm::ruleset::{
    AreaStrikeProfile, Domain, KnownReason, MISSILE_SILO_STRIKE, Terrain, UNIT_EXPLOSION,
    WeatherKind, profile,
};
use awvm::semantic::{
    AwbwVisibility, CAPTURE_REQUIRED_POINTS, Concealment, DrawReason, Location, Match,
    ObserveError, ObservedTransition, Outcome, Phase, Player, PlayerId, PlayerStatus, Pos,
    PowerState, Reason, ReasonId, Silo, State, StateInvariant, TeamId, TeamStatus, TileOwner, Unit,
    UnitAction, UnitId, VictoryReason, observe_transition,
};
use awvm::transition::remove_holdings;

use crate::targeting::{targeted_hidden, targeted_value, visible_unit};
use crate::{
    AdapterError, awbw_power_charge, initial_state, player_id, semantic_terrain, unit_id, unit_kind,
};
use awbw_replay::game_models::AwbwGame;

const RECORDED_REASON: &str = "recorded-awbw-outcome";

/// Stateful legacy-replay presentation adapter.
#[derive(Clone, Debug)]
pub struct RecordedAdapter {
    state: State,
}

impl RecordedAdapter {
    pub fn new(replay: &AwbwReplay, map: &AwbwMapData) -> Result<Self, RecordedAdapterError> {
        Ok(Self {
            state: initial_state(replay, map)?,
        })
    }

    pub fn from_state(state: State) -> Result<Self, RecordedAdapterError> {
        state.validate()?;
        Ok(Self { state })
    }

    pub const fn state(&self) -> &State {
        &self.state
    }

    /// Apply one authoritative recorded outcome.
    ///
    /// The returned value says "derived from this archive payload", not
    /// "accepted by AWVM execution".
    pub fn advance(&mut self, action: &Action) -> Result<RecordedTransition, RecordedAdapterError> {
        // The action is applied to a candidate rather than in place, so a
        // rejected payload cannot leave the adapter holding a half-applied
        // state: the candidate is simply dropped and `self` never moved.
        let mut next = self.state.clone();
        let mut strikes = Vec::new();
        let cause = apply_recorded(&mut next, action, &mut strikes)?;
        next.validate()?;
        let mut recorded_events = diff_events(
            &self.state,
            &next,
            &recorded_paths(action),
            recorded_join(action),
            cause,
        );
        recorded_events.extend(strikes);
        let post = next.clone();
        Ok(RecordedTransition {
            prior: std::mem::replace(&mut self.state, next),
            post,
            recorded_events,
        })
    }

    /// Begin the turn `game` is the archive's record of the start of, when
    /// the archive moved on to it without an `End` action, as it does when a
    /// player's clock runs out. `None` when the turn has already begun.
    ///
    /// The turn passes as an `End` passes it, and the incoming army's funds
    /// and units are what the record of its start says they were, so its
    /// income, repairs, supply and upkeep are in, as an `End` would have
    /// brought them. A player the record says is out, and no action took out,
    /// left with their clock.
    pub fn begin_turn(
        &mut self,
        game: &AwbwGame,
    ) -> Result<Option<RecordedTransition>, RecordedAdapterError> {
        if self.has_begun(game) {
            return Ok(None);
        }
        let mut next = self.state.clone();
        let cause = apply_turn_start(&mut next, game)?;
        next.validate()?;
        let recorded_events = diff_events(&self.state, &next, &HashMap::new(), None, cause);
        let post = next.clone();
        Ok(Some(RecordedTransition {
            prior: std::mem::replace(&mut self.state, next),
            post,
            recorded_events,
        }))
    }

    /// Whether the turn `game` records the start of is the one being played.
    fn has_begun(&self, game: &AwbwGame) -> bool {
        self.state.turn.active_player == player_id(AwbwGamePlayerId::new(game.turn))
    }

    /// Step as [`advance`](Self::advance) does, deriving no transition, for
    /// playback that shows the step to nobody.
    ///
    /// The action is applied in place, so an error can leave it half applied:
    /// the adapter must then be dropped or replaced.
    pub fn skip(&mut self, action: &Action) -> Result<(), RecordedAdapterError> {
        apply_recorded(&mut self.state, action, &mut Vec::new())?;
        self.state.validate()?;
        Ok(())
    }

    /// Begin a turn as [`begin_turn`](Self::begin_turn) does, deriving no
    /// transition. An error leaves the adapter as one of [`skip`](Self::skip)
    /// does.
    pub fn skip_turn_start(&mut self, game: &AwbwGame) -> Result<(), RecordedAdapterError> {
        if !self.has_begun(game) {
            apply_turn_start(&mut self.state, game)?;
            self.state.validate()?;
        }
        Ok(())
    }
}

/// Pass the turn to the army `game` records the start of, from that record,
/// and return why a player left with it, if one did.
fn apply_turn_start(
    state: &mut State,
    game: &AwbwGame,
) -> Result<Option<VictoryReason>, RecordedAdapterError> {
    let mut cause = None;
    for player in game.players.iter().filter(|player| player.eliminated) {
        if state
            .find_player(&player_id(player.id))
            .is_some_and(|player| player.status == PlayerStatus::Active)
        {
            retire_player(state, player.id, VictoryReason::Timeout)?;
            remove_army(state, player.id, None)?;
            cause = Some(VictoryReason::Timeout);
        }
    }
    let awbw_next = AwbwGamePlayerId::new(game.turn);
    let next = player_id(awbw_next);
    state.turn.day = u64::from(game.day);
    state.turn.active_player = next.clone();
    state.turn.position = state
        .turn
        .order
        .iter()
        .position(|player| *player == next)
        .ok_or(RecordedAdapterError::UnknownPlayer(awbw_next))?;
    state.weather.kind = crate::weather_kind(&game.weather_code)?;
    let recorded = game
        .players
        .iter()
        .find(|player| player.id == awbw_next)
        .ok_or(RecordedAdapterError::UnknownPlayer(awbw_next))?;
    let incoming = state
        .find_player_mut(&next)
        .ok_or(RecordedAdapterError::UnknownPlayer(awbw_next))?;
    incoming.power_state = PowerState::None;
    incoming.funds = u64::from(recorded.funds);
    let next_seat = state.player_index(&next);
    let units = game
        .units
        .iter()
        .map(|unit| (unit_id(unit.id), unit))
        .collect::<HashMap<_, _>>();
    let mut lost = Vec::new();
    for unit in &mut state.units {
        if Some(unit.owner) != next_seat {
            continue;
        }
        unit.action = unit.action.at_owner_turn_start();
        let Some(recorded) = units.get(&unit.id) else {
            // Gone at the start of its turn: out of fuel, it went down.
            lost.push(unit.id);
            continue;
        };
        // The record of a turn's start holds each unit's exact HP. Should it
        // not, the board keeps the HP an action last showed, unless the
        // shown HP changed.
        match crate::exact_hp(recorded) {
            Ok(hp) => unit.hp = hp,
            Err(_) => {
                let shown = (recorded.hit_points.ceil() as u8).clamp(1, 10);
                if unit.hp.div_ceil(10) != shown {
                    unit.hp = display_hp(shown);
                }
            }
        }
        unit.fuel = u64::from(recorded.fuel);
        unit.ammo = u64::from(recorded.ammo);
    }
    for id in lost {
        remove_unit(state, id)?;
    }
    Ok(cause)
}

/// A typed transition derived from recorded pre/post facts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordedTransition {
    prior: State,
    post: State,
    recorded_events: Vec<Event>,
}

impl RecordedTransition {
    pub const fn post_state(&self) -> &State {
        &self.post
    }

    /// The typed facts derived before visibility projection.
    pub fn recorded_events(&self) -> &[Event] {
        &self.recorded_events
    }

    /// Project the recorded transition through AWVM's normal visibility rules.
    pub fn observe(
        &self,
        recipient: &PlayerId,
    ) -> Result<ObservedTransition, RecordedAdapterError> {
        Ok(observe_transition(
            &AwbwVisibility,
            &self.prior,
            &self.post,
            &self.recorded_events,
            recipient,
        )?)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RecordedAdapterError {
    #[error(transparent)]
    InitialState(#[from] AdapterError),
    #[error("recorded action is missing {0}")]
    Missing(&'static str),
    #[error("recorded action names unknown unit {0}")]
    UnknownUnit(u32),
    // The id is unwrapped for the message only: the variant names AWBW's
    // player, and a bare integer would accept any count in its place.
    #[error("recorded action names unknown player {}", .0.as_u32())]
    UnknownPlayer(AwbwGamePlayerId),
    #[error("recorded coordinate ({x}, {y}) exceeds AWVM's coordinate domain")]
    Coordinate { x: u32, y: u32 },
    #[error("recorded coordinate {0} is outside the board")]
    OffBoard(Pos),
    #[error("recorded cargo operation has no free slot in transport {0}")]
    NoCargoSlot(u32),
    #[error("recorded state violates an AWVM invariant: {0}")]
    InvalidState(#[from] StateInvariant),
    #[error("recorded transition cannot be observed: {0}")]
    Observation(#[from] ObserveError),
}

/// Apply one action and retain any elimination cause for derived events. Each
/// area strike the action names goes in `strikes`: where one lands is on the
/// record, and no difference between two states would show it.
fn apply_recorded(
    state: &mut State,
    action: &Action,
    strikes: &mut Vec<Event>,
) -> Result<Option<VictoryReason>, RecordedAdapterError> {
    let mut cause = None;
    if let Some(movement) = action.move_action() {
        apply_move(
            state,
            movement,
            matches!(action, Action::Load { .. } | Action::Join { .. }),
        )?;
    }

    match action {
        Action::AttackSeam {
            attack_seam_action, ..
        } => {
            for combat in attack_seam_action.unit.values() {
                if let Some(unit) = combat.combat_info.get_value() {
                    apply_combat_unit(state, unit, combat_hp(unit), true)?;
                }
            }
            let position = pos(attack_seam_action.seam_x, attack_seam_action.seam_y)?;
            let tile = state
                .board
                .get_mut(position)
                .ok_or(RecordedAdapterError::OffBoard(position))?;
            let terrain_id = u8::try_from(attack_seam_action.buildings_terrain_id)
                .ok()
                .and_then(|value| AwbwTerrain::try_from(value).ok())
                .ok_or(RecordedAdapterError::Missing("supported seam terrain"))?;
            tile.terrain = semantic_terrain(terrain_id);
            let seam = tile.terrain == Terrain::PipeSeam;
            state.board.set_destructible_hp(
                position,
                seam.then(|| u64::try_from(attack_seam_action.buildings_hit_points).ok())
                    .flatten(),
            );
        }
        Action::Build { new_unit, .. } => apply_build(state, new_unit)?,
        Action::Capt {
            move_action,
            capture_action,
        } => {
            let position = pos(
                capture_action.building_info.buildings_x,
                capture_action.building_info.buildings_y,
            )?;
            let actor = move_action
                .as_ref()
                .and_then(visible_move_unit)
                .map(|unit| unit_id(unit.units_id))
                .or_else(|| unit_on_board(state, position));
            // A held tile names a seat, so the captor is resolved before the
            // board is borrowed mutably.
            let owner_seat = actor
                .and_then(|actor| state.units.get(actor))
                .map(|unit| unit.owner)
                .or_else(|| {
                    capture_action
                        .income
                        .as_ref()
                        .and_then(|income| income.values().next())
                        .and_then(|income| state.player_index(&player_id(income.player)))
                });
            let tile = state
                .board
                .get_mut(position)
                .ok_or(RecordedAdapterError::OffBoard(position))?;
            let remaining = capture_action.building_info.buildings_capture.clamp(0, 20) as u8;
            // AWBW counts down the points a capture still needs and writes the
            // full value again once the property changes hands. A capture that
            // ends the match writes zero instead: the counter it would reset
            // has no turn left to matter in. Both values mean captured.
            if remaining == 0 || remaining >= 20 {
                if let Some(seat) = owner_seat {
                    tile.owner = TileOwner::Owned(seat);
                }
                tile.capture_points = Some(CAPTURE_REQUIRED_POINTS);
            } else {
                tile.capture_points = Some(remaining);
            }
            if let Some(actor) = actor {
                spend(state, actor)?;
            }
            if let Some(eliminated) = &capture_action.eliminated {
                let reason = if eliminated.player_id.is_none() {
                    // A capture that ends the match but names no loser is the
                    // capture limit falling to the capturing player.
                    VictoryReason::CaptureLimit
                } else {
                    // The captured property names the checkpoint.
                    match state.board.get(position).map(|tile| tile.terrain) {
                        Some(Terrain::Hq) => VictoryReason::HqCapture,
                        Some(Terrain::Lab) => VictoryReason::LabCapture,
                        _ => {
                            return Err(RecordedAdapterError::Missing(
                                "a property that defeats its owner",
                            ));
                        }
                    }
                };
                cause = apply_elimination(state, eliminated, reason, Some(position))?;
            }
        }
        Action::End { updated_info } => apply_end_info(state, updated_info)?,
        Action::Fire { fire_action, .. } => {
            let mut seen = HashSet::new();
            for view in fire_action.combat_info_vision.values() {
                if let Some(attacker) = view.combat_info.attacker.get_value()
                    && seen.insert(attacker.units_id)
                {
                    apply_combat_unit(
                        state,
                        attacker,
                        visible_combat_hp(fire_action, attacker),
                        true,
                    )?;
                }
                if let Some(defender) = view.combat_info.defender.get_value()
                    && seen.insert(defender.units_id)
                {
                    apply_combat_unit(
                        state,
                        defender,
                        visible_combat_hp(fire_action, defender),
                        false,
                    )?;
                }
            }
            update_combat_charge(
                state,
                fire_action.cop_values.attacker.player_id,
                fire_action.cop_values.attacker.cop_value,
                fire_action.cop_values.attacker.tag_value,
            )?;
            update_combat_charge(
                state,
                fire_action.cop_values.defender.player_id,
                fire_action.cop_values.defender.cop_value,
                fire_action.cop_values.defender.tag_value,
            )?;
            if let Some(eliminated) = &fire_action.eliminated {
                cause = apply_elimination(state, eliminated, VictoryReason::Rout, None)?;
            }
        }
        Action::Join { join_action, .. } => {
            let survivor = visible_unit(&join_action.unit)
                .ok_or(RecordedAdapterError::Missing("join target"))?;
            update_from_property(state, survivor)?;
            let source = targeted_hidden(&join_action.join_id)
                .ok_or(RecordedAdapterError::Missing("joining unit"))?;
            remove_unit(state, UnitId::new(source))?;
            spend(state, unit_id(survivor.units_id))?;
            if let Some(funds) = targeted_value(&join_action.new_funds) {
                set_player_funds(state, join_action.player_id, *funds)?;
            }
        }
        Action::Launch { launch_action, .. } => {
            let silo = pos(launch_action.silo_x, launch_action.silo_y)?;
            state
                .board
                .get_mut(silo)
                .ok_or(RecordedAdapterError::OffBoard(silo))?
                .silo = Some(Silo::Spent);
            let center = pos(launch_action.target_x, launch_action.target_y)?;
            apply_area(state, MISSILE_SILO_STRIKE, center, launch_action.hp, None);
            strikes.push(area_strike(
                0,
                AreaStrikePolicy::UnitHp,
                center,
                MISSILE_SILO_STRIKE,
            ));
        }
        Action::Load { load_action, .. } => {
            let cargo = targeted_hidden(&load_action.loaded)
                .ok_or(RecordedAdapterError::Missing("loaded unit"))?;
            let transport = targeted_hidden(&load_action.transport)
                .ok_or(RecordedAdapterError::Missing("transport unit"))?;
            let transport = unit_id(transport);
            let transport_kind = state
                .units
                .get(transport)
                .ok_or(RecordedAdapterError::UnknownUnit(transport.get()))?
                .kind;
            let capacity = profile(transport_kind)
                .transport
                .ok_or(RecordedAdapterError::NoCargoSlot(transport.get()))?
                .capacity;
            let mut slot = (0..capacity).find(|slot| {
                !state.units.iter().any(|unit| {
                    unit.location
                        == (Location::Cargo {
                            transport,
                            slot: *slot,
                        })
                })
            });
            if slot.is_none() {
                // A recipient-targeted cargo row can remain stale after its
                // unit stopped being globally present. The successful Load is
                // authoritative evidence that the recorded slot was free.
                let stale = state.units.iter().find_map(|unit| match unit.location {
                    Location::Cargo {
                        transport: carrier,
                        slot,
                    } if carrier == transport => Some((unit.id, slot)),
                    _ => None,
                });
                if let Some((stale, freed)) = stale {
                    remove_unit(state, stale)?;
                    slot = Some(freed);
                }
            }
            let slot = slot.ok_or(RecordedAdapterError::NoCargoSlot(transport.get()))?;
            state
                .units
                .get_mut(unit_id(cargo))
                .ok_or(RecordedAdapterError::UnknownUnit(cargo.as_u32()))?
                .location = Location::Cargo { transport, slot };
        }
        Action::Move(_) => {}
        Action::Explode { explode_action, .. } => {
            let exploding = unit_id(explode_action.unit_id);
            let center = explode_action
                .vision
                .values()
                .find_map(|value| value.get_value())
                .map(|value| pos(value.x, value.y))
                .transpose()?
                .or_else(|| board_position(state, exploding));
            if let Some(center) = center {
                apply_area(
                    state,
                    UNIT_EXPLOSION,
                    center,
                    explode_action.hp,
                    Some(exploding),
                );
                strikes.push(area_strike(
                    0,
                    AreaStrikePolicy::UnitHp,
                    center,
                    UNIT_EXPLOSION,
                ));
            }
            remove_unit(state, exploding)?;
        }
        Action::Power(power_action) => apply_power(state, power_action, strikes)?,
        Action::Repair { repair_action, .. } => {
            let repairing = targeted_hidden(&repair_action.unit)
                .ok_or(RecordedAdapterError::Missing("repairing unit"))?;
            let mut repaired = targeted_value(&repair_action.repaired)
                .ok_or(RecordedAdapterError::Missing("repaired unit"))?;
            if repaired.units_hit_points.is_masked() {
                repaired = repair_action
                    .repaired
                    .values()
                    .find(|row| {
                        row.units_id == repaired.units_id && !row.units_hit_points.is_masked()
                    })
                    .unwrap_or(repaired);
            }
            apply_repaired(state, repaired)?;
            spend(state, UnitId::new(repairing))?;
            if let Some(funds) = targeted_hidden(&repair_action.funds) {
                let owner = state
                    .units
                    .get(UnitId::new(repairing))
                    .ok_or(RecordedAdapterError::UnknownUnit(repairing))?
                    .owner;
                state.player_mut(owner).funds = u64::from(funds);
            }
        }
        Action::Resign {
            resign_action,
            next_turn_action,
            game_over_action,
        } => {
            retire_player(state, resign_action.player_id, VictoryReason::Resignation)?;
            cause = Some(VictoryReason::Resignation);
            if game_over_action.is_none() {
                remove_army(state, resign_action.player_id, None)?;
            }
            if let Some(next) = next_turn_action {
                apply_end(state, &next.clone().into())?;
            }
            if let Some(game_over) = game_over_action {
                finish_match(state, game_over, VictoryReason::Resignation)?;
            }
        }
        Action::Supply { supply_action, .. } => {
            let supplying = targeted_hidden(&supply_action.unit)
                .ok_or(RecordedAdapterError::Missing("supplying unit"))?;
            for supplied in targeted_vec_union(&supply_action.supplied) {
                refill(state, unit_id(supplied))?;
            }
            spend(state, UnitId::new(supplying))?;
        }
        Action::Unload {
            unit, transport_id, ..
        } => {
            let cargo = visible_unit(unit).ok_or(RecordedAdapterError::Missing("unloaded unit"))?;
            let destination = property_pos(cargo)?;
            let cargo_id = unit_id(cargo.units_id);
            update_from_property(state, cargo)?;
            let cargo = state
                .units
                .get_mut(cargo_id)
                .ok_or(RecordedAdapterError::UnknownUnit(cargo_id.get()))?;
            cargo.location = Location::Board {
                position: destination,
            };
            cargo.action = UnitAction::Spent;
            let transport = unit_id(*transport_id);
            if !state.units.contains(transport) {
                return Err(RecordedAdapterError::UnknownUnit(transport.get()));
            }
            close_cargo_slots(state, transport);
        }
        Action::Delete { delete_action } => {
            let deleted = delete_action
                .unit_id
                .as_ref()
                .and_then(targeted_hidden)
                .ok_or(RecordedAdapterError::Missing("deleted unit"))?;
            remove_unit(state, unit_id(deleted))?;
        }
        Action::Hide { move_action } => {
            let unit = move_action
                .as_ref()
                .and_then(visible_move_unit)
                .ok_or(RecordedAdapterError::Missing("hidden unit"))?;
            state
                .units
                .get_mut(unit_id(unit.units_id))
                .ok_or(RecordedAdapterError::UnknownUnit(unit.units_id.as_u32()))?
                .concealment = Concealment::Hidden;
        }
        Action::Unhide { move_action } => {
            let unit = move_action
                .as_ref()
                .and_then(visible_move_unit)
                .ok_or(RecordedAdapterError::Missing("revealed unit"))?;
            state
                .units
                .get_mut(unit_id(unit.units_id))
                .ok_or(RecordedAdapterError::UnknownUnit(unit.units_id.as_u32()))?
                .concealment = Concealment::Exposed;
        }
        Action::Tag { updated_info } => {
            let active = state.turn.active_player.clone();
            let player = state
                .find_player_mut(&active)
                .ok_or(RecordedAdapterError::Missing("active tag player"))?;
            // AWBW tag switching ends the outgoing commander's active power
            // immediately, before the ordinary successor turn-start closure.
            player.power_state = PowerState::None;
            if player.commanders.len() >= 2 {
                for commander in &mut player.commanders {
                    commander.active = !commander.active;
                }
            }
            apply_end_info(state, updated_info)?;
        }
    }
    Ok(cause)
}

fn apply_move(
    state: &mut State,
    movement: &MoveAction,
    preserve_destination_occupant: bool,
) -> Result<(), RecordedAdapterError> {
    let Some((unit, x, y)) = complete_move_unit(movement) else {
        // A recipient-only fog view can disclose identity without coordinates.
        // The established replay reducer treats that Move payload as a no-op,
        // and only a payload without any moving unit at all is an error.
        return match visible_move_unit(movement) {
            Some(_) => Ok(()),
            None => Err(RecordedAdapterError::Missing("moving unit position")),
        };
    };
    let id = unit_id(unit.units_id);
    let hp = visible_unit_hp(&movement.unit, unit);
    let destination = pos(x, y)?;
    if !state.units.contains(id) {
        let owner = state
            .player_index(&player_id(unit.units_players_id))
            .ok_or(RecordedAdapterError::UnknownPlayer(unit.units_players_id))?;
        state.units.push(Unit {
            id,
            kind: unit_kind(unit.units_name),
            owner,
            hp: display_hp(
                hp.ok_or(RecordedAdapterError::Missing("moving unit hit points"))?
                    .max(1),
            ),
            fuel: u64::from(
                unit.units_fuel
                    .unwrap_or_else(|| unit_kind(unit.units_name).max_fuel()),
            ),
            ammo: u64::from(
                unit.units_ammo
                    .unwrap_or_else(|| unit_kind(unit.units_name).max_ammo()),
            ),
            action: UnitAction::Spent,
            concealment: if matches!(unit.units_sub_dive.as_str(), "D" | "Y") {
                Concealment::Hidden
            } else {
                Concealment::Exposed
            },
            location: Location::Board {
                position: destination,
            },
        });
        state.next_unit_id = Some(
            state
                .next_unit_id
                .unwrap_or_default()
                .max(id.get().saturating_add(1)),
        );
    }
    let prior = board_position(state, id);
    if !preserve_destination_occupant
        && let Some(occupant) = unit_on_board(state, destination)
        && occupant != id
    {
        remove_unit(state, occupant)?;
    }
    update_from_property(state, unit)?;
    let moving = state
        .units
        .get_mut(id)
        .ok_or(RecordedAdapterError::UnknownUnit(id.get()))?;
    if let Some(hp) = hp {
        moving.hp = display_hp(hp.max(1));
    }
    moving.location = Location::Board {
        position: destination,
    };
    moving.action = UnitAction::Spent;
    if prior.is_some_and(|origin| origin != destination)
        && let Some(tile) = prior.and_then(|position| state.board.get_mut(position))
        && tile.capture_points.is_some()
    {
        tile.capture_points = Some(CAPTURE_REQUIRED_POINTS);
    }
    Ok(())
}

/// Resolve HP separately so another recipient's row cannot replace coordinates
/// or other properties from the selected unit row. Masked HP conveys no value.
fn visible_unit_hp(units: &UnitMap, selected: &UnitProperty) -> Option<u8> {
    selected
        .units_hit_points
        .get_value()
        .or_else(|| {
            units
                .values()
                .filter_map(|row| row.get_value())
                .filter(|row| row.units_id == selected.units_id)
                .find_map(|row| row.units_hit_points.get_value())
        })
        .map(|hp| hp.value())
}

fn apply_build(state: &mut State, units: &UnitMap) -> Result<(), RecordedAdapterError> {
    let mut seen = HashSet::new();
    for unit in units.values().filter_map(|value| value.get_value()) {
        if !seen.insert(unit.units_id) || state.units.contains(unit_id(unit.units_id)) {
            continue;
        }
        let hp = visible_unit_hp(units, unit)
            .ok_or(RecordedAdapterError::Missing("built unit hit points"))?;
        let owner = player_id(unit.units_players_id);
        let player = state
            .find_player_mut(&owner)
            .ok_or(RecordedAdapterError::UnknownPlayer(unit.units_players_id))?;
        let cost = u64::from(
            unit.units_cost
                .unwrap_or_else(|| unit_kind(unit.units_name).base_cost()),
        );
        player.funds = player.funds.saturating_sub(cost);
        let position = property_pos(unit)?;
        let owner = state
            .player_index(&owner)
            .ok_or(RecordedAdapterError::UnknownPlayer(unit.units_players_id))?;
        state.units.push(Unit {
            id: unit_id(unit.units_id),
            kind: unit_kind(unit.units_name),
            owner,
            hp: display_hp(hp),
            fuel: u64::from(
                unit.units_fuel
                    .unwrap_or_else(|| unit_kind(unit.units_name).max_fuel()),
            ),
            ammo: u64::from(
                unit.units_ammo
                    .unwrap_or_else(|| unit_kind(unit.units_name).max_ammo()),
            ),
            action: UnitAction::Spent,
            concealment: if matches!(unit.units_sub_dive.as_str(), "D" | "Y") {
                Concealment::Hidden
            } else {
                Concealment::Exposed
            },
            location: Location::Board { position },
        });
        state.next_unit_id = Some(
            state
                .next_unit_id
                .unwrap_or_default()
                .max(unit.units_id.as_u32().saturating_add(1)),
        );
    }
    Ok(())
}

fn combat_hp(unit: &CombatUnit) -> Option<u8> {
    unit.units_hit_points
        .as_ref()
        .and_then(|hp| hp.get_value())
        .map(|hp| hp.value())
}

/// Borrow only HP from another view of the same combat unit, preserving the
/// selected row's ammo and other properties even when its HP is masked.
fn visible_combat_hp(fire: &FireAction, selected: &CombatUnit) -> Option<u8> {
    combat_hp(selected).or_else(|| {
        fire.combat_info_vision
            .values()
            .flat_map(|view| {
                [
                    view.combat_info.attacker.get_value(),
                    view.combat_info.defender.get_value(),
                ]
                .into_iter()
                .flatten()
            })
            .filter(|unit| unit.units_id == selected.units_id)
            .find_map(combat_hp)
    })
}

fn apply_combat_unit(
    state: &mut State,
    recorded: &CombatUnit,
    hp: Option<u8>,
    spent: bool,
) -> Result<(), RecordedAdapterError> {
    let id = unit_id(recorded.units_id);
    if hp == Some(0) {
        remove_unit(state, id)?;
        return Ok(());
    }
    let Some(unit) = state.units.get_mut(id) else {
        // Recipient-targeted rows can repeat stale last-known units after a
        // globally visible outcome has already removed them.
        return Ok(());
    };
    unit.ammo = u64::from(recorded.units_ammo);
    if let Some(hp) = hp {
        unit.hp = display_hp(hp);
    }
    if spent {
        unit.action = UnitAction::Spent;
    }
    Ok(())
}

fn apply_power(
    state: &mut State,
    action: &PowerAction,
    strikes: &mut Vec<Event>,
) -> Result<(), RecordedAdapterError> {
    let owner = player_id(action.player_id);
    let player = state
        .find_player_mut(&owner)
        .ok_or(RecordedAdapterError::UnknownPlayer(action.player_id))?;
    let slot = player
        .commanders
        .iter()
        .position(|commander| commander.active)
        .ok_or(RecordedAdapterError::Missing("active commander"))?;
    let level = match action.co_power.as_str() {
        "Y" | "Power" => PowerLevel::Cop,
        "S" | "Super" => PowerLevel::Scop,
        _ => return Err(RecordedAdapterError::Missing("known power level")),
    };
    player.power_state = match level {
        PowerLevel::Cop => PowerState::Cop {
            commander_slot: slot as u8,
        },
        PowerLevel::Scop => PowerState::Scop {
            commander_slot: slot as u8,
        },
    };
    let commander = &mut player.commanders[slot];
    let commander_kind = commander.id;
    commander.power_charge = awbw_power_charge(action.players_cop);
    commander.power_uses = commander.power_uses.saturating_add(1);

    if let Some(weather) = &action.weather {
        state.weather.kind = weather_kind(weather.weather_code);
    }
    if let Some(changes) = &action.hp_change {
        if let Some(effect) = &changes.hp_gain {
            apply_hp_effect(state, effect);
        }
        if let Some(effect) = &changes.hp_loss {
            apply_hp_effect(state, effect);
        }
    }
    let mut replaced = HashSet::new();
    if let Some(groups) = &action.unit_replace {
        for change in groups
            .values()
            .filter_map(|group| group.units.as_ref())
            .flatten()
        {
            if replaced.insert(unit_id(change.units_id)) {
                apply_unit_change(state, change)?;
            }
        }
    }
    if let Some(strike) = commander::power_immobilizing_strike(commander_kind, level) {
        let centers = action
            .missile_coords
            .as_deref()
            .ok_or(RecordedAdapterError::Missing("immobilizing strike center"))?;
        apply_immobilizing_strike(state, &owner, strike, centers, &replaced)?;
    }
    if let Some((area, policies)) = commander::power_area_strikes(commander_kind, level) {
        for (index, center) in action.missile_coords.iter().flatten().enumerate() {
            // Each strike of a power is aimed by the next of its policies.
            let policy = policies
                .get(index)
                .copied()
                .unwrap_or(AreaStrikePolicy::UnitValue);
            let center = pos(center.x, center.y)?;
            strikes.push(area_strike(index, policy, center, area));
        }
    }
    // AWBW omits loaded units from Jess power recipient rows even though
    // Turbo Charge and Overdrive resupply their internal cargo state. The
    // updated fuel/ammo only becomes visible when that cargo is unloaded.
    if action.co_name.eq_ignore_ascii_case("jess")
        && matches!(action.power_name.as_str(), "Turbo Charge" | "Overdrive")
    {
        let owner_seat = state.player_index(&owner);
        for unit in &mut state.units {
            if Some(unit.owner) == owner_seat && matches!(unit.location, Location::Cargo { .. }) {
                let unit_profile = profile(unit.kind);
                unit.fuel = unit_profile.max_fuel;
                unit.ammo = unit_profile.max_ammo;
            }
        }
    }
    if let Some(groups) = &action.unit_add {
        let mut seen = HashSet::new();
        let spawned_hp = if action.co_name.eq_ignore_ascii_case("sensei") {
            90
        } else {
            100
        };
        for group in groups.values() {
            for spawned in &group.units {
                if !seen.insert(spawned.units_id) || state.units.contains(unit_id(spawned.units_id))
                {
                    continue;
                }
                let owner = state
                    .player_index(&player_id(group.player_id))
                    .ok_or(RecordedAdapterError::UnknownPlayer(group.player_id))?;
                state.units.push(Unit {
                    id: unit_id(spawned.units_id),
                    kind: unit_kind(group.unit_name),
                    owner,
                    hp: spawned_hp,
                    fuel: profile(unit_kind(group.unit_name)).max_fuel,
                    ammo: profile(unit_kind(group.unit_name)).max_ammo,
                    action: UnitAction::Ready,
                    concealment: Concealment::Exposed,
                    location: Location::Board {
                        position: pos(spawned.units_x, spawned.units_y)?,
                    },
                });
                state.next_unit_id = Some(
                    state
                        .next_unit_id
                        .unwrap_or_default()
                        .max(spawned.units_id.as_u32().saturating_add(1)),
                );
            }
        }
    }
    if let Some(groups) = &action.player_replace {
        for changes in groups.values() {
            for (target, change) in changes {
                let TargetedPlayer::Player(id) = target else {
                    continue;
                };
                let player = state
                    .find_player_mut(&player_id(*id))
                    .ok_or(RecordedAdapterError::UnknownPlayer(*id))?;
                if let Some(funds) = change.players_funds {
                    player.funds = u64::from(funds);
                }
                set_recorded_charge(player, change.players_co_power, change.tags_co_power);
            }
        }
    }
    Ok(())
}

/// Apply a turn end that either opens the successor's turn or ends the match.
///
/// AWBW ends a match at a turn boundary only at a day limit: it names winners
/// and losers, marks no player eliminated, and nulls every successor field.
fn apply_end_info(state: &mut State, updated: &EndInfo) -> Result<(), RecordedAdapterError> {
    match updated {
        EndInfo::NextTurn(next_turn) => apply_end(state, next_turn),
        EndInfo::GameOver(game_over) => finish_match(state, game_over, VictoryReason::DayLimit),
    }
}

/// Record an elimination that a command caused.
///
/// `semantics/elimination.md` freezes the board when the elimination ends the
/// match, so the loser keeps their units and properties. A match that goes on
/// loses the army instead: a capture gives the properties to the captor, and
/// a rout leaves them neutral. `captured` is the property that fell.
fn apply_elimination(
    state: &mut State,
    eliminated: &EliminatedInfo,
    reason: VictoryReason,
    captured: Option<Pos>,
) -> Result<Option<VictoryReason>, RecordedAdapterError> {
    if let Some(loser) = eliminated.player_id {
        retire_player(state, loser, reason)?;
    }
    match (&eliminated.game_over, eliminated.player_id) {
        (Some(game_over), _) => finish_match(state, game_over, reason)?,
        (None, Some(loser)) => remove_army(state, loser, captured)?,
        (None, None) => {
            return Err(RecordedAdapterError::Missing(
                "an eliminated player or a terminal record",
            ));
        }
    }
    Ok(eliminated.player_id.map(|_| reason))
}

/// Take a retired player's units off the board and dispose of their
/// properties, as a match that goes on without them does. The owner of
/// `captured` inherits the properties; without it they become neutral.
fn remove_army(
    state: &mut State,
    player: AwbwGamePlayerId,
    captured: Option<Pos>,
) -> Result<(), RecordedAdapterError> {
    let seat = state
        .player_index(&player_id(player))
        .ok_or(RecordedAdapterError::UnknownPlayer(player))?;
    let captor = captured.and_then(|position| state.board.get(position)?.owner.player());
    // The rules start a capture again when its property changes hands, but the
    // archive's next turn holds the progress another army had made.
    let captures = state
        .units
        .iter()
        .filter(|unit| unit.owner != seat && Some(unit.owner) != captor)
        .filter_map(|unit| {
            let Location::Board { position } = unit.location else {
                return None;
            };
            let tile = state.board.get(position)?;
            let points = tile.capture_points?;
            (tile.owner.is_owned_by(seat) && points < CAPTURE_REQUIRED_POINTS)
                .then_some((position, points))
        })
        .collect::<Vec<_>>();
    // The events are derived from the two states, as every action's are.
    remove_holdings(state, seat, captor, captured, &mut Vec::new());
    for (position, points) in captures {
        state.board.tile_mut(position).capture_points = Some(points);
    }
    Ok(())
}

/// Stop a player from participating, and eliminate a team that has nobody left.
fn retire_player(
    state: &mut State,
    player: AwbwGamePlayerId,
    cause: VictoryReason,
) -> Result<(), RecordedAdapterError> {
    let retired = state
        .find_player_mut(&player_id(player))
        .ok_or(RecordedAdapterError::UnknownPlayer(player))?;
    retired.status = match cause {
        VictoryReason::Resignation => PlayerStatus::Resigned,
        VictoryReason::Timeout => PlayerStatus::TimedOut,
        _ => PlayerStatus::Eliminated,
    };
    let team = retired.team.clone();
    if state
        .players
        .iter()
        .filter(|player| player.team == team)
        .all(|player| player.status != PlayerStatus::Active)
        && let Some(team) = state.teams.iter_mut().find(|entry| entry.id == team)
    {
        team.status = TeamStatus::Eliminated;
    }
    Ok(())
}

/// Close the match on AWBW's terminal record.
fn finish_match(
    state: &mut State,
    game_over: &GameOverAction,
    reason: VictoryReason,
) -> Result<(), RecordedAdapterError> {
    let outcome = match (&game_over.players_elim, reason) {
        // A day limit reports the losing players, and reports them in the one
        // field that agrees with the site. Everybody it does not name survives
        // the limit: one surviving team wins, and two or more draw.
        (Some(lost), VictoryReason::DayLimit) => {
            let mut surviving = surviving_teams(state, lost);
            if surviving.len() == 1 {
                Outcome::Victory {
                    winners: surviving,
                    reason,
                }
            } else {
                surviving.sort();
                Outcome::Draw {
                    teams: surviving,
                    reason: DrawReason::DayLimit,
                }
            }
        }
        _ => {
            let winners = teams_of(state, &game_over.winners);
            if winners.is_empty() {
                return Err(RecordedAdapterError::Missing("winning team"));
            }
            Outcome::Victory { winners, reason }
        }
    };
    state.turn.phase = Phase::Finished;
    state.match_state = Match::Finished { outcome };
    Ok(())
}

/// The teams that still play and that AWBW did not name as losing, in seat
/// order.
///
/// A player who left earlier is not surviving whatever AWBW writes about them,
/// so the status is filtered here as `semantics/turn.md` filters it when it
/// scores a day limit.
fn surviving_teams(state: &State, lost: &IndexMap<TargetedPlayer, bool>) -> Vec<TeamId> {
    let defeated = lost
        .iter()
        .filter(|(_, lost)| **lost)
        .filter_map(|(player, _)| match player {
            TargetedPlayer::Player(id) => Some(player_id(*id)),
            _ => None,
        })
        .collect::<HashSet<_>>();
    let mut teams = Vec::new();
    for player in state.players.iter() {
        if player.status == PlayerStatus::Active
            && !defeated.contains(player.id())
            && !teams.contains(&player.team)
        {
            teams.push(player.team.clone());
        }
    }
    teams
}

/// The distinct teams of `players`, in the order AWBW listed them.
fn teams_of(state: &State, players: &[AwbwGamePlayerId]) -> Vec<TeamId> {
    let mut teams = Vec::new();
    for player in players {
        if let Some(player) = state.find_player(&player_id(*player))
            && !teams.contains(&player.team)
        {
            teams.push(player.team.clone());
        }
    }
    teams
}

fn apply_end(state: &mut State, updated: &UpdatedInfo) -> Result<(), RecordedAdapterError> {
    let next = player_id(updated.next_player_id);
    state.turn.day = u64::from(updated.day);
    state.turn.active_player = next.clone();
    state.turn.position = state
        .turn
        .order
        .iter()
        .position(|player| *player == next)
        .ok_or(RecordedAdapterError::UnknownPlayer(updated.next_player_id))?;
    state.weather.kind = weather_kind(updated.next_weather);
    state
        .find_player_mut(&next)
        .ok_or(RecordedAdapterError::UnknownPlayer(updated.next_player_id))?
        .power_state = PowerState::None;
    let next_seat = state.player_index(&next);
    for unit in &mut state.units {
        if Some(unit.owner) == next_seat {
            unit.action = unit.action.at_owner_turn_start();
        }
    }
    if let Some(funds) = targeted_hidden(&updated.next_funds)
        && let Some(player) = state.find_player_mut(&next)
    {
        player.funds = u64::from(funds);
    }
    let resupplied = updated
        .supplied
        .as_ref()
        .map(targeted_vec_union)
        .unwrap_or_default()
        .into_iter()
        .map(unit_id)
        .collect::<HashSet<_>>();
    for id in &resupplied {
        refill(state, *id)?;
    }
    apply_recorded_upkeep(state, &next, &resupplied)?;
    if let Some(repaired) = &updated.repaired {
        for unit in targeted_vec_union(repaired) {
            apply_repaired(state, &unit)?;
        }
    }
    Ok(())
}

fn apply_recorded_upkeep(
    state: &mut State,
    incoming: &PlayerId,
    resupplied: &HashSet<UnitId>,
) -> Result<(), RecordedAdapterError> {
    if state.turn.day < 2 {
        return Ok(());
    }
    let incoming_seat = state.player_index(incoming);
    let upkeep = state
        .units
        .iter()
        .filter(|unit| {
            Some(unit.owner) == incoming_seat
                && !resupplied.contains(&unit.id)
                && matches!(profile(unit.kind).domain, Domain::Air | Domain::Sea)
        })
        .map(|unit| {
            let unit_profile = profile(unit.kind);
            let base = if unit.concealment == Concealment::Hidden {
                unit_profile
                    .fuel_per_turn
                    .hidden
                    .unwrap_or(unit_profile.fuel_per_turn.normal)
            } else {
                unit_profile.fuel_per_turn.normal
            };
            (
                unit.id,
                commander::effective_upkeep(state, unit, base, unit_profile.domain),
            )
        })
        .collect::<Vec<_>>();
    for (id, upkeep) in upkeep {
        if let Some(unit) = state.units.get_mut(id) {
            unit.fuel = unit.fuel.saturating_sub(upkeep);
        }
    }
    let crashed = state
        .units
        .iter()
        .filter(|unit| {
            Some(unit.owner) == incoming_seat
                && unit.fuel == 0
                && matches!(profile(unit.kind).domain, Domain::Air | Domain::Sea)
        })
        .map(|unit| unit.id)
        .collect::<Vec<_>>();
    for id in crashed {
        remove_unit(state, id)?;
    }
    Ok(())
}

fn apply_hp_effect(state: &mut State, effect: &HpEffect) {
    let owners = effect
        .players
        .iter()
        .filter_map(|id| state.player_index(&player_id(*id)))
        .collect::<HashSet<_>>();
    for unit in &mut state.units {
        if !owners.contains(&unit.owner) || !matches!(unit.location, Location::Board { .. }) {
            continue;
        }
        let visual = i32::from(unit.hp.div_ceil(10));
        unit.hp = display_hp((visual + effect.hp).clamp(1, 10) as u8);
        unit.fuel = ((unit.fuel as f64) * effect.units_fuel)
            .ceil()
            .clamp(0.0, profile(unit.kind).max_fuel as f64) as u64;
    }
}

fn apply_unit_change(state: &mut State, change: &UnitChange) -> Result<(), RecordedAdapterError> {
    let id = unit_id(change.units_id);
    let Some(unit) = state.units.get_mut(id) else {
        return Ok(());
    };
    if let Some(hp) = change
        .units_hit_points
        .as_ref()
        .and_then(|value| value.get_value())
    {
        unit.hp = display_hp(hp.value().max(1));
    }
    if let Some(ammo) = change.units_ammo {
        unit.ammo = u64::from(ammo);
    }
    if let Some(fuel) = change.units_fuel {
        unit.fuel = u64::from(fuel);
    }
    if let Some(moved) = change.units_moved {
        unit.action = if moved < 0 {
            UnitAction::Immobilized
        } else if moved == 0 {
            UnitAction::Ready
        } else {
            unit.action
        };
    }
    Ok(())
}

fn update_from_property(
    state: &mut State,
    recorded: &UnitProperty,
) -> Result<(), RecordedAdapterError> {
    let id = unit_id(recorded.units_id);
    let Some(unit) = state.units.get_mut(id) else {
        return Ok(());
    };
    if let Some(hp) = recorded.units_hit_points.get_value() {
        unit.hp = display_hp(hp.value().max(1));
    }
    if let Some(fuel) = recorded.units_fuel {
        unit.fuel = u64::from(fuel);
    }
    if let Some(ammo) = recorded.units_ammo {
        unit.ammo = u64::from(ammo);
    }
    Ok(())
}

fn apply_repaired(state: &mut State, repaired: &RepairedUnit) -> Result<(), RecordedAdapterError> {
    let id = unit_id(repaired.units_id);
    let hp = repaired.units_hit_points.get_value();
    if hp.is_some_and(|hp| hp.value() == 0) {
        return remove_unit(state, id);
    }
    let Some(unit) = state.units.get_mut(id) else {
        return Ok(());
    };
    if let Some(hp) = hp {
        unit.hp = display_hp(hp.value());
    }
    unit.fuel = profile(unit.kind).max_fuel;
    unit.ammo = profile(unit.kind).max_ammo;
    Ok(())
}

fn refill(state: &mut State, id: UnitId) -> Result<(), RecordedAdapterError> {
    let Some(unit) = state.units.get_mut(id) else {
        return Ok(());
    };
    unit.fuel = profile(unit.kind).max_fuel;
    unit.ammo = profile(unit.kind).max_ammo;
    Ok(())
}

fn spend(state: &mut State, id: UnitId) -> Result<(), RecordedAdapterError> {
    if let Some(unit) = state.units.get_mut(id) {
        unit.action = UnitAction::Spent;
    }
    Ok(())
}

fn remove_unit(state: &mut State, id: UnitId) -> Result<(), RecordedAdapterError> {
    if let Some(Location::Board { position }) = state.units.get(id).map(|unit| unit.location)
        && !state
            .units
            .iter()
            .any(|unit| unit.id != id && unit.location == (Location::Board { position }))
        && state
            .board
            .get(position)
            .and_then(|tile| tile.capture_points)
            .is_some_and(|points| points < CAPTURE_REQUIRED_POINTS)
    {
        state.board.tile_mut(position).capture_points = Some(CAPTURE_REQUIRED_POINTS);
    }
    let cargo = state
        .units
        .iter()
        .filter_map(|unit| {
            matches!(
                unit.location,
                Location::Cargo { transport, .. } if transport == id
            )
            .then_some(unit.id)
        })
        .collect::<Vec<_>>();
    for cargo in cargo {
        if let Some(index) = state.units.index_of(cargo) {
            state.units.remove(index);
        }
    }
    if let Some(index) = state.units.index_of(id) {
        state.units.remove(index);
    }
    Ok(())
}

/// Move each unit still in `transport` down to the lowest free slot, as the
/// rules do when a unit leaves it: occupied slots stay dense from zero.
fn close_cargo_slots(state: &mut State, transport: UnitId) {
    let mut occupied = state
        .units
        .iter()
        .filter_map(|unit| match unit.location {
            Location::Cargo {
                transport: carrier,
                slot,
            } if carrier == transport => Some((slot, unit.id)),
            _ => None,
        })
        .collect::<Vec<_>>();
    occupied.sort_unstable();
    for (slot, (_, id)) in (0..).zip(occupied) {
        if let Some(unit) = state.units.get_mut(id) {
            unit.location = Location::Cargo { transport, slot };
        }
    }
}

fn update_combat_charge(
    state: &mut State,
    player: AwbwGamePlayerId,
    lead: u32,
    tag: Option<u32>,
) -> Result<(), RecordedAdapterError> {
    let player = state
        .find_player_mut(&player_id(player))
        .ok_or(RecordedAdapterError::UnknownPlayer(player))?;
    set_recorded_charge(player, Some(lead), tag);
    Ok(())
}

/// Set the power charge from AWBW's `co` and `tags_co` values.
///
/// AWBW keeps the active commander in its `co` fields and swaps the two
/// commanders at each tag. AWVM keeps each commander in its slot and moves the
/// `active` flag. Thus `lead` goes to the active commander and `tag` goes to
/// the other commander.
fn set_recorded_charge(player: &mut Player, lead: Option<u32>, tag: Option<u32>) {
    let lead_slot = player
        .commanders
        .iter()
        .position(|commander| commander.active)
        .unwrap_or(0);
    let tag_slot = 1 - lead_slot.min(1);
    for (slot, value) in [(lead_slot, lead), (tag_slot, tag)] {
        if let Some(value) = value
            && let Some(commander) = player.commanders.get_mut(slot)
        {
            commander.power_charge = awbw_power_charge(value);
        }
    }
}

fn set_player_funds(
    state: &mut State,
    player: AwbwGamePlayerId,
    funds: u32,
) -> Result<(), RecordedAdapterError> {
    state
        .find_player_mut(&player_id(player))
        .ok_or(RecordedAdapterError::UnknownPlayer(player))?
        .funds = u64::from(funds);
    Ok(())
}

/// Ex Machina damages and immobilizes every enemy unit in its area, but AWBW
/// lists only the units the activating player can see. The listed units keep
/// the HP that AWBW recorded; the ruleset gives the damage for the rest.
fn apply_immobilizing_strike(
    state: &mut State,
    owner: &PlayerId,
    strike: commander::ImmobilizingStrike,
    centers: &[Coordinate],
    listed: &HashSet<UnitId>,
) -> Result<(), RecordedAdapterError> {
    let seat = state
        .player_index(owner)
        .ok_or(RecordedAdapterError::Missing("activating player"))?;
    let enemies: HashSet<_> = state
        .players
        .seats_off_team(&state.player(seat).team)
        .collect();
    let centers = centers
        .iter()
        .map(|center| pos(center.x, center.y))
        .collect::<Result<Vec<_>, _>>()?;
    for unit in &mut state.units {
        let Location::Board { position } = unit.location else {
            continue;
        };
        if !enemies.contains(&unit.owner)
            || !centers
                .iter()
                .any(|center| strike.area.covers(*center, position))
        {
            continue;
        }
        if !listed.contains(&unit.id) {
            let hp = unit
                .hp
                .saturating_sub(strike.area.damage)
                .max(strike.minimum_hp);
            unit.hp = display_hp(hp.div_ceil(10));
        }
        unit.action = UnitAction::Immobilized;
    }
    Ok(())
}

/// The event for one recorded area strike, as the rules engine reports its own.
fn area_strike(
    strike: usize,
    policy: AreaStrikePolicy,
    center: Pos,
    area: AreaStrikeProfile,
) -> Event {
    Event::AreaStrikeResolved {
        strike,
        policy,
        center,
        radius: area.radius,
        damage: area.damage,
    }
}

/// Spread one recorded area effect over the units the ruleset says it reaches.
///
/// The archive records the HP delta but not which units absorbed it, so the
/// shape comes from `strike` while the recorded magnitude stays authoritative.
fn apply_area(
    state: &mut State,
    strike: AreaStrikeProfile,
    center: Pos,
    delta: i32,
    excluded: Option<UnitId>,
) {
    for unit in &mut state.units {
        if Some(unit.id) == excluded {
            continue;
        }
        let Location::Board { position } = unit.location else {
            continue;
        };
        if strike.covers(center, position) {
            let visual = i32::from(unit.hp.div_ceil(10));
            unit.hp = display_hp((visual + delta).clamp(1, 10) as u8);
        }
    }
}

/// The unit a join took off the board and the unit it joined.
fn recorded_join(action: &Action) -> Option<(UnitId, UnitId)> {
    let Action::Join { join_action, .. } = action else {
        return None;
    };
    targeted_hidden(&join_action.join_id)
        .map(UnitId::new)
        .zip(visible_unit(&join_action.unit).map(|survivor| unit_id(survivor.units_id)))
}

/// The facts between two recorded states. `joined` names the source and the
/// target of a join: the source leaves the board into the unit it joined,
/// which is how the engine's own join reports it, and is no loss.
fn diff_events(
    prior: &State,
    post: &State,
    paths: &HashMap<UnitId, Vec<Pos>>,
    joined: Option<(UnitId, UnitId)>,
    cause: Option<VictoryReason>,
) -> Vec<Event> {
    let mut events = Vec::new();
    let reason = || Reason::Other(ReasonId::from(RECORDED_REASON));
    // Elimination actions name their cause; other derived facts cite the archive.
    let elimination_reason =
        || cause.map_or_else(reason, |cause| Reason::Known(KnownReason::from(cause)));
    for before in &prior.units {
        let Some(after) = post.units.get(before.id) else {
            events.push(match joined {
                Some((source, target)) if source == before.id => {
                    Event::UnitsJoined { source, target }
                }
                _ => Event::UnitRemoved {
                    unit: before.id,
                    reason: reason(),
                },
            });
            continue;
        };
        match (&before.location, &after.location) {
            (Location::Board { position: from }, Location::Board { position: to })
                if from != to =>
            {
                events.push(Event::UnitMoved {
                    unit: before.id,
                    from: *from,
                    to: *to,
                    path: paths
                        .get(&before.id)
                        .cloned()
                        .unwrap_or_else(|| vec![*from, *to]),
                    fuel_spent: before.fuel.saturating_sub(after.fuel),
                })
            }
            (Location::Board { position: from }, Location::Cargo { transport, slot }) => {
                // A unit boards where its transport stands, so it moves there
                // first, as a load the rules run does.
                if let Some(Location::Board { position: to }) = post
                    .units
                    .get(*transport)
                    .map(|transport| &transport.location)
                    && from != to
                {
                    events.push(Event::UnitMoved {
                        unit: before.id,
                        from: *from,
                        to: *to,
                        path: paths
                            .get(&before.id)
                            .cloned()
                            .unwrap_or_else(|| vec![*from, *to]),
                        fuel_spent: before.fuel.saturating_sub(after.fuel),
                    });
                }
                events.push(Event::UnitLoaded {
                    unit: before.id,
                    transport: *transport,
                    slot: *slot,
                })
            }
            (Location::Cargo { transport, .. }, Location::Board { position }) => {
                events.push(Event::UnitUnloaded {
                    unit: before.id,
                    transport: *transport,
                    position: *position,
                })
            }
            _ => {}
        }
        if before.hp != after.hp {
            events.push(if after.hp < before.hp {
                Event::UnitDamaged {
                    unit: before.id,
                    from_hp: before.hp,
                    to_hp: after.hp,
                    reason: reason(),
                }
            } else {
                Event::UnitRepaired {
                    unit: before.id,
                    from_hp: before.hp,
                    to_hp: after.hp,
                    reason: reason(),
                }
            });
        }
        if before.fuel != after.fuel || before.ammo != after.ammo {
            events.push(Event::UnitResourced {
                unit: before.id,
                fuel_before: before.fuel,
                fuel_after: after.fuel,
                ammo_before: before.ammo,
                ammo_after: after.ammo,
                reason: reason(),
            });
        }
        if before.action != after.action {
            events.push(Event::UnitActionChanged {
                unit: before.id,
                from: before.action,
                to: after.action,
                reason: reason(),
            });
        }
        if before.concealment != after.concealment {
            events.push(Event::ConcealmentChanged {
                unit: before.id,
                from: before.concealment,
                to: after.concealment,
            });
        }
    }
    for unit in &post.units {
        if prior.units.contains(unit.id) {
            continue;
        }
        if let Location::Board { position } = unit.location {
            events.push(Event::UnitCreated {
                unit: unit.id,
                kind: unit.kind,
                owner: post.player_id(unit.owner).clone(),
                position,
            });
        }
    }
    for position in prior.board.positions() {
        let before = prior.board.tile(position);
        let after = post.board.tile(position);
        if before.owner != after.owner {
            events.push(Event::TileOwnerChanged {
                position,
                from: prior.tile_owner_id(&before.owner).cloned(),
                to: post.tile_owner_id(&after.owner).cloned(),
            });
        }
        if before.terrain != after.terrain {
            events.push(Event::TileTerrainChanged {
                position,
                from: before.terrain,
                to: after.terrain,
                reason: reason(),
            });
        }
        if before.capture_points != after.capture_points {
            events.push(Event::CaptureChanged {
                position,
                from: before.capture_points.unwrap_or(0),
                to: after.capture_points.unwrap_or(0),
            });
        }
        if before.silo != after.silo
            && let (Some(from), Some(to)) = (before.silo, after.silo)
        {
            events.push(Event::SiloChanged { position, from, to });
        }
        if prior.board.destructible_hp(position) != post.board.destructible_hp(position)
            && let (Some(from), Some(to)) = (
                prior.board.destructible_hp(position),
                post.board.destructible_hp(position),
            )
            && let (Ok(from_hp), Ok(to_hp)) = (u8::try_from(from), u8::try_from(to))
        {
            events.push(Event::DestructibleDamaged {
                position,
                from_hp,
                to_hp,
            });
        }
    }
    for before in &prior.players {
        let Some(after) = post.find_player(before.id()) else {
            continue;
        };
        if before.funds != after.funds {
            events.push(Event::FundsChanged {
                player: before.id().clone(),
                from: before.funds,
                to: after.funds,
                reason: reason(),
            });
        }
        if before.status != after.status {
            events.push(Event::PlayerStatusChanged {
                player: before.id().clone(),
                from: before.status,
                to: after.status,
                reason: elimination_reason(),
            });
        }
        for (slot, (old, new)) in before.commanders.iter().zip(&after.commanders).enumerate() {
            if old.power_charge != new.power_charge {
                events.push(Event::PowerChargeChanged {
                    player: before.id().clone(),
                    commander_slot: slot,
                    from: old.power_charge,
                    to: new.power_charge,
                    reason: reason(),
                });
            }
        }
        let old_slot = before.commanders.iter().position(|value| value.active);
        let new_slot = after.commanders.iter().position(|value| value.active);
        if let (Some(from_slot), Some(to_slot)) = (old_slot, new_slot)
            && from_slot != to_slot
        {
            events.push(Event::CommanderSwapped {
                player: before.id().clone(),
                from_slot,
                to_slot,
            });
        }
        // A recorded power state can name a commander slot the roster does not
        // have; such a power change is simply not describable as an event.
        let commander_at = |commanders: &[awvm::semantic::Commander], slot: u8| {
            commanders.get(usize::from(slot)).map(|value| value.id)
        };
        match (&before.power_state, &after.power_state) {
            (PowerState::None, PowerState::Cop { commander_slot }) => {
                if let Some(commander) = commander_at(&after.commanders, *commander_slot) {
                    events.push(Event::PowerActivated {
                        player: before.id().clone(),
                        commander,
                        power: PowerLevel::Cop,
                    });
                }
            }
            (PowerState::None, PowerState::Scop { commander_slot }) => {
                if let Some(commander) = commander_at(&after.commanders, *commander_slot) {
                    events.push(Event::PowerActivated {
                        player: before.id().clone(),
                        commander,
                        power: PowerLevel::Scop,
                    });
                }
            }
            (PowerState::Cop { commander_slot }, PowerState::None) => {
                if let Some(commander) = commander_at(&before.commanders, *commander_slot) {
                    events.push(Event::PowerEnded {
                        player: before.id().clone(),
                        commander,
                        power: PowerLevel::Cop,
                    });
                }
            }
            (PowerState::Scop { commander_slot }, PowerState::None) => {
                if let Some(commander) = commander_at(&before.commanders, *commander_slot) {
                    events.push(Event::PowerEnded {
                        player: before.id().clone(),
                        commander,
                        power: PowerLevel::Scop,
                    });
                }
            }
            _ => {}
        }
    }
    // `retire_player` eliminates a team directly, so the status changes with no
    // event of its own. `semantics/elimination.md` pairs that change with
    // `TeamEliminated`, after the player status that caused it, as a played
    // match emits the two.
    for before in &prior.teams {
        let Some(after) = post.teams.iter().find(|team| team.id == before.id) else {
            continue;
        };
        if before.status != TeamStatus::Eliminated && after.status == TeamStatus::Eliminated {
            events.push(Event::TeamEliminated {
                team: before.id.clone(),
                reason: elimination_reason(),
            });
        }
    }
    if prior.turn.day != post.turn.day {
        events.push(Event::DayAdvanced {
            from: prior.turn.day,
            to: post.turn.day,
        });
    }
    if prior.turn.phase != post.turn.phase {
        events.push(Event::PhaseChanged {
            player: post.turn.active_player.clone(),
            from: prior.turn.phase,
            to: post.turn.phase,
        });
    }
    if prior.turn.active_player != post.turn.active_player {
        events.push(Event::TurnSelected {
            player: post.turn.active_player.clone(),
            position: post.turn.position,
        });
    }
    if prior.weather != post.weather {
        events.push(Event::WeatherChanged {
            from: prior.weather.kind,
            to: post.weather.kind,
            remaining_turns: post.weather.remaining_turns,
            reason: reason(),
        });
    }
    if matches!(prior.match_state, Match::Active { .. })
        && let Match::Finished { outcome } = &post.match_state
    {
        events.push(Event::MatchCompleted {
            outcome: outcome.clone(),
        });
    }
    events
}

fn recorded_paths(action: &Action) -> HashMap<UnitId, Vec<Pos>> {
    let mut paths = HashMap::new();
    let Some(movement) = action.move_action() else {
        return paths;
    };
    let Some(unit) = visible_unit(&movement.unit) else {
        return paths;
    };
    let Some(recorded) = movement.fullest_path() else {
        return paths;
    };
    let path = recorded
        .iter()
        .filter_map(|tile| pos(tile.x, tile.y).ok())
        .collect::<Vec<_>>();
    // An unrepresentable path is treated as absent so the caller falls back to
    // the recorded endpoints instead of emitting an empty movement path.
    if !path.is_empty() {
        paths.insert(unit_id(unit.units_id), path);
    }
    paths
}

fn visible_move_unit(action: &MoveAction) -> Option<&UnitProperty> {
    visible_unit(&action.unit)
}

/// The moving unit together with the coordinates it moved to.
///
/// Global rows win over recipient rows, but only a row that discloses both
/// coordinates describes a destination.
fn complete_move_unit(action: &MoveAction) -> Option<(&UnitProperty, u32, u32)> {
    fn with_position(unit: &UnitProperty) -> Option<(&UnitProperty, u32, u32)> {
        Some((unit, unit.units_x?, unit.units_y?))
    }
    action
        .unit
        .get(&TargetedPlayer::Global)
        .and_then(|value| value.get_value())
        .and_then(with_position)
        .or_else(|| {
            action
                .unit
                .values()
                .filter_map(|value| value.get_value())
                .find_map(with_position)
        })
}

fn targeted_vec_union<T: Clone + PartialEq>(
    values: &indexmap::IndexMap<TargetedPlayer, Vec<T>>,
) -> Vec<T> {
    let mut result = Vec::new();
    for item in values.values().flatten() {
        if !result.contains(item) {
            result.push(item.clone());
        }
    }
    result
}

fn unit_on_board(state: &State, position: Pos) -> Option<UnitId> {
    state
        .units
        .iter()
        .find_map(|unit| (unit.location == Location::Board { position }).then_some(unit.id))
}

fn board_position(state: &State, id: UnitId) -> Option<Pos> {
    match state.units.get(id)?.location {
        Location::Board { position } => Some(position),
        Location::Cargo { .. } => None,
    }
}

fn property_pos(unit: &UnitProperty) -> Result<Pos, RecordedAdapterError> {
    pos(
        unit.units_x
            .ok_or(RecordedAdapterError::Missing("unit x coordinate"))?,
        unit.units_y
            .ok_or(RecordedAdapterError::Missing("unit y coordinate"))?,
    )
}

fn pos(x: u32, y: u32) -> Result<Pos, RecordedAdapterError> {
    Ok(Pos::new(
        u8::try_from(x).map_err(|_| RecordedAdapterError::Coordinate { x, y })?,
        u8::try_from(y).map_err(|_| RecordedAdapterError::Coordinate { x, y })?,
    ))
}

fn display_hp(value: u8) -> u8 {
    value.clamp(1, 10) * 10
}

fn weather_kind(value: WeatherCode) -> WeatherKind {
    match value {
        WeatherCode::Clear => WeatherKind::Clear,
        WeatherCode::Rain => WeatherKind::Rain,
        WeatherCode::Snow => WeatherKind::Snow,
    }
}
