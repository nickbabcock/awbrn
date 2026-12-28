//! Stepping through a played match.
//!
//! The thing that would be wrong and look right is a boundary that reports a
//! board the match never stood at, because the cursor arrived there by a route
//! that skipped something. So the tests here reach every boundary twice — once
//! through the cursor, once by replaying the log from its first action — and
//! compare what a recipient is shown.

use awbrn_ai::{HARD_V2, profile};
use awbrn_map::{AwbrnMap, AwbwMapData, Deployment, Dimensions, Pos, Tile, ValidatedMapDocument};
use awbrn_server::{
    Arrival, Co, GameCommand, GameServer, GameSetup, MatchReview, PlayerId, PlayerSetup,
    PostMoveAction, ReviewError, ServerUnitId, StoredActionEvent, Viewer, reconstruct_from_events,
    review::{BoardlessObservation, SeatStep, changed_tiles},
};
use awbrn_types::{
    Faction as TerrainFaction, GraphicalTerrain, PlayerFaction, Property, Unit, VisualHp,
};
use awvm::semantic::{Location, ObservedBoard, ObservedEvent, ObservedUnitRef};
use std::ops::ControlFlow;

fn p1() -> PlayerId {
    PlayerId(0)
}

fn p2() -> PlayerId {
    PlayerId(1)
}

/// A board with something on it worth doing: a base and a city for each side.
fn contested_setup(fog: bool) -> GameSetup {
    let mut setup = GameSetup {
        map: AwbrnMap::new(Dimensions::new(9, 5), GraphicalTerrain::Plain),
        players: vec![
            PlayerSetup {
                faction: PlayerFaction::OrangeStar,
                team: None,
                starting_funds: 10_000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
            PlayerSetup {
                faction: PlayerFaction::BlueMoon,
                team: None,
                starting_funds: 10_000,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
        ],
        fog_enabled: fog,
        rng_seed: awbrn_server::MatchSeed::from_u64(0x5eed),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    };

    let mut set = |position, property| setup.map.set_terrain(position, property);
    set(
        Pos::new(0, 2),
        GraphicalTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)),
    );
    set(
        Pos::new(1, 2),
        GraphicalTerrain::Property(Property::Base(TerrainFaction::Player(
            PlayerFaction::OrangeStar,
        ))),
    );
    set(
        Pos::new(8, 2),
        GraphicalTerrain::Property(Property::HQ(PlayerFaction::BlueMoon)),
    );
    set(
        Pos::new(7, 2),
        GraphicalTerrain::Property(Property::Base(TerrainFaction::Player(
            PlayerFaction::BlueMoon,
        ))),
    );
    set(
        Pos::new(4, 1),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Neutral)),
    );
    set(
        Pos::new(4, 3),
        GraphicalTerrain::Property(Property::City(TerrainFaction::Neutral)),
    );
    setup
}

fn play_ai_turn(
    server: &mut GameServer,
    events: &mut Vec<StoredActionEvent>,
    player: PlayerId,
    profile_id: &str,
    seed: u64,
) {
    let profile = profile(profile_id).expect("the profile is seated");
    events.extend(awbrn_server::play_ai_turn(server, player, profile, seed));
}

/// A log long enough to cross the checkpoint spacing more than once.
fn played_match(fog: bool) -> (GameSetup, Vec<StoredActionEvent>) {
    played_days(fog, 8)
}

fn played_days(fog: bool, days: u64) -> (GameSetup, Vec<StoredActionEvent>) {
    let setup = contested_setup(fog);
    let mut server = GameServer::new(setup.clone()).expect("the setup is valid");
    let mut events = Vec::new();
    for day in 0..days {
        for (slot, player) in [(0usize, p1()), (1, p2())] {
            // The fixed v2 profile keeps this log the same when a tier
            // changes.
            let profile = HARD_V2;
            play_ai_turn(
                &mut server,
                &mut events,
                player,
                profile.id,
                profile.turn_seed(setup.rng_seed.ai_seed(), slot, day),
            );
        }
    }
    (setup, events)
}

#[test]
fn every_boundary_shows_the_board_the_match_stood_at() {
    let (setup, events) = played_match(false);
    assert!(
        events.len() > 64,
        "the log has to cross the checkpoint spacing: {}",
        events.len()
    );
    let mut review = MatchReview::new(setup.clone(), events.clone()).expect("the log replays");

    // Backwards, so the cursor is rebuilt from a checkpoint every time, and
    // then forwards, so it is stepped. Both routes have to agree with a log
    // replayed from its first action.
    let boundaries = (0..=events.len())
        .rev()
        .chain(0..=events.len())
        .collect::<Vec<_>>();
    let mut from = events.len();
    for index in boundaries {
        review
            .seek_from(from, index, Viewer::Seat(p1()))
            .expect("the boundary is reachable");
        from = index;
        assert_eq!(review.index(), index);
        let expected = reconstruct_from_events(setup.clone(), &events[..index])
            .expect("the log replays")
            .player_observation(p1());
        assert_eq!(
            review.observation(Viewer::Seat(p1())),
            expected,
            "boundary {index} disagrees with a replay of the same actions"
        );
    }
}

/// Each way a reader moves through a match, from the live board: a jump back,
/// a step forward, a step back, and back to live by a jump and by a step.
/// Every answer carries one board, and it is the board the match stood at
/// there, as the reader is entitled to see it. A step carries it as its
/// action's post-state, and nothing else.
#[test]
fn a_seek_lands_on_the_board_it_names_by_every_route() {
    for fog in [false, true] {
        let (setup, events) = played_match(fog);
        let latest = events.len();
        let mid = latest / 2;
        let mut viewers = vec![Viewer::Seat(p1()), Viewer::Seat(p2())];
        if !fog {
            viewers.push(Viewer::Watcher);
        }
        for viewer in viewers {
            let mut review =
                MatchReview::new(setup.clone(), events.clone()).expect("the log replays");
            let truth = |index: usize| {
                reconstruct_from_events(setup.clone(), &events[..index])
                    .expect("the log replays")
                    .observation_for(viewer)
                    .expect("the viewer may read this match")
            };
            let mut seek = |from: usize, to: usize| {
                let arrival = review
                    .seek(from, to, viewer)
                    .expect("the boundary is reachable")
                    .expect("the viewer is shown a board");
                assert_eq!(review.index(), to);
                assert_eq!(
                    Some(arrival.board()),
                    review.observation(viewer).as_ref(),
                    "{viewer:?} (fog {fog}) arrives at {to} on the board the cursor stands at"
                );
                arrival
            };

            // In order, each from where the last left the reader, but the
            // last: a reader one action behind steps onto the live board.
            let routes = [
                ("a jump back", latest, mid, false),
                ("a step forward", mid, mid + 1, true),
                ("a step back", mid + 1, mid, false),
                ("a jump back to live", mid, latest, false),
                ("a step back to live", latest - 1, latest, true),
            ];
            for (route, from, to, is_step) in routes {
                let arrival = seek(from, to);
                assert_eq!(
                    matches!(arrival, Arrival::Step(_)),
                    is_step,
                    "{route} for {viewer:?} (fog {fog}) is told as {arrival:?}"
                );
                assert_eq!(
                    arrival.board(),
                    &truth(to),
                    "{route} for {viewer:?} (fog {fog}) lands on the board at {to}"
                );
            }
        }
    }
}

#[test]
fn the_outline_names_a_day_and_a_seat_for_every_boundary() {
    let (setup, events) = played_match(false);
    let review = MatchReview::new(setup, events.clone()).expect("the log replays");

    let outline = review
        .outline(Viewer::Watcher)
        .expect("an open match's past is public");
    assert_eq!(outline.len(), events.len() + 1);
    assert_eq!(outline[0].day, 1);
    assert_eq!(
        outline[0].acting_slot, None,
        "no action opens the match, so no seat took one"
    );
    for (index, event) in events.iter().enumerate() {
        assert_eq!(
            outline[index + 1].acting_slot,
            Some(event.player.0),
            "boundary {} names the seat that reached it",
            index + 1
        );
    }
    assert!(
        outline.last().expect("a boundary").day > 1,
        "eight days of play should leave the first one"
    );
}

#[test]
fn a_live_action_names_the_boundary_its_outline_reads() {
    // What a page is told of each action as it lands, by the server that
    // takes it, has to be what the outline a review grows by `append` says
    // of the same boundary, or a log built from the one and read back from
    // the other would disagree.
    let (setup, events) = played_days(true, 3);
    let mut live = GameServer::new(setup.clone()).expect("the setup is valid");
    let mut review = MatchReview::new(setup.clone(), Vec::new()).expect("the setup is valid");
    let mut told = vec![(live.action_count(), live.boundary())];
    for event in &events {
        live.submit_command(event.player, event.command.clone())
            .expect("the match takes the command again");
        told.push((live.action_count(), live.boundary()));
        review
            .append(event.clone())
            .expect("the action extends the log");

        // A refused command, from a seat whose turn it is not, reaches no
        // boundary.
        let before = (live.action_count(), live.boundary());
        let idle = if before.1.active_slot == Some(p1().0) {
            p2()
        } else {
            p1()
        };
        let refused = live.submit_command(idle, GameCommand::EndTurn);
        assert!(refused.is_err(), "it is not that seat's turn");
        assert_eq!((live.action_count(), live.boundary()), before);
    }

    let outline = review
        .outline(Viewer::Seat(p1()))
        .expect("a seat reads its match's past");
    assert_eq!(outline.len(), events.len() + 1);
    for (index, boundary) in told {
        assert_eq!(outline[index], boundary, "boundary {index}");
    }
    // A review built from the whole log reads the same outline.
    let whole = MatchReview::new(setup, events).expect("the log replays");
    assert_eq!(whole.outline(Viewer::Seat(p1())), Some(outline));
}

#[test]
fn a_single_step_forward_reports_the_action_it_took() {
    let (setup, events) = played_match(false);
    let mut review = MatchReview::new(setup.clone(), events.clone()).expect("the log replays");
    let mut oracle = GameServer::new(setup).expect("the setup is valid");
    let step = oracle
        .replay_stored_action_event_observations(&events[0])
        .expect("the first action replays");

    for viewer in [Viewer::Seat(p1()), Viewer::Seat(p2()), Viewer::Watcher] {
        review
            .seek_from(events.len(), 0, viewer)
            .expect("the opening is reachable");
        let observed = review
            .seek_from(0, 1, viewer)
            .expect("the first action is reachable")
            .expect("a single step reports the action it took");
        assert_eq!(
            Some(&observed),
            step.for_viewer(viewer),
            "{viewer:?} is shown their own share of the action, and nobody else's"
        );
    }

    assert!(
        review
            .seek_from(1, 3, Viewer::Seat(p1()))
            .expect("the boundary is reachable")
            .is_none(),
        "a jump reports the position it arrived at and no action"
    );
}

#[test]
fn two_readers_each_step_from_where_they_stand() {
    // Both seats read the same match at once, each from a moment of its own.
    // The cursor they share stands wherever the other left it, and a step is
    // still a step for whoever took one.
    let (setup, events) = played_match(false);
    let mut review = MatchReview::new(setup.clone(), events.clone()).expect("the log replays");
    let mut oracle = GameServer::new(setup).expect("the setup is valid");
    let steps = events
        .iter()
        .map(|event| {
            oracle
                .replay_stored_action_event_observations(event)
                .expect("the log replays")
        })
        .collect::<Vec<_>>();
    let latest = events.len();
    let (one, two) = (Viewer::Seat(p1()), Viewer::Seat(p2()));

    assert!(
        review
            .seek_from(latest, 2, one)
            .expect("reachable")
            .is_none()
    );
    assert!(
        review
            .seek_from(latest, 40, two)
            .expect("reachable")
            .is_none()
    );
    for (from_one, from_two) in [(2, 40), (3, 41), (4, 42)] {
        let stepped = review
            .seek_from(from_one, from_one + 1, one)
            .expect("reachable")
            .expect("a step from where the first reader stands");
        assert_eq!(Some(&stepped), steps[from_one].for_viewer(one));
        assert_eq!(review.observation(one), Some(stepped.post));

        let stepped = review
            .seek_from(from_two, from_two + 1, two)
            .expect("reachable")
            .expect("a step from where the second reader stands");
        assert_eq!(Some(&stepped), steps[from_two].for_viewer(two));
        assert_eq!(review.observation(two), Some(stepped.post));
    }

    // A move that is not one action on from where the reader stands is a
    // jump, wherever the cursor happens to be.
    assert_eq!(review.index(), 43);
    assert!(review.seek_from(4, 44, one).expect("reachable").is_none());
    assert_eq!(review.index(), 44);
}

#[test]
fn a_recorded_action_extends_the_log_without_moving_the_cursor() {
    let (setup, mut events) = played_match(false);
    let tail = events.pop().expect("the log has an action");
    let mut review = MatchReview::new(setup, events.clone()).expect("the log replays");

    review
        .seek_from(events.len(), 2, Viewer::Seat(p1()))
        .expect("the boundary is reachable");
    review.append(tail).expect("the action replays");

    assert_eq!(
        review.index(),
        2,
        "the viewer stays where they were reading"
    );
    assert_eq!(review.latest_index(), events.len() + 1);
    assert_eq!(
        review.outline(Viewer::Seat(p1())).map(<[_]>::len),
        Some(events.len() + 2)
    );
}

#[test]
fn a_fogged_match_shows_a_watcher_nothing() {
    let (setup, events) = played_match(true);
    let mut review = MatchReview::new(setup, events.clone()).expect("the log replays");
    review
        .seek_from(events.len(), 3, Viewer::Seat(p1()))
        .expect("the boundary is reachable");

    // The outline says who acted when, and a seek the length of the log:
    // both are refused, and the cursor a seat left stays where it was.
    assert!(!review.shows_watchers());
    assert!(!review.may_read(Viewer::Watcher));
    assert_eq!(review.outline(Viewer::Watcher), None);
    for index in [0, 3, 4, events.len()] {
        assert!(
            matches!(
                review.seek_from(3, index, Viewer::Watcher),
                Err(ReviewError::Refused)
            ),
            "a seek to {index} is refused to somebody watching a fogged match"
        );
        assert_eq!(review.index(), 3, "a refused seek leaves the cursor alone");
    }
    assert!(
        matches!(
            review.seek(3, 4, Viewer::Watcher),
            Err(ReviewError::Refused)
        ),
        "a step is refused to somebody watching a fogged match, board and all"
    );
    assert_eq!(
        review.observation(Viewer::Watcher),
        None,
        "a fogged match has no public board to show somebody watching"
    );
    assert!(
        review
            .seat_steps(Viewer::Watcher, 1, events.len())
            .expect("no replay fails")
            .is_none()
    );

    // A seat still reads its own past.
    assert_eq!(
        review.outline(Viewer::Seat(p2())).map(<[_]>::len),
        Some(events.len() + 1)
    );
    assert!(
        review
            .seek_from(3, 4, Viewer::Seat(p2()))
            .expect("the boundary is reachable")
            .is_some(),
        "a seat's step shows its own share of the action"
    );
    assert!(
        review.observation(Viewer::Seat(p2())).is_some(),
        "a seat still reads its own view of a fogged match"
    );
}

#[test]
fn a_seat_the_match_does_not_have_is_refused_without_moving() {
    let (setup, events) = played_match(false);
    let mut review = MatchReview::new(setup, events.clone()).expect("the log replays");
    review
        .seek_from(events.len(), 2, Viewer::Watcher)
        .expect("the boundary is reachable");
    let stranger = Viewer::Seat(PlayerId(7));
    assert!(!review.may_read(stranger));
    assert_eq!(review.outline(stranger), None);
    // A single step, which would project the action for the viewer, and a
    // jump: neither moves the cursor, nor panics.
    for index in [3, 0, events.len()] {
        assert!(matches!(
            review.seek_from(2, index, stranger),
            Err(ReviewError::Refused)
        ));
        assert_eq!(review.index(), 2);
    }
    assert_eq!(
        review
            .seek_from(2, 3, Viewer::Watcher)
            .expect("the step is reachable")
            .map(|step| step.post),
        review.observation(Viewer::Watcher),
        "the cursor goes on from where it was"
    );
}

#[test]
fn a_seat_reviewing_a_fogged_match_is_shown_only_its_own_view() {
    let (setup, events) = played_match(true);
    let mut review = MatchReview::new(setup.clone(), events.clone()).expect("the log replays");
    review
        .seek_from(events.len(), events.len() / 2, Viewer::Seat(p1()))
        .expect("the boundary is reachable");

    let seen = review
        .observation(Viewer::Seat(p1()))
        .expect("a seat has a view");
    let truth = reconstruct_from_events(setup, &events[..events.len() / 2])
        .expect("the log replays")
        .player_observation(p1())
        .expect("a seat has a view");
    assert_eq!(
        seen, truth,
        "a reviewed boundary is the same projection the match would have sent"
    );
}

/// Every seat's share of every action, stepped from the opening. A live match
/// shows each seat a share of every action, empty where it saw nothing.
fn shares_from_the_opening(
    setup: &GameSetup,
    events: &[StoredActionEvent],
    player: PlayerId,
) -> Vec<(
    awvm::semantic::Observation,
    awvm::semantic::ObservedTransition,
)> {
    let mut server = GameServer::new(setup.clone()).expect("the setup is valid");
    events
        .iter()
        .map(|event| {
            let before = server
                .player_observation(player)
                .expect("the seat has a view");
            let observed = server
                .replay_stored_action_event_observations(event)
                .expect("the log replays");
            let share = observed
                .for_viewer(Viewer::Seat(player))
                .cloned()
                .expect("every seat is shown a share of every action");
            (before, share)
        })
        .collect()
}

/// Amber Valley, the arena's board, which gives the AI room to fight.
const AMBER_VALLEY: &str = include_str!("../../../assets/maps/61748.json");

/// A fogged match on a real board, both seats played by the AI as a host
/// plays them, until the log holds `actions` actions.
fn fogged_battle(actions: usize) -> (GameSetup, Vec<StoredActionEvent>) {
    let data: AwbwMapData = serde_json::from_str(AMBER_VALLEY).expect("the map parses");
    let document = ValidatedMapDocument::try_from(&data).expect("the map is valid");
    let players: Vec<_> = [PlayerFaction::OrangeStar, PlayerFaction::BlueMoon]
        .into_iter()
        .map(|faction| PlayerSetup {
            faction,
            team: None,
            starting_funds: 5_000,
            co: Co::Andy,
            unit_bans: Vec::new(),
        })
        .collect();
    let armies: Vec<_> = players.iter().map(|player| player.faction).collect();
    let setup = GameSetup {
        map: AwbrnMap::from_map(&document.map().with_seat_armies(&armies)),
        players,
        fog_enabled: true,
        rng_seed: awbrn_server::MatchSeed::from_u64(11),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    };
    let mut server = GameServer::new(setup.clone()).expect("the setup is valid");
    let mut events = Vec::new();
    while events.len() < actions {
        let Some(player) = server.active_player() else {
            break;
        };
        let seed = HARD_V2.turn_seed(
            setup.rng_seed.ai_seed(),
            usize::from(player.0),
            server.state().turn.day,
        );
        events.extend(awbrn_server::play_ai_turn(
            &mut server,
            player,
            &HARD_V2,
            seed,
        ));
    }
    (setup, events)
}

#[test]
fn a_seats_steps_are_its_own_share_of_each_action_and_nothing_else() {
    let (setup, events) = fogged_battle(400);
    let end = events.len();

    // The log has to hold what fog hides and what it recomputes: an attack, a
    // load, an enemy move a seat was not shown, and turns that open on a new
    // field of view. Each is checked against the projections themselves.
    let attacks = events
        .iter()
        .filter(|event| {
            matches!(
                event.command,
                GameCommand::MoveUnit {
                    action: Some(PostMoveAction::Attack { .. }),
                    ..
                }
            )
        })
        .count();
    let turns = events
        .iter()
        .filter(|event| matches!(event.command, GameCommand::EndTurn))
        .count();
    assert!(end > 96, "the log has to cross checkpoints: {end}");
    assert!(attacks > 0, "the AI has to fight under the fog");
    assert!(turns > 4, "turns have to open under the fog: {turns}");

    let hidden_moves = assert_steps_are_each_seats_share(&setup, &events);
    assert!(hidden_moves > 0, "some enemy move has to stay in the fog");
}

/// Every run of the log, read for each seat, against the seat's share of
/// each action stepped from the opening. Returns how many enemy moves a seat
/// was shown nothing moving in.
fn assert_steps_are_each_seats_share(setup: &GameSetup, events: &[StoredActionEvent]) -> usize {
    let review = MatchReview::new(setup.clone(), events.to_vec()).expect("the log replays");
    let end = events.len();
    let mut hidden_moves = 0;
    for player in [p1(), p2()] {
        let truth = shares_from_the_opening(setup, events, player);
        for (event, (_, share)) in events.iter().zip(&truth) {
            let shown_a_move = share
                .events
                .iter()
                .any(|observed| matches!(observed, ObservedEvent::UnitMoved { .. }));
            if event.player != player
                && matches!(event.command, GameCommand::MoveUnit { .. })
                && !shown_a_move
            {
                hidden_moves += 1;
            }
        }
        // Runs that start on, just after, and far from a checkpoint, and ones
        // that cross one or run to the end, where the log is that long.
        let runs = [
            (1, 5),
            (32, 40),
            (33, 33),
            (30, end - 1),
            (end, end),
            (1, end),
        ];
        for (first, last) in runs
            .into_iter()
            .filter(|&(first, last)| last <= end && first <= last)
        {
            let run = review
                .seat_steps(Viewer::Seat(player), first, last)
                .expect("the run replays")
                .expect("the seat plays in the match");
            assert_eq!(run.first, first);
            assert_eq!(
                run.before,
                truth[first - 1].0,
                "the board before boundary {first} is the seat's own"
            );
            assert_eq!(run.steps.len(), last - first + 1);
            for (offset, step) in run.steps.iter().enumerate() {
                assert_eq!(
                    step,
                    &truth[first - 1 + offset].1,
                    "boundary {} is the seat's own share of that action",
                    first + offset
                );
            }
        }
    }
    hidden_moves
}

/// A plain under fog. Orange Star's one Infantry at 3, 2 sees two tiles round
/// it; Blue Moon stands just outside that, then moves a Tank wholly in the
/// fog, fires an Artillery from it, and walks an Infantry out of sight into
/// an APC the other seat never sees.
fn fogged_skirmish() -> (GameSetup, Vec<StoredActionEvent>) {
    let mut setup = GameSetup {
        map: AwbrnMap::new(Dimensions::new(16, 5), GraphicalTerrain::Plain),
        players: vec![
            PlayerSetup {
                faction: PlayerFaction::OrangeStar,
                team: None,
                starting_funds: 0,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
            PlayerSetup {
                faction: PlayerFaction::BlueMoon,
                team: None,
                starting_funds: 0,
                co: Co::Andy,
                unit_bans: Vec::new(),
            },
        ],
        fog_enabled: true,
        rng_seed: awbrn_server::MatchSeed::from_u64(7),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    };
    setup.map.set_terrain(
        Pos::new(0, 2),
        GraphicalTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)),
    );
    setup.map.set_terrain(
        Pos::new(15, 2),
        GraphicalTerrain::Property(Property::HQ(PlayerFaction::BlueMoon)),
    );
    for (x, y, unit, faction) in [
        (3, 2, Unit::Infantry, PlayerFaction::OrangeStar),
        (6, 2, Unit::Artillery, PlayerFaction::BlueMoon),
        (6, 4, Unit::Apc, PlayerFaction::BlueMoon),
        (12, 0, Unit::Tank, PlayerFaction::BlueMoon),
        (5, 2, Unit::Infantry, PlayerFaction::BlueMoon),
    ] {
        setup
            .map
            .deploy(
                Pos::new(x, y),
                Deployment {
                    unit,
                    hp: VisualHp::new(10),
                    faction,
                },
            )
            .expect("the tile is on the board and empty");
    }

    let mut server = GameServer::new(setup.clone()).expect("the setup is valid");
    let unit_at = |server: &mut GameServer, x, y| {
        let position = Pos::new(x, y);
        server
            .player_observation(p2())
            .expect("the seat plays")
            .units
            .iter()
            .find_map(|unit| match (&unit.reference, &unit.location) {
                (ObservedUnitRef::Friendly { unit }, Location::Board { position: at })
                    if *at == position =>
                {
                    Some(ServerUnitId(u64::from(unit.get())))
                }
                _ => None,
            })
            .expect("Blue Moon has a unit there")
    };
    let path = |tiles: &[(u8, u8)]| tiles.iter().map(|&(x, y)| Tile::new(x, y)).collect();
    let mut events = Vec::new();
    let mut play = |server: &mut GameServer, player, command: GameCommand| {
        server
            .submit_command(player, command.clone())
            .expect("the order is legal");
        events.push(StoredActionEvent {
            player,
            command,
            random: server.last_random().to_vec(),
        });
    };
    play(&mut server, p1(), GameCommand::EndTurn);
    let tank = unit_at(&mut server, 12, 0);
    play(
        &mut server,
        p2(),
        GameCommand::MoveUnit {
            unit_id: tank,
            path: path(&[(12, 0), (12, 1), (12, 2), (12, 3), (12, 4)]),
            action: Some(PostMoveAction::Wait),
        },
    );
    let artillery = unit_at(&mut server, 6, 2);
    play(
        &mut server,
        p2(),
        GameCommand::MoveUnit {
            unit_id: artillery,
            path: path(&[(6, 2)]),
            action: Some(PostMoveAction::Attack {
                target: Tile::new(3, 2),
            }),
        },
    );
    let (infantry, apc) = (unit_at(&mut server, 5, 2), unit_at(&mut server, 6, 4));
    play(
        &mut server,
        p2(),
        GameCommand::MoveUnit {
            unit_id: infantry,
            path: path(&[(5, 2), (5, 3), (6, 3), (6, 4)]),
            action: Some(PostMoveAction::Load {
                transport_id: apc.0,
            }),
        },
    );
    play(&mut server, p2(), GameCommand::EndTurn);
    (setup, events)
}

#[test]
fn a_seats_steps_through_a_fogged_skirmish_are_its_own_share() {
    let (setup, events) = fogged_skirmish();
    let hidden_moves = assert_steps_are_each_seats_share(&setup, &events);
    // Blue Moon gives three orders, and Orange Star is shown none of them
    // moving: the Tank moves in fog, the Artillery fires where it stands, and
    // the Infantry loads out of sight.
    assert_eq!(
        hidden_moves, 3,
        "the Tank's move, the Artillery's fire and the Infantry's load show Orange Star nothing moving"
    );
}

#[test]
fn a_board_without_its_tiles_spells_everything_else_as_the_observation_does() {
    let (setup, events) = fogged_battle(40);
    let review = MatchReview::new(setup, events).expect("the log replays");
    let run = review
        .seat_steps(Viewer::Seat(p1()), 1, 40)
        .expect("the run replays")
        .expect("the seat plays in the match");
    for observation in
        std::iter::once(&run.before).chain(run.steps.iter().map(|transition| &transition.post))
    {
        let mut whole = serde_json::to_value(observation).expect("an observation serializes");
        whole
            .as_object_mut()
            .expect("an observation is an object")
            .remove("board");
        let boardless = serde_json::to_value(BoardlessObservation(observation))
            .expect("an observation serializes");
        assert_eq!(boardless, whole);
    }
}

#[test]
fn the_tiles_an_action_changed_rebuild_the_board_after_it() {
    let (setup, events) = fogged_battle(60);
    let review = MatchReview::new(setup, events).expect("the log replays");
    let run = review
        .seat_steps(Viewer::Seat(p2()), 1, 60)
        .expect("the run replays")
        .expect("the seat plays in the match");
    let mut board = run.before.board.clone();
    let mut changes = 0;
    for transition in &run.steps {
        let changed: Vec<_> = changed_tiles(&board, &transition.post.board)
            .map(|(position, tile)| (position, tile.clone()))
            .collect();
        changes += changed.len();
        let mut rebuilt: Vec<_> = board.tiles().cloned().collect();
        for (position, tile) in changed {
            rebuilt
                [usize::from(position.y) * usize::from(board.width()) + usize::from(position.x)] =
                tile;
        }
        board = ObservedBoard::new(board.width(), board.height(), rebuilt).expect("same shape");
        assert_eq!(board, transition.post.board);
    }
    assert!(changes > 0, "the fog has to move over sixty actions");
}

#[test]
fn a_visitor_that_stops_ends_the_run_there() {
    let (setup, events) = fogged_skirmish();
    let review = MatchReview::new(setup, events).expect("the log replays");
    let mut visited = Vec::new();
    let ran = review
        .visit_seat_steps(Viewer::Seat(p1()), 1, 5, |step| {
            if let SeatStep::Action { index, .. } = step {
                visited.push(index);
                if index == 2 {
                    return ControlFlow::Break(());
                }
            }
            ControlFlow::Continue(())
        })
        .expect("the run replays");
    assert!(ran);
    assert_eq!(visited, [1, 2], "no step after the one that stopped it");
}

#[test]
fn nobody_outside_the_match_has_steps() {
    let (setup, events) = played_match(true);
    let review = MatchReview::new(setup, events.clone()).expect("the log replays");
    assert!(
        review
            .seat_steps(Viewer::Seat(PlayerId(2)), 1, 3)
            .expect("the run replays")
            .is_none(),
        "a seat the match does not have is shown nothing"
    );
    assert!(
        review
            .seat_steps(Viewer::Seat(p1()), events.len() + 1, events.len() + 4)
            .expect("an empty run")
            .is_none(),
        "a run past the end is empty"
    );
}

#[test]
fn a_watchers_steps_are_the_public_share_of_each_action() {
    let (setup, events) = played_match(false);
    let review = MatchReview::new(setup.clone(), events.clone()).expect("the log replays");

    // The public board before each action, and the public share of it, as a
    // live match sends them to somebody who holds no seat.
    let mut server = GameServer::new(setup).expect("the setup is valid");
    let truth: Vec<_> = events
        .iter()
        .map(|event| {
            let before = server
                .spectator_observation()
                .expect("an open match has a public board");
            let share = server
                .replay_stored_action_event_observations(event)
                .expect("the log replays")
                .public
                .expect("an open match has a public share of every action");
            (before, share)
        })
        .collect();

    let end = events.len();
    for (first, last) in [(1, 5), (32, 40), (end, end)] {
        let run = review
            .seat_steps(Viewer::Watcher, first, last)
            .expect("the run replays")
            .expect("an open match shows a watcher its past");
        assert_eq!(run.before.recipient, None, "a watcher is no seat");
        assert_eq!(
            run.before,
            truth[first - 1].0,
            "the board before boundary {first} is the public one"
        );
        assert_eq!(run.steps.len(), last - first + 1);
        for (offset, step) in run.steps.iter().enumerate() {
            assert_eq!(
                step,
                &truth[first - 1 + offset].1,
                "boundary {} is the public share of that action",
                first + offset
            );
        }
        let boardless =
            serde_json::to_value(BoardlessObservation(&run.before)).expect("it serializes");
        assert!(
            boardless.get("recipient").is_none(),
            "the public board leaves its recipient out"
        );
    }
}

#[test]
fn a_fogged_match_has_no_steps_for_a_watcher() {
    let (setup, events) = played_match(true);
    let review = MatchReview::new(setup, events.clone()).expect("the log replays");
    let mut visited = false;
    let ran = review
        .visit_seat_steps(Viewer::Watcher, 1, events.len(), |_| {
            visited = true;
            ControlFlow::Continue(())
        })
        .expect("nothing is replayed");
    assert!(!ran && !visited, "a fogged match shows a watcher nothing");
}
