pub mod beats;
pub mod bootstrap;
pub mod controls;
pub mod navigation;
pub mod playback;
pub mod presentation;
pub(crate) mod roster;
pub(crate) mod state;
pub mod timeline;

use crate::core::AppState;
use crate::core::frame::{FrameSet, ModeSystems};
use crate::features::event_bus::{EventSink, ReplayPositionChanged, ReplayViewpointChanged};
use crate::features::input::PointerSet;
use awbrn_bevy::replay::{ReplayViewpoint, refresh_viewer_visibility};
use bevy::prelude::*;

#[derive(Debug)]
pub struct ReplayPlugin;

impl Plugin for ReplayPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<presentation::ReplayAdvanceLock>()
            .init_resource::<beats::ArchivedStrike>()
            .init_resource::<playback::ReplayPlayback>()
            .init_resource::<playback::StepShown>()
            .init_resource::<timeline::ReplayOutline>()
            .add_message::<timeline::ReplayNavigate>()
            .add_plugins(navigation::NavigationPlugin)
            .add_observer(presentation::on_new_day)
            // What one board was showing is not the next board's. It takes
            // the world to despawn what was shown and to reset the advance
            // lock, the archived strike, a failed transition and playback.
            .add_systems(
                OnExit(AppState::InGame),
                beats::drop_presentation.in_set(crate::core::board_scope::BoardExit::Clear),
            )
            // A beat plays in every mode that presents actions: a replay, a
            // planned order, a live one. Its walk is over before it starts.
            // What a beat commits is projected and drawn in its frame.
            .add_systems(
                Update,
                beats::run_action_beats
                    .in_set(PointerSet::Consume)
                    .after(navigation::animate_unit_paths)
                    .run_if(resource_exists::<crate::visuals::effects::EffectsEnabled>)
                    .run_if(in_state(AppState::InGame)),
            )
            // A step skimmed is asked for once the beats and the frame's
            // input are done with; the camera takes the ask the next frame.
            .add_systems(
                Update,
                crate::features::camera::follow_after_skimming
                    .in_set(FrameSet::Apply)
                    .run_if(resource_exists::<crate::visuals::effects::EffectsEnabled>)
                    .run_if(in_state(AppState::InGame)),
            )
            .add_systems(
                Update,
                (
                    (
                        // A followed viewpoint changes seat when the turn
                        // does, so the report is owed to a new turn as much
                        // as to a new viewpoint. It reports what the frame
                        // before left, ahead of this frame's keys: a seat
                        // they pick is reported the next frame.
                        controls::emit_replay_viewpoint
                            .run_if(resource_exists::<EventSink<ReplayViewpointChanged>>)
                            .run_if(resource_changed::<ReplayViewpoint>.or_else(
                                resource_exists_and_changed::<awbrn_bevy::replay::ReplayState>,
                            )),
                        // After the roster is told of the page's colors,
                        // which reads the seat before this frame's keys move
                        // it.
                        controls::handle_replay_controls
                            .after(crate::features::player_roster::emit_player_roster),
                        // Switching viewpoint re-selects a recipient
                        // projection the ECS was already reconciled from;
                        // nothing recomputes vision. What the board was
                        // showing is finished first (see `switch_viewpoint`).
                        // After the keys that pick a seat, and the steps they
                        // ask for, and before anything reads the board
                        // through it.
                        switch_viewpoint.run_if(resource_changed::<ReplayViewpoint>),
                    )
                        .chain()
                        .in_set(FrameSet::Ingest),
                    // A jump that cuts a walk short has its transitions
                    // applied before the walk is ended, so the unit's
                    // projected state is synced once the walk is gone. The
                    // camera reads a line picked in the log in the update it
                    // is picked, so a seek after it finds it waiting and
                    // drops it (see `camera::forget_stale_asks`). A playing
                    // archive steps on its own once the board is free, and
                    // before the camera takes its input, so the camera
                    // follows a step in the frame it is taken, as it follows
                    // a key's.
                    (timeline::handle_replay_navigation, playback::autoplay)
                        .chain()
                        .in_set(FrameSet::Step),
                    // The controls redraw from the position, so the position
                    // is reported after everything that could have moved it.
                    timeline::emit_replay_position
                        .in_set(PointerSet::Consume)
                        .after(beats::run_action_beats)
                        .run_if(resource_exists::<EventSink<ReplayPositionChanged>>)
                        .run_if(
                            resource_exists_and_changed::<awbrn_bevy::replay::ReplayState>
                                .or_else(resource_exists_and_changed::<timeline::ReplayOutline>)
                                .or_else(resource_changed::<playback::ReplayPlayback>),
                        ),
                )
                    .in_set(ModeSystems::Replay),
            );
    }
}

/// Draw the board through the newly selected seat.
///
/// A beat or a walk under way was planned from the last seat's sight: its
/// reticles, explosions and marks would go on showing the new seat places it
/// cannot see. It is finished first, with its action's state applied, as a
/// press during it finishes it.
pub(crate) fn switch_viewpoint(world: &mut World) {
    controls::finish_presentation(world);
    refresh_viewer_visibility(world);
}
