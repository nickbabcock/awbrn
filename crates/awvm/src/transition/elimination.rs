//! Removing a player from play, and what that does to the match.
//!
//! Normative source:
//! * `spec/semantics/elimination.md`

use super::ReducerError as ExecuteError;
use super::*;
use crate::ruleset::{self, VictoryReason};
use crate::semantic::{PlayerStatus, TeamStatus, TileOwner};

pub(crate) fn eliminate_player(
    state: &mut State,
    defeated_player: &PlayerId,
    cause: VictoryReason,
    beneficiary: Option<&PlayerId>,
    trigger_hq: Option<Pos>,
    events: &mut Vec<Event>,
) -> Result<bool, ExecuteError> {
    let player_index = state
        .player_index(defeated_player)
        .ok_or(ExecuteError::UnsupportedRuleset)?;
    let defeated_team = state.player_mut(player_index).team.clone();
    let previous_status = state.player_mut(player_index).status;
    // Timeout is host-supplied but otherwise follows the same cascade.
    state.player_mut(player_index).status = match cause {
        VictoryReason::Resignation => PlayerStatus::Resigned,
        VictoryReason::Timeout => PlayerStatus::TimedOut,
        _ => PlayerStatus::Eliminated,
    };
    events.push(Event::PlayerStatusChanged {
        player: defeated_player.clone(),
        from: previous_status,
        to: state.player_mut(player_index).status,
        reason: KnownReason::from(cause).into(),
    });
    if state
        .players
        .iter()
        .filter(|player| player.team == defeated_team)
        .all(|player| player.status != PlayerStatus::Active)
    {
        let team = state
            .teams
            .iter_mut()
            .find(|team| team.id == defeated_team)
            .ok_or(ExecuteError::UnsupportedRuleset)?;
        team.status = TeamStatus::Eliminated;
        events.push(Event::TeamEliminated {
            team: defeated_team,
            reason: KnownReason::from(cause).into(),
        });
    }
    let mut surviving_teams: Vec<_> = state
        .teams
        .iter()
        .filter(|team| {
            state
                .players
                .iter()
                .any(|player| player.team == team.id && player.status == PlayerStatus::Active)
        })
        .map(|team| team.id.clone())
        .collect();
    surviving_teams.sort();
    if surviving_teams.len() == 1 {
        let outcome = Outcome::Victory {
            winners: surviving_teams,
            reason: cause,
        };
        complete_match(state, outcome, events);
        return Ok(true);
    }

    let beneficiary = beneficiary.and_then(|player| state.player_index(player));
    remove_holdings(state, player_index, beneficiary, trigger_hq, events);
    Ok(false)
}

/// Take a player's army off the board and dispose of their properties, which
/// is what a match that goes on without them does.
///
/// Step 4 of the elimination procedure, for a caller that has already retired
/// the player and knows that the match continues. `beneficiary` inherits the
/// properties of a captured HQ or last lab, which is at `trigger_hq`; with no
/// beneficiary the properties become neutral.
pub fn remove_holdings(
    state: &mut State,
    defeated: PlayerIdx,
    beneficiary: Option<PlayerIdx>,
    trigger_hq: Option<Pos>,
    events: &mut Vec<Event>,
) {
    let mut unit_ids: Vec<_> = state
        .units
        .iter()
        .filter(|unit| unit.owner == defeated)
        .map(|unit| unit.id)
        .collect();
    unit_ids.sort();
    for unit_id in unit_ids {
        let unit_index = state
            .units
            .index_of(unit_id)
            .expect("elimination unit remains present until its pass");
        if let Some(position) = board_position(&state.units[unit_index]) {
            let tile = &mut state.board.tile_mut(position);
            if let Some(before) = tile
                .capture_points
                .filter(|points| *points < crate::semantic::CAPTURE_REQUIRED_POINTS)
            {
                tile.capture_points = Some(crate::semantic::CAPTURE_REQUIRED_POINTS);
                events.push(Event::CaptureChanged {
                    position,
                    from: before,
                    to: 20,
                });
            }
        }
        events.push(Event::UnitRemoved {
            unit: unit_id,
            reason: KnownReason::Elimination.into(),
        });
        state.units.remove(unit_index);
    }

    let mut properties = Vec::new();
    // Tiles name a seat and the event names a player, so the roster is copied
    // out here: the loop below holds the board mutably and cannot read it.
    let roster: Vec<PlayerId> = state
        .players
        .iter()
        .map(|player| player.id().clone())
        .collect();
    let name = |seat: Option<PlayerIdx>| seat.map(|seat| roster[seat.get()].clone());
    for (position, tile) in state.board.iter() {
        if tile.owner.is_owned_by(defeated) || trigger_hq == Some(position) {
            properties.push(position);
        }
    }
    for position in properties {
        // Another army's capture goes on under the new owner. One by the new
        // owner's own side has nothing left to take.
        let taken_by_own_side = beneficiary.is_some_and(|heir| {
            state.units.iter().any(|unit| {
                board_position(unit) == Some(position)
                    && state.player(unit.owner).team == state.player(heir).team
            })
        });
        if taken_by_own_side {
            movement::reset_capture_on_removal(state, position, events);
        }
        let tile = state.board.tile_mut(position);
        if let Some(replacement) = ruleset::terrain(tile.terrain).elimination_replacement {
            let from = tile.terrain;
            tile.terrain = replacement;
            events.push(Event::TileTerrainChanged {
                position,
                from,
                to: replacement,
                reason: KnownReason::Elimination.into(),
            });
        }
        let previous_owner = tile.owner.player();
        if previous_owner != beneficiary {
            tile.owner = TileOwner::ownable(beneficiary);
            events.push(Event::TileOwnerChanged {
                position,
                from: name(previous_owner),
                to: name(beneficiary),
            });
        }
    }
}

/// Remove a player the host has taken out of the match, off their own turn.
///
/// The off-turn branch of the adapter contract in `spec/semantics/elimination.md`:
/// `S.turn` is untouched, no `phase-changed`, `turn-selected`, or
/// `day-advanced` is emitted, and the elimination procedure's own events are
/// the whole transition. The on-turn branch is the boundary command the cause
/// already has, so this is only reached for a player who does not hold the
/// turn.
///
/// The cause is the host's to decide. AWVM models neither a clock nor a lobby,
/// so *when* a seat may leave is a hosting policy in the same way the size of
/// a time bank is; what the specification fixes, and what this implements, is
/// the shape of the state and the events that leaving produces.
pub(super) fn withdraw_inactive(
    state: &State,
    player: &PlayerId,
    cause: VictoryReason,
) -> Result<Execution, ReducerError> {
    if !ruleset::supports(&state.ruleset) {
        return Err(ReducerError::UnsupportedRuleset);
    }
    if matches!(state.match_state, Match::Finished { .. }) {
        return Err(violation(Violation::MatchFinished));
    }
    let Some(seat) = state.player_index(player) else {
        return Err(ReducerError::InvalidState(InvalidStateError::from(
            "the withdrawing player is not on the roster",
        )));
    };
    // A seat that already left cannot leave again. `NOT_ACTIVE_PLAYER` reads
    // here as the status it names: a player whose run is over is not an active
    // player, whoever holds the turn.
    if state.player(seat).status != PlayerStatus::Active {
        return Err(violation(Violation::NotActivePlayer {
            player: player.clone(),
        }));
    }

    let mut next = state.clone();
    let mut events = Vec::new();
    eliminate_player(&mut next, player, cause, None, None, &mut events)?;
    Ok(Execution {
        state: next,
        events,
        random_consumed: 0,
    })
}
