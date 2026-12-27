//! Missile silos ([`super::PlannerConfig::silos`]).
//!
//! The greedy policy never fires a silo. The strike takes three health bars
//! off every unit within two tiles of its target, ours too, and destroys
//! none. [`launches`] finds the strikes that a capturer can fire in this
//! turn, and [`approaches`] the moves that bring one nearer to a silo.
//!
//! All rules read the position that the player sees.

use awvm::ruleset::{self, MISSILE_SILO_STRIKE};
use awvm::semantic::{CAPTURE_REQUIRED_POINTS, CellIdx, Location, PlayerIdx, Pos, Silo, UnitId};
use awvm::session::{LegalScope, LegalVisitor, Order, OrderKind, OrderMask, Session};

use crate::agent::Play;

/// The least net value of a strike, in funds.
const MIN_STRIKE: f64 = 2_000.0;

/// The most tiles that may be left to a silo after the move of a unit that
/// walks to it.
const APPROACH_RANGE: u64 = 8;

/// The value that a strike on `center` takes off the enemy less what it takes
/// off `seat` and its allies, in funds.
fn strike_value(session: &Session, seat: PlayerIdx, center: Pos) -> f64 {
    let state = session.state();
    state
        .units
        .iter()
        .filter_map(|unit| {
            let Location::Board { position } = unit.location else {
                return None;
            };
            if !MISSILE_SILO_STRIKE.covers(center, position) {
                return None;
            }
            let lost = MISSILE_SILO_STRIKE.damage.min(unit.hp.saturating_sub(1));
            let value = ruleset::profile(unit.kind).cost as f64 * f64::from(lost) / 100.0;
            Some(if crate::threat::hostile(state, seat, unit.owner) {
                value
            } else {
                -value
            })
        })
        .sum()
}

/// The loaded silos of the board.
fn silos(session: &Session) -> Vec<(Pos, CellIdx)> {
    let board = &session.state().board;
    board
        .iter()
        .filter(|(_, tile)| tile.silo == Some(Silo::Ready))
        .filter_map(|(position, _)| Some((position, board.dimensions().cell_index(position)?)))
        .collect()
}

/// The tiles where each free capturer of `seat` can stop. A unit in the
/// middle of a capture is not free.
fn stops(session: &Session, seat: PlayerIdx) -> Vec<Order> {
    struct Stops(Vec<Order>);
    impl LegalVisitor for Stops {
        const ACTIONS: OrderMask = OrderMask::from_untargeted(&[OrderKind::Wait]);
        const DELETE: bool = false;

        fn order(&mut self, order: Order) {
            self.0.push(order);
        }
    }
    let state = session.state();
    let units: Vec<UnitId> = state
        .units
        .iter()
        .filter(|unit| {
            unit.owner == seat
                && ruleset::profile(unit.kind).can_capture
                && matches!(unit.location, Location::Board { position }
                    if state.board.tile(position).capture_points
                        .is_none_or(|points| points >= CAPTURE_REQUIRED_POINTS))
        })
        .map(|unit| unit.id)
        .collect();
    let mut stops = Stops(Vec::new());
    session.legal().visit_scoped(
        LegalScope {
            units: &units,
            unitless: false,
        },
        &mut stops,
    );
    stops.0
}

/// The best strike from each silo that a capturer of `seat`, the active seat,
/// can reach, fired by the cheapest such unit.
pub(super) fn launches(session: &Session, seat: PlayerIdx) -> Vec<Play> {
    let silos = silos(session);
    if silos.is_empty() {
        return Vec::new();
    }
    let state = session.state();
    let Some((target, value)) = state
        .board
        .positions()
        .map(|center| (center, strike_value(session, seat, center)))
        .max_by(|left, right| left.1.total_cmp(&right.1))
    else {
        return Vec::new();
    };
    let Some(target) = state.board.dimensions().cell_index(target) else {
        return Vec::new();
    };
    if value < MIN_STRIKE {
        return Vec::new();
    }
    let stops = stops(session, seat);
    silos
        .iter()
        .filter_map(|(_, silo)| {
            stops
                .iter()
                .filter(|order| order.destination() == *silo)
                .filter_map(|order| state.units.get(session.unit_of(*order)?))
                .min_by_key(|unit| (ruleset::profile(unit.kind).cost, unit.hp, unit.id))
                .map(|unit| Play::new(unit.id, *silo, OrderKind::Launch(target)))
        })
        .collect()
}

/// For each silo that no capturer of `seat` can reach in this turn, the move
/// of the nearest one toward it.
pub(super) fn approaches(session: &Session, seat: PlayerIdx) -> Vec<Play> {
    let silos = silos(session);
    if silos.is_empty() {
        return Vec::new();
    }
    let dimensions = session.state().board.dimensions();
    let stops = stops(session, seat);
    silos
        .iter()
        .filter(|(_, silo)| stops.iter().all(|order| order.destination() != *silo))
        .filter_map(|(at, _)| {
            let (closer, order) = stops
                .iter()
                .filter_map(|order| {
                    let stop = dimensions.position_of(order.destination())?;
                    Some((stop.distance(*at), order))
                })
                .min_by_key(|(closer, _)| *closer)?;
            (closer <= APPROACH_RANGE).then(|| Play::from_order(session, *order))?
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::State;

    use super::super::tests::{board_unit, empty_board, play_turn, probe_planner};
    use super::super::{Evaluator, MeanLuck, PlannerAgent, PlannerConfig};
    use super::*;

    const SILO: Pos = Pos::new(5, 2);

    /// A loaded silo, our infantry at `walker`, two enemy tanks, our own tank
    /// beside them, and one more enemy tank away from the others.
    fn silo_board(walker: Pos) -> (State, PlayerIdx) {
        let (mut state, ours, theirs) = empty_board(1);
        let tile = state.board.tile_mut(SILO);
        tile.terrain = Terrain::MissileSilo;
        tile.silo = Some(Silo::Ready);
        for (id, kind, owner, position) in [
            (1, UnitKind::Infantry, ours, walker),
            (2, UnitKind::Tank, theirs, Pos::new(9, 9)),
            (3, UnitKind::Tank, theirs, Pos::new(9, 11)),
            (4, UnitKind::Tank, ours, Pos::new(10, 12)),
            (5, UnitKind::Tank, theirs, Pos::new(2, 11)),
        ] {
            let unit = board_unit(id, kind, owner, Location::Board { position });
            state.units.push(unit);
        }
        state.next_unit_id = Some(6);
        (state, ours)
    }

    #[test]
    fn a_strike_hits_the_enemy_group_and_spares_our_units() {
        let (state, ours) = silo_board(Pos::new(3, 2));
        let mut session = Session::new(state);
        let plays = launches(&session, ours);
        assert_eq!(plays.len(), 1);
        let command = plays[0].command(&session).expect("the strike is legal");
        session
            .apply_command::<()>(command, &mut MeanLuck, &mut ())
            .expect("the strike plays");
        let health: Vec<u8> = session.state().units.iter().map(|unit| unit.hp).collect();
        assert_eq!(health, [100, 70, 70, 100, 100]);
    }

    #[test]
    fn a_spent_silo_does_not_fire() {
        let (mut state, ours) = silo_board(Pos::new(3, 2));
        state.board.tile_mut(SILO).silo = Some(Silo::Spent);
        assert_eq!(launches(&Session::new(state), ours), []);
    }

    #[test]
    fn a_strike_needs_a_target_that_is_worth_it() {
        let (mut state, ours) = silo_board(Pos::new(3, 2));
        // A unit at one health loses nothing.
        for unit in state.units.iter_mut().filter(|unit| unit.owner != ours) {
            unit.hp = 1;
        }
        assert_eq!(launches(&Session::new(state), ours), []);
    }

    #[test]
    fn a_capturer_out_of_reach_walks_toward_the_silo() {
        let (state, ours) = silo_board(Pos::new(0, 2));
        let session = Session::new(state);
        assert_eq!(launches(&session, ours), []);
        let plays = approaches(&session, ours);
        assert_eq!(plays.len(), 1);
        let stop = session
            .state()
            .board
            .dimensions()
            .position_of(plays[0].destination());
        assert_eq!(stop.map(|stop| stop.distance(SILO)), Some(2));
    }

    #[test]
    fn a_unit_in_the_middle_of_a_capture_stays() {
        let (mut state, ours) = silo_board(Pos::new(3, 2));
        let tile = state.board.tile_mut(Pos::new(3, 2));
        tile.terrain = Terrain::City;
        tile.owner = awvm::semantic::TileOwner::Neutral;
        tile.capture_points = Some(10);
        assert_eq!(launches(&Session::new(state), ours), []);
    }

    /// The walk pays only in the rollout, which fires the silo a turn later.
    #[test]
    fn the_planner_walks_to_the_silo() {
        for silos in [true, false] {
            let (state, _) = silo_board(Pos::new(0, 2));
            let mut session = Session::new(state);
            let config = PlannerConfig {
                silos,
                ..PlannerConfig::V9
            };
            play_turn(&mut PlannerAgent::with_config(1, config), &mut session);
            let walker = session.state().units.get(UnitId::new(1)).unwrap();
            let Location::Board { position } = walker.location else {
                panic!("the infantry is on the board");
            };
            assert_eq!(position.distance(SILO) == 2, silos, "{position:?}");
        }
    }

    #[test]
    fn a_rollout_turn_of_each_side_fires_the_silo() {
        let (mut state, ours) = silo_board(Pos::new(3, 2));
        let theirs = state.units.get(UnitId::new(2)).unwrap().owner;
        let position = Pos::new(7, 2);
        state.units.push(board_unit(
            6,
            UnitKind::Infantry,
            theirs,
            Location::Board { position },
        ));
        state.next_unit_id = Some(7);
        for (seat, shooter) in [(ours, 1), (theirs, 6)] {
            state.turn.active_player = state.player(seat).id().clone();
            state.turn.position = seat.get();
            let mut evaluator = Evaluator::new(PlannerConfig::V9.eval_weights);
            let mut replay =
                crate::replay_score::ReplayReader::new(PlannerConfig::V9.replay_score, false);
            let mut planner = probe_planner(&PlannerConfig::V9, &mut evaluator, &mut replay, ours);
            let (opening, _) = planner.rollout_opening(&mut Session::new(state.clone()), seat);
            assert!(
                opening
                    .iter()
                    .any(|play| play.unit() == Some(UnitId::new(shooter))
                        && matches!(play.kind(), OrderKind::Launch(_))),
                "{opening:?}"
            );
        }
    }

    /// Without rollouts, because a rollout can also fire the silo a turn
    /// later.
    #[test]
    fn the_planner_fires_the_silo() {
        let (state, _) = silo_board(Pos::new(3, 2));
        let config = PlannerConfig {
            rollout: crate::planner::RolloutConfig::REPLY,
            ..PlannerConfig::V9
        };
        let mut agent = PlannerAgent::with_config(1, config);
        let plays = play_turn(&mut agent, &mut Session::new(state));
        assert!(
            plays
                .iter()
                .any(|play| matches!(play.kind(), OrderKind::Launch(_))),
            "{plays:?}"
        );
    }
}
