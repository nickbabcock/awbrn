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
use std::ops::ControlFlow;

use awbrn_game::{GameSetup, PlayerId, StoredActionEvent};
use awvm::semantic::{Observation, ObservedBoard, ObservedTile, ObservedTransition, Pos};

use crate::replay::ReplayError;
use crate::server::{GameServer, ObservedStep};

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
    fog_enabled: bool,
}

impl MatchReview {
    /// Replay a whole log once, keeping the positions a later seek starts from.
    pub fn new(setup: GameSetup, events: Vec<StoredActionEvent>) -> Result<Self, ReplayError> {
        let fog_enabled = setup.fog_enabled;
        let mut tip = GameServer::new(setup).map_err(ReplayError::Setup)?;
        let mut outline = vec![boundary(&tip, None)];
        let mut checkpoints = BTreeMap::new();
        checkpoints.insert(0, tip.clone());

        for (index, event) in events.iter().enumerate() {
            tip.replay_stored_action_event(event)
                .map_err(|source| ReplayError::Event { index, source })?;
            outline.push(boundary(&tip, Some(event.player.0)));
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
            fog_enabled,
        })
    }

    /// Record an action the match has just accepted.
    ///
    /// The cursor stays where the viewer left it. Only the end of the log
    /// moves, which is what lets a viewer read an earlier turn while the match
    /// plays on around them.
    pub fn append(&mut self, event: StoredActionEvent) -> Result<(), ReplayError> {
        let index = self.events.len();
        self.tip
            .replay_stored_action_event(&event)
            .map_err(|source| ReplayError::Event { index, source })?;
        self.outline.push(boundary(&self.tip, Some(event.player.0)));
        self.events.push(event);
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

    /// Every boundary, opening included.
    pub fn outline(&self) -> &[Boundary] {
        &self.outline
    }

    /// Move to a boundary.
    ///
    /// Returns the projections of the action just taken when the move was a
    /// single step forward, so the caller can present that action as it
    /// happened. Every other move is a jump, and a jump reports only the
    /// position it arrived at.
    pub fn seek(&mut self, index: usize) -> Result<Option<ObservedStep>, ReplayError> {
        let index = index.min(self.events.len());
        if index == self.cursor_index {
            return Ok(None);
        }

        if index == self.cursor_index + 1 {
            let event = &self.events[self.cursor_index];
            let observed = self
                .cursor
                .replay_stored_action_event_observations(event)
                .map_err(|source| ReplayError::Event {
                    index: self.cursor_index,
                    source,
                })?;
            self.cursor_index = index;
            return Ok(Some(observed));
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
        Ok(None)
    }

    /// The board at the cursor, as one viewer is entitled to see it.
    ///
    /// A seat reads its own projection. Somebody watching reads the public
    /// board, which a fogged match does not have, so a fogged match answers
    /// them with nothing rather than with somebody else's view of it.
    pub fn observation(&self, viewer: Option<PlayerId>) -> Option<Observation> {
        match viewer {
            Some(player) => self.cursor.player_observation(player),
            None => self.cursor.spectator_observation(),
        }
    }

    /// Whether `player` holds a seat in this match.
    pub fn has_player(&self, player: PlayerId) -> bool {
        self.cursor.has_player(player)
    }

    pub fn fog_enabled(&self) -> bool {
        self.fog_enabled
    }

    /// What one viewer was shown of a run of actions, as it was shown them
    /// live: a seat (`Some`), or somebody who holds no seat (`None`).
    ///
    /// `first..=last` count boundaries, so they are the actions reaching those
    /// boundaries; `first` is at least 1 and `last` is cut to the log. Nothing
    /// in the answer is read from anywhere but that viewer's own projection:
    /// the board it was shown before the run, and its share of each action. A
    /// seat's is its recipient's; a watcher's is the public projection, which
    /// a fogged match does not have. Another seat's view, and the true board,
    /// never leave here.
    ///
    /// Each step is handed to `visit` as it is replayed, so a caller that
    /// passes it on holds one board at a time rather than the whole run.
    /// `visit` returning [`ControlFlow::Break`] stops the replay there, with
    /// no further step replayed. The run is replayed on a copy of the nearest
    /// checkpoint, so the cursor a viewer is reading at stays where it is.
    /// Returns `false`, having visited nothing, when the run is empty, the
    /// seat does not play in the match, or the match is fogged and the viewer
    /// holds no seat.
    pub fn visit_seat_steps(
        &self,
        viewer: Option<PlayerId>,
        first: usize,
        last: usize,
        mut visit: impl FnMut(SeatStep) -> ControlFlow<()>,
    ) -> Result<bool, ReplayError> {
        let last = last.min(self.events.len());
        let first = first.max(1);
        if first > last {
            return Ok(false);
        }
        let entitled = match viewer {
            Some(player) => self.has_player(player),
            None => !self.fog_enabled,
        };
        if !entitled {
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
                .replay_stored_action_event_unprojected(event)
                .map_err(|source| ReplayError::Event { index, source })?;
        }
        let before = match viewer {
            Some(player) => server.player_observation(player),
            None => server.spectator_observation(),
        };
        let Some(before) = before else {
            return Ok(false);
        };
        if visit(SeatStep::Before(before)).is_break() {
            return Ok(true);
        }

        for (index, event) in self.events.iter().enumerate().take(last).skip(before_index) {
            let transition = match viewer {
                Some(player) => server.replay_stored_action_event_observation(event, player),
                None => server.replay_stored_action_event_public_observation(event),
            }
            .map_err(|source| ReplayError::Event { index, source })?;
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
    /// seat does not play in the match, or the match is fogged and the viewer
    /// holds no seat.
    pub fn seat_steps(
        &self,
        viewer: Option<PlayerId>,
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

fn boundary(server: &GameServer, acting_slot: Option<u8>) -> Boundary {
    Boundary {
        day: server.state().turn.day,
        acting_slot,
        active_slot: server.active_player().map(|player| player.0),
    }
}
