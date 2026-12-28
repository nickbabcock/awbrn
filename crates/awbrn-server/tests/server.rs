use std::num::NonZeroU8;

use awbrn_map::{AwbrnMap, Deployment, Dimensions, Pos, Tile};
use awbrn_types::{
    Faction as TerrainFaction, GraphicalTerrain, MissileSiloStatus, PlayerFaction, Property,
    SeaDirection, ShoalDirection, Unit, UnitExt, VisualHp,
};

use awbrn_server::{
    Co, CommandError, GameCommand, GameServer, GameSetup, ObservedStep, PlayerId, PlayerSetup,
    PostMoveAction, PowerLevel, ReplayError, ReplayEventError, SeatOutcome, SeatResultReason,
    ServerUnitId, SetupError, StoredActionEvent, reconstruct_from_events, state_from_setup,
};
use awvm::ruleset::VictoryReason;
use awvm::semantic::{
    Concealment, Location, Observation, ObservedEvent, ObservedTransition, ObservedUnit,
    ObservedUnitRef, PlayerStatus, UnitId,
};

/// A server unit id as an observation names one of the recipient's own units.
fn vm_unit(id: ServerUnitId) -> UnitId {
    UnitId::new(u32::try_from(id.0).expect("server unit ids fit the VM's"))
}

/// The server unit id of one of the recipient's own units.
fn server_id(unit: &ObservedUnit) -> ServerUnitId {
    match unit.reference {
        ObservedUnitRef::Friendly { unit } => ServerUnitId(u64::from(unit.get())),
        ObservedUnitRef::Enemy { .. } => panic!("an enemy unit carries no id: {unit:?}"),
    }
}

/// One seat's share of a command.
fn seat_share(step: &ObservedStep, player: PlayerId) -> &ObservedTransition {
    step.seats
        .iter()
        .find(|(seat, _)| *seat == player)
        .map(|(_, transition)| transition)
        .expect("every seat has a share of every command")
}

/// A seat's own board, which every seat of the match has.
fn board_of(server: &GameServer, player: PlayerId) -> Observation {
    server
        .player_observation(player)
        .expect("every seat has a board")
}

/// The unit an observation shows standing at `position`.
fn unit_at(observation: &Observation, position: Pos) -> Option<&ObservedUnit> {
    observation
        .units
        .iter()
        .find(|unit| unit.location == Location::Board { position })
}

/// One of the recipient's own units, wherever it is.
fn own_unit(observation: &Observation, id: ServerUnitId) -> Option<&ObservedUnit> {
    observation
        .units
        .iter()
        .find(|unit| unit.reference == ObservedUnitRef::Friendly { unit: vm_unit(id) })
}

/// Where one of the recipient's own units stands, or `None` for one that is
/// carried or gone.
fn position_of(observation: &Observation, id: ServerUnitId) -> Option<Pos> {
    match own_unit(observation, id)?.location {
        Location::Board { position } => Some(position),
        Location::Cargo { .. } => None,
    }
}

/// The HP an observed unit shows, on the 1-10 scale, or `None` where it is
/// hidden from the recipient.
fn shown_hp(unit: &ObservedUnit) -> Option<u8> {
    awbrn_types::GraphicalHp::from(unit.hp)
        .visible()
        .map(|hp| hp.get())
}

/// Whether a seat's share of a command shows it a combat engagement.
fn engaged(share: &ObservedTransition) -> bool {
    share
        .events
        .iter()
        .any(|event| matches!(event, ObservedEvent::CombatEngaged { .. }))
}

/// Whether a seat's share of a command shows it a unit removed.
fn removed(share: &ObservedTransition) -> bool {
    share
        .events
        .iter()
        .any(|event| matches!(event, ObservedEvent::UnitRemoved { .. }))
}

/// The capture points a property at `position` has left, as the recipient
/// sees it: 20 on one nobody has started to capture.
fn capture_points(observation: &Observation, position: Pos) -> Option<u8> {
    observation.board.get(position)?.capture_points
}

/// Who holds the property at `position`, as the recipient sees it.
fn holder(observation: &Observation, position: Pos) -> Option<&str> {
    observation
        .board
        .get(position)?
        .owner
        .player()
        .map(awvm::semantic::PlayerId::as_str)
}

/// Whether a seat's share of a command changed the tile at `position`.
fn tile_changed(share: &ObservedTransition, position: Pos) -> bool {
    share.events.iter().any(
        |event| matches!(event, ObservedEvent::TileChanged { position: at, .. } if *at == position),
    )
}

/// Whether a seat's share of a command signals this public fact.
fn signals(share: &ObservedTransition, kind: awvm::event::PublicEventKind) -> bool {
    share.events.contains(&ObservedEvent::PublicEvent { kind })
}

/// The funds the recipient may know `player` holds.
fn funds_of(observation: &Observation, player: PlayerId) -> Option<u64> {
    let id = awvm::semantic::PlayerId::from(player.0.to_string().as_str());
    observation
        .players
        .iter()
        .find(|candidate| *candidate.id() == id)
        .and_then(|candidate| candidate.funds())
}

fn attack_command(unit_id: ServerUnitId, path: Vec<Pos>, target: Pos) -> GameCommand {
    GameCommand::MoveUnit {
        unit_id,
        path: tiles(path),
        action: Some(PostMoveAction::Attack {
            target: target.into(),
        }),
    }
}

fn capture_command(unit_id: ServerUnitId, position: Pos) -> GameCommand {
    GameCommand::MoveUnit {
        unit_id,
        path: vec![position.into()],
        action: Some(PostMoveAction::Capture),
    }
}

fn action_command(unit_id: ServerUnitId, path: Vec<Pos>, action: PostMoveAction) -> GameCommand {
    GameCommand::MoveUnit {
        unit_id,
        path: tiles(path),
        action: Some(action),
    }
}

/// A path as the wire spells it.
fn tiles(path: Vec<Pos>) -> Vec<Tile> {
    path.into_iter().map(Tile::from).collect()
}

fn unload_command(
    transport_id: ServerUnitId,
    cargo_id: ServerUnitId,
    position: Pos,
) -> GameCommand {
    GameCommand::Unload {
        transport_id,
        cargo_id,
        position: position.into(),
    }
}

fn build_command(position: Pos, unit_type: Unit) -> GameCommand {
    GameCommand::Build {
        position: position.into(),
        unit_type,
    }
}

fn submit_and_store(
    server: &mut GameServer,
    events: &mut Vec<StoredActionEvent>,
    player: PlayerId,
    command: GameCommand,
) -> ObservedStep {
    let result = server.submit_command(player, command.clone()).unwrap();
    events.push(StoredActionEvent {
        player,
        command,
        random: server.last_random().to_vec(),
    });
    result
}

fn expect_replay_error(setup: GameSetup, events: &[StoredActionEvent]) -> ReplayError {
    match reconstruct_from_events(setup, events) {
        Ok(_) => panic!("replay unexpectedly succeeded"),
        Err(error) => error,
    }
}

fn two_player_setup(width: u8, height: u8) -> GameSetup {
    GameSetup {
        map: AwbrnMap::new(Dimensions::new(width, height), GraphicalTerrain::Plain),
        players: vec![
            PlayerSetup {
                faction: PlayerFaction::OrangeStar,
                team: None,
                starting_funds: 1000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
            PlayerSetup {
                faction: PlayerFaction::BlueMoon,
                team: None,
                starting_funds: 1000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
        ],
        fog_enabled: false,
        rng_seed: awbrn_server::MatchSeed::from_u64(0),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    }
}

fn two_player_setup_with_funds(width: u8, height: u8, p1_funds: u32) -> GameSetup {
    let mut setup = two_player_setup(width, height);
    setup.players[0].starting_funds = p1_funds;
    setup
}

#[test]
fn state_conversion_starts_with_deployed_units() {
    let mut setup = two_player_setup(5, 3);
    setup
        .map
        .deploy(
            Pos::new(3, 2),
            Deployment {
                unit: Unit::Infantry,
                hp: VisualHp::new(4),
                faction: PlayerFaction::BlueMoon,
            },
        )
        .expect("the tile is on the board and empty");

    let state = state_from_setup(&setup).expect("the setup is valid");
    let second = state
        .players
        .seats()
        .nth(1)
        .map(|(seat, _)| seat)
        .expect("the setup has two players");
    let units: Vec<_> = state.units.iter().collect();

    assert_eq!(units.len(), 1);
    assert_eq!(units[0].owner, second);
    assert_eq!(units[0].hp, 40);
    assert_eq!(state.next_unit_id, Some(2));
}

fn set_property(setup: &mut GameSetup, position: Pos, property: Property) {
    setup
        .map
        .set_terrain(position, GraphicalTerrain::Property(property));
}

fn replay_combat_setup() -> GameSetup {
    let mut setup = two_player_setup(5, 3);
    setup.players[0].starting_funds = 50_000;
    setup.players[1].starting_funds = 50_000;
    set_property(
        &mut setup,
        Pos::new(0, 0),
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    set_property(
        &mut setup,
        Pos::new(2, 0),
        Property::City(TerrainFaction::Neutral),
    );
    set_property(
        &mut setup,
        Pos::new(3, 0),
        Property::Base(TerrainFaction::Player(PlayerFaction::BlueMoon)),
    );
    setup
}

fn valid_attack_replay_prefix() -> (GameSetup, Vec<StoredActionEvent>) {
    let setup = replay_combat_setup();
    let mut server = GameServer::new(setup.clone()).unwrap();
    let mut events = Vec::new();

    submit_and_store(
        &mut server,
        &mut events,
        p1(),
        build_command(Pos::new(0, 0), Unit::Infantry),
    );
    submit_and_store(&mut server, &mut events, p1(), GameCommand::EndTurn);
    submit_and_store(
        &mut server,
        &mut events,
        p2(),
        build_command(Pos::new(3, 0), Unit::Infantry),
    );
    submit_and_store(&mut server, &mut events, p2(), GameCommand::EndTurn);
    submit_and_store(
        &mut server,
        &mut events,
        p1(),
        action_command(
            ServerUnitId(1),
            vec![Pos::new(0, 0), Pos::new(1, 0)],
            PostMoveAction::Wait,
        ),
    );
    submit_and_store(&mut server, &mut events, p1(), GameCommand::EndTurn);
    submit_and_store(&mut server, &mut events, p2(), GameCommand::EndTurn);

    (setup, events)
}

fn allied_player_setup(width: u8, height: u8) -> GameSetup {
    GameSetup {
        map: AwbrnMap::new(Dimensions::new(width, height), GraphicalTerrain::Plain),
        players: vec![
            PlayerSetup {
                faction: PlayerFaction::OrangeStar,
                team: Some(NonZeroU8::new(1).unwrap()),
                starting_funds: 1000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
            PlayerSetup {
                faction: PlayerFaction::BlueMoon,
                team: Some(NonZeroU8::new(1).unwrap()),
                starting_funds: 1000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
        ],
        fog_enabled: false,
        rng_seed: awbrn_server::MatchSeed::from_u64(0),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    }
}

fn three_player_setup(width: u8, height: u8) -> GameSetup {
    let mut setup = two_player_setup(width, height);
    setup.players.push(PlayerSetup {
        faction: PlayerFaction::GreenEarth,
        team: None,
        starting_funds: 1000,
        co: Co::Andy,
        unit_bans: Vec::new(),
    });
    setup
}

fn p1() -> PlayerId {
    PlayerId(0)
}

fn p2() -> PlayerId {
    PlayerId(1)
}

fn p3() -> PlayerId {
    PlayerId(2)
}

#[test]
fn state_conversion_rejects_empty_player_setup() {
    let setup = GameSetup {
        map: AwbrnMap::new(Dimensions::new(5, 5), GraphicalTerrain::Plain),
        players: Vec::new(),
        fog_enabled: false,
        rng_seed: awbrn_server::MatchSeed::from_u64(0),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    };
    let err = state_from_setup(&setup).unwrap_err();

    assert_eq!(
        err,
        SetupError::InvalidPlayers {
            reason: "game must contain at least one player".into(),
        }
    );
}

#[test]
fn state_conversion_rejects_more_than_255_players() {
    let setup = GameSetup {
        map: AwbrnMap::new(Dimensions::new(5, 5), GraphicalTerrain::Plain),
        players: vec![
            PlayerSetup {
                faction: PlayerFaction::OrangeStar,
                team: None,
                starting_funds: 1000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            };
            256
        ],
        fog_enabled: false,
        rng_seed: awbrn_server::MatchSeed::from_u64(0),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    };
    let err = state_from_setup(&setup).unwrap_err();

    assert_eq!(
        err,
        SetupError::InvalidPlayers {
            reason: "game supports at most 255 players, got 256".into(),
        }
    );
}

/// A board past the VM's coordinate domain is no longer a runtime error here:
/// a map holds VM coordinates, so an oversized one cannot be built to hand to
/// the server. The rejection now happens where the dimensions are still
/// untrusted numbers, which `awbrn-map`'s
/// `validate_rejects_dimensions_wider_than_the_vm_board` covers. What is left
/// to check on this side is that the widest board the type admits is accepted.
#[test]
fn server_accepts_the_widest_map_the_vm_can_address() {
    let setup = two_player_setup(u8::MAX, 1);
    let state = state_from_setup(&setup).expect("the widest board is a valid map");

    assert_eq!(state.board.width(), u8::MAX);
    assert_eq!(state.board.height(), 1);
    GameServer::new(setup).unwrap();
}

#[test]
fn create_server_and_spawn_unit() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let id = server.spawn_unit(
        Pos::new(2, 2),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    assert_eq!(id, ServerUnitId(1));

    let board = board_of(&server, p1());
    assert_eq!(board.units.len(), 1);
    let unit = unit_at(&board, Pos::new(2, 2)).expect("the spawned unit");
    assert_eq!(server_id(unit), id);
    assert_eq!(unit.kind, awbrn_types::Unit::Infantry);
    assert_eq!(shown_hp(unit), Some(10));
    assert_eq!(unit.fuel, 99); // Infantry max fuel
    assert_eq!(funds_of(&board, p1()), Some(1000));
    assert_eq!(board.turn.day, 1);
    assert_eq!(board.turn.active_player.as_str(), "0");
}

#[test]
fn sonja_unit_hp_is_hidden_only_from_opponents() {
    let mut setup = two_player_setup(3, 1);
    setup.players[0].co = Co::Sonja;
    let mut server = GameServer::new(setup).unwrap();
    let unit = server.spawn_unit(Pos::new(1, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(2, 0), Unit::Infantry, PlayerFaction::BlueMoon);

    let own_hp = shown_hp(unit_at(&board_of(&server, p1()), Pos::new(1, 0)).unwrap());
    let opponent_hp = shown_hp(unit_at(&board_of(&server, p2()), Pos::new(1, 0)).unwrap());

    assert_eq!(own_hp, Some(10));
    assert_eq!(opponent_hp, None);

    let step = server
        .submit_command(
            p1(),
            attack_command(unit, vec![Pos::new(1, 0)], Pos::new(2, 0)),
        )
        .unwrap();
    let seen = seat_share(&step, p2());
    assert!(
        seen.events
            .iter()
            .any(|event| matches!(event, ObservedEvent::CombatEngaged { .. })),
        "the opponent sees the adjacent combat: {:?}",
        seen.events
    );
    let attacker = unit_at(&seen.post, Pos::new(1, 0)).expect("the attacker survives");
    assert_eq!(shown_hp(attacker), None, "Sonja's attacker stays hidden");
    let defender = unit_at(&seen.post, Pos::new(2, 0)).expect("the defender survives");
    assert!(
        shown_hp(defender).is_some_and(|hp| hp < 10),
        "the opponent sees its own unit's damage: {defender:?}"
    );
    assert_eq!(
        Some(defender),
        unit_at(&board_of(&server, p2()), Pos::new(2, 0)),
        "the share's post-state is the seat's board"
    );
}

#[test]
fn delete_unit_rejects_an_owned_unit_after_it_acts() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let deleted = server.spawn_unit(
        Pos::new(1, 1),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(2, 1),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    server
        .submit_command(
            p1(),
            action_command(deleted, vec![Pos::new(1, 1)], PostMoveAction::Wait),
        )
        .unwrap();
    let error = server
        .submit_command(p1(), GameCommand::DeleteUnit { unit_id: deleted })
        .unwrap_err();

    assert_eq!(error, CommandError::UnitAlreadyActed(deleted));
    assert!(own_unit(&board_of(&server, p1()), deleted).is_some());
}

#[test]
fn delete_unit_removes_a_ready_owned_unit() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let deleted = server.spawn_unit(
        Pos::new(1, 1),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(2, 1),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    let step = server
        .submit_command(p1(), GameCommand::DeleteUnit { unit_id: deleted })
        .unwrap();

    assert!(own_unit(&board_of(&server, p1()), deleted).is_none());
    let share = seat_share(&step, p1());
    assert!(own_unit(&share.post, deleted).is_none());
    assert!(!share.events.is_empty(), "the owner is told the unit went");
}

#[test]
fn player_observation_returns_none_for_unknown_player() {
    let server = GameServer::new(two_player_setup(2, 2)).unwrap();

    assert!(server.player_observation(PlayerId(99)).is_none());
}

#[test]
fn build_infantry_from_owned_base_deducts_funds_and_spawns_unit() {
    let base = Pos::new(0, 0);
    let mut setup = two_player_setup(3, 3);
    set_property(
        &mut setup,
        base,
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut server = GameServer::new(setup).unwrap();

    let step = server
        .submit_command(p1(), build_command(base, Unit::Infantry))
        .unwrap();

    let p1_share = seat_share(&step, p1());
    // The base pays 1,000 of day-one income on top of the starting purse, so
    // the 1,000 the infantry costs leaves the starting purse behind.
    assert_eq!(funds_of(&p1_share.post, p1()), Some(1000));
    let built = unit_at(&p1_share.post, base).expect("owner should see the built unit");
    assert_eq!(built.kind, Unit::Infantry);
    assert_eq!(shown_hp(built), Some(10));
    assert_eq!(built.fuel, u64::from(Unit::Infantry.max_fuel()));
    assert_eq!(built.ammo, u64::from(Unit::Infantry.max_ammo()));
    assert!(
        p1_share
            .events
            .iter()
            .any(|event| matches!(event, ObservedEvent::UnitAppeared { .. })),
        "the owner is told of the build: {:?}",
        p1_share.events
    );

    let board = board_of(&server, p1());
    assert_eq!(funds_of(&board, p1()), Some(1000));
    assert_eq!(unit_at(&board, base), Some(built));
}

#[test]
fn built_unit_cannot_act_until_next_turn_and_id_is_registered() {
    let base = Pos::new(0, 0);
    let mut setup = two_player_setup(3, 3);
    set_property(
        &mut setup,
        base,
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut server = GameServer::new(setup).unwrap();

    let step = server
        .submit_command(p1(), build_command(base, Unit::Infantry))
        .unwrap();
    let built_id = server_id(
        unit_at(&seat_share(&step, p1()).post, base).expect("owner should see the built unit"),
    );

    let err = server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id: built_id,
                path: vec![base.into(), Tile::new(1, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap_err();
    assert!(matches!(err, CommandError::UnitAlreadyActed(id) if id == built_id));

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id: built_id,
                path: vec![base.into(), Tile::new(1, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .expect("built unit id should be registered and active next turn");
}

#[test]
fn build_rejects_insufficient_funds() {
    let base = Pos::new(0, 0);
    let mut setup = two_player_setup_with_funds(3, 3, 1000);
    set_property(
        &mut setup,
        base,
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut server = GameServer::new(setup).unwrap();

    let err = server
        .submit_command(p1(), build_command(base, Unit::Mech))
        .unwrap_err();

    // 1,000 of starting funds and 1,000 of day-one income from the base.
    assert!(matches!(
        err,
        CommandError::InsufficientFunds {
            cost: 3000,
            available: 2000
        }
    ));
}

#[test]
fn activate_power_rejects_insufficient_charge() {
    let mut server = GameServer::new(two_player_setup(3, 3)).unwrap();

    let err = server
        .submit_command(
            p1(),
            GameCommand::ActivatePower {
                level: PowerLevel::Cop,
            },
        )
        .unwrap_err();

    assert_eq!(
        err,
        CommandError::InsufficientPower {
            cost: 27_000,
            available: 0
        }
    );
}

#[test]
fn build_rejects_occupied_facility() {
    let base = Pos::new(0, 0);
    let mut setup = two_player_setup(3, 3);
    set_property(
        &mut setup,
        base,
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut server = GameServer::new(setup).unwrap();
    server.spawn_unit(base, Unit::Infantry, PlayerFaction::OrangeStar);

    let err = server
        .submit_command(p1(), build_command(base, Unit::Infantry))
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidBuildLocation));
}

#[test]
fn build_rejects_unit_domain_that_facility_cannot_produce() {
    let base = Pos::new(0, 0);
    let mut setup = two_player_setup_with_funds(3, 3, 30000);
    set_property(
        &mut setup,
        base,
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut server = GameServer::new(setup).unwrap();

    let err = server
        .submit_command(p1(), build_command(base, Unit::Battleship))
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidBuildLocation));
}

#[test]
fn build_rejects_facility_not_owned_by_player() {
    let neutral_base = Pos::new(0, 0);
    let enemy_base = Pos::new(1, 0);
    let mut setup = two_player_setup(3, 3);
    set_property(
        &mut setup,
        neutral_base,
        Property::Base(TerrainFaction::Neutral),
    );
    set_property(
        &mut setup,
        enemy_base,
        Property::Base(TerrainFaction::Player(PlayerFaction::BlueMoon)),
    );
    let mut server = GameServer::new(setup).unwrap();

    let neutral_err = server
        .submit_command(p1(), build_command(neutral_base, Unit::Infantry))
        .unwrap_err();
    let enemy_err = server
        .submit_command(p1(), build_command(enemy_base, Unit::Infantry))
        .unwrap_err();

    assert!(matches!(neutral_err, CommandError::InvalidBuildLocation));
    assert!(matches!(enemy_err, CommandError::InvalidBuildLocation));
}

#[test]
fn build_supports_airport_and_port_domains() {
    let airport = Pos::new(0, 0);
    let port = Pos::new(1, 0);
    let mut setup = two_player_setup_with_funds(3, 3, 20000);
    set_property(
        &mut setup,
        airport,
        Property::Airport(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    set_property(
        &mut setup,
        port,
        Property::Port(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut server = GameServer::new(setup).unwrap();

    server
        .submit_command(p1(), build_command(airport, Unit::TCopter))
        .unwrap();
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(p1(), build_command(port, Unit::Lander))
        .unwrap();

    let board = board_of(&server, p1());
    assert_eq!(
        unit_at(&board, airport).map(|unit| unit.kind),
        Some(Unit::TCopter)
    );
    assert_eq!(
        unit_at(&board, port).map(|unit| unit.kind),
        Some(Unit::Lander)
    );
    // AWVM applies the normative turn-start income hook twice before the
    // second build, once at match initialization for day one and once at the
    // boundary that opens day two: the airport and port contribute 2,000 funds
    // each time.
    assert_eq!(funds_of(&board, p1()), Some(7000));
}

#[test]
fn build_fog_update_reveals_unit_only_when_opponent_has_vision() {
    let base = Pos::new(0, 0);
    let mut visible_setup = two_player_setup(5, 1);
    visible_setup.fog_enabled = true;
    set_property(
        &mut visible_setup,
        base,
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut visible_server = GameServer::new(visible_setup).unwrap();
    visible_server.spawn_unit(Pos::new(2, 0), Unit::Infantry, PlayerFaction::BlueMoon);

    let visible_step = visible_server
        .submit_command(p1(), build_command(base, Unit::Infantry))
        .unwrap();
    let p2_visible = seat_share(&visible_step, p2());
    assert!(p2_visible.events.iter().any(|event| matches!(
        event,
        ObservedEvent::UnitAppeared { unit, position }
            if *position == base && unit.kind == Unit::Infantry
    )));
    assert_eq!(
        unit_at(&p2_visible.post, base).map(|unit| unit.kind),
        Some(Unit::Infantry)
    );

    let mut hidden_setup = two_player_setup(8, 8);
    hidden_setup.fog_enabled = true;
    set_property(
        &mut hidden_setup,
        base,
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let mut hidden_server = GameServer::new(hidden_setup).unwrap();
    hidden_server.spawn_unit(Pos::new(7, 7), Unit::Infantry, PlayerFaction::BlueMoon);

    let hidden_step = hidden_server
        .submit_command(p1(), build_command(base, Unit::Infantry))
        .unwrap();
    let p2_hidden = seat_share(&hidden_step, p2());
    assert!(
        !p2_hidden
            .events
            .iter()
            .any(|event| matches!(event, ObservedEvent::UnitAppeared { .. })),
        "{:?}",
        p2_hidden.events
    );
    assert_eq!(unit_at(&p2_hidden.post, base), None);
    assert_eq!(
        funds_of(&p2_hidden.post, p1()),
        None,
        "the builder's funds stay hidden under fog"
    );
}

#[test]
fn move_unit_updates_position() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let unit_id = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    let step = server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id,
                path: vec![Tile::new(0, 0), Tile::new(1, 0), Tile::new(2, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap();

    // Verify unit moved.
    let board = board_of(&server, p1());
    let unit = own_unit(&board, unit_id).unwrap();
    assert_eq!(
        unit.location,
        Location::Board {
            position: Pos::new(2, 0)
        }
    );

    // Verify fuel consumed (2 tiles moved).
    assert_eq!(unit.fuel, 97);

    // Verify the update was sent to both players.
    assert_eq!(step.seats.len(), 2);
    let transition = seat_share(&step, p1());
    assert!(transition.events.iter().any(|event| {
        matches!(
            event,
            ObservedEvent::UnitMoved {
                unit: ObservedUnitRef::Friendly { .. },
                from,
                to,
                ..
            } if *from == awvm::semantic::Pos::new(0, 0)
                && *to == awvm::semantic::Pos::new(2, 0)
        )
    }));
    assert_eq!(
        board, transition.post,
        "the websocket bootstrap and incremental transition must use the same projection"
    );
}

#[test]
fn move_unit_deactivates_it() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let unit_id = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id,
                path: vec![Tile::new(0, 0), Tile::new(1, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap();

    // Trying to move again should fail.
    let err = server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id,
                path: vec![Tile::new(1, 0), Tile::new(2, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::UnitAlreadyActed(_)));
}

#[test]
fn not_your_turn_rejected() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let unit_id = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    // Player 2 tries to act during player 1's turn.
    let err = server
        .submit_command(
            p2(),
            GameCommand::MoveUnit {
                unit_id,
                path: vec![Tile::new(0, 0), Tile::new(1, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::NotYourTurn));
}

#[test]
fn cannot_move_enemy_unit() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let enemy_unit = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    // Player 1 tries to move player 2's unit.
    let err = server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id: enemy_unit,
                path: vec![Tile::new(0, 0), Tile::new(1, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidUnit(_)));
}

#[test]
fn end_turn_switches_active_player() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let step = server.submit_command(p1(), GameCommand::EndTurn).unwrap();

    // Check turn changed.
    let board = board_of(&server, p2());
    assert_eq!(board.turn.active_player.as_str(), "1");
    assert_eq!(board.turn.day, 1); // Still day 1 (player 2's first turn).

    // Check the update indicates a turn change.
    let share = seat_share(&step, p2());
    assert!(signals(share, awvm::event::PublicEventKind::TurnSelected));
    assert!(!signals(share, awvm::event::PublicEventKind::DayAdvanced));
    assert_eq!(share.post.turn.active_player.as_str(), "1");
}

#[test]
fn full_round_increments_day() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    // Player 1 ends turn.
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();

    // Player 2 ends turn → wraps around to player 1, new day.
    let step = server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    let board = board_of(&server, p1());
    assert_eq!(board.turn.day, 2);
    assert_eq!(board.turn.active_player.as_str(), "0");

    let share = seat_share(&step, p1());
    assert!(signals(share, awvm::event::PublicEventKind::DayAdvanced));
    assert_eq!(share.post.turn.day, 2);
}

#[test]
fn end_turn_reactivates_next_player_units() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    // Spawn a unit for player 2.
    let p2_unit = server.spawn_unit(
        Pos::new(3, 3),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    // Player 1 ends turn.
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();

    // Player 2's unit should be active: submitting a move should succeed.
    server
        .submit_command(
            p2(),
            GameCommand::MoveUnit {
                unit_id: p2_unit,
                path: vec![Tile::new(3, 3), Tile::new(4, 3)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .expect("unit should be active after end turn");
}

#[test]
fn move_with_no_displacement_still_deactivates() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let unit_id = server.spawn_unit(
        Pos::new(2, 2),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    // "Move" to the same position (wait in place).
    server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id,
                path: vec![Tile::new(2, 2)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap();

    // Unit should be at the same position but deactivated.
    assert_eq!(
        own_unit(&board_of(&server, p1()), unit_id).map(|unit| unit.location),
        Some(Location::Board {
            position: Pos::new(2, 2)
        })
    );

    // Should not be able to act again.
    let err = server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id,
                path: vec![Tile::new(2, 2), Tile::new(3, 2)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap_err();
    assert!(matches!(err, CommandError::UnitAlreadyActed(_)));
}

#[test]
fn invalid_path_start_rejected() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let unit_id = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    // Path starts at wrong position.
    let err = server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id,
                path: vec![Tile::new(1, 1), Tile::new(2, 1)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidPath { .. }));
}

#[test]
fn fog_hides_enemy_units() {
    let mut setup = two_player_setup(10, 1);
    setup.fog_enabled = true;

    let mut server = GameServer::new(setup).unwrap();

    // Player 1 unit at (0,0) with vision 2.
    server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    // Player 2 unit at (5,0) -- outside player 1's vision.
    server.spawn_unit(
        Pos::new(5, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    let p1_board = board_of(&server, p1());
    // Player 1 should see their own unit but not the enemy.
    assert_eq!(p1_board.units.len(), 1);
    assert!(unit_at(&p1_board, Pos::new(0, 0)).is_some());

    let p2_board = board_of(&server, p2());
    // Player 2 should see their own unit but not player 1's.
    assert_eq!(p2_board.units.len(), 1);
    assert!(unit_at(&p2_board, Pos::new(5, 0)).is_some());
}

#[test]
fn fog_reveals_units_within_vision() {
    let mut setup = two_player_setup(5, 1);
    setup.fog_enabled = true;

    let mut server = GameServer::new(setup).unwrap();

    // Player 1 unit at (0,0).
    server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    // Player 2 unit at (2,0) -- within player 1's vision (infantry vision = 2).
    server.spawn_unit(
        Pos::new(2, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    // Player 1 should see both units.
    assert_eq!(board_of(&server, p1()).units.len(), 2);
}

#[test]
fn allied_units_are_friendly_to_each_seat_of_the_team() {
    let mut server = GameServer::new(GameSetup {
        map: AwbrnMap::new(Dimensions::new(5, 5), GraphicalTerrain::Plain),
        players: vec![
            PlayerSetup {
                faction: PlayerFaction::OrangeStar,
                team: Some(NonZeroU8::new(1).unwrap()),
                starting_funds: 1000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
            PlayerSetup {
                faction: PlayerFaction::BlueMoon,
                team: Some(NonZeroU8::new(1).unwrap()),
                starting_funds: 1000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
        ],
        fog_enabled: false,
        rng_seed: awbrn_server::MatchSeed::from_u64(0),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    })
    .unwrap();

    server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    let allied = server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Tank,
        PlayerFaction::BlueMoon,
    );

    let board = board_of(&server, p1());
    let shown = unit_at(&board, Pos::new(1, 0)).unwrap();
    assert_eq!(
        shown.reference,
        ObservedUnitRef::Friendly {
            unit: vm_unit(allied)
        },
        "a teammate's unit is the seat's own team's"
    );
    assert_eq!(shown_hp(shown), Some(10));
}

// ── Attack integration tests ──────────────────────────────────────────────────

#[test]
fn attack_kills_defender() {
    // MegaTank primary vs Infantry = 195 base damage. On plain (1 star) with Andy
    // the minimum damage (luck=0) is 195 * 89/100 = 173, capped at 100, which kills.
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::MegaTank,
        PlayerFaction::OrangeStar,
    );
    let defender = server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    let step = server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap();

    // Defender should no longer appear in p2's view.
    assert!(
        own_unit(&board_of(&server, p2()), defender).is_none(),
        "defender should be destroyed"
    );

    // p2's share shows the fight, and the defender removed by it.
    let share = seat_share(&step, p2());
    assert!(engaged(share));
    assert!(share.events.iter().any(|event| matches!(
        event,
        ObservedEvent::UnitRemoved { unit, .. }
            if *unit == ObservedUnitRef::Friendly { unit: vm_unit(defender) }
    )));
    assert_eq!(unit_at(&share.post, Pos::new(1, 0)), None);
}

/// Under Sonja's Counter Break the defender fires first. The engagement each
/// seat is shown still names the unit that attacked as the attacker.
#[test]
fn a_counter_fired_first_still_names_the_unit_that_attacked() {
    let mut setup = two_player_setup(2, 4);
    setup.players[1].co = Co::Sonja;
    let mut server = GameServer::new(setup).unwrap();
    let rows = (0..4u8)
        .map(|y| {
            let red = server.spawn_unit(Pos::new(0, y), Unit::MegaTank, PlayerFaction::OrangeStar);
            let blue = server.spawn_unit(Pos::new(1, y), Unit::MegaTank, PlayerFaction::BlueMoon);
            (red, blue)
        })
        .collect::<Vec<_>>();

    // Day one: the hits Sonja's tanks take charge her Super Power.
    for (y, (red, _)) in rows.iter().enumerate().skip(1) {
        let y = y as u8;
        server
            .submit_command(
                p1(),
                attack_command(*red, vec![Pos::new(0, y)], Pos::new(1, y)),
            )
            .unwrap();
    }
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(
            p2(),
            GameCommand::ActivatePower {
                level: PowerLevel::Scop,
            },
        )
        .expect("three hits on Mega Tanks charge Sonja's Super Power");
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    let (red, blue) = rows[0];
    let step = server
        .submit_command(
            p1(),
            attack_command(red, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap();
    let engagement = |player| {
        seat_share(&step, player)
            .events
            .iter()
            .find_map(|event| match event {
                ObservedEvent::CombatEngaged {
                    attacker,
                    defender,
                    counter_first,
                } => Some((*attacker, *defender, *counter_first)),
                _ => None,
            })
            .expect("both seats see the fight")
    };
    // Each seat knows its own unit by its id, and the other by where it is.
    assert_eq!(
        engagement(p1()),
        (
            ObservedUnitRef::Friendly { unit: vm_unit(red) },
            ObservedUnitRef::Enemy {
                position: Pos::new(1, 0)
            },
            true
        ),
        "the defender fired first, and the attacker is still red's"
    );
    assert_eq!(
        engagement(p2()),
        (
            ObservedUnitRef::Enemy {
                position: Pos::new(0, 0)
            },
            ObservedUnitRef::Friendly {
                unit: vm_unit(blue)
            },
            true
        )
    );
}

#[test]
fn attack_reduces_hp_without_killing() {
    // Infantry primary vs Infantry on plain: base = 55, damage < 100, both survive.
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    let _defender = server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    let step = server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap();

    let p1_board = board_of(&server, p1());

    // Both units should still exist.
    assert_eq!(p1_board.units.len(), 2);

    // Defender should have less than full HP.
    let defender_unit = unit_at(&p1_board, Pos::new(1, 0)).unwrap();
    assert!(
        shown_hp(defender_unit).is_some_and(|hp| hp < 10),
        "defender should have taken damage"
    );

    // The fight is shown to both players, and both units live through it.
    for player in [p1(), p2()] {
        let share = seat_share(&step, player);
        assert!(engaged(share), "{player:?}");
        assert!(!removed(share), "{player:?}");
    }
    // Each player is sent the exact HP of their own unit only, and a watcher
    // that of neither.
    for (audience, position, exact) in [
        (p1(), Pos::new(0, 0), true),
        (p1(), Pos::new(1, 0), false),
        (p2(), Pos::new(0, 0), false),
        (p2(), Pos::new(1, 0), true),
    ] {
        let unit = unit_at(&seat_share(&step, audience).post, position).unwrap();
        assert_eq!(unit.hp.exact().is_some(), exact, "{audience:?} {position}");
        assert!(shown_hp(unit).is_some(), "{audience:?} {position}");
    }
    let watched = server.spectator_observation().unwrap();
    assert!(
        watched
            .units
            .iter()
            .all(|unit| unit.hp.exact().is_none() && shown_hp(unit).is_some())
    );
    let share = seat_share(&step, p1());
    assert!(
        unit_at(&share.post, Pos::new(1, 0))
            .and_then(shown_hp)
            .is_some_and(|hp| hp > 0),
        "defender should still have HP"
    );
    assert!(
        own_unit(&share.post, attacker)
            .and_then(shown_hp)
            .is_some_and(|hp| hp > 0 && hp < 10),
        "attacker should still have HP after counterattack"
    );
    assert!(matches!(
        server.last_random(),
        [
            awvm::random::RandomToken::CombatGoodLuck(_),
            awvm::random::RandomToken::CombatBadLuck(_),
            awvm::random::RandomToken::CombatGoodLuck(_),
            awvm::random::RandomToken::CombatBadLuck(_),
        ]
    ));
}

#[test]
fn indirect_unit_cannot_attack_after_moving() {
    // Artillery is indirect: cannot move then attack.
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Artillery,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(2, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    // Move from (0,0) to (1,0) then try to attack (2,0).
    let err = server
        .submit_command(
            p1(),
            attack_command(
                attacker,
                vec![Pos::new(0, 0), Pos::new(1, 0)],
                Pos::new(2, 0),
            ),
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn indirect_unit_can_attack_without_moving() {
    // Artillery CAN attack without moving (path is just the origin).
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Artillery,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(2, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    // No movement (path = [origin]) then attack at range 2.
    let result = server.submit_command(
        p1(),
        attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(2, 0)),
    );

    assert!(
        result.is_ok(),
        "artillery should be able to attack without moving"
    );
}

#[test]
fn attack_out_of_range_rejected() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(2, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    // Infantry has range 1; target is 2 tiles away.
    let err = server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(2, 0)),
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn cannot_attack_friendly_unit() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    let friendly = server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    let err = server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap_err();

    // Suppress unused variable warning.
    let _ = friendly;
    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn attack_no_weapon_against_type_rejected() {
    // Infantry has no weapon vs Battleship.
    let mut server = GameServer::new(two_player_setup(10, 10)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Battleship,
        PlayerFaction::BlueMoon,
    );

    let err = server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn fogged_indirect_attacker_is_not_disclosed_in_combat_event() {
    let mut setup = two_player_setup(7, 1);
    setup.fog_enabled = true;
    let mut server = GameServer::new(setup).unwrap();
    let attacker = server.spawn_unit(Pos::new(0, 0), Unit::Rocket, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(4, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(5, 0), Unit::Tank, PlayerFaction::BlueMoon);

    let result = server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(5, 0)),
        )
        .unwrap();

    assert!(engaged(seat_share(&result, p1())));
    let p2_share = seat_share(&result, p2());
    assert!(
        !engaged(p2_share),
        "the defender must not learn a fogged indirect attacker's position or HP"
    );
    assert_eq!(unit_at(&p2_share.post, Pos::new(0, 0)), None);
    let told = serde_json::to_string(&p2_share.events).unwrap();
    assert!(
        !told.contains("[0,0]"),
        "the defender was told where the rocket stands: {told}"
    );
}

#[test]
fn attack_no_unit_at_target_rejected() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    // Empty tile.
    let err = server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn primary_weapon_attack_consumes_ammo() {
    // Mech has a bazooka (primary weapon, 3 ammo) that fires against Tanks.
    // After one attack the ammo should drop from 3 to 2.
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();

    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Mech,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Tank,
        PlayerFaction::BlueMoon,
    );

    let initial_ammo = own_unit(&board_of(&server, p1()), attacker).unwrap().ammo;
    assert_eq!(initial_ammo, u64::from(awbrn_types::Unit::Mech.max_ammo()));

    server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap();

    let ammo_after = own_unit(&board_of(&server, p1()), attacker).unwrap().ammo;

    assert_eq!(
        ammo_after,
        initial_ammo - 1,
        "primary weapon should consume 1 ammo"
    );
}

// ── Non-combat post-move action integration tests ────────────────────────────

#[test]
fn special_post_move_actions_reach_awvm() {
    // Manual repair is accepted and routed to move-repair.
    let mut repair_setup = two_player_setup(3, 2);
    repair_setup
        .map
        .set_terrain(Pos::new(0, 0), GraphicalTerrain::Sea(SeaDirection::Sea));
    let mut repair_server = GameServer::new(repair_setup).unwrap();
    let boat = repair_server.spawn_unit(Pos::new(0, 0), Unit::BlackBoat, PlayerFaction::OrangeStar);
    let repair_target =
        repair_server.spawn_unit(Pos::new(1, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    repair_server
        .submit_command(
            p1(),
            action_command(
                boat,
                vec![Pos::new(0, 0)],
                PostMoveAction::Repair {
                    target_id: repair_target.0,
                },
            ),
        )
        .unwrap();

    // Launch consumes the silo and applies its area strike.
    let mut launch_setup = two_player_setup(5, 5);
    launch_setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::MissileSilo(MissileSiloStatus::Loaded),
    );
    let mut launch_server = GameServer::new(launch_setup).unwrap();
    let infantry =
        launch_server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let _victim = launch_server.spawn_unit(Pos::new(3, 3), Unit::Tank, PlayerFaction::BlueMoon);
    launch_server
        .submit_command(
            p1(),
            action_command(
                infantry,
                vec![Pos::new(0, 0)],
                PostMoveAction::Launch {
                    target: Tile::new(3, 3),
                },
            ),
        )
        .unwrap();
    let launch_board = board_of(&launch_server, p1());
    assert_eq!(
        shown_hp(unit_at(&launch_board, Pos::new(3, 3)).unwrap()),
        Some(7)
    );
    assert_eq!(
        launch_board.board.get(Pos::new(0, 0)).unwrap().silo,
        Some(awvm::semantic::Silo::Spent),
        "the silo is spent"
    );

    // Explode removes the bomb after applying damage.
    let mut explode_server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let bomb =
        explode_server.spawn_unit(Pos::new(2, 2), Unit::BlackBomb, PlayerFaction::OrangeStar);
    explode_server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let _blast_victim =
        explode_server.spawn_unit(Pos::new(3, 2), Unit::Tank, PlayerFaction::BlueMoon);
    explode_server
        .submit_command(
            p1(),
            action_command(bomb, vec![Pos::new(2, 2)], PostMoveAction::Explode),
        )
        .unwrap();
    let explode_board = board_of(&explode_server, p1());
    assert!(own_unit(&explode_board, bomb).is_none());
    assert_eq!(
        shown_hp(unit_at(&explode_board, Pos::new(3, 2)).unwrap()),
        Some(5)
    );
}

#[test]
fn supply_restores_self_owned_adjacent_fuel_and_ammo() {
    let mut server = GameServer::new(two_player_setup(5, 3)).unwrap();
    let apc = server.spawn_unit(Pos::new(1, 1), Unit::Apc, PlayerFaction::OrangeStar);
    let infantry = server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let mech = server.spawn_unit(Pos::new(2, 1), Unit::Mech, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(3, 1), Unit::Tank, PlayerFaction::BlueMoon);

    server
        .submit_command(
            p1(),
            action_command(
                infantry,
                vec![Pos::new(0, 0), Pos::new(0, 1)],
                PostMoveAction::Wait,
            ),
        )
        .unwrap();
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    server
        .submit_command(
            p1(),
            attack_command(mech, vec![Pos::new(2, 1)], Pos::new(3, 1)),
        )
        .unwrap();

    let before = board_of(&server, p1());
    let low_fuel = own_unit(&before, infantry).unwrap();
    assert_eq!(
        low_fuel.fuel,
        u64::from(Unit::Infantry.max_fuel()),
        "the adjacent APC automatically supplies at turn start"
    );
    let low_ammo = own_unit(&before, mech).unwrap();
    assert!(low_ammo.ammo < u64::from(Unit::Mech.max_ammo()));

    server
        .submit_command(
            p1(),
            action_command(apc, vec![Pos::new(1, 1)], PostMoveAction::Supply),
        )
        .unwrap();

    let after = board_of(&server, p1());
    let supplied_infantry = own_unit(&after, infantry).unwrap();
    assert_eq!(supplied_infantry.fuel, u64::from(Unit::Infantry.max_fuel()));
    let supplied_mech = own_unit(&after, mech).unwrap();
    assert_eq!(supplied_mech.ammo, u64::from(Unit::Mech.max_ammo()));
}

#[test]
fn supply_without_adjacent_self_owned_units_is_a_valid_noop() {
    let mut server = GameServer::new(allied_player_setup(3, 1)).unwrap();
    let apc = server.spawn_unit(Pos::new(0, 0), Unit::Apc, PlayerFaction::OrangeStar);
    let neighboring_ally =
        server.spawn_unit(Pos::new(1, 0), Unit::Infantry, PlayerFaction::BlueMoon);
    let before = board_of(&server, p1());
    let neighboring_ally_before = own_unit(&before, neighboring_ally).unwrap();
    let resources_before = (neighboring_ally_before.fuel, neighboring_ally_before.ammo);

    server
        .submit_command(
            p1(),
            action_command(apc, vec![Pos::new(0, 0)], PostMoveAction::Supply),
        )
        .unwrap();

    let after = board_of(&server, p1());
    let neighboring_ally_after = own_unit(&after, neighboring_ally).unwrap();
    assert_eq!(
        (neighboring_ally_after.fuel, neighboring_ally_after.ammo),
        resources_before
    );
}

#[test]
fn supply_does_not_restore_allied_teammate_units() {
    let mut server = GameServer::new(allied_player_setup(4, 2)).unwrap();
    let apc = server.spawn_unit(Pos::new(0, 0), Unit::Apc, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(0, 1), Unit::Infantry, PlayerFaction::OrangeStar);
    let allied_infantry =
        server.spawn_unit(Pos::new(2, 0), Unit::Infantry, PlayerFaction::BlueMoon);

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(
            p2(),
            action_command(
                allied_infantry,
                vec![Pos::new(2, 0), Pos::new(1, 0)],
                PostMoveAction::Wait,
            ),
        )
        .unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    let fuel_before = own_unit(&board_of(&server, p1()), allied_infantry)
        .unwrap()
        .fuel;
    assert_eq!(fuel_before, u64::from(Unit::Infantry.max_fuel() - 1));

    server
        .submit_command(
            p1(),
            action_command(apc, vec![Pos::new(0, 0)], PostMoveAction::Supply),
        )
        .unwrap();

    let fuel_after = own_unit(&board_of(&server, p1()), allied_infantry)
        .unwrap()
        .fuel;
    assert_eq!(fuel_after, fuel_before);
}

#[test]
fn load_removes_cargo_from_map_and_unload_restores_it() {
    let mut server = GameServer::new(two_player_setup(5, 1)).unwrap();
    let cargo = server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let apc = server.spawn_unit(Pos::new(1, 0), Unit::Apc, PlayerFaction::OrangeStar);

    server
        .submit_command(
            p1(),
            action_command(
                cargo,
                vec![Pos::new(0, 0), Pos::new(1, 0)],
                PostMoveAction::Load {
                    transport_id: apc.0,
                },
            ),
        )
        .unwrap();

    assert_eq!(
        own_unit(&board_of(&server, p1()), cargo).map(|unit| unit.location),
        Some(Location::Cargo {
            transport: vm_unit(apc),
            slot: 0
        }),
        "loaded cargo should not occupy a map tile"
    );

    server
        .submit_command(p1(), unload_command(apc, cargo, Pos::new(2, 0)))
        .unwrap();

    assert_eq!(
        position_of(&board_of(&server, p1()), cargo),
        Some(Pos::new(2, 0))
    );

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(
            p1(),
            action_command(
                cargo,
                vec![Pos::new(2, 0), Pos::new(3, 0)],
                PostMoveAction::Wait,
            ),
        )
        .expect("unloaded cargo id should remain registered");
}

#[test]
fn spent_transport_can_unload_successive_cargo_units() {
    let mut setup = two_player_setup(5, 3);
    setup
        .map
        .set_terrain(Pos::new(2, 1), GraphicalTerrain::Shoal(ShoalDirection::S));
    let mut server = GameServer::new(setup).unwrap();
    let first = server.spawn_unit(Pos::new(1, 1), Unit::Infantry, PlayerFaction::OrangeStar);
    let transport = server.spawn_unit(Pos::new(2, 1), Unit::BlackBoat, PlayerFaction::OrangeStar);
    let second = server.spawn_unit(Pos::new(3, 1), Unit::Mech, PlayerFaction::OrangeStar);

    for cargo in [first, second] {
        let origin = position_of(&board_of(&server, p1()), cargo).unwrap();
        server
            .submit_command(
                p1(),
                action_command(
                    cargo,
                    vec![origin, Pos::new(2, 1)],
                    PostMoveAction::Load {
                        transport_id: transport.0,
                    },
                ),
            )
            .unwrap();
    }
    server
        .submit_command(
            p1(),
            action_command(transport, vec![Pos::new(2, 1)], PostMoveAction::Wait),
        )
        .unwrap();

    server
        .submit_command(p1(), unload_command(transport, first, Pos::new(2, 0)))
        .unwrap();
    server
        .submit_command(p1(), unload_command(transport, second, Pos::new(2, 2)))
        .unwrap();

    let board = board_of(&server, p1());
    assert_eq!(position_of(&board, first), Some(Pos::new(2, 0)));
    assert_eq!(position_of(&board, second), Some(Pos::new(2, 2)));
}

#[test]
fn load_rejects_full_transport() {
    let mut server = GameServer::new(two_player_setup(5, 1)).unwrap();
    let first = server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let apc = server.spawn_unit(Pos::new(1, 0), Unit::Apc, PlayerFaction::OrangeStar);
    let second = server.spawn_unit(Pos::new(2, 0), Unit::Mech, PlayerFaction::OrangeStar);

    server
        .submit_command(
            p1(),
            action_command(
                first,
                vec![Pos::new(0, 0), Pos::new(1, 0)],
                PostMoveAction::Load {
                    transport_id: apc.0,
                },
            ),
        )
        .unwrap();

    let err = server
        .submit_command(
            p1(),
            action_command(
                second,
                vec![Pos::new(2, 0), Pos::new(1, 0)],
                PostMoveAction::Load {
                    transport_id: apc.0,
                },
            ),
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn post_move_unit_ids_outside_awvm_domain_are_invalid_actions() {
    let actions = [
        PostMoveAction::Load {
            transport_id: u64::from(u32::MAX) + 1,
        },
        PostMoveAction::Join {
            target_id: u64::from(u32::MAX) + 1,
        },
    ];

    for action in actions {
        let mut server = GameServer::new(two_player_setup(2, 1)).unwrap();
        let unit = server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
        let error = server
            .submit_command(p1(), action_command(unit, vec![Pos::new(0, 0)], action))
            .unwrap_err();

        assert!(matches!(error, CommandError::InvalidAction { .. }));
    }

    let mut server = GameServer::new(two_player_setup(2, 1)).unwrap();
    let error = server
        .submit_command(
            p1(),
            GameCommand::Unload {
                transport_id: ServerUnitId(0),
                cargo_id: ServerUnitId(u64::from(u32::MAX) + 1),
                position: Tile::new(1, 0),
            },
        )
        .unwrap_err();
    assert!(matches!(error, CommandError::InvalidAction { .. }));
}

#[test]
fn load_does_not_leak_fogged_destination_coordinates() {
    let mut setup = two_player_setup(4, 1);
    setup.fog_enabled = true;
    let mut server = GameServer::new(setup).unwrap();
    let cargo = server.spawn_unit(Pos::new(1, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let transport = server.spawn_unit(Pos::new(2, 0), Unit::Apc, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(0, 0), Unit::Apc, PlayerFaction::BlueMoon);
    let p2_before = board_of(&server, p2());
    assert!(unit_at(&p2_before, Pos::new(1, 0)).is_some());
    assert!(
        unit_at(&p2_before, Pos::new(2, 0)).is_none(),
        "the transport stands in fog"
    );

    let step = server
        .submit_command(
            p1(),
            action_command(
                cargo,
                vec![Pos::new(1, 0), Pos::new(2, 0)],
                PostMoveAction::Load {
                    transport_id: transport.0,
                },
            ),
        )
        .unwrap();

    let p2_share = seat_share(&step, p2());
    assert!(
        p2_share.events.iter().any(|event| matches!(
            event,
            ObservedEvent::UnitDisappeared { position, .. } if *position == Pos::new(1, 0)
        )),
        "the cargo leaves the enemy's sight: {:?}",
        p2_share.events
    );
    assert!(unit_at(&p2_share.post, Pos::new(1, 0)).is_none());
    let told = serde_json::to_string(&p2_share.events).unwrap();
    assert!(
        !told.contains("[2,0]"),
        "load should not serialize a hidden destination coordinate: {told}"
    );
}

#[test]
fn unload_rejects_occupied_or_impassable_target() {
    let mut setup = two_player_setup(4, 3);
    setup
        .map
        .set_terrain(Pos::new(1, 0), GraphicalTerrain::Sea(SeaDirection::Sea));
    let mut server = GameServer::new(setup).unwrap();
    let cargo = server.spawn_unit(Pos::new(0, 1), Unit::Infantry, PlayerFaction::OrangeStar);
    let apc = server.spawn_unit(Pos::new(1, 1), Unit::Apc, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(2, 1), Unit::Tank, PlayerFaction::OrangeStar);

    server
        .submit_command(
            p1(),
            action_command(
                cargo,
                vec![Pos::new(0, 1), Pos::new(1, 1)],
                PostMoveAction::Load {
                    transport_id: apc.0,
                },
            ),
        )
        .unwrap();

    let occupied_err = server
        .submit_command(p1(), unload_command(apc, cargo, Pos::new(2, 1)))
        .unwrap_err();
    assert!(matches!(occupied_err, CommandError::InvalidAction { .. }));
    assert_eq!(
        position_of(&board_of(&server, p1()), apc),
        Some(Pos::new(1, 1)),
        "a rejected compound move-plus-unload must roll back the move"
    );

    let impassable_err = server
        .submit_command(p1(), unload_command(apc, cargo, Pos::new(1, 0)))
        .unwrap_err();
    assert!(matches!(impassable_err, CommandError::InvalidPath { .. }));
}

#[test]
fn hide_and_unhide_change_what_the_enemy_sees() {
    let mut server = GameServer::new(two_player_setup(5, 1)).unwrap();
    let sub = server.spawn_unit(Pos::new(0, 0), Unit::Sub, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(4, 0), Unit::Infantry, PlayerFaction::BlueMoon);
    assert!(unit_at(&board_of(&server, p2()), Pos::new(0, 0)).is_some());

    let hide_step = server
        .submit_command(
            p1(),
            action_command(sub, vec![Pos::new(0, 0)], PostMoveAction::Hide),
        )
        .unwrap();
    assert_eq!(
        own_unit(&seat_share(&hide_step, p1()).post, sub).map(|unit| unit.concealment),
        Some(Concealment::Hidden),
        "owner update should include the hidden state"
    );
    assert_eq!(
        own_unit(&board_of(&server, p1()), sub).map(|unit| unit.concealment),
        Some(Concealment::Hidden),
        "owner view should keep the hidden unit, hidden"
    );
    assert!(
        unit_at(&seat_share(&hide_step, p2()).post, Pos::new(0, 0)).is_none(),
        "hidden sub should disappear from enemy view when not detected"
    );
    assert!(unit_at(&board_of(&server, p2()), Pos::new(0, 0)).is_none());

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();
    let unhide_step = server
        .submit_command(
            p1(),
            action_command(sub, vec![Pos::new(0, 0)], PostMoveAction::Unhide),
        )
        .unwrap();
    assert_eq!(
        own_unit(&seat_share(&unhide_step, p1()).post, sub).map(|unit| unit.concealment),
        Some(Concealment::Exposed),
        "owner update should include the unhidden state"
    );
    assert_eq!(
        own_unit(&board_of(&server, p1()), sub).map(|unit| unit.concealment),
        Some(Concealment::Exposed)
    );
    let p2_share = seat_share(&unhide_step, p2());
    assert!(
        p2_share.events.iter().any(|event| matches!(
            event,
            ObservedEvent::UnitAppeared { position, .. } if *position == Pos::new(0, 0)
        )),
        "unhidden sub should reappear: {:?}",
        p2_share.events
    );
    assert!(unit_at(&board_of(&server, p2()), Pos::new(0, 0)).is_some());
}

#[test]
fn hide_and_unhide_refresh_detecting_enemy_visible_unit() {
    let mut server = GameServer::new(two_player_setup(3, 1)).unwrap();
    let sub = server.spawn_unit(Pos::new(0, 0), Unit::Sub, PlayerFaction::OrangeStar);
    server.spawn_unit(Pos::new(1, 0), Unit::Infantry, PlayerFaction::BlueMoon);
    let changed_to = |step: &ObservedStep| {
        seat_share(step, p2())
            .events
            .iter()
            .find_map(|event| match event {
                ObservedEvent::UnitChanged {
                    unit: ObservedUnitRef::Enemy { position },
                    state,
                    ..
                } if *position == Pos::new(0, 0) => Some(state.concealment),
                _ => None,
            })
    };

    let hide_step = server
        .submit_command(
            p1(),
            action_command(sub, vec![Pos::new(0, 0)], PostMoveAction::Hide),
        )
        .unwrap();
    assert_eq!(
        changed_to(&hide_step),
        Some(Concealment::Hidden),
        "detected hidden unit should refresh as hidden for the enemy viewer"
    );
    assert_eq!(
        unit_at(&board_of(&server, p2()), Pos::new(0, 0)).map(|unit| unit.concealment),
        Some(Concealment::Hidden)
    );

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    let unhide_step = server
        .submit_command(
            p1(),
            action_command(sub, vec![Pos::new(0, 0)], PostMoveAction::Unhide),
        )
        .unwrap();
    assert_eq!(
        changed_to(&unhide_step),
        Some(Concealment::Exposed),
        "detected unhidden unit should refresh as exposed for the enemy viewer"
    );
}

#[test]
fn hide_rejects_non_hidden_capable_units() {
    let mut server = GameServer::new(two_player_setup(3, 1)).unwrap();
    let tank = server.spawn_unit(Pos::new(0, 0), Unit::Tank, PlayerFaction::OrangeStar);

    let err = server
        .submit_command(
            p1(),
            action_command(tank, vec![Pos::new(0, 0)], PostMoveAction::Hide),
        )
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn join_rejects_a_target_already_at_full_visual_hp() {
    let mut server = GameServer::new(two_player_setup(4, 1)).unwrap();
    let source = server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let target = server.spawn_unit(Pos::new(1, 0), Unit::Infantry, PlayerFaction::OrangeStar);

    let error = server
        .submit_command(
            p1(),
            action_command(
                source,
                vec![Pos::new(0, 0), Pos::new(1, 0)],
                PostMoveAction::Join {
                    target_id: target.0,
                },
            ),
        )
        .unwrap_err();

    let board = board_of(&server, p1());
    assert!(matches!(error, CommandError::InvalidAction { .. }));
    assert!(own_unit(&board, source).is_some());
    assert!(own_unit(&board, target).is_some());
}

#[test]
fn join_rejects_different_type_or_owner() {
    let mut server = GameServer::new(two_player_setup(5, 1)).unwrap();
    let source = server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);
    let tank = server.spawn_unit(Pos::new(1, 0), Unit::Tank, PlayerFaction::OrangeStar);
    let enemy_infantry = server.spawn_unit(Pos::new(2, 0), Unit::Infantry, PlayerFaction::BlueMoon);

    let different_type_err = server
        .submit_command(
            p1(),
            action_command(
                source,
                vec![Pos::new(0, 0), Pos::new(1, 0)],
                PostMoveAction::Join { target_id: tank.0 },
            ),
        )
        .unwrap_err();
    assert!(matches!(
        different_type_err,
        CommandError::InvalidAction { .. }
    ));

    let different_owner_err = server
        .submit_command(
            p1(),
            action_command(
                source,
                vec![Pos::new(0, 0), Pos::new(1, 0), Pos::new(2, 0)],
                PostMoveAction::Join {
                    target_id: enemy_infantry.0,
                },
            ),
        )
        .unwrap_err();
    assert!(matches!(
        different_owner_err,
        CommandError::InvalidAction { .. }
    ));
}

// ── Capture integration tests ─────────────────────────────────────────────────

#[test]
fn full_hp_infantry_captures_property_in_two_capture_actions() {
    let city = Pos::new(0, 0);
    let mut setup = two_player_setup(3, 1);
    setup.map.set_terrain(
        city,
        GraphicalTerrain::Property(Property::City(TerrainFaction::Neutral)),
    );
    let mut server = GameServer::new(setup).unwrap();
    let infantry = server.spawn_unit(city, awbrn_types::Unit::Infantry, PlayerFaction::OrangeStar);

    let first = server
        .submit_command(p1(), capture_command(infantry, city))
        .unwrap();
    let p1_share = seat_share(&first, p1());
    assert!(tile_changed(p1_share, city));
    assert_eq!(capture_points(&p1_share.post, city), Some(10));
    assert_eq!(capture_points(&board_of(&server, p1()), city), Some(10));
    assert_eq!(holder(&board_of(&server, p1()), city), None);

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    let second = server
        .submit_command(p1(), capture_command(infantry, city))
        .unwrap();
    let p1_share = seat_share(&second, p1());
    assert!(tile_changed(p1_share, city));
    assert_eq!(holder(&p1_share.post, city), Some("0"));

    let board = board_of(&server, p1());
    assert_eq!(holder(&board, city), Some("0"));
    assert_eq!(
        capture_points(&board, city),
        Some(20),
        "a captured property starts over"
    );
}

/// A seat's own bans bind that seat alone, and owning a Lab does not lift them.
#[test]
fn a_seats_unit_bans_bind_only_that_seat() {
    let tank = awvm::ruleset::UnitKind::Tank;
    let mut setup = two_player_setup_with_funds(4, 1, 50_000);
    setup.lab_units = vec![tank];
    setup.players[0].unit_bans = vec![tank];
    setup.players[1].starting_funds = 50_000;
    for (x, faction) in [(0, PlayerFaction::OrangeStar), (2, PlayerFaction::BlueMoon)] {
        let owner = TerrainFaction::Player(faction);
        set_property(&mut setup, Pos::new(x, 0), Property::Base(owner));
        set_property(&mut setup, Pos::new(x + 1, 0), Property::Lab(owner));
    }
    let mut server = GameServer::new(setup).unwrap();

    server
        .submit_command(p1(), build_command(Pos::new(0, 0), Unit::Tank))
        .expect_err("the first seat bans it");
    server
        .submit_command(p1(), build_command(Pos::new(0, 0), Unit::Recon))
        .expect("and nothing else");
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(p2(), build_command(Pos::new(2, 0), Unit::Tank))
        .expect("the second seat does not");
}

/// The match's unit settings reach the engine: a banned kind is never built,
/// and a Lab unit only once its builder owns a Lab, from the moment the
/// capture completes.
#[test]
fn capturing_a_lab_unlocks_the_lab_units() {
    let mut setup = two_player_setup_with_funds(3, 1, 50_000);
    setup.unit_bans = vec![awvm::ruleset::UnitKind::Recon];
    setup.lab_units = vec![awvm::ruleset::UnitKind::Tank];
    setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::Property(Property::Lab(TerrainFaction::Neutral)),
    );
    set_property(
        &mut setup,
        Pos::new(2, 0),
        Property::Base(TerrainFaction::Player(PlayerFaction::OrangeStar)),
    );
    let base = Pos::new(2, 0);
    let mut server = GameServer::new(setup).unwrap();
    let infantry = server.spawn_unit(Pos::new(0, 0), Unit::Infantry, PlayerFaction::OrangeStar);

    server
        .submit_command(p1(), build_command(base, Unit::Tank))
        .expect_err("a Lab unit needs a Lab of its builder");
    server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap();
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap();

    server
        .submit_command(p1(), build_command(base, Unit::Recon))
        .expect_err("a banned unit is never built");
    server
        .submit_command(p1(), build_command(base, Unit::Tank))
        .expect("the captured Lab unlocks the Lab unit");
}

#[test]
fn mech_can_initiate_capture_on_enemy_property() {
    let mut setup = two_player_setup(3, 1);
    setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Player(
            PlayerFaction::BlueMoon,
        ))),
    );
    let mut server = GameServer::new(setup).unwrap();
    let mech = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Mech,
        PlayerFaction::OrangeStar,
    );

    let step = server
        .submit_command(p1(), capture_command(mech, Pos::new(0, 0)))
        .unwrap();
    let p1_share = seat_share(&step, p1());

    assert!(tile_changed(p1_share, Pos::new(0, 0)));
    assert_eq!(capture_points(&p1_share.post, Pos::new(0, 0)), Some(10));
    assert_eq!(holder(&p1_share.post, Pos::new(0, 0)), Some("1"));
}

#[test]
fn moving_away_loses_capture_progress() {
    let mut setup = two_player_setup(3, 1);
    setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Neutral)),
    );
    let mut server = GameServer::new(setup).unwrap();
    let infantry = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap();
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    server
        .submit_command(
            p1(),
            GameCommand::MoveUnit {
                unit_id: infantry,
                path: vec![Tile::new(0, 0), Tile::new(1, 0)],
                action: Some(PostMoveAction::Wait),
            },
        )
        .unwrap();

    assert_eq!(
        capture_points(&board_of(&server, p1()), Pos::new(0, 0)),
        Some(20),
        "the capture starts over"
    );
}

#[test]
fn damaged_infantry_takes_more_than_two_capture_actions() {
    let mut setup = two_player_setup(3, 1);
    setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Neutral)),
    );
    let mut server = GameServer::new(setup).unwrap();
    let infantry = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    let attacker = server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(
            p2(),
            attack_command(attacker, vec![Pos::new(1, 0)], Pos::new(0, 0)),
        )
        .unwrap();
    let damaged_hp = shown_hp(own_unit(&board_of(&server, p1()), infantry).unwrap())
        .expect("a player sees the exact HP of its own unit");
    assert!(damaged_hp < 10, "test setup should damage the infantry");

    server.submit_command(p2(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap();
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap();

    let board = board_of(&server, p1());
    assert_eq!(holder(&board, Pos::new(0, 0)), None, "still neutral");
    assert_eq!(
        capture_points(&board, Pos::new(0, 0)),
        Some(20 - damaged_hp * 2)
    );
}

#[test]
fn capture_rejects_non_infantry_and_own_property() {
    let mut setup = two_player_setup(3, 1);
    setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Neutral)),
    );
    setup.map.set_terrain(
        Pos::new(1, 0),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Player(
            PlayerFaction::OrangeStar,
        ))),
    );
    let mut server = GameServer::new(setup).unwrap();
    let tank = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Tank,
        PlayerFaction::OrangeStar,
    );
    let infantry = server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    let err = server
        .submit_command(p1(), capture_command(tank, Pos::new(0, 0)))
        .unwrap_err();
    assert!(matches!(err, CommandError::InvalidAction { .. }));

    let err = server
        .submit_command(p1(), capture_command(infantry, Pos::new(1, 0)))
        .unwrap_err();
    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn capture_rejects_allied_property() {
    let mut setup = allied_player_setup(3, 1);
    setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Player(
            PlayerFaction::BlueMoon,
        ))),
    );
    let mut server = GameServer::new(setup).unwrap();
    let infantry = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );

    let err = server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap_err();

    assert!(matches!(err, CommandError::InvalidAction { .. }));
}

#[test]
fn fogged_opponent_does_not_receive_capture_event() {
    let mut setup = two_player_setup(8, 8);
    setup.fog_enabled = true;
    setup.map.set_terrain(
        Pos::new(0, 0),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Neutral)),
    );
    let mut server = GameServer::new(setup).unwrap();
    let infantry = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(7, 7),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap();
    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p2(), GameCommand::EndTurn).unwrap();

    let step = server
        .submit_command(p1(), capture_command(infantry, Pos::new(0, 0)))
        .unwrap();
    assert_eq!(holder(&board_of(&server, p1()), Pos::new(0, 0)), Some("0"));
    let p2_share = seat_share(&step, p2());

    assert!(
        !tile_changed(p2_share, Pos::new(0, 0)),
        "{:?}",
        p2_share.events
    );
    let told = serde_json::to_string(&p2_share.events).unwrap();
    assert!(
        !told.contains("[0,0]"),
        "the fogged opponent is told nothing of the capture: {told}"
    );
}

#[test]
fn reconstruct_replays_action_log_to_matching_player_observations() {
    let setup = replay_combat_setup();
    let mut original = GameServer::new(setup.clone()).unwrap();
    let mut events = Vec::new();

    submit_and_store(
        &mut original,
        &mut events,
        p1(),
        build_command(Pos::new(0, 0), Unit::Infantry),
    );
    submit_and_store(&mut original, &mut events, p1(), GameCommand::EndTurn);
    submit_and_store(
        &mut original,
        &mut events,
        p2(),
        build_command(Pos::new(3, 0), Unit::Infantry),
    );
    submit_and_store(&mut original, &mut events, p2(), GameCommand::EndTurn);
    submit_and_store(
        &mut original,
        &mut events,
        p1(),
        action_command(
            ServerUnitId(1),
            vec![Pos::new(0, 0), Pos::new(1, 0)],
            PostMoveAction::Wait,
        ),
    );
    submit_and_store(&mut original, &mut events, p1(), GameCommand::EndTurn);
    submit_and_store(&mut original, &mut events, p2(), GameCommand::EndTurn);

    let attack_result = submit_and_store(
        &mut original,
        &mut events,
        p1(),
        attack_command(
            ServerUnitId(1),
            vec![Pos::new(1, 0), Pos::new(2, 0)],
            Pos::new(3, 0),
        ),
    );
    assert!(attack_result.seats.iter().any(|(_, share)| engaged(share)));

    submit_and_store(&mut original, &mut events, p1(), GameCommand::EndTurn);
    submit_and_store(&mut original, &mut events, p2(), GameCommand::EndTurn);
    submit_and_store(
        &mut original,
        &mut events,
        p1(),
        capture_command(ServerUnitId(1), Pos::new(2, 0)),
    );
    submit_and_store(
        &mut original,
        &mut events,
        p1(),
        build_command(Pos::new(0, 0), Unit::Infantry),
    );

    let encoded = serde_json::to_string(&events).unwrap();
    let decoded: Vec<StoredActionEvent> = serde_json::from_str(&encoded).unwrap();
    let reconstructed = reconstruct_from_events(setup, &decoded).unwrap();

    for player in [p1(), p2()] {
        assert_eq!(
            original.player_observation(player),
            reconstructed.player_observation(player)
        );
    }
}

#[test]
fn replay_attack_requires_stored_randomness() {
    let (setup, mut events) = valid_attack_replay_prefix();
    let index = events.len();
    events.push(StoredActionEvent {
        player: p1(),
        command: attack_command(
            ServerUnitId(1),
            vec![Pos::new(1, 0), Pos::new(2, 0)],
            Pos::new(3, 0),
        ),
        random: Vec::new(),
    });

    let err = expect_replay_error(setup, &events);

    assert!(matches!(
        err,
        ReplayError::Event {
            index: err_index,
            source: ReplayEventError::Command(CommandError::InvalidAction { .. }),
        } if err_index == index
    ));
}

#[test]
fn replay_uses_stored_submitter_and_rejects_corrupted_turn_order() {
    let setup = replay_combat_setup();
    let events = vec![StoredActionEvent {
        player: p2(),
        command: build_command(Pos::new(3, 0), Unit::Infantry),
        random: Vec::new(),
    }];

    let err = expect_replay_error(setup, &events);

    assert!(matches!(
        err,
        ReplayError::Event {
            index: 0,
            source: ReplayEventError::Command(CommandError::NotYourTurn),
        }
    ));
}

#[test]
fn stored_events_require_submitter_and_random_tape() {
    let without_player = serde_json::json!({
        "command": {
            "type": "build",
            "position": {"x": 0, "y": 0},
            "unit_type": "infantry"
        },
        "random": []
    });
    let without_random = serde_json::json!({
        "player": 0,
        "command": {
            "type": "build",
            "position": {"x": 0, "y": 0},
            "unit_type": "infantry"
        }
    });

    serde_json::from_value::<StoredActionEvent>(without_player).unwrap_err();
    serde_json::from_value::<StoredActionEvent>(without_random).unwrap_err();
}

#[test]
fn replay_rejects_randomness_on_non_random_command() {
    let setup = replay_combat_setup();
    let events = vec![StoredActionEvent {
        player: p1(),
        command: build_command(Pos::new(0, 0), Unit::Infantry),
        random: vec![awvm::random::RandomToken::CombatGoodLuck(1)],
    }];

    let err = expect_replay_error(setup, &events);

    assert!(matches!(
        err,
        ReplayError::Event {
            index: 0,
            source: ReplayEventError::Command(CommandError::InvalidAction { .. }),
        }
    ));
}

#[test]
fn replay_invalid_command_returns_error() {
    let setup = replay_combat_setup();
    let events = vec![StoredActionEvent {
        player: p1(),
        command: action_command(ServerUnitId(99), vec![Pos::new(0, 0)], PostMoveAction::Wait),
        random: Vec::new(),
    }];

    let err = expect_replay_error(setup, &events);

    assert!(matches!(
        err,
        ReplayError::Event {
            index: 0,
            source: ReplayEventError::Command(CommandError::InvalidUnit(ServerUnitId(99))),
        }
    ));
}

#[test]
fn replay_rejects_out_of_domain_randomness() {
    let (setup, mut events) = valid_attack_replay_prefix();
    let index = events.len();
    events.push(StoredActionEvent {
        player: p1(),
        command: attack_command(
            ServerUnitId(1),
            vec![Pos::new(1, 0), Pos::new(2, 0)],
            Pos::new(3, 0),
        ),
        random: vec![
            awvm::random::RandomToken::CombatGoodLuck(200),
            awvm::random::RandomToken::CombatBadLuck(0),
            awvm::random::RandomToken::CombatGoodLuck(0),
            awvm::random::RandomToken::CombatBadLuck(0),
        ],
    });

    let err = expect_replay_error(setup, &events);

    assert!(matches!(
        err,
        ReplayError::Event {
            index: err_index,
            source: ReplayEventError::Command(CommandError::InvalidAction { .. }),
        } if err_index == index
    ));
}

#[test]
fn a_match_in_play_has_no_result() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(4, 4),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    assert!(server.results().is_none());
}

/// The winner has no exit cause; the eliminated seat has the rout cause.
#[test]
fn a_rout_records_a_win_and_a_loss() {
    let mut server = GameServer::new(two_player_setup(5, 5)).unwrap();
    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::MegaTank,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap();

    let results = server.results().expect("a routed match has a result");
    assert_eq!(results.seats.len(), 2);

    let winner = &results.seats[0];
    assert_eq!(winner.slot_index, 0);
    assert_eq!(winner.outcome, SeatOutcome::Win);
    assert_eq!(winner.placement, 1);
    assert_eq!(winner.reason, None);
    assert_eq!(winner.status, PlayerStatus::Active);

    let loser = &results.seats[1];
    assert_eq!(loser.slot_index, 1);
    assert_eq!(loser.outcome, SeatOutcome::Loss);
    assert_eq!(loser.placement, 2);
    assert_eq!(
        loser.reason,
        Some(SeatResultReason::Victory(VictoryReason::Rout))
    );
    assert_eq!(loser.status, PlayerStatus::Eliminated);
}

/// Replaying stored events restores seat exit causes.
#[test]
fn a_replayed_match_recovers_its_result() {
    let mut setup = replay_combat_setup();
    // The Infantry stands on its base, so the Mega Tank routs it only on a
    // good roll; this key rolls one. Before matches had keys of their own,
    // every first attack rolled the highest good luck there is.
    setup.rng_seed = awbrn_server::MatchSeed::from_u64(3);
    let mut server = GameServer::new(setup.clone()).unwrap();
    let mut events = Vec::new();

    submit_and_store(
        &mut server,
        &mut events,
        p1(),
        build_command(Pos::new(0, 0), Unit::MegaTank),
    );
    submit_and_store(&mut server, &mut events, p1(), GameCommand::EndTurn);
    submit_and_store(
        &mut server,
        &mut events,
        p2(),
        build_command(Pos::new(3, 0), Unit::Infantry),
    );
    submit_and_store(&mut server, &mut events, p2(), GameCommand::EndTurn);
    submit_and_store(
        &mut server,
        &mut events,
        p1(),
        attack_command(
            ServerUnitId(1),
            vec![Pos::new(0, 0), Pos::new(1, 0), Pos::new(2, 0)],
            Pos::new(3, 0),
        ),
    );

    let live = server.results().expect("a routed match has a result");
    assert_eq!(live.seats[1].outcome, SeatOutcome::Loss);
    assert_eq!(
        live.seats[1].reason,
        Some(SeatResultReason::Victory(VictoryReason::Rout))
    );

    let replayed = reconstruct_from_events(setup, &events).unwrap();
    assert_eq!(replayed.results(), Some(live));
}

/// Free-for-all losers receive distinct placements.
#[test]
fn a_free_for_all_ranks_its_losers_by_when_they_fell() {
    let mut server = GameServer::new(three_player_setup(5, 5)).unwrap();
    let attacker = server.spawn_unit(
        Pos::new(0, 0),
        awbrn_types::Unit::MegaTank,
        PlayerFaction::OrangeStar,
    );
    server.spawn_unit(
        Pos::new(1, 0),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );
    server.spawn_unit(
        Pos::new(0, 1),
        awbrn_types::Unit::Infantry,
        PlayerFaction::GreenEarth,
    );

    // Blue Moon falls first; Green Earth remains in play.
    server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(1, 0)),
        )
        .unwrap();
    assert!(server.results().is_none(), "a third seat is still in play");

    server.submit_command(p1(), GameCommand::EndTurn).unwrap();
    server.submit_command(p3(), GameCommand::EndTurn).unwrap();
    server
        .submit_command(
            p1(),
            attack_command(attacker, vec![Pos::new(0, 0)], Pos::new(0, 1)),
        )
        .unwrap();

    let results = server.results().expect("the last rout ends the match");
    let placements: Vec<_> = results
        .seats
        .iter()
        .map(|seat| (seat.slot_index, seat.outcome, seat.placement))
        .collect();
    assert_eq!(
        placements,
        vec![
            (0, SeatOutcome::Win, 1),
            // Blue Moon fell first.
            (1, SeatOutcome::Loss, 3),
            (2, SeatOutcome::Loss, 2),
        ]
    );
    for seat in &results.seats[1..] {
        assert_eq!(
            seat.reason,
            Some(SeatResultReason::Victory(VictoryReason::Rout))
        );
    }
}

/// A seat that gives the match up on its own turn hands the turn on, exactly
/// as ending the turn hands it on.
#[test]
fn resigning_on_your_own_turn_passes_play_to_the_next_seat() {
    let mut server = GameServer::new(three_player_setup(5, 5)).unwrap();

    server.submit_command(p1(), GameCommand::Resign).unwrap();

    assert_eq!(server.active_player(), Some(p2()));
    assert!(server.results().is_none());
}

/// The order a seat may send while another seat holds the turn. The board is
/// the leaving seat's to give up whenever they want to; the turn is not theirs
/// to touch, and it stays where it was.
#[test]
fn resigning_off_your_own_turn_leaves_the_turn_where_it_was() {
    let mut server = GameServer::new(three_player_setup(5, 5)).unwrap();
    server.spawn_unit(
        Pos::new(2, 2),
        awbrn_types::Unit::Infantry,
        PlayerFaction::BlueMoon,
    );

    server.submit_command(p2(), GameCommand::Resign).unwrap();

    assert_eq!(server.active_player(), Some(p1()));
    assert!(server.results().is_none());
    // The cascade ran: what the leaving seat held is off the board, whoever
    // held the turn while it left.
    assert!(
        board_of(&server, p1())
            .units
            .iter()
            .all(|visible| visible.owner.as_str() != "1")
    );
}

/// A seat cannot leave twice, and a host that asks is told rather than
/// eliminating a player a second time.
#[test]
fn a_seat_that_has_already_resigned_cannot_resign_again() {
    let mut server = GameServer::new(three_player_setup(5, 5)).unwrap();
    server.submit_command(p2(), GameCommand::Resign).unwrap();

    assert!(matches!(
        server.submit_command(p2(), GameCommand::Resign),
        Err(CommandError::NotYourTurn)
    ));
}

/// The last seat standing wins by the leaving seat's resignation, and the
/// record says so on both sides — through the live match and through a replay
/// of the stored orders.
#[test]
fn an_off_turn_resignation_ends_a_two_player_match() {
    let setup = two_player_setup(5, 5);
    let mut server = GameServer::new(setup.clone()).unwrap();
    let mut events = Vec::new();

    submit_and_store(&mut server, &mut events, p2(), GameCommand::Resign);

    let live = server.results().expect("a resigned match has a result");
    assert_eq!(live.seats[0].outcome, SeatOutcome::Win);
    assert_eq!(live.seats[0].reason, None);
    assert_eq!(live.seats[1].outcome, SeatOutcome::Loss);
    assert_eq!(live.seats[1].status, PlayerStatus::Resigned);
    assert_eq!(
        live.seats[1].reason,
        Some(SeatResultReason::Victory(VictoryReason::Resignation))
    );

    let replayed = reconstruct_from_events(setup, &events).unwrap();
    assert_eq!(replayed.results(), Some(live));
}
