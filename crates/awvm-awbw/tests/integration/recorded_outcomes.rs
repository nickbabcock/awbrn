use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::io::BufWriter;
use std::path::Path;

use awbrn_map::AwbwMapData;
use awbw_replay::{
    Hidden, ReplayParser,
    turn_models::{Action, EndInfo, GameOverAction},
};
use awvm::event::Event;
use awvm::ruleset::{Domain, KnownReason, profile};
use awvm::semantic::{
    Location, Match, ObservedTransition, Outcome, PlayerId, PlayerStatus, Pos, PowerState, Reason,
    UnitAction, UnitId, VictoryReason,
};
use awvm_awbw::RecordedAdapter;
use highway::HighwayHash;
use serde::Serialize;

use crate::common::{
    append_framed, append_framed_json, archive_name, area_strikes, begin_turns, map_path,
    replay_archives_in_parallel, replay_path,
};

/// One replay's per-action digest lines plus the power transitions it exercised.
struct ReplayOutcome {
    snapshot: String,
    retained_intervening_powers: usize,
    expired_returning_powers: usize,
    /// Eliminations the match outlived, whose cause no later event repeats.
    continuing_eliminations: usize,
}

#[test]
fn every_recorded_outcome_produces_valid_typed_transitions() {
    // The archive is replayed in parallel and asserted serially: insta's glob
    // settings are thread local, and a single-threaded pass over every replay
    // made this the slowest test in the workspace.
    let outcomes = replay_archives_in_parallel(replay_outcome);
    let mut retained_intervening_powers = 0;
    let mut expired_returning_powers = 0;
    let mut continuing_eliminations = 0;
    insta::glob!("../../../../assets/replays", "*.zip", |replay_path| {
        let replay_file = replay_path.file_name().unwrap().to_string_lossy();
        let outcome = outcomes
            .get(replay_file.as_ref())
            .expect("every globbed replay was replayed");
        retained_intervening_powers += outcome.retained_intervening_powers;
        expired_returning_powers += outcome.expired_returning_powers;
        continuing_eliminations += outcome.continuing_eliminations;
        insta::with_settings!({snapshot_suffix => replay_file.to_string()}, {
            insta::assert_snapshot!("recorded_outcomes", outcome.snapshot);
        });
    });
    if std::env::var_os("INSTA_GLOB_FILTER").is_none() {
        assert!(
            retained_intervening_powers > 0,
            "archive never exercised a power persisting through an intervening turn"
        );
        assert!(
            expired_returning_powers > 0,
            "archive never exercised power expiry when its owner regained the turn"
        );
        // Ensure a player-only elimination cause is exercised.
        assert!(
            continuing_eliminations > 0,
            "archive never exercised an elimination the match outlived"
        );
    }
}

#[test]
fn packed_turn_history_moves_units_before_reusing_their_tiles() {
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path("replay_1598747_null-min-rating.zip")).unwrap())
        .unwrap();
    assert_eq!(replay.games.len(), 27);
    assert_eq!(replay.turns.len(), 505);
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path("153972.json")).unwrap()).unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    let mut checked_build = false;
    for action in &replay.turns {
        if let Action::Build { new_unit, .. } = action
            && new_unit
                .values()
                .filter_map(Hidden::get_value)
                .any(|unit| unit.units_id.as_u32() == 195603830)
        {
            let existing = adapter.state().units.get(UnitId::new(195450357)).unwrap();
            let Location::Board { position } = existing.location else {
                panic!("expected the existing unit on the board");
            };
            assert_eq!((position.x, position.y), (11, 6));
            checked_build = true;
        }
        adapter.advance(action).unwrap();
    }
    assert!(checked_build);
}

/// A join reports its source as joined into the target, as the engine's own
/// join does, rather than as a unit removed from the board.
#[test]
fn a_join_is_recorded_as_one() {
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path("replay_1578186_d-day_2026-01-14.zip")).unwrap())
        .unwrap();
    let map_id = replay.games[0].maps_id.as_u32();
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path(&format!("{map_id}.json"))).unwrap())
            .unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    let mut joins = 0;
    for action in &replay.turns {
        let Action::Join { join_action, .. } = action else {
            adapter.advance(action).unwrap();
            continue;
        };
        let source = join_action
            .join_id
            .values()
            .find_map(Hidden::get_value)
            .map(|id| UnitId::new(*id))
            .unwrap();
        let target = join_action
            .unit
            .values()
            .find_map(Hidden::get_value)
            .map(|unit| awvm_awbw::unit_id(unit.units_id))
            .unwrap();
        let events = adapter.advance(action).unwrap().recorded_events().to_vec();
        assert!(
            events.contains(&Event::UnitsJoined { source, target }),
            "{events:?}"
        );
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, Event::UnitRemoved { unit, .. } if *unit == source)),
            "{events:?}"
        );
        joins += 1;
    }
    assert!(joins > 0, "the archive holds a join");
}

/// A missile and a bomb say where they landed, which the HP they took does
/// not when they hit nothing, and every other action says none did.
#[test]
fn a_missile_and_a_bomb_say_where_they_landed() {
    let path = replay_path("replay_1699315_missle-bomb_2026-07-28.zip");
    let replay = ReplayParser::new()
        .parse(&std::fs::read(path).unwrap())
        .unwrap();
    let map_id = replay.games[0].maps_id.as_u32();
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path(&format!("{map_id}.json"))).unwrap())
            .unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    let (mut missiles, mut bombs) = (0, 0);
    for action in &replay.turns {
        let landed = match action {
            Action::Launch { launch_action, .. } => {
                missiles += 1;
                let (x, y) = (launch_action.target_x as u8, launch_action.target_y as u8);
                vec![(Pos::new(x, y), 2)]
            }
            Action::Explode { explode_action, .. } => {
                bombs += 1;
                let bomb = explode_action
                    .vision
                    .values()
                    .find_map(|bomb| bomb.get_value())
                    .unwrap();
                vec![(Pos::new(bomb.x as u8, bomb.y as u8), 3)]
            }
            _ => Vec::new(),
        };
        let advanced = adapter.advance(action).unwrap();
        assert_eq!(area_strikes(&advanced), landed);
    }
    assert!(missiles > 0 && bombs > 0);
}

#[test]
fn legacy_game_over_uses_elimination_flags_without_winner_metadata() {
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path("1362397.zip")).unwrap())
        .unwrap();
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path("162795.json")).unwrap()).unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    let winner_id = adapter.state().players[1].id();
    let winner = adapter.state().players[1].team.clone();
    let eliminated = adapter
        .state()
        .players
        .iter()
        .map(|player| {
            (
                player.id().to_string(),
                serde_json::json!(if player.id() == winner_id { "N" } else { "Y" }),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    let over: GameOverAction = serde_json::from_value(serde_json::json!({
        "message": "The game is over!",
        "playersElim": eliminated,
    }))
    .unwrap();
    adapter
        .advance(&Action::End {
            updated_info: EndInfo::GameOver(over),
        })
        .unwrap();
    assert_eq!(
        adapter.state().match_state,
        Match::Finished {
            outcome: Outcome::Victory {
                winners: vec![winner],
                reason: VictoryReason::DayLimit,
            },
        }
    );
}

#[test]
fn tag_charge_goes_to_the_active_commander() {
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path("1563018.zip")).unwrap())
        .unwrap();
    let map_id = replay.games[0].maps_id.as_u32();
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path(&format!("{map_id}.json"))).unwrap())
            .unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    // The defender tags from Drake to Flak at action 136. Action 235 is the
    // first attack after that tag that records its charge.
    for action in &replay.turns[..=235] {
        adapter.advance(action).unwrap();
    }
    let defender = adapter
        .state()
        .players
        .iter()
        .find(|player| player.id().as_str() == "3650740")
        .unwrap();
    let charges = defender
        .commanders
        .iter()
        .map(|commander| (commander.active, commander.power_charge))
        .collect::<Vec<_>>();
    // Drake keeps slot 0 and Flak keeps slot 1. The recorded `copValue` of
    // 42500 belongs to Flak, who is active.
    assert_eq!(charges, [(false, 2125), (true, 4250)]);
}

fn replay_outcome(replay_path: &Path) -> ReplayOutcome {
    let mut retained_intervening_powers = 0;
    let mut expired_returning_powers = 0;
    let mut continuing_eliminations = 0;
    let replay_file = archive_name(replay_path);
    let replay_file = replay_file.as_str();
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path).unwrap())
        .unwrap();
    let map_file = format!(
        "{}.json",
        replay
            .games
            .first()
            .expect("archived replay has a game")
            .maps_id
            .as_u32()
    );
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path(&map_file)).unwrap()).unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    let mut snapshot = String::with_capacity(replay.turns.len() * 96);
    // Decoding is a property of the observation types, so it is asserted
    // once per action kind rather than on all ~13k archived actions: the
    // full round trip dominated this suite's CI runtime.
    let mut round_tripped = HashSet::new();
    // Digests are checkpointed at turn starts instead of taken per action.
    // State is cumulative, so a divergence anywhere inside a turn still shows
    // up at the next checkpoint, and serializing every action's state and
    // observations dominated this suite's runtime.
    let mut checkpoint = turn_key(adapter.state());
    let last_index = replay.turns.len().saturating_sub(1);

    for (index, action) in replay.turns.iter().enumerate() {
        begin_turns(&replay, &mut adapter, index);
        let prior = adapter.state().clone();
        let mut skipped = adapter.clone();
        let transition = adapter.advance(action).unwrap_or_else(|error| {
            panic!(
                "{replay_file} action {index} ({}): {error}\n{action:#?}",
                action.kind_name(),
            )
        });
        transition.post_state().validate().unwrap_or_else(|error| {
            panic!(
                "{replay_file} action {index} ({}) produced invalid state: {error}",
                action.kind_name()
            )
        });
        skipped.skip(action).unwrap();
        assert!(
            skipped.state() == transition.post_state(),
            "{replay_file} action {index} ({}) skips to another state than it advances to",
            action.kind_name()
        );

        assert_whole_walks(replay_file, index, transition.recorded_events());
        assert_dense_cargo(replay_file, index, transition.post_state());

        let post_key = turn_key(transition.post_state());
        let is_checkpoint = post_key != checkpoint || index == last_index;
        let decode = round_tripped.insert(action.kind_name());
        let mut observed_hasher = highway::HighwayHasher::new(highway::Key::default());
        if is_checkpoint || decode {
            for player in &transition.post_state().players {
                let observed = transition.observe(player.id()).unwrap_or_else(|error| {
                    panic!(
                        "{replay_file} action {index} ({}) for {}: {error}",
                        action.kind_name(),
                        player.id()
                    )
                });
                if decode {
                    let wire = serde_json::to_vec(&observed).unwrap();
                    assert_eq!(
                        serde_json::from_slice::<ObservedTransition>(&wire).unwrap(),
                        observed,
                        "{replay_file} action {index} ({}) for {} did not round trip",
                        action.kind_name(),
                        player.id()
                    );
                }
                if is_checkpoint {
                    append_framed(&mut observed_hasher, player.id().to_string().as_bytes());
                    append_framed_json(&mut observed_hasher, &observed);
                }
            }
        }

        let (retained, expired) =
            assert_recorded_turn_start(replay_file, index, action, &prior, transition.post_state());
        retained_intervening_powers += retained;
        expired_returning_powers += expired;
        continuing_eliminations +=
            assert_elimination_causes(replay_file, index, action, transition.recorded_events());
        if is_checkpoint {
            checkpoint = post_key;
            writeln!(
                snapshot,
                "{index:05} d={} p={} {:<10} s={:016x} o={:016x}",
                transition.post_state().turn.day,
                transition.post_state().turn.active_player,
                action.kind_name(),
                checksum(transition.post_state()),
                observed_hasher.finalize64(),
            )
            .unwrap();
        }
    }

    // The archive is the only evidence for how AWBW ends a match, so the
    // terminal state is spelled out instead of folded into a digest.
    let final_state = adapter.state();
    writeln!(
        snapshot,
        "final {}",
        serde_json::to_string(&serde_json::json!({
            "day": final_state.turn.day,
            "phase": final_state.turn.phase,
            "match": final_state.match_state,
            // Owned properties are spelled out beside the outcome: they are
            // what a day limit and a capture limit are decided on, so the
            // snapshot shows whether AWBW's verdict agrees with the count.
            "players": final_state
                .players
                .seats()
                .map(|(seat, player)| {
                    (
                        player.id().to_string(),
                        player.status,
                        final_state
                            .board
                            .tiles()
                            .filter(|tile| tile.owner.is_owned_by(seat))
                            .count(),
                    )
                })
                .collect::<Vec<_>>(),
        }))
        .unwrap()
    )
    .unwrap();

    ReplayOutcome {
        snapshot,
        retained_intervening_powers,
        expired_returning_powers,
        continuing_eliminations,
    }
}

/// Assert that every unit walks from where it stood to where it stands, one
/// tile at a time, whichever viewer the archive lists first.
fn assert_whole_walks(replay_file: &str, index: usize, events: &[Event]) {
    for event in events {
        let Event::UnitMoved {
            unit,
            from,
            to,
            path,
            ..
        } = event
        else {
            continue;
        };
        assert_eq!(
            (path.first(), path.last()),
            (Some(from), Some(to)),
            "{replay_file} action {index} walked {unit} along part of its path"
        );
        assert!(
            path.windows(2).all(|pair| pair[0].distance(pair[1]) == 1),
            "{replay_file} action {index} walked {unit} past a tile: {path:?}"
        );
    }
}

/// Assert that the cargo of each transport fills its slots from the first.
fn assert_dense_cargo(replay_file: &str, index: usize, state: &awvm::semantic::State) {
    let mut held = HashMap::<UnitId, Vec<usize>>::new();
    for unit in &state.units {
        if let Location::Cargo { transport, slot } = unit.location {
            held.entry(transport).or_default().push(slot);
        }
    }
    for (transport, mut slots) in held {
        slots.sort_unstable();
        assert!(
            slots.iter().copied().eq(0..slots.len()),
            "{replay_file} action {index} left a gap in {transport}: {slots:?}"
        );
    }
}

/// Assert recorded causes and count eliminations that did not end the match.
fn assert_elimination_causes(
    replay_file: &str,
    index: usize,
    action: &Action,
    events: &[Event],
) -> usize {
    let cause = |reason: &Reason| {
        matches!(
            reason,
            Reason::Known(
                KnownReason::Rout
                    | KnownReason::HqCapture
                    | KnownReason::LabCapture
                    | KnownReason::CaptureLimit
                    | KnownReason::Resignation
                    | KnownReason::Timeout
            )
        )
    };
    let completed = events
        .iter()
        .any(|event| matches!(event, Event::MatchCompleted { .. }));
    let mut continuing = 0;
    for event in events {
        match event {
            Event::PlayerStatusChanged {
                player, to, reason, ..
            } => {
                assert!(
                    cause(reason),
                    "{replay_file} action {index} ({}) left {player} with reason {}",
                    action.kind_name(),
                    reason.as_str(),
                );
                assert_eq!(
                    *to == PlayerStatus::Resigned,
                    matches!(reason, Reason::Known(KnownReason::Resignation)),
                    "{replay_file} action {index} ({}) gave {player} status {to:?} for reason {}",
                    action.kind_name(),
                    reason.as_str(),
                );
                continuing += usize::from(!completed);
            }
            Event::TeamEliminated { team, reason } => {
                assert!(
                    cause(reason),
                    "{replay_file} action {index} ({}) eliminated {team} with reason {}",
                    action.kind_name(),
                    reason.as_str(),
                );
            }
            _ => {}
        }
    }
    continuing
}

fn assert_recorded_turn_start(
    replay_file: &str,
    index: usize,
    action: &Action,
    prior: &awvm::semantic::State,
    post: &awvm::semantic::State,
) -> (usize, usize) {
    let next = match action {
        Action::End { updated_info } | Action::Tag { updated_info } => updated_info
            .next_turn()
            .map(|next_turn| next_turn.next_player_id),
        Action::Resign {
            next_turn_action: Some(next),
            ..
        } => Some(next.next_player_id),
        _ => None,
    };
    let Some(next) = next.map(|id| PlayerId::from(id.as_u32().to_string())) else {
        return (0, 0);
    };
    let tagged = matches!(action, Action::Tag { .. });
    let mut retained_intervening_powers = 0;
    let mut expired_returning_powers = 0;

    for before in &prior.units {
        let Some(after) = post.units.get(before.id) else {
            // An army that left goes with its player.
            if post.player(before.owner).status != PlayerStatus::Active {
                continue;
            }
            assert_eq!(
                Some(before.owner),
                prior.player_index(&next),
                "{replay_file} action {index} ({}) removed another player's unit at turn start",
                action.kind_name()
            );
            let upkeep_unit = matches!(profile(before.kind).domain, Domain::Air | Domain::Sea);
            let crashed_cargo = match before.location {
                Location::Cargo { transport, .. } => {
                    prior.units.get(transport).is_some_and(|unit| {
                        matches!(profile(unit.kind).domain, Domain::Air | Domain::Sea)
                            && !post.units.contains(transport)
                    })
                }
                Location::Board { .. } => false,
            };
            assert!(
                upkeep_unit || crashed_cargo,
                "{replay_file} action {index} ({}) removed non-upkeep unit {} at turn start",
                action.kind_name(),
                before.id
            );
            continue;
        };
        let expected = if Some(before.owner) != prior.player_index(&next) {
            before.action
        } else if before.action == UnitAction::Immobilized {
            UnitAction::Spent
        } else {
            UnitAction::Ready
        };
        assert_eq!(
            after.action,
            expected,
            "{replay_file} action {index} ({}) normalized the wrong unit owner",
            action.kind_name()
        );
    }

    for before in &prior.players {
        let after = post.find_player(before.id()).unwrap();
        let expires = *before.id() == next || (tagged && *before.id() == prior.turn.active_player);
        let expected = if expires {
            &PowerState::None
        } else {
            &before.power_state
        };
        if before.power_state != PowerState::None {
            if *before.id() == next {
                expired_returning_powers += 1;
            } else if !expires {
                retained_intervening_powers += 1;
            }
        }
        assert_eq!(
            &after.power_state,
            expected,
            "{replay_file} action {index} ({}) expired the wrong player's power",
            action.kind_name()
        );
    }
    (retained_intervening_powers, expired_returning_powers)
}

/// The turn a state belongs to: digests are checkpointed when this changes.
fn turn_key(state: &awvm::semantic::State) -> (u64, PlayerId) {
    (state.turn.day, state.turn.active_player.clone())
}

fn checksum(value: &impl Serialize) -> u64 {
    let hasher = highway::HighwayHasher::new(highway::Key::default());
    let mut writer = BufWriter::with_capacity(0x8000, hasher);
    serde_json::to_writer(&mut writer, value).unwrap();
    writer.into_inner().unwrap().finalize64()
}
