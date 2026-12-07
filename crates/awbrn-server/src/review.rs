//! Stepping through a match that has already been played.
//!
//! A viewer who wants to see an earlier moment of a match may not be shown the
//! match's own action log: the log is written against the true board, and a
//! fogged match hides part of that board from everybody. So nothing here hands
//! a caller an action. A caller names a boundary — a count of actions taken —
//! and receives the projection one recipient is entitled to, built by the same
//! `observe` the live match answers with.
//!
//! The cost that buys is a replay per seek. A ladder of positions kept along
//! the log is what bounds it: any boundary is at most
//! [`CHECKPOINT_INTERVAL`] actions from a position already held, so two
//! viewers reading different moments of the same match cost the same as one
//! reading the moment beside it.

use std::collections::BTreeMap;
use std::fmt;
use std::ops::ControlFlow;

use awbrn_game::{GameSetup, PlayerId, StoredActionEvent};
use awvm::semantic::{Observation, ObservedBoard, ObservedTile, ObservedTransition, Pos};

use crate::replay::ReplayError;
use crate::server::{GameServer, Viewer};

/// How many actions separate the positions a seek may start from.
///
/// Every position held costs a copy of the board, and every action between two
/// of them costs a replay. Thirty-two keeps the worst seek near the cost of a
/// single turn while holding a handful of copies for a match of any length.
const CHECKPOINT_INTERVAL: usize = 32;

/// Where a match stood at one boundary.
///
/// The board itself is not here: this is what a caller reads to label a
/// moment and to find the moment a turn begins, and it stays small enough to
/// send the whole of it at once.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Boundary {
    pub day: u64,
    /// The seat that took the action reaching this boundary. `None` opens the
    /// match, where no action has been taken.
    pub acting_slot: Option<u8>,
    /// The seat holding the turn here, or `None` once the match is over.
    pub active_slot: Option<u8>,
}

/// Why a viewer's question about the match's past went unanswered.
#[derive(Debug)]
pub enum ReviewError {
    /// The viewer may not read this match's past: a seat the match does not
    /// have, or somebody watching a match that does not
    /// [show watchers](MatchReview::shows_watchers) its board. Nothing moved.
    Refused,
    /// The log could not be replayed to answer.
    Replay(ReplayError),
}

impl From<ReplayError> for ReviewError {
    fn from(error: ReplayError) -> Self {
        Self::Replay(error)
    }
}

impl fmt::Display for ReviewError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused => f.write_str("the viewer may not read this match's past"),
            Self::Replay(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for ReviewError {}

/// A match the caller may move around inside.
#[derive(Debug)]
pub struct MatchReview {
    events: Vec<StoredActionEvent>,
    /// One entry for each boundary, opening included, so `outline[k]`
    /// describes the match after `k` actions.
    outline: Vec<Boundary>,
    /// Positions a seek may start from, by boundary.
    checkpoints: BTreeMap<usize, GameServer>,
    /// The end of the log, which is what a newly recorded action extends.
    tip: GameServer,
    cursor: GameServer,
    cursor_index: usize,
}

impl MatchReview {
    /// Replay a whole log once, keeping the positions a later seek starts from.
    pub fn new(setup: GameSetup, events: Vec<StoredActionEvent>) -> Result<Self, ReplayError> {
        let mut tip = GameServer::new(setup).map_err(ReplayError::Setup)?;
        let mut outline = vec![tip.boundary()];
        let mut checkpoints = BTreeMap::new();
        checkpoints.insert(0, tip.clone());

        for (index, event) in events.iter().enumerate() {
            tip.replay_stored_action_event(event)
                .map_err(|source| ReplayError::Event { index, source })?;
            outline.push(tip.boundary());
            debug_assert_eq!(outline.len(), tip.action_count() + 1);
            let completed = index + 1;
            if completed.is_multiple_of(CHECKPOINT_INTERVAL) {
                checkpoints.insert(completed, tip.clone());
            }
        }

        Ok(Self {
            cursor: tip.clone(),
            cursor_index: events.len(),
            events,
            outline,
            checkpoints,
            tip,
        })
    }

    /// Record an action the match has just accepted.
    ///
    /// The cursor stays where the viewer left it. Only the end of the log
    /// moves, which is what lets a viewer read an earlier turn while the match
    /// plays on around them.
    pub fn append(&mut self, event: StoredActionEvent) -> Result<(), ReplayError> {
        // The tip counts the actions, and the outline and the log follow it.
        let index = self.tip.action_count();
        self.tip
            .replay_stored_action_event(&event)
            .map_err(|source| ReplayError::Event { index, source })?;
        self.outline.push(self.tip.boundary());
        self.events.push(event);
        debug_assert_eq!(self.outline.len(), self.tip.action_count() + 1);
        debug_assert_eq!(self.events.len(), self.tip.action_count());
        let completed = index + 1;
        if completed.is_multiple_of(CHECKPOINT_INTERVAL) {
            self.checkpoints.insert(completed, self.tip.clone());
        }
        Ok(())
    }

    /// The last boundary, which is the match as it stands.
    pub fn latest_index(&self) -> usize {
        self.events.len()
    }

    /// Where the cursor is standing.
    pub fn index(&self) -> usize {
        self.cursor_index
    }

    /// Every boundary, opening included, for a viewer who may
    /// [read](Self::may_read) the match's past; `None` for anybody else. The
    /// outline says which seat acted when, which is part of what a match that
    /// shows watchers nothing keeps from them.
    pub fn outline(&self, viewer: Viewer) -> Option<&[Boundary]> {
        self.may_read(viewer).then_some(self.outline.as_slice())
    }

    /// Whether `viewer` may read this match's past at all: a seat the match
    /// has, or somebody watching a match that
    /// [shows watchers](Self::shows_watchers) its board.
    pub fn may_read(&self, viewer: Viewer) -> bool {
        match viewer {
            Viewer::Seat(player) => self.has_player(player),
            Viewer::Watcher => self.shows_watchers(),
        }
    }

    /// Move a viewer standing at boundary `from` to boundary `to`.
    ///
    /// Returns the action just taken, as `viewer` is entitled to see it, when
    /// the move is a single step forward from `from`, so the caller can
    /// present that action as it happened. Every other move is a jump, and a
    /// jump reports only the position it arrived at. So does a step for a
    /// watcher of a match that shows them nothing. The step is projected for
    /// `viewer` alone.
    ///
    /// Whether it is a step is the viewer's own question: the cursor is shared
    /// by every viewer and may stand anywhere, so it is first put at `from`
    /// when it is not there already, at the cost of any other jump.
    ///
    /// A viewer who may not [read](Self::may_read) the match's past is
    /// refused before the cursor moves.
    pub fn seek_from(
        &mut self,
        from: usize,
        to: usize,
        viewer: Viewer,
    ) -> Result<Option<ObservedTransition>, ReviewError> {
        if !self.may_read(viewer) {
            return Err(ReviewError::Refused);
        }
        let to = to.min(self.events.len());
        if to == from.saturating_add(1) {
            self.move_cursor(from)?;
            let event = &self.events[from];
            let observed = self
                .cursor
                .replay_stored_action_event_for(event, viewer)
                .map_err(|source| ReplayError::Event {
                    index: from,
                    source,
                })?;
            self.cursor_index = to;
            return Ok(observed);
        }

        self.move_cursor(to)?;
        Ok(None)
    }

    /// Move a viewer standing at boundary `from` to boundary `to`, as
    /// [`Self::seek_from`] does, and say what they arrived at: the action, when
    /// the move was a single step forward, and otherwise the board at `to`.
    ///
    /// Either way the board arrives once. A step's board is its action's
    /// post-state, which is the board at `to` as `viewer` is entitled to see
    /// it, so it is not sent beside it a second time.
    ///
    /// `None` when the match shows `viewer` no board at `to`, having moved.
    pub fn seek(
        &mut self,
        from: usize,
        to: usize,
        viewer: Viewer,
    ) -> Result<Option<Arrival>, ReviewError> {
        Ok(match self.seek_from(from, to, viewer)? {
            Some(transition) => Some(Arrival::Step(transition)),
            None => self.observation(viewer).map(Arrival::Jump),
        })
    }

    /// Put the cursor at a boundary, from the nearest checkpoint before it
    /// unless it stands there already.
    fn move_cursor(&mut self, index: usize) -> Result<(), ReplayError> {
        if index == self.cursor_index {
            return Ok(());
        }
        let (start, checkpoint) = self
            .checkpoints
            .range(..=index)
            .next_back()
            .map(|(start, server)| (*start, server.clone()))
            .expect("the opening position is always kept");
        self.cursor = checkpoint;
        self.cursor_index = start;
        for offset in start..index {
            self.cursor
                .replay_stored_action_event(&self.events[offset])
                .map_err(|source| ReplayError::Event {
                    index: offset,
                    source,
                })?;
            self.cursor_index = offset + 1;
        }
        Ok(())
    }

    /// The board at the cursor, as one viewer is entitled to see it.
    ///
    /// A seat reads its own projection. Somebody watching reads the public
    /// board, which a match that does not [show watchers](Self::shows_watchers)
    /// its board does not have, so it answers them with nothing rather than
    /// with somebody else's view of it.
    pub fn observation(&self, viewer: Viewer) -> Option<Observation> {
        self.cursor.observation_for(viewer)
    }

    /// Whether `player` holds a seat in this match.
    pub fn has_player(&self, player: PlayerId) -> bool {
        self.cursor.has_player(player)
    }

    /// Whether somebody who holds no seat sees this match's board, now or at
    /// any moment of it: [`GameServer::shows_watchers`].
    pub fn shows_watchers(&self) -> bool {
        self.tip.shows_watchers()
    }

    /// What one viewer was shown of a run of actions, as it was shown them
    /// live.
    ///
    /// `first..=last` count boundaries, so they are the actions reaching those
    /// boundaries; `first` is at least 1 and `last` is cut to the log. Nothing
    /// in the answer is read from anywhere but that viewer's own projection:
    /// the board it was shown before the run, and its share of each action. A
    /// seat's is its recipient's; a watcher's is the public projection, which
    /// a match that does not [show watchers](Self::shows_watchers) its board
    /// does not have. Another seat's view, and the true board, never leave
    /// here.
    ///
    /// Each step is handed to `visit` as it is replayed, so a caller that
    /// passes it on holds one board at a time rather than the whole run.
    /// `visit` returning [`ControlFlow::Break`] stops the replay there, with
    /// no further step replayed. The run is replayed on a copy of the nearest
    /// checkpoint, so the cursor a viewer is reading at stays where it is.
    /// Returns `false`, having visited nothing, when the run is empty, the
    /// seat does not play in the match, or the match shows the watcher
    /// nothing.
    pub fn visit_seat_steps(
        &self,
        viewer: Viewer,
        first: usize,
        last: usize,
        mut visit: impl FnMut(SeatStep) -> ControlFlow<()>,
    ) -> Result<bool, ReplayError> {
        let last = last.min(self.events.len());
        let first = first.max(1);
        if first > last {
            return Ok(false);
        }
        if !self.may_read(viewer) {
            return Ok(false);
        }

        let before_index = first - 1;
        let (start, checkpoint) = self
            .checkpoints
            .range(..=before_index)
            .next_back()
            .expect("the opening position is always kept");
        // A copy, replayed for one viewer only, and dropped after the run. The
        // actions before the run are projected for nobody.
        let mut server = checkpoint.clone();
        for (index, event) in self
            .events
            .iter()
            .enumerate()
            .take(before_index)
            .skip(*start)
        {
            server
                .replay_stored_action_event(event)
                .map_err(|source| ReplayError::Event { index, source })?;
        }
        let Some(before) = server.observation_for(viewer) else {
            return Ok(false);
        };
        if visit(SeatStep::Before(before)).is_break() {
            return Ok(true);
        }

        for (index, event) in self.events.iter().enumerate().take(last).skip(before_index) {
            let Some(transition) = server
                .replay_stored_action_event_for(event, viewer)
                .map_err(|source| ReplayError::Event { index, source })?
            else {
                unreachable!("a viewer shown the board before a run is shown each step of it");
            };
            let step = SeatStep::Action {
                index: index + 1,
                transition,
            };
            if visit(step).is_break() {
                break;
            }
        }
        Ok(true)
    }

    /// [`Self::visit_seat_steps`], gathered. `None` when the run is empty, the
    /// seat does not play in the match, or the match shows the watcher
    /// nothing.
    pub fn seat_steps(
        &self,
        viewer: Viewer,
        first: usize,
        last: usize,
    ) -> Result<Option<SeatSteps>, ReplayError> {
        let mut before = None;
        let mut steps = Vec::new();
        let visited = self.visit_seat_steps(viewer, first, last, |step| {
            match step {
                SeatStep::Before(observation) => before = Some(observation),
                SeatStep::Action { transition, .. } => steps.push(transition),
            }
            ControlFlow::Continue(())
        })?;
        Ok(visited.then(|| SeatSteps {
            first: first.max(1),
            before: before.expect("a visited run opens on the board before it"),
            steps,
        }))
    }
}

/// How a viewer reached the boundary a [seek](MatchReview::seek) left them at,
/// carrying the board there exactly once.
#[derive(Clone, Debug, PartialEq)]
pub enum Arrival {
    /// A single step forward: the action as the viewer was shown it. Its
    /// post-state is the board the step reached.
    Step(ObservedTransition),
    /// Any other move, back or forward, near or far: the board at the
    /// boundary reached, and no action.
    Jump(Observation),
}

impl Arrival {
    /// The board the viewer arrived at, as they are entitled to see it.
    pub fn board(&self) -> &Observation {
        match self {
            Self::Step(transition) => &transition.post,
            Self::Jump(observation) => observation,
        }
    }
}

/// One step of a seat's run, as [`MatchReview::visit_seat_steps`] hands it on.
#[derive(Debug)]
pub enum SeatStep {
    /// The seat's board just before the run.
    Before(Observation),
    /// The action reaching boundary `index`: the seat's share of it. An
    /// action the seat saw nothing of is a share with no events.
    Action {
        index: usize,
        transition: ObservedTransition,
    },
}

/// A run of actions as one seat was shown them.
#[derive(Debug)]
pub struct SeatSteps {
    /// The boundary the first step reaches.
    pub first: usize,
    /// The seat's board just before the first step.
    pub before: Observation,
    /// The seat's share of each action in turn. An action the seat saw
    /// nothing of is a share with no events.
    pub steps: Vec<ObservedTransition>,
}

/// An observation without its board, spelled as the observation spells
/// everything else.
///
/// A seat's run sends the whole board once, and after that only the tiles
/// an action changed, because the board is nearly all of an observation and
/// one action changes little of it.
#[derive(Debug)]
pub struct BoardlessObservation<'a>(pub &'a Observation);

impl serde::Serialize for BoardlessObservation<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        // Every field of `Observation` but `board`, by its wire name. The
        // pattern names every field so one added there fails to compile here.
        #[expect(
            clippy::unneeded_field_pattern,
            reason = "the board is named so the pattern stays exhaustive"
        )]
        let Observation {
            ruleset,
            recipient,
            settings,
            board: _,
            teams,
            players,
            turn,
            weather,
            units,
            match_state,
        } = self.0;
        let mut out = serializer.serialize_struct("Observation", 9)?;
        out.serialize_field("ruleset", ruleset)?;
        // Only the public projection has no recipient, and the observation
        // leaves the field out rather than send it empty.
        match recipient {
            Some(recipient) => out.serialize_field("recipient", recipient)?,
            None => out.skip_field("recipient")?,
        }
        out.serialize_field("settings", settings)?;
        out.serialize_field("teams", teams)?;
        out.serialize_field("players", players)?;
        out.serialize_field("turn", turn)?;
        out.serialize_field("weather", weather)?;
        out.serialize_field("units", units)?;
        out.serialize_field("match", match_state)?;
        out.end()
    }
}

/// The tiles of `after` that differ from `before`, by column and row.
pub fn changed_tiles<'a>(
    before: &ObservedBoard,
    after: &'a ObservedBoard,
) -> impl Iterator<Item = (Pos, &'a ObservedTile)> {
    after
        .iter()
        .zip(before.tiles())
        .filter(|((_, now), was)| now != was)
        .map(|((position, now), _)| (position, now))
}
