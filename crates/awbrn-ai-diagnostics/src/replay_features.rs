//! The position features that the replay score is fitted to.
//!
//! `examples/awbw_evaluator.rs` writes them for recorded games, and the fit
//! gives [`awbrn_ai::replay_score::ReplayScore`] its coefficients.

use std::collections::BTreeMap;

use awvm::semantic::PlayerIdx;
use awvm::session::Session;

/// Additional features measured in the same way during fitting and play.
pub const EXTRA_FEATURE_NAMES: [&str; 8] = [
    "material_front",
    "property_capture",
    "production",
    "contest",
    "power_meter_army",
    "cop_ready_army",
    "scop_ready_army",
    "eagle_refresh",
];

/// Extract observable position and commander features for a duel.
pub fn replay_extra_features(session: &Session, seat: PlayerIdx) -> BTreeMap<String, f64> {
    let mut stock = awbrn_ai::Evaluator::new(awbrn_ai::EvalWeights::STANDARD);
    EXTRA_FEATURE_NAMES
        .iter()
        .map(|name| (*name).to_owned())
        .zip(extra_values(&mut stock, session, seat))
        .collect()
}

/// Read the extra features in the order of [`EXTRA_FEATURE_NAMES`].
///
/// The stock terms come from `stock`. A stock weight of zero gives zero.
fn extra_values(
    stock: &mut awbrn_ai::Evaluator,
    session: &Session,
    seat: PlayerIdx,
) -> [f64; EXTRA_FEATURE_NAMES.len()] {
    use awvm::commander::{PowerLevel, power_activation_cost};
    use awvm::ruleset::{CommanderKind, UnitKind, profile};
    use awvm::semantic::{Location, PowerState, UnitAction};
    let state = session.state();
    let terms = stock.breakdown_in(session, seat).terms;
    let mut power = [0.0; 4];
    for (owner, player) in state.players.seats() {
        let sign = if owner == seat { 1.0 } else { -1.0 };
        let army = state
            .units
            .iter()
            .filter(|unit| unit.owner == owner)
            .map(|unit| profile(unit.kind).cost as f64 * f64::from(unit.hp) / 100.0)
            .sum::<f64>();
        let Some(co) = player.commanders.iter().find(|co| co.active) else {
            continue;
        };
        let cop = power_activation_cost(co.id, PowerLevel::Cop, co.power_uses)
            .ok()
            .flatten();
        let scop = power_activation_cost(co.id, PowerLevel::Scop, co.power_uses)
            .ok()
            .flatten();
        let full = scop.or(cop).unwrap_or(u64::MAX).max(1);
        power[0] += sign * army * (co.power_charge as f64 / full as f64).min(1.0);
        power[1] += sign * army * f64::from(cop.is_some_and(|cost| co.power_charge >= cost));
        power[2] += sign * army * f64::from(scop.is_some_and(|cost| co.power_charge >= cost));
        // Only Lightning Strike, the super power, refreshes unit actions.
        if co.id == CommanderKind::Eagle {
            let available = scop.is_some_and(|cost| co.power_charge >= cost);
            let active = matches!(player.power_state, PowerState::Scop { .. });
            let refresh = state
                .units
                .iter()
                .filter(|unit| {
                    unit.owner == owner
                        && matches!(unit.location, Location::Board { .. })
                        && !matches!(unit.kind, UnitKind::Infantry | UnitKind::Mech)
                        && ((available && unit.action == UnitAction::Spent)
                            || (active && unit.action == UnitAction::Ready))
                })
                .map(|unit| profile(unit.kind).cost as f64 * f64::from(unit.hp) / 100.0)
                .sum::<f64>();
            power[3] += sign * refresh;
        }
    }
    [
        terms.front,
        terms.capture,
        terms.production,
        terms.contest,
        power[0],
        power[1],
        power[2],
        power[3],
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_ai::replay_score::{ReplayReader, ReplayScore};

    /// The score from the fitted features, with fresh maps for each read.
    ///
    /// Half the difference of the two seat logits removes the turn index, and
    /// the absolute bank feature becomes half a delta.
    fn reference_value(score: &ReplayScore, session: &Session, seat: PlayerIdx) -> f64 {
        let state = session.state();
        let features = crate::feature_analysis::observable_features(state, seat, 0).unwrap();
        let rival = state
            .players
            .seats()
            .find(|(other, _)| *other != seat)
            .unwrap()
            .1;
        let extra = replay_extra_features(session, seat);
        score.material * features.material_delta
            + score.income * features.income_delta
            + score.bank * 0.5 * (features.own_bank - rival.funds as f64)
            + score.unit_count * features.unit_count_delta
            + score.capture_progress * features.capture_progress_delta
            + score.front_position * features.front_position_delta
            + score.immediate_threat * features.immediate_threat_safety_delta
            + score.deferred_threat * features.deferred_threat_safety_delta
            + score.material_front * extra["material_front"]
            + score.property_capture * extra["property_capture"]
            + score.production * extra["production"]
            + score.contest * extra["contest"]
            + score.power_meter_army * extra["power_meter_army"]
            + score.cop_ready_army * extra["cop_ready_army"]
            + score.scop_ready_army * extra["scop_ready_army"]
            + score.eagle_refresh * extra["eagle_refresh"]
    }

    struct MeanLuck;

    impl awvm::random::Entropy for MeanLuck {
        fn luck(
            &mut self,
            _polarity: awvm::random::Luck,
            domain: awvm::commander::Domain,
        ) -> Result<i64, awvm::random::RandomError> {
            Ok(domain.minimum + (domain.maximum - domain.minimum) / 2)
        }

        fn weather(&mut self) -> Result<awvm::ruleset::WeatherKind, awvm::random::RandomError> {
            Ok(awvm::ruleset::WeatherKind::Clear)
        }
    }

    /// The live score reads the same features as the fit.
    #[test]
    fn the_live_score_reads_the_fitted_features() {
        // The fit gives no weight to some features. A nonzero weight also
        // checks how the live score reads them.
        let every_feature = ReplayScore {
            front_position: 0.05,
            immediate_threat: 0.05,
            deferred_threat: 0.05,
            material_front: 0.05,
            property_capture: 0.05,
            production: 0.05,
            contest: 0.05,
            power_meter_army: 0.05,
            cop_ready_army: 0.05,
            scop_ready_army: 0.05,
            eagle_refresh: 0.05,
            ..ReplayScore::CUP_3_4
        };
        let scores = [ReplayScore::CUP_3_4, every_feature];
        let root = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../awbrn-ai/tests/fixtures/replay_regressions/"
        );
        let mut readers = scores.map(|score| ReplayReader::new(score, false));
        let mut reads = 0;
        for day in 6..=11 {
            let bytes = std::fs::read(format!("{root}amber-valley-day{day:02}.json")).unwrap();
            let state: awvm::semantic::State = serde_json::from_slice(&bytes).unwrap();
            let mut agent = awbrn_ai::HARD.agent(day);
            let turn = awbrn_ai::harness::run_agent_turn_unmeasured(
                state.clone(),
                agent.as_mut(),
                &mut MeanLuck,
                awbrn_ai::HARD.node_budget(),
            )
            .unwrap();
            let mut session = Session::new(state);
            let seats = session
                .state()
                .players
                .seats()
                .map(|(seat, _)| seat)
                .collect::<Vec<_>>();
            for command in std::iter::once(None).chain(turn.commands.iter().map(Some)) {
                if let Some(command) = command {
                    let order = session.resolve(command).unwrap();
                    session.apply(order, &mut MeanLuck, &mut ()).unwrap();
                }
                if !matches!(
                    session.state().match_state,
                    awvm::semantic::Match::Active { .. }
                ) {
                    break;
                }
                for (score, reader) in scores.iter().zip(&mut readers) {
                    for seat in &seats {
                        let expected = reference_value(score, &session, *seat);
                        let actual = reader.value_in(&session, *seat);
                        // The stock score puts its rounding residual in the
                        // front term. Without the unused stock terms, that
                        // residual can change in the last bits.
                        assert!(
                            (expected - actual).abs() <= 1e-9 * expected.abs().max(1.0),
                            "day {day}: {expected} != {actual}"
                        );
                        reads += 1;
                    }
                }
            }
        }
        assert!(reads > 100, "{reads}");
    }

    #[test]
    fn extra_features_are_antisymmetric() {
        let mut state = awbrn_ai::puzzles::suite()
            .into_iter()
            .find(|puzzle| puzzle.name == "focus-fire")
            .unwrap()
            .state;
        let seats = state
            .players
            .seats()
            .map(|(seat, _)| seat)
            .collect::<Vec<_>>();
        state.player_mut(seats[0]).commanders[0].id = awvm::ruleset::CommanderKind::Eagle;
        state.player_mut(seats[0]).commanders[0].power_charge = 81_000;
        let session = Session::new(state);
        let a = replay_extra_features(&session, seats[0]);
        let b = replay_extra_features(&session, seats[1]);
        for name in EXTRA_FEATURE_NAMES {
            assert!((a[name] + b[name]).abs() < 1e-8, "{name}");
        }
        assert!(a["power_meter_army"] > 0.0);
        assert!(a["scop_ready_army"] > 0.0);
    }
}
