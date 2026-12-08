//! What a refused command tells the seat that sent it about what it cannot see.
//!
//! A refused command changes nothing and costs nothing, so a seat can send as
//! many as it likes. If the refusal for a tile with a hidden unit on it
//! differs from the refusal for the same tile empty, every refusal is a free
//! look through the fog. Each test here gives one order on two boards that
//! differ only by units the seat cannot see, and checks the seat learns
//! nothing from the answer that it would not have learned by playing the
//! order out.

use awbrn_map::{AwbrnMap, Deployment, Dimensions, Pos, Tile};
use awbrn_server::{
    Co, CommandError, GameCommand, GameServer, GameSetup, PlayerId, PlayerSetup, PostMoveAction,
    ServerUnitId, StoredActionEvent, reconstruct_from_events,
};
use awbrn_types::{GraphicalTerrain, PlayerFaction, SeaDirection, Unit, VisualHp};
use awvm::semantic::{Location, UnitAction, UnitId};

const ORANGE: PlayerId = PlayerId(0);
const BLUE: PlayerId = PlayerId(1);

/// Where every board here keeps a Blue Moon unit out of Orange Star's sight,
/// so that Blue Moon has an army whichever other units a test leaves out.
const LOOKOUT: Pos = Pos { x: 10, y: 2 };

/// A board of plains, 12 by 3, with `terrain` laid over it and `units` on it.
fn setup(
    fog: bool,
    terrain: &[(Pos, GraphicalTerrain)],
    units: &[(Pos, Unit, PlayerFaction)],
) -> GameSetup {
    let seat = |faction| PlayerSetup {
        faction,
        team: None,
        starting_funds: 1000,
        co: Co::Andy,
    };
    let mut map = AwbrnMap::new(Dimensions::new(12, 3), GraphicalTerrain::Plain);
    for &(position, kind) in terrain {
        map.set_terrain(position, kind);
    }
    for &(position, unit, faction) in
        units
            .iter()
            .chain(&[(LOOKOUT, Unit::Infantry, PlayerFaction::BlueMoon)])
    {
        map.deploy(
            position,
            Deployment {
                unit,
                hp: VisualHp::new(10),
                faction,
            },
        )
        .expect("the tile is on the board and empty");
    }
    GameSetup {
        map,
        players: vec![
            seat(PlayerFaction::OrangeStar),
            seat(PlayerFaction::BlueMoon),
        ],
        fog_enabled: fog,
        rng_seed: 0,
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    }
}

/// A match, and the record of every command it took, so a test can replay it.
struct Match {
    setup: GameSetup,
    server: GameServer,
    events: Vec<StoredActionEvent>,
}

impl Match {
    fn new(setup: GameSetup) -> Self {
        Self {
            server: GameServer::new(setup.clone()).expect("the setup is valid"),
            setup,
            events: Vec::new(),
        }
    }

    fn submit(&mut self, player: PlayerId, command: GameCommand) -> Result<(), CommandError> {
        self.server.submit_command(player, command.clone())?;
        self.events.push(StoredActionEvent {
            player,
            command,
            random: self.server.last_random().to_vec(),
        });
        Ok(())
    }

    fn play(&mut self, player: PlayerId, command: GameCommand) {
        let described = format!("{command:?}");
        self.submit(player, command)
            .unwrap_or_else(|error| panic!("{described} is refused: {error}"));
    }

    /// The unit standing at `position`, on the true board.
    fn unit_at(&self, position: Pos) -> ServerUnitId {
        self.server
            .state()
            .units
            .iter()
            .find(|unit| unit.location == Location::Board { position })
            .map(|unit| ServerUnitId(u64::from(unit.id.get())))
            .unwrap_or_else(|| panic!("no unit stands at {position:?}"))
    }

    fn unit(&self, id: ServerUnitId) -> Option<&awvm::semantic::Unit> {
        self.server.state().units.get(vm_unit(id))
    }

    fn location(&self, id: ServerUnitId) -> Location {
        self.unit(id).expect("the unit is in the match").location
    }

    /// Replay the match from its record, and check it stands where it does.
    fn assert_replays(&self) {
        let replayed =
            reconstruct_from_events(self.setup.clone(), &self.events).expect("the record replays");
        assert_eq!(replayed.state(), self.server.state());
    }
}

fn vm_unit(id: ServerUnitId) -> UnitId {
    UnitId::new(u32::try_from(id.0).expect("server unit ids fit the VM's"))
}

fn tiles(path: &[Pos]) -> Vec<Tile> {
    path.iter().copied().map(Tile::from).collect()
}

fn attack(unit: ServerUnitId, path: &[Pos], target: Pos) -> GameCommand {
    GameCommand::MoveUnit {
        unit_id: unit,
        path: tiles(path),
        action: Some(PostMoveAction::Attack {
            target: target.into(),
        }),
    }
}

/// An order spelled against the match it is given on.
type Order = Box<dyn Fn(&Match) -> GameCommand>;

/// Give one order on two boards and return both refusals, which a test then
/// says must be the same.
fn refusals(
    occupied: &mut Match,
    empty: &mut Match,
    order: impl Fn(&Match) -> GameCommand,
) -> (CommandError, CommandError) {
    let refuse = |game: &mut Match| {
        let command = order(game);
        let described = format!("{command:?}");
        game.submit(ORANGE, command)
            .err()
            .unwrap_or_else(|| panic!("{described} is accepted"))
    };
    (refuse(occupied), refuse(empty))
}

/// Orange Star's Infantry at 0, 1 sees two tiles round it. Blue Moon's
/// Infantry at 10, 1 is far outside that.
#[test]
fn an_attack_on_a_fogged_unit_is_refused_as_one_on_an_empty_tile() {
    let target = Pos::new(10, 1);
    let infantry = Pos::new(0, 1);
    let orange = (infantry, Unit::Infantry, PlayerFaction::OrangeStar);
    let mut occupied = Match::new(setup(
        true,
        &[],
        &[orange, (target, Unit::Infantry, PlayerFaction::BlueMoon)],
    ));
    let mut empty = Match::new(setup(true, &[], &[orange]));
    let seen = occupied.server.player_observation(ORANGE).unwrap();
    assert!(
        !seen
            .units
            .iter()
            .any(|unit| unit.location == Location::Board { position: target }),
        "Orange Star cannot see the unit it fires at"
    );

    // Where it stands, and after a step.
    for path in [vec![infantry], vec![infantry, Pos::new(1, 1)]] {
        let (hidden, nothing) = refusals(&mut occupied, &mut empty, |game| {
            attack(game.unit_at(infantry), &path, target)
        });
        assert_eq!(hidden, nothing, "firing from {path:?}");
        assert_eq!(hidden.seat_message(), "invalid action");
    }
}

/// With fog off, a Stealth that hides and a Sub that dives are still seen only
/// from beside them. Firing at one is refused as firing at the empty tile.
#[test]
fn an_attack_on_a_hidden_stealth_or_dived_sub_is_refused_as_one_on_an_empty_tile() {
    let infantry = Pos::new(0, 1);
    let stealth = Pos::new(9, 1);
    let sub = Pos::new(9, 0);
    let sea: Vec<_> = (0..12)
        .map(|x| (Pos::new(x, 0), GraphicalTerrain::Sea(SeaDirection::Sea)))
        .collect();
    let orange = (infantry, Unit::Infantry, PlayerFaction::OrangeStar);
    let mut occupied = Match::new(setup(
        false,
        &sea,
        &[
            orange,
            (stealth, Unit::Stealth, PlayerFaction::BlueMoon),
            (sub, Unit::Sub, PlayerFaction::BlueMoon),
        ],
    ));
    let mut empty = Match::new(setup(false, &sea, &[orange]));

    occupied.play(ORANGE, GameCommand::EndTurn);
    for position in [stealth, sub] {
        let unit = occupied.unit_at(position);
        occupied.play(
            BLUE,
            GameCommand::MoveUnit {
                unit_id: unit,
                path: tiles(&[position]),
                action: Some(PostMoveAction::Hide),
            },
        );
    }
    occupied.play(BLUE, GameCommand::EndTurn);
    empty.play(ORANGE, GameCommand::EndTurn);
    empty.play(BLUE, GameCommand::EndTurn);

    for target in [stealth, sub] {
        let (hidden, nothing) = refusals(&mut occupied, &mut empty, |game| {
            attack(game.unit_at(infantry), &[infantry], target)
        });
        assert_eq!(hidden, nothing, "firing at {target:?}");
    }
}

/// An order that names a unit by its id is refused the same whether that id is
/// a hidden enemy's or nobody's.
#[test]
fn an_order_naming_a_hidden_enemy_is_refused_as_one_naming_no_unit() {
    let infantry = Pos::new(0, 1);
    let apc = Pos::new(0, 2);
    // Units are numbered in reading order, so the last tile's id is one the
    // board without it does not use.
    let hidden = Pos::new(11, 2);
    let orange = [
        (infantry, Unit::Infantry, PlayerFaction::OrangeStar),
        (apc, Unit::Apc, PlayerFaction::OrangeStar),
    ];
    let mut occupied = Match::new(setup(
        true,
        &[],
        &[
            orange[0],
            orange[1],
            (hidden, Unit::Infantry, PlayerFaction::BlueMoon),
        ],
    ));
    let mut empty = Match::new(setup(true, &[], &orange));
    let enemy = occupied.unit_at(hidden);
    assert!(
        empty.unit(enemy).is_none(),
        "the id names nobody on the empty board"
    );

    let orders: [(&str, Order); 4] = [
        (
            "join",
            Box::new(move |game| GameCommand::MoveUnit {
                unit_id: game.unit_at(infantry),
                path: tiles(&[infantry]),
                action: Some(PostMoveAction::Join { target_id: enemy.0 }),
            }),
        ),
        (
            "load",
            Box::new(move |game| GameCommand::MoveUnit {
                unit_id: game.unit_at(infantry),
                path: tiles(&[infantry]),
                action: Some(PostMoveAction::Load {
                    transport_id: enemy.0,
                }),
            }),
        ),
        (
            "unload from",
            Box::new(move |_| GameCommand::Unload {
                transport_id: enemy,
                cargo_id: enemy,
                position: Tile::new(9, 1),
            }),
        ),
        (
            "unload",
            Box::new(move |game| GameCommand::Unload {
                transport_id: game.unit_at(apc),
                cargo_id: enemy,
                position: Tile::new(1, 2),
            }),
        ),
    ];
    for (name, order) in orders {
        let (hidden, nothing) = refusals(&mut occupied, &mut empty, order);
        assert_eq!(hidden, nothing, "{name}");
    }
}

/// A unit that sets out to fire on a unit hidden on its own route runs into it
/// and stops. That is a trap, as a plain move into the unit is, and not a
/// refusal that leaves the unit where it was.
#[test]
fn a_move_to_fire_on_a_hidden_unit_on_the_route_is_trapped() {
    let start = Pos::new(0, 1);
    // Units in a wood are seen only from beside it.
    let wood = Pos::new(2, 1);
    let mut game = Match::new(setup(
        true,
        &[(wood, GraphicalTerrain::Wood)],
        &[
            (start, Unit::Infantry, PlayerFaction::OrangeStar),
            (wood, Unit::Infantry, PlayerFaction::BlueMoon),
        ],
    ));
    let infantry = game.unit_at(start);
    let blocker = game.unit_at(wood);

    game.play(
        ORANGE,
        attack(
            infantry,
            &[start, Pos::new(1, 1), wood, Pos::new(3, 1)],
            wood,
        ),
    );

    assert_eq!(
        game.location(infantry),
        Location::Board {
            position: Pos::new(1, 1)
        },
        "the Infantry stops before the unit it ran into"
    );
    assert_eq!(game.unit(infantry).unwrap().action, UnitAction::Spent);
    assert_eq!(
        game.unit(blocker).unwrap().hp,
        100,
        "the trap fires no shot"
    );
    game.assert_replays();
}

/// Orange Star's APC at 0, 1, with the Infantry from 0, 2 loaded into it, and
/// `others` on the board besides.
fn loaded_apc(
    terrain: &[(Pos, GraphicalTerrain)],
    others: &[(Pos, Unit, PlayerFaction)],
) -> (Match, ServerUnitId) {
    let apc = Pos::new(0, 1);
    let cargo = Pos::new(0, 2);
    let mut units = vec![
        (apc, Unit::Apc, PlayerFaction::OrangeStar),
        (cargo, Unit::Infantry, PlayerFaction::OrangeStar),
    ];
    units.extend_from_slice(others);
    let mut game = Match::new(setup(true, terrain, &units));
    let transport = game.unit_at(apc);
    let infantry = game.unit_at(cargo);
    game.play(
        ORANGE,
        GameCommand::MoveUnit {
            unit_id: infantry,
            path: tiles(&[cargo, apc]),
            action: Some(PostMoveAction::Load {
                transport_id: transport.0,
            }),
        },
    );
    (game, infantry)
}

fn move_and_unload(game: &Match, cargo: ServerUnitId, path: &[Pos], drop: Pos) -> GameCommand {
    GameCommand::MoveUnit {
        unit_id: game.unit_at(path[0]),
        path: tiles(path),
        action: Some(PostMoveAction::Unload {
            cargo_id: cargo.0,
            position: drop.into(),
        }),
    }
}

fn carried(game: &Match, cargo: ServerUnitId) -> bool {
    matches!(game.location(cargo), Location::Cargo { .. })
}

/// A transport that runs into a hidden unit stops there, and the unload it was
/// sent to make is not made. Refusing the order instead would take the trap
/// back, and say a hidden unit stood on the route.
#[test]
fn a_trap_on_the_way_to_unload_ends_the_order() {
    let wood = Pos::new(2, 1);
    let route = [Pos::new(0, 1), Pos::new(1, 1), wood, Pos::new(3, 1)];
    let blocker = (wood, Unit::Infantry, PlayerFaction::BlueMoon);
    let (mut game, cargo) = loaded_apc(&[(wood, GraphicalTerrain::Wood)], &[blocker]);
    let apc = game.unit_at(route[0]);

    let order = move_and_unload(&game, cargo, &route, Pos::new(4, 1));
    game.play(ORANGE, order);

    assert_eq!(
        game.location(apc),
        Location::Board {
            position: Pos::new(1, 1)
        },
        "the APC stops before the unit it ran into"
    );
    assert!(carried(&game, cargo), "the Infantry is still aboard");
    game.assert_replays();
}

/// The tile beside where a transport ends up can be one it could not see when
/// it set out. A hidden unit there blocks the unload, and the move stands, as
/// it would have had the move been sent alone.
#[test]
fn an_unload_onto_a_unit_the_move_uncovered_leaves_the_move_standing() {
    let wood = Pos::new(4, 1);
    let route = [
        Pos::new(0, 1),
        Pos::new(1, 1),
        Pos::new(2, 1),
        Pos::new(3, 1),
    ];
    let terrain = [(wood, GraphicalTerrain::Wood)];

    let blocker = (wood, Unit::Infantry, PlayerFaction::BlueMoon);
    let (mut occupied, cargo) = loaded_apc(&terrain, &[blocker]);
    let apc = occupied.unit_at(route[0]);
    let order = move_and_unload(&occupied, cargo, &route, wood);
    occupied.play(ORANGE, order);
    assert_eq!(
        occupied.location(apc),
        Location::Board { position: route[3] }
    );
    assert!(carried(&occupied, cargo), "the Infantry is still aboard");
    occupied.assert_replays();

    // With the wood empty, the same order unloads.
    let (mut empty, cargo) = loaded_apc(&terrain, &[]);
    let order = move_and_unload(&empty, cargo, &route, wood);
    empty.play(ORANGE, order);
    assert_eq!(empty.location(cargo), Location::Board { position: wood });
}

/// A unit the seat could see on the drop tile still refuses the whole order:
/// the move stands only when the unload was blocked by what the move uncovered.
#[test]
fn an_unload_onto_a_unit_in_sight_refuses_the_whole_order() {
    let route = [Pos::new(0, 1), Pos::new(1, 1)];
    let drop = Pos::new(1, 0);
    // An Orange Star unit stands on the drop tile, so the seat sees it.
    let (mut game, cargo) = loaded_apc(&[], &[(drop, Unit::Infantry, PlayerFaction::OrangeStar)]);
    let apc = game.unit_at(route[0]);

    let order = move_and_unload(&game, cargo, &route, drop);
    assert!(game.submit(ORANGE, order).is_err());
    assert_eq!(game.location(apc), Location::Board { position: route[0] });
    assert!(carried(&game, cargo));
}
