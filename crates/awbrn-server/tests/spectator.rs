//! What somebody watching a match without a seat is shown.
//!
//! A watcher is sent the public projection on every path: the board they open
//! on, each action as it is played, and any moment of the match they go back
//! to read. Fog off does not make everything
//! public. A dived Sub, a hidden Stealth, the cargo of a transport, and the HP
//! a commander hides stay with the team that owns them, and a watcher reads
//! the match the same way whichever seat they would favor.

use awbrn_map::{AwbrnMap, Deployment, Dimensions, Pos, Tile};
use awbrn_server::{
    Co, GameCommand, GameServer, GameSetup, MatchReview, ObservedStep, PlayerId, PlayerSetup,
    PostMoveAction, ReviewError, ServerUnitId, StoredActionEvent, Viewer, reconstruct_from_events,
};
use awbrn_types::{GraphicalTerrain, PlayerFaction, SeaDirection, Unit, VisualHp};
use awvm::semantic::{
    Concealment, Location, Observation, ObservedEvent, ObservedPlayer, ObservedTransition,
    ObservedUnit, ObservedUnitHp, ObservedUnitRef, Relation,
};

const WIDTH: u8 = 9;

fn p1() -> PlayerId {
    PlayerId(0)
}

fn p2() -> PlayerId {
    PlayerId(1)
}

/// The tile across the board's middle column from `position`.
fn mirror(position: Pos) -> Pos {
    Pos::new(WIDTH - 1 - position.x, position.y)
}

/// Two armies that mirror each other across the board. Both play Sonja, who
/// hides her units' HP, and the top row is sea for the Subs.
///
/// The armies are deployed on the map rather than spawned, so a review built
/// from the setup and the log stands where the match did.
fn mirrored_setup() -> GameSetup {
    let seat = |faction| PlayerSetup {
        faction,
        team: None,
        starting_funds: 1000,
        co: Co::Sonja,
        unit_bans: Vec::new(),
    };
    let mut map = AwbrnMap::new(Dimensions::new(WIDTH, 3), GraphicalTerrain::Plain);
    for x in 0..WIDTH {
        map.set_terrain(Pos::new(x, 0), GraphicalTerrain::Sea(SeaDirection::Sea));
    }
    for (player, faction) in [
        (p1(), PlayerFaction::OrangeStar),
        (p2(), PlayerFaction::BlueMoon),
    ] {
        for (position, unit) in ARMY {
            map.deploy(
                on_side(player, position),
                Deployment {
                    unit,
                    hp: VisualHp::new(10),
                    faction,
                },
            )
            .expect("the tile is on the board and empty");
        }
    }
    GameSetup {
        map,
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

/// One army, on its side of the board.
struct Army {
    player: PlayerId,
    sub: ServerUnitId,
    stealth: ServerUnitId,
    apc: ServerUnitId,
    cargo: ServerUnitId,
}

/// Where Orange Star's units stand. Blue Moon's stand at the mirror image.
const SUB: Pos = Pos::new(1, 0);
const STEALTH: Pos = Pos::new(1, 2);
const APC: Pos = Pos::new(2, 2);
const CARGO: Pos = Pos::new(2, 1);
const INFANTRY: Pos = Pos::new(0, 2);

const ARMY: [(Pos, Unit); 5] = [
    (SUB, Unit::Sub),
    (STEALTH, Unit::Stealth),
    (APC, Unit::Apc),
    (CARGO, Unit::Infantry),
    (INFANTRY, Unit::Infantry),
];

fn on_side(player: PlayerId, position: Pos) -> Pos {
    if player == p1() {
        position
    } else {
        mirror(position)
    }
}

fn side(army: &Army, position: Pos) -> Pos {
    on_side(army.player, position)
}

fn find_army(server: &GameServer, player: PlayerId) -> Army {
    let id = |position: Pos| {
        let position = on_side(player, position);
        server
            .state()
            .units
            .iter()
            .find(|unit| unit.location == Location::Board { position })
            .map(|unit| ServerUnitId(u64::from(unit.id.get())))
            .expect("the army is deployed")
    };
    Army {
        player,
        sub: id(SUB),
        stealth: id(STEALTH),
        apc: id(APC),
        cargo: id(CARGO),
    }
}

/// Dive, hide, and load, then hand the turn over.
fn conceal_army(
    server: &mut GameServer,
    events: &mut Vec<StoredActionEvent>,
    army: &Army,
) -> Vec<ObservedStep> {
    let at = |position| side(army, position);
    let commands = [
        GameCommand::MoveUnit {
            unit_id: army.sub,
            path: vec![at(SUB).into()],
            action: Some(PostMoveAction::Hide),
        },
        GameCommand::MoveUnit {
            unit_id: army.stealth,
            path: vec![at(STEALTH).into()],
            action: Some(PostMoveAction::Hide),
        },
        GameCommand::MoveUnit {
            unit_id: army.cargo,
            path: vec![at(CARGO).into(), at(APC).into()],
            action: Some(PostMoveAction::Load {
                transport_id: army.apc.0,
            }),
        },
        GameCommand::EndTurn,
    ];
    commands
        .into_iter()
        .map(|command| submit(server, events, army.player, command))
        .collect()
}

fn submit(
    server: &mut GameServer,
    events: &mut Vec<StoredActionEvent>,
    player: PlayerId,
    command: GameCommand,
) -> ObservedStep {
    let result = server
        .submit_command(player, command.clone())
        .expect("the command is legal");
    events.push(StoredActionEvent {
        player,
        command,
        random: server.last_random().to_vec(),
    });
    result
}

/// Both armies on the board, every Sub dived, every Stealth hidden, and every
/// transport loaded. Returns every command's result in the order played.
fn concealed_match() -> (
    GameSetup,
    GameServer,
    [Army; 2],
    Vec<StoredActionEvent>,
    Vec<ObservedStep>,
) {
    let setup = mirrored_setup();
    let mut server = GameServer::new(setup.clone()).expect("the setup is valid");
    let armies = [find_army(&server, p1()), find_army(&server, p2())];
    let mut events = Vec::new();
    let mut results = Vec::new();
    for army in &armies {
        results.extend(conceal_army(&mut server, &mut events, army));
    }
    // Each seat still sees what it concealed, so the watcher tests below
    // cannot pass on a board with nothing hidden.
    for army in &armies {
        let own = server
            .player_observation(army.player)
            .expect("a seat has a view");
        let hidden = own
            .units
            .iter()
            .filter(|unit| unit.concealment == Concealment::Hidden)
            .count();
        let carried = own
            .units
            .iter()
            .filter(|unit| matches!(unit.location, Location::Cargo { .. }))
            .count();
        assert_eq!(hidden, 2, "the setup dives the Sub and hides the Stealth");
        assert_eq!(carried, 1, "the setup loads the APC");
    }
    (setup, server, armies, events, results)
}

/// Every position a projected event names.
fn event_positions(event: &ObservedEvent) -> Vec<Pos> {
    let reference = |unit: &ObservedUnitRef| match unit {
        ObservedUnitRef::Enemy { position } => vec![*position],
        ObservedUnitRef::Friendly { .. } => Vec::new(),
    };
    match event {
        ObservedEvent::UnitMoved {
            unit,
            from,
            to,
            path,
        } => [reference(unit), vec![*from, *to], path.clone()].concat(),
        ObservedEvent::UnitAppeared { unit, position } => {
            [reference(&unit.reference), vec![*position]].concat()
        }
        ObservedEvent::UnitDisappeared { unit, position } => {
            [reference(unit), vec![*position]].concat()
        }
        ObservedEvent::MovementStopped { unit } | ObservedEvent::UnitRemoved { unit, .. } => {
            reference(unit)
        }
        ObservedEvent::CombatEngaged {
            attacker, defender, ..
        } => [reference(attacker), reference(defender)].concat(),
        ObservedEvent::UnitChanged { unit, state, .. } => {
            [reference(unit), reference(&state.reference)].concat()
        }
        ObservedEvent::TileChanged { position, .. } => vec![*position],
        ObservedEvent::AreaStrikeResolved { center, .. } => vec![*center],
        ObservedEvent::PlayerChanged { .. } | ObservedEvent::PublicEvent { .. } => Vec::new(),
    }
}

fn event_units(event: &ObservedEvent) -> Vec<&ObservedUnit> {
    match event {
        ObservedEvent::UnitAppeared { unit, .. } => vec![unit],
        ObservedEvent::UnitChanged { state, .. } => vec![state],
        _ => Vec::new(),
    }
}

fn event_refs(event: &ObservedEvent) -> Vec<ObservedUnitRef> {
    match event {
        ObservedEvent::UnitMoved { unit, .. }
        | ObservedEvent::UnitDisappeared { unit, .. }
        | ObservedEvent::MovementStopped { unit }
        | ObservedEvent::UnitRemoved { unit, .. } => vec![*unit],
        ObservedEvent::UnitAppeared { unit, .. } => vec![unit.reference],
        ObservedEvent::UnitChanged { unit, state, .. } => vec![*unit, state.reference],
        ObservedEvent::CombatEngaged {
            attacker, defender, ..
        } => vec![*attacker, *defender],
        _ => Vec::new(),
    }
}

/// What every public unit must be: an enemy to the watcher, on the board, in
/// the open, with the HP its Sonja hides hidden.
fn assert_public_unit(unit: &ObservedUnit, context: &str) {
    assert!(
        matches!(unit.reference, ObservedUnitRef::Enemy { .. }),
        "{context}: a watcher has no friendly unit, but was sent {unit:?}"
    );
    assert!(
        matches!(unit.location, Location::Board { .. }),
        "{context}: a watcher was sent a transported unit {unit:?}"
    );
    assert_eq!(
        unit.concealment,
        Concealment::Exposed,
        "{context}: a watcher was sent a hidden unit {unit:?}"
    );
    assert!(
        matches!(unit.hp, ObservedUnitHp::Hidden(_)),
        "{context}: a watcher was sent HP Sonja hides {unit:?}"
    );
}

fn assert_public_observation(observation: &Observation, context: &str) {
    assert_eq!(
        observation.recipient, None,
        "{context}: the public board is addressed to nobody"
    );
    for unit in &observation.units {
        assert_public_unit(unit, context);
    }
    for player in &observation.players {
        let ObservedPlayer::Public {
            relation, funds, ..
        } = player
        else {
            panic!("{context}: a watcher was sent a private player entry {player:?}");
        };
        assert_eq!(*relation, Relation::Opponent, "{context}");
        assert!(funds.is_some(), "{context}: funds are public without fog");
    }
}

fn assert_public_transition(transition: &ObservedTransition, hidden: &[Pos], context: &str) {
    assert_public_observation(&transition.post, context);
    for event in &transition.events {
        for reference in event_refs(event) {
            assert!(
                matches!(reference, ObservedUnitRef::Enemy { .. }),
                "{context}: a watcher was sent a friendly reference in {event:?}"
            );
        }
        for unit in event_units(event) {
            assert_public_unit(unit, context);
        }
        for position in event_positions(event) {
            assert!(
                !hidden.contains(&position),
                "{context}: a watcher was told about a hidden unit at {position} in {event:?}"
            );
        }
    }
}

/// Where a hidden unit's move takes it on the second day.
fn sub_dive_route(army: &Army) -> Pos {
    let sub = side(army, SUB);
    if army.player == p1() {
        Pos::new(sub.x + 1, sub.y)
    } else {
        Pos::new(sub.x - 1, sub.y)
    }
}

fn stealth_route(army: &Army) -> Pos {
    Pos::new(side(army, STEALTH).x, 1)
}

/// Every tile only a hidden unit has stood on by the time command `index` is
/// played, which is everything a watcher must never be told about.
///
/// Each army plays four commands on the first day: the dive, which a watcher
/// sees as the Sub going out of sight, the hide, the load, and the end of the
/// turn. On the second day each army moves its hidden Sub and Stealth.
fn hidden_by(armies: &[Army], index: usize) -> Vec<Pos> {
    let mut hidden = Vec::new();
    for (turn, army) in armies.iter().enumerate() {
        let first = turn * 4;
        if index > first {
            hidden.push(side(army, SUB));
        }
        if index > first + 1 {
            hidden.push(side(army, STEALTH));
        }
    }
    if index >= 8 {
        for army in armies {
            hidden.push(sub_dive_route(army));
            hidden.push(stealth_route(army));
        }
    }
    hidden
}

/// Both hidden units of each army move on the second day, staying hidden.
fn move_hidden_units(
    server: &mut GameServer,
    events: &mut Vec<StoredActionEvent>,
    armies: &[Army],
) -> Vec<ObservedStep> {
    let mut results = Vec::new();
    for army in armies {
        let moves = [
            GameCommand::MoveUnit {
                unit_id: army.sub,
                path: vec![side(army, SUB).into(), sub_dive_route(army).into()],
                action: None,
            },
            GameCommand::MoveUnit {
                unit_id: army.stealth,
                path: vec![side(army, STEALTH).into(), stealth_route(army).into()],
                action: None,
            },
            GameCommand::EndTurn,
        ];
        for command in moves {
            results.push(submit(server, events, army.player, command));
        }
    }
    results
}

#[test]
fn a_watcher_never_sees_a_hidden_unit_cargo_or_hidden_hp() {
    let (_, mut server, armies, mut events, mut results) = concealed_match();

    // The opening board, as a watcher who joins now is sent it.
    let observation = server
        .spectator_observation()
        .expect("a match without fog has a public board");
    assert_public_observation(&observation, "the public board");
    let shown = observation
        .units
        .iter()
        .map(|unit| match unit.reference {
            ObservedUnitRef::Enemy { position } => position,
            ObservedUnitRef::Friendly { .. } => unreachable!(),
        })
        .collect::<Vec<_>>();
    let mut expected = armies
        .iter()
        .flat_map(|army| [side(army, APC), side(army, INFANTRY)])
        .collect::<Vec<_>>();
    expected.sort();
    let mut sorted = shown.clone();
    sorted.sort();
    assert_eq!(
        sorted, expected,
        "a watcher sees each side's APC and its infantry in the open, and nothing else"
    );

    // Each hidden unit moves while it stays hidden, and a watcher is told
    // nothing of it. No transition a watcher is sent names a tile only a
    // hidden unit stood on.
    results.extend(move_hidden_units(&mut server, &mut events, &armies));
    assert_eq!(results.len(), 14);
    for (index, result) in results.iter().enumerate() {
        let transition = result
            .public
            .as_ref()
            .expect("a match without fog has a public transition");
        assert_public_transition(
            transition,
            &hidden_by(&armies, index),
            &format!("command {index}"),
        );
    }
    assert_public_observation(
        &server.spectator_observation().expect("a public board"),
        "the board after the hidden moves",
    );
}

#[test]
fn a_watcher_reviewing_the_match_is_shown_the_public_board() {
    let (setup, mut server, armies, mut events, _) = concealed_match();
    move_hidden_units(&mut server, &mut events, &armies);
    let mut review = MatchReview::new(setup.clone(), events.clone()).expect("the log replays");

    // Jumps, from the end back to the opening.
    for index in (0..=events.len()).rev() {
        review
            .seek_from(events.len(), index, Viewer::Watcher)
            .expect("the boundary is reachable");
        let seen = review
            .observation(Viewer::Watcher)
            .expect("a match without fog has a public board");
        assert_public_observation(&seen, &format!("boundary {index}"));
        let truth = reconstruct_from_events(setup.clone(), &events[..index])
            .expect("the log replays")
            .spectator_observation();
        assert_eq!(Some(seen), truth, "boundary {index}");
    }

    // Steps, which carry the action a watcher may see played.
    for index in 1..=events.len() {
        let transition = review
            .seek_from(index - 1, index, Viewer::Watcher)
            .expect("the boundary is reachable")
            .expect("a match without fog shows a watcher each action");
        assert_public_transition(
            &transition,
            &hidden_by(&armies, index - 1),
            &format!("step {index}"),
        );
        // The board after the step, too, is checked against the tiles the
        // hidden units stood on, not only against the projector that drew it.
        let hidden = hidden_by(&armies, index);
        for unit in &transition.post.units {
            if let ObservedUnitRef::Enemy { position } = unit.reference {
                assert!(!hidden.contains(&position), "step {index}: {unit:?}");
            }
        }
    }
    let last = review
        .observation(Viewer::Watcher)
        .expect("a match without fog has a public board");
    let hidden = hidden_by(&armies, events.len());
    for unit in &last.units {
        let ObservedUnitRef::Enemy { position } = unit.reference else {
            unreachable!();
        };
        assert!(!hidden.contains(&position), "{unit:?}");
    }
}

/// The public board does not lean toward either seat. Two armies that mirror
/// each other are shown to a watcher as mirror images, which a seat's own view
/// standing in for the public one would not do: it would show that seat's
/// hidden units and cargo, and its HP in full.
#[test]
fn a_watcher_sees_both_seats_alike() {
    let (_, server, _, _, results) = concealed_match();
    let observation = server.spectator_observation().expect("a public board");

    let summary = |player: PlayerId| {
        let owner = awvm::semantic::PlayerId::from(player.0.to_string());
        let mut units = observation
            .units
            .iter()
            .filter(|unit| unit.owner == owner)
            .map(|unit| {
                let ObservedUnitRef::Enemy { position } = unit.reference else {
                    panic!("a watcher has no friendly unit: {unit:?}");
                };
                let position = if player == p1() {
                    position
                } else {
                    mirror(position)
                };
                (
                    position,
                    unit.kind,
                    unit.hp,
                    unit.concealment,
                    unit.fuel,
                    unit.ammo,
                )
            })
            .collect::<Vec<_>>();
        units.sort_by_key(|(position, ..)| *position);
        units
    };
    assert!(!summary(p1()).is_empty());
    assert_eq!(summary(p1()), summary(p2()));

    let entries = observation
        .players
        .iter()
        .map(|player| match player {
            ObservedPlayer::Public {
                relation,
                funds,
                commanders,
                ..
            } => (relation.clone(), *funds, commanders.clone()),
            ObservedPlayer::Private { .. } => panic!("a watcher has no private entry"),
        })
        .collect::<Vec<_>>();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0], entries[1]);

    // Each army concealed itself with the same four commands, and a watcher
    // was told the same about each.
    let shape = |results: &[ObservedStep]| {
        results
            .iter()
            .map(|result| {
                result
                    .public
                    .as_ref()
                    .expect("a public transition")
                    .events
                    .iter()
                    .map(|event| {
                        let mut value = serde_json::to_value(event).expect("an event serializes");
                        // Positions are mirrored, so compare what happened
                        // rather than where.
                        strip_positions(&mut value);
                        value
                    })
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>()
    };
    let (first, second) = results.split_at(4);
    let first_shape = shape(first);
    let second_shape = shape(second);
    // The day advances only after the second army ends its turn.
    assert_eq!(first_shape[..3], second_shape[..3]);
}

fn strip_positions(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for key in ["position", "from", "to", "path", "owner", "player"] {
                map.remove(key);
            }
            for (_, child) in map.iter_mut() {
                strip_positions(child);
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(strip_positions),
        _ => {}
    }
}

/// The third day opens: every hidden unit has dived or hidden and moved once,
/// and Orange Star is on the move.
fn third_day() -> (GameServer, [Army; 2], Vec<StoredActionEvent>) {
    let (_, mut server, armies, mut events, _) = concealed_match();
    move_hidden_units(&mut server, &mut events, &armies);
    (server, armies, events)
}

fn seat_transition(result: &ObservedStep, player: PlayerId) -> &ObservedTransition {
    result
        .seats
        .iter()
        .find(|(seat, _)| *seat == player)
        .map(|(_, transition)| transition)
        .expect("every seat has a share")
}

fn public_transition(result: &ObservedStep) -> &ObservedTransition {
    result
        .public
        .as_ref()
        .expect("a match without fog has a public transition")
}

/// Whether an observation shows somebody else's hidden unit at `position`.
fn sees_hidden_enemy_at(observation: &Observation, position: Pos) -> bool {
    observation.units.iter().any(|unit| {
        unit.concealment == Concealment::Hidden
            && unit.reference == ObservedUnitRef::Enemy { position }
    })
}

/// A unit that runs into a hidden one stops short. Its own seat is told it was
/// stopped, and now sees what stopped it. A watcher sees an ordinary move that
/// ends where it ended, and nothing of why.
#[test]
fn a_watcher_sees_a_trapped_move_as_a_short_one() {
    let (mut server, armies, mut events) = third_day();
    let [orange, blue] = &armies;
    let hidden = stealth_route(blue);
    let short = Pos::new(hidden.x - 1, hidden.y);
    let apc = side(orange, APC);
    let path = [apc, Pos::new(apc.x, 1)]
        .into_iter()
        .chain((apc.x + 1..=hidden.x).map(|x| Pos::new(x, 1)))
        .collect::<Vec<_>>();
    let result = submit(
        &mut server,
        &mut events,
        orange.player,
        GameCommand::MoveUnit {
            unit_id: orange.apc,
            path: path.into_iter().map(Tile::from).collect(),
            action: None,
        },
    );

    let own = seat_transition(&result, orange.player);
    assert!(
        own.events
            .iter()
            .any(|event| matches!(event, ObservedEvent::MovementStopped { .. })),
        "the APC's seat is told it was stopped: {:?}",
        own.events
    );
    assert!(
        sees_hidden_enemy_at(&own.post, hidden),
        "the APC's seat now sees the Stealth beside it"
    );

    let public = public_transition(&result);
    assert_public_transition(public, &hidden_by(&armies, 14), "the trapped move");
    assert!(
        !public
            .events
            .iter()
            .any(|event| matches!(event, ObservedEvent::MovementStopped { .. })),
        "a watcher is not told the move was stopped: {:?}",
        public.events
    );
    let ends = public
        .events
        .iter()
        .find_map(|event| match event {
            ObservedEvent::UnitMoved { to, .. } => Some(*to),
            _ => None,
        })
        .expect("a watcher sees the APC move");
    assert_eq!(ends, short, "the move ends where the APC stopped");
}

/// A hidden unit that attacks stays hidden. A watcher sees its target take the
/// damage, and is told neither where the shot came from nor that the two met.
/// The target's seat, which now stands next to it, sees it; a watcher does
/// not.
#[test]
fn a_watcher_is_not_shown_a_hidden_attacker() {
    let (mut server, armies, mut events) = third_day();
    let [orange, blue] = &armies;
    let from = stealth_route(orange);
    let target = side(blue, APC);
    let strike = Pos::new(target.x - 1, target.y);
    let path = (from.x..=strike.x)
        .map(|x| Pos::new(x, from.y))
        .chain(std::iter::once(strike))
        .collect::<Vec<_>>();
    let result = submit(
        &mut server,
        &mut events,
        orange.player,
        GameCommand::MoveUnit {
            unit_id: orange.stealth,
            path: path.into_iter().map(Tile::from).collect(),
            action: Some(PostMoveAction::Attack {
                target: target.into(),
            }),
        },
    );

    let own = seat_transition(&result, orange.player);
    assert!(
        own.events
            .iter()
            .any(|event| matches!(event, ObservedEvent::CombatEngaged { .. })),
        "the attacker's seat sees the fight: {:?}",
        own.events
    );
    let defender = seat_transition(&result, blue.player);
    assert!(
        sees_hidden_enemy_at(&defender.post, strike),
        "the APC's seat detects the Stealth beside it"
    );

    let public = public_transition(&result);
    let mut hidden = hidden_by(&armies, 14);
    hidden.push(strike);
    assert_public_transition(public, &hidden, "the hidden attack");
    assert!(
        !public
            .events
            .iter()
            .any(|event| matches!(event, ObservedEvent::CombatEngaged { .. })),
        "a watcher is not told who fought: {:?}",
        public.events
    );
    assert!(
        public.events.iter().any(|event| matches!(
            event,
            ObservedEvent::UnitChanged {
                unit: ObservedUnitRef::Enemy { position },
                ..
            } if *position == target
        )),
        "a watcher sees the APC damaged: {:?}",
        public.events
    );
    assert!(!sees_hidden_enemy_at(&public.post, strike));
}

/// A hidden unit that one seat has found by standing next to it is that
/// seat's to see. The public board does not show it, so a watcher learns
/// nothing of what either seat has found.
#[test]
fn a_watcher_is_not_shown_what_a_seat_detects() {
    let (mut server, armies, mut events) = third_day();
    let [orange, blue] = &armies;
    let from = sub_dive_route(orange);
    let hidden = sub_dive_route(blue);
    let beside = Pos::new(hidden.x - 1, hidden.y);
    let result = submit(
        &mut server,
        &mut events,
        orange.player,
        GameCommand::MoveUnit {
            unit_id: orange.sub,
            path: (from.x..=beside.x).map(|x| Tile::new(x, 0)).collect(),
            action: None,
        },
    );

    let own = seat_transition(&result, orange.player);
    assert!(
        sees_hidden_enemy_at(&own.post, hidden),
        "the Sub's seat detects the Sub beside it"
    );
    let theirs = seat_transition(&result, blue.player);
    assert!(
        sees_hidden_enemy_at(&theirs.post, beside),
        "and the other seat detects it back"
    );

    let mut concealed = hidden_by(&armies, 14);
    concealed.push(beside);
    assert_public_transition(public_transition(&result), &concealed, "the detection");
    let board = server.spectator_observation().expect("a public board");
    assert_public_observation(&board, "the board after the detection");
    assert!(!sees_hidden_enemy_at(&board, hidden));
    assert!(!sees_hidden_enemy_at(&board, beside));
}

/// Every path a watcher reads through answers by the one rule a match shows
/// watchers its board under: the board they open on, each action as it is
/// played, a moment read back, a step onto it, and a run of the log. Under
/// fog every one of them is empty, and without it every one has the board.
#[test]
fn every_watcher_path_answers_by_the_one_rule() {
    for fog in [false, true] {
        let setup = GameSetup {
            fog_enabled: fog,
            ..mirrored_setup()
        };
        let mut server = GameServer::new(setup.clone()).expect("the setup is valid");
        let shows = !fog;
        assert_eq!(server.shows_watchers(), shows, "fog {fog}");
        assert_eq!(
            server.spectator_observation().is_some(),
            shows,
            "fog {fog}: the board a watcher opens on"
        );
        assert_eq!(
            server.observation_for(Viewer::Watcher),
            server.spectator_observation(),
            "fog {fog}: a watcher's board is the spectator board"
        );

        let army = find_army(&server, p1());
        let mut events = Vec::new();
        let step = submit(
            &mut server,
            &mut events,
            p1(),
            GameCommand::MoveUnit {
                unit_id: army.cargo,
                path: vec![CARGO.into(), Tile::new(3, 1)],
                action: Some(PostMoveAction::Wait),
            },
        );
        assert_eq!(step.public.is_some(), shows, "fog {fog}: a live action");
        assert!(
            step.for_viewer(Viewer::Seat(p1())).is_some(),
            "fog {fog}: the seat that acted is shown it either way"
        );
        submit(&mut server, &mut events, p1(), GameCommand::EndTurn);

        let mut replayed = GameServer::new(setup.clone()).expect("the setup is valid");
        let replay = replayed
            .replay_stored_action_event_observations(&events[0])
            .expect("the log replays");
        assert_eq!(
            replay.public.is_some(),
            shows,
            "fog {fog}: a replayed action"
        );

        let mut review = MatchReview::new(setup, events.clone()).expect("the log replays");
        assert_eq!(review.shows_watchers(), shows, "fog {fog}");
        assert_eq!(
            review.observation(Viewer::Watcher).is_some(),
            shows,
            "fog {fog}: a moment read back"
        );
        assert_eq!(
            review.outline(Viewer::Watcher).is_some(),
            shows,
            "fog {fog}: who acted when"
        );
        review
            .seek_from(events.len(), 0, Viewer::Seat(p1()))
            .expect("the opening is reachable");
        let stepped = review.seek_from(0, 1, Viewer::Watcher);
        if shows {
            assert!(
                stepped.expect("the boundary is reachable").is_some(),
                "fog {fog}: a step onto a moment"
            );
        } else {
            assert!(
                matches!(stepped, Err(ReviewError::Refused)),
                "fog {fog}: a step onto a moment"
            );
            assert_eq!(review.index(), 0, "fog {fog}: a refused step moves nothing");
        }
        assert_eq!(
            review
                .seat_steps(Viewer::Watcher, 1, events.len())
                .expect("the run replays")
                .is_some(),
            shows,
            "fog {fog}: a run of the log"
        );
        assert!(
            review
                .seat_steps(Viewer::Seat(p2()), 1, events.len())
                .expect("the run replays")
                .is_some(),
            "fog {fog}: a seat reads its own run either way"
        );
    }
}

/// Under fog a watcher is sent nothing: no board, and no action as it is
/// played, while each seat is still sent its share.
#[test]
fn a_fogged_match_has_no_public_board_or_transition() {
    let setup = GameSetup {
        fog_enabled: true,
        ..mirrored_setup()
    };
    let mut server = GameServer::new(setup).expect("the setup is valid");
    let army = find_army(&server, p1());
    let results = conceal_army(&mut server, &mut Vec::new(), &army);
    for (index, result) in results.iter().enumerate() {
        assert!(
            result.public.is_none(),
            "command {index} gives a watcher of a fogged match nothing"
        );
        assert_eq!(
            result.seats.len(),
            2,
            "command {index} still gives each seat its share"
        );
    }
    assert!(server.spectator_observation().is_none());
    assert!(server.observation_for(Viewer::Watcher).is_none());
}
