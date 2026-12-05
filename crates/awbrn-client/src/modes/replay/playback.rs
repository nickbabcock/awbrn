//! An archive playing itself, and how fast its moves go.
//!
//! A playing archive steps on its own once what it shows is over, after a
//! short hold so one action reads apart from the next. A step the viewer asks
//! for stops it, as does the end of the archive, or an archive whose moves
//! can no longer be trusted.

use std::time::Duration;

use awbrn_bevy::replay::ReplayState;
use bevy::prelude::*;

use crate::features::camera::ReducedMotion;
use crate::loading::LoadedReplay;
use crate::modes::replay::beats::MARK_LENGTH;
use crate::modes::replay::controls::{ReplayAdvanceResult, advance_replay_action};
use crate::modes::replay::presentation::{ReplayAdvanceLock, ReplayTransitionFailed};

/// How fast an archive's moves go, as a multiple of a unit's own pace.
///
/// The page sends and reads it as that multiple: `1 | 2 | 4`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[cfg_attr(target_family = "wasm", tsify(type = "1 | 2 | 4"))]
#[serde(into = "u8", try_from = "u8")]
pub enum ReplaySpeed {
    One,
    #[default]
    Two,
    Four,
}

impl From<ReplaySpeed> for u8 {
    fn from(speed: ReplaySpeed) -> Self {
        speed.multiple()
    }
}

impl TryFrom<u8> for ReplaySpeed {
    type Error = String;

    fn try_from(multiple: u8) -> Result<Self, Self::Error> {
        Self::from_multiple(multiple)
            .ok_or_else(|| format!("{multiple} is not a replay speed: 1, 2 or 4"))
    }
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

    /// A length `at_two` long at 2×, at this speed: twice as long at 1×
    /// and half as long at 4×, so each step of the speed doubles the pace.
    pub fn scaled(self, at_two: Duration) -> Duration {
        at_two * 2 / u32::from(self.multiple())
    }

    /// How long a playing archive holds between one action shown and the
    /// next, so each reads apart: halved at 4×, as everything else is. Below
    /// 2× it grows by less than the speed slows, as at 1× the walks and beats
    /// are slower already and a hold twice as long only leaves the board
    /// still.
    pub fn hold(self) -> Duration {
        Duration::from_millis(match self {
            Self::One => 400,
            Self::Two => 200,
            Self::Four => 100,
        })
    }

    /// A length `at_two` long at 2×, at this speed, but never longer than
    /// at 2×: the camera's travel is not time to read anything in, so 1×
    /// spends no more of it than 2× does.
    pub fn scaled_at_most_two(self, at_two: Duration) -> Duration {
        self.scaled(at_two).min(at_two)
    }

    /// How many times as fast as at 2× a beat plays: a beat's flipbooks are
    /// authored for 2× and below, so only 4× quickens them, by leaving
    /// whole frames out.
    pub fn pace(self) -> u32 {
        match self {
            Self::One | Self::Two => 1,
            Self::Four => 2,
        }
    }

    /// Whether the camera cuts to an action off screen rather than sliding
    /// there. At 4× a slide and its settling would take most of a step, and
    /// the steps come too fast for one to be followed by eye.
    pub fn follow_cuts(self) -> bool {
        self == Self::Four
    }
}

/// Whether the archive is playing itself, and how fast.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ReplayPlayback {
    pub playing: bool,
    pub speed: ReplaySpeed,
}

/// What the step just taken showed the viewer without holding the board,
/// and for how long it is there to be read: a still mark, a moment, or any
/// change to a tile they see.
#[derive(Resource, Debug, Default, PartialEq, Eq)]
pub(crate) struct StepShown {
    /// The board clock when it was shown.
    pub(crate) at: Option<Duration>,
    pub(crate) lasts: Duration,
}

/// Where a playing archive is in its stepping.
#[derive(Debug, Default)]
pub(crate) struct AutoplayStep {
    /// The action the last step landed on, or the one the play started
    /// from, so a step the viewer took instead is told apart and stops the
    /// play.
    landed_on: Option<u32>,
    /// Whether the last step showed anything: it held the board, or
    /// [`StepShown`] says it showed something without holding it. A step
    /// that showed nothing is followed at once, as the viewer had nothing to
    /// read.
    shown: bool,
    /// When the board was last free after a step that showed something.
    free_since: Option<Duration>,
}

/// Step a playing archive on once the board is free and the hold is over.
#[allow(clippy::too_many_arguments)]
pub(crate) fn autoplay(
    mut commands: Commands,
    mut playback: ResMut<ReplayPlayback>,
    replay_state: Option<ResMut<ReplayState>>,
    loaded_replay: Option<Res<LoadedReplay>>,
    lock: Res<ReplayAdvanceLock>,
    failed: Option<Res<ReplayTransitionFailed>>,
    shown_params: (Option<ResMut<StepShown>>, Option<Res<ReducedMotion>>),
    time: Res<Time>,
    mut step: Local<AutoplayStep>,
) {
    let (mut shown, reduced_motion) = shown_params;
    if failed.is_some() {
        // Nothing more advances, so a play would only race to the end
        // showing nothing on the way.
        if playback.playing {
            playback.playing = false;
        }
        *step = AutoplayStep::default();
        return;
    }
    let (Some(mut replay_state), Some(loaded_replay)) = (replay_state, loaded_replay) else {
        return;
    };
    if !playback.playing {
        // What the viewer was shown before the play is theirs to have read:
        // the play starts at once.
        *step = AutoplayStep::default();
        if let Some(shown) = shown.as_mut() {
            shown.set_if_neq(StepShown::default());
        }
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
    let still_shown = shown
        .as_ref()
        .and_then(|shown| shown.at.map(|at| now.saturating_sub(at) < shown.lasts));
    if still_shown.is_some() {
        step.shown = true;
    }
    // Without motion nothing plays out an action, so whatever it changed
    // stands at least as long as a still mark does at this speed.
    let hold = if reduced_motion.is_some_and(|reduced| reduced.0) {
        playback
            .speed
            .hold()
            .max(playback.speed.scaled(MARK_LENGTH))
    } else {
        playback.speed.hold()
    };
    let hold_over = !step.shown
        || (now.saturating_sub(*step.free_since.get_or_insert(now)) >= hold
            && still_shown != Some(true));
    if !hold_over {
        return;
    }
    if let Some(shown) = shown.as_mut() {
        **shown = StepShown::default();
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
/// nothing: there is nothing left to play. Nor does starting an archive
/// whose moves can no longer be trusted: nothing more of it advances.
pub fn set_replay_playing(world: &mut World, playing: bool) {
    let failed = world.contains_resource::<ReplayTransitionFailed>();
    let at_end = match (
        world.get_resource::<ReplayState>(),
        world.get_resource::<LoadedReplay>(),
    ) {
        (Some(state), Some(loaded)) => state.next_action_index as usize >= loaded.0.len(),
        _ => true,
    };
    let mut playback = world.resource_mut::<ReplayPlayback>();
    playback.set_if_neq(ReplayPlayback {
        playing: playing && !at_end && !failed,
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

    /// The page sends and reads a speed as its multiple, and no other
    /// number is one.
    #[test]
    fn a_speed_crosses_to_the_page_as_its_multiple() {
        assert_eq!(serde_json::to_string(&ReplaySpeed::Four).unwrap(), "4");
        assert_eq!(
            serde_json::from_str::<ReplaySpeed>("1").unwrap(),
            ReplaySpeed::One
        );
        for refused in ["0", "3", "8", "\"2\""] {
            assert!(
                serde_json::from_str::<ReplaySpeed>(refused).is_err(),
                "{refused}"
            );
        }
    }

    #[test]
    fn the_hold_between_actions_shortens_as_the_speed_goes_up() {
        assert!(ReplaySpeed::One.hold() > ReplaySpeed::Two.hold());
        assert_eq!(ReplaySpeed::Two.hold(), ReplaySpeed::Four.hold() * 2);
        assert!(ReplaySpeed::One.hold() <= Duration::from_millis(400));
        assert!(ReplaySpeed::Four.hold() >= Duration::from_millis(100));
    }

    #[test]
    fn a_length_at_two_times_doubles_at_one_and_halves_at_four() {
        let mark = Duration::from_millis(400);
        assert_eq!(ReplaySpeed::One.scaled(mark), Duration::from_millis(800));
        assert_eq!(ReplaySpeed::Two.scaled(mark), mark);
        assert_eq!(ReplaySpeed::Four.scaled(mark), Duration::from_millis(200));
        assert_eq!(ReplaySpeed::One.scaled_at_most_two(mark), mark);
        assert_eq!(
            ReplaySpeed::Four.scaled_at_most_two(mark),
            Duration::from_millis(200)
        );
    }

    #[test]
    fn an_archive_that_can_no_longer_be_trusted_stops_playing() {
        let mut app = App::new();
        app.insert_resource(ReplayPlayback {
            playing: true,
            speed: ReplaySpeed::Four,
        })
        .init_resource::<ReplayAdvanceLock>()
        .init_resource::<Time>()
        .add_systems(Update, autoplay);

        app.update();
        assert!(app.world().resource::<ReplayPlayback>().playing);

        app.insert_resource(ReplayTransitionFailed);
        app.update();
        assert!(!app.world().resource::<ReplayPlayback>().playing);
    }
}
