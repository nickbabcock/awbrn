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

/// A wood at 2, 1, on Orange Star's Infantry's road east from 0, 1. A unit in a
/// wood is seen only from beside it, so a Blue Moon Infantry there is hidden.
/// Orange Star's Infantry at 5, 0 sees a Blue Moon Infantry at 4, 1.
fn wooded_road(blocked: bool) -> Match {
    let mut units = vec![
        (Pos::new(0, 1), Unit::Infantry, PlayerFaction::OrangeStar),
        (Pos::new(5, 0), Unit::Infantry, PlayerFaction::OrangeStar),
        (Pos::new(4, 1), Unit::Infantry, PlayerFaction::BlueMoon),
    ];
    if blocked {
        units.push((Pos::new(2, 1), Unit::Infantry, PlayerFaction::BlueMoon));
    }
    Match::new(setup(
        true,
        &[(Pos::new(2, 1), GraphicalTerrain::Wood)],
        &units,
    ))
}

const ROAD: [Pos; 4] = [
    Pos { x: 0, y: 1 },
    Pos { x: 1, y: 1 },
    Pos { x: 2, y: 1 },
    Pos { x: 3, y: 1 },
];

/// An attack that could not be made from where its route ends is refused,
/// whether or not a hidden unit on the route would have stopped the unit
/// first. Accepting it only when the route is blocked would make every refusal
/// say a route is clear.
#[test]
fn a_move_to_fire_on_an_invalid_target_is_refused_whatever_is_on_the_route() {
    let mut blocked = wooded_road(true);
    let mut clear = wooded_road(false);
    // The wood itself, the tile the hidden unit stands on, and an empty plain
    // out of reach.
    for target in [Pos::new(2, 1), Pos::new(8, 0)] {
        let (hidden, nothing) = refusals(&mut blocked, &mut clear, |game| {
            attack(game.unit_at(ROAD[0]), &ROAD, target)
        });
        assert_eq!(hidden, nothing, "firing at {target:?}");
    }
    let infantry = blocked.unit_at(ROAD[0]);
    assert_eq!(blocked.unit(infantry).unwrap().action, UnitAction::Ready);
}

/// A unit sent to fire on a unit it can see runs into one it cannot, and stops
/// short. That is a trap, as a plain move into the hidden unit is: no shot is
/// fired, and the unit is spent.
#[test]
fn a_move_to_fire_trapped_on_the_way_fires_no_shot() {
    let target = Pos::new(4, 1);
    let mut blocked = wooded_road(true);
    let infantry = blocked.unit_at(ROAD[0]);
    let enemy = blocked.unit_at(target);
    let blocker = blocked.unit_at(ROAD[2]);
    blocked.play(ORANGE, attack(infantry, &ROAD, target));
    assert_eq!(
        blocked.location(infantry),
        Location::Board { position: ROAD[1] },
        "the Infantry stops before the unit it ran into"
    );
    assert_eq!(blocked.unit(infantry).unwrap().action, UnitAction::Spent);
    assert_eq!(
        blocked.unit(enemy).unwrap().hp,
        100,
        "the trap fires no shot"
    );
    assert_eq!(blocked.unit(blocker).unwrap().hp, 100);
    blocked.assert_replays();

    // With the wood empty, the same order fires.
    let mut clear = wooded_road(false);
    let infantry = clear.unit_at(ROAD[0]);
    let enemy = clear.unit_at(target);
    clear.play(ORANGE, attack(infantry, &ROAD, target));
    assert!(clear.unit(enemy).unwrap().hp < 100);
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

/// The legacy order that moves a transport and unloads it in one go rolled
/// both halves back when the unload was refused, so a trap on the route, or a
/// hidden unit on a drop tile the move would have uncovered, refused the
/// order and said so. No client sends it any more, and a seat that does is
/// refused whatever the board holds.
#[test]
fn a_move_that_unloads_is_refused_live() {
    let wood = Pos::new(4, 1);
    let route = [
        Pos::new(0, 1),
        Pos::new(1, 1),
        Pos::new(2, 1),
        Pos::new(3, 1),
    ];
    let terrain = [(wood, GraphicalTerrain::Wood)];
    let (mut occupied, cargo) =
        loaded_apc(&terrain, &[(wood, Unit::Infantry, PlayerFaction::BlueMoon)]);
    let (mut empty, _) = loaded_apc(&terrain, &[]);

    let (hidden, nothing) = refusals(&mut occupied, &mut empty, |game| {
        move_and_unload(game, cargo, &route, wood)
    });
    assert_eq!(hidden, nothing);
    assert_eq!(
        occupied.location(occupied.unit_at(route[0])),
        Location::Board { position: route[0] }
    );
}

/// A match log written while clients still sent a move that unloads replays as
/// it was played, so the match it records reads back the same.
#[test]
fn a_stored_move_that_unloads_replays_as_it_was_played() {
    let route = [Pos::new(0, 1), Pos::new(1, 1), Pos::new(2, 1)];
    let drop = Pos::new(2, 2);
    let (game, cargo) = loaded_apc(&[], &[]);
    let mut events = game.events.clone();
    events.push(StoredActionEvent {
        player: ORANGE,
        command: move_and_unload(&game, cargo, &route, drop),
        random: Vec::new(),
    });

    let replayed = reconstruct_from_events(game.setup.clone(), &events).expect("the log replays");
    let apc = game.unit_at(route[0]);
    let unit = |id: ServerUnitId| replayed.state().units.get(vm_unit(id)).unwrap().location;
    assert_eq!(unit(apc), Location::Board { position: route[2] });
    assert_eq!(unit(cargo), Location::Board { position: drop });
}
