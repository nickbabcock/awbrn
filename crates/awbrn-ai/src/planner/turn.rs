//! One simulated turn of the greedy policy.

use awvm::random::Entropy;
use awvm::semantic::Match;
use awvm::session::{Mark, Session};
use awvm::transition::Command;

use super::ferry::ferry_plays_with;
use super::{PlannerConfig, play_order};
use crate::agent::Play;
use crate::agents::greedy::DecisionMemo;
use crate::agents::move_policy2::LogEntry;
use crate::agents::{GreedyAgent, Noise};
use crate::rng::Rng;

/// The course of a simulated turn.
#[derive(Default)]
pub(super) struct PlayedTurn {
    /// The orders, without an end of the turn that the policy leaves to us.
    pub plays: Vec<Play>,
    /// The position before the first order.
    pub start: Option<Mark>,
    /// The given plays that were legal.
    pub given: u64,
    /// The decisions of the policy.
    pub decisions: u64,
    /// Whether the turn ended. An order that the engine refuses stops it.
    pub complete: bool,
}

/// Play those of `given` that are legal, then `greedy` to the end of the turn.
/// The orders join its turn so far.
///
/// A given play can become illegal after an earlier one, and is skipped. With
/// `lenient`, so is one that the engine refuses.
pub(super) fn play_turn(
    session: &mut Session,
    greedy: &mut GreedyAgent,
    memo: &mut DecisionMemo,
    given: &[Play],
    entropy: &mut impl Entropy,
    lenient: bool,
) -> PlayedTurn {
    let mut turn = PlayedTurn::default();
    let side = session.state().turn.active_player.clone();
    let mut given = given.iter();
    while session.state().turn.active_player == side
        && matches!(session.state().match_state, Match::Active { .. })
    {
        let next = given.find_map(|play| Some((*play, play_order(session, play)?)));
        let (play, order) = if let Some((play, order)) = next {
            turn.given += 1;
            (Some(play), order)
        } else {
            turn.decisions += 1;
            let end = Command::EndTurn {
                player: side.clone(),
            };
            match greedy.order_in_session_with(session, memo) {
                Some(order) => (Play::from_order(session, order), order),
                None => match session.resolve(&end) {
                    Ok(order) => (None, order),
                    Err(_) => return turn,
                },
            }
        };
        let entry = LogEntry::of_order(session.state(), order);
        match session.apply(order, entropy, &mut ()) {
            Ok(mark) => turn.start.get_or_insert(mark),
            Err(_) if next.is_some() && lenient => continue,
            Err(_) => return turn,
        };
        if let Some(entry) = entry {
            greedy.push_turn_log(entry);
        }
        turn.plays.extend(play);
    }
    turn.complete = true;
    turn
}

/// Plays whole turns of both sides with the greedy policy of a planner and its
/// ferry plays, for self-play.
#[derive(Debug)]
pub struct Playout {
    greedy: GreedyAgent,
    memo: DecisionMemo,
}

impl Playout {
    pub fn new(config: &PlannerConfig, seed: u64) -> Self {
        Self {
            greedy: config.baseline.build_greedy(seed),
            memo: DecisionMemo::default(),
        }
    }

    /// Play the turn of the active seat, with luck from `rng`. `noise` makes it
    /// a sampled turn ([`super::SearchConfig::noise`]). `None` when an order
    /// fails.
    pub fn turn(&mut self, session: &mut Session, noise: Option<f64>, rng: &mut Rng) -> Option<()> {
        self.greedy.set_noise(noise.map(|strength| Noise {
            seed: rng.next_u64(),
            strength,
        }));
        self.greedy.clear_turn_log();
        let opening = ferry_plays_with(session, false);
        let (greedy, memo) = (&mut self.greedy, &mut self.memo);
        play_turn(session, greedy, memo, &opening, rng, true)
            .complete
            .then_some(())
    }
}
