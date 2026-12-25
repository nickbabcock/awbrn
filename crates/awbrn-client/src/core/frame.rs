//! The order of a frame's work in [`Update`], and the modes that never share
//! a frame.
//!
//! A frame runs in phases, one after the other, declared together in
//! [`configure_frame`]: the host's and the page's edits are taken, the
//! pointer's gestures are read, the board steps, a drag is claimed and the
//! input acted on, what it asked for is applied, the board is projected,
//! the view is read, the board's sprites are synced, and they animate. A
//! system goes in the phase its work belongs to; an edge of its own orders
//! it only within its phase.
//!
//! The modes, a replay, a match (planner boards among them) and the editor,
//! each run their own systems, never in the same frame: a system that only
//! runs in one is put in its [`ModeSystems`] set, which carries the
//! condition and says so.
//!
//! # Where a system goes
//!
//! A system in [`Update`] that touches what another does goes in one phase
//! of the frame, named by one of three enums:
//!
//! - [`FrameSet`], for what is neither input nor projection: taking what
//!   arrived between frames ([`FrameSet::Ingest`]), stepping the board
//!   ([`FrameSet::Step`]), applying what the input asked for
//!   ([`FrameSet::Apply`]), and animating the sprites, in the slot of
//!   [`AnimateSet`] its kind of sprite takes.
//! - [`PointerSet`], for input: reading the pointer's gestures, claiming a
//!   drag, acting on the input (the camera and the beats among it), and
//!   reading the view the frame settled on.
//! - [`ClientProjectionSet`], for projecting the board and syncing its
//!   sprites to it.
//!
//! A system that only runs in one mode also goes in that mode's
//! [`ModeSystems`] set, and leaves the mode's condition to it. Two systems
//! in one phase that touch the same data are ordered by an edge of their
//! own; two that write the same component on different things say so in
//! their queries, with `Without`. `tests/schedule_ambiguity.rs` names any
//! pair left unordered.

use bevy::prelude::*;

use super::{AppState, GameMode};
use crate::features::input::PointerSet;
use crate::projection::ClientProjectionSet;

/// The phases of a frame in [`Update`] that [`PointerSet`] and
/// [`ClientProjectionSet`] do not name. See [`configure_frame`].
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum FrameSet {
    /// What arrived between frames is taken, before any input is read: the
    /// host's edits, the page's colors and keys, a board's load and the
    /// seat a replay is seen from.
    Ingest,
    /// The board steps as asked, once the pointer's gestures are read and
    /// before anything claims them: a replay's jumps and playback, and the
    /// steps of a board under review.
    Step,
    /// What the frame's input asked for is applied before the board is
    /// projected: the editor's commands, and the follow of a step skimmed.
    Apply,
    /// The board's sprites step their frames and take their tints, once
    /// they are synced to the board as projected, one kind after another
    /// (see [`AnimateSet`]).
    Animate,
}

/// The slots of [`FrameSet::Animate`], in order. Bevy cannot tell one kind
/// of sprite from another, so the kinds take turns.
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum AnimateSet {
    /// The board's effects play, on the view the camera settled on.
    Effects,
    /// The fog overlay follows what the viewer sees.
    Fog,
    /// Units' status corners cycle, and their sprites are drawn from their
    /// sheet and anchored by the frame it drew.
    Units,
    /// Fogged terrain takes its tint, once its sprites are drawn anew.
    Tint,
    /// Terrain and units turn their frames.
    Frames,
    /// Snow and rain fall.
    Weather,
}

/// The modes' own systems, each set running only in its mode. No two run in
/// the same frame, so each is declared ambiguous with the others.
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum ModeSystems {
    /// A replay, on a board in game.
    Replay,
    /// A match, live or planned, on a board in game.
    Play,
    /// The editor. Its commands are run whenever a map is open in it, in
    /// game or not, so each of its systems says whether it waits for one.
    Editor,
}

/// Lay out the frame's phases in [`Update`], and the modes' sets.
pub(crate) fn configure_frame(app: &mut App) -> &mut App {
    app.configure_sets(
        Update,
        (
            FrameSet::Ingest,
            PointerSet::Recognize,
            FrameSet::Step,
            PointerSet::Claim,
            PointerSet::Consume,
            FrameSet::Apply,
            ClientProjectionSet::RebuildKnowledge,
            ClientProjectionSet::DeriveVisibility,
            ClientProjectionSet::DerivePresentation,
            PointerSet::Present,
            ClientProjectionSet::SyncRender,
            FrameSet::Animate,
        )
            .chain(),
    )
    .configure_sets(
        Update,
        (
            AnimateSet::Effects,
            AnimateSet::Fog,
            AnimateSet::Units,
            AnimateSet::Tint,
            AnimateSet::Frames,
            AnimateSet::Weather,
        )
            .chain()
            .in_set(FrameSet::Animate),
    )
    // Ambiguous with each other only because the mode changes in
    // `StateTransition`, between frames, and never inside `Update`.
    .configure_sets(
        Update,
        (
            ModeSystems::Replay
                .run_if(in_state(AppState::InGame).and_then(in_state(GameMode::Replay)))
                .ambiguous_with(ModeSystems::Play)
                .ambiguous_with(ModeSystems::Editor),
            ModeSystems::Play
                .run_if(in_state(AppState::InGame).and_then(in_state(GameMode::Game)))
                .ambiguous_with(ModeSystems::Editor),
            ModeSystems::Editor.run_if(in_state(GameMode::Editor)),
        ),
    )
}
