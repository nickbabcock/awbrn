use crate::features::event_bus::{EventSink, ReplayViewpointChanged, js_player_id};
use crate::loading::LoadedReplay;
use crate::modes::replay::beats::{FinishPresentation, forget_pending_moment};
use crate::modes::replay::navigation::action_requires_path_animation;
use crate::modes::replay::presentation::{
    ReplaySeekCommand, ReplayTransitionFailed, ReplayTurnCommand,
};
use crate::modes::replay::state::ReplayControlState;
use awbrn_bevy::replay::{ReplayState, ReplayViewpoint};
use awvm::semantic::PlayerId;
use bevy::input::{ButtonState, keyboard::KeyboardInput};
use bevy::prelude::*;
use tracing::info;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ReplayAdvanceResult {
    Advanced,
    AdvancedWithLock,
    Exhausted,
}

pub(crate) fn advance_replay_action(
    commands: &mut Commands,
    replay_state: &mut ReplayState,
    loaded_replay: &LoadedReplay,
) -> ReplayAdvanceResult {
    let index = replay_state.next_action_index as usize;
    if index >= loaded_replay.0.len() {
        return ReplayAdvanceResult::Exhausted;
    }

    commands.queue(ReplayTurnCommand { index });
    replay_state.next_action_index += 1;

    let awbw_requires_animation = loaded_replay
        .0
        .awbw()
        .and_then(|replay| replay.turns.get(index))
        .is_some_and(action_requires_path_animation);
    if awbw_requires_animation || loaded_replay.0.awbw().is_none() {
        ReplayAdvanceResult::AdvancedWithLock
    } else {
        ReplayAdvanceResult::Advanced
    }
}

/// Step the archive on one action from where it stands as this command
/// lands, rather than from where it stood when the step was asked for.
pub(crate) fn advance_replay_action_now(world: &mut World) {
    let index = world.resource::<ReplayState>().next_action_index as usize;
    if index >= world.resource::<LoadedReplay>().0.len() {
        return;
    }
    world.resource_mut::<ReplayState>().next_action_index += 1;
    ReplayTurnCommand { index }.apply(world);
}

/// One action on or back from wherever the commands queued before it leave
/// the archive.
///
/// The position only moves once the queued seeks and steps land, so a press
/// that read it when pressed would step from the same place as every other
/// press in the same frame. Read as the command lands, each press moves the
/// archive one action, in the order they came.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ReplayStepCommand {
    pub(crate) forward: bool,
}

impl Command for ReplayStepCommand {
    type Out = ();

    fn apply(self, world: &mut World) {
        if self.forward {
            finish_presentation(world);
            advance_replay_action_now(world);
            return;
        }
        let index = world.resource::<ReplayState>().next_action_index;
        if let Some(target_index) = index.checked_sub(1) {
            // A step back is a seek: the action it leaves tells nothing more.
            forget_pending_moment(world);
            finish_presentation(world);
            ReplaySeekCommand { target_index }.apply(world);
        }
    }
}

/// Finish whatever the board is showing, and what that queued, before the
/// archive moves on from it.
pub(crate) fn finish_presentation(world: &mut World) {
    FinishPresentation.apply(world);
    world.flush();
}

pub(crate) fn handle_replay_controls(
    mut commands: Commands,
    mut keyboard_input: MessageReader<KeyboardInput>,
    mut replay_control: Local<ReplayControlState>,
    replay_state: Res<ReplayState>,
    loaded_replay: Res<LoadedReplay>,
    viewpoint_params: (
        ResMut<awbrn_bevy::replay::ReplayViewpoint>,
        Res<awbrn_bevy::replay::ReplayPlayerRegistry>,
    ),
    playback_params: (
        Option<ResMut<crate::modes::replay::playback::ReplayPlayback>>,
        Option<Res<ReplayTransitionFailed>>,
    ),
) {
    let (mut viewpoint, registry) = viewpoint_params;
    let (mut playback, failed) = playback_params;
    // Where the presses read so far leave the archive, once they land.
    let total = loaded_replay.0.len() as u32;
    let mut at = replay_state.next_action_index;

    for event in keyboard_input.read() {
        if event.state != ButtonState::Pressed {
            if event.key_code == KeyCode::ArrowRight {
                replay_control.suppress_exhausted_repeat = false;
            }
            continue;
        }

        match event.key_code {
            // A press while an action is shown finishes it at once and then
            // does what it asks, so no press is lost and a held key steps on.
            KeyCode::ArrowLeft => {
                if at == 0 {
                    continue;
                }

                stop_playing(&mut playback);
                at -= 1;
                commands.queue(ReplayStepCommand { forward: false });
                replay_control.suppress_exhausted_repeat = false;
            }
            KeyCode::ArrowRight => {
                if event.repeat && replay_control.suppress_exhausted_repeat {
                    continue;
                }

                stop_playing(&mut playback);
                if at >= total {
                    commands.queue(FinishPresentation);
                    info!("Reached the end of the replay turns");
                    replay_control.suppress_exhausted_repeat = true;
                    continue;
                }
                at += 1;
                commands.queue(ReplayStepCommand { forward: true });
                replay_control.suppress_exhausted_repeat = false;
            }
            KeyCode::Digit0 | KeyCode::Numpad0 => {
                viewpoint.set_if_neq(awbrn_bevy::replay::ReplayViewpoint::Spectator);
            }
            // 9 follows whoever holds the turn; 1 to 8 are the seats.
            KeyCode::Digit9 | KeyCode::Numpad9 => {
                viewpoint.set_if_neq(awbrn_bevy::replay::ReplayViewpoint::ActivePlayer);
            }
            // Space plays the archive from here, or stops it. There is
            // nothing to play at the end, nor in an archive whose moves can
            // no longer be trusted.
            KeyCode::Space if !event.repeat => {
                let at_end = at >= total;
                if let Some(playback) = playback.as_mut() {
                    let playing = !playback.playing && !at_end && failed.is_none();
                    if playback.playing != playing {
                        playback.playing = playing;
                    }
                }
            }
            key @ (KeyCode::Digit1
            | KeyCode::Digit2
            | KeyCode::Digit3
            | KeyCode::Digit4
            | KeyCode::Digit5
            | KeyCode::Digit6
            | KeyCode::Digit7
            | KeyCode::Digit8
            | KeyCode::Numpad1
            | KeyCode::Numpad2
            | KeyCode::Numpad3
            | KeyCode::Numpad4
            | KeyCode::Numpad5
            | KeyCode::Numpad6
            | KeyCode::Numpad7
            | KeyCode::Numpad8) => {
                let index = match key {
                    KeyCode::Digit1 | KeyCode::Numpad1 => 0,
                    KeyCode::Digit2 | KeyCode::Numpad2 => 1,
                    KeyCode::Digit3 | KeyCode::Numpad3 => 2,
                    KeyCode::Digit4 | KeyCode::Numpad4 => 3,
                    KeyCode::Digit5 | KeyCode::Numpad5 => 4,
                    KeyCode::Digit6 | KeyCode::Numpad6 => 5,
                    KeyCode::Digit7 | KeyCode::Numpad7 => 6,
                    KeyCode::Digit8 | KeyCode::Numpad8 => 7,
                    _ => unreachable!(),
                };
                if let Some(player_id) = registry.player_id_at_index(index) {
                    viewpoint.set_if_neq(awbrn_bevy::replay::ReplayViewpoint::Player(
                        player_id.clone(),
                    ));
                }
            }
            _ => {}
        }
    }
}

/// A step the viewer takes stops the archive playing, here where the key is
/// read: by the time autoplay runs, a step taken in the frame play began is
/// already the board's, and cannot be told from where play started.
fn stop_playing(playback: &mut Option<ResMut<crate::modes::replay::playback::ReplayPlayback>>) {
    if let Some(playback) = playback.as_mut()
        && playback.playing
    {
        playback.playing = false;
    }
}

/// Set whose eyes the archive is watched through.
///
/// The keys above are one way in and the page's own control is another, so the
/// resource is what both write to and this reports what it holds. A page that
/// drew the control from its own copy would show the wrong seat the moment a
/// key was pressed on the board.
pub fn set_replay_viewpoint(
    world: &mut World,
    player_id: Option<PlayerId>,
    follows_active_player: bool,
) {
    let next = match (player_id, follows_active_player) {
        (_, true) => ReplayViewpoint::ActivePlayer,
        (Some(player), false) => ReplayViewpoint::Player(player),
        (None, false) => ReplayViewpoint::Spectator,
    };
    world.resource_mut::<ReplayViewpoint>().set_if_neq(next);
}

/// Tell the page which seat the board is drawn for.
///
/// A followed viewpoint changes seat without the viewpoint itself changing, so
/// the turn is watched as well: the seat being reported is the one the board is
/// actually showing, not the rule that chose it.
pub fn emit_replay_viewpoint(
    sink: Option<Res<EventSink<ReplayViewpointChanged>>>,
    viewpoint: Option<Res<ReplayViewpoint>>,
    replay_state: Option<Res<ReplayState>>,
) {
    let (Some(sink), Some(viewpoint)) = (sink, viewpoint) else {
        return;
    };

    let (player_id, follows_active_player) = match viewpoint.as_ref() {
        ReplayViewpoint::Spectator => (None, false),
        ReplayViewpoint::ActivePlayer => (
            replay_state
                .as_deref()
                .and_then(|state| state.active_player_id.as_ref()),
            true,
        ),
        ReplayViewpoint::Player(player) => (Some(player), false),
    };

    sink.emit(ReplayViewpointChanged {
        player_id: player_id.map(js_player_id),
        follows_active_player,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::loading::apply_replay_building_overrides;
    use crate::modes::replay::bootstrap::initialize_loaded_replay_world;
    use crate::modes::replay::presentation::ReplayAdvanceLock;
    use crate::modes::replay::timeline::{
        ReplayNavigate, ReplayOutline, ReplayTarget, handle_replay_navigation,
    };
    use crate::visuals::animation::UnitPathAnimation;
    use awbrn_bevy::GameWorldPlugin;
    use awbrn_bevy::MapPosition;
    use awbrn_bevy::world::UnitId;
    use awbrn_bevy::world::{GameMap, StrongIdMap};
    use awbrn_map::{AwbrnMap, AwbwMap, AwbwMapData};
    use awbw_replay::AwbwGamePlayerId;
    use awbw_replay::AwbwReplay;
    use awbw_replay::ReplayParser;
    use awbw_replay::turn_models::{Action, PowerAction};
    use awvm_awbw::RecordedAdapter;
    use bevy::input::keyboard::{Key, NativeKey};
    use std::path::Path;

    /// A step the viewer takes while the board still shows the one before
    /// play began stops the play, as a step taken later does.
    #[test]
    fn a_step_while_play_waits_on_the_board_stops_it() {
        use crate::modes::replay::playback::{ReplayPlayback, autoplay};

        let mut app = replay_controls_test_app(3);
        app.init_resource::<ReplayPlayback>()
            .init_resource::<Time>()
            .add_systems(Update, autoplay.after(handle_replay_controls));
        app.world_mut()
            .resource_mut::<ReplayAdvanceLock>()
            .hold_for_test(Entity::PLACEHOLDER);
        app.world_mut().resource_mut::<ReplayPlayback>().playing = true;
        app.update();
        assert!(app.world().resource::<ReplayPlayback>().playing);

        // The viewer steps on before the board is free.
        app.world_mut()
            .resource_mut::<ReplayState>()
            .next_action_index = 1;
        app.update();
        assert!(!app.world().resource::<ReplayPlayback>().playing);
    }

    /// Space and a step pressed in the same frame: the step stops the play
    /// the Space began, though the board has already taken it by the time
    /// autoplay runs. Space alone plays.
    #[test]
    fn a_step_pressed_with_play_in_one_frame_stops_it() {
        use crate::modes::replay::playback::{ReplayPlayback, autoplay};

        for step in [None, Some(KeyCode::ArrowRight), Some(KeyCode::ArrowLeft)] {
            let mut app = replay_controls_test_app(10);
            app.init_resource::<ReplayPlayback>()
                .init_resource::<Time>()
                .add_systems(Update, autoplay.after(handle_replay_controls));
            app.world_mut()
                .resource_mut::<ReplayState>()
                .next_action_index = 1;
            send_key_event(&mut app, KeyCode::Space, ButtonState::Pressed, false);
            if let Some(step) = step {
                send_key_event(&mut app, step, ButtonState::Pressed, false);
            }
            app.update();
            app.update();
            assert_eq!(
                app.world().resource::<ReplayPlayback>().playing,
                step.is_none(),
                "{step:?}"
            );
        }
    }

    /// A play stops once it has stepped to the end of the archive, and a
    /// board dropped for the next one leaves the next one paused.
    #[test]
    fn play_stops_at_the_end_and_as_its_board_is_dropped() {
        use crate::modes::replay::playback::{ReplayPlayback, autoplay};

        let mut app = replay_controls_test_app(2);
        app.init_resource::<ReplayPlayback>()
            .init_resource::<Time>()
            .add_systems(Update, autoplay.after(handle_replay_controls));
        app.world_mut()
            .resource_mut::<ReplayState>()
            .next_action_index = 1;
        app.world_mut().resource_mut::<ReplayPlayback>().playing = true;
        for _ in 0..3 {
            app.update();
        }
        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 2);
        assert!(!app.world().resource::<ReplayPlayback>().playing);

        app.world_mut().resource_mut::<ReplayPlayback>().playing = true;
        crate::modes::replay::beats::drop_presentation(app.world_mut());
        assert!(!app.world().resource::<ReplayPlayback>().playing);
    }

    #[test]
    fn replay_press_advances_immediately() {
        let mut app = replay_controls_test_app(2);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, false);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);
    }

    #[test]
    fn space_plays_from_here_but_not_an_archive_that_can_no_longer_be_trusted() {
        use crate::modes::replay::playback::{ReplayPlayback, set_replay_playing};
        let mut app = replay_controls_test_app(3);
        app.init_resource::<ReplayPlayback>();
        let playing = |app: &App| app.world().resource::<ReplayPlayback>().playing;

        send_key_event(&mut app, KeyCode::Space, ButtonState::Pressed, false);
        app.update();
        assert!(playing(&app));
        send_key_event(&mut app, KeyCode::Space, ButtonState::Pressed, false);
        app.update();
        assert!(!playing(&app));

        app.insert_resource(ReplayTransitionFailed);
        send_key_event(&mut app, KeyCode::Space, ButtonState::Pressed, false);
        app.update();
        assert!(!playing(&app), "Space refuses");
        set_replay_playing(app.world_mut(), true);
        assert!(!playing(&app), "the page's Play refuses");
    }

    #[test]
    fn nine_follows_the_turn_and_zero_watches_every_army() {
        use awbrn_bevy::replay::ReplayViewpoint;
        let mut app = replay_controls_test_app(2);
        app.world_mut().insert_resource(ReplayViewpoint::Spectator);

        send_key_event(&mut app, KeyCode::Digit9, ButtonState::Pressed, false);
        app.update();
        assert_eq!(
            *app.world().resource::<ReplayViewpoint>(),
            ReplayViewpoint::ActivePlayer
        );

        send_key_event(&mut app, KeyCode::Numpad0, ButtonState::Pressed, false);
        app.update();
        assert_eq!(
            *app.world().resource::<ReplayViewpoint>(),
            ReplayViewpoint::Spectator
        );

        // Tab is the page's: it leaves the board.
        send_key_event(&mut app, KeyCode::Tab, ButtonState::Pressed, false);
        app.update();
        assert_eq!(
            *app.world().resource::<ReplayViewpoint>(),
            ReplayViewpoint::Spectator
        );
    }

    #[test]
    fn replay_repeat_presses_advance_one_action_each() {
        let mut app = replay_controls_test_app(3);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, false);
        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, true);
        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, true);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 3);
    }

    #[test]
    fn replay_ignores_unrelated_and_release_events() {
        let mut app = replay_controls_test_app(2);

        send_key_event(&mut app, KeyCode::Space, ButtonState::Pressed, false);
        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Released, false);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 0);
    }

    #[test]
    fn replay_repeat_events_stop_at_end_until_release() {
        let mut app = replay_controls_test_app(1);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, false);
        app.update();
        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, true);
        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, true);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);
    }

    #[test]
    fn replay_release_clears_end_suppression() {
        let mut app = replay_controls_test_app(1);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, false);
        app.update();
        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, true);
        app.update();
        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Released, false);
        app.update();

        app.world_mut()
            .resource_mut::<ReplayState>()
            .next_action_index = 0;
        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, false);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);
    }

    /// A press while a move is shown finishes it and steps on, so every
    /// press counts.
    #[test]
    fn replay_presses_during_a_shown_move_each_step() {
        let mut app = replay_controls_test_app_with_actions(vec![
            test_move_action(),
            test_replay_action(),
            test_replay_action(),
        ]);

        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, false);
        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, true);
        send_key_event(&mut app, KeyCode::ArrowRight, ButtonState::Pressed, true);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 3);
    }

    #[test]
    fn replay_left_rewinds_one_action_boundary() {
        let (mut app, _) = replay_rewind_controls_test_app();
        app.world_mut()
            .resource_mut::<ReplayState>()
            .next_action_index = 2;

        send_key_event(&mut app, KeyCode::ArrowLeft, ButtonState::Pressed, false);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);
    }

    #[test]
    fn replay_left_stops_at_the_initial_boundary() {
        let (mut app, _) = replay_rewind_controls_test_app();

        send_key_event(&mut app, KeyCode::ArrowLeft, ButtonState::Pressed, false);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 0);
    }

    #[test]
    fn replay_left_repeat_rewinds_one_action_boundary() {
        let (mut app, _) = replay_rewind_controls_test_app();
        app.world_mut()
            .resource_mut::<ReplayState>()
            .next_action_index = 2;

        send_key_event(&mut app, KeyCode::ArrowLeft, ButtonState::Pressed, true);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);
    }

    /// A step back during a watched step finishes the step, then rewinds.
    #[test]
    fn replay_left_during_a_watched_step_finishes_it_then_rewinds() {
        let (mut app, replay) = replay_rewind_controls_test_app();
        for index in 0..replay.turns.len() {
            ReplayTurnCommand { index }.apply(app.world_mut());
            if app.world().resource::<ReplayAdvanceLock>().is_active() {
                break;
            }
        }
        assert!(app.world().resource::<ReplayAdvanceLock>().is_active());
        app.world_mut()
            .resource_mut::<ReplayState>()
            .next_action_index = 2;

        send_key_event(&mut app, KeyCode::ArrowLeft, ButtonState::Pressed, true);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 1);
        assert!(!app.world().resource::<ReplayAdvanceLock>().is_active());
    }

    #[test]
    fn replay_left_keeps_index_when_rewind_source_is_missing() {
        let mut app = replay_controls_test_app(3);
        app.world_mut()
            .resource_mut::<ReplayState>()
            .next_action_index = 2;

        send_key_event(&mut app, KeyCode::ArrowLeft, ButtonState::Pressed, false);
        app.update();

        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 2);
    }

    /// Where every unit on the board stands, once whatever is shown has
    /// finished.
    fn units_at_rest(app: &mut App) -> Vec<(u32, MapPosition)> {
        FinishPresentation.apply(app.world_mut());
        let world = app.world_mut();
        let mut units: Vec<_> = world
            .query::<(&UnitId, &MapPosition)>()
            .iter(world)
            .map(|(id, position)| (id.0.get(), *position))
            .collect();
        units.sort_by_key(|(id, _)| *id);
        units
    }

    fn rewind_app_at(index: u32) -> App {
        let (mut app, _) = replay_navigation_test_app();
        ReplaySeekCommand {
            target_index: index,
        }
        .apply(app.world_mut());
        app
    }

    /// Steps pressed faster than frames each move the archive one action,
    /// back as well as on, in the order they were pressed, and the board
    /// stands where a seek to the same place would leave it.
    #[test]
    fn every_key_step_in_one_frame_counts_in_its_order() {
        for (from, keys, to) in [
            (6, &[KeyCode::ArrowLeft; 5][..], 1),
            (1, &[KeyCode::ArrowRight; 5][..], 6),
            (
                4,
                &[KeyCode::ArrowLeft, KeyCode::ArrowLeft, KeyCode::ArrowRight][..],
                3,
            ),
            (2, &[KeyCode::ArrowLeft; 5][..], 0),
        ] {
            let mut app = rewind_app_at(from);
            for &key in keys {
                send_key_event(&mut app, key, ButtonState::Pressed, false);
            }
            app.update();
            assert_eq!(
                app.world().resource::<ReplayState>().next_action_index,
                to,
                "{keys:?} from {from}"
            );
            assert_eq!(
                units_at_rest(&mut app),
                units_at_rest(&mut rewind_app_at(to)),
                "{keys:?} from {from}"
            );
        }
    }

    /// The page's steps and turns asked for in one frame each start from where
    /// the one before left the archive.
    #[test]
    fn every_step_and_turn_asked_for_in_one_frame_counts_in_its_order() {
        let arrive = |from: u32, targets: &[ReplayTarget]| {
            let mut app = rewind_app_at(from);
            assert!(!app.world().resource::<ReplayOutline>().0.is_empty());
            for &target in targets {
                app.world_mut().write_message(ReplayNavigate { target });
            }
            app.update();
            let index = app.world().resource::<ReplayState>().next_action_index;
            (index, units_at_rest(&mut app))
        };

        let (index, units) = arrive(
            0,
            &[
                ReplayTarget::Action(1),
                ReplayTarget::Action(-1),
                ReplayTarget::Action(-1),
                ReplayTarget::Action(1),
            ],
        );
        assert_eq!(index, 1);
        assert_eq!(units, units_at_rest(&mut rewind_app_at(1)));

        let two_turns = arrive(0, &[ReplayTarget::Turn(2)]);
        assert!(two_turns.0 > 0);
        assert_eq!(arrive(0, &[ReplayTarget::Turn(1); 2]), two_turns);
        let back = arrive(two_turns.0, &[ReplayTarget::Turn(-2)]);
        assert_eq!(arrive(two_turns.0, &[ReplayTarget::Turn(-1); 2]), back);
    }

    #[test]
    fn a_step_to_the_next_boundary_is_watched_and_a_jump_there_is_not() {
        let arrive = |target: fn(u32) -> ReplayTarget| {
            let (mut app, replay) = replay_navigation_test_app();
            let watched = replay
                .turns
                .iter()
                .position(action_requires_path_animation)
                .unwrap();
            ReplaySeekCommand {
                target_index: watched as u32,
            }
            .apply(app.world_mut());
            app.world_mut().write_message(ReplayNavigate {
                target: target(watched as u32 + 1),
            });
            app.update();
            assert_eq!(
                app.world().resource::<ReplayState>().next_action_index as usize,
                watched + 1
            );
            app.world().resource::<ReplayAdvanceLock>().is_active()
        };

        assert!(arrive(ReplayTarget::Boundary));
        assert!(!arrive(ReplayTarget::Jump));
    }

    #[test]
    fn a_jump_asked_for_while_a_step_is_watched_lands_in_the_same_update() {
        let (mut app, replay) = replay_navigation_test_app();
        let watched = replay
            .turns
            .iter()
            .position(action_requires_path_animation)
            .unwrap();
        ReplaySeekCommand {
            target_index: watched as u32,
        }
        .apply(app.world_mut());
        app.world_mut().write_message(ReplayNavigate {
            target: ReplayTarget::Boundary(watched as u32 + 1),
        });
        app.update();
        let walker = app
            .world()
            .resource::<ReplayAdvanceLock>()
            .active_entity()
            .expect("the step is being watched");
        app.add_observer(crate::core::on_map_position_insert);
        let size = crate::core::VisualFootprint {
            width: 23.0,
            height: 24.0,
            z_index: 0,
        };
        app.world_mut()
            .entity_mut(walker)
            .insert((size, Transform::default()));

        app.world_mut().write_message(ReplayNavigate {
            target: ReplayTarget::Jump(watched as u32 + 5),
        });
        app.update();

        assert_eq!(
            app.world().resource::<ReplayState>().next_action_index as usize,
            watched + 5
        );
        assert!(!app.world().resource::<ReplayAdvanceLock>().is_active());
        assert!(
            app.world()
                .get::<UnitPathAnimation>(walker)
                .is_none_or(|animation| animation.path.len() < 2),
            "the walk is over, so it cannot carry the unit on past the jump"
        );
        let world = app.world();
        assert_eq!(
            world.get::<Transform>(walker).unwrap().translation,
            crate::core::coords::map_position_to_world_translation(
                &size,
                *world.get::<MapPosition>(walker).unwrap(),
                world.resource::<GameMap>(),
            ),
            "the walker stands on its tile rather than part-way along the walk"
        );
    }

    /// A move's course is framed only for a mover the viewer sees.
    #[test]
    fn an_archived_move_is_framed_only_for_a_mover_in_sight() {
        let action = test_move_action();
        assert_eq!(
            crate::modes::replay::beats::archived_action_tiles(&action, None, |_| true),
            [awbrn_map::Pos::new(2, 2), awbrn_map::Pos::new(3, 2)]
        );
        assert!(
            crate::modes::replay::beats::archived_action_tiles(&action, None, |_| false).is_empty()
        );
    }

    /// A line picked in the log does not frame the course of a unit that
    /// crossed tiles in sight unseen, such as a submerged Sub: the camera
    /// going there would give it away.
    #[test]
    fn a_log_line_does_not_frame_a_hidden_movers_course() {
        let framed = |mover_seen: bool| {
            let mut world = framing_world(test_move_action());
            let (seen, unseen): (&[u32], &[u32]) =
                if mover_seen { (&[1], &[]) } else { (&[], &[1]) };
            let spectator = awbrn_bevy::replay::ReplayViewpoint::Spectator;
            give_sight(&mut world, spectator, seen, unseen, &[]);
            frames_sent(world)
        };
        assert_eq!(framed(true), 1);
        assert_eq!(framed(false), 0);
    }

    /// Only a jump followed by another jump is passed over: a step asked for
    /// after a jump steps from where the jump landed, and is watched.
    #[test]
    fn a_step_after_a_jump_in_one_frame_starts_where_the_jump_lands() {
        let (mut app, replay) = replay_navigation_test_app();
        let watched = replay
            .turns
            .iter()
            .position(action_requires_path_animation)
            .unwrap() as u32;
        for target in [ReplayTarget::Jump(watched), ReplayTarget::Action(1)] {
            app.world_mut().write_message(ReplayNavigate { target });
        }
        app.update();
        assert_eq!(
            app.world().resource::<ReplayState>().next_action_index,
            watched + 1
        );
        assert!(app.world().resource::<ReplayAdvanceLock>().is_active());
    }

    /// A mover gone from the board by the time its line is picked, such as a
    /// submerged Sub the counter sank, is framed only for a viewer the
    /// archive showed it to as it moved.
    #[test]
    fn a_log_line_frames_a_gone_mover_only_for_a_viewer_shown_it() {
        use awbrn_bevy::replay::ReplayViewpoint;
        use awbw_replay::Hidden;
        use awbw_replay::turn_models::TargetedPlayer;

        let framed = |viewpoint: ReplayViewpoint| {
            let Action::Move(mut move_action) = test_move_action() else {
                unreachable!()
            };
            let shown = move_action
                .unit
                .swap_remove(&TargetedPlayer::Global)
                .unwrap();
            move_action.unit = [
                (TargetedPlayer::Player(AwbwGamePlayerId::new(1)), shown),
                (
                    TargetedPlayer::Player(AwbwGamePlayerId::new(2)),
                    Hidden::Hidden,
                ),
            ]
            .into();
            let mut world = framing_world(Action::Move(move_action));
            // The mover is no longer on the board.
            world.insert_resource(viewpoint);
            frames_sent(world)
        };
        assert_eq!(framed(seat("1")), 1);
        assert_eq!(framed(seat("2")), 0);
        assert_eq!(framed(ReplayViewpoint::Spectator), 1);
    }

    /// A world on a 30 tile square map whose archive is `action` alone, for
    /// picking its line in the log.
    fn framing_world(action: Action) -> World {
        let mut world = World::new();
        let mut map = GameMap::default();
        map.set(AwbrnMap::new(
            awbrn_map::Dimensions::new(30, 30),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        world.insert_resource(map);
        world.insert_resource(crate::core::view::Viewport::from_physical(64, 64, 1.0));
        world.insert_resource(crate::core::view::ViewTransform {
            center: Vec2::new(200.0, -200.0),
            scale: 1.0,
        });
        world.init_resource::<crate::features::camera::FollowAsked>();
        world.init_resource::<Messages<crate::features::CameraCommand>>();
        world.insert_resource(LoadedReplay(crate::replay_archive::ReplayArchive::Awbw(
            AwbwReplay {
                games: Vec::new(),
                turns: vec![action],
                turn_starts: Vec::new(),
            },
        )));
        world.init_resource::<StrongIdMap<UnitId>>();
        world
    }

    /// How many places picking the first line of the log asks the camera
    /// for.
    fn frames_sent(mut world: World) -> usize {
        crate::modes::replay::timeline::ShowArchivedAction { boundary: 1 }.apply(&mut world);
        world
            .resource_mut::<Messages<crate::features::CameraCommand>>()
            .drain()
            .filter(|command| matches!(command, crate::features::CameraCommand::ShowLogLine { .. }))
            .count()
    }

    /// A world for picking a log line as `viewpoint`, on a map the viewer
    /// sees all of, with `units` on the board and seen there.
    fn log_viewer_world(viewpoint: awbrn_bevy::replay::ReplayViewpoint, units: &[u32]) -> World {
        let mut world = World::new();
        world.init_resource::<StrongIdMap<UnitId>>();
        give_sight(&mut world, viewpoint, units, &[], &[]);
        world
    }

    /// Seat the viewer at `viewpoint` on a 30 tile square map they see all
    /// of but the `fogged` tiles, with the `seen` and `unseen` units on the
    /// board, as a submerged Sub stands unseen on a tile in sight.
    fn give_sight(
        world: &mut World,
        viewpoint: awbrn_bevy::replay::ReplayViewpoint,
        seen: &[u32],
        unseen: &[u32],
        fogged: &[awbrn_map::Pos],
    ) {
        world.insert_resource(viewpoint);
        let mut viewer = crate::features::visibility::ViewerVisibility::default();
        viewer.reset(true, awbrn_map::Dimensions::new(30, 30));
        for x in 0..30 {
            for y in 0..30 {
                let tile = awbrn_map::Pos::new(x, y);
                if !fogged.contains(&tile) {
                    viewer.set_tile_visible(tile);
                }
            }
        }
        for &unit in seen.iter().chain(unseen) {
            world.spawn(UnitId(awvm::semantic::UnitId::new(unit)));
        }
        for &unit in seen {
            viewer.set_unit_visible(awvm::semantic::UnitId::new(unit));
        }
        world.insert_resource(viewer);
    }

    fn seat(id: &str) -> awbrn_bevy::replay::ReplayViewpoint {
        awbrn_bevy::replay::ReplayViewpoint::Player(awvm::semantic::PlayerId::from(id))
    }

    /// A Sub that crossed the sea submerged and surfaced beside the viewer's
    /// ship is framed where it surfaced: its owner's row shows its whole
    /// route, but the viewer's shows only the end of it.
    #[test]
    fn a_log_line_frames_only_the_course_the_viewer_was_shown() {
        use awbw_replay::turn_models::{PathTile, TargetedPlayer};

        let Action::Move(mut move_action) = test_move_action() else {
            unreachable!()
        };
        let shown = move_action
            .unit
            .swap_remove(&TargetedPlayer::Global)
            .unwrap();
        let owner = TargetedPlayer::Player(AwbwGamePlayerId::new(1));
        let watcher = TargetedPlayer::Player(AwbwGamePlayerId::new(2));
        move_action.unit = [(owner, shown.clone()), (watcher, shown)].into();
        let course = |seen: [bool; 3]| {
            seen.into_iter()
                .zip(2..)
                .map(|(unit_visible, x)| PathTile {
                    unit_visible,
                    x,
                    y: 2,
                })
                .collect::<Vec<_>>()
        };
        move_action.paths = [
            (owner, course([true; 3])),
            (watcher, course([false, false, true])),
        ]
        .into();
        let action = Action::Move(move_action);

        let tiles = |viewpoint| {
            let world = log_viewer_world(viewpoint, &[1]);
            crate::modes::replay::timeline::viewer_action_tiles(&world, &action)
        };
        let at = |x| awbrn_map::Pos::new(x, 2);
        assert_eq!(tiles(seat("2")), [at(4)]);
        assert_eq!(tiles(seat("1")), [at(2), at(3), at(4)]);
        assert_eq!(
            tiles(awbrn_bevy::replay::ReplayViewpoint::Spectator),
            [at(2), at(3), at(4)]
        );
    }

    /// A mover hidden in the row for everyone and shown in the viewer's own
    /// is framed along the course in the viewer's row, the one shown with it.
    #[test]
    fn a_log_line_frames_the_course_shown_with_the_mover() {
        use awbw_replay::turn_models::{PathTile, TargetedPlayer};

        let Action::Move(mut move_action) = test_move_action() else {
            unreachable!()
        };
        let shown = move_action
            .unit
            .swap_remove(&TargetedPlayer::Global)
            .unwrap();
        let watcher = TargetedPlayer::Player(AwbwGamePlayerId::new(2));
        move_action.unit = [
            (TargetedPlayer::Global, awbw_replay::Hidden::Hidden),
            (watcher, shown),
        ]
        .into();
        let course = |y| {
            (2..5)
                .map(|x| PathTile {
                    unit_visible: true,
                    x,
                    y,
                })
                .collect::<Vec<_>>()
        };
        move_action.paths = [(TargetedPlayer::Global, course(5)), (watcher, course(2))].into();
        let action = Action::Move(move_action);

        let world = log_viewer_world(seat("2"), &[1]);
        let at = |x| awbrn_map::Pos::new(x, 2);
        assert_eq!(
            crate::modes::replay::timeline::viewer_action_tiles(&world, &action),
            [at(2), at(3), at(4)]
        );
    }

    /// A unit as one side of an archived shot sees it.
    fn combat_unit(
        id: u32,
        x: u32,
        y: u32,
    ) -> awbw_replay::Masked<awbw_replay::turn_models::CombatUnit> {
        awbw_replay::Masked::Visible(awbw_replay::turn_models::CombatUnit {
            units_ammo: 0,
            units_hit_points: None,
            units_id: awbw_replay::AwbwUnitId::new(id),
            units_x: x,
            units_y: y,
        })
    }

    /// An archived shot, after `course` when the attacker moved first, with
    /// an attacker and a defender per row of the archive.
    fn shot(
        course: Option<awbw_replay::turn_models::MoveAction>,
        rows: Vec<(
            awbw_replay::turn_models::TargetedPlayer,
            awbw_replay::Masked<awbw_replay::turn_models::CombatUnit>,
            awbw_replay::Masked<awbw_replay::turn_models::CombatUnit>,
        )>,
    ) -> Action {
        use awbw_replay::turn_models::{
            CombatInfo, CombatInfoVision, CopValueInfo, CopValues, FireAction,
        };
        let cop = |id: u32| CopValueInfo {
            player_id: AwbwGamePlayerId::new(id),
            cop_value: 0,
            tag_value: None,
        };
        Action::Fire {
            move_action: course,
            fire_action: FireAction {
                combat_info_vision: rows
                    .into_iter()
                    .map(|(row, attacker, defender)| {
                        let combat_info = CombatInfo { attacker, defender };
                        (
                            row,
                            CombatInfoVision {
                                has_vision: true,
                                combat_info,
                            },
                        )
                    })
                    .collect(),
                cop_values: CopValues {
                    attacker: cop(1),
                    defender: cop(3),
                },
                eliminated: None,
            },
        }
    }

    /// A shot at a unit hidden from the viewer, in a match of three, frames
    /// the attacker they saw fire and not the tile of the unit it hit.
    #[test]
    fn a_log_line_does_not_frame_a_defender_hidden_from_the_viewer() {
        use awbw_replay::Masked;
        use awbw_replay::turn_models::TargetedPlayer;

        let row = |id: u32, defender| {
            let row = TargetedPlayer::Player(AwbwGamePlayerId::new(id));
            (row, combat_unit(1, 1, 1), defender)
        };
        let action = shot(
            None,
            vec![
                row(1, combat_unit(2, 5, 5)),
                row(3, combat_unit(2, 5, 5)),
                row(2, Masked::Masked),
            ],
        );

        let tiles = |viewpoint, units: &[u32]| {
            let world = log_viewer_world(viewpoint, units);
            crate::modes::replay::timeline::viewer_action_tiles(&world, &action)
        };
        let attacker = awbrn_map::Pos::new(1, 1);
        let defender = awbrn_map::Pos::new(5, 5);
        assert_eq!(tiles(seat("2"), &[1]), [attacker]);
        assert_eq!(tiles(seat("1"), &[1, 2]), [attacker, defender]);
        assert_eq!(
            tiles(awbrn_bevy::replay::ReplayViewpoint::Spectator, &[1, 2]),
            [attacker, defender]
        );
    }

    /// A line picked in the log frames only what the viewer sees now: not a
    /// firer that stands on the board unseen, as a submerged Sub does, nor
    /// its course, nor any tile of the action in fog.
    #[test]
    fn a_log_line_frames_nothing_the_viewer_does_not_see() {
        use awbrn_bevy::replay::ReplayViewpoint;
        use awbrn_map::Pos;
        use awbw_replay::turn_models::TargetedPlayer;

        let Action::Move(course) = test_move_action() else {
            unreachable!()
        };
        // Unit 1 walks (2,2) to (3,2) and fires on unit 2 at (5,5).
        let action = shot(
            Some(course),
            vec![(
                TargetedPlayer::Global,
                combat_unit(1, 3, 2),
                combat_unit(2, 5, 5),
            )],
        );
        const WALKED: Pos = Pos::new(2, 2);
        const FIRED: Pos = Pos::new(3, 2);
        const HIT: Pos = Pos::new(5, 5);
        // The units seen, those on the board unseen, the tiles in fog, and
        // the tiles framed.
        type Case = (
            &'static [u32],
            &'static [u32],
            &'static [Pos],
            &'static [Pos],
        );
        let cases: [Case; 4] = [
            (&[1, 2], &[], &[], &[WALKED, FIRED, FIRED, HIT]),
            (&[2], &[1], &[], &[HIT]),
            (&[1, 2], &[], &[WALKED, HIT], &[FIRED, FIRED]),
            (&[1, 2], &[], &[FIRED], &[WALKED, HIT]),
        ];
        for viewpoint in [seat("2"), ReplayViewpoint::Spectator] {
            for (seen, unseen, fogged, framed) in cases {
                let mut world = World::new();
                world.init_resource::<StrongIdMap<UnitId>>();
                give_sight(&mut world, viewpoint.clone(), seen, unseen, fogged);
                assert_eq!(
                    crate::modes::replay::timeline::viewer_action_tiles(&world, &action),
                    framed,
                    "{viewpoint:?} seeing {seen:?} with {fogged:?} in fog"
                );
            }
        }
    }

    /// A shot at a pipe seam by a unit hidden from the viewer as it fired, in
    /// a match of three, frames the seam it hit and not the tile it fired
    /// from.
    #[test]
    fn a_log_line_does_not_frame_a_seam_attacker_hidden_from_the_viewer() {
        use awbw_replay::Masked;
        use awbw_replay::turn_models::{
            AttackSeamAction, AttackSeamCombat, CombatUnit, TargetedPlayer,
        };

        let row = |id: u32, attacker: Masked<CombatUnit>| {
            (
                TargetedPlayer::Player(AwbwGamePlayerId::new(id)),
                AttackSeamCombat {
                    has_vision: true,
                    combat_info: attacker,
                },
            )
        };
        let attacker = || {
            Masked::Visible(CombatUnit {
                units_ammo: 0,
                units_hit_points: None,
                units_id: awbw_replay::AwbwUnitId::new(1),
                units_x: 1,
                units_y: 1,
            })
        };
        let action = Action::AttackSeam {
            move_action: None,
            attack_seam_action: AttackSeamAction {
                unit: [
                    row(1, attacker()),
                    row(3, attacker()),
                    row(2, Masked::Masked),
                ]
                .into(),
                buildings_hit_points: 50,
                buildings_terrain_id: 113,
                seam_x: 5,
                seam_y: 5,
            },
        };

        let tiles = |viewpoint, units: &[u32]| {
            let world = log_viewer_world(viewpoint, units);
            crate::modes::replay::timeline::viewer_action_tiles(&world, &action)
        };
        let attacker = awbrn_map::Pos::new(1, 1);
        let seam = awbrn_map::Pos::new(5, 5);
        // Not even once it is in their sight: the line shows the shot as
        // they were shown it.
        assert_eq!(tiles(seat("2"), &[]), [seam]);
        assert_eq!(tiles(seat("2"), &[1]), [seam]);
        assert_eq!(tiles(seat("1"), &[1]), [attacker, seam]);
        assert_eq!(
            tiles(awbrn_bevy::replay::ReplayViewpoint::Spectator, &[1]),
            [attacker, seam]
        );
        // A firer the rows show, standing on the board out of the viewer's
        // sight as a submerged Sub does, is not framed.
        for viewpoint in [seat("3"), awbrn_bevy::replay::ReplayViewpoint::Spectator] {
            let mut world = World::new();
            world.init_resource::<StrongIdMap<UnitId>>();
            give_sight(&mut world, viewpoint, &[], &[1], &[]);
            assert_eq!(
                crate::modes::replay::timeline::viewer_action_tiles(&world, &action),
                [seam]
            );
        }
    }

    #[test]
    fn a_frame_shows_the_newest_of_the_jumps_sent_before_it() {
        let (mut app, _) = replay_navigation_test_app();
        for index in [9, 12] {
            app.world_mut().write_message(ReplayNavigate {
                target: ReplayTarget::Jump(index),
            });
        }
        app.update();
        assert_eq!(app.world().resource::<ReplayState>().next_action_index, 12);
    }

    #[test]
    fn a_jump_is_reported_in_the_update_that_makes_it() {
        let (mut app, _) = replay_rewind_controls_test_app();
        let reported = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = std::sync::Arc::clone(&reported);
        app.add_plugins((bevy::state::app::StatesPlugin, bevy::time::TimePlugin))
            .insert_state(crate::core::AppState::InGame)
            .insert_state(crate::core::GameMode::Replay)
            .add_plugins(crate::modes::replay::ReplayPlugin)
            .insert_resource(
                EventSink::<crate::features::event_bus::ReplayPositionChanged>::new(
                    move |position| sink.lock().unwrap().push(position.index),
                ),
            );
        app.update();
        reported.lock().unwrap().clear();

        app.world_mut().write_message(ReplayNavigate {
            target: ReplayTarget::Jump(9),
        });
        app.update();
        assert_eq!(*reported.lock().unwrap(), vec![9]);
    }

    fn replay_navigation_test_app() -> (App, AwbwReplay) {
        let (mut app, replay) = replay_rewind_controls_test_app();
        app.add_message::<ReplayNavigate>();
        app.init_resource::<ReplayOutline>();
        app.add_systems(Update, handle_replay_navigation);
        (app, replay)
    }

    fn replay_controls_test_app(action_count: usize) -> App {
        replay_controls_test_app_with_actions(vec![test_replay_action(); action_count])
    }

    fn replay_controls_test_app_with_actions(actions: Vec<Action>) -> App {
        let mut app = App::new();
        app.add_message::<KeyboardInput>();
        app.add_systems(Update, handle_replay_controls);
        app.insert_resource(ReplayState::default());
        app.insert_resource(ReplayAdvanceLock::default());
        app.insert_resource(StrongIdMap::<UnitId>::default());
        app.insert_resource(LoadedReplay(crate::replay_archive::ReplayArchive::Awbw(
            AwbwReplay {
                games: Vec::new(),
                turns: actions,
                turn_starts: Vec::new(),
            },
        )));
        app.init_resource::<crate::features::visibility::ViewerVisibility>();
        app.init_resource::<crate::features::visibility::FriendlyFactions>();
        app.init_resource::<awbrn_bevy::replay::ReplayTerrainKnowledge>();
        app.init_resource::<awbrn_bevy::replay::RecipientObservations>();
        app.init_resource::<awbrn_bevy::replay::ReplayViewpoint>();
        app.init_resource::<awbrn_bevy::replay::ReplayPlayerRegistry>();
        app
    }

    fn replay_rewind_controls_test_app() -> (App, AwbwReplay) {
        let replay_bytes = std::fs::read(replay_fixture_path("1362397.zip")).unwrap();
        let replay = ReplayParser::new().parse(&replay_bytes).unwrap();
        let map_data: AwbwMapData =
            serde_json::from_slice(&std::fs::read(map_fixture_path("162795.json")).unwrap())
                .unwrap();
        let adapter = RecordedAdapter::new(&replay, &map_data).unwrap();
        let mut graphical_map = AwbwMap::try_from(&map_data).unwrap();
        apply_replay_building_overrides(
            &mut graphical_map,
            &replay.games.first().unwrap().buildings,
        );

        let mut app = App::new();
        app.add_plugins(GameWorldPlugin);
        app.add_message::<KeyboardInput>();
        app.add_systems(Update, handle_replay_controls);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(AwbrnMap::from_map(&graphical_map));
        app.insert_resource(LoadedReplay(crate::replay_archive::ReplayArchive::Awbw(
            replay.clone(),
        )));
        app.insert_resource(
            crate::modes::replay::presentation::ReplayTransitionSource::new(adapter),
        );
        initialize_loaded_replay_world(app.world_mut());
        (app, replay)
    }

    fn replay_fixture_path(file_name: &str) -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/replays")
            .join(file_name)
    }

    fn map_fixture_path(file_name: &str) -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/maps")
            .join(file_name)
    }

    fn send_key_event(app: &mut App, key_code: KeyCode, state: ButtonState, repeat: bool) {
        app.world_mut().write_message(KeyboardInput {
            key_code,
            logical_key: Key::Unidentified(NativeKey::Unidentified),
            state,
            text: None,
            repeat,
            window: Entity::PLACEHOLDER,
        });
    }

    fn test_replay_action() -> Action {
        Action::Power(PowerAction {
            player_id: AwbwGamePlayerId::new(1),
            co_name: "Test CO".to_string(),
            co_power: "N".to_string(),
            power_name: "Test Power".to_string(),
            players_cop: 0,
            global: None,
            hp_change: None,
            unit_replace: None,
            unit_add: None,
            player_replace: None,
            missile_coords: None,
            weather: None,
        })
    }

    fn test_move_action() -> Action {
        use awbw_replay::turn_models::{MoveAction, PathTile, TargetedPlayer, UnitProperty};
        use awbw_replay::{Hidden, Masked};
        Action::Move(MoveAction {
            unit: [(
                TargetedPlayer::Global,
                Hidden::Visible(UnitProperty {
                    units_id: awbw_replay::AwbwUnitId::new(1),
                    units_games_id: Some(1),
                    units_players_id: AwbwGamePlayerId::new(1),
                    units_name: awbw_types::AwbwUnitKind::Infantry,
                    units_movement_points: Some(3),
                    units_vision: Some(2),
                    units_fuel: Some(99),
                    units_fuel_per_turn: Some(0),
                    units_sub_dive: "N".to_string(),
                    units_ammo: Some(0),
                    units_short_range: Some(0),
                    units_long_range: Some(0),
                    units_second_weapon: Some("N".to_string()),
                    units_symbol: Some("G".to_string()),
                    units_cost: Some(1000),
                    units_movement_type: "F".to_string(),
                    units_x: Some(3),
                    units_y: Some(2),
                    units_moved: Some(1),
                    units_capture: Some(0),
                    units_fired: Some(0),
                    units_hit_points: serde_json::from_value(serde_json::json!(10)).unwrap(),
                    units_cargo1_units_id: Masked::Masked,
                    units_cargo2_units_id: Masked::Masked,
                    units_carried: Some("N".to_string()),
                    countries_code: awbrn_types::PlayerFaction::OrangeStar,
                }),
            )]
            .into(),
            paths: [(
                TargetedPlayer::Global,
                vec![
                    PathTile {
                        unit_visible: true,
                        x: 2,
                        y: 2,
                    },
                    PathTile {
                        unit_visible: true,
                        x: 3,
                        y: 2,
                    },
                ],
            )]
            .into(),
            dist: 1,
            trapped: false,
            discovered: None,
        })
    }
}
