//! The race of the lines in a match of two seats ([`SearchConfig`]).
//!
//! The rollout check of [`RolloutConfig`] plays three turns after each of 17
//! lines, which all differ from the seed plan in one order. This search adds
//! whole other turns, sampled from the greedy policy, and stops the rollouts
//! of most lines after the first turn. The value of a rollout is the mean
//! chance to win after each of its turns.

use super::*;
use crate::agents::Noise;
use crate::position_value::{PositionValue, SCALE, chance};

/// The search of a match of two seats, and the value that decides it.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub struct Duel {
    pub search: SearchConfig,
    /// The value of a position between two turns of a rollout. The lines keep
    /// the score of [`PlannerConfig::replay_score`]. In fog, it reads the enemy
    /// that the planner models.
    pub value: ValueModel,
}

/// The lines and the rollouts of a match of two seats.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchConfig {
    /// In place of [`PlannerConfig::kill_plans`].
    pub kill_plans: usize,
    /// The most reroute plans that become lines, by the score of their order
    /// alone.
    pub reroutes: usize,
    /// The turns that the seed policy plays with noise, each a line.
    pub samples: usize,
    /// The standard deviation of the noise in the utility of an order, of a
    /// unit and of a build.
    pub noise: f64,
    /// The most lines that play the first turn of a rollout, by score.
    pub lines: usize,
    /// The best of these lines, which play all turns.
    pub finalists: usize,
    /// The whole turns of a rollout, from the enemy reply on.
    pub turns: u8,
    /// The health points by which a luck roll can differ from the plan
    /// before the planner plans again. The rest of the plan must be legal.
    pub keep_within: u8,
}

impl Duel {
    /// The search of a turn after `plans` other plans.
    ///
    /// Later plans have fewer units left to order, so they get fewer lines. A
    /// turn in fog has about four times as many plans, so each one gets a third.
    pub(super) fn after(self, plans: u32, fog: bool) -> Self {
        let number = (plans as usize + 1) * if fog { 3 } else { 1 };
        let search = self.search;
        Self {
            search: SearchConfig {
                kill_plans: search.kill_plans.div_ceil(number),
                reroutes: search.reroutes.div_ceil(number),
                samples: search.samples.div_ceil(number),
                finalists: search.finalists.div_ceil(number),
                ..search
            },
            ..self
        }
    }
}

/// A line and its rollout so far.
struct Rollout {
    line: Line,
    /// The position after the turns so far.
    state: State,
    turns: u8,
    /// The sum of the chances after each turn. `None` after a refused order,
    /// which makes the rollout a loss for good.
    chances: Option<f64>,
    /// The value of the rollout so far, from -1 to 1.
    value: f64,
}

impl Rollout {
    fn new(line: Line) -> Self {
        Self {
            state: line.end_state.clone(),
            line,
            turns: 0,
            chances: Some(0.0),
            value: -1.0,
        }
    }
}

fn active(session: &Session) -> bool {
    matches!(session.state().match_state, Match::Active { .. })
}

/// Whether `current` is `expected` but for the health of units, by at most
/// `points` each, and the funds and power meters.
pub(super) fn luck_change(expected: &State, current: &State, points: u8) -> bool {
    expected.board == current.board
        && expected.turn == current.turn
        && expected.match_state == current.match_state
        && expected.weather == current.weather
        && expected.units.len() == current.units.len()
        && expected
            .units
            .iter()
            .zip(current.units.iter())
            .all(|(old, new)| {
                let mut same = *old;
                same.hp = new.hp;
                same == *new && old.hp.abs_diff(new.hp) <= points
            })
}

impl TurnPlanner<'_> {
    /// The sampled turns ([`SearchConfig::samples`]) after the plays
    /// `opening`.
    pub(super) fn samples(
        &mut self,
        session: &mut Session,
        opening: &[Play],
        search: &SearchConfig,
    ) -> Vec<Line> {
        let mut lines = Vec::new();
        for index in 0..search.samples as u64 {
            if self.out_of_work() {
                break;
            }
            let noise = Noise {
                seed: Rng::mix(self.seed ^ 0x5a ^ (index << 32)),
                strength: search.noise,
            };
            lines.extend(self.noisy_line(session, Generator::Sample, opening, Some(noise)));
        }
        lines
    }

    /// The best line of `seed` and `contenders`, which are sorted by score.
    ///
    /// Each line plays one turn of its rollout, and the best of them play the
    /// other turns. The seed plan plays all turns, and another line replaces
    /// it only with a better value.
    ///
    /// When the work ends in the first turns, the lines so far decide. The
    /// other turns start only with work left and then all finish, so that the
    /// values are means over equal turns. They can pass the threshold by all
    /// these turns of the seed and the finalists.
    pub(super) fn race(
        &mut self,
        session: &mut Session,
        seed: Line,
        contenders: Vec<Line>,
        duel: &Duel,
    ) -> Line {
        let Duel { search, value } = duel;
        let value = value.get();
        self.rollout_stats.checks += 1;
        let mut seed = Rollout::new(seed);
        self.advance(session, &mut seed, 1, value);
        let mut lines = Vec::new();
        for line in contenders.into_iter().take(search.lines) {
            if self.work_spent() {
                break;
            }
            let mut line = Rollout::new(line);
            self.advance(session, &mut line, 1, value);
            lines.push(line);
        }
        // Stable, so lines with equal values keep the order of the scores.
        let sort = |lines: &mut Vec<Rollout>| {
            lines.sort_by(|left, right| right.value.total_cmp(&left.value));
        };
        sort(&mut lines);
        lines.truncate(search.finalists);
        if !self.work_spent() {
            for line in std::iter::once(&mut seed).chain(&mut lines) {
                self.advance(session, line, search.turns, value);
            }
            sort(&mut lines);
        }
        match lines.into_iter().next() {
            Some(best) if best.value > seed.value => best.line,
            _ => seed.line,
        }
    }

    /// Play `rollout` on to `turns` turns after its line.
    fn advance(
        &mut self,
        session: &mut Session,
        rollout: &mut Rollout,
        turns: u8,
        model: &PositionValue,
    ) {
        let Some(mut chances) = rollout.chances else {
            return;
        };
        let start = rollout.state.clone();
        let value = self.roll(session, start, |planner, session, hard| {
            while rollout.turns < turns && active(session) {
                planner.roll_turn(session, hard, true)?;
                rollout.turns += 1;
                if active(session) {
                    let worth = model.value(planner.replay, session)?;
                    let own = active_seat(session.state()) == Some(planner.seat);
                    chances += chance(if own { worth } else { -worth });
                }
            }
            rollout.state = session.state().clone();
            // An ended game has its own value, not the mean on the way to it.
            let value = if active(session) {
                let mean = chances / f64::from(rollout.turns);
                planner.contest_value(session, SCALE * mean)
            } else {
                planner.leaf_value(session)
            };
            Some(value - rollout.line.penalty)
        });
        rollout.chances = value.map(|_| chances);
        rollout.value = value.map_or(-1.0, chance);
    }
}
