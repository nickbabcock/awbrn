//! Moving around inside a loaded archive.
//!
//! The keyboard walks an archive one action at a time, which is the right way
//! to read a fight and the wrong way to cross a game. So the position is also
//! something a caller can ask for directly: a boundary, the turn either side
//! of the one being read, or an end of the archive.
//!
//! What counts as a turn is a rule, and the archive does not hold the rules.
//! The turns here are read off the outline AWVM produced when the archive was
//! loaded, so a turn boundary in the controls is a turn boundary in the game.

use bevy::prelude::*;

use crate::features::event_bus::{EventSink, ReplayPositionChanged, js_player_id};
use crate::loading::LoadedReplay;
use crate::modes::replay::beats::{
    archive_shows_unit, archived_action_tiles, forget_pending_moment, show_log_line,
};
use crate::modes::replay::controls::{advance_replay_action_now, finish_presentation};
use crate::modes::replay::presentation::ReplaySeekCommand;
use crate::replay_archive::ReplayBoundary;
use awbrn_bevy::replay::ReplayState;
use awvm::semantic::PlayerId;

/// Every boundary the loaded archive can be read at, opening included, so
/// `0` is the position before the first action.
#[derive(Resource, Debug, Default)]
pub struct ReplayOutline(pub Vec<ReplayBoundary>);

impl ReplayOutline {
    /// The turn a boundary falls in. Two boundaries in the same turn answer
    /// with the same value.
    fn turn_at(&self, index: usize) -> Option<(u32, &PlayerId)> {
        self.0
            .get(index)
            .map(|boundary| (boundary.day, &boundary.active_player))
    }

    /// Where the turn holding this boundary began.
    fn turn_start(&self, index: usize) -> usize {
        let Some(turn) = self.turn_at(index) else {
            return index;
        };
        let mut start = index;
        while start > 0 && self.turn_at(start - 1) == Some(turn) {
            start -= 1;
        }
        start
    }

    /// Where the turn after this boundary's turn begins.
    fn next_turn_start(&self, index: usize) -> Option<usize> {
        let turn = self.turn_at(index)?;
        (index + 1..self.0.len()).find(|candidate| self.turn_at(*candidate) != Some(turn))
    }

    /// Where the turn before this boundary's turn began.
    ///
    /// A viewer part-way through a turn is taken to the start of the turn they
    /// are reading first, which is the step back they meant.
    fn previous_turn_start(&self, index: usize) -> Option<usize> {
        let start = self.turn_start(index);
        if start < index {
            return Some(start);
        }
        (start > 0).then(|| self.turn_start(start - 1))
    }
}

/// A position a viewer asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayTarget {
    /// This many actions from where the viewer is standing.
    Action(i32),
    /// This many turns from the one the viewer is reading.
    Turn(i32),
    /// One named boundary.
    Boundary(u32),
    /// One named boundary, arrived at without watching the action that
    /// reaches it, even when it is the next one. A dragged scrubber asks for
    /// these, and a step being watched would hold the board against the rest
    /// of the drag.
    Jump(u32),
    Start,
    End,
}

/// The viewer asked to stand somewhere else in the archive.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayNavigate {
    pub target: ReplayTarget,
}

pub(crate) fn handle_replay_navigation(
    mut commands: Commands,
    mut requests: MessageReader<ReplayNavigate>,
    loaded_replay: Option<Res<LoadedReplay>>,
) {
    // Opening another board drops the archive before the mode leaves the
    // replay, within the frame.
    if loaded_replay.is_none() {
        requests.clear();
        return;
    }

    let requested: Vec<_> = requests.read().map(|request| request.target).collect();
    for (index, &target) in requested.iter().enumerate() {
        // A drag sends a jump for every moment the thumb crosses, and the
        // frame shows only the newest of them. A request of another kind
        // after a jump starts from where the jump lands, so the jump is kept.
        let jump = |target: Option<&ReplayTarget>| matches!(target, Some(ReplayTarget::Jump(_)));
        if jump(Some(&target)) && jump(requested.get(index + 1)) {
            continue;
        }
        commands.queue(NavigateCommand { target });
    }
}

/// Go where the viewer asked, from where the requests queued before this one
/// leave the archive. A step or a turn read when it was asked for would start
/// from the same place as every other request in the same frame.
#[derive(Debug, Clone, Copy)]
struct NavigateCommand {
    target: ReplayTarget,
}

impl Command for NavigateCommand {
    type Out = ();

    fn apply(self, world: &mut World) {
        let (Some(state), Some(loaded_replay), Some(outline)) = (
            world.get_resource::<ReplayState>(),
            world.get_resource::<LoadedReplay>(),
            world.get_resource::<ReplayOutline>(),
        ) else {
            return;
        };
        let current = state.next_action_index as usize;
        let resolved = resolve_target(self.target, current, loaded_replay.0.len(), outline)
            .filter(|&resolved| resolved != current);
        // One step forward is the step the archive is presented by: the move
        // is animated and the action is watched. Anything else is a jump, and
        // a jump shows where it arrived rather than how it got there.
        let steps = resolved == Some(current + 1) && !matches!(self.target, ReplayTarget::Jump(_));
        if resolved.is_some() && !steps {
            // A jump leaves the action being shown: it tells nothing more.
            forget_pending_moment(world);
        }
        // Whatever the board is showing is finished on the spot, so a request
        // that arrives during a walk or a beat lands in the update that asked
        // for it, from the state the shown action left.
        finish_presentation(world);
        let Some(resolved) = resolved else {
            return;
        };
        if steps {
            advance_replay_action_now(world);
            return;
        }

        ReplaySeekCommand {
            target_index: resolved as u32,
        }
        .apply(world);
        // A line picked in the log is a place to look at: the camera goes to
        // the action that ends there, once what the seek queued has landed.
        // A dragged scrubber passes through too many to chase.
        if matches!(self.target, ReplayTarget::Boundary(_)) {
            world
                .commands()
                .queue(ShowArchivedAction { boundary: resolved });
        }
    }
}

/// Bring the action that ends at `boundary` into view, once the seek to it
/// has landed and the viewer's sight is that of the boundary.
#[derive(Debug, Clone, Copy)]
pub(super) struct ShowArchivedAction {
    pub(super) boundary: usize,
}

impl Command for ShowArchivedAction {
    type Out = ();

    fn apply(self, world: &mut World) {
        let Some(action) = self.boundary.checked_sub(1).and_then(|index| {
            world
                .get_resource::<LoadedReplay>()?
                .0
                .awbw()?
                .turns
                .get(index)
        }) else {
            return;
        };
        let tiles = viewer_action_tiles(world, action);
        // A line picked in the log is the viewer's to see: the camera cuts
        // there, once their hand lets go of it.
        show_log_line(&tiles, world);
    }
}

/// The tiles of `action` the camera may show the viewer: those the archive
/// showed them, that they see now.
pub(crate) fn viewer_action_tiles(
    world: &World,
    action: &awbw_replay::turn_models::Action,
) -> Vec<awbrn_map::Pos> {
    let viewer = world.get_resource::<awbrn_bevy::world::ViewerVisibility>();
    let board = world.get_resource::<awbrn_bevy::world::StrongIdMap<awbrn_bevy::world::UnitId>>();
    let rows = viewer_rows(world);
    // A unit still on the board must be one the viewer sees there: a
    // submerged Sub or hidden Stealth crosses tiles the viewer sees
    // without being seen on them. One that has left the board is seen
    // only if the archive showed it to the viewer as it acted: a Sub
    // that moved and fired submerged, and went down to the counter, was
    // never shown.
    let unit_seen = |awbw_id: awbw_replay::AwbwUnitId| {
        let id = awvm_awbw::unit_id(awbw_id);
        let on_board =
            board.is_some_and(|board| board.get(&awbrn_bevy::world::UnitId(id)).is_some());
        if on_board {
            viewer.is_none_or(|viewer| viewer.unit_visible(id))
        } else {
            rows.as_deref()
                .is_none_or(|rows| archive_shows_unit(action, awbw_id, rows))
        }
    };
    archived_action_tiles(action, rows.as_deref(), unit_seen)
        .into_iter()
        .filter(|tile| viewer.is_none_or(|viewer| viewer.tile_visible(*tile)))
        .collect()
}

/// The rows of an AWBW archive written for the viewer: the one for everyone,
/// their player's and their team's. `None` for a viewer who sees every army.
fn viewer_rows(world: &World) -> Option<Vec<awbw_replay::turn_models::TargetedPlayer>> {
    use awbrn_bevy::replay::{ReplayKnowledgeKey, ReplayPlayerRegistry, ReplayViewpoint};
    use awbw_replay::turn_models::TargetedPlayer;

    let player = match world.get_resource::<ReplayViewpoint>()? {
        ReplayViewpoint::Spectator => return None,
        ReplayViewpoint::ActivePlayer => world
            .get_resource::<ReplayState>()
            .and_then(|state| state.active_player_id.clone()),
        ReplayViewpoint::Player(player) => Some(player.clone()),
    };
    let mut rows = vec![TargetedPlayer::Global];
    let Some(player) = player else {
        return Some(rows);
    };
    if let Ok(id) = player.as_str().parse::<u32>() {
        rows.push(TargetedPlayer::Player(awbw_replay::AwbwGamePlayerId::new(
            id,
        )));
    }
    if let Some(ReplayKnowledgeKey::Team(team)) = world
        .get_resource::<ReplayPlayerRegistry>()
        .and_then(|registry| registry.knowledge_key_for_player(&player))
    {
        rows.push(TargetedPlayer::Team(team));
    }
    Some(rows)
}

fn resolve_target(
    target: ReplayTarget,
    current: usize,
    total: usize,
    outline: &ReplayOutline,
) -> Option<usize> {
    let resolved = match target {
        ReplayTarget::Start => 0,
        ReplayTarget::End => total,
        ReplayTarget::Boundary(index) | ReplayTarget::Jump(index) => index as usize,
        ReplayTarget::Action(delta) => current.saturating_add_signed(delta as isize),
        ReplayTarget::Turn(delta) => {
            let mut index = current;
            for _ in 0..delta.unsigned_abs() {
                let next = if delta > 0 {
                    outline.next_turn_start(index).unwrap_or(total)
                } else {
                    outline.previous_turn_start(index).unwrap_or(0)
                };
                // An end of the archive is as far as the steps go. Without
                // this, a step count larger than the archive keeps asking the
                // outline for a turn that is not there.
                if next == index {
                    break;
                }
                index = next;
            }
            index
        }
    };
    Some(resolved.min(total))
}

/// Tell the page where the viewer is standing, and where the turns beside
/// them begin.
pub(crate) fn emit_replay_position(
    sink: Option<Res<EventSink<ReplayPositionChanged>>>,
    replay_state: Option<Res<ReplayState>>,
    outline: Option<Res<ReplayOutline>>,
    loaded_replay: Option<Res<LoadedReplay>>,
    playback: Option<Res<crate::modes::replay::playback::ReplayPlayback>>,
) {
    let (Some(sink), Some(replay_state), Some(outline), Some(loaded_replay)) =
        (sink, replay_state, outline, loaded_replay)
    else {
        return;
    };

    let index = replay_state.next_action_index as usize;
    let total = loaded_replay.0.len();
    let playback = playback.as_deref().copied().unwrap_or_default();
    sink.emit(ReplayPositionChanged {
        playing: playback.playing,
        speed: playback.speed,
        index: index as u32,
        total: total as u32,
        day: outline
            .turn_at(index)
            .map(|(day, _)| day)
            .unwrap_or(replay_state.day),
        active_player_id: outline
            .turn_at(index)
            .map(|(_, player)| js_player_id(player)),
        previous_turn_index: outline.previous_turn_start(index).map(|start| start as u32),
        next_turn_index: outline.next_turn_start(index).map(|start| start as u32),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two seats, three actions each, over two days.
    fn outline() -> ReplayOutline {
        let turns = [(1, "0"), (1, "1"), (2, "0"), (2, "1")];
        let mut boundaries = Vec::new();
        for (day, player) in turns {
            for _ in 0..3 {
                boundaries.push(ReplayBoundary {
                    day,
                    active_player: PlayerId::from(player),
                });
            }
        }
        ReplayOutline(boundaries)
    }

    #[test]
    fn a_turn_forward_lands_on_the_first_boundary_of_the_next_turn() {
        assert_eq!(outline().next_turn_start(0), Some(3));
        assert_eq!(outline().next_turn_start(4), Some(6));
        assert_eq!(
            outline().next_turn_start(11),
            None,
            "the last turn has nothing after it"
        );
    }

    #[test]
    fn a_turn_back_from_the_middle_of_a_turn_returns_to_its_start() {
        assert_eq!(outline().previous_turn_start(4), Some(3));
    }

    #[test]
    fn a_turn_back_from_the_start_of_a_turn_reaches_the_turn_before_it() {
        assert_eq!(outline().previous_turn_start(3), Some(0));
        assert_eq!(
            outline().previous_turn_start(0),
            None,
            "the first turn has nothing before it"
        );
    }

    #[test]
    fn turn_steps_accumulate() {
        let outline = outline();
        assert_eq!(
            resolve_target(ReplayTarget::Turn(2), 0, 12, &outline),
            Some(6)
        );
        assert_eq!(
            resolve_target(ReplayTarget::Turn(-2), 7, 12, &outline),
            Some(3),
            "a step back from the middle of a turn spends itself reaching that turn's start"
        );
    }

    #[test]
    fn a_target_never_leaves_the_archive() {
        let outline = outline();
        assert_eq!(
            resolve_target(ReplayTarget::Action(-5), 2, 12, &outline),
            Some(0)
        );
        assert_eq!(
            resolve_target(ReplayTarget::Action(99), 2, 12, &outline),
            Some(12)
        );
        assert_eq!(
            resolve_target(ReplayTarget::Boundary(99), 2, 12, &outline),
            Some(12)
        );
    }

    #[test]
    fn position_emission_waits_for_replay_state() {
        let mut app = App::new();
        app.insert_resource(EventSink::<ReplayPositionChanged>::new(|_| {}));
        app.init_resource::<ReplayOutline>();
        app.add_systems(
            Update,
            emit_replay_position
                .run_if(resource_exists::<EventSink<ReplayPositionChanged>>)
                .run_if(
                    resource_exists_and_changed::<ReplayState>
                        .or_else(resource_exists_and_changed::<ReplayOutline>),
                ),
        );

        app.update();
    }
}
