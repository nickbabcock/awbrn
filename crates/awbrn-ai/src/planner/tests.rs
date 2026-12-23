use super::*;
use crate::board::arena;
use crate::harness::{Limits, next_command_fingerprint, play, play_observed};
use crate::puzzles::{solve, suite};

fn deterministic() -> PlannerConfig {
    PlannerConfig {
        turn_work: None,
        ..PlannerConfig::V1
    }
}

#[test]
fn production_does_not_replan_after_unit_names_change() {
    let config = PlannerConfig {
        turn_work: None,
        ..PlannerConfig::V7
    };
    let mut agent = PlannerAgent::with_config(7, config);
    let mut session = Session::new(arena(false, 7));
    let view = awvm::semantic::observe(
        &awvm::semantic::AwbwVisibility,
        session.state(),
        &session.state().turn.active_player,
    )
    .unwrap();
    agent.start_match();
    let first = agent.act(&view, NodeBudget::FOUR).unwrap();
    assert!(matches!(first.kind(), OrderKind::Produce(_)));
    let plans = agent.stats().plans;
    let command = first.command(&session).unwrap();
    session
        .apply_command(command, &mut MeanLuck, &mut ())
        .unwrap();
    let view = awvm::semantic::observe(
        &awvm::semantic::AwbwVisibility,
        session.state(),
        &session.state().turn.active_player,
    )
    .unwrap();
    agent.act(&view, NodeBudget::FOUR);
    assert_eq!(agent.stats().plans, plans);
}

#[test]
fn equivalent_positions_remap_actors_and_reject_changed_unit_facts() {
    use awvm::ruleset::{self, Terrain, UnitKind};
    use awvm::semantic::{Board, Concealment, Pos, Tile, Unit, UnitAction, UnitStore};

    let mut expected = arena(false, 7);
    let ours = expected.players.seat(&expected.turn.active_player).unwrap();
    let other = expected
        .players
        .seats()
        .map(|(seat, _)| seat)
        .find(|seat| *seat != ours)
        .unwrap();
    expected.board = Board::new(9, 9, vec![Tile::new(Terrain::Plain); 81]).unwrap();
    let unit = |id, owner, position| {
        let profile = ruleset::profile(UnitKind::Infantry);
        Unit {
            id: UnitId::new(id),
            kind: UnitKind::Infantry,
            owner,
            hp: 100,
            fuel: profile.max_fuel,
            ammo: profile.max_ammo,
            action: UnitAction::Ready,
            concealment: Concealment::Exposed,
            location: Location::Board { position },
        }
    };
    let actor = unit(200, ours, Pos::new(2, 2));
    let enemy = unit(100, other, Pos::new(8, 8));
    expected.units = UnitStore::new(vec![enemy, actor]).unwrap();
    expected.next_unit_id = Some(201);
    let mut current = expected.clone();
    current.units = UnitStore::new(vec![
        Unit {
            id: UnitId::new(3),
            ..actor
        },
        Unit {
            id: UnitId::new(4),
            ..enemy
        },
    ])
    .unwrap();
    current.next_unit_id = Some(5);
    assert!(position::matches(&expected, &current));
    let destination = current
        .board
        .dimensions()
        .cell_index(Pos::new(2, 3))
        .unwrap();
    let play = Play::new(actor.id, destination, OrderKind::Wait);
    let mapped = position::remap(&expected, &current, play).unwrap();
    assert_eq!(mapped.unit(), Some(UnitId::new(3)));
    assert_eq!(mapped.kind(), play.kind());
    assert_eq!(mapped.destination(), destination);
    current.units.get_mut(UnitId::new(4)).unwrap().hp = 90;
    assert!(!position::matches(&expected, &current));
}

#[test]
fn the_replay_score_survives_match_reset_and_changes_only_the_score() {
    let mut candidate = PlannerAgent::with_config(7, PlannerConfig::V6);
    let state = suite().remove(0).state;
    let view = awvm::semantic::observe(
        &awvm::semantic::AwbwVisibility,
        &state,
        &state.turn.active_player,
    )
    .unwrap();
    let mut plays = Vec::new();
    for _ in 0..2 {
        candidate.start_match();
        assert!(candidate.replay.is_some());
        plays.push(candidate.act(&view, NodeBudget::new(32).unwrap()));
    }
    assert_eq!(plays[0], plays[1]);
    assert!(plays[0].is_some());
    assert_ne!(
        PlannerConfig::V6.fingerprint(),
        PlannerConfig::V5.fingerprint()
    );
    assert!(
        PlannerAgent::with_config(7, PlannerConfig::V5)
            .replay
            .is_none()
    );
}

#[test]
fn the_replay_score_keeps_terminal_scores() {
    let mut state = arena(false, 3);
    let seat = state.players.seats().next().unwrap().0;
    state.match_state = Match::Finished {
        outcome: awvm::semantic::Outcome::Cancelled {
            reason: "test".into(),
        },
    };
    let session = Session::new(state);
    let mut evaluator = Evaluator::new(PlannerConfig::V6.eval_weights);
    let mut replay = ReplayReader::new(ReplayScore::CUP_3_4);
    let mut planner = TurnPlanner {
        rollout: None,
        played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
        config: &PlannerConfig::V6,
        seed: 7,
        seat,
        evaluator: &mut evaluator,
        replay: Some(&mut replay),
        candidates: 0,
        work: 0,
        work_left: None,
        nodes_left: 32,
        fog: None,
        march: MarchTurn::default(),
        rollout_stats: RolloutStats::default(),
        decisions: DecisionMemo::default(),
    };
    assert_eq!(planner.leaf_value(&session), 0.0);
    let own_team = session.state().player(seat).team.clone();
    let other_team = session
        .state()
        .players
        .seats()
        .find(|(other, _)| *other != seat)
        .unwrap()
        .1
        .team
        .clone();
    for (winner, expected) in [
        (own_team, crate::eval::DECISIVE),
        (other_team, -crate::eval::DECISIVE),
    ] {
        let mut state = session.state().clone();
        state.match_state = Match::Finished {
            outcome: awvm::semantic::Outcome::Victory {
                winners: vec![winner],
                reason: awvm::semantic::VictoryReason::HqCapture,
            },
        };
        assert_eq!(planner.leaf_value(&Session::new(state)), expected);
    }
}

#[test]
fn the_replay_score_is_antisymmetric_and_fog_keeps_the_stock_score() {
    let mut state = arena(false, 3);
    let seats = state
        .players
        .seats()
        .map(|(seat, _)| seat)
        .collect::<Vec<_>>();
    state.player_mut(seats[0]).funds = 20_000;
    state.player_mut(seats[1]).funds = 5_000;
    let session = Session::new(state.clone());
    let mut replay = ReplayReader::new(ReplayScore::CUP_3_4);
    let a = replay.value_in(&session, seats[0]);
    let b = replay.value_in(&session, seats[1]);
    assert!(a > 0.0);
    assert!((a + b).abs() < 1e-9);

    state.settings.fog = true;
    let fog = Session::new(state);
    let mut evaluator = Evaluator::new(PlannerConfig::V6.eval_weights);
    let expected = evaluator.value_in(&fog, seats[0]);
    let mut planner = TurnPlanner {
        rollout: None,
        played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
        config: &PlannerConfig::V6,
        seed: 7,
        seat: seats[0],
        evaluator: &mut evaluator,
        replay: Some(&mut replay),
        candidates: 0,
        work: 0,
        work_left: None,
        nodes_left: 32,
        fog: None,
        march: MarchTurn::default(),
        rollout_stats: RolloutStats::default(),
        decisions: DecisionMemo::default(),
    };
    assert_eq!(planner.leaf_value(&fog), expected);
}

/// Print what the planner plays in each puzzle.
#[test]
#[ignore = "prints a report"]
fn print_planner_puzzles() {
    for puzzle in suite() {
        let mut agent = PlannerAgent::with_config(7, deterministic());
        let outcome = solve(&puzzle, &mut agent, 11);
        println!("{}: {} {}", outcome.name, outcome.passed, outcome.detail);
        println!("  {:?}", agent.stats());
    }
}

/// Print the candidate scores at the start of each puzzle.
#[test]
#[ignore = "prints a report"]
fn print_puzzle_candidates() {
    for puzzle in suite() {
        let view = awvm::semantic::observe(
            &awvm::semantic::AwbwVisibility,
            &puzzle.state,
            &puzzle.state.turn.active_player,
        )
        .expect("the active player observes");
        let session = Session::from_observation(&view).expect("the view reifies");
        let config = deterministic();
        let seat = session
            .state()
            .players
            .seat(&session.state().turn.active_player)
            .expect("the active player holds a seat");
        let mut evaluator = Evaluator::new(config.eval_weights);
        let mut planner = TurnPlanner {
            rollout: None,
            played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
            config: &config,
            seed: 1,
            seat,
            evaluator: &mut evaluator,
            replay: None,
            candidates: 0,
            work: 0,
            work_left: None,
            nodes_left: u32::MAX,
            fog: None,
            march: MarchTurn::default(),
            rollout_stats: RolloutStats::default(),
            decisions: DecisionMemo::default(),
        };
        println!("{}", puzzle.name);
        let mut work = Session::new(session.state().clone());
        let seed = planner
            .line(&mut work, Generator::Seed, &[])
            .expect("the seed line plays");
        println!(
            "  seed score {:.0} reply {:?} plays {:?}",
            seed.score, seed.reply, seed.plays
        );
        for unit in &seed.reply.destroyed {
            if let Some(play) = hold(&work, *unit) {
                let line = planner
                    .line(&mut work, Generator::Safety, &[play])
                    .expect("the safety line plays");
                println!(
                    "  safety score {:.0} reply {:?} plays {:?}",
                    line.score, line.reply, line.plays
                );
                let mut probe = Session::new(work.state().clone());
                let value = planner.evaluator.value_in(&probe, seat);
                let _ = &mut probe;
                println!("  root value {value:.0}");
            }
        }
    }
}

/// The planner solves every puzzle in the suite but one.
///
/// It plans again after a strike, from the bars that the enemy is then shown
/// in and not from the damage it did. So it can lose sight of a kill that the
/// attackers it has left still make. No seated profile fails this puzzle.
#[test]
fn the_planner_solves_the_puzzle_suite() {
    let failed = suite()
        .iter()
        .filter_map(|puzzle| {
            let mut agent = PlannerAgent::with_config(7, deterministic());
            let outcome = solve(puzzle, &mut agent, 11);
            (!outcome.passed).then_some(outcome.name)
        })
        .collect::<Vec<_>>();
    assert_eq!(failed, ["three-attacker-kill"]);
}

/// A full arena game between two planners has no rejected command, and the
/// same seeds give the same game.
#[test]
fn a_planner_game_is_legal_and_repeatable() {
    let game = || {
        let state = arena(false, 3);
        let mut session = Session::new(state.clone());
        let mut first = PlannerAgent::with_config(1, deterministic());
        let mut second = crate::profile::HARD_V2.agent(2);
        let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut *second];
        let mut entropy = Rng::from_seed(5);
        let limits = Limits {
            days: 12,
            ..Limits::DEFAULT
        };
        let record =
            play(state, &mut session, &mut agents, &mut entropy, limits).expect("the game runs");
        (record, session.state().clone(), first.stats().clone())
    };
    let (record, state, stats) = game();
    assert_eq!(record.refusals, 0);
    assert_eq!(record.preflight_rejections, 0);
    assert_eq!(record.unrealizable_plays, 0);
    assert!(stats.plans > 0);
    let (again, again_state, _) = game();
    assert_eq!(record.commands, again.commands);
    assert_eq!(state, again_state);
}

#[test]
fn the_caller_limits_position_evaluations() {
    for puzzle in suite() {
        let view = awvm::semantic::observe(
            &awvm::semantic::AwbwVisibility,
            &puzzle.state,
            &puzzle.state.turn.active_player,
        )
        .unwrap();
        for budget in [NodeBudget::ONE, NodeBudget::FOUR, NodeBudget::SIXTEEN] {
            let mut agent = PlannerAgent::with_config(7, PlannerConfig::V3);
            agent.act(&view, budget);
            assert!(agent.stats().evaluations <= u64::from(budget.get()));
            assert!(agent.stats().candidates > 0);
            if budget == NodeBudget::ONE {
                assert_eq!(agent.stats().evaluations, 1);
                assert_eq!(agent.stats().chose_seed, 1);
            }
        }
    }
}

#[test]
fn a_spent_work_threshold_starts_no_alternative_or_reply() {
    let puzzle = suite().remove(0);
    let view = awvm::semantic::observe(
        &awvm::semantic::AwbwVisibility,
        &puzzle.state,
        &puzzle.state.turn.active_player,
    )
    .unwrap();
    let mut agent = PlannerAgent::with_config(
        7,
        PlannerConfig {
            turn_work: Some(1),
            ..PlannerConfig::V3
        },
    );
    agent.act(&view, NodeBudget::SIXTEEN);
    assert_eq!(agent.stats().evaluations, 1);
    assert_eq!(agent.stats().chose_seed, 1);
    agent.reject(&view);
    agent.act(&view, NodeBudget::SIXTEEN);
    assert_eq!(agent.stats().evaluations, 1);
    assert_eq!(agent.stats().fallbacks, 1);
}

#[test]
fn stored_line_positions_and_replies_match_command_replay() {
    for puzzle in suite() {
        for explicit_boundary in [false, true] {
            let mut session = Session::new(puzzle.state.clone());
            let initial = session.state().clone();
            let seat = initial.players.seat(&initial.turn.active_player).unwrap();
            let config = PlannerConfig::V3;
            let mut evaluator = Evaluator::new(config.eval_weights);
            let mut planner = TurnPlanner {
                rollout: None,
                played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
                config: &config,
                seed: 7,
                seat,
                evaluator: &mut evaluator,
                replay: None,
                candidates: 0,
                work: 0,
                work_left: None,
                nodes_left: 16,
                fog: None,
                march: MarchTurn::default(),
                rollout_stats: RolloutStats::default(),
                decisions: DecisionMemo::default(),
            };
            let prefix = if explicit_boundary {
                vec![Play::unitless(
                    initial
                        .board
                        .dimensions()
                        .cell_index(awvm::semantic::Pos::new(0, 0))
                        .unwrap(),
                    OrderKind::EndTurn,
                )]
            } else {
                Vec::new()
            };
            let line = planner
                .line(&mut session, Generator::Seed, &prefix)
                .unwrap();
            assert_eq!(session.state(), &initial);
            let mut replay = Session::new(initial.clone());
            let mut entropy = MeanLuck;
            for play in &line.plays {
                let order = play_order(&replay, play).unwrap();
                replay.apply(order, &mut entropy, &mut ()).unwrap();
            }
            if !explicit_boundary && matches!(replay.state().match_state, Match::Active { .. }) {
                let end = replay
                    .resolve(&Command::EndTurn {
                        player: initial.turn.active_player.clone(),
                    })
                    .unwrap();
                replay.apply(end, &mut entropy, &mut ()).unwrap();
            }
            assert_eq!(replay.state(), &line.end_state);
            if explicit_boundary && matches!(replay.state().match_state, Match::Active { .. }) {
                let end = replay
                    .resolve(&Command::EndTurn {
                        player: initial.turn.active_player.clone(),
                    })
                    .unwrap();
                replay.apply(end, &mut entropy, &mut ()).unwrap();
            }
            let enemy = replay.state().turn.active_player.clone();
            let mut hard = config
                .baseline
                .build_greedy(Rng::mix(planner.seed ^ 0x5eed));
            let mut decisions = 0;
            while replay.state().turn.active_player == enemy
                && matches!(replay.state().match_state, Match::Active { .. })
            {
                decisions += 1;
                let order = hard.order_in_session(&replay).unwrap_or_else(|| {
                    replay
                        .resolve(&Command::EndTurn {
                            player: enemy.clone(),
                        })
                        .unwrap()
                });
                replay.apply(order, &mut entropy, &mut ()).unwrap();
            }
            let expected = planner.leaf_value(&replay);
            let work = planner.work;
            assert_eq!(planner.replied_value(&mut session, &line), Some(expected));
            assert_eq!(planner.work - work, decisions);
            assert_eq!(session.state(), &initial);
        }
    }
}

#[test]
fn a_terminal_alternative_beats_a_nonterminal_seed_after_reply_check() {
    let mut state = suite().remove(0).state;
    let seat = state.players.seat(&state.turn.active_player).unwrap();
    state
        .units
        .retain(|unit| unit.owner == seat || unit.id == UnitId::new(100));
    let mut session = Session::new(state);
    let config = PlannerConfig::V3;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut planner = TurnPlanner {
        rollout: None,
        played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
        config: &config,
        seed: 7,
        seat,
        evaluator: &mut evaluator,
        replay: None,
        candidates: 0,
        work: 0,
        work_left: None,
        nodes_left: 16,
        fog: None,
        march: MarchTurn::default(),
        rollout_stats: RolloutStats::default(),
        decisions: DecisionMemo::default(),
    };
    let holds: Vec<_> = session
        .state()
        .units
        .iter()
        .filter(|unit| unit.owner == seat)
        .map(|unit| hold(&session, unit.id).unwrap())
        .collect();
    let seed = planner.line(&mut session, Generator::Seed, &holds).unwrap();
    assert!(seed.score < crate::eval::DECISIVE);
    let seed_value = planner.replied_value(&mut session, &seed).unwrap();
    let line = planner.line(&mut session, Generator::Kill, &[]).unwrap();
    assert!(line.score > 1e8, "the line wins: {}", line.score);
    let before = session.state().clone();
    let result = planner.replied_value(&mut session, &line);
    assert_eq!(session.state(), &before);
    assert_eq!(result, Some(line.score));
    assert!(result.unwrap() > seed_value);
    assert_eq!(planner.nodes_left, 12);
}

#[test]
fn a_crowded_target_does_not_hide_a_later_kill() {
    use awvm::ruleset::UnitKind;
    let mut options: Vec<_> = (0..100)
        .map(|index| combat::AttackOption {
            attacker: UnitId::new(index + 1),
            attacker_kind: UnitKind::Infantry,
            destination: CellIdx::from_raw(index as u16),
            target: UnitId::new(200),
            target_hp: 100,
            target_kind: UnitKind::Tank,
            low: 34,
            high: 40,
            counter_high: 0,
        })
        .collect();
    options.push(combat::AttackOption {
        attacker: UnitId::new(500),
        attacker_kind: UnitKind::MdTank,
        destination: CellIdx::from_raw(101),
        target: UnitId::new(201),
        target_hp: 100,
        target_kind: UnitKind::MdTank,
        low: 100,
        high: 110,
        counter_high: 0,
    });
    let found = combat::kills(&options);
    assert!(
        found
            .iter()
            .any(|kills| kills[0].attacks[0].target == UnitId::new(201))
    );
}

fn replay_fixture(name: &str) -> State {
    let path = format!(
        "{}/tests/fixtures/replay_regressions/{name}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

/// A unit that focused fire destroys is also an exposed unit.
#[test]
fn the_reply_estimate_lists_destroyed_units_as_exposed() {
    let state = replay_fixture("amber-valley-day07");
    let seat = state.players.seat(&state.turn.active_player).unwrap();
    let config = PlannerConfig::V4;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut planner = TurnPlanner {
        rollout: None,
        played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
        config: &config,
        seed: 1,
        seat,
        evaluator: &mut evaluator,
        replay: None,
        candidates: 0,
        work: 0,
        work_left: None,
        nodes_left: u32::MAX,
        fog: None,
        march: MarchTurn::default(),
        rollout_stats: RolloutStats::default(),
        decisions: DecisionMemo::default(),
    };
    let mut session = Session::new(state);
    let seed = planner.line(&mut session, Generator::Seed, &[]).unwrap();
    assert!(!seed.reply.exposed.is_empty());
    for unit in &seed.reply.destroyed {
        assert!(seed.reply.exposed.contains(unit));
    }
}

/// Reroutes move only exposed units, differ from the seed plan, and give each
/// unit at most one order of each kind.
#[test]
fn reroutes_give_exposed_units_new_orders_of_different_kinds() {
    let state = replay_fixture("amber-valley-day06");
    let seat = state.players.seat(&state.turn.active_player).unwrap();
    for config in [PlannerConfig::V3, PlannerConfig::V4] {
        let mut evaluator = Evaluator::new(config.eval_weights);
        let mut planner = TurnPlanner {
            rollout: None,
            played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
            config: &config,
            seed: 1,
            seat,
            evaluator: &mut evaluator,
            replay: None,
            candidates: 0,
            work: 0,
            work_left: None,
            nodes_left: u32::MAX,
            fog: None,
            march: MarchTurn::default(),
            rollout_stats: RolloutStats::default(),
            decisions: DecisionMemo::default(),
        };
        let mut session = Session::new(state.clone());
        let before = session.state().clone();
        let seed = planner.line(&mut session, Generator::Seed, &[]).unwrap();
        let plays = planner.reroutes(&mut session, &seed);
        assert_eq!(session.state(), &before);
        if config.reroute_units == 0 {
            assert!(plays.is_empty());
            continue;
        }
        assert!(!plays.is_empty());
        for (index, play) in plays.iter().enumerate() {
            assert!(seed.reply.exposed.contains(&play.unit().unwrap()));
            assert!(!seed.plays.contains(play));
            assert!(
                plays[..index]
                    .iter()
                    .all(|other| other.unit() != play.unit() || other.kind() != play.kind())
            );
        }
    }
}

/// In the day 10 position the Hard policy uses the power of Drake after some
/// of its orders. A power plan uses the power before all other orders.
#[test]
fn a_power_plan_uses_the_power_first() {
    let state = replay_fixture("amber-valley-day10");
    let seat = state.players.seat(&state.turn.active_player).unwrap();
    let config = PlannerConfig::V5;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut planner = TurnPlanner {
        rollout: None,
        played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
        config: &config,
        seed: 1,
        seat,
        evaluator: &mut evaluator,
        replay: None,
        candidates: 0,
        work: 0,
        work_left: None,
        nodes_left: u32::MAX,
        fog: None,
        march: MarchTurn::default(),
        rollout_stats: RolloutStats::default(),
        decisions: DecisionMemo::default(),
    };
    let mut session = Session::new(state);
    let before = session.state().clone();
    let seed = planner.line(&mut session, Generator::Seed, &[]).unwrap();
    let is_power = |play: &Play| matches!(play.kind(), OrderKind::Power(_));
    let seed_power = seed.plays.iter().position(is_power).unwrap();
    assert!(seed_power > 0, "the seed plan uses the power first");

    let powers: Vec<Play> = powers(&session).collect();
    assert!(!powers.is_empty());
    for power in powers {
        let line = planner
            .line(&mut session, Generator::Power, &[power])
            .unwrap();
        assert_eq!(line.plays.first(), Some(&power));
        assert_eq!(line.plays.iter().filter(|play| is_power(play)).count(), 1);
    }
    assert_eq!(session.state(), &before);
}

/// A fog game with the fog memory has no rejected command, and the memory
/// reads the enemy. A game without fog plays as planner-v6 does.
#[test]
fn the_fog_memory_plays_legal_fog_games_and_leaves_standard_games_alone() {
    let game = |config: PlannerConfig, fog: bool| {
        let state = arena(fog, 3);
        let mut session = Session::new(state.clone());
        let mut first = PlannerAgent::with_config(1, config);
        let mut second = crate::profile::HARD_V2.agent(2);
        let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut *second];
        let mut entropy = Rng::from_seed(5);
        let limits = Limits {
            days: 10,
            nodes: NodeBudget::new(8).expect("a budget"),
            ..Limits::DEFAULT
        };
        let record =
            play(state, &mut session, &mut agents, &mut entropy, limits).expect("the game runs");
        let enemies = first
            .memory
            .estimate(session.state())
            .map(|estimate| estimate.enemies.len());
        (record, session.state().clone(), enemies)
    };

    let (record, _, enemies) = game(PlannerConfig::V6_FOG, true);
    assert_eq!(record.refusals, 0);
    assert_eq!(record.preflight_rejections, 0);
    assert_eq!(record.unrealizable_plays, 0);
    assert_eq!(enemies, Some(1), "the memory has an estimate of the enemy");

    let (standard, standard_state, enemies) = game(PlannerConfig::V6_FOG, false);
    let (v6, v6_state, _) = game(PlannerConfig::V6, false);
    assert_eq!(enemies, None, "the memory reads only fog games");
    assert_eq!(standard.commands, v6.commands);
    assert_eq!(standard_state, v6_state);
}

#[test]
fn a_fog_prediction_keeps_the_observed_state_separate_from_the_model() {
    let state = arena(true, 1);
    let view = awvm::semantic::observe(
        &awvm::semantic::AwbwVisibility,
        &state,
        &state.turn.active_player,
    )
    .expect("the active player has a view");
    let observed = Session::from_observation(&view).expect("the view reifies");
    let mut memory = FogMemory::new();
    memory.update(&view);
    let modeled = Session::new(memory.planning_state(observed.state()));
    assert_ne!(modeled.state(), observed.state());
    let predicted = line_positions(&modeled, &[], true).expect("the model projects");
    assert_eq!(predicted, vec![observed.state().clone()]);
}

#[test]
fn a_predicted_loss_of_sight_does_not_require_a_replan() {
    use awvm::ruleset::{self, Terrain, UnitKind};
    use awvm::semantic::{Concealment, Pos, TileOwner, Unit, UnitAction};
    let mut state = arena(true, 1);
    state.units.retain(|_| false);
    for position in state.board.dimensions().positions() {
        let tile = state.board.tile_mut(position);
        tile.terrain = Terrain::Plain;
        tile.owner = TileOwner::NotOwnable;
        tile.capture_points = None;
        tile.silo = None;
    }
    let ours = state.players.seat(&state.turn.active_player).unwrap();
    let theirs = state
        .players
        .seats()
        .map(|(seat, _)| seat)
        .find(|seat| *seat != ours)
        .unwrap();
    for (id, kind, owner, position) in [
        (1, UnitKind::Recon, ours, Pos::new(2, 2)),
        (2, UnitKind::Tank, theirs, Pos::new(6, 2)),
    ] {
        let profile = ruleset::profile(kind);
        state.units.push(Unit {
            id: UnitId::new(id),
            kind,
            owner,
            hp: 100,
            fuel: profile.max_fuel,
            ammo: profile.max_ammo,
            action: UnitAction::Ready,
            concealment: Concealment::Exposed,
            location: Location::Board { position },
        });
    }
    state.next_unit_id = Some(3);
    let observe = |state: &State| {
        awvm::semantic::observe(
            &awvm::semantic::AwbwVisibility,
            state,
            &state.turn.active_player,
        )
        .expect("the active player has a view")
    };
    let observed = Session::from_observation(&observe(&state)).expect("the view reifies");
    assert!(observed.state().units.get(UnitId::new(2)).is_some());
    let destination = state.board.dimensions().cell_index(Pos::new(2, 6)).unwrap();
    let play = Play::new(UnitId::new(1), destination, OrderKind::Wait);
    let predicted = line_positions(&observed, &[play], true).expect("the line projects");
    let mut truth = Session::new(state);
    let command = play.command(&truth).expect("the recon can move");
    truth
        .apply_command::<()>(command, &mut MeanLuck, &mut ())
        .expect("the move plays");
    let actual = Session::from_observation(&observe(truth.state())).expect("the view reifies");
    assert!(actual.state().units.get(UnitId::new(2)).is_none());
    assert_eq!(predicted.last(), Some(actual.state()));
    let unprojected = line_positions(&observed, &[play], false).expect("the old line plays");
    assert_ne!(unprojected.last(), Some(actual.state()));
}

/// planner-v8 without the march plan.
const WITHOUT_MARCH: PlannerConfig = PlannerConfig {
    march: false,
    ..PlannerConfig::V8
};

/// planner-v8 without the power policy. Its seed plan does not use a
/// power first. On a board of [`win_board`], only the march plan finds the
/// power that wins at once.
const MARCH_ONLY: PlannerConfig = PlannerConfig {
    baseline: crate::baseline::BaselineConfig {
        weights: crate::agents::Weights {
            power_policy: false,
            ..PlannerConfig::V8.baseline.weights
        },
        ..PlannerConfig::V8.baseline
    },
    ..PlannerConfig::V8
};

/// The new fields and configurations do not change the fingerprints of the
/// earlier configurations. The fingerprints of the seated planners,
/// planner-v8-move and planner-v9, are pinned too, with their work thresholds.
#[test]
fn the_earlier_fingerprints_do_not_change() {
    use crate::baseline::BaselineConfig;
    for (config, expected) in [
        (PlannerConfig::V1, "04631b39a118c112"),
        (PlannerConfig::V2, "4bce3cce581114fd"),
        (PlannerConfig::V3, "009b7ab9367a53fa"),
        (PlannerConfig::V4, "274ca94a2c2a9114"),
        (PlannerConfig::V5, "e4c8c86f953dad0f"),
        (PlannerConfig::V6, "26569da0906e9bc4"),
        (PlannerConfig::V6_CANONICAL, "e73912d2f3594cb1"),
        (PlannerConfig::V7, "2b71493852d42c91"),
        (PlannerConfig::V7_WIDE, "c7634e08efd41e91"),
        (PlannerConfig::V6_FOG, "3aac2b950e552bab"),
        // The value of origin/master before the move model.
        (PlannerConfig::V8, "6534db27e716693b"),
        (PlannerConfig::V8_MOVE, "ca4bda7ea85faf04"),
        (PlannerConfig::V9, "2da5cc1e3dc9e5e5"),
    ] {
        assert_eq!(config.fingerprint(), expected, "{}", config.identifier);
    }
    for (config, expected) in [
        (BaselineConfig::LOCKED, "79aa8a6e0491065f"),
        (BaselineConfig::PRODUCTION, "af672904643d966c"),
        (crate::profile::HARD_V2_CONFIG, "1be508294d967fa6"),
        (crate::profile::HARD_V3_CONFIG, "12bfc85325aa3cdc"),
        // The value of origin/master before the move model.
        (crate::profile::V8_GREEDY_CONFIG, "16c3ec8e4b5cca64"),
        (crate::profile::V8_MOVE_GREEDY_CONFIG, "c11e04679320dc84"),
        (crate::profile::V9_GREEDY_CONFIG, "903d4f1a3070229a"),
    ] {
        assert_eq!(config.fingerprint(), expected, "{}", config.identifier);
    }
}

/// The seated planners stop at their work threshold. A simulation that has
/// started finishes, so a turn can pass it, but only by the decisions of one
/// line, reply or rollout. The greedy policy plays the rest of the turn.
#[test]
fn the_seated_planners_stop_at_the_work_threshold() {
    const LIMIT: u64 = 100;
    for config in [PlannerConfig::V8_MOVE, PlannerConfig::V9] {
        let config = PlannerConfig {
            turn_work: Some(LIMIT),
            duel_turn_work: None,
            ..config
        };
        let state = replay_fixture("amber-valley-day10");
        let (stats, invalid) = mean_luck_game(state, [config; 2], 3, 11);
        assert_eq!(invalid, 0, "{}", config.identifier);
        for stats in stats {
            assert!(
                (LIMIT..LIMIT + 200).contains(&stats.max_turn_work),
                "{}: {}",
                config.identifier,
                stats.max_turn_work
            );
        }
    }
}

/// The threshold for two seats applies to a match of two seats, and not to a
/// larger match with two seats left.
#[test]
fn the_work_threshold_reads_the_seats_of_the_match() {
    let v9 = PlannerConfig::V9;
    assert_eq!(v9.work_limit(&arena(false, 1)), Some(DUEL_TURN_WORK_V9));
    let (mut state, seats) = five_seats([1, 2, 3, 4, 5]);
    assert_eq!(v9.work_limit(&state), Some(TURN_WORK_V9));
    for seat in &seats[2..] {
        state.player_mut(*seat).status = awvm::semantic::PlayerStatus::Eliminated;
    }
    assert_eq!(live_seats(&state), 2);
    assert_eq!(v9.work_limit(&state), Some(TURN_WORK_V9));
    let medium = PlannerConfig::V8_MOVE;
    assert_eq!(medium.work_limit(&arena(false, 1)), Some(TURN_WORK_V8_MOVE));
}

/// The largest number of nodes that one plan can use.
///
/// Each complete line uses one node: the seed, the winning capture of the
/// march plan, each kill plan, at most four power positions with the power
/// policy (three for the power of the seed plan, one for the other power),
/// each safety and block plan, and each reroute
/// plan. Each reply check uses one node: the seed and each checked
/// alternative.
fn plan_node_bound(config: &PlannerConfig) -> usize {
    let lines = 1
        + usize::from(config.march)
        + config.kill_plans
        + if config.baseline.weights.power_policy {
            4
        } else {
            usize::from(config.power_first) * 2
        }
        + config.safety_plans
        + config.block_plans
        + config.reroute_units * config.reroute_orders;
    let checks = if config.hard_reply_top == 0 {
        0
    } else {
        1 + config.hard_reply_top
    };
    lines + checks
}

#[test]
fn the_node_budget_does_not_limit_the_wide_configurations() {
    // The v7 plans use a node budget of 32.
    assert_eq!(plan_node_bound(&PlannerConfig::V7), 29);
    // The Hard profile and the plans of the wide configurations use a node
    // budget of 256.
    assert_eq!(plan_node_bound(&PlannerConfig::V7_WIDE), 212);
    assert_eq!(plan_node_bound(&PlannerConfig::V8), 215);
}

/// A game of planner-v8 against planner-v7 has no refused command, and
/// the same seeds give the same game.
#[test]
fn a_planner_v8_game_is_legal_and_repeatable() {
    let game = || {
        let state = arena(false, 3);
        let mut session = Session::new(state.clone());
        let mut first = PlannerAgent::with_config(
            1,
            PlannerConfig {
                plans_per_turn: 4,
                ..PlannerConfig::V8
            },
        );
        let mut second = PlannerAgent::with_config(2, PlannerConfig::V7);
        let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
        let mut entropy = Rng::from_seed(5);
        let limits = Limits {
            days: 8,
            ..Limits::DEFAULT
        };
        let record =
            play(state, &mut session, &mut agents, &mut entropy, limits).expect("the game runs");
        (record, session.state().clone())
    };
    let (record, state) = game();
    assert_eq!(record.refusals, 0);
    assert_eq!(record.preflight_rejections, 0);
    assert_eq!(record.unrealizable_plays, 0);
    let (again, again_state) = game();
    assert_eq!(record.commands, again.commands);
    assert_eq!(state, again_state);
}

/// A plain board with no units and no properties, without fog, and the
/// active seat and its enemy.
fn empty_board(seed: u64) -> (State, PlayerIdx, PlayerIdx) {
    use awvm::ruleset::Terrain;
    use awvm::semantic::TileOwner;
    let mut state = arena(false, seed);
    state.units.retain(|_| false);
    for position in state.board.dimensions().positions() {
        let tile = state.board.tile_mut(position);
        tile.terrain = Terrain::Plain;
        tile.owner = TileOwner::NotOwnable;
        tile.capture_points = None;
        tile.silo = None;
    }
    let ours = state.players.seat(&state.turn.active_player).unwrap();
    let theirs = state
        .players
        .seats()
        .map(|(seat, _)| seat)
        .find(|seat| *seat != ours)
        .unwrap();
    (state, ours, theirs)
}

fn board_unit(
    id: u32,
    kind: awvm::ruleset::UnitKind,
    owner: PlayerIdx,
    location: Location,
) -> awvm::semantic::Unit {
    let profile = awvm::ruleset::profile(kind);
    awvm::semantic::Unit {
        id: UnitId::new(id),
        kind,
        owner,
        hp: 100,
        fuel: profile.max_fuel,
        ammo: profile.max_ammo,
        action: awvm::semantic::UnitAction::Ready,
        concealment: awvm::semantic::Concealment::Exposed,
        location,
    }
}

fn set_property(
    state: &mut State,
    position: awvm::semantic::Pos,
    terrain: awvm::ruleset::Terrain,
    owner: awvm::semantic::TileOwner,
) {
    let tile = state.board.tile_mut(position);
    tile.terrain = terrain;
    tile.owner = owner;
    tile.capture_points = Some(awvm::semantic::CAPTURE_REQUIRED_POINTS);
}

/// A board with sea, an own island that holds nothing more to take, and a
/// small island with a neutral city.
fn island_board(seed: u64) -> (State, PlayerIdx, PlayerIdx) {
    use awvm::ruleset::Terrain;
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(seed);
    for position in state.board.dimensions().positions() {
        state.board.tile_mut(position).terrain = Terrain::Sea;
    }
    for x in 0..4 {
        for y in 0..4 {
            state.board.tile_mut(Pos::new(x, y)).terrain = Terrain::Plain;
        }
    }
    set_property(
        &mut state,
        Pos::new(0, 0),
        Terrain::City,
        TileOwner::Owned(ours),
    );
    set_property(
        &mut state,
        Pos::new(7, 1),
        Terrain::City,
        TileOwner::Neutral,
    );
    // The enemy island, with its headquarters and an infantry.
    let width = state.board.dimensions().width();
    let height = state.board.dimensions().height();
    let far = Pos::new(width - 1, height - 1);
    state
        .board
        .tile_mut(Pos::new(width - 2, height - 1))
        .terrain = Terrain::Plain;
    set_property(&mut state, far, Terrain::Hq, TileOwner::Owned(theirs));
    state.units.push(board_unit(
        90,
        awvm::ruleset::UnitKind::Infantry,
        theirs,
        Location::Board {
            position: Pos::new(width - 2, height - 1),
        },
    ));
    state.next_unit_id = Some(100);
    (state, ours, theirs)
}

/// Our infantry guards our headquarters on a landmass with nothing left to
/// take, and an empty transport stands next to it. An enemy infantry can walk
/// onto the headquarters. The ferry would load the guard, but the block plan
/// keeps it on the headquarters, and the planner chooses the block.
#[test]
fn a_block_keeps_a_guard_that_the_ferry_would_load() {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = island_board(5);
    set_property(
        &mut state,
        Pos::new(0, 0),
        Terrain::Hq,
        TileOwner::Owned(ours),
    );
    let board = |position| Location::Board { position };
    state.units.push(board_unit(
        1,
        UnitKind::Infantry,
        ours,
        board(Pos::new(0, 0)),
    ));
    state.units.push(board_unit(
        2,
        UnitKind::TCopter,
        ours,
        board(Pos::new(1, 0)),
    ));
    state.units.push(board_unit(
        91,
        UnitKind::Infantry,
        theirs,
        board(Pos::new(1, 2)),
    ));
    // The ferry loads the guard.
    let session = Session::new(state.clone());
    assert_eq!(
        ferry_plays(&session).first().and_then(|play| play.unit()),
        Some(UnitId::new(1))
    );
    let config = PlannerConfig {
        march: false,
        ..PlannerConfig::V8
    };
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut replay = config.replay_score.map(ReplayReader::new);
    let mut planner = probe_planner(&config, &mut evaluator, replay.as_mut(), ours);
    let line = planner.plan(&session).unwrap();
    assert_eq!(line.generator, Generator::Block, "{:?}", line.plays);
    let guard = line.end_state.units.get(UnitId::new(1)).unwrap();
    assert_eq!(
        guard.location,
        Location::Board {
            position: Pos::new(0, 0)
        },
        "{:?}",
        line.plays
    );
    assert!(
        !line
            .plays
            .iter()
            .any(|play| play.unit() == Some(UnitId::new(1)) && play.kind() == OrderKind::Load)
    );
}

/// An alternative leaves out the opening plays of the units that it gives an
/// order to, and keeps the other opening plays in their order. The power and
/// the captures of a swing turn stay, and the power of the seed plan goes
/// before the prefix.
#[test]
fn an_alternative_leaves_out_the_opening_plays_of_its_units() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::UnitKind;
    let (mut root, ours, _) = empty_board(5);
    let dimensions = root.board.dimensions();
    let cell = CellIdx::from_raw;
    // The transport 7 stands on the cell that the load goes to.
    let transport_at = dimensions.position_of(cell(2)).unwrap();
    root.units.push(board_unit(
        7,
        UnitKind::Apc,
        ours,
        Location::Board {
            position: transport_at,
        },
    ));
    let power = Play::unitless(cell(0), OrderKind::Power(PowerLevel::Scop));
    let swing_capture = Play::new(UnitId::new(5), cell(1), OrderKind::Capture);
    let load = Play::new(UnitId::new(1), cell(2), OrderKind::Load);
    let transport_move = Play::new(UnitId::new(2), cell(3), OrderKind::Wait);
    let unload = Play::unload(UnitId::new(3), UnitId::new(4), cell(4), 0);
    let steer = Play::new(UnitId::new(6), cell(5), OrderKind::Wait);
    let opening = [power, swing_capture, load, transport_move, unload, steer];
    let seed_power = Play::unitless(cell(0), OrderKind::Power(PowerLevel::Cop));

    // A block of the loaded capturer leaves out its load only.
    let block = Play::new(UnitId::new(1), cell(9), OrderKind::Wait);
    assert_eq!(
        alternative_plays(&root, &opening[2..], 0, None, vec![block]),
        vec![transport_move, unload, steer, block]
    );
    // A unit carried as cargo is named too, and a steered capturer as well.
    let hold = Play::new(UnitId::new(4), cell(9), OrderKind::Wait);
    let kill = Play::new(UnitId::new(6), cell(9), OrderKind::Wait);
    assert_eq!(
        alternative_plays(&root, &opening[2..], 0, Some(seed_power), vec![hold, kill]),
        vec![load, transport_move, seed_power, hold, kill]
    );
    // An order to the transport of a load leaves out the load.
    let reroute = Play::new(UnitId::new(7), cell(9), OrderKind::Wait);
    assert_eq!(
        alternative_plays(&root, &opening[2..], 0, None, vec![reroute]),
        vec![transport_move, unload, steer, reroute]
    );
    // An order to the transport of an unload leaves out the unload.
    let wait = Play::new(UnitId::new(3), cell(9), OrderKind::Wait);
    assert_eq!(
        alternative_plays(&root, &opening[2..], 0, None, vec![wait]),
        vec![load, transport_move, steer, wait]
    );
    // The power and the captures of a swing turn stay.
    let safety = Play::new(UnitId::new(5), cell(9), OrderKind::Wait);
    assert_eq!(
        alternative_plays(&root, &opening, 2, None, vec![safety]),
        vec![
            power,
            swing_capture,
            load,
            transport_move,
            unload,
            steer,
            safety
        ]
    );
    // A prefix that uses a power of its own gets no power of the seed plan.
    assert_eq!(
        alternative_plays(&root, &opening[2..], 0, Some(seed_power), vec![power]),
        vec![load, transport_move, unload, steer, power]
    );
    // With no opening plays, the line is the power and the prefix.
    assert_eq!(
        alternative_plays(&root, &[], 0, Some(seed_power), vec![block]),
        vec![seed_power, block]
    );
}

/// The ferry loads a spare capturer, carries it to the island, and puts it
/// down on the city. Each play is legal when it is played.
#[test]
fn the_ferry_carries_a_spare_capturer_to_an_island() {
    use awvm::ruleset::UnitKind;
    use awvm::semantic::Pos;
    let (mut state, ours, _) = island_board(5);
    // A beach beside the city: cargo leaves from the transport's tile, so the
    // copter needs land under it to put the capturer down.
    state.board.tile_mut(Pos::new(6, 1)).terrain = awvm::ruleset::Terrain::Plain;
    let board = |position| Location::Board { position };
    state.units.push(board_unit(
        1,
        UnitKind::Infantry,
        ours,
        board(Pos::new(1, 1)),
    ));
    state.units.push(board_unit(
        2,
        UnitKind::TCopter,
        ours,
        board(Pos::new(2, 1)),
    ));
    let cell = |state: &State, position| state.board.dimensions().cell_index(position).unwrap();

    // The capturer boards.
    let session = Session::new(state.clone());
    let plays = ferry_plays(&session);
    let load = Play::new(
        UnitId::new(1),
        cell(&state, Pos::new(2, 1)),
        OrderKind::Load,
    );
    assert_eq!(plays, vec![load]);

    // The loaded transport flies next to the city and puts the capturer down.
    let mut loaded = state.clone();
    loaded.units.get_mut(UnitId::new(1)).unwrap().location = Location::Cargo {
        transport: UnitId::new(2),
        slot: 0,
    };
    let mut session = Session::new(loaded.clone());
    let plays = ferry_plays(&session);
    assert_eq!(plays.len(), 2, "{plays:?}");
    assert_eq!(plays[0].unit(), Some(UnitId::new(2)));
    assert_eq!(plays[0].kind(), OrderKind::Wait);
    assert_eq!(plays[1].kind(), OrderKind::Unload(0));
    assert_eq!(plays[1].destination(), cell(&loaded, Pos::new(7, 1)));
    for play in &plays {
        let command = play.command(&session).expect("the play is legal");
        session
            .apply_command::<()>(command, &mut MeanLuck, &mut ())
            .expect("the play applies");
    }
    assert_eq!(
        session.state().units.get(UnitId::new(1)).unwrap().location,
        Location::Board {
            position: Pos::new(7, 1)
        }
    );
    // The island now holds an own capturer, so the ferry has nothing to do.
    assert!(ferry_plays(&session).is_empty());
}

/// Without a transport, the ferry builds the cheapest one. A capturer with
/// a property left on its own landmass is not spare, and fog turns the
/// ferry off.
#[test]
fn the_ferry_builds_a_transport_only_for_a_spare_capturer() {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, _) = island_board(6);
    let board = |position| Location::Board { position };
    state.units.push(board_unit(
        1,
        UnitKind::Infantry,
        ours,
        board(Pos::new(1, 1)),
    ));
    set_property(
        &mut state,
        Pos::new(3, 3),
        Terrain::Airport,
        TileOwner::Owned(ours),
    );
    state.player_mut(ours).funds = 20_000;
    let session = Session::new(state.clone());
    let plays = ferry_plays(&session);
    let site = state.board.dimensions().cell_index(Pos::new(3, 3)).unwrap();
    assert_eq!(
        plays,
        vec![Play::unitless(site, OrderKind::Produce(UnitKind::TCopter))]
    );
    let mut busy = state.clone();
    set_property(&mut busy, Pos::new(0, 3), Terrain::City, TileOwner::Neutral);
    assert!(ferry_plays(&Session::new(busy)).is_empty());
    let mut fog = state;
    fog.settings.fog = true;
    assert!(ferry_plays(&Session::new(fog)).is_empty());
}

/// A board with an enemy infantry of `commander` at 7 visible health on our
/// headquarters, which has `points` left. The enemy turn starts.
fn capture_board(
    commander: awvm::ruleset::CommanderKind,
    points: u8,
) -> (State, PlayerIdx, UnitId, CellIdx) {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(5);
    let hq = Pos::new(2, 2);
    set_property(&mut state, hq, Terrain::Hq, TileOwner::Owned(ours));
    state.board.tile_mut(hq).capture_points = Some(points);
    let mut capturer = board_unit(
        1,
        UnitKind::Infantry,
        theirs,
        Location::Board { position: hq },
    );
    capturer.hp = 70;
    state.units.push(capturer);
    state.next_unit_id = Some(2);
    for co in state.player_mut(theirs).commanders.iter_mut() {
        co.id = commander;
        co.power_charge = 0;
    }
    state.turn.active_player = state.player(theirs).id().clone();
    let cell = state.board.dimensions().cell_index(hq).unwrap();
    (state, ours, UnitId::new(1), cell)
}

/// The points that the engine takes off the property in one capture.
fn engine_capture(state: &State, unit: UnitId, cell: CellIdx) -> (u8, bool) {
    let mut session = Session::new(state.clone());
    let command = Play::new(unit, cell, OrderKind::Capture)
        .command(&session)
        .expect("the capture is legal");
    session
        .apply_command::<()>(command, &mut MeanLuck, &mut ())
        .expect("the capture plays");
    let position = state.board.dimensions().position_of(cell).unwrap();
    let before = state.board.tile(position).capture_points.unwrap();
    let after = session.state().board.tile(position);
    let finished = !matches!(session.state().match_state, Match::Active { .. })
        || after.owner != state.board.tile(position).owner;
    let left = if finished {
        0
    } else {
        after.capture_points.unwrap()
    };
    (before - left, finished)
}

/// A Sami capturer at 7 visible health takes 10 points in a turn. With the
/// capture bonus, the reply estimate agrees with the engine: two turns for a
/// whole property, and one for a property with 10 points left. Without it,
/// the estimate reads 7 points and three turns.
#[test]
fn the_capture_bonus_follows_the_engine_for_sami() {
    use crate::agents::greedy::{CaptureTurn, capture_strength};
    use awvm::ruleset::CommanderKind;
    let (state, ours, unit, cell) = capture_board(CommanderKind::Sami, 20);
    let (taken, finished) = engine_capture(&state, unit, cell);
    assert_eq!((taken, finished), (10, false));
    let capturer = state.units.get(unit).unwrap();
    assert_eq!(
        capture_strength(&state, capturer, 7, CaptureTurn::Next),
        taken
    );
    assert_eq!(
        capture_strength(&state, capturer, 7, CaptureTurn::Now),
        taken
    );

    let (state, ours_again, unit, cell) = capture_board(CommanderKind::Sami, 10);
    assert_eq!(ours, ours_again);
    assert_eq!(engine_capture(&state, unit, cell), (10, true));
    let session = Session::new(state.clone());
    let values = PropertyValues::STANDARD;
    assert!(
        reply::estimate(
            &session,
            ours,
            values,
            reply::ReplyOptions {
                commander_effects: true,
                march: false,
                contest: false,
                march_guard: false,
            }
        )
        .headquarters_lost
    );
    assert!(
        !reply::estimate(
            &session,
            ours,
            values,
            reply::ReplyOptions {
                commander_effects: false,
                march: false,
                contest: false,
                march_guard: false,
            }
        )
        .headquarters_lost
    );
    assert!(
        !reply::estimate(&session, ours, values, reply::ReplyOptions::default()).headquarters_lost
    );
}

/// When the enemy meter can pay for the Sami super power, a capture in the
/// next enemy turn can take the whole property.
#[test]
fn the_capture_bonus_reads_an_affordable_super_power() {
    use crate::agents::greedy::{CaptureTurn, capture_strength};
    use awvm::commander::{PowerLevel, power_activation_cost};
    use awvm::ruleset::CommanderKind;
    let (mut state, ours, unit, _) = capture_board(CommanderKind::Sami, 20);
    let theirs = state.units.get(unit).unwrap().owner;
    let cost = power_activation_cost(CommanderKind::Sami, PowerLevel::Scop, 0)
        .unwrap()
        .unwrap();
    for co in state.player_mut(theirs).commanders.iter_mut() {
        co.power_charge = cost;
    }
    let capturer = state.units.get(unit).unwrap();
    assert_eq!(capture_strength(&state, capturer, 7, CaptureTurn::Next), 20);
    assert_eq!(capture_strength(&state, capturer, 7, CaptureTurn::Now), 10);
    let session = Session::new(state.clone());
    let values = PropertyValues::STANDARD;
    assert!(
        reply::estimate(
            &session,
            ours,
            values,
            reply::ReplyOptions {
                commander_effects: true,
                march: false,
                contest: false,
                march_guard: false,
            }
        )
        .headquarters_lost
    );
}

/// A commander with no capture bonus gets the same estimates with and
/// without the switch, and they agree with the engine.
#[test]
fn the_capture_bonus_does_not_change_a_commander_without_one() {
    use crate::agents::greedy::{CaptureTurn, capture_strength};
    use awvm::ruleset::CommanderKind;
    for commander in [CommanderKind::Andy, CommanderKind::Max, CommanderKind::Grit] {
        let (mut state, ours, unit, cell) = capture_board(commander, 10);
        let theirs = state.units.get(unit).unwrap().owner;
        for co in state.player_mut(theirs).commanders.iter_mut() {
            co.power_charge = u64::MAX / 4;
        }
        assert_eq!(engine_capture(&state, unit, cell), (7, false));
        let capturer = state.units.get(unit).unwrap();
        assert_eq!(capture_strength(&state, capturer, 7, CaptureTurn::Next), 7);
        let session = Session::new(state.clone());
        let values = PropertyValues::STANDARD;
        assert_eq!(
            reply::estimate(
                &session,
                ours,
                values,
                reply::ReplyOptions {
                    commander_effects: true,
                    march: false,
                    contest: false,
                    march_guard: false,
                }
            ),
            reply::estimate(
                &session,
                ours,
                values,
                reply::ReplyOptions {
                    commander_effects: false,
                    march: false,
                    contest: false,
                    march_guard: false,
                }
            ),
            "{commander:?}"
        );
    }
}

/// A turn planner for `config` with no work limit, for probes of one
/// position.
fn probe_planner<'a>(
    config: &'a PlannerConfig,
    evaluator: &'a mut Evaluator,
    replay: Option<&'a mut ReplayReader>,
    seat: PlayerIdx,
) -> TurnPlanner<'a> {
    TurnPlanner {
        rollout: None,
        played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
        config,
        seed: 1,
        seat,
        evaluator,
        replay,
        candidates: 0,
        work: 0,
        work_left: None,
        nodes_left: u32::MAX,
        fog: None,
        march: MarchTurn::default(),
        rollout_stats: RolloutStats::default(),
        decisions: DecisionMemo::default(),
    }
}

/// One power position of a probe.
#[derive(Debug)]
struct Placed {
    /// The unit orders before the power.
    orders_before: usize,
    /// The attacks before the power, and after it.
    attacks: (usize, usize),
    /// The score of the line.
    score: f64,
    /// The value after the simulated Hard reply. Only the debug output
    /// reads it.
    #[allow(dead_code)]
    replied: f64,
}

/// Score the seed plan and each power position of
/// [`TurnPlanner::placements`] in `state`, and return them with the line
/// that the planner chooses.
fn placement_probe(state: State, config: &PlannerConfig) -> (Vec<Placed>, Line) {
    let seat = state.players.seat(&state.turn.active_player).unwrap();
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut replay = config.replay_score.map(ReplayReader::new);
    let mut planner = probe_planner(config, &mut evaluator, replay.as_mut(), seat);
    let mut session = Session::new(state);
    let before = session.state().clone();
    let seed = planner.line(&mut session, Generator::Seed, &[]).unwrap();
    let prefixes: Vec<Vec<Play>> = planner
        .placements(&session, &seed)
        .into_iter()
        .map(|(prefix, _, _)| prefix)
        .collect();
    let mut lines = vec![seed];
    for prefix in prefixes {
        let line = planner.line(&mut session, Generator::Power, &prefix);
        let line = line.unwrap_or_else(|| panic!("no line: {prefix:?}"));
        lines.push(line);
    }
    let placed = lines
        .iter()
        .map(|line| {
            let at = line
                .plays
                .iter()
                .position(|play| matches!(play.kind(), OrderKind::Power(_)))
                .unwrap_or_else(|| {
                    panic!(
                        "no power: {:?}",
                        line.plays.iter().map(Play::kind).collect::<Vec<_>>()
                    )
                });
            let attack = |play: &&Play| matches!(play.kind(), OrderKind::Attack(_));
            let replied = planner.replied_value(&mut session, line).unwrap();
            Placed {
                orders_before: line.plays[..at]
                    .iter()
                    .filter(|p| p.unit().is_some())
                    .count(),
                attacks: (
                    line.plays[..at].iter().filter(attack).count(),
                    line.plays[at..].iter().filter(attack).count(),
                ),
                score: line.score,
                replied,
            }
        })
        .collect();
    let chosen = planner.plan(&session).unwrap();
    assert_eq!(session.state(), &before);
    (placed, chosen)
}

/// An empty board where the active seat has `commander` with a full meter,
/// and the enemy has Andy with an empty meter.
fn power_board(commander: awvm::ruleset::CommanderKind) -> (State, PlayerIdx, PlayerIdx) {
    let (mut state, ours, theirs) = empty_board(5);
    for co in state.player_mut(ours).commanders.iter_mut() {
        co.id = commander;
        co.power_charge = 1_000_000;
    }
    for co in state.player_mut(theirs).commanders.iter_mut() {
        co.id = awvm::ruleset::CommanderKind::Andy;
        co.power_charge = 0;
    }
    (state, ours, theirs)
}

/// The index of the power position in `line`: the unit orders before the
/// power.
fn power_position(line: &Line) -> (usize, usize) {
    let at = line
        .plays
        .iter()
        .position(|play| matches!(play.kind(), OrderKind::Power(_)))
        .expect("the line uses the power");
    let units = line.plays.iter().filter(|p| p.unit().is_some()).count();
    (
        line.plays[..at]
            .iter()
            .filter(|p| p.unit().is_some())
            .count(),
        units,
    )
}

/// The boards of the power probes. `distance` is the distance from the Grit
/// artillery to the enemy tank, and `hp` the health of the Andy tanks.
fn eagle_board() -> State {
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, theirs) = power_board(CommanderKind::Eagle);
    let board = |position| Location::Board { position };
    for x in 0..4u8 {
        state.units.push(board_unit(
            1 + u32::from(x),
            UnitKind::Tank,
            ours,
            board(Pos::new(3 + 2 * x, 3)),
        ));
        state.units.push(board_unit(
            11 + u32::from(x),
            UnitKind::Tank,
            theirs,
            board(Pos::new(3 + 2 * x, 4)),
        ));
    }
    for (id, x) in [(15, 14), (16, 16)] {
        state.units.push(board_unit(
            id,
            UnitKind::Tank,
            theirs,
            board(Pos::new(x, 14)),
        ));
    }
    state.next_unit_id = Some(20);
    state
}

fn grit_board(distance: u8) -> State {
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, theirs) = power_board(CommanderKind::Grit);
    let board = |position| Location::Board { position };
    state.units.push(board_unit(
        1,
        UnitKind::Artillery,
        ours,
        board(Pos::new(4, 2)),
    ));
    state
        .units
        .push(board_unit(2, UnitKind::Tank, ours, board(Pos::new(1, 1))));
    state.units.push(board_unit(
        11,
        UnitKind::Tank,
        theirs,
        board(Pos::new(4, 2 + distance)),
    ));
    state.units.push(board_unit(
        12,
        UnitKind::Infantry,
        theirs,
        board(Pos::new(12, 12)),
    ));
    state.next_unit_id = Some(20);
    state
}

fn andy_board(hp: u8) -> State {
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, theirs) = power_board(CommanderKind::Andy);
    let board = |position| Location::Board { position };
    for x in 0..3u8 {
        let mut unit = board_unit(
            1 + u32::from(x),
            UnitKind::Tank,
            ours,
            board(Pos::new(3 + 2 * x, 3)),
        );
        unit.hp = hp;
        state.units.push(unit);
        state.units.push(board_unit(
            11 + u32::from(x),
            UnitKind::Tank,
            theirs,
            board(Pos::new(3 + 2 * x, 4)),
        ));
    }
    state.units.push(board_unit(
        5,
        UnitKind::Infantry,
        ours,
        board(Pos::new(1, 10)),
    ));
    state.next_unit_id = Some(20);
    state
}

/// Eagle's super power lets the units that acted act again. planner-v8
/// keeps it last, so it goes after the attacks, and the placement does not
/// move it.
#[test]
fn planner_v8_keeps_the_eagle_super_power_after_the_attacks() {
    let (placed, chosen) = placement_probe(eagle_board(), &PlannerConfig::V8);
    println!("eagle: {placed:#?}\nchosen {:?}", power_position(&chosen));
    assert_eq!(placed.len(), 1, "the placement adds no position");
    assert!(placed[0].attacks.0 >= 4, "{placed:?}");
    assert!(power_position(&chosen).0 >= 4);
}

/// The Grit super power goes first: when the enemy is in range only with
/// the power, and also when the enemy is already in range and the position
/// does not change the score.
#[test]
fn the_power_policy_keeps_the_grit_super_power_first() {
    for distance in [3, 5] {
        let (placed, chosen) = placement_probe(grit_board(distance), &PlannerConfig::V8);
        println!(
            "grit distance {distance}: {placed:#?}\nchosen {:?}",
            power_position(&chosen)
        );
        assert_eq!(power_position(&chosen).0, 0, "distance {distance}");
    }
}

/// Andy's super power goes after the attacks of tanks at full health only
/// when that is better than the power first by the margin, and first with
/// tanks at half health.
#[test]
fn the_power_policy_moves_the_andy_super_power_only_past_the_margin() {
    for hp in [100, 50] {
        let (placed, chosen) = placement_probe(andy_board(hp), &PlannerConfig::V8);
        println!(
            "andy hp {hp}: {placed:#?}\nchosen {:?}",
            power_position(&chosen)
        );
        let first = placed
            .iter()
            .find(|placed| placed.orders_before == 0)
            .unwrap();
        let last = placed
            .iter()
            .find(|placed| placed.attacks == (3, 0))
            .unwrap();
        let expected = if last.score - first.score > POWER_LATER_MARGIN {
            3
        } else {
            0
        };
        if hp == 50 {
            assert_eq!(expected, 0);
        }
        assert_eq!(power_position(&chosen).0, expected, "hp {hp}");
    }
}

/// A board for the march tests. Our seat moves. Both seats have a
/// headquarters: ours at (0, 0) and the enemy one at (9, 2). An enemy tank
/// stands far away at (0, 9). The commanders are `ours_co` and `theirs_co`,
/// and both meters are empty.
fn march_board(
    ours_co: awvm::ruleset::CommanderKind,
    theirs_co: awvm::ruleset::CommanderKind,
) -> (State, PlayerIdx, PlayerIdx) {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(5);
    assert!(state.board.dimensions().width() >= 10 && state.board.dimensions().height() >= 10);
    set_property(
        &mut state,
        Pos::new(0, 0),
        Terrain::Hq,
        TileOwner::Owned(ours),
    );
    set_property(
        &mut state,
        Pos::new(9, 2),
        Terrain::Hq,
        TileOwner::Owned(theirs),
    );
    state.units.push(board_unit(
        1,
        UnitKind::Tank,
        theirs,
        Location::Board {
            position: Pos::new(0, 9),
        },
    ));
    state.next_unit_id = Some(2);
    for (seat, commander) in [(ours, ours_co), (theirs, theirs_co)] {
        for co in state.player_mut(seat).commanders.iter_mut() {
            co.id = commander;
            co.power_charge = 0;
        }
    }
    (state, ours, theirs)
}

/// Add a unit of `kind` for `owner` at `position`.
fn add_unit(
    state: &mut State,
    kind: awvm::ruleset::UnitKind,
    owner: PlayerIdx,
    position: awvm::semantic::Pos,
) -> UnitId {
    let id = state.next_unit_id.unwrap_or(1);
    state
        .units
        .push(board_unit(id, kind, owner, Location::Board { position }));
    state.next_unit_id = Some(id + 1);
    UnitId::new(id)
}

/// Fill the meter of `seat` to the cost of its power `level`.
fn charge_power(state: &mut State, seat: PlayerIdx, level: awvm::commander::PowerLevel) {
    let player = state.player_mut(seat);
    for co in player.commanders.iter_mut() {
        co.power_charge = awvm::commander::power_activation_cost(co.id, level, co.power_uses)
            .unwrap()
            .unwrap();
    }
}

/// Play the turn of the active seat with `agent`, and return the plays.
fn play_turn(agent: &mut PlannerAgent, session: &mut Session) -> Vec<Play> {
    let side = session.state().turn.active_player.clone();
    let mut plays = Vec::new();
    for _ in 0..64 {
        if session.state().turn.active_player != side
            || !matches!(session.state().match_state, Match::Active { .. })
        {
            break;
        }
        let view = awvm::semantic::observe(&awvm::semantic::AwbwVisibility, session.state(), &side)
            .unwrap();
        let command = match agent.act(&view, NodeBudget::new(256).unwrap()) {
            Some(play) => {
                plays.push(play);
                play.command(session).expect("the play is legal")
            }
            None => Command::EndTurn {
                player: side.clone(),
            },
        };
        session
            .apply_command(command, &mut MeanLuck, &mut ())
            .expect("the command plays");
    }
    plays
}

/// Whether `seat` won the match in `state`.
fn won(state: &State, seat: PlayerIdx) -> bool {
    Evaluator::terminal_value(state, seat).is_some_and(|value| value > 0.0)
}

/// With the meter for Victory March, a Sami infantry five tiles from the
/// enemy headquarters wins at once: the check uses the power and captures.
/// Without the meter, or with a commander whose power does not capture at
/// once, there is no win.
#[test]
fn the_win_now_check_finds_a_super_power_capture() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, _) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(4, 2));
    let mut session = Session::new(state.clone());
    assert_eq!(march::win_now(&mut session, ours), None);
    assert_eq!(session.state(), &state);

    charge_power(&mut state, ours, PowerLevel::Scop);
    let mut session = Session::new(state.clone());
    let plays = march::win_now(&mut session, ours).expect("Victory March wins");
    assert_eq!(session.state(), &state);
    assert_eq!(plays.len(), 2);
    assert_eq!(plays[0].kind(), OrderKind::Power(PowerLevel::Scop));
    assert_eq!(plays[1].kind(), OrderKind::Capture);

    // Six tiles is out of reach.
    let (mut far, ours, _) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    add_unit(&mut far, UnitKind::Infantry, ours, Pos::new(3, 2));
    charge_power(&mut far, ours, PowerLevel::Scop);
    assert_eq!(march::win_now(&mut Session::new(far), ours), None);

    let (mut andy, ours, _) = march_board(CommanderKind::Andy, CommanderKind::Andy);
    add_unit(&mut andy, UnitKind::Infantry, ours, Pos::new(8, 2));
    charge_power(&mut andy, ours, PowerLevel::Scop);
    assert_eq!(march::win_now(&mut Session::new(andy), ours), None);
}

/// The check also finds a normal last capture of the headquarters, with no
/// power.
#[test]
fn the_win_now_check_finds_a_last_capture() {
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, _) = march_board(CommanderKind::Andy, CommanderKind::Andy);
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(7, 2));
    state.board.tile_mut(Pos::new(9, 2)).capture_points = Some(10);
    let plays = march::win_now(&mut Session::new(state), ours).expect("the capture wins");
    assert_eq!(plays.len(), 1);
    assert_eq!(plays[0].kind(), OrderKind::Capture);
}

/// A march board where our Sami can take the enemy headquarters with
/// Victory March in this turn. Twenty neutral cities far away make the
/// properties of the power a small share of the map, so the swing rule does
/// not use the power.
fn win_board() -> (State, PlayerIdx) {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, _) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(4, 2));
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(3, 4));
    charge_power(&mut state, ours, PowerLevel::Scop);
    let dimensions = state.board.dimensions();
    let (width, height) = (dimensions.width(), dimensions.height());
    for row in [height - 1, height - 2] {
        add_cities(
            &mut state,
            TileOwner::Neutral,
            Pos::new(width - 10, row),
            10,
        );
    }
    (state, ours)
}

/// The march planner plays the winning Victory March. The planner with no
/// march plan also finds it: its power plan uses the power first, and the
/// Hard policy then captures. planner-v8 finds it in its seed plan,
/// because its seed plan uses the power first.
#[test]
fn the_march_planner_wins_with_victory_march() {
    let (state, ours) = win_board();
    let mut agent = PlannerAgent::with_config(7, MARCH_ONLY);
    let mut session = Session::new(state.clone());
    play_turn(&mut agent, &mut session);
    assert!(won(session.state(), ours));
    assert_eq!(agent.stats().chose_march, 1);

    let mut base = PlannerAgent::with_config(
        7,
        PlannerConfig {
            march: false,
            ..MARCH_ONLY
        },
    );
    let mut session = Session::new(state.clone());
    play_turn(&mut base, &mut session);
    assert!(won(session.state(), ours));

    let mut v8 = PlannerAgent::with_config(7, PlannerConfig::V8);
    let mut session = Session::new(state);
    play_turn(&mut v8, &mut session);
    assert!(won(session.state(), ours));
}

/// The meter log measures the charge in one own turn over the last four own
/// turns, starts again after a power, and counts the turns in a row with a
/// held decisive power.
#[test]
fn the_meter_log_measures_the_charge_rate() {
    use awvm::ruleset::CommanderKind;
    let (mut state, ours, _) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    let set = |state: &mut State, charge: u64, uses: u64| {
        for co in state.player_mut(ours).commanders.iter_mut() {
            co.power_charge = charge;
            co.power_uses = uses;
        }
    };
    let mut log = MeterLog::default();
    // With one entry and no power yet, the meter has charged since day 1.
    set(&mut state, 10_000, 0);
    log.start_turn(&state, ours, 3);
    assert_eq!(log.rate, Some(5_000.0));
    // A second call in the same turn changes nothing.
    set(&mut state, 99_999, 0);
    log.start_turn(&state, ours, 3);
    assert_eq!(log.charges, vec![10_000]);
    // The rate reads the last four entries.
    for (day, charge) in [(4, 13_000), (5, 16_000), (6, 19_000), (7, 25_000)] {
        set(&mut state, charge, 0);
        log.start_turn(&state, ours, day);
    }
    assert_eq!(log.charges, vec![13_000, 16_000, 19_000, 25_000]);
    assert_eq!(log.rate, Some(4_000.0));
    // A power starts a new series. The rate stays until it has two entries.
    set(&mut state, 2_000, 1);
    log.start_turn(&state, ours, 8);
    assert_eq!(log.charges, vec![2_000]);
    assert_eq!(log.rate, Some(4_000.0));
    // A turn with a held decisive power counts in the next turn.
    log.holding = true;
    log.start_turn(&state, ours, 9);
    assert_eq!(log.held, 1);
    assert!(!log.holding);
    log.start_turn(&state, ours, 10);
    assert_eq!(log.held, 0);
}

/// With one node, the seed plan uses it, and the planner does not try the
/// winning capture of the march plan.
#[test]
fn the_march_line_needs_a_node_after_the_seed() {
    let (state, ours) = win_board();
    let config = MARCH_ONLY;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut replay = config.replay_score.map(ReplayReader::new);
    let mut planner = probe_planner(&config, &mut evaluator, replay.as_mut(), ours);
    planner.nodes_left = 1;
    let line = planner.plan(&Session::new(state)).unwrap();
    assert_eq!(line.generator, Generator::Seed);
    assert_eq!(planner.nodes_left, 0);
}

/// When the meter is two turns from Victory March, the plan holds the
/// normal power and steers an infantry toward the enemy headquarters. Andy
/// has no power that captures at once, so he gets no plan.
#[test]
fn the_march_plan_holds_the_normal_power_and_steers() {
    use awvm::commander::{PowerLevel, power_activation_cost};
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, theirs) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    let runner = add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(0, 2));
    // The army ratio must not be too low.
    add_unit(&mut state, UnitKind::Tank, ours, Pos::new(0, 6));
    let cost = power_activation_cost(CommanderKind::Sami, PowerLevel::Scop, 0)
        .unwrap()
        .unwrap();
    for co in state.player_mut(ours).commanders.iter_mut() {
        co.power_charge = cost - 2 * 9_000;
    }
    let session = Session::new(state.clone());
    // No rate: no plan.
    assert_eq!(march::prepare(&session, ours, None, 0), None);
    let plan = march::prepare(&session, ours, Some(9_000.0), 0).expect("a plan");
    assert!(plan.hold.cop);
    assert!(!plan.hold.scop);
    assert!(!plan.holding);
    assert_eq!(plan.steer.len(), 1);
    assert_eq!(plan.steer[0].unit(), Some(runner));
    let to = state
        .board
        .dimensions()
        .position_of(plan.steer[0].destination())
        .unwrap();
    assert_eq!(to.distance(Pos::new(9, 2)), 6);

    // The meter can pay: the plan also holds the super power.
    let mut ready = state.clone();
    charge_power(&mut ready, ours, PowerLevel::Scop);
    let plan = march::prepare(&Session::new(ready.clone()), ours, Some(9_000.0), 0).unwrap();
    assert!(plan.hold.scop && plan.holding);
    // After the most held turns, the plan stops.
    assert_eq!(
        march::prepare(&Session::new(ready), ours, Some(9_000.0), 3),
        None
    );

    // An enemy unit on the headquarters stops the plan.
    let mut garrison = state.clone();
    add_unit(&mut garrison, UnitKind::Infantry, theirs, Pos::new(9, 2));
    assert_eq!(
        march::prepare(&Session::new(garrison), ours, Some(9_000.0), 0),
        None
    );

    let (mut andy, ours, _) = march_board(CommanderKind::Andy, CommanderKind::Andy);
    add_unit(&mut andy, UnitKind::Infantry, ours, Pos::new(0, 2));
    add_unit(&mut andy, UnitKind::Tank, ours, Pos::new(0, 6));
    assert_eq!(
        march::prepare(&Session::new(andy), ours, Some(9_000.0), 0),
        None
    );
}

/// At the start of the enemy turn, an enemy Sami with the meter for Victory
/// March and an infantry five tiles from our headquarters can take it. The
/// estimate with the power reach sees this. With Andy, the estimate does not
/// change.
#[test]
fn the_reply_estimate_reads_an_enemy_victory_march() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    for (commander, lost) in [(CommanderKind::Sami, true), (CommanderKind::Andy, false)] {
        let (mut state, ours, theirs) = march_board(CommanderKind::Andy, commander);
        add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(5, 0));
        charge_power(&mut state, theirs, PowerLevel::Scop);
        state.turn.active_player = state.player(theirs).id().clone();
        let session = Session::new(state.clone());
        let values = PropertyValues::STANDARD;
        let with = reply::estimate(
            &session,
            ours,
            values,
            reply::ReplyOptions {
                commander_effects: true,
                march: true,
                contest: false,
                march_guard: false,
            },
        );
        let without = reply::estimate(
            &session,
            ours,
            values,
            reply::ReplyOptions {
                commander_effects: true,
                march: false,
                contest: false,
                march_guard: false,
            },
        );
        assert!(!without.headquarters_lost, "{commander:?}");
        assert_eq!(with.headquarters_lost, lost, "{commander:?}");
        if lost {
            let hq = state.board.dimensions().cell_index(Pos::new(0, 0)).unwrap();
            assert_eq!(with.threatened.first(), Some(&hq));
        } else {
            assert_eq!(with, without);
        }
    }
}

/// Our turn: the enemy Sami can pay for Victory March, and an enemy
/// infantry is in reach of our headquarters. The march planner ends the turn
/// with no enemy capture of the headquarters left.
#[test]
fn the_march_planner_answers_an_enemy_victory_march() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, theirs) = march_board(CommanderKind::Andy, CommanderKind::Sami);
    add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(4, 1));
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(1, 2));
    charge_power(&mut state, theirs, PowerLevel::Scop);
    let threat_after = |config: PlannerConfig| {
        let mut agent = PlannerAgent::with_config(7, config);
        let mut session = Session::new(state.clone());
        play_turn(&mut agent, &mut session);
        assert_ne!(
            session.state().turn.active_player,
            state.turn.active_player,
            "the turn ends"
        );
        !march::powered_headquarters_captures(session.state(), ours).is_empty()
    };
    assert!(!threat_after(PlannerConfig::V8));
    // Without the march switch, the simulated enemy reply does not use the
    // power, so the planner attacks the infantry and leaves the capture.
    assert!(threat_after(WITHOUT_MARCH));
}

/// Put `count` cities of `owner` in a row from `start`, to the right.
fn add_cities(
    state: &mut State,
    owner: awvm::semantic::TileOwner,
    start: awvm::semantic::Pos,
    count: u8,
) {
    for step in 0..count {
        set_property(
            state,
            awvm::semantic::Pos::new(start.x + step, start.y),
            awvm::ruleset::Terrain::City,
            owner,
        );
    }
}

/// With Victory March, each Sami infantry takes one property. Two infantry
/// near one city take it once. Without the power, a whole enemy city does
/// not fall in one turn.
#[test]
fn the_swing_counts_distinct_captures_with_the_power() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    // Enemy cities at (10..13, 8), a neutral city at (2, 12).
    add_cities(&mut state, TileOwner::Owned(theirs), Pos::new(10, 8), 3);
    add_cities(&mut state, TileOwner::Neutral, Pos::new(2, 12), 1);
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(10, 4));
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(11, 4));
    // This one can reach only the neutral city.
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(2, 9));
    let none = march::swing(&state, ours, None);
    assert_eq!(none, march::Swing::default());
    let with = march::swing(&state, ours, Some(PowerLevel::Scop));
    assert_eq!(
        with,
        march::Swing {
            enemy: 2,
            neutral: 1
        }
    );
    assert_eq!(with.value(), 2.5);
    // Andy takes nothing with his super power.
    let (mut andy, ours, theirs) = march_board(CommanderKind::Andy, CommanderKind::Andy);
    add_cities(&mut andy, TileOwner::Owned(theirs), Pos::new(10, 8), 3);
    add_unit(&mut andy, UnitKind::Infantry, ours, Pos::new(10, 6));
    assert_eq!(
        march::swing(&andy, ours, Some(PowerLevel::Scop)),
        march::Swing::default()
    );
}

/// A board for the swing rule: Sami with the meter for Victory March, three
/// infantry in reach of three enemy cities, and `filler` more enemy cities
/// far away. The swing gain is 3 of 2 + 3 + `filler` properties.
fn swing_board(filler: u8) -> (State, PlayerIdx) {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    add_cities(&mut state, TileOwner::Owned(theirs), Pos::new(14, 8), 3);
    // The filler cities fill rows 11 to 13 from x = 1.
    assert!(state.board.dimensions().height() >= 14);
    for index in 0..filler {
        let position = Pos::new(1 + index % 19, 11 + index / 19);
        set_property(
            &mut state,
            position,
            awvm::ruleset::Terrain::City,
            TileOwner::Owned(theirs),
        );
    }
    for x in 14..17 {
        add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(x, 5));
    }
    add_unit(&mut state, UnitKind::Tank, ours, Pos::new(0, 6));
    charge_power(&mut state, ours, PowerLevel::Scop);
    (state, ours)
}

/// The rule fires the super power for a swing of at least 6% of the
/// properties, and not below. It holds the normal power when the meter pays
/// soon. A near headquarters plan waits unless the swing is 12% or more.
#[test]
fn the_swing_rule_follows_the_threshold_and_the_march_plan() {
    use awvm::commander::PowerLevel;
    // 3 of 50 properties is 6%: fire.
    let (state, ours) = swing_board(45);
    let share = march::swing_share(&state, ours, PowerLevel::Scop);
    assert!((share - 0.06).abs() < 1e-9, "{share}");
    let session = Session::new(state.clone());
    match march::swing_turn(&session, ours, None, None) {
        march::SwingTurn::Fire(play, captures) => {
            assert_eq!(play.kind(), OrderKind::Power(PowerLevel::Scop));
            assert_eq!(captures.len(), 3);
            assert!(
                captures
                    .iter()
                    .all(|capture| capture.kind() == OrderKind::Capture)
            );
        }
        other => panic!("{other:?}"),
    }
    // 3 of 51: no swing.
    let (state, ours) = swing_board(46);
    assert_eq!(
        march::swing_turn(&Session::new(state), ours, None, None),
        march::SwingTurn::None
    );
    // Two turns from the meter: hold the normal power only.
    let (mut state, ours) = swing_board(10);
    for co in state.player_mut(ours).commanders.iter_mut() {
        co.power_charge -= 18_000;
    }
    match march::swing_turn(&Session::new(state.clone()), ours, Some(9_000.0), None) {
        march::SwingTurn::Hold(hold) => assert!(hold.cop && !hold.scop),
        other => panic!("{other:?}"),
    }
    // No rate: no hold.
    assert_eq!(
        march::swing_turn(&Session::new(state), ours, None, None),
        march::SwingTurn::None
    );
    // A headquarters plan with a capturer one turn from staging.
    let near = march::March {
        hold: crate::power::PowerHold {
            seat: ours,
            cop: true,
            scop: true,
        },
        steer: Vec::new(),
        holding: true,
        runner_turns: 1,
    };
    // 3 of 30 is 10%: wait for the headquarters.
    let (state, ours) = swing_board(25);
    let session = Session::new(state);
    assert_eq!(
        march::swing_turn(&session, ours, None, Some(&near)),
        march::SwingTurn::None
    );
    // 3 of 25 is 12%: fire.
    let (state, ours) = swing_board(20);
    let session = Session::new(state);
    assert!(matches!(
        march::swing_turn(&session, ours, None, Some(&near)),
        march::SwingTurn::Fire(..)
    ));
    // A far headquarters plan does not stop a swing of 10%.
    let far = march::March {
        runner_turns: 3,
        ..near
    };
    let (state, ours) = swing_board(25);
    assert!(matches!(
        march::swing_turn(&Session::new(state), ours, None, Some(&far)),
        march::SwingTurn::Fire(..)
    ));
}

/// The march planner uses the power on the swing turn and takes the
/// properties, one capturer each.
#[test]
fn the_march_planner_takes_the_swing() {
    use awvm::semantic::{Pos, TileOwner};
    let (state, ours) = swing_board(10);
    let mut agent = PlannerAgent::with_config(7, PlannerConfig::V8);
    let mut session = Session::new(state);
    let plays = play_turn(&mut agent, &mut session);
    assert!(matches!(
        plays.first().map(Play::kind),
        Some(OrderKind::Power(_))
    ));
    let owned = (14..17)
        .filter(|x| session.state().board.tile(Pos::new(*x, 8)).owner == TileOwner::Owned(ours))
        .count();
    assert_eq!(owned, 3);
    assert_eq!(agent.stats().swing_fired, 1);
    assert_eq!(agent.stats().swing_expected, 3);
}

/// At the start of the enemy turn, an enemy Sami with the meter for Victory
/// March and three infantry in reach of three of our cities can take them.
/// The estimate with the march plan counts their loss. With Andy, it does
/// not change.
#[test]
fn the_reply_estimate_counts_an_enemy_swing() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    for (commander, swing) in [(CommanderKind::Sami, true), (CommanderKind::Andy, false)] {
        let (mut state, ours, theirs) = march_board(CommanderKind::Andy, commander);
        add_cities(&mut state, TileOwner::Owned(ours), Pos::new(10, 8), 3);
        for x in 10..13 {
            add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(x, 4));
        }
        charge_power(&mut state, theirs, PowerLevel::Scop);
        state.turn.active_player = state.player(theirs).id().clone();
        let session = Session::new(state.clone());
        let values = PropertyValues::STANDARD;
        let with = reply::estimate(
            &session,
            ours,
            values,
            reply::ReplyOptions {
                commander_effects: true,
                march: true,
                contest: false,
                march_guard: false,
            },
        );
        let without = reply::estimate(
            &session,
            ours,
            values,
            reply::ReplyOptions {
                commander_effects: true,
                march: false,
                contest: false,
                march_guard: false,
            },
        );
        assert!(!with.headquarters_lost);
        if swing {
            assert!(
                with.property_loss >= without.property_loss + 3.0 * values.income * 0.99,
                "{with:?} {without:?}"
            );
            assert_eq!(with.threatened.len(), 3);
        } else {
            assert_eq!(with, without);
        }
    }
}

/// The swing count stays small and fast on a crowded board: 60 Sami
/// infantry and about 100 neutral cities. Each capturer takes at most one
/// property, and each property falls once.
#[test]
fn the_swing_count_is_bounded_on_a_crowded_board() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, _) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    let width = state.board.dimensions().width();
    let height = state.board.dimensions().height();
    let mut infantry = 0;
    for y in 3..height {
        for x in 0..width {
            let position = Pos::new(x, y);
            if (x + y) % 3 == 0 {
                set_property(
                    &mut state,
                    position,
                    awvm::ruleset::Terrain::City,
                    TileOwner::Neutral,
                );
            } else if (x + 2 * y) % 5 == 0 && infantry < 60 && position != Pos::new(0, 9) {
                add_unit(&mut state, UnitKind::Infantry, ours, position);
                infantry += 1;
            }
        }
    }
    let start = std::time::Instant::now();
    let with = march::swing(&state, ours, Some(PowerLevel::Scop));
    let elapsed = start.elapsed();
    let count = with.enemy + with.neutral;
    assert!(count > 0);
    assert!(count <= infantry);
    assert!(count <= march::properties(&state));
    assert!(elapsed < std::time::Duration::from_secs(2), "{elapsed:?}");
}

/// The positions of the commander powers in `plays`.
fn power_plays(plays: &[Play]) -> Vec<(usize, awvm::commander::PowerLevel)> {
    plays
        .iter()
        .enumerate()
        .filter_map(|(index, play)| match play.kind() {
            OrderKind::Power(level) => Some((index, level)),
            _ => None,
        })
        .collect()
}

/// Kindle uses each power at once, and the meter pays for both. The seed plan
/// uses one power first. The plan that tries the other power first uses that
/// power, and not the power of the seed plan.
#[test]
fn the_other_power_plan_uses_the_other_power() {
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, theirs) = power_board(CommanderKind::Kindle);
    let board = |position| Location::Board { position };
    state
        .units
        .push(board_unit(1, UnitKind::Tank, ours, board(Pos::new(3, 3))));
    state.units.push(board_unit(
        11,
        UnitKind::Tank,
        theirs,
        board(Pos::new(3, 4)),
    ));
    state.next_unit_id = Some(20);
    let config = PlannerConfig::V8;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut replay = config.replay_score.map(ReplayReader::new);
    let mut planner = probe_planner(&config, &mut evaluator, replay.as_mut(), ours);
    let mut session = Session::new(state);
    let seed = planner.line(&mut session, Generator::Seed, &[]).unwrap();
    let seed_power = power_plays(&seed.plays);
    assert_eq!(seed_power.len(), 1, "{:?}", seed.plays);
    assert_eq!(seed_power[0].0, 0, "the seed plan uses the power first");
    let first_power = seed.plays[0];
    let others: Vec<Vec<Play>> = planner
        .placements(&session, &seed)
        .into_iter()
        .filter(|(prefix, opening, later)| {
            *opening && !*later && power_plays(prefix).len() == 1 && prefix.len() == 1
        })
        .map(|(prefix, _, _)| prefix)
        .collect();
    assert_eq!(others.len(), 1, "one plan tries the other power first");
    let other = others[0][0];
    assert_ne!(other, first_power);
    let prefix = alternative_plays(
        session.state(),
        &[],
        0,
        Some(first_power),
        others[0].clone(),
    );
    let line = planner
        .line(&mut session, Generator::Power, &prefix)
        .unwrap();
    let OrderKind::Power(level) = other.kind() else {
        panic!("not a power: {other:?}");
    };
    assert_eq!(
        power_plays(&line.plays),
        vec![(0, level)],
        "{:?}",
        line.plays
    );
    // A prefix without a power gets the power of the seed plan first.
    assert_eq!(
        alternative_plays(session.state(), &[], 0, Some(first_power), Vec::new()),
        vec![first_power]
    );
}

/// Andy saves the meter for the super power, and the meter pays for both
/// powers. No plan of the planner uses the normal power. This test is a guard
/// of the placements: no placement prefix uses a power here, so the rule of
/// [`alternative_plays`] for a prefix with a power does not apply.
#[test]
fn the_power_policy_keeps_the_normal_power_of_a_saving_commander() {
    use awvm::commander::PowerLevel;
    let state = andy_board(100);
    let ours = state.players.seat(&state.turn.active_player).unwrap();
    let config = PlannerConfig::V8;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut replay = config.replay_score.map(ReplayReader::new);
    let mut planner = probe_planner(&config, &mut evaluator, replay.as_mut(), ours);
    let mut session = Session::new(state);
    let seed = planner.line(&mut session, Generator::Seed, &[]).unwrap();
    for (prefix, _, _) in planner.placements(&session, &seed) {
        assert!(
            power_plays(&prefix)
                .iter()
                .all(|(_, level)| *level == PowerLevel::Scop),
            "{prefix:?}"
        );
    }
    let line = planner.plan(&session).unwrap();
    assert!(
        power_plays(&line.plays)
            .iter()
            .all(|(_, level)| *level == PowerLevel::Scop),
        "{:?}",
        line.plays
    );
}

/// Sami has a live headquarters plan, and the meter pays for the normal
/// power. The march plan holds the normal power. With the power placement,
/// the seed plan does not use it, the placement makes no plan for it, and
/// the chosen line does not use it. Without the hold, the placement makes
/// plans for it.
#[test]
fn the_placement_does_not_use_a_power_that_the_march_plan_holds() {
    use awvm::commander::{PowerLevel, power_activation_cost};
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, _) = march_board(CommanderKind::Sami, CommanderKind::Andy);
    add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(0, 2));
    add_unit(&mut state, UnitKind::Tank, ours, Pos::new(0, 6));
    let cost = power_activation_cost(CommanderKind::Sami, PowerLevel::Scop, 0)
        .unwrap()
        .unwrap();
    let cop = power_activation_cost(CommanderKind::Sami, PowerLevel::Cop, 0)
        .unwrap()
        .unwrap();
    for co in state.player_mut(ours).commanders.iter_mut() {
        co.power_charge = cost - 2 * 9_000;
    }
    assert!(
        cost - 2 * 9_000 >= cop,
        "the meter pays for the normal power"
    );

    let config = PlannerConfig::V8;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut replay = config.replay_score.map(ReplayReader::new);
    let mut planner = probe_planner(&config, &mut evaluator, replay.as_mut(), ours);
    planner.march.rate = Some(9_000.0);
    let mut session = Session::new(state.clone());
    let chosen = planner.plan(&session).unwrap();
    assert_eq!(session.state(), &state);
    assert!(planner.march.live);
    assert!(planner.march.hold.is_some_and(|hold| hold.cop));
    assert_eq!(power_plays(&chosen.plays), Vec::new(), "{:?}", chosen.plays);

    // The hold stays on the planner, so the seed plan and the placement see
    // it.
    let seed = planner.line(&mut session, Generator::Seed, &[]).unwrap();
    assert_eq!(power_plays(&seed.plays), Vec::new());
    let held = planner.placements(&session, &seed);
    assert!(
        held.iter()
            .all(|(prefix, _, _)| power_plays(prefix).is_empty()),
        "{held:?}"
    );

    // Without the hold, the placement tries the normal power.
    planner.march.hold = None;
    let free = planner.placements(&session, &seed);
    assert!(
        free.iter().any(|(prefix, _, _)| power_plays(prefix)
            .iter()
            .any(|(_, level)| *level == PowerLevel::Cop)),
        "{free:?}"
    );
}

/// On a swing turn, the planner with the power placement uses the super
/// power once, before all other orders, and then takes the properties, one
/// capturer each. The placement makes no plan that moves the power.
#[test]
fn the_placement_keeps_the_swing_power_first_and_once() {
    use awvm::commander::PowerLevel;
    use awvm::semantic::{Pos, TileOwner};
    let config = PlannerConfig::V8;
    let (state, ours) = swing_board(10);

    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut replay = config.replay_score.map(ReplayReader::new);
    let mut planner = probe_planner(&config, &mut evaluator, replay.as_mut(), ours);
    let session = Session::new(state.clone());
    let line = planner.plan(&session).unwrap();
    assert!(planner.march.swing_fired);
    assert_eq!(power_plays(&line.plays), vec![(0, PowerLevel::Scop)]);
    assert!(
        line.plays[1..4]
            .iter()
            .all(|play| play.kind() == OrderKind::Capture),
        "{:?}",
        line.plays
    );
    // The placement makes no plan on the swing turn. Without the swing, it
    // makes plans that put the power after the captures.
    assert!(planner.placements(&session, &line).is_empty());
    planner.march.swing_fired = false;
    let moved = planner.placements(&session, &line);
    assert!(
        moved.iter().any(|(prefix, _, _)| {
            let capture = prefix
                .iter()
                .position(|play| play.kind() == OrderKind::Capture);
            let power = prefix
                .iter()
                .position(|play| matches!(play.kind(), OrderKind::Power(_)));
            matches!((capture, power), (Some(capture), Some(power)) if capture < power)
        }),
        "{moved:?}"
    );

    let mut agent = PlannerAgent::with_config(7, config);
    let mut session = Session::new(state);
    let plays = play_turn(&mut agent, &mut session);
    assert_eq!(power_plays(&plays), vec![(0, PowerLevel::Scop)]);
    let owned = (14..17)
        .filter(|x| session.state().board.tile(Pos::new(*x, 8)).owner == TileOwner::Owned(ours))
        .count();
    assert_eq!(owned, 3);
    assert_eq!(agent.stats().swing_fired, 1);
    assert_eq!(agent.stats().swing_expected, 3);
}

/// In fog, the own lines of the planner read the known map of the move
/// features, and the simulated enemy reply does not: the reply plays the
/// other seat on the observation of the planning seat.
#[test]
fn only_the_own_lines_read_the_known_map_in_fog() {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{AwbwVisibility, Location, Pos, TileOwner, UnitAction, UnitId, observe};

    let mut truth = arena(true, 1);
    let ours = truth.players.seat(&truth.turn.active_player).unwrap();
    let theirs = truth
        .players
        .seats()
        .map(|(seat, _)| seat)
        .find(|seat| *seat != ours)
        .unwrap();
    let home = truth
        .board
        .iter()
        .find(|(_, tile)| tile.terrain == Terrain::Hq && tile.owner == TileOwner::Owned(ours))
        .map(|(position, _)| position)
        .unwrap();
    // One infantry of each seat on plains next to the headquarters of the
    // planning seat, in its sight.
    let plain = |position: &Pos| {
        truth
            .board
            .get(*position)
            .is_some_and(|tile| tile.terrain == Terrain::Plain)
    };
    let own = home.orthogonal().into_iter().find(plain).unwrap();
    let enemy = own
        .orthogonal()
        .into_iter()
        .find(|position| plain(position) && *position != home)
        .unwrap();
    let template = *truth.units.iter().next().unwrap();
    for (id, owner, position) in [(9_998, ours, own), (9_999, theirs, enemy)] {
        let mut unit = template;
        unit.id = UnitId::new(id);
        unit.kind = UnitKind::Infantry;
        unit.owner = owner;
        unit.hp = 100;
        unit.action = UnitAction::Ready;
        unit.location = Location::Board { position };
        truth.units.push(unit);
    }
    truth.next_unit_id = Some(10_000);
    let view = observe(&AwbwVisibility, &truth, &truth.turn.active_player).unwrap();
    // The planner plays its lines on a session of the observed state.
    let observed = Session::from_observation(&view).unwrap();
    let mut session = Session::new(observed.state().clone());

    let config = PlannerConfig::V8_MOVE;
    let mut evaluator = Evaluator::new(config.eval_weights);
    let mut planner = TurnPlanner {
        rollout: None,
        played: &crate::agents::move_policy2::EMPTY_TURN_LOG,
        config: &config,
        seed: 7,
        seat: ours,
        evaluator: &mut evaluator,
        replay: None,
        candidates: 0,
        work: 0,
        work_left: None,
        nodes_left: 256,
        fog: None,
        march: MarchTurn::default(),
        rollout_stats: RolloutStats::default(),
        decisions: DecisionMemo::default(),
    };
    let line = planner.line(&mut session, Generator::Seed, &[]).unwrap();
    let (known, plain) = planner.rollout.as_ref().unwrap().fog_feature_builds();
    assert!(known > 0, "the own line reads the known map");
    assert_eq!(plain, 0, "the own line reads it in each position");

    planner.rollout = None;
    planner.replied_value(&mut session, &line).unwrap();
    let (known, plain) = planner.rollout.as_ref().unwrap().fog_feature_builds();
    assert_eq!(known, 0, "the reply does not read the known map");
    assert!(plain > 0, "the reply has move features");
}

/// The command count, the final state, the planner counters and the invalid
/// commands of an arena game
/// of `first` against planner-v8-move, with four plans each turn.
fn rollout_game(first: PlannerConfig, fog: bool, days: u32) -> (u64, State, PlannerStats, u64) {
    let state = arena(fog, 3);
    let mut session = Session::new(state.clone());
    let mut first = PlannerAgent::with_config(
        1,
        PlannerConfig {
            plans_per_turn: 4,
            ..first
        },
    );
    let mut second = PlannerAgent::with_config(
        2,
        PlannerConfig {
            plans_per_turn: 4,
            ..PlannerConfig::V8_MOVE
        },
    );
    let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
    let mut entropy = Rng::from_seed(5);
    // The node budget of the measurements, so that it does not limit the
    // reply check of planner-v8-move.
    let limits = Limits {
        days,
        nodes: NodeBudget::TWO_HUNDRED_FIFTY_SIX,
        ..Limits::DEFAULT
    };
    let record =
        play(state, &mut session, &mut agents, &mut entropy, limits).expect("the game runs");
    let invalid = record.refusals + record.preflight_rejections + record.unrealizable_plays;
    (
        record.commands,
        session.state().clone(),
        first.stats().clone(),
        invalid,
    )
}

/// planner-v8-move with every switch of the contest of decisive captures, on
/// its greedy policy with the two greedy switches. The contest tests compare
/// it with planner-v8-move.
const V8_MOVE_CONTEST: PlannerConfig = PlannerConfig {
    identifier: "planner-v8-move-contest",
    baseline: crate::baseline::BaselineConfig {
        identifier: "greedy-v8-move-contest",
        weights: crate::agents::Weights {
            play_last_days: true,
            decisive_labs: true,
            ..crate::profile::V8_MOVE_GREEDY_CONFIG.weights
        },
        ..crate::profile::V8_MOVE_GREEDY_CONFIG
    },
    fog_repair: true,
    last_days: true,
    contest: true,
    march_guard: true,
    run: true,
    ..PlannerConfig::V8_MOVE
};

/// [`V8_MOVE_CONTEST`] with the rollout check of three turns, on the first
/// move model.
const V8_MOVE_COMBO: PlannerConfig = PlannerConfig {
    identifier: "planner-v8-move-combo",
    rollout: Some(RolloutConfig::THREE_TURNS),
    ..V8_MOVE_CONTEST
};

/// A board with no headquarters, our only lab on (2, 2), and an enemy
/// infantry next to it. The enemy turn is active, as the reply estimate
/// reads it.
fn lab_board(points: u8) -> (State, PlayerIdx) {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(5);
    let lab = Pos::new(2, 2);
    set_property(&mut state, lab, Terrain::Lab, TileOwner::Owned(ours));
    state.board.tile_mut(lab).capture_points = Some(points);
    set_property(
        &mut state,
        Pos::new(7, 7),
        Terrain::Lab,
        TileOwner::Owned(theirs),
    );
    state.units.push(board_unit(
        1,
        UnitKind::Infantry,
        theirs,
        Location::Board {
            position: Pos::new(2, 3),
        },
    ));
    state.next_unit_id = Some(2);
    state.turn.active_player = state.player(theirs).id().clone();
    (state, ours)
}

fn contest_options(contest: bool) -> reply::ReplyOptions {
    reply::ReplyOptions {
        commander_effects: true,
        march: true,
        contest,
        march_guard: false,
    }
}

/// On a map with no headquarters, our last lab is our headquarters for the
/// contest estimate: a capture that completes loses the match, and one that
/// starts and completes with the next capture costs at least the two-turn
/// share. Without the switch, the lab is a small property.
#[test]
fn the_contest_estimate_reads_the_last_lab_as_a_headquarters() {
    let values = PropertyValues::STANDARD;
    let (state, ours) = lab_board(10);
    let session = Session::new(state);
    let with = reply::estimate(&session, ours, values, contest_options(true));
    let without = reply::estimate(&session, ours, values, contest_options(false));
    assert!(with.headquarters_lost);
    assert!(with.property_loss >= values.headquarters);
    assert!(!without.headquarters_lost);
    assert!(without.property_loss < 20_000.0);

    let (state, ours) = lab_board(20);
    let session = Session::new(state);
    let with = reply::estimate(&session, ours, values, contest_options(true));
    let without = reply::estimate(&session, ours, values, contest_options(false));
    assert!(!with.headquarters_lost);
    assert!(with.property_loss >= contest::TWO_TURN_SHARE * values.headquarters);
    assert!(without.property_loss < 10_000.0);
}

/// A blocker on our headquarters that the enemy can destroy does not hold:
/// the contest estimate counts the capture behind it.
#[test]
fn a_blocker_that_enemy_fire_destroys_does_not_hold() {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(5);
    let hq = Pos::new(2, 2);
    set_property(&mut state, hq, Terrain::Hq, TileOwner::Owned(ours));
    state.board.tile_mut(hq).capture_points = Some(10);
    let mut blocker = board_unit(
        1,
        UnitKind::Infantry,
        ours,
        Location::Board { position: hq },
    );
    blocker.hp = 10;
    state.units.push(blocker);
    state.units.push(board_unit(
        2,
        UnitKind::Tank,
        theirs,
        Location::Board {
            position: Pos::new(3, 2),
        },
    ));
    state.units.push(board_unit(
        3,
        UnitKind::Infantry,
        theirs,
        Location::Board {
            position: Pos::new(2, 3),
        },
    ));
    state.next_unit_id = Some(4);
    state.turn.active_player = state.player(theirs).id().clone();
    let session = Session::new(state);
    let values = PropertyValues::STANDARD;
    let with = reply::estimate(&session, ours, values, contest_options(true));
    let without = reply::estimate(&session, ours, values, contest_options(false));
    assert_eq!(with.destroyed, vec![UnitId::new(1)]);
    assert!(with.headquarters_lost);
    assert!(!without.headquarters_lost);
}

/// A board with our headquarters at (2, 2), our infantry with `blocker_hp`
/// on it, and an enemy unit of each kind on each position of `enemies`, in
/// that order in the unit store. The enemy turn is active, and one full
/// enemy infantry completes the capture.
fn blocked_headquarters(
    blocker_hp: u8,
    enemies: &[(awvm::ruleset::UnitKind, awvm::semantic::Pos)],
) -> (State, PlayerIdx) {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(5);
    let hq = Pos::new(2, 2);
    set_property(&mut state, hq, Terrain::Hq, TileOwner::Owned(ours));
    state.board.tile_mut(hq).capture_points = Some(10);
    let mut blocker = board_unit(
        1,
        UnitKind::Infantry,
        ours,
        Location::Board { position: hq },
    );
    blocker.hp = blocker_hp;
    state.units.push(blocker);
    state.next_unit_id = Some(2);
    for (kind, position) in enemies {
        add_unit(&mut state, *kind, theirs, *position);
    }
    state.turn.active_player = state.player(theirs).id().clone();
    (state, ours)
}

/// Whether the contest estimate of a board of [`blocked_headquarters`] loses
/// the headquarters. Focused fire must destroy the blocker.
fn blocked_headquarters_lost(state: State, ours: PlayerIdx) -> bool {
    let estimate = reply::estimate(
        &Session::new(state),
        ours,
        PropertyValues::STANDARD,
        contest_options(true),
    );
    assert_eq!(estimate.destroyed, vec![UnitId::new(1)]);
    estimate.headquarters_lost
}

/// An enemy unit that attacks our blocker has ended its action, so it
/// cannot also capture the property that the blocker held. Another enemy
/// capturer still can.
#[test]
fn the_units_that_destroy_a_blocker_do_not_capture_behind_it() {
    use awvm::ruleset::UnitKind::Infantry;
    use awvm::semantic::Pos;
    let [a, b, c] = [Pos::new(2, 3), Pos::new(3, 2), Pos::new(1, 2)].map(|at| (Infantry, at));
    // One infantry destroys the blocker of one health.
    let (state, ours) = blocked_headquarters(10, &[a]);
    assert!(!blocked_headquarters_lost(state, ours));
    // It takes two infantry to destroy the blocker of six health.
    let (state, ours) = blocked_headquarters(60, &[a]);
    let estimate = reply::estimate(
        &Session::new(state),
        ours,
        PropertyValues::STANDARD,
        contest_options(true),
    );
    assert!(estimate.destroyed.is_empty());
    let (state, ours) = blocked_headquarters(60, &[a, b]);
    assert!(!blocked_headquarters_lost(state, ours));
    // A third infantry is left to capture.
    let (state, ours) = blocked_headquarters(60, &[a, b, c]);
    assert!(blocked_headquarters_lost(state, ours));
}

/// The enemy units that cannot capture attack our blocker first: a tank
/// that destroys it alone, or two tanks that destroy it together, leave the
/// enemy infantry free to capture, in any order of the enemy units.
#[test]
fn a_blocker_that_non_capturers_destroy_leaves_the_capturer_free() {
    use awvm::ruleset::UnitKind::{Infantry, Tank};
    use awvm::semantic::Pos;
    let infantry = (Infantry, Pos::new(2, 3));
    let tank = (Tank, Pos::new(3, 2));
    for enemies in [[infantry, tank], [tank, infantry]] {
        let (state, ours) = blocked_headquarters(10, &enemies);
        assert!(blocked_headquarters_lost(state, ours), "{enemies:?}");
    }
    // One tank does not destroy the blocker of seven health; two do.
    let second = (Tank, Pos::new(1, 2));
    for enemies in [[tank, second, infantry], [infantry, tank, second]] {
        let (state, ours) = blocked_headquarters(70, &enemies);
        assert!(blocked_headquarters_lost(state, ours), "{enemies:?}");
    }
}

/// Our blocker of seven health on the headquarters, an enemy tank, mech and
/// infantry next to it, and our artillery that only the tank reaches. Focused
/// fire sends the tank to the artillery and the mech and infantry to the
/// blocker, but the enemy can destroy the blocker with the tank and one
/// capturer and capture with the other.
#[test]
fn a_blocker_that_a_non_capturer_and_one_capturer_destroy_leaves_a_capturer_free() {
    use awvm::ruleset::UnitKind::{Artillery, Infantry, Mech, Tank};
    use awvm::semantic::Pos;
    let (mut state, ours) = blocked_headquarters(
        70,
        &[
            (Tank, Pos::new(3, 2)),
            (Mech, Pos::new(2, 3)),
            (Infantry, Pos::new(1, 2)),
        ],
    );
    let artillery = add_unit(&mut state, Artillery, ours, Pos::new(8, 2));
    let estimate = reply::estimate(
        &Session::new(state),
        ours,
        PropertyValues::STANDARD,
        contest_options(true),
    );
    assert!(estimate.exposed.contains(&artillery));
    assert_eq!(estimate.destroyed, vec![UnitId::new(1)]);
    assert!(estimate.headquarters_lost);
}

/// Our blocker of six health, an enemy tank of seven health that does a
/// little less damage to it than an enemy infantry, and two enemy infantry,
/// none of which destroys it alone. The tank and either infantry destroy
/// it, so the other infantry captures, in every order of the enemy units.
#[test]
fn a_tank_and_one_infantry_destroy_a_blocker_for_the_other_infantry() {
    use awvm::ruleset::UnitKind::{Infantry, Tank};
    use awvm::semantic::Pos;
    let tank = (Tank, Pos::new(3, 2));
    let infantry = [(Infantry, Pos::new(2, 3)), (Infantry, Pos::new(1, 2))];
    for enemies in [
        [tank, infantry[0], infantry[1]],
        [infantry[0], tank, infantry[1]],
        [infantry[0], infantry[1], tank],
    ] {
        let (mut state, ours) = blocked_headquarters(60, &enemies);
        let tank_id = state
            .units
            .iter()
            .find(|unit| unit.kind == Tank)
            .map(|unit| unit.id)
            .unwrap();
        state.units.get_mut(tank_id).unwrap().hp = 70;
        assert!(blocked_headquarters_lost(state, ours), "{enemies:?}");
    }
}

/// Our blocker of one health, an enemy mech next to the headquarters, and an
/// enemy infantry that can attack the blocker but cannot reach the
/// headquarters. The infantry destroys the blocker and the mech, which does
/// more damage, captures, in either order of the units.
///
/// Spending the capturer that does the most damage fails both orders.
#[test]
fn a_weaker_capturer_that_cannot_reach_the_property_destroys_the_blocker() {
    use awvm::ruleset::UnitKind::{Infantry, Mech};
    use awvm::semantic::Pos;
    let mech = (Mech, Pos::new(2, 3));
    let infantry = (Infantry, Pos::new(6, 2));
    for enemies in [[mech, infantry], [infantry, mech]] {
        let (state, ours) = blocked_headquarters(10, &enemies);
        assert!(blocked_headquarters_lost(state, ours), "{enemies:?}");
    }
}

/// Our blocker of one health, an enemy infantry next to the headquarters,
/// and an enemy mech that can attack the blocker but cannot reach the
/// headquarters. The mech destroys the blocker and the infantry captures, in
/// either order of the units.
///
/// Spending the capturers in the order of the units fails the order with
/// the infantry first.
#[test]
fn a_later_capturer_that_cannot_reach_the_property_destroys_the_blocker() {
    use awvm::ruleset::UnitKind::{Infantry, Mech};
    use awvm::semantic::Pos;
    let infantry = (Infantry, Pos::new(2, 3));
    let mech = (Mech, Pos::new(5, 2));
    for enemies in [[infantry, mech], [mech, infantry]] {
        let (state, ours) = blocked_headquarters(10, &enemies);
        assert!(blocked_headquarters_lost(state, ours), "{enemies:?}");
    }
}

/// Our blocker of five health, an enemy mech next to the headquarters that
/// destroys it, and an enemy infantry that can attack it but does not
/// destroy it and cannot reach the headquarters. The only unit that can
/// destroy the blocker is the only one that can capture, so the blocker
/// holds in either order of the units.
///
/// Letting every enemy capturer capture behind a destroyed blocker fails
/// this test.
#[test]
fn a_blocker_that_only_the_capturer_destroys_holds() {
    use awvm::ruleset::UnitKind::{Infantry, Mech};
    use awvm::semantic::Pos;
    let mech = (Mech, Pos::new(2, 3));
    let infantry = (Infantry, Pos::new(6, 2));
    for enemies in [[mech, infantry], [infantry, mech]] {
        let (state, ours) = blocked_headquarters(50, &enemies);
        assert!(!blocked_headquarters_lost(state, ours), "{enemies:?}");
    }
}

/// With the march guard and no contest switch, an enemy Sami infantry that
/// destroys our blocker on the headquarters has ended its action and does
/// not take the headquarters with Victory March; another Sami infantry in
/// reach of the power does. Without the guard, the blocker holds.
#[test]
fn the_march_guard_spends_the_attackers_of_a_blocker() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let guard = reply::ReplyOptions {
        commander_effects: true,
        march: true,
        contest: false,
        march_guard: true,
    };
    let unguarded = reply::ReplyOptions {
        march_guard: false,
        ..guard
    };
    for far in [false, true] {
        let (mut state, ours, theirs) = march_board(CommanderKind::Andy, CommanderKind::Sami);
        let blocker = add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(0, 0));
        state.units.get_mut(blocker).unwrap().hp = 10;
        add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(1, 0));
        if far {
            add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(5, 0));
        }
        charge_power(&mut state, theirs, PowerLevel::Scop);
        state.turn.active_player = state.player(theirs).id().clone();
        let session = Session::new(state);
        let values = PropertyValues::STANDARD;
        let estimate = reply::estimate(&session, ours, values, guard);
        assert_eq!(estimate.destroyed, vec![blocker]);
        assert_eq!(estimate.headquarters_lost, far, "far {far}");
        let estimate = reply::estimate(&session, ours, values, unguarded);
        assert_eq!(estimate.destroyed, vec![blocker]);
        assert!(!estimate.headquarters_lost, "far {far}");
    }
}

/// With the march guard and no contest switch, an enemy tank destroys our
/// blocker on the headquarters, so the enemy Sami infantry next to it takes
/// the headquarters with Victory March. Focused fire gives the blocker to
/// the infantry, the first of the tied attackers in the order of the units,
/// so spending the attackers that focused fire chose fails this test.
#[test]
fn the_march_guard_frees_a_capturer_when_a_tank_destroys_the_blocker() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let guard = reply::ReplyOptions {
        commander_effects: true,
        march: true,
        contest: false,
        march_guard: true,
    };
    let (mut state, ours, theirs) = march_board(CommanderKind::Andy, CommanderKind::Sami);
    let blocker = add_unit(&mut state, UnitKind::Infantry, ours, Pos::new(0, 0));
    state.units.get_mut(blocker).unwrap().hp = 10;
    add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(1, 0));
    add_unit(&mut state, UnitKind::Tank, theirs, Pos::new(0, 3));
    charge_power(&mut state, theirs, PowerLevel::Scop);
    state.turn.active_player = state.player(theirs).id().clone();
    let session = Session::new(state);
    let values = PropertyValues::STANDARD;
    let estimate = reply::estimate(&session, ours, values, guard);
    assert_eq!(estimate.destroyed, vec![blocker]);
    assert!(estimate.headquarters_lost);
    let unguarded = reply::ReplyOptions {
        march_guard: false,
        ..guard
    };
    let estimate = reply::estimate(&session, ours, values, unguarded);
    assert!(!estimate.headquarters_lost);
}

/// At the start of our turn, an enemy capturer that completes the capture of
/// our headquarters next turn is the whole headquarters value when no unit
/// of ours can attack it, and nothing when our attacks stop it.
#[test]
fn the_danger_reads_whether_our_attacks_stop_the_capture() {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(5);
    let hq = Pos::new(2, 2);
    set_property(&mut state, hq, Terrain::Hq, TileOwner::Owned(ours));
    state.board.tile_mut(hq).capture_points = Some(10);
    state.units.push(board_unit(
        1,
        UnitKind::Infantry,
        theirs,
        Location::Board { position: hq },
    ));
    state.next_unit_id = Some(2);
    let values = PropertyValues::STANDARD;
    let alone = Session::new(state.clone());
    assert_eq!(contest::danger(&alone, ours, values), values.headquarters);
    state.units.push(board_unit(
        2,
        UnitKind::Tank,
        ours,
        Location::Board {
            position: Pos::new(2, 5),
        },
    ));
    state.units.push(board_unit(
        3,
        UnitKind::Tank,
        ours,
        Location::Board {
            position: Pos::new(5, 2),
        },
    ));
    state.next_unit_id = Some(4);
    let answered = Session::new(state);
    assert_eq!(contest::danger(&answered, ours, values), 0.0);
    // The danger is only read in our turn.
    assert_eq!(contest::danger(&alone, theirs, values), 0.0);
}

/// The fog repair fills in the capture points that a fog view hides, and
/// leaves a position without fog alone.
#[test]
fn the_fog_repair_fills_in_hidden_capture_points() {
    use awvm::ruleset::Terrain;
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, _, _) = empty_board(5);
    set_property(
        &mut state,
        Pos::new(4, 4),
        Terrain::City,
        TileOwner::Neutral,
    );
    state.board.tile_mut(Pos::new(4, 4)).capture_points = None;
    let mut clear = Session::new(state.clone());
    repair_fog_properties(&mut clear);
    assert_eq!(clear.state(), &state);
    state.settings.fog = true;
    let mut fog = Session::new(state.clone());
    repair_fog_properties(&mut fog);
    assert_eq!(
        fog.state().board.tile(Pos::new(4, 4)).capture_points,
        Some(awvm::semantic::CAPTURE_REQUIRED_POINTS)
    );
    assert_eq!(fog.state().board.tile(Pos::new(0, 0)).capture_points, None);
}

/// On the day before the day limit, with funds to save, the greedy policy of
/// planner-v8-move ends its turn at once, and the policy that plays the last
/// days does not.
#[test]
fn the_last_days_policy_keeps_playing() {
    let mut state = arena(false, 3);
    state.turn.day = 34;
    state.settings.day_limit = Some(35);
    let seat = state.players.seat(&state.turn.active_player).unwrap();
    state.player_mut(seat).funds = 20_000;
    let session = Session::new(state);
    let first = |config: crate::baseline::BaselineConfig| {
        let mut greedy = config.build_greedy(7);
        greedy.order_in_session(&session).map(|order| order.kind())
    };
    assert_eq!(
        first(crate::profile::V8_MOVE_GREEDY_CONFIG),
        Some(OrderKind::EndTurn)
    );
    let last_days = crate::baseline::BaselineConfig {
        weights: crate::agents::Weights {
            play_last_days: true,
            ..crate::profile::V8_MOVE_GREEDY_CONFIG.weights
        },
        ..crate::profile::V8_MOVE_GREEDY_CONFIG
    };
    let kind = first(last_days);
    assert!(
        kind.is_some_and(|kind| kind != OrderKind::EndTurn),
        "{kind:?}"
    );
}

/// A rollout of one enemy turn with no opening plays, on the configuration
/// with every contest switch, is the contest reply check: the game is the
/// same, with and without fog. So the rollout keeps the contest terms of
/// that check, and its handling of the last days.
#[test]
fn a_one_turn_rollout_plays_as_the_contest_reply_check() {
    let control = PlannerConfig {
        rollout: Some(RolloutConfig {
            turns: 1,
            top: V8_MOVE_CONTEST.hard_reply_top,
            openings: false,
        }),
        ..V8_MOVE_CONTEST
    };
    for fog in [false, true] {
        let (commands, state, stats, invalid) = rollout_game(control, fog, 12);
        let (expected, expected_state, expected_stats, _) = rollout_game(V8_MOVE_CONTEST, fog, 12);
        assert_eq!(invalid, 0, "fog {fog}");
        assert!(stats.rollout_checks > 0, "fog {fog}");
        assert_eq!(commands, expected, "fog {fog}");
        assert_eq!(state, expected_state, "fog {fog}");
        assert_eq!(stats.plans, expected_stats.plans, "fog {fog}");
        assert_eq!(stats.chose_contest, expected_stats.chose_contest);
    }
}

/// Our headquarters on (2, 2) with an enemy infantry next to it, and our
/// only unit an APC far away: the enemy starts the capture in its next
/// turn, and no unit of ours can attack it after that.
fn threat_board() -> (State, PlayerIdx) {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let (mut state, ours, theirs) = empty_board(5);
    let dimensions = state.board.dimensions();
    let (width, height) = (dimensions.width(), dimensions.height());
    set_property(
        &mut state,
        Pos::new(2, 2),
        Terrain::Hq,
        TileOwner::Owned(ours),
    );
    set_property(
        &mut state,
        Pos::new(width - 1, height - 1),
        Terrain::Hq,
        TileOwner::Owned(theirs),
    );
    state.next_unit_id = Some(1);
    add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(2, 3));
    add_unit(&mut state, UnitKind::Apc, ours, Pos::new(width - 1, 0));
    (state, ours)
}

/// The rollout values of the contest switches keep the contest terms: the
/// value after the first enemy turn subtracts the capture of our
/// headquarters that our attacks cannot stop, as the contest reply check
/// does, and a rollout of three turns plays the capture out.
#[test]
fn the_rollout_values_keep_the_contest_terms() {
    let (state, ours) = threat_board();
    let rolled = |config: PlannerConfig, turns: u8| {
        let mut evaluator = Evaluator::new(config.eval_weights);
        let mut replay = config.replay_score.map(ReplayReader::new);
        let mut planner = probe_planner(&config, &mut evaluator, replay.as_mut(), ours);
        let mut session = Session::new(state.clone());
        let line = planner
            .line(&mut session, Generator::Seed, &[])
            .expect("the seed line");
        let rollout = RolloutConfig {
            turns,
            ..RolloutConfig::THREE_TURNS
        };
        let value = planner
            .rolled_value(&mut session, &line, rollout)
            .expect("the rollout");
        assert_eq!(session.state(), &state, "the session is back at its start");
        value
    };
    let plain = PlannerConfig {
        contest: false,
        run: false,
        ..V8_MOVE_COMBO
    };
    let config = V8_MOVE_COMBO;
    let headquarters = config.reply_weight * config.property_values.headquarters;
    let with = rolled(config, 1);
    let without = rolled(plain, 1);
    assert!(
        (without - with - headquarters).abs() < 1e-6,
        "{without} - {with} is the headquarters value {headquarters}"
    );
    let end = rolled(config, 3);
    assert!(end < with, "the capture completes: {end} < {with}");
}

/// A planner whose greedy policy reads the turn so far keeps an order in its
/// log only when the host reports it accepted ([`Agent::refresh`]). The
/// server asks again after a refused command without [`Agent::reject`]; the
/// refused order must not join the log.
#[test]
fn a_refused_order_does_not_join_the_turn_so_far() {
    let config = move2_config(true);
    let mut agents = [
        PlannerAgent::with_config(1, config),
        PlannerAgent::with_config(2, config),
    ];
    let mut session = Session::new(arena(false, 3));
    let mut entropy = Rng::from_seed(5);
    let budget = NodeBudget::new(16).expect("a budget");
    let mut log = TurnLog::new();
    let mut turn = None;
    let (mut accepted, mut refused) = (0, 0);
    for _ in 0..2_000 {
        let state = session.state().clone();
        if !matches!(state.match_state, Match::Active { .. }) || state.turn.day > 5 {
            break;
        }
        let player = state.turn.active_player.clone();
        if turn.as_ref() != Some(&(player.clone(), state.turn.day)) {
            turn = Some((player.clone(), state.turn.day));
            log.clear();
        }
        let seat = state.players.seat(&player).expect("seat").get();
        let view = awvm::semantic::observe(&awvm::semantic::AwbwVisibility, &state, &player)
            .expect("observe");
        let agent = &mut agents[seat];
        let play = agent.act(&view, budget);
        assert_eq!(
            agent.played, log,
            "the turn so far has only accepted orders"
        );
        let command = match play {
            Some(play) => {
                let entry = LogEntry::of_play(&state, &play);
                if entry.is_some() && (accepted + refused) % 5 == 2 {
                    refused += 1;
                    continue;
                }
                if let Some(entry) = entry {
                    log.push(entry);
                    accepted += 1;
                }
                play.command(&session).expect("command")
            }
            None => awvm::transition::Command::EndTurn {
                player: player.clone(),
            },
        };
        let order = session.resolve(&command).expect("legal");
        session
            .apply(order, &mut entropy, &mut ())
            .expect("applies");
        let after = session.state();
        if matches!(after.match_state, Match::Active { .. }) && after.turn.active_player == player {
            let view = awvm::semantic::observe(&awvm::semantic::AwbwVisibility, after, &player)
                .expect("observe");
            agents[seat].refresh(&view);
        }
    }
    assert!(
        accepted > 10 && refused > 2,
        "{accepted} accepted, {refused} refused"
    );
}

/// planner-v8 with the tree move model in its greedy policy, with the
/// next-unit model when `order`.
fn move2_config(order: bool) -> PlannerConfig {
    PlannerConfig {
        identifier: "planner-v8-move2",
        baseline: crate::baseline::BaselineConfig {
            identifier: "greedy-v8-move2",
            weights: crate::agents::Weights {
                move2: true,
                move2_order: order,
                ..crate::profile::V8_GREEDY_CONFIG.weights
            },
            ..crate::profile::V8_GREEDY_CONFIG
        },
        ..PlannerConfig::V8
    }
}

/// [`move2_config`] with every switch of the contest of decisive captures,
/// the two greedy switches and the rollout check of three turns.
fn move2_combo(order: bool) -> PlannerConfig {
    let move2 = move2_config(order);
    PlannerConfig {
        identifier: "planner-v8-move2-combo",
        baseline: crate::baseline::BaselineConfig {
            identifier: "greedy-v8-move2-combo",
            weights: crate::agents::Weights {
                play_last_days: true,
                decisive_labs: true,
                ..move2.baseline.weights
            },
            ..move2.baseline
        },
        fog_repair: true,
        last_days: true,
        contest: true,
        march_guard: true,
        run: true,
        rollout: Some(RolloutConfig::THREE_TURNS),
        ..move2
    }
}

/// The command count and a digest of a game of `config` against itself on a
/// small map, with a short day limit and `nodes` for each planning call. The
/// digest covers the final state and every accepted command of both seats in
/// order, so two games that reach the same end by different moves differ. The
/// state is digested as it serializes rather than as `Debug` prints it, because
/// `Debug` prints the unit index in its hash map's iteration order, which may
/// differ between targets.
fn golden_game(config: PlannerConfig, fog: bool, nodes: NodeBudget) -> (u64, String) {
    let state = arena(fog, 3);
    let mut session = Session::new(state.clone());
    let mut first = PlannerAgent::with_config(1, config);
    let mut second = PlannerAgent::with_config(2, config);
    let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
    let mut entropy = Rng::from_seed(5);
    let limits = Limits {
        days: 8,
        nodes,
        ..Limits::DEFAULT
    };
    let mut commands = Vec::new();
    let record = play_observed(
        state,
        &mut session,
        &mut agents,
        &mut entropy,
        limits,
        |_, command| commands.extend(command.cloned()),
    )
    .expect("the game runs");
    assert_eq!(record.commands, commands.len() as u64);
    let digest = commands.iter().fold(
        crate::fingerprint::fnv1a(&serde_json::to_vec(session.state()).expect("states serialize")),
        next_command_fingerprint,
    );
    (record.commands, format!("{digest:016x}"))
}

/// The planners of the seated profiles play the games pinned here, with and
/// without fog: planner-v9 at the node budget of [`crate::profile::HARD`],
/// and planner-v8-move, the planner of [`crate::profile::MEDIUM`], at 16
/// nodes for each planning call rather than its profile's 256. A change in
/// the play of either changes its games. Change a value only for a change of
/// play that is meant; a failure prints every game's new values.
#[test]
fn the_seated_planners_play_the_pinned_games() {
    let hard = crate::profile::HARD.node_budget();
    let pins = [
        (
            PlannerConfig::V8_MOVE,
            NodeBudget::SIXTEEN,
            false,
            108,
            "d05733fe17350e74",
        ),
        (
            PlannerConfig::V8_MOVE,
            NodeBudget::SIXTEEN,
            true,
            117,
            "e8187b1f90baefdf",
        ),
        (PlannerConfig::V9, hard, false, 176, "e878a9ab52f1e805"),
        (PlannerConfig::V9, hard, true, 152, "96f426f9c5ccbb66"),
    ];
    let actual = pins.map(|(config, nodes, fog, _, _)| {
        let (commands, digest) = golden_game(config, fog, nodes);
        (config.identifier, fog, commands, digest)
    });
    let expected = pins.map(|(config, _, fog, commands, digest)| {
        (config.identifier, fog, commands, digest.to_owned())
    });
    assert_eq!(actual, expected);
}

/// The counters of each seat after a game from `state` between the planners
/// `configs`, with mean luck, to the end of day `days`, and the number of
/// plays that the host refused or could not write as a command.
fn mean_luck_game(
    state: State,
    configs: [PlannerConfig; 2],
    seed: u64,
    days: u32,
) -> ([PlannerStats; 2], u64) {
    let mut session = Session::new(state.clone());
    let mut first = PlannerAgent::with_config(seed, configs[0]);
    let mut second = PlannerAgent::with_config(seed + 1, configs[1]);
    let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
    let limits = Limits {
        days,
        nodes: crate::profile::HARD.node_budget(),
        ..Limits::DEFAULT
    };
    let record =
        play(state, &mut session, &mut agents, &mut MeanLuck, limits).expect("the game runs");
    let invalid = record.refusals + record.preflight_rejections;
    ([first.stats().clone(), second.stats().clone()], invalid)
}

/// The first day of the map with this AWBW identifier, without fog.
fn map_start(id: u32) -> State {
    let path = format!("{}/../../assets/maps/{id}.json", env!("CARGO_MANIFEST_DIR"));
    let map = awbrn_map::AwbwMap::parse_json(&std::fs::read(path).unwrap()).unwrap();
    let seats = map.slot_factions(2);
    let map = awbrn_map::AwbrnMap::from_map(&map);
    crate::board::try_state_from_map(map, &[seats[0], seats[1]], false, 1).unwrap()
}

/// Without fog and with mean luck, the engine plays what the planner
/// simulates, up to the enemy health that the planner is not shown. In games of planner-v9 against itself and against
/// planner-v8-move, from the first day of three maps and from each position
/// of a played game, the host refuses no play, each decision has a plan, no
/// rollout fails, and each position that a plan predicts is the position that
/// the agent then observes, with the two known exceptions below.
///
/// The planner takes each enemy unit to be at the top of the bar it is shown
/// in. A strike on a unit lower in its bar can leave it a bar lower, or
/// destroy it, or draw a weaker counter, and then the agent plans again.
///
/// The projection can rename units. [`position::matches`] refuses to rename
/// units when any unit is loaded in a transport, so a plan whose projection
/// renamed units while a unit was loaded also counts mismatches.
/// The last column pins the mismatches of each seat.
#[test]
fn the_planners_predict_their_games_with_mean_luck() {
    let (v9, medium) = (PlannerConfig::V9, PlannerConfig::V8_MOVE);
    let mut games = vec![
        (arena(false, 3), [v9, v9], 1, 10, [1, 2]),
        (arena(false, 3), [v9, medium], 3, 10, [0, 0]),
        (arena(false, 3), [medium, v9], 5, 10, [0, 1]),
        (map_start(159_501), [v9, v9], 7, 10, [6, 2]),
        (map_start(126_428), [medium, v9], 9, 10, [4, 2]),
    ];
    let mismatches = [[0, 1], [0, 0], [0, 2], [3, 1], [3, 3], [2, 3]];
    for (index, (day, mismatches)) in (6..=11).zip(mismatches).enumerate() {
        let pair = if index % 2 == 0 {
            [v9, v9]
        } else {
            [v9, medium]
        };
        let state = replay_fixture(&format!("amber-valley-day{day:02}"));
        games.push((state, pair, 11 + 2 * index as u64, day + 2, mismatches));
    }
    // Each game reads as its day, its seed, the invalid plays, and for each
    // seat whether it planned, its mismatches, refusals, fallbacks and failed
    // rollouts. The whole table is compared, so a failure prints every game.
    let expected = games
        .iter()
        .map(|(state, _, seed, _, mismatches)| {
            (
                state.turn.day,
                *seed,
                0,
                mismatches.map(|count| (true, count, 0, 0, 0)),
            )
        })
        .collect::<Vec<_>>();
    let actual = games
        .into_iter()
        .map(|(state, configs, seed, days, _)| {
            let day = state.turn.day;
            let (stats, invalid) = mean_luck_game(state, configs, seed, days);
            let seats = stats.map(|stats| {
                (
                    stats.plans > 0,
                    stats.mismatches,
                    stats.rejections,
                    stats.fallbacks,
                    stats.rollout_failed,
                )
            });
            (day, seed, invalid, seats)
        })
        .collect::<Vec<_>>();
    assert_eq!(actual, expected);
}

/// The planners on the tree move model with the contest switches and the
/// rollout check play legal games, with and without fog and with and
/// without the next-unit model, and the same game twice. Debug builds check
/// the turn so far at each greedy decision of an own line (the orders played
/// in the turn, then the opening, contest and other prefix plays of the
/// line, then the greedy orders); the planner statistics show that lines,
/// replies and rollout turns ran. Each game is its own test, so that they
/// run at the same time.
fn check_move2_game(config: PlannerConfig, fog: bool) {
    let (commands, state, stats, invalid) = rollout_game(config, fog, 12);
    assert_eq!(invalid, 0);
    assert!(stats.candidates > 0, "lines");
    if config.rollout.is_some() {
        assert!(stats.rollout_checks > 0, "rollouts");
        assert_eq!(stats.rollout_failed, 0);
    } else {
        assert!(stats.evaluations > stats.candidates, "replies");
    }
    let (again, again_state, again_stats, _) = rollout_game(config, fog, 12);
    assert_eq!(commands, again, "the game repeats");
    assert_eq!(state, again_state);
    assert_eq!(stats, again_stats);
}

fn move2_replies() -> PlannerConfig {
    PlannerConfig {
        rollout: None,
        ..move2_combo(true)
    }
}

#[test]
fn the_move2_planner_plays_replies() {
    check_move2_game(move2_replies(), false);
}

#[test]
fn the_move2_planner_plays_replies_in_fog() {
    check_move2_game(move2_replies(), true);
}

#[test]
fn the_move2_planner_with_the_unit_model_plays_rollouts() {
    check_move2_game(move2_combo(true), false);
}

#[test]
fn the_move2_planner_with_the_unit_model_plays_rollouts_in_fog() {
    check_move2_game(move2_combo(true), true);
}

#[test]
fn the_move2_planner_without_the_unit_model_plays_rollouts() {
    check_move2_game(move2_combo(false), false);
}

#[test]
fn the_move2_planner_without_the_unit_model_plays_rollouts_in_fog() {
    check_move2_game(move2_combo(false), true);
}

/// With the margin of the march guard, [`march::powered_captures_with`] reads
/// an enemy decisive power whose meter lacks at most one eighth of its cost,
/// to the meter point; a meter that lacks more reads as no power, as does
/// any meter short of the cost without the margin.
#[test]
fn the_march_guard_reads_a_power_that_lacks_one_eighth() {
    use awvm::commander::PowerLevel;
    use awvm::ruleset::{CommanderKind, UnitKind};
    use awvm::semantic::Pos;
    let (mut state, ours, theirs) = march_board(CommanderKind::Andy, CommanderKind::Sami);
    add_unit(&mut state, UnitKind::Infantry, theirs, Pos::new(5, 0));
    charge_power(&mut state, theirs, PowerLevel::Scop);
    state.turn.active_player = state.player(theirs).id().clone();
    let full = march::powered_captures_with(&state, ours, 0.0);
    assert!(!full.is_empty(), "a full meter takes the headquarters");
    let cost = state.player(theirs).commanders[0].power_charge;
    // The lowest meter that lacks at most one eighth of the cost.
    let edge = (cost as f64 * (1.0 - march::METER_MARGIN)).ceil() as u64;
    assert!(edge > 0 && edge < cost, "{edge} of {cost}");
    let charged = |state: &mut State, charge: u64| {
        state.player_mut(theirs).commanders[0].power_charge = charge;
    };
    charged(&mut state, cost - 1);
    assert!(march::powered_captures_with(&state, ours, 0.0).is_empty());
    assert_eq!(
        march::powered_captures_with(&state, ours, march::METER_MARGIN),
        full
    );
    charged(&mut state, edge);
    assert!(march::powered_captures_with(&state, ours, 0.0).is_empty());
    assert_eq!(
        march::powered_captures_with(&state, ours, march::METER_MARGIN),
        full,
        "a meter at {edge} of {cost}"
    );
    charged(&mut state, edge - 1);
    assert!(
        march::powered_captures_with(&state, ours, march::METER_MARGIN).is_empty(),
        "a meter at {} of {cost}",
        edge - 1
    );
}

/// Our turn, our headquarters on (2, 2). An enemy infantry next to it gets
/// an attack plan from our tank in reach; with the infantry two moves away,
/// our tank gets a plan that blocks the headquarters.
#[test]
fn the_contest_plays_attack_the_capturer_and_block_the_headquarters() {
    use awvm::ruleset::{Terrain, UnitKind};
    use awvm::semantic::{Pos, TileOwner};
    let board = |enemy: Pos| {
        let (mut state, ours, theirs) = empty_board(5);
        set_property(
            &mut state,
            Pos::new(2, 2),
            Terrain::Hq,
            TileOwner::Owned(ours),
        );
        set_property(
            &mut state,
            Pos::new(9, 9),
            Terrain::Hq,
            TileOwner::Owned(theirs),
        );
        state.next_unit_id = Some(1);
        add_unit(&mut state, UnitKind::Infantry, theirs, enemy);
        add_unit(&mut state, UnitKind::Tank, ours, Pos::new(4, 3));
        (Session::new(state), ours)
    };
    let hq = |session: &Session| {
        session
            .state()
            .board
            .dimensions()
            .cell_index(Pos::new(2, 2))
            .unwrap()
    };

    let (session, ours) = board(Pos::new(2, 3));
    let target = session
        .state()
        .board
        .dimensions()
        .cell_index(Pos::new(2, 3))
        .unwrap();
    let plays = contest::plays(&session, ours, &[]);
    assert!(
        plays
            .iter()
            .any(|play| play.kind() == OrderKind::Attack(target)),
        "{plays:?}"
    );

    let (session, ours) = board(Pos::new(2, 6));
    let plays = contest::plays(&session, ours, &[]);
    assert!(
        plays
            .iter()
            .any(|play| play.kind() == OrderKind::Wait && play.destination() == hq(&session)),
        "{plays:?}"
    );
}

/// On a map with labs and no headquarters, the greedy capture of a lab is
/// worth a headquarters with `decisive_labs`, and a property that pays
/// nothing without it.
#[test]
fn a_decisive_lab_capture_is_worth_a_headquarters() {
    let (state, ours) = lab_board(20);
    let theirs = state.players.seat(&state.turn.active_player).unwrap();
    assert_ne!(ours, theirs);
    let view = awvm::semantic::observe(
        &awvm::semantic::AwbwVisibility,
        &state,
        &state.turn.active_player,
    )
    .unwrap();
    let capture = |decisive_labs: bool| {
        let weights = crate::agents::Weights {
            decisive_labs,
            ..crate::profile::V8_GREEDY_CONFIG.weights
        };
        let mut greedy = crate::agents::GreedyAgent::with_generic_tactical_policy(1, weights);
        let scored = greedy.scored_orders(&view).expect("scores");
        scored
            .candidates()
            .iter()
            .filter(|candidate| candidate.order.kind() == OrderKind::Capture)
            .map(|candidate| candidate.score)
            .fold(f64::NEG_INFINITY, f64::max)
    };
    let (with, without) = (capture(true), capture(false));
    assert!(without.is_finite(), "the infantry can capture the lab");
    assert!(
        with > without + 10_000.0,
        "{with} with the switch, {without} without"
    );
}

/// planner-v9 is planner-v8 with the tree move model and the next-unit
/// model, the contest switches with the two greedy switches, and the
/// rollout check of three turns: the configuration that the tests above
/// play as `move2_combo(true)`, under its own names and with its work
/// thresholds.
#[test]
fn planner_v9_adds_only_its_parts() {
    let v9 = PlannerConfig::V9;
    let combo = move2_combo(true);
    assert_eq!(
        PlannerConfig {
            identifier: combo.identifier,
            turn_work: combo.turn_work,
            duel_turn_work: combo.duel_turn_work,
            baseline: crate::baseline::BaselineConfig {
                identifier: combo.baseline.identifier,
                ..v9.baseline
            },
            ..v9
        },
        combo
    );
    assert_eq!(
        v9.baseline,
        crate::baseline::BaselineConfig {
            identifier: v9.baseline.identifier,
            weights: crate::agents::Weights {
                play_last_days: true,
                decisive_labs: true,
                move2: true,
                move2_order: true,
                ..crate::profile::V8_GREEDY_CONFIG.weights
            },
            ..crate::profile::V8_GREEDY_CONFIG
        }
    );
    assert_eq!(v9.rollout, Some(RolloutConfig::THREE_TURNS));
}

/// A decision of a planning call that repeats an earlier one takes the
/// choice of the memo ([`DecisionMemo`]). Test builds score each such
/// position again and check that the decision selects the order of the memo
/// with the same tie draws. The planner-v9 games on the arena, with and
/// without fog, repeat decisions in each planning call.
#[test]
fn a_repeated_decision_takes_the_choice_of_its_first_decision() {
    for fog in [false, true] {
        let state = arena(fog, 3);
        let mut session = Session::new(state.clone());
        let mut first = PlannerAgent::with_config(1, PlannerConfig::V9);
        let mut second = PlannerAgent::with_config(2, PlannerConfig::V9);
        let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
        let mut entropy = Rng::from_seed(5);
        let limits = Limits {
            days: 8,
            nodes: NodeBudget::SIXTEEN,
            ..Limits::DEFAULT
        };
        play(state, &mut session, &mut agents, &mut entropy, limits).expect("the game runs");
        for planner in [&first, &second] {
            let checks = planner.rollout.as_ref().map_or(0, |hard| hard.memo_checks);
            assert!(checks > 0, "fog {fog}");
        }
    }
}

/// The held powers are part of a decision of the memo ([`DecisionMemo`]): a
/// rollout turn of the enemy holds the powers of its opening, and a reply
/// check those of the plan, in the same position. A decision that holds the
/// power the earlier one used is not answered by it.
#[test]
fn a_decision_with_another_power_hold_is_not_a_repeat() {
    let (state, ours) = swing_board(45);
    let session = Session::new(state);
    let mut hard = PlannerConfig::V9.baseline.build_greedy(1);
    hard.set_viewer(Some(ours));
    let mut memo = DecisionMemo::default();
    let used = hard
        .order_in_session_with(&session, &mut memo)
        .expect("an order");
    assert!(matches!(used.kind(), OrderKind::Power(_)), "{used:?}");
    hard.set_power_hold(Some(crate::power::PowerHold {
        seat: ours,
        cop: true,
        scop: true,
    }));
    let held = hard
        .order_in_session_with(&session, &mut memo)
        .expect("an order");
    assert!(!matches!(held.kind(), OrderKind::Power(_)), "{held:?}");
    assert_eq!(hard.memo_checks, 0);
}

/// Map 162795 with five seats, no units, and these team numbers.
fn five_seats(teams: [u8; 5]) -> (State, Vec<PlayerIdx>) {
    let path = format!(
        "{}/../../assets/maps/162795.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let map = awbrn_map::AwbwMap::parse_json(&std::fs::read(path).unwrap()).unwrap();
    let factions = map.slot_factions(5);
    let setup = awbrn_game::GameSetup {
        map: awbrn_map::AwbrnMap::from_map(&map),
        players: factions
            .iter()
            .zip(teams)
            .map(|(faction, team)| awbrn_game::PlayerSetup {
                faction: *faction,
                team: std::num::NonZeroU8::new(team),
                starting_funds: 0,
                co: awbrn_types::Co::Andy,
            })
            .collect(),
        fog_enabled: false,
        rng_seed: awbrn_game::MatchSeed::from_u64(1),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    };
    let mut state = awbrn_game::state_from_setup(&setup).unwrap();
    state.units.retain(|_| false);
    let seats = state.players.seats().map(|(seat, _)| seat).collect();
    (state, seats)
}

/// `state` at the start of the turn of `active`, with `units` on plains.
fn five_seat_session(
    mut state: State,
    active: PlayerIdx,
    units: &[(awvm::ruleset::UnitKind, PlayerIdx, awvm::semantic::Pos)],
) -> Session {
    for (index, (kind, owner, position)) in units.iter().enumerate() {
        let tile = state.board.tile_mut(*position);
        if tile.owner == awvm::semantic::TileOwner::NotOwnable {
            tile.terrain = awvm::ruleset::Terrain::Plain;
        }
        let id = u32::try_from(index).unwrap() + 1;
        state.units.push(board_unit(
            id,
            *kind,
            *owner,
            Location::Board {
                position: *position,
            },
        ));
    }
    state.next_unit_id = Some(u32::try_from(units.len()).unwrap() + 1);
    let player = state.player(active).id().clone();
    state.turn.position = state
        .turn
        .order
        .iter()
        .position(|id| *id == player)
        .unwrap();
    state.turn.active_player = player;
    Session::new(state)
}

fn round_options() -> reply::ReplyOptions {
    reply::ReplyOptions {
        commander_effects: true,
        march: false,
        contest: true,
        march_guard: false,
    }
}

/// No one tank destroys ours; three seats in turn do.
#[test]
fn the_round_estimate_reads_the_second_hostile_seat() {
    use awvm::ruleset::UnitKind::Tank;
    use awvm::semantic::Pos;
    let (state, seats) = five_seats([1, 2, 3, 4, 5]);
    let ours = seats[4];
    let session = five_seat_session(
        state,
        seats[0],
        &[
            (Tank, ours, Pos::new(13, 10)),
            (Tank, seats[0], Pos::new(12, 10)),
            (Tank, seats[1], Pos::new(14, 10)),
            (Tank, seats[2], Pos::new(13, 11)),
        ],
    );
    let values = PropertyValues::STANDARD;
    let next = reply::estimate(&session, ours, values, round_options());
    let round = reply::round_estimate(&session, ours, values, round_options());
    assert_eq!(next.units_destroyed, 0);
    assert_eq!(round.units_destroyed, 1);
    assert!(round.unit_loss > next.unit_loss, "{round:?} {next:?}");
    // The plan lists are the first seat's.
    assert!(round.destroyed.is_empty());
    assert_eq!(round.exposed, next.exposed);
}

/// The hostile seat moves after our allies; the plan lists name only our
/// own units.
#[test]
fn a_team_seat_prices_the_hostile_seat_after_its_allies() {
    use awvm::ruleset::UnitKind::Tank;
    use awvm::semantic::Pos;
    let (state, seats) = five_seats([1, 1, 1, 1, 2]);
    let ours = seats[0];
    let values = PropertyValues::STANDARD;
    let target = |owner: PlayerIdx| {
        five_seat_session(
            state.clone(),
            seats[1],
            &[
                (Tank, owner, Pos::new(13, 10)),
                (Tank, seats[4], Pos::new(14, 10)),
            ],
        )
    };
    let own = target(ours);
    assert_eq!(
        reply::estimate(&own, ours, values, round_options()).total(),
        0.0
    );
    let round = reply::round_estimate(&own, ours, values, round_options());
    assert_eq!(round.exposed, vec![UnitId::new(1)]);
    assert!(round.unit_loss > 0.0);
    let ally = reply::round_estimate(&target(seats[2]), ours, values, round_options());
    assert!(ally.unit_loss > 0.0 && ally.exposed.is_empty(), "{ally:?}");
}

/// The first hostile seat kills the blocker on our headquarters; the
/// second captures.
#[test]
fn a_blocker_destroyed_by_one_seat_opens_the_tile_to_the_next() {
    use awvm::ruleset::UnitKind::{Infantry, Tank};
    let (mut state, seats) = five_seats([1, 2, 3, 4, 5]);
    let ours = seats[4];
    let (hq, _) = contest::decisive_tiles(&state, ours)[0];
    state.board.tile_mut(hq).capture_points = Some(10);
    let mut free = hq.orthogonal().filter(|at| state.board.get(*at).is_some());
    let (left, right) = (free.next().unwrap(), free.next().unwrap());
    let mut session = five_seat_session(
        state,
        seats[0],
        &[
            (Infantry, ours, hq),
            (Tank, seats[0], left),
            (Infantry, seats[1], right),
        ],
    );
    let mut weak = session.state().clone();
    weak.units.get_mut(UnitId::new(1)).unwrap().hp = 10;
    session.reset(weak);
    let values = PropertyValues::STANDARD;
    assert!(!reply::estimate(&session, ours, values, round_options()).headquarters_lost);
    let round = reply::round_estimate(&session, ours, values, round_options());
    assert!(round.headquarters_lost, "{round:?}");
}

#[test]
fn the_team_replay_score_sums_each_side() {
    use awvm::ruleset::UnitKind::Tank;
    use awvm::semantic::Pos;
    let (state, seats) = five_seats([1, 1, 1, 1, 2]);
    assert!(!ReplayScore::applies(&state));
    assert!(ReplayScore::applies_to_teams(&state));
    let ours = seats[0];
    let mut reader = ReplayReader::new(ReplayScore::CUP_3_4);
    let tank = |owner: PlayerIdx| {
        five_seat_session(state.clone(), ours, &[(Tank, owner, Pos::new(13, 10))])
    };
    let empty = reader.team_value_in(&Session::new(state.clone()), ours);
    let mate = reader.team_value_in(&tank(seats[2]), ours) - empty;
    let foe = reader.team_value_in(&tank(seats[4]), ours) - empty;
    assert!(mate > 7_000.0, "{mate}");
    assert!(foe < -7_000.0, "{foe}");
}

#[test]
fn the_rounds_do_not_change_a_two_seat_game() {
    let game = |config: PlannerConfig| {
        let config = PlannerConfig {
            plans_per_turn: 4,
            rollout: Some(RolloutConfig {
                top: 2,
                ..RolloutConfig::THREE_TURNS
            }),
            ..config
        };
        let state = arena(false, 3);
        let mut session = Session::new(state.clone());
        let mut first = PlannerAgent::with_config(1, config);
        let mut second = PlannerAgent::with_config(2, config);
        let mut agents: [&mut dyn Agent; 2] = [&mut first, &mut second];
        let mut entropy = Rng::from_seed(5);
        let limits = Limits {
            nodes: NodeBudget::new(256).unwrap(),
            days: 8,
            ..Limits::DEFAULT
        };
        let commands = play(state, &mut session, &mut agents, &mut entropy, limits)
            .expect("the game runs")
            .commands;
        (commands, session.state().clone(), first.stats().candidates)
    };
    let (commands, end, candidates) = game(PlannerConfig::V9);
    assert!(commands > 40 && candidates > 50, "{commands} {candidates}");
    let (other, other_end, _) = game(PlannerConfig::V9_NSEAT);
    assert_eq!((commands, &end), (other, &other_end));
}

/// Each hostile commander counts at its seat's share of the hostile army.
#[test]
fn the_build_model_reads_every_hostile_commander() {
    use crate::build_policy::{BuildContext, decision_feature_names};
    use awvm::ruleset::{CommanderKind, UnitKind::Tank};
    use awvm::semantic::Pos;
    let (mut state, seats) = five_seats([1, 1, 1, 1, 2]);
    let ours = seats[4];
    for (seat, co) in seats.iter().zip([
        CommanderKind::Andy,
        CommanderKind::Sonja,
        CommanderKind::Andy,
        CommanderKind::Sonja,
        CommanderKind::Kindle,
    ]) {
        state.player_mut(*seat).commanders[0].id = co;
    }
    let session = five_seat_session(
        state,
        ours,
        &[
            (Tank, seats[1], Pos::new(13, 10)),
            (Tank, seats[1], Pos::new(13, 12)),
            (Tank, seats[2], Pos::new(14, 10)),
        ],
    );
    let state = session.state();
    let feature = |context: &BuildContext, name: &str| {
        let index = decision_feature_names()
            .iter()
            .position(|other| other == name)
            .unwrap();
        context.site(Pos::new(0, 0)).decision[index]
    };
    let first = BuildContext::new(state, ours);
    assert_eq!(feature(&first, "enemy_co_andy"), 1.0);
    assert_eq!(feature(&first, "enemy_co_sonja"), 0.0);
    let mixed = BuildContext::new_with(state, ours, true);
    assert!((feature(&mixed, "enemy_co_andy") - 1.0 / 3.0).abs() < 1e-9);
    assert!((feature(&mixed, "enemy_co_sonja") - 2.0 / 3.0).abs() < 1e-9);
}
