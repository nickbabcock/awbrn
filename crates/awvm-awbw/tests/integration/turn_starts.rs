//! Every turn an archive holds begins with its army holding it, whether the
//! turn before ended with an `End` action or, as when a player's clock ran
//! out, without one.

use awbrn_map::AwbwMapData;
use awbw_replay::ReplayParser;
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
            if adapter.begin_turn(game).unwrap().is_some() {
                begun.push(index);
            }
            let state = adapter.state();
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

#[test]
fn a_turn_begun_without_an_end_holds_the_exact_hp_its_record_gives() {
    let mut replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path("1403019.zip")).unwrap())
        .unwrap();
    let map_id = replay.games[0].maps_id.as_u32();
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(map_path(&format!("{map_id}.json"))).unwrap())
            .unwrap();
    // The turn that begins at 540 ended on the clock. Give one of the
    // incoming army's units an HP that is not a whole shown HP, so the turn
    // can only hold it by taking the exact HP.
    let turn = replay.turn_starts.binary_search(&540).unwrap();
    let game = &mut replay.games[turn];
    let incoming = game.turn;
    let wounded = game
        .units
        .iter_mut()
        .find(|unit| unit.players_id.as_u32() == incoming)
        .unwrap();
    wounded.hit_points = 6.7;
    let wounded = wounded.id;
    let game = replay.games[turn].clone();

    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    for action in &replay.turns[..540] {
        adapter.advance(action).unwrap();
    }
    adapter.begin_turn(&game).unwrap().unwrap();

    let state = adapter.state();
    assert_eq!(state.units.get(unit_id(wounded)).unwrap().hp, 67);
    for recorded in game
        .units
        .iter()
        .filter(|unit| unit.players_id.as_u32() == incoming)
    {
        assert_eq!(
            f64::from(state.units.get(unit_id(recorded.id)).unwrap().hp),
            (recorded.hit_points * 10.0).round(),
            "unit {}",
            recorded.id.as_u32()
        );
    }
}
