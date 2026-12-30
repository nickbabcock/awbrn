//! The race of the lines in a match of two seats ([`SearchConfig`]).
//!
//! The rollout check of [`RolloutConfig`] plays three turns after each of 17
//! lines, which all differ from the seed plan in one order. This search adds
//! whole other turns, sampled from the greedy policy, and stops the rollouts
//! of most lines after the first turn. The value of a rollout is the mean
//! chance to win after each of its turns. The best line then improves in one area
//! at a time ([`SearchConfig::refine`]).

use awvm::semantic::{Pos, Unit, UnitAction};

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
    /// The most tries to improve the best line of the race with the work that is
    /// left. In each one, the units of one area play again with noise, and the
    /// other orders stay.
    pub refine: usize,
}

/// One plan can use the work left in the turn divided by this, so that the
/// plans after later surprises have work too.
pub(super) const PLAN_SHARE: u64 = 2;
/// The distance from an enemy within which a unit takes part in a fight.
const FIGHT_TILES: u64 = 7;
/// The most units that a try of [`SearchConfig::refine`] orders again.
pub(super) const AREA_UNITS: u64 = 7;
/// How far the score of such a try can be below the best line, in funds. The
/// others seldom win, and a rollout is most of the work of a try.
const TRY_WINDOW: f64 = 5_000.0;

impl Duel {
    /// The search of a turn after `plans` other plans.
    ///
    /// Later plans have fewer units left to order, so they get fewer lines. A
    /// turn in fog has several times as many plans, so each one gets a third.
    pub(super) fn after(self, plans: u32, fog: bool) -> Self {
        let number = (plans as usize + 1) * if fog { 3 } else { 1 };
        let search = self.search;
        Self {
            search: SearchConfig {
                kill_plans: search.kill_plans.div_ceil(number),
                reroutes: search.reroutes.div_ceil(number),
                samples: search.samples.div_ceil(number),
                finalists: search.finalists.div_ceil(number),
                refine: search.refine.div_ceil(number),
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
    /// The value after the first turn, or of a line that ends the match.
    first: f64,
}

impl Rollout {
    fn new(line: Line) -> Self {
        Self {
            state: line.end_state.clone(),
            line,
            turns: 0,
            chances: Some(0.0),
            value: -1.0,
            first: -1.0,
        }
    }
}

fn active(session: &Session) -> bool {
    matches!(session.state().match_state, Match::Active { .. })
}

/// The ready units of `seat` near an enemy, with their tiles.
fn fighters(state: &State, seat: PlayerIdx) -> Vec<(UnitId, Pos)> {
    let on_board = |unit: &Unit| match unit.location {
        Location::Board { position } => Some((unit.id, position)),
        Location::Cargo { .. } => None,
    };
    let enemies: Vec<Pos> = state
        .units
        .iter()
        .filter(|unit| crate::threat::hostile(state, seat, unit.owner))
        .filter_map(|unit| Some(on_board(unit)?.1))
        .collect();
    state
        .units
        .iter()
        .filter(|unit| unit.owner == seat && unit.action == UnitAction::Ready)
        .filter_map(on_board)
        .filter(|(_, at)| {
            enemies
                .iter()
                .any(|enemy| enemy.distance(*at) <= FIGHT_TILES)
        })
        .collect()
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
        let best = match lines.into_iter().next() {
            Some(best) if best.value > seed.value => best,
            _ => seed,
        };
        self.refine(session, best, search, value)
    }

    /// Improve `best` in one area at a time ([`SearchConfig::refine`]).
    ///
    /// A side with several fronts has several fights that change each other
    /// little. A sampled turn is good in some of them and bad in others, so
    /// more whole turns seldom find one that is good in all.
    fn refine(
        &mut self,
        session: &mut Session,
        mut best: Rollout,
        search: &SearchConfig,
        model: &PositionValue,
    ) -> Line {
        let fighters = fighters(session.state(), self.seat);
        if fighters.is_empty() {
            return best.line;
        }
        let mut rng = Rng::from_seed(Rng::mix(self.seed ^ 0x4ef1));
        for _ in 0..search.refine {
            if self.out_of_work() {
                break;
            }
            let (_, center) = fighters[rng.below(fighters.len() as u64) as usize];
            let mut area = fighters.clone();
            area.sort_by_key(|(unit, at)| (at.distance(center), unit.get()));
            area.truncate(1 + rng.below(AREA_UNITS) as usize);
            let in_area =
                |id: Option<UnitId>| id.is_some_and(|id| area.iter().any(|(unit, _)| *unit == id));
            // The builds come after the orders of the area, so they are made again.
            let prefix: Vec<Play> = best
                .line
                .plays
                .iter()
                .filter(|play| {
                    !matches!(play.kind(), OrderKind::Produce(_) | OrderKind::EndTurn)
                        && !in_area(play.unit())
                        && !in_area(play.cargo())
                })
                .copied()
                .collect();
            let noise = Noise {
                seed: rng.next_u64(),
                strength: search.noise,
            };
            let Some(mut line) = self.noisy_line(session, Generator::Refine, &prefix, Some(noise))
            else {
                continue;
            };
            if line.score < best.line.score - TRY_WINDOW || line.end_state == best.line.end_state {
                continue;
            }
            line.penalty = best.line.penalty;
            let mut line = Rollout::new(line);
            self.advance(session, &mut line, 1, model);
            if line.first < best.first {
                continue;
            }
            self.advance(session, &mut line, search.turns, model);
            if line.value > best.value {
                best = line;
            }
        }
        best.line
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
        // A line that ends the match plays no turn.
        if rollout.turns <= 1 {
            rollout.first = rollout.value;
        }
    }
}
