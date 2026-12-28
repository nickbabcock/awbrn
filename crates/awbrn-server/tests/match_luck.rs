//! Where a match's luck comes from, and that nobody can know it in advance.
//!
//! Every match used to be keyed by the same seed, so the luck tape was the
//! same in every match and the first attack of each one rolled the highest
//! good luck there is. A match rebuilt from its log also started that tape
//! over, so the rolls a seat had already watched came round again.

use std::collections::BTreeSet;

use awbrn_map::{AwbrnMap, Deployment, Dimensions, Pos};
use awbrn_server::{
    Co, GameCommand, GameServer, GameSetup, MatchSeed, PlayerId, PlayerSetup, PostMoveAction,
    ServerUnitId, StoredActionEvent, reconstruct_from_events,
};
use awbrn_types::{GraphicalTerrain, PlayerFaction, Unit, VisualHp};
use awvm::random::RandomToken;
use awvm::semantic::Location;

/// Orange Star's units stand on the top row and Blue Moon's under them, so
/// each Orange Star unit can attack the one beneath it without moving. The
/// bottom row is left for a third seat.
fn setup(seed: MatchSeed, pairs: u8, attacker: Unit, co: Co) -> GameSetup {
    let seat = |faction| PlayerSetup {
        faction,
        team: None,
        starting_funds: 1000,
        co,
        unit_bans: Vec::new(),
    };
    let mut map = AwbrnMap::new(Dimensions::new(pairs, 3), GraphicalTerrain::Plain);
    for x in 0..pairs {
        for (y, unit, faction) in [
            (0, attacker, PlayerFaction::OrangeStar),
            (1, Unit::Infantry, PlayerFaction::BlueMoon),
        ] {
            map.deploy(
                Pos::new(x, y),
                Deployment {
                    unit,
                    hp: VisualHp::new(10),
                    faction,
                },
            )
            .unwrap();
        }
    }
    GameSetup {
        map,
        players: vec![
            seat(PlayerFaction::OrangeStar),
            seat(PlayerFaction::BlueMoon),
        ],
        fog_enabled: false,
        rng_seed: seed,
        unit_bans: vec![],
        lab_units: vec![],
    }
}

/// The Orange Star unit in column `x` attacks the unit beneath it.
fn attack(server: &GameServer, x: u8) -> GameCommand {
    let unit = server
        .state()
        .units
        .iter()
        .find(|unit| {
            unit.location
                == Location::Board {
                    position: Pos::new(x, 0),
                }
        })
        .map(|unit| ServerUnitId(u64::from(unit.id.get())))
        .unwrap();
    GameCommand::MoveUnit {
        unit_id: unit,
        path: vec![Pos::new(x, 0).into()],
        action: Some(PostMoveAction::Attack {
            target: Pos::new(x, 1).into(),
        }),
    }
}

/// Play one attack per column, and keep what each one was recorded as.
fn play(setup: GameSetup, pairs: u8) -> Vec<StoredActionEvent> {
    let mut server = GameServer::new(setup).unwrap();
    (0..pairs)
        .map(|x| {
            let command = attack(&server, x);
            server.submit_command(PlayerId(0), command.clone()).unwrap();
            StoredActionEvent {
                player: PlayerId(0),
                command,
                random: server.last_random().to_vec(),
            }
        })
        .collect()
}

/// The duel, with a third seat on the bottom row that takes no part in it.
fn three_seats(seed: MatchSeed, pairs: u8) -> GameSetup {
    let mut setup = setup(seed, pairs, Unit::Infantry, Co::Andy);
    setup
        .map
        .deploy(
            Pos::new(0, 2),
            Deployment {
                unit: Unit::Infantry,
                hp: VisualHp::new(10),
                faction: PlayerFaction::YellowComet,
            },
        )
        .unwrap();
    setup.players.push(PlayerSetup {
        faction: PlayerFaction::YellowComet,
        ..setup.players[0].clone()
    });
    setup
}

/// A seed from 8 bytes that differ from one another, as a host's do.
fn seed(n: u8) -> MatchSeed {
    let mut bytes = [0; 8];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = n.wrapping_mul(97).wrapping_add(index as u8).rotate_left(3);
    }
    MatchSeed::from_u64(u64::from_le_bytes(bytes))
}

fn first_good_luck(random: &[RandomToken]) -> i64 {
    match random.first() {
        Some(RandomToken::CombatGoodLuck(value)) => *value,
        other => panic!("an attack opens on its good luck, not {other:?}"),
    }
}

/// The audit's probe: two matches on different maps, with different units
/// and commanders, rolled the same first attack. Keyed apart, they do not.
#[test]
fn matches_keyed_apart_roll_apart() {
    let a = play(setup(seed(1), 5, Unit::Infantry, Co::Andy), 1);
    let b = play(setup(seed(2), 12, Unit::Mech, Co::Max), 1);
    assert_ne!(a[0].random, b[0].random);
}

/// The first attack of a match is not one known roll. Across matches it
/// rolls everything good luck can be.
#[test]
fn the_first_attack_of_a_match_is_not_a_known_roll() {
    let first: BTreeSet<_> = (0..=255)
        .map(|n| first_good_luck(&play(setup(seed(n), 1, Unit::Infantry, Co::Andy), 1)[0].random))
        .collect();
    assert_eq!(first, (0..=9).collect());
}

/// One key gives one match: a match played twice from the same setup rolls
/// the same, which is what lets the host rebuild it.
#[test]
fn one_key_rolls_one_way() {
    let setup = || setup(seed(9), 6, Unit::Infantry, Co::Andy);
    assert_eq!(play(setup(), 6), play(setup(), 6));
}

/// A match the host rebuilds from its log, as it does after every eviction,
/// rolls on as the match it rebuilt would have. It does not go back to the
/// start of its luck and roll again what the seats have already seen.
#[test]
fn a_match_rebuilt_from_its_log_rolls_on_where_it_was() {
    const PAIRS: u8 = 8;
    let setup = || setup(seed(3), PAIRS, Unit::Infantry, Co::Andy);
    let played = play(setup(), PAIRS);

    for x in 1..PAIRS {
        let mut rebuilt = reconstruct_from_events(setup(), &played[..usize::from(x)]).unwrap();
        let command = attack(&rebuilt, x);
        rebuilt.submit_command(PlayerId(0), command).unwrap();
        assert_eq!(
            rebuilt.last_random(),
            played[usize::from(x)].random,
            "attack {x} after a rebuild"
        );
    }
}

/// A command the match refuses rolls nothing, so the next one rolls as it
/// would have had the refused one never been sent. Sending commands that
/// fail is not a way to move the luck along.
#[test]
fn a_refused_command_rolls_nothing() {
    let setup = || setup(seed(4), 2, Unit::Infantry, Co::Andy);
    let played = play(setup(), 2);

    let mut server = GameServer::new(setup()).unwrap();
    let first = attack(&server, 0);
    server.submit_command(PlayerId(0), first.clone()).unwrap();
    // The unit in column 0 has acted, so it may not attack again.
    server.submit_command(PlayerId(0), first).unwrap_err();
    let second = attack(&server, 1);
    server.submit_command(PlayerId(0), second).unwrap();
    assert_eq!(server.last_random(), played[1].random);
}

/// A seat that resigns leaves through its own path, and a rebuilt match reads
/// that resignation back from the log like any other action. It still counts,
/// so the attacks after it roll on where they were. A resignation that the
/// rebuild did not count would hand the next attack a stream an earlier one
/// had already rolled.
#[test]
fn a_resignation_counts_when_the_match_is_rebuilt() {
    const PAIRS: u8 = 4;
    let setup = || three_seats(seed(5), PAIRS);

    // Orange Star attacks, Yellow Comet resigns out of turn, and Orange Star
    // attacks on.
    let mut server = GameServer::new(setup()).unwrap();
    let mut played = Vec::new();
    for (player, x) in [(0, Some(0)), (2, None), (0, Some(1)), (0, Some(2))] {
        let command = x.map_or(GameCommand::Resign, |x| attack(&server, x));
        server
            .submit_command(PlayerId(player), command.clone())
            .unwrap();
        played.push(StoredActionEvent {
            player: PlayerId(player),
            command,
            random: server.last_random().to_vec(),
        });
    }

    for next in 2..played.len() {
        let mut rebuilt = reconstruct_from_events(setup(), &played[..next]).unwrap();
        let event = &played[next];
        rebuilt
            .submit_command(event.player, event.command.clone())
            .unwrap();
        assert_eq!(
            rebuilt.last_random(),
            event.random,
            "action {next} after a rebuild"
        );
    }
}
