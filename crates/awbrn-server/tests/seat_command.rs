//! What a seat may send, as the host reads it off the websocket.

use awbrn_map::{AwbrnMap, Dimensions, Pos, Tile};
use awbrn_server::{
    Co, GameCommand, GameServer, GameSetup, PlayerId, PlayerSetup, PostMoveAction, PowerLevel,
    SeatCommandError, ServerUnitId, StoredActionEvent, read_seat_command,
};
use awbrn_types::{GraphicalTerrain, PlayerFaction, Unit};
use serde_json::{Value, json};

fn two_player_setup(width: u8, height: u8) -> GameSetup {
    let seat = |faction| PlayerSetup {
        faction,
        team: None,
        starting_funds: 1000,
        co: Co::Andy,
        unit_bans: Vec::new(),
    };
    GameSetup {
        map: AwbrnMap::new(Dimensions::new(width, height), GraphicalTerrain::Plain),
        players: vec![
            seat(PlayerFaction::OrangeStar),
            seat(PlayerFaction::BlueMoon),
        ],
        fog_enabled: false,
        rng_seed: awbrn_server::MatchSeed::from_u64(0),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    }
}

/// Every command a seat may give, one of each shape.
fn seat_commands() -> Vec<GameCommand> {
    vec![
        GameCommand::MoveUnit {
            unit_id: ServerUnitId(1),
            path: vec![Tile::new(0, 0), Tile::new(1, 0)],
            action: None,
        },
        GameCommand::MoveUnit {
            unit_id: ServerUnitId(1),
            path: vec![Tile::new(0, 0)],
            action: Some(PostMoveAction::Attack {
                target: Tile::new(0, 1),
            }),
        },
        GameCommand::MoveUnit {
            unit_id: ServerUnitId(1),
            path: vec![Tile::new(0, 0)],
            action: Some(PostMoveAction::Load { transport_id: 2 }),
        },
        GameCommand::Build {
            position: Tile::new(2, 2),
            unit_type: Unit::Infantry,
        },
        GameCommand::Unload {
            transport_id: ServerUnitId(2),
            cargo_id: ServerUnitId(3),
            position: Tile::new(1, 1),
        },
        GameCommand::DeleteUnit {
            unit_id: ServerUnitId(1),
        },
        GameCommand::ActivatePower {
            level: PowerLevel::Scop,
        },
        GameCommand::EndTurn,
        GameCommand::Resign,
    ]
}

/// A seat that sends `timeout`, however it writes it, is refused before the
/// match reads it, so neither the seat on the move nor any other can leave a
/// match as timed out, or make the log say the host's order was theirs.
#[test]
fn a_seat_cannot_time_a_seat_out_however_it_writes_the_order() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let active = server.active_player().unwrap();

    for spelling in [
        json!({"type": "timeout"}),
        json!({"type": "timeout", "player": 1}),
    ] {
        assert_eq!(
            read_seat_command(&server, &spelling),
            Err(SeatCommandError::HostOnly),
            "{spelling}"
        );
    }
    // The array spelling is not an object, so it is refused before it is read
    // as anything.
    assert_eq!(
        read_seat_command(&server, &json!(["timeout"])),
        Err(SeatCommandError::NotCanonical)
    );

    // The log is read the lenient way still, which is why the edge has to be
    // strict: the array reads as the host's order.
    let lenient: GameCommand = serde_json::from_value(json!(["timeout"])).unwrap();
    assert_eq!(lenient, GameCommand::Timeout);

    // The host's own order still times the seat on the move out.
    server.submit_command(active, GameCommand::Timeout).unwrap();
    assert!(server.results().is_some());
}

/// A seat's command is taken exactly as the match writes it to its log, so
/// what it sent and what is kept are the same text.
#[test]
fn a_seat_command_is_taken_as_the_log_writes_it() {
    let server = GameServer::new(two_player_setup(5, 5)).unwrap();
    for command in seat_commands() {
        let written = serde_json::to_value(&command).unwrap();
        assert_eq!(read_seat_command(&server, &written), Ok(command));

        // A stored event's command reads back the same way, so a log written
        // before this edge was strict still replays.
        let event = StoredActionEvent {
            player: PlayerId(0),
            command: read_seat_command(&server, &written).unwrap(),
            random: Vec::new(),
        };
        let stored = serde_json::to_value(&event).unwrap();
        assert_eq!(
            serde_json::from_value::<StoredActionEvent>(stored).unwrap(),
            event
        );
    }
}

/// Every other spelling serde would read is refused: an array for an object
/// at any depth, a field the command does not have, and a `null` for a value
/// the log leaves out.
#[test]
fn a_seat_command_written_any_other_way_is_refused() {
    let server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let refused = [
        json!("endTurn"),
        json!(null),
        json!(["endTurn"]),
        json!(["resign"]),
        json!({"type": "endTurn", "player": 1}),
        json!({"type": "resign", "seat": 0}),
        json!({"type": "deleteUnit", "unit_id": 1, "also": 2}),
        json!({"type": "moveUnit", "unit_id": 1, "path": [[0, 0], [1, 0]]}),
        json!({"type": "moveUnit", "unit_id": 1, "path": [{"x": 0, "y": 0, "z": 1}]}),
        json!({"type": "moveUnit", "unit_id": 1, "path": [{"x": 0, "y": 0}], "action": null}),
        json!({"type": "moveUnit", "unit_id": 1, "path": [{"x": 0, "y": 0}], "action": ["wait"]}),
        json!({
            "type": "moveUnit",
            "unit_id": 1,
            "path": [{"x": 0, "y": 0}],
            "action": {"type": "wait", "then": "capture"},
        }),
        json!({"type": "build", "position": [2, 2], "unit_type": "infantry"}),
    ];
    for spelling in refused {
        assert_eq!(
            read_seat_command(&server, &spelling),
            Err(SeatCommandError::NotCanonical),
            "{spelling}"
        );
    }

    for malformed in [
        json!({"type": "fly"}),
        json!({"type": "deleteUnit"}),
        // A transport moves, then unloads as an order of its own.
        json!({
            "type": "moveUnit",
            "unit_id": 1,
            "path": [{"x": 0, "y": 0}],
            "action": {"type": "unload", "cargo_id": 2, "position": {"x": 1, "y": 0}},
        }),
        json!({"type": "moveUnit", "unit_id": 1, "path": [{"x": 300, "y": 0}]}),
    ] {
        assert!(
            matches!(
                read_seat_command(&server, &malformed),
                Err(SeatCommandError::Malformed(_))
            ),
            "{malformed}"
        );
    }
}

/// A move names at most as many steps as the board has tiles, since any more
/// must revisit one or leave the board. A longer one is refused before the
/// match looks at a step of it.
#[test]
fn a_path_longer_than_the_board_is_refused_before_the_match_reads_it() {
    let (width, height) = (5_u8, 4_u8);
    let server = GameServer::new(two_player_setup(width, height)).unwrap();
    let limit = usize::from(width) * usize::from(height);
    let snake = |length: usize| -> Value {
        let path: Vec<Tile> = (0..length)
            .map(|step| {
                let row = step / 256;
                let column = if row % 2 == 0 {
                    step % 256
                } else {
                    255 - step % 256
                };
                Tile::from(Pos::new(column as u8, row as u8))
            })
            .collect();
        serde_json::to_value(GameCommand::MoveUnit {
            unit_id: ServerUnitId(1),
            path,
            action: None,
        })
        .unwrap()
    };

    read_seat_command(&server, &snake(limit)).unwrap();
    assert_eq!(
        read_seat_command(&server, &snake(limit + 1)),
        Err(SeatCommandError::PathTooLong {
            length: limit + 1,
            limit,
        })
    );
    // As long a path as fits in a websocket frame.
    let long = snake(60_000);
    assert_eq!(
        read_seat_command(&server, &long),
        Err(SeatCommandError::PathTooLong {
            length: 60_000,
            limit,
        })
    );
    // Spelled as an array the path has no key to bound it by, so the array is
    // refused before a step of it is read.
    let spelled_as_array = json!(["moveUnit", long["unit_id"], long["path"]]);
    serde_json::from_value::<GameCommand>(spelled_as_array.clone())
        .expect("serde reads the array as the move");
    assert_eq!(
        read_seat_command(&server, &spelled_as_array),
        Err(SeatCommandError::NotCanonical)
    );
}
