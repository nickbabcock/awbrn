//! An archive playing itself, and how fast its moves go.
//!
//! A playing archive steps on its own once what it shows is over, after a
//! short hold so one action reads apart from the next. A step the viewer asks
//! for stops it, as does the end of the archive.

use std::time::Duration;

use awbrn_bevy::replay::ReplayState;
use bevy::prelude::*;

use crate::loading::LoadedReplay;
use crate::modes::replay::controls::{ReplayAdvanceResult, advance_replay_action};
use crate::modes::replay::presentation::ReplayAdvanceLock;

/// How fast an archive's moves go, as a multiple of a unit's own pace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReplaySpeed {
    One,
    #[default]
    Two,
    Four,
}

impl ReplaySpeed {
    /// The speed a control names, as the multiple it shows.
    pub fn from_multiple(multiple: u8) -> Option<Self> {
        match multiple {
            1 => Some(Self::One),
            2 => Some(Self::Two),
            4 => Some(Self::Four),
            _ => None,
        }
    }

    pub fn multiple(self) -> u8 {
        match self {
            Self::One => 1,
            Self::Two => 2,
            Self::Four => 4,
        }
    }

    /// How much faster than a unit's own pace a walk goes.
    pub fn walk_factor(self) -> f32 {
        f32::from(self.multiple())
    }

    /// How long a playing archive holds between one action shown and the
    /// next, so each reads apart: shorter as the speed goes up.
    pub fn hold(self) -> Duration {
        Duration::from_millis(match self {
            Self::One => 400,
            Self::Two => 300,
            Self::Four => 250,
        })
    }
}

/// Whether the archive is playing itself, and how fast.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ReplayPlayback {
    pub playing: bool,
    pub speed: ReplaySpeed,
}

/// Where a playing archive is in its stepping.
#[derive(Debug, Default)]
pub(crate) struct AutoplayStep {
    /// The action the last step landed on, or the one the play started
    /// from, so a step the viewer took instead is told apart and stops the
    /// play.
    landed_on: Option<u32>,
    /// Whether the last step showed anything: one that held the board.
    /// A step that showed nothing is followed at once, as the viewer had
    /// nothing to read.
    shown: bool,
    /// When the board was last free after a step that showed something.
    free_since: Option<Duration>,
}

/// Step a playing archive on once the board is free and the hold is over.
pub(crate) fn autoplay(
    mut commands: Commands,
    mut playback: ResMut<ReplayPlayback>,
    replay_state: Option<ResMut<ReplayState>>,
    loaded_replay: Option<Res<LoadedReplay>>,
    lock: Res<ReplayAdvanceLock>,
    time: Res<Time>,
    mut step: Local<AutoplayStep>,
) {
    let (Some(mut replay_state), Some(loaded_replay)) = (replay_state, loaded_replay) else {
        return;
    };
    if !playback.playing {
        *step = AutoplayStep::default();
        return;
    }
    // A play that has not stepped yet stands where it started, so a step
    // the viewer takes while the board still shows their last one stops it.
    if *step.landed_on.get_or_insert(replay_state.next_action_index)
        != replay_state.next_action_index
    {
        // The viewer stepped, or jumped: the play stops where they went.
        playback.playing = false;
        *step = AutoplayStep::default();
        return;
    }
    if lock.is_active() {
        step.shown = true;
        step.free_since = None;
        return;
    }
    let now = time.elapsed();
    let hold_over = !step.shown
        || now.saturating_sub(*step.free_since.get_or_insert(now)) >= playback.speed.hold();
    if !hold_over {
        return;
    }
    match advance_replay_action(&mut commands, &mut replay_state, &loaded_replay) {
        ReplayAdvanceResult::Exhausted => {
            playback.playing = false;
            *step = AutoplayStep::default();
        }
        ReplayAdvanceResult::Advanced | ReplayAdvanceResult::AdvancedWithLock => {
            *step = AutoplayStep {
                landed_on: Some(replay_state.next_action_index),
                shown: false,
                free_since: None,
            };
        }
    }
}

/// Start or stop the archive playing itself. Starting at the end does
/// nothing: there is nothing left to play.
pub fn set_replay_playing(world: &mut World, playing: bool) {
    let at_end = match (
        world.get_resource::<ReplayState>(),
        world.get_resource::<LoadedReplay>(),
    ) {
        (Some(state), Some(loaded)) => state.next_action_index as usize >= loaded.0.len(),
        _ => true,
    };
    let mut playback = world.resource_mut::<ReplayPlayback>();
    playback.set_if_neq(ReplayPlayback {
        playing: playing && !at_end,
        ..*playback
    });
}

/// Set how fast the archive's moves go.
pub fn set_replay_speed(world: &mut World, speed: ReplaySpeed) {
    let mut playback = world.resource_mut::<ReplayPlayback>();
    playback.set_if_neq(ReplayPlayback { speed, ..*playback });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_control_names_each_speed_by_its_multiple() {
        for speed in [ReplaySpeed::One, ReplaySpeed::Two, ReplaySpeed::Four] {
            assert_eq!(ReplaySpeed::from_multiple(speed.multiple()), Some(speed));
        }
        assert_eq!(ReplaySpeed::from_multiple(3), None);
        assert_eq!(ReplaySpeed::default(), ReplaySpeed::Two);
    }

    #[test]
    fn the_hold_between_actions_shortens_as_the_speed_goes_up() {
        assert!(ReplaySpeed::One.hold() > ReplaySpeed::Two.hold());
        assert!(ReplaySpeed::Two.hold() > ReplaySpeed::Four.hold());
        assert!(ReplaySpeed::Four.hold() >= Duration::from_millis(250));
        assert!(ReplaySpeed::One.hold() <= Duration::from_millis(400));
    }
}
