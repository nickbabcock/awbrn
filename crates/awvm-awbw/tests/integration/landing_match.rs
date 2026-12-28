use awbw_replay::{ReplayParser, turn_models::Action};
use awvm::semantic::{Match, Outcome, VictoryReason};
use awvm_awbw::RecordedAdapter;

use super::common::workspace_path;

/// The visitor's home page plays this recording for its ending, on the map the
/// site itself serves.
#[test]
fn the_landing_match_plays_until_the_headquarters_falls() {
    let archive = std::fs::read(workspace_path("web/src/home/watch/match.zip")).unwrap();
    let replay = ReplayParser::new().parse(&archive).unwrap();
    let map_id = replay.games[0].maps_id.as_u32();
    let map = workspace_path(&format!("web/public/api/awbw/map/{map_id}.json"));
    let map = serde_json::from_slice(&std::fs::read(map).unwrap()).unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();

    for (index, action) in replay.turns.iter().enumerate() {
        // The join tells of the move into it.
        let is_join = matches!(replay.turns.get(index + 1), Some(Action::Join { .. }));
        if !(is_join && matches!(action, Action::Move(_))) {
            adapter.advance(action).unwrap();
        }
    }

    assert!(matches!(
        adapter.state().match_state,
        Match::Finished {
            outcome: Outcome::Victory {
                reason: VictoryReason::HqCapture,
                ..
            }
        }
    ));
}
