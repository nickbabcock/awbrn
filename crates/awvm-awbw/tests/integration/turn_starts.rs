//! Every turn an archive holds begins with its army holding it, whether the
//! turn before ended with an `End` action or, as when a player's clock ran
//! out, without one.

use awbrn_map::AwbwMap;
use awbrn_map::AwbwMapData;
use awbw_replay::turn_models::{Action, EliminatedInfo};
use awbw_replay::{AwbwReplay, ReplayParser};
use awvm::event::Event;
use awvm::ruleset::{KnownReason, Terrain, UnitKind};
use awvm::semantic::{
    Location, Match, PlayerStatus, Pos, PowerState, Reason, State, TileOwner, UnitAction, UnitId,
};
use awvm_awbw::{RecordedAdapter, initial_state_from_map, player_id, unit_id};

use crate::common::{
    archive_name, map_path, replay_archives_in_parallel, replay_path, turns_starting_at,
};

#[test]
fn every_turn_begins_with_its_army_holding_it() {
    // 1403019 has two turns that ended on the clock: the ones before 540 and
    // 559.
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path("1403019.zip")).unwrap())
        .unwrap();
    assert_eq!(replay.turn_starts.len(), replay.games.len());
    let map_id = replay.games[0].maps_id.as_u32();
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path(&format!("{map_id}.json"))).unwrap())
            .unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    let mut begun = Vec::new();
    for (index, action) in replay.turns.iter().enumerate() {
        if let Ok(turn) = replay.turn_starts.binary_search(&index)
            && turn > 0
        {
            let game = &replay.games[turn];
            let mut skipped = adapter.clone();
            skipped.skip_turn_start(game).unwrap();
            if adapter.begin_turn(game).unwrap().is_some() {
                begun.push(index);
            }
            let state = adapter.state();
            assert!(skipped.state() == state, "turn {turn} at {index}");
            assert_eq!(
                state.turn.active_player,
                player_id(awbw_replay::AwbwGamePlayerId::new(game.turn)),
                "turn {turn} at {index}"
            );
            assert_eq!(
                state.turn.day,
                u64::from(game.day),
                "turn {turn} at {index}"
            );
        }
        adapter.advance(action).unwrap();
    }
    assert_eq!(begun, [540, 559]);
}

/// A turn begun without an end takes the incoming army from its record: its
/// funds, and each unit's exact HP, fuel and ammo, ready to act, with its
/// power over.
#[test]
fn a_turn_begun_without_an_end_takes_its_army_from_the_record() {
    let mut replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path("1403019.zip")).unwrap())
        .unwrap();
    let map_id = replay.games[0].maps_id.as_u32();
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path(&format!("{map_id}.json"))).unwrap())
            .unwrap();
    // The turn that begins at 540 ended on the clock. Give the incoming army
    // funds, one unit an HP that is not a whole shown HP and a fuel, an armed
    // unit one round less, and lose another unit. The board cannot already
    // hold any of it, so the turn can only hold it by taking the record's.
    let turn = replay.turn_starts.binary_search(&540).unwrap();
    let game = &mut replay.games[turn];
    let incoming = game.turn;
    game.players
        .iter_mut()
        .find(|player| player.id.as_u32() == incoming)
        .unwrap()
        .funds = 12_345;
    let wounded = game
        .units
        .iter_mut()
        .find(|unit| unit.players_id.as_u32() == incoming)
        .unwrap();
    wounded.hit_points = 6.7;
    wounded.fuel = 13;
    let lost = game
        .units
        .iter()
        .filter(|unit| unit.players_id.as_u32() == incoming)
        .nth(1)
        .unwrap()
        .id;
    game.units.retain(|unit| unit.id != lost);
    let armed = game
        .units
        .iter_mut()
        .find(|unit| unit.players_id.as_u32() == incoming && unit.ammo > 0)
        .unwrap();
    armed.ammo -= 1;
    let game = replay.games[turn].clone();

    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    for action in &replay.turns[..540] {
        adapter.advance(action).unwrap();
    }
    adapter.begin_turn(&game).unwrap().unwrap();

    let state = adapter.state();
    let next = player_id(awbw_replay::AwbwGamePlayerId::new(incoming));
    let player = state.find_player(&next).unwrap();
    assert_eq!(player.funds, 12_345);
    assert_eq!(player.power_state, PowerState::None);
    let seat = state.player_index(&next);
    let mut held = state
        .units
        .iter()
        .filter(|unit| Some(unit.owner) == seat)
        .map(|unit| unit.id)
        .collect::<Vec<_>>();
    let mut recorded = game
        .units
        .iter()
        .filter(|unit| unit.players_id.as_u32() == incoming)
        .collect::<Vec<_>>();
    held.sort();
    recorded.sort_by_key(|unit| unit_id(unit.id));
    assert_eq!(
        held,
        recorded
            .iter()
            .map(|unit| unit_id(unit.id))
            .collect::<Vec<_>>(),
        "the army is the one its record holds"
    );
    for recorded in recorded {
        let unit = state.units.get(unit_id(recorded.id)).unwrap();
        let expected = (
            (recorded.hit_points * 10.0).round() as u8,
            u64::from(recorded.fuel),
            u64::from(recorded.ammo),
            UnitAction::Ready,
        );
        assert_eq!(
            (unit.hp, unit.fuel, unit.ammo, unit.action),
            expected,
            "unit {}",
            recorded.id.as_u32()
        );
    }
}

/// The archive records the whole game as each turn starts, so the board that
/// the actions before a turn led to can be held against it: who is still
/// playing, which units each army has, and who holds each property, of what
/// kind and with what capture progress. An army that is out has nothing.
#[test]
fn every_turn_begins_on_the_board_its_record_holds() {
    let left = replay_archives_in_parallel(|path| {
        let name = archive_name(path);
        let (replay, map) = load(&name);
        let board = AwbwMap::try_from(&map).unwrap();
        let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
        let mut left = 0;
        for (index, action) in replay.turns.iter().enumerate() {
            for turn in turns_starting_at(&replay, index) {
                let game = &replay.games[turn];
                adapter.begin_turn(game).unwrap();
                let recorded = initial_state_from_map(game, &board).unwrap();
                assert_same_board(&format!("{name} turn {turn}"), adapter.state(), &recorded);
            }
            adapter.advance(action).unwrap();
            left += usize::from(
                matches!(action, Action::Resign { .. })
                    && matches!(adapter.state().match_state, Match::Active { .. }),
            );
        }
        left
    })
    .into_values()
    .sum::<usize>();
    assert_eq!(left, 7, "players who left a match that went on");
}

fn assert_same_board(at: &str, state: &State, recorded: &State) {
    let players = |state: &State| {
        state
            .players
            .iter()
            .map(|player| (player.id().clone(), player.status == PlayerStatus::Active))
            .collect::<Vec<_>>()
    };
    assert_eq!(players(state), players(recorded), "{at}: players");
    let units = |state: &State| {
        let mut units = state
            .units
            .iter()
            .map(|unit| (unit.id, unit.kind, unit.owner))
            .collect::<Vec<_>>();
        units.sort_by_key(|(id, ..)| *id);
        units
    };
    assert_eq!(units(state), units(recorded), "{at}: units");
    for position in state.board.positions() {
        let tile = |state: &State| {
            let tile = state.board.tile(position);
            (tile.terrain, tile.owner, tile.capture_points)
        };
        assert_eq!(tile(state), tile(recorded), "{at}: {position}");
    }
}

fn load(name: &str) -> (AwbwReplay, AwbwMapData) {
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path(name)).unwrap())
        .unwrap();
    let map_id = replay.games[0].maps_id.as_u32();
    let map = serde_json::from_slice(&std::fs::read(map_path(&format!("{map_id}.json"))).unwrap())
        .unwrap();
    (replay, map)
}

fn held_by(state: &State, player: &awvm::semantic::PlayerId) -> (usize, usize) {
    let seat = state.player_index(player).unwrap();
    (
        state.units.iter().filter(|unit| unit.owner == seat).count(),
        state
            .board
            .tiles()
            .filter(|tile| tile.owner.is_owned_by(seat))
            .count(),
    )
}

/// A player whose clock takes them out of a match that goes on has no action
/// for it in the archive. The record of the next turn says that they are out.
#[test]
fn a_player_whose_clock_took_them_out_leaves_with_their_army() {
    let (mut replay, map) = load("1403019.zip");
    // The turn that begins at 540 follows one that ended on the clock.
    let turn = replay.turn_starts.binary_search(&540).unwrap();
    let left = replay.games[turn - 1].turn;
    let out = replay.games[turn]
        .players
        .iter_mut()
        .find(|player| player.id.as_u32() == left)
        .unwrap();
    out.eliminated = true;
    let out = player_id(out.id);

    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    for action in &replay.turns[..540] {
        adapter.advance(action).unwrap();
    }
    let (units, properties) = held_by(adapter.state(), &out);
    assert!(units > 0 && properties > 0);
    let begun = adapter.begin_turn(&replay.games[turn]).unwrap().unwrap();

    let state = adapter.state();
    assert_eq!(held_by(state, &out), (0, 0));
    assert_eq!(
        state.find_player(&out).unwrap().status,
        PlayerStatus::TimedOut
    );
    assert!(matches!(state.match_state, Match::Active { .. }));
    assert!(begun.recorded_events().iter().any(|event| matches!(
        event,
        Event::PlayerStatusChanged { player, reason, .. }
            if *player == out && *reason == Reason::Known(KnownReason::Timeout)
    )));
}

/// An HQ capture in a match that goes on gives the loser's properties to the
/// captor, and the HQ becomes a city.
#[test]
fn an_hq_capture_in_a_match_that_goes_on_hands_the_army_over() {
    let (replay, map) = load("1362397.zip");
    let (index, state, hq, captor, loser) = capture_to_make_decisive(&replay, &map);
    let mut adapter = RecordedAdapter::from_state(state).unwrap();
    let (_, inherited) = held_by(adapter.state(), &loser);
    let (_, held) = held_by(adapter.state(), &captor);

    let mut action = replay.turns[index].clone();
    let Action::Capt { capture_action, .. } = &mut action else {
        unreachable!()
    };
    capture_action.eliminated = Some(EliminatedInfo {
        player_id: Some(awbw_replay::AwbwGamePlayerId::new(
            loser.as_str().parse().unwrap(),
        )),
        eliminated_by_player_id: None,
        message: None,
        game_over: None,
    });
    adapter.advance(&action).unwrap();

    let state = adapter.state();
    assert_eq!(held_by(state, &loser), (0, 0));
    assert_eq!(held_by(state, &captor).1, held + inherited);
    assert_eq!(state.board.tile(hq).terrain, Terrain::City);
    assert_eq!(
        state.find_player(&loser).unwrap().status,
        PlayerStatus::Eliminated
    );
    assert!(matches!(state.match_state, Match::Active { .. }));
}

/// The board before a capture that completes, with the property it takes
/// made another player's HQ.
fn capture_to_make_decisive(
    replay: &AwbwReplay,
    map: &AwbwMapData,
) -> (
    usize,
    State,
    Pos,
    awvm::semantic::PlayerId,
    awvm::semantic::PlayerId,
) {
    let mut adapter = RecordedAdapter::new(replay, map).unwrap();
    for (index, action) in replay.turns.iter().enumerate() {
        if let Action::Capt { capture_action, .. } = action
            && capture_action.building_info.buildings_capture >= 20
        {
            let building = &capture_action.building_info;
            let position = Pos::new(building.buildings_x as u8, building.buildings_y as u8);
            let mut state = adapter.state().clone();
            let captor = state.turn.active_player.clone();
            let (seat, loser) = state
                .players
                .seats()
                .find(|(_, player)| *player.id() != captor)
                .map(|(seat, player)| (seat, player.id().clone()))
                .unwrap();
            let tile = state.board.tile_mut(position);
            tile.terrain = Terrain::Hq;
            tile.owner = TileOwner::Owned(seat);
            return (index, state, position, captor, loser);
        }
        adapter.advance(action).unwrap();
    }
    panic!("the archive holds a completed capture");
}

/// Unloading the first of two units moves the second into the first slot.
#[test]
fn unloading_closes_the_slot_it_empties() {
    let (replay, map) = load("replay_1356213_sonja-masked-hp.zip");
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    for action in &replay.turns[..50] {
        adapter.advance(action).unwrap();
    }
    let Action::Unload { transport_id, .. } = &replay.turns[50] else {
        panic!("expected an unload");
    };
    let carried = |adapter: &RecordedAdapter| {
        let mut carried = adapter
            .state()
            .units
            .iter()
            .filter_map(|unit| match unit.location {
                Location::Cargo { transport, slot } if transport == unit_id(*transport_id) => {
                    Some((slot, unit.id))
                }
                _ => None,
            })
            .collect::<Vec<(usize, UnitId)>>();
        carried.sort_unstable();
        carried
    };
    let before = carried(&adapter);
    assert_eq!(before.len(), 2);
    adapter.advance(&replay.turns[50]).unwrap();
    assert_eq!(carried(&adapter), [(0, before[1].1)]);
}

/// Deleting a Lander removes its APC and the soldiers in the APC.
#[test]
fn deleting_a_transport_removes_every_unit_aboard() {
    let (replay, map) = load("replay_1356213_sonja-masked-hp.zip");
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    for action in &replay.turns[..50] {
        adapter.advance(action).unwrap();
    }
    let Action::Unload { transport_id, .. } = &replay.turns[50] else {
        panic!("expected an unload");
    };
    let lander = unit_id(*transport_id);
    let mut state = adapter.state().clone();
    let [soldier, apc] = state.units.aboard(lander)[..] else {
        panic!("expected two units aboard");
    };
    state.units.get_mut(lander).unwrap().kind = UnitKind::Lander;
    let carried = state.units.get_mut(apc).unwrap();
    carried.kind = UnitKind::Apc;
    carried.fuel = 70;
    carried.location = Location::Cargo {
        transport: lander,
        slot: 0,
    };
    let carried = state.units.get_mut(soldier).unwrap();
    carried.kind = UnitKind::Infantry;
    carried.location = Location::Cargo {
        transport: apc,
        slot: 0,
    };
    let units = state.units.iter().count();

    let mut adapter = RecordedAdapter::from_state(state).unwrap();
    let delete = serde_json::from_value(serde_json::json!({
        "action": "Delete",
        "Delete": { "unitId": { "global": transport_id } },
    }))
    .unwrap();
    adapter.advance(&delete).unwrap();

    let left = &adapter.state().units;
    assert_eq!(left.iter().count(), units - 3);
    assert!(
        [lander, apc, soldier]
            .iter()
            .all(|&id| left.get(id).is_none())
    );
}
