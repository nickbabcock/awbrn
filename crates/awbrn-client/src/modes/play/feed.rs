//! The moves of a match being played, held by the engine until the board they
//! follow is in play.
//!
//! The host numbers every action of a match, so the board a connection opens
//! on stands at one number and each move it is sent carries the next. A move
//! is held under its match and the eyes it was seen through, by that number,
//! and is played only on the live board of the same match and viewer once
//! that board stands at the number before it. So a move lands exactly once,
//! in order, on the board it follows, and never on a replay, an editor or the
//! board of another match on the same engine, whoever sent it and whenever.
//!
//! The page keeps the moves in step with their boards: it asks for each
//! board before handing over any move its connection sends after it (the
//! session asks as the board's frame comes, through the runner's one ordered
//! mailbox), and a board asked for stops the board in play (see
//! [`LiveFeed::ask`]). A reconnect's board, then, is asked for before the
//! moves the host sends right behind it, and the board it replaces takes
//! none of them; they wait for it. The session forwards one connection's
//! moves in rising order, dropping any it forwarded already, and nothing
//! between the page and the engine drops a move. So the board in play is
//! sent every move after its number, in order. The one exception is an
//! engine still being made: a board asked for again then takes the place of
//! the one waiting, behind the moves already posted, but no board is in play
//! to take those, so they are held, and the board laid drops them.
//!
//! A move numbered past the next one held for the board in play, then, says
//! the host skipped a number on that board's own connection, which it does
//! not do: it writes each action to its log before it sends it. Rather than
//! wait for a move that will never come, the board takes the next it holds
//! as the whole position it carries, put on with nothing played, and goes on
//! from there: a lost move would cost its animation, never the board.
//!
//! What a board asked for already holds is dropped as it is laid: a new
//! position of the match, as after a reconnect, holds every move up to its
//! number. Another kind of board, or none, takes no move, and what is held
//! goes as it is asked for. A position sent
//! again behind the board in play starts where that board stands: the moves
//! it played since came after the position, on the connection that sent it,
//! and are the match's whichever board shows them.

use std::collections::BTreeMap;

use awvm::semantic::{Observation, ObservedTransition, PlayerId};
use bevy::prelude::*;
use serde::Serialize;

use crate::loading::RequestedBoard;

/// Whose moves: one match, as one viewer sees it, a seat or somebody who
/// holds none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveKey {
    /// The host's name for the match.
    pub match_id: String,
    /// The seat the moves are seen from, or `None` for a watcher.
    pub viewer: Option<PlayerId>,
}

impl LiveKey {
    /// The key of moves seen as `observation` is, in the match `match_id`.
    pub fn of(match_id: impl Into<String>, observation: &Observation) -> Self {
        Self {
            match_id: match_id.into(),
            viewer: observation.recipient.clone(),
        }
    }
}

/// The live board in play, and the action it stands at.
#[derive(Debug)]
struct InPlay {
    key: LiveKey,
    /// How many actions of the match the board shows.
    at: u32,
    /// The board as the viewer was last shown it at `at`, which a reading
    /// gives back.
    post: Observation,
}

/// The moves of a live match not yet played, by match, viewer and number.
#[derive(Resource, Debug, Default)]
pub struct LiveFeed {
    in_play: Option<InPlay>,
    held: Vec<(LiveKey, BTreeMap<u32, ObservedTransition>)>,
    /// The board in play as it stands, to put back on it before any move:
    /// a board coming back from being read (see [`Self::give_back`]).
    given_back: Option<ObservedTransition>,
}

impl LiveFeed {
    /// Hold `transition`, the match's action numbered `index`, seen as its
    /// board says. One the board in play already shows is dropped.
    pub fn offer(&mut self, match_id: &str, index: u32, transition: ObservedTransition) {
        let key = LiveKey::of(match_id, &transition.post);
        if self
            .in_play
            .as_ref()
            .is_some_and(|in_play| in_play.key == key && index <= in_play.at)
        {
            return;
        }
        let moves = match self.held.iter().position(|(held, _)| *held == key) {
            Some(found) => &mut self.held[found].1,
            None => {
                self.held.push((key, BTreeMap::new()));
                &mut self.held.last_mut().expect("just pushed").1
            }
        };
        moves.entry(index).or_insert(transition);
    }

    /// A board is asked for: the moves of any other match or viewer than a
    /// live board's are no part of it, and any other board, or none, takes
    /// no move held so far. Those up to its number it holds already, and go
    /// as it is laid (see [`Self::play`]). Moves sent after this are held,
    /// whoever's, for the board they follow.
    ///
    /// The same match and viewer asked for behind the board in play, as a
    /// reconnect's board is once the board it replaces has played a move
    /// sent after it, is asked for where the board in play stands: that move
    /// was taken, and the board asked for would never be sent it again. This
    /// trusts the board in play over a host that numbered the match back,
    /// which the host does not do: it writes each action to its log before
    /// it sends it.
    ///
    /// The board in play takes nothing more once another is asked for, nor
    /// anything given back to it: it is on its way out. (The request is taken
    /// in the next frame's `PreUpdate`, which leaves the game before anything
    /// plays, so this is the schedule's order said where the moves are.)
    pub(crate) fn ask(&mut self, board: &mut RequestedBoard) {
        match board {
            RequestedBoard::Live(live) => {
                let key = live.key();
                if let Some(in_play) = self
                    .in_play
                    .as_ref()
                    .filter(|in_play| in_play.key == key && in_play.at > live.index)
                {
                    live.index = in_play.at;
                    live.observation = in_play.post.clone();
                }
                self.held.retain(|(held, _)| *held == key);
            }
            _ => self.held.clear(),
        }
        self.stop();
    }

    /// The live board `key`, standing at `at` as `post` shows it, is in play.
    pub(crate) fn play(&mut self, key: LiveKey, at: u32, post: Observation) {
        if let Some((_, moves)) = self.held.iter_mut().find(|(held, _)| *held == key) {
            moves.retain(|&index, _| index > at);
        }
        self.in_play = Some(InPlay { key, at, post });
        self.given_back = None;
    }

    /// No live board is in play.
    pub(crate) fn stop(&mut self) {
        self.in_play = None;
        self.given_back = None;
    }

    /// The move the board in play takes next, if it has come: the one
    /// numbered after the board, played. Past a number the host skipped (see
    /// the module's word on when), the next one held is put on as the
    /// position it carries, without what happened in it, as that was a step
    /// from a position the board never stood at. One the board shows already
    /// is passed over: it is never held, and would take the board back.
    pub(crate) fn next(&mut self) -> Option<ObservedTransition> {
        if let Some(board) = self.given_back.take() {
            return Some(board);
        }
        let in_play = self.in_play.as_mut()?;
        let (_, moves) = self
            .held
            .iter_mut()
            .find(|(held, _)| *held == in_play.key)?;
        let following = in_play.at.checked_add(1)?;
        let (index, mut transition) = loop {
            let (index, transition) = moves.pop_first()?;
            if index > in_play.at {
                break (index, transition);
            }
        };
        if index != following {
            transition.events.clear();
        }
        in_play.at = index;
        in_play.post = transition.post.clone();
        Some(transition)
    }

    /// Whether a live board is in play.
    pub(crate) fn is_live(&self) -> bool {
        self.in_play.is_some()
    }

    /// The action the board in play stands at, or none while it is still to
    /// be given back from being read.
    pub(crate) fn stands_at(&self) -> Option<u32> {
        self.in_play
            .as_ref()
            .filter(|_| self.given_back.is_none())
            .map(|in_play| in_play.at)
    }

    /// How many moves the board in play will take now, one after another.
    pub(crate) fn ready(&self) -> usize {
        usize::from(self.given_back.is_some()) + self.held_for_play()
    }

    /// How many moves are held for the board in play, after its number.
    fn held_for_play(&self) -> usize {
        let Some(in_play) = &self.in_play else {
            return 0;
        };
        self.held
            .iter()
            .find(|(held, _)| *held == in_play.key)
            .map_or(0, |(_, moves)| {
                moves.range(in_play.at.saturating_add(1)..).count()
            })
    }

    /// Give the board in play back as the match stands, as it comes back
    /// from being read: skipped on to the newest move held for it, and put
    /// back whole before any move after it. The moves made while it was read
    /// are on it at once rather than played, as each was a step from a
    /// position the viewer never saw.
    pub(crate) fn give_back(&mut self) {
        let Some(in_play) = self.in_play.as_mut() else {
            return;
        };
        // A move the board shows already, were one held, is no newer.
        if let Some((_, moves)) = self.held.iter_mut().find(|(held, _)| *held == in_play.key)
            && let Some((index, transition)) = std::mem::take(moves).pop_last()
            && index > in_play.at
        {
            in_play.at = index;
            in_play.post = transition.post;
        }
        self.given_back = Some(ObservedTransition {
            post: in_play.post.clone(),
            events: Vec::new(),
        });
    }
}

/// Where the live board stands, as a tool that drives the page reads it: the
/// board being read or not, the live board in play and the action it stands
/// at, and the moves held for each match and viewer. A board that stops
/// taking moves says why here: still read, or none of its moves come.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LiveFeedReport {
    /// The board shows a moment the match has moved on from.
    pub review_active: bool,
    /// The live board in play, or none.
    pub in_play: Option<LiveFeedBoard>,
    /// The moves held, by whose they are.
    pub held: Vec<LiveFeedHeld>,
}

/// A live board in play, and the action it stands at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LiveFeedBoard {
    pub match_id: String,
    /// The seat it is seen from, or none for a watcher.
    pub viewer: Option<String>,
    pub at: u32,
}

/// The moves held for one match and viewer, by their numbers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LiveFeedHeld {
    pub match_id: String,
    pub viewer: Option<String>,
    pub numbers: Vec<u32>,
}

impl LiveFeedReport {
    /// Read the live board's state off `world`.
    pub fn read(world: &World) -> Self {
        let review_active = world
            .get_resource::<super::review::BoardReview>()
            .is_some_and(super::review::BoardReview::is_active);
        let Some(feed) = world.get_resource::<LiveFeed>() else {
            return Self {
                review_active,
                in_play: None,
                held: Vec::new(),
            };
        };
        let viewer = |key: &LiveKey| key.viewer.as_ref().map(ToString::to_string);
        Self {
            review_active,
            in_play: feed.in_play.as_ref().map(|in_play| LiveFeedBoard {
                match_id: in_play.key.match_id.clone(),
                viewer: viewer(&in_play.key),
                at: in_play.at,
            }),
            held: feed
                .held
                .iter()
                .map(|(key, moves)| LiveFeedHeld {
                    match_id: key.match_id.clone(),
                    viewer: viewer(key),
                    numbers: moves.keys().copied().collect(),
                })
                .collect(),
        }
    }
}

#[cfg(test)]
impl LiveFeed {
    /// Whether no move is held for any board, as a test reads it.
    pub(crate) fn is_empty_for_test(&self) -> bool {
        self.held.iter().all(|(_, moves)| moves.is_empty())
    }

    /// Queue `transition` as the next move of a live board in play, as a
    /// host would number it, for a test of the board taking it.
    pub(crate) fn push_next(&mut self, transition: ObservedTransition) {
        let key = LiveKey::of("test", &transition.post);
        if self
            .in_play
            .as_ref()
            .is_none_or(|in_play| in_play.key != key)
        {
            self.in_play = Some(InPlay {
                key: key.clone(),
                at: 0,
                post: transition.post.clone(),
            });
        }
        let at = self.in_play.as_ref().map_or(0, |in_play| in_play.at);
        let last = self
            .held
            .iter()
            .find(|(held, _)| *held == key)
            .and_then(|(_, moves)| moves.last_key_value().map(|(index, _)| *index))
            .unwrap_or(at);
        self.offer("test", last.max(at) + 1, transition);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::loading::{MatchMap, tests::live_match};

    /// A move seen by `seat`, or by a watcher, told apart by its day.
    fn seen_by(seat: Option<&str>, day: u64) -> ObservedTransition {
        let mut post = live_match(false).observation;
        post.recipient = seat.map(PlayerId::from);
        post.turn.day = day;
        ObservedTransition {
            post,
            events: Vec::new(),
        }
    }

    fn live_board(match_id: &str, seat: Option<&str>, index: u32) -> RequestedBoard {
        let mut live = live_match(false);
        live.observation = seen_by(seat, 1).post;
        live.match_id = match_id.to_string();
        live.index = index;
        live.into()
    }

    fn days(feed: &mut LiveFeed) -> Vec<u64> {
        std::iter::from_fn(|| feed.next())
            .map(|transition| transition.post.turn.day)
            .collect()
    }

    fn in_play(feed: &mut LiveFeed, match_id: &str, seat: Option<&str>, at: u32) {
        let post = seen_by(seat, 0).post;
        feed.play(LiveKey::of(match_id, &post), at, post);
    }

    #[test]
    fn a_move_is_played_once_and_in_order_whenever_it_came() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        // Out of order, and one sent again, all before the board takes any:
        // it takes them in order, each once.
        feed.offer("a", 6, seen_by(Some("p1"), 6));
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.offer("a", 5, seen_by(Some("p1"), 50));
        feed.offer("a", 4, seen_by(Some("p1"), 4));
        // Nothing the board shows already is kept.
        assert!(feed.held[0].1.keys().eq([5, 6].iter()));

        assert_eq!(days(&mut feed), [5, 6]);
        feed.offer("a", 6, seen_by(Some("p1"), 60));
        assert_eq!(days(&mut feed), Vec::<u64>::new());
        // Nothing the board shows already is kept.
        assert!(feed.held.iter().all(|(_, moves)| moves.is_empty()));
    }

    #[test]
    fn a_move_lost_between_is_passed_by_the_next_put_on_as_its_position() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        let mut sixth = seen_by(Some("p1"), 6);
        sixth
            .events
            .push(awvm::semantic::ObservedEvent::MovementStopped {
                unit: awvm::semantic::ObservedUnitRef::Enemy {
                    position: awbrn_map::Pos::new(0, 0),
                },
            });
        let mut seventh = seen_by(Some("p1"), 7);
        seventh
            .events
            .push(awvm::semantic::ObservedEvent::MovementStopped {
                unit: awvm::semantic::ObservedUnitRef::Enemy {
                    position: awbrn_map::Pos::new(0, 0),
                },
            });
        feed.offer("a", 6, sixth);
        feed.offer("a", 7, seventh);
        assert_eq!(feed.ready(), 2);

        // The sixth is put on whole, with nothing played of a step from a
        // position the board never stood at; the seventh follows it.
        let put_on = feed.next().unwrap();
        assert_eq!((put_on.post.turn.day, put_on.events.len()), (6, 0));
        let played = feed.next().unwrap();
        assert_eq!((played.post.turn.day, played.events.len()), (7, 1));

        // The fifth, were it to come after all, is behind the board.
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        assert_eq!(days(&mut feed), Vec::<u64>::new());
    }

    #[test]
    fn a_report_says_where_the_live_board_stands_and_what_waits() {
        let mut world = World::new();
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 6, seen_by(Some("p1"), 6));
        feed.offer("b", 2, seen_by(None, 2));
        world.insert_resource(feed);
        assert_eq!(
            LiveFeedReport::read(&world),
            LiveFeedReport {
                review_active: false,
                in_play: Some(LiveFeedBoard {
                    match_id: "a".into(),
                    viewer: Some("p1".into()),
                    at: 4,
                }),
                held: vec![
                    LiveFeedHeld {
                        match_id: "a".into(),
                        viewer: Some("p1".into()),
                        numbers: vec![6],
                    },
                    LiveFeedHeld {
                        match_id: "b".into(),
                        viewer: None,
                        numbers: vec![2],
                    },
                ],
            }
        );
    }

    /// A move the board shows already, were one held, is passed over rather
    /// than taking the board back.
    #[test]
    fn a_move_the_board_shows_already_is_passed_over() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.held[0].1.insert(3, seen_by(Some("p1"), 3));
        feed.held[0].1.insert(4, seen_by(Some("p1"), 4));
        assert_eq!(days(&mut feed), [5]);
    }

    /// A number skipped on the board's own connection never stalls the
    /// board: every move after it is taken, and none is held behind it.
    #[test]
    fn a_lost_move_holds_back_none_of_the_moves_after_it() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        for index in 6..=40 {
            feed.offer("a", index, seen_by(Some("p1"), u64::from(index)));
        }
        assert_eq!(days(&mut feed), (6..=40).collect::<Vec<u64>>());
        assert!(feed.is_empty_for_test());
    }

    #[test]
    fn another_match_or_viewer_plays_nothing_on_the_board() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("b", 5, seen_by(Some("p1"), 5));
        feed.offer("a", 5, seen_by(Some("p2"), 5));
        feed.offer("a", 5, seen_by(None, 5));

        assert_eq!(days(&mut feed), Vec::<u64>::new());
    }

    #[test]
    fn no_move_plays_with_no_live_board_in_play() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.stop();
        feed.offer("a", 5, seen_by(Some("p1"), 5));

        assert_eq!(days(&mut feed), Vec::<u64>::new());
        assert_eq!(feed.ready(), 0);
    }

    /// A reconnect's board is asked for while the board it replaces still
    /// shows an older number: moves up to the new number are in the new
    /// board, so the old one takes none of them, and the next waits for the
    /// new board.
    #[test]
    fn a_new_position_asked_for_holds_its_moves_from_the_board_it_replaces() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.ask(&mut live_board("a", Some("p1"), 7));
        feed.offer("a", 8, seen_by(Some("p1"), 8));
        assert_eq!(days(&mut feed), Vec::<u64>::new(), "the old board waits");

        in_play(&mut feed, "a", Some("p1"), 7);
        // Nothing the new board shows is kept for it.
        assert!(feed.held[0].1.keys().eq([8].iter()));
        assert_eq!(days(&mut feed), [8]);
    }

    /// A reconnect's board asked for once the board it replaces has played a
    /// move sent after it starts where that board stands, and takes the
    /// moves after: none is lost, and none played twice.
    #[test]
    fn a_position_sent_again_behind_the_board_in_play_starts_where_it_stands() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 12);
        feed.offer("a", 13, seen_by(Some("p1"), 13));
        assert_eq!(days(&mut feed), [13], "the old board plays it");

        let mut again = live_board("a", Some("p1"), 12);
        feed.ask(&mut again);
        let RequestedBoard::Live(again) = again else {
            unreachable!()
        };
        assert_eq!((again.index, again.observation.turn.day), (13, 13));
        feed.offer("a", 14, seen_by(Some("p1"), 14));
        in_play(&mut feed, "a", Some("p1"), again.index);
        assert_eq!(days(&mut feed), [14]);

        // Another viewer's board of the match is asked for as sent.
        let mut other = live_board("a", Some("p2"), 3);
        feed.ask(&mut other);
        let RequestedBoard::Live(other) = other else {
            unreachable!()
        };
        assert_eq!(other.index, 3);
    }

    /// The moves of the page asking for its board come before the board
    /// does: they wait for it, under their own match and seat.
    #[test]
    fn moves_sent_before_their_board_is_asked_for_wait_for_it() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.ask(&mut RequestedBoard::Leave);
        feed.offer("b", 21, seen_by(Some("p2"), 21));
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.ask(&mut live_board("b", Some("p2"), 20));
        in_play(&mut feed, "b", Some("p2"), 20);

        assert_eq!(days(&mut feed), [21]);
        assert!(feed.held.iter().all(|(key, _)| key.match_id == "b"));
    }

    #[test]
    fn any_other_board_asked_for_drops_every_move_held() {
        let editor = RequestedBoard::Editor(awbrn_map::AwbwMap::new(
            awbrn_map::Dimensions::new(2, 2),
            awbrn_types::AwbwTerrain::Plain,
        ));
        let map = RequestedBoard::MatchMap(MatchMap {
            map: live_match(false).map,
            players: Vec::new(),
            unseen: true,
        });
        for mut board in [
            RequestedBoard::Leave,
            RequestedBoard::Preview(1),
            editor,
            map,
        ] {
            let mut feed = LiveFeed::default();
            feed.offer("a", 5, seen_by(Some("p1"), 5));
            feed.ask(&mut board);
            in_play(&mut feed, "a", Some("p1"), 4);
            assert_eq!(days(&mut feed), Vec::<u64>::new(), "{board:?}");
        }
    }

    #[test]
    fn a_board_read_back_comes_back_at_the_newest_move_held() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.offer("a", 6, seen_by(Some("p1"), 6));
        feed.offer("a", 8, seen_by(Some("p1"), 8));

        feed.give_back();
        assert_eq!(days(&mut feed), [8], "given back at 8, past the lost 7");
        feed.offer("a", 7, seen_by(Some("p1"), 7));
        feed.offer("a", 9, seen_by(Some("p1"), 9));
        assert_eq!(days(&mut feed), [9]);
    }

    /// A move sent again for a number the board shows already gives the
    /// board back as it stood, not as the older move left it.
    #[test]
    fn a_board_read_back_comes_back_as_it_stood_past_a_move_sent_again() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 5);
        feed.offer("a", 3, seen_by(Some("p1"), 3));
        feed.give_back();
        assert_eq!(days(&mut feed), [0]);
    }

    /// The moves a new board shows already are no part of it given back: it
    /// comes back as laid, not under one of them.
    #[test]
    fn a_board_read_back_comes_back_as_laid_not_under_a_move_it_shows() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 6, seen_by(Some("p1"), 6));
        in_play(&mut feed, "a", Some("p1"), 7);
        feed.give_back();
        assert_eq!(days(&mut feed), [0]);
    }

    /// A move the board shows already, were one held, is never given back
    /// as the board.
    #[test]
    fn a_move_the_board_shows_already_is_never_given_back() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.held[0].1.clear();
        feed.held[0].1.insert(3, seen_by(Some("p1"), 3));
        feed.held[0].1.insert(4, seen_by(Some("p1"), 4));
        feed.give_back();
        assert_eq!(days(&mut feed), [0]);
    }

    /// A board given back and not yet taken is the board read's: a board laid
    /// after it, as a reconnect's, takes none of it.
    #[test]
    fn a_board_given_back_is_no_part_of_the_board_laid_after() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.give_back();
        in_play(&mut feed, "a", Some("p1"), 9);
        assert_eq!(days(&mut feed), Vec::<u64>::new());
    }

    /// Nor does a board laid with no live match behind it, as a watcher's map.
    #[test]
    fn a_board_given_back_is_no_part_of_a_board_with_no_live_match() {
        let mut feed = LiveFeed::default();
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.offer("a", 5, seen_by(Some("p1"), 5));
        feed.give_back();
        feed.stop();
        assert!(feed.next().is_none());
    }

    #[test]
    fn a_board_read_back_with_nothing_new_comes_back_as_it_was() {
        let mut feed = LiveFeed::default();
        feed.give_back();
        assert_eq!(
            days(&mut feed),
            Vec::<u64>::new(),
            "no live board, nothing to give back"
        );
        in_play(&mut feed, "a", Some("p1"), 4);
        feed.give_back();
        assert_eq!(days(&mut feed), [0]);
    }
}
