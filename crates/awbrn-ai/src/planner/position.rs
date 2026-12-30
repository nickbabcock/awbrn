use awvm::semantic::{
    Board, Location, Match, Roster, RulesetRef, Settings, State, Team, Turn, Unit, UnitId, Weather,
};
use awvm::session::OrderKind;

use crate::agent::Play;

#[derive(PartialEq)]
struct Context<'a> {
    ruleset: &'a RulesetRef,
    settings: &'a Settings,
    board: &'a Board,
    teams: &'a [Team],
    players: &'a Roster,
    turn: &'a Turn,
    weather: &'a Weather,
    can_produce: bool,
    match_state: &'a Match,
}

fn context(state: &State) -> Context<'_> {
    let State {
        ruleset,
        settings,
        board,
        teams,
        players,
        turn,
        weather,
        units: _units,
        next_unit_id,
        match_state,
    } = state;
    Context {
        ruleset,
        settings,
        board,
        teams,
        players,
        turn,
        weather,
        can_produce: next_unit_id.is_some(),
        match_state,
    }
}

/// `cargo` allows units in transports.
fn can_rename(state: &State, cargo: bool) -> bool {
    if state.settings.fog
        || state.players.len() != 2
        || state.units.iter().any(|unit| {
            unit.owner.get() >= 2 || !cargo && matches!(unit.location, Location::Cargo { .. })
        })
    {
        return false;
    }
    let mut highest = 0;
    for (owner, _) in state.players.seats() {
        let mut previous = None;
        for unit in state.units.iter().filter(|unit| unit.owner == owner) {
            if previous.is_some_and(|id| id >= unit.id.get()) {
                return false;
            }
            previous = Some(unit.id.get());
            highest = highest.max(unit.id.get());
        }
    }
    // A power can create up to one unit per board cell.
    !state
        .next_unit_id
        .is_some_and(|next| next <= highest || next > u32::MAX - 65_025)
}

/// The unit of `current` with the owner of the unit `id` of `expected`, and with
/// its place in the units of that owner.
fn counterpart<'a>(expected: &State, current: &'a State, id: UnitId) -> Option<&'a Unit> {
    let owner = expected.units.get(id)?.owner;
    let of_owner = |unit: &&Unit| unit.owner == owner;
    let place = expected
        .units
        .iter()
        .filter(of_owner)
        .position(|unit| unit.id == id)?;
    current.units.iter().filter(of_owner).nth(place)
}

/// Whether each unit of `expected`, with the names of `current`, is the `same`
/// as its [`counterpart`].
fn pair(expected: &State, current: &State, same: impl Fn(&Unit, &Unit) -> bool) -> bool {
    let pairs = |unit: &Unit| {
        let other = counterpart(expected, current, unit.id)?;
        let mut renamed = *unit;
        renamed.id = other.id;
        if let Location::Cargo { transport, .. } = &mut renamed.location {
            *transport = counterpart(expected, current, *transport)?.id;
        }
        Some(same(&renamed, other))
    };
    expected.units.len() == current.units.len()
        && expected
            .units
            .iter()
            .all(|unit| pairs(unit).unwrap_or(false))
}

/// Keep each owner's unit order for target and turn processing.
/// Unit names and storage order between owners can change after projection.
/// Without `cargo`, a renamed position with a loaded transport does not match.
pub(super) fn matches(expected: &State, current: &State, cargo: bool) -> bool {
    expected == current
        || can_rename(expected, cargo)
            && can_rename(current, cargo)
            && context(expected) == context(current)
            && pair(expected, current, |unit, other| unit == other)
}

/// Whether `current` is `expected` but for the health of units, by at most
/// `points` each, and the funds and power meters. Without fog, where
/// [`can_rename`] allows it, the names of units can differ too.
pub(super) fn luck_change(expected: &State, current: &State, points: u8) -> bool {
    let near = |old: &Unit, new: &Unit| {
        let mut same = *old;
        same.hp = new.hp;
        same == *new && old.hp.abs_diff(new.hp) <= points
    };
    expected.board == current.board
        && expected.turn == current.turn
        && expected.match_state == current.match_state
        && expected.weather == current.weather
        && if can_rename(expected, true) && can_rename(current, true) {
            pair(expected, current, near)
        } else {
            expected.units.len() == current.units.len()
                && expected
                    .units
                    .iter()
                    .zip(current.units.iter())
                    .all(|(old, new)| near(old, new))
        }
}

/// Translate a play between positions that `matches` accepted.
pub(super) fn remap(expected: &State, current: &State, play: Play) -> Option<Play> {
    let Some(unit) = play.unit() else {
        return Some(play);
    };
    if expected == current {
        return Some(play);
    }
    let name = |id| Some(counterpart(expected, current, id)?.id);
    let unit = name(unit)?;
    Some(match (play.cargo(), play.kind()) {
        (Some(cargo), OrderKind::Unload(slot)) => {
            Play::unload(unit, name(cargo)?, play.destination(), slot)
        }
        (_, kind) => Play::new(unit, play.destination(), kind),
    })
}
