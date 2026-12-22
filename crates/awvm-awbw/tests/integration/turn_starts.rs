//! Every turn an archive holds begins with its army holding it, whether the
//! turn before ended with an `End` action or, as when a player's clock ran
//! out, without one.

use awbrn_map::AwbwMapData;
use awbw_replay::ReplayParser;
use awvm::semantic::{PowerState, UnitAction};
use awvm_awbw::{RecordedAdapter, player_id, unit_id};

use crate::common::{map_path, replay_path};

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
