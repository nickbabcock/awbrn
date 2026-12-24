use super::{
    CommittedCommand, CommittedKind, CommittedSnapshot, PlaySelectionState,
    PlayUnitSelectionParams, ReturningTransport, SelectedUnit, clear_selection_state,
    propose_in_place, select_unit, selectable_unit_at, unit_unloads,
};
use crate::core::board_scope::KeptFollow;
use crate::features::ReducedMotion;
use crate::features::camera::CameraTaken;
use crate::features::event_bus::{EventSink, UnloadCommandRequested, player_id_from_js};
use crate::features::input::{BoardCursor, PointerGesture, PointerGestureKind};
use crate::loading::LiveMatchBootstrap;
use crate::modes::play::feed::LiveFeed;
use crate::modes::replay::beats::MOMENT;
use crate::modes::replay::presentation::{LiveTransitionCommand, ReplayAdvanceLock};
use awbrn_bevy::MapPosition;
use awbrn_bevy::replay::ReplayViewpoint;
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{GameMap, Unit, UnitActive};
use awvm::event::PublicEventKind;
use awvm::semantic::{ObservedPlayer, PlayerId, PlayerStatus};
use bevy::prelude::*;
use std::collections::HashMap;
use std::time::Duration;

/// How long the board may go without a frame and still be watching the
/// match as it is played. A longer gap is a page that was hidden, or a board
/// otherwise away.
pub(crate) const AWAY: Duration = Duration::from_secs(1);

/// The most moves queued for a board back from being away that it still
/// follows the camera through. More are a backlog, caught up on with the
/// camera left where it is.
pub(crate) const BACKLOG: usize = 3;

/// How the camera follows the other seats' moves on a live board.
///
/// A move by any seat but the viewer's is followed as a replay's watched
/// step is, at the pace a replay stepped by hand is. A move of the viewer's
/// own is not: they made it, and their own walk is framed as they order it.
/// In a hotseat match the board is seen from the seat whose turn it is
/// whenever that seat is one of the viewer's, so it is the other players'
/// moves alone that are followed there too.
#[derive(Resource, Debug, Default)]
pub(crate) struct LiveFollow {
    /// The seat whose move the board is playing, when it is followed.
    playing: Option<PlayerId>,
    /// The seat whose turn the player stopped the follow for, by a tap, a
    /// click or Escape while one of its moves played.
    stopped: Option<PlayerId>,
    /// How many more moves, queued while the board was away, are caught up
    /// on without the camera.
    catch_up: usize,
    /// The seats seen to have left the match of their own accord, by
    /// resigning or running out of time, so a seat that leaves now is told
    /// from those that left before.
    withdrawn: Vec<PlayerId>,
    /// Until when the page's front for a turn just begun crosses the board,
    /// which the seat's first move waits for.
    front_until: Option<Duration>,
}

impl LiveFollow {
    /// Whether the board is catching up on moves queued while it was away.
    pub(crate) fn is_catching_up(&self) -> bool {
        self.catch_up > 0
    }

    /// A board catching up on `moves` more.
    #[cfg(test)]
    pub(crate) fn catching_up(moves: usize) -> Self {
        Self {
            catch_up: moves,
            ..Self::default()
        }
    }

    /// Forget the moves the board was catching up on, and the one it was
    /// playing, when the queue they were in is dropped, as coming back from
    /// review drops it.
    pub(crate) fn forget_queue(&mut self) {
        self.catch_up = 0;
        self.playing = None;
        self.front_until = None;
    }

    /// The seat in `post` that has just left the match of its own accord,
    /// if one has, noting every seat that has.
    fn newly_withdrawn(&mut self, post: &awvm::semantic::Observation) -> Option<PlayerId> {
        let mut newly = None;
        for player in &post.players {
            let status = match player {
                ObservedPlayer::Private { status, .. } | ObservedPlayer::Public { status, .. } => {
                    status
                }
            };
            let id = player.id();
            if matches!(status, PlayerStatus::Resigned | PlayerStatus::TimedOut)
                && !self.withdrawn.contains(id)
            {
                self.withdrawn.push(id.clone());
                newly.get_or_insert_with(|| id.clone());
            }
        }
        newly
    }
}

/// Start following the moves on a board opened at `observation`: the seats
/// already gone are not taken to leave again.
fn take_up_follow(world: &mut World, observation: &awvm::semantic::Observation) {
    if let Some(mut follow) = world.get_resource_mut::<LiveFollow>() {
        follow.newly_withdrawn(observation);
    }
}

/// Whether `transition` says a seat has left the match.
fn reports_a_departure(transition: &awvm::semantic::ObservedTransition) -> bool {
    transition.events.iter().any(|event| {
        matches!(
            event,
            awvm::semantic::ObservedEvent::PublicEvent {
                kind: PublicEventKind::PlayerStatusChanged
            }
        )
    })
}

/// The seat the board is seen from, or `None` for a watcher.
fn viewer_seat(viewpoint: Option<&ReplayViewpoint>) -> Option<&PlayerId> {
    match viewpoint {
        Some(ReplayViewpoint::Player(seat)) => Some(seat),
        _ => None,
    }
}

pub(crate) fn initialize_live_semantic_world(world: &mut World) {
    awbrn_bevy::world::initialize_terrain_semantic_world(world);
    let Some(bootstrap) = world.remove_resource::<LiveMatchBootstrap>() else {
        return;
    };

    seed_live_presentation(world, &bootstrap.players, &bootstrap.observation);
    // Whose turn the match is on, for a watcher as for a seat, so the first
    // move is known to be that seat's.
    let turn = &bootstrap.observation.turn.active_player;
    if let Some(mut turn_view) = world.get_resource_mut::<super::turn_view::TurnView>() {
        turn_view.saw_live_turn(turn);
        turn_view.saw_live_day(bootstrap.observation.turn.day);
    }
    take_up_follow(world, &bootstrap.observation);
    let transition = awvm::semantic::ObservedTransition {
        post: bootstrap.observation,
        events: Vec::new(),
    };
    if let Err(error) = awbrn_bevy::replay::apply_observed_transition(world, &transition) {
        // The page was told the board opened; it is told now that the board
        // failed, and the engine holds none, rather than one that never
        // comes alive.
        crate::loading::fail_entered_board(
            world,
            format!("the match's position could not be set up on its map: {error}"),
        );
        return;
    }
    crate::features::player_roster::emit_player_roster_updated(world);
}

/// Put the roster, the player registry and the viewpoint of a played board in
/// `world`, from the players and the viewer's first observation.
///
/// A seat's observation puts the board behind that seat's eyes. The public
/// observation a watcher is sent names no recipient, and puts it behind none.
///
/// The board itself comes from the first transition, which the caller applies.
pub(crate) fn seed_live_presentation(
    world: &mut World,
    players: &[crate::loading::LiveMatchPlayer],
    observation: &awvm::semantic::Observation,
) {
    let (config, funds, unit_costs, power_meters) =
        crate::features::player_roster::player_roster_seed_from_live_match(players, observation);
    world.insert_resource(config);
    world.insert_resource(funds);
    world.insert_resource(unit_costs);
    world.insert_resource(power_meters);

    let mut registry = awbrn_bevy::replay::ReplayPlayerRegistry::default();
    for player in players {
        let Some(faction) = awbrn_types::PlayerFaction::from_id(player.faction_id) else {
            warn!(
                "Ignoring invalid faction {} for live player {}",
                player.faction_id, player.player_id
            );
            continue;
        };
        registry.add_player(player_id_from_js(player.player_id), faction, 0);
    }
    let knowledge = awbrn_bevy::replay::ReplayTerrainKnowledge::from_map_and_registry(
        world.resource::<GameMap>(),
        &registry,
    );
    world.insert_resource(registry);
    world.insert_resource(knowledge);
    world.insert_resource(awbrn_bevy::replay::ReplayState::default());
    // The public board is addressed to nobody, and is watched from no seat.
    world.insert_resource(match &observation.recipient {
        Some(recipient) => awbrn_bevy::replay::ReplayViewpoint::Player(recipient.clone()),
        None => awbrn_bevy::replay::ReplayViewpoint::Spectator,
    });
}

/// Who sees the live board, and how its camera follows the moves on it.
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct LiveSight<'w> {
    viewpoint: Option<Res<'w, ReplayViewpoint>>,
    follow: ResMut<'w, LiveFollow>,
    camera: Option<ResMut<'w, CameraTaken>>,
    time: Option<Res<'w, Time>>,
    reduced_motion: Option<Res<'w, ReducedMotion>>,
}

pub(crate) fn apply_pending_live_transition(
    mut commands: Commands,
    mut feed: Option<ResMut<LiveFeed>>,
    lock: Res<ReplayAdvanceLock>,
    mut committed: ResMut<CommittedCommand>,
    mut returning: ResMut<ReturningTransport>,
    mut turn_view: ResMut<super::turn_view::TurnView>,
    sight: LiveSight,
) {
    let LiveSight {
        viewpoint,
        mut follow,
        mut camera,
        time,
        reduced_motion,
    } = sight;
    let now = time.map(|time| time.elapsed());
    if lock.is_active() || (now.zip(follow.front_until)).is_some_and(|(now, until)| now < until) {
        return;
    }
    follow.front_until = None;
    let Some(transition) = feed.as_deref_mut().and_then(LiveFeed::next) else {
        follow.playing = None;
        return;
    };
    let viewer = viewer_seat(viewpoint.as_deref());
    // The move is the seat's whose turn it was taken on, which a move ending
    // the turn has already passed on. A seat may leave off its own turn,
    // though: a resignation, or a clock run out, is the leaving seat's.
    let live = turn_view.live_turn().cloned();
    let withdrawn = follow.newly_withdrawn(&transition.post);
    let acting = withdrawn
        .filter(|_| reports_a_departure(&transition))
        .or_else(|| live.clone());
    let catching_up = follow.is_catching_up();
    follow.catch_up = follow.catch_up.saturating_sub(1);
    let followed = acting
        .as_ref()
        .filter(|acting| Some(*acting) != viewer && follow.stopped.as_ref() != Some(*acting))
        .filter(|_| !catching_up)
        .cloned();
    follow.playing = followed.clone();
    let turn = &transition.post.turn.active_player;
    if live.as_ref() != Some(turn) {
        // A turn stopped is over with it.
        follow.stopped = None;
        // With less motion nothing crosses, and the player's own turn waits
        // for nothing.
        let crosses = !catching_up && !reduced_motion.is_some_and(|reduced| reduced.0);
        if crosses && live.is_some() && viewer != Some(turn) {
            follow.front_until = now.map(|now| now + MOMENT);
        }
        if let Some(camera) = camera.as_deref_mut() {
            if viewer.is_none() {
                // A watcher takes no turn of their own: the camera is the
                // board's again with each new turn.
                camera.give_back();
            } else if viewer == Some(turn) {
                // The player's turn has begun, however it came, as a move
                // or as the board handed back from review: the camera is
                // the board's again once the other side plays. Whether they
                // had it says whether the turn is framed.
                turn_view.turn_came(camera.give_back());
            }
        }
    }
    turn_view.saw_live_turn(turn);
    turn_view.saw_live_day(transition.post.turn.day);
    if super::turn_view::begins_viewers_turn(&transition) {
        turn_view.turn_began();
    }
    settle_unload(&mut committed, &mut returning);
    commands.queue(LiveTransitionCommand {
        transition,
        follow: followed.is_some(),
    });
}

/// Catch up without the camera on a backlog of moves, found as the board
/// comes back from being away, as a hidden page does.
///
/// The frames stop while the page is hidden and the moves keep coming, so
/// the first frame back finds them queued. A server's seat sends a whole
/// turn at once, which queues as many while the board is watched, so it is
/// the gap before the frame, not the length of the queue alone, that says
/// the board was away.
///
/// A move skimmed before the board went away is not gone to either: the
/// catch-up shows a place of its own, as a replay's seek does.
pub(crate) fn notice_backlog(
    time: Option<Res<Time<bevy::time::Real>>>,
    feed: Option<Res<LiveFeed>>,
    mut follow: ResMut<LiveFollow>,
    mut commands: Commands,
) {
    if time.is_none_or(|time| time.delta() < AWAY) {
        return;
    }
    let queued = feed.map_or(0, |feed| feed.ready());
    if queued > BACKLOG {
        follow.catch_up = follow.catch_up.max(queued);
        commands.queue(crate::features::camera::forget_stale_asks);
    }
}

/// Tell the camera whether another seat is playing, so a move the player
/// makes of it takes it from the board (see [`CameraTaken`]).
pub(crate) fn watch_while_others_play(
    turn_view: Res<super::turn_view::TurnView>,
    viewpoint: Option<Res<ReplayViewpoint>>,
    mut camera: ResMut<CameraTaken>,
) {
    let watching = match (viewpoint.as_deref(), turn_view.live_turn()) {
        (Some(ReplayViewpoint::Player(seat)), Some(turn)) => seat != turn,
        (Some(ReplayViewpoint::Spectator), Some(_)) => true,
        _ => false,
    };
    if camera.is_watching() != watching {
        camera.watch(watching);
    }
}

/// End the follow for the rest of a seat's turn when the player taps or
/// clicks the board, or presses Escape, while one of its moves plays.
///
/// The press keeps its own meaning: a tap still reads the tile, and the
/// camera, left where it is, keeps the unit read in view. Escape that has a
/// unit or a list to put away does that alone, as Escape steps back one
/// stage at a time; only an Escape with nothing in hand ends the follow.
pub(crate) fn stop_follow_on_press(
    keys: Res<ButtonInput<KeyCode>>,
    mut gestures: MessageReader<PointerGesture>,
    lock: Res<ReplayAdvanceLock>,
    holding: (Res<SelectedUnit>, Res<super::inspect::InspectedUnit>),
    mut follow: ResMut<LiveFollow>,
    mut commands: Commands,
) {
    let tapped = gestures
        .read()
        .any(|gesture| gesture.kind == PointerGestureKind::Tap);
    let (selected, inspected) = holding;
    let escaped =
        keys.just_pressed(KeyCode::Escape) && selected.0.is_none() && inspected.0.is_none();
    if !(tapped || escaped) || !lock.is_active() {
        return;
    }
    let Some(seat) = follow.playing.take() else {
        return;
    };
    follow.stopped = Some(seat);
    commands.queue(crate::features::camera::forget_stale_asks);
}

/// Leave the seat whose moves the player stopped following for the board
/// after it, to stay stopped there for the rest of that seat's turn should
/// it be the same match sent again.
pub(crate) fn carry_follow(follow: Res<LiveFollow>, mut kept: ResMut<KeptFollow>) {
    kept.stopped = follow.stopped.clone();
}

/// Keep the follow the player stopped on the board this one replaces, the
/// same match sent again, stopped while the same seat's turn goes on.
pub(crate) fn restore_follow(
    kept: Res<KeptFollow>,
    state: Option<Res<awbrn_bevy::replay::ReplayState>>,
    mut follow: ResMut<LiveFollow>,
) {
    let turn = state.and_then(|state| state.active_player_id.clone());
    follow.stopped = kept
        .stopped
        .clone()
        .filter(|stopped| Some(stopped) == turn.as_ref());
}

/// Hand the transport of an accepted unload back to the player.
///
/// A board that runs its own reducer, such as a move planner, calls this when
/// it shows the result of an order.
pub(crate) fn settle_committed_unload(
    mut committed: ResMut<CommittedCommand>,
    mut returning: ResMut<ReturningTransport>,
) {
    settle_unload(&mut committed, &mut returning);
}

fn settle_unload(committed: &mut CommittedCommand, returning: &mut ReturningTransport) {
    if let Some(snapshot) = committed
        .0
        .take_if(|snapshot| snapshot.kind == CommittedKind::Unload)
    {
        returning.0 = Some(snapshot.unit);
    }
}

/// Send the unload a move was carrying, once the move has landed.
///
/// The engine receives the two commands in its own order. A move a hidden unit
/// stopped short leaves the transport somewhere the drop was never aimed from,
/// so nothing more is sent and the invalidation pass lets it go.
pub(crate) fn send_chained_unload(
    units: Query<(&MapPosition, &UnitId, Has<UnitActive>), With<Unit>>,
    sink: Option<Res<EventSink<UnloadCommandRequested>>>,
    mut committed: ResMut<CommittedCommand>,
    mut selected: ResMut<SelectedUnit>,
) {
    let Some(snapshot) = committed.0.as_mut() else {
        return;
    };
    let CommittedKind::MoveThenUnload { cargo_id, position } = snapshot.kind else {
        return;
    };
    let Ok((map_position, transport_id, is_active)) = units.get(snapshot.unit) else {
        return;
    };
    if is_active || map_position.position() != snapshot.destination {
        return;
    }
    let Some(sink) = sink.as_deref() else {
        committed.0 = None;
        return;
    };
    sink.emit(UnloadCommandRequested {
        transport_id: transport_id.0.get(),
        cargo_id,
        position: position.into(),
    });
    // The move stands whatever the server says about the drop, so a refusal
    // now hands the transport back where it arrived.
    let destination = snapshot.destination;
    *snapshot = CommittedSnapshot {
        unit: snapshot.unit,
        origin: destination,
        range: super::MoveRange::default(),
        attack_targets: HashMap::new(),
        path: vec![destination],
        destination,
        attack_intent: None,
        kind: CommittedKind::Unload,
    };
    if let Some(selected) = selected.0.as_mut() {
        selected.origin = destination;
    }
}

/// Pick the transport up again after a drop, as if just pressed.
///
/// A ready transport keeps its reach with its remaining Unload beside it, so
/// drop, drive, drop is three presses. A spent one gets its orders back with
/// the next cargo's tiles lit, and one with nothing left to give is let go.
pub(crate) fn return_to_transport(
    lock: Res<ReplayAdvanceLock>,
    mut returning: ResMut<ReturningTransport>,
    mut inspect: MessageWriter<crate::features::input::InspectTile>,
    cursor: BoardCursor<'_>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut selection: PlaySelectionState<'_>,
) {
    let Some(transport) = returning.0 else {
        return;
    };
    // Until the board shows the drop, the cargo is still aboard in the
    // observation and its orders would be offered again.
    let shows_drop = unit_selection
        .observations
        .as_ref()
        .is_some_and(DetectChanges::is_changed);
    if lock.is_active() || !shows_drop {
        return;
    }
    returning.0 = None;
    clear_selection_state(&mut selection);
    let Some(selectable) = unit_selection
        .units
        .get(transport)
        .ok()
        .and_then(|(_, _, position, ..)| selectable_unit_at(position.position(), &unit_selection))
        .filter(|selectable| selectable.entity == transport)
    else {
        return;
    };
    let can_unload = !unit_unloads(&selectable.session, selectable.index).is_empty();
    // A finger's readout still holds the drop tile; the transport is what is
    // in hand again.
    inspect.write(crate::features::input::InspectTile(selectable.origin));
    select_unit(selectable, &unit_selection, &mut selection);
    if can_unload && let Some(selected) = selection.selected.0 {
        propose_in_place(selected, &mut selection);
        selection.drop.returned = true;
    } else {
        // The cursor still rests where the cargo landed. The route follows it
        // once it moves, rather than running onto the cargo.
        selection.proposed_path.hovered = cursor.tile();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::event_bus::{
        MoveCommandRequested, PostMoveAction, UnitActionsChanged, UnitOrder,
    };
    use crate::loading::LiveMatchPlayer;
    use crate::modes::play::test_support::*;
    use crate::modes::play::{PlayUiPhase, UnitActionChosen};
    use crate::modes::replay::presentation::{DeferredTransitions, ReplayFollowupCommand};
    use crate::visuals::animation::UnitPathAnimation;
    use awbrn_bevy::GameWorldPlugin;
    use awbrn_bevy::world::CarriedBy;
    use awbrn_map::Pos;
    use awbrn_map::Tile;
    use awbrn_map::{AwbwMap, AwbwMapData};
    use awbrn_types::PlayerFaction;
    use awbw_replay::ReplayParser;
    use awvm::semantic::{AwbwVisibility, TileVisibility, observe};
    use awvm_awbw::RecordedAdapter;
    use bevy::ecs::system::RunSystemOnce;
    use std::path::Path;

    #[test]
    fn live_recipient_movement_uses_typed_animation_and_followup() {
        let replay = ReplayParser::new()
            .parse(
                &std::fs::read(
                    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/replays/1362397.zip"),
                )
                .unwrap(),
            )
            .unwrap();
        let map_data: AwbwMapData = serde_json::from_slice(
            &std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/maps/162795.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let mut adapter = RecordedAdapter::new(&replay, &map_data).unwrap();
        let recipient = adapter.state().players[0].id().clone();
        let observation = observe(&AwbwVisibility, adapter.state(), &recipient).unwrap();

        let mut app = App::new();
        app.add_plugins(GameWorldPlugin);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::from_map(
                &AwbwMap::try_from(&map_data).unwrap(),
            ));
        app.world_mut().insert_resource(LiveMatchBootstrap {
            key: crate::modes::play::feed::LiveKey {
                match_id: "test".to_string(),
                viewer: None,
            },
            index: 0,
            players: replay.games[0]
                .players
                .iter()
                .map(|player| LiveMatchPlayer {
                    player_id: player.id.as_u32(),
                    faction_id: player.faction.id(),
                })
                .collect(),
            observation,
        });
        app.world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        initialize_live_semantic_world(app.world_mut());

        for action in &replay.turns {
            let transition = adapter.advance(action).unwrap();
            let observed = transition.observe(&recipient).unwrap();
            LiveTransitionCommand {
                transition: observed,
                follow: false,
            }
            .apply(app.world_mut());
            let Some(entity) = app.world().resource::<ReplayAdvanceLock>().active_entity() else {
                continue;
            };
            let destination = *app
                .world()
                .entity(entity)
                .get::<UnitPathAnimation>()
                .unwrap()
                .path
                .last()
                .unwrap();
            let followup = app
                .world_mut()
                .resource_mut::<ReplayAdvanceLock>()
                .release_for(entity)
                .unwrap();
            assert!(matches!(
                followup.transitions,
                Some(DeferredTransitions::Recipient(_))
            ));
            ReplayFollowupCommand {
                transitions: followup.transitions,
            }
            .apply(app.world_mut());
            assert_eq!(
                app.world()
                    .entity(entity)
                    .get::<MapPosition>()
                    .unwrap()
                    .position(),
                destination
            );
            return;
        }

        panic!("fixture did not produce movement visible to the live recipient");
    }

    /// A live board, and the move it is shown next.
    struct NextMove {
        app: App,
        /// The move as the board's seat sees it.
        seen: awvm::semantic::ObservedTransition,
        /// The same move as the seat that made it sees it.
        mover_saw: awvm::semantic::ObservedTransition,
        /// The seat that made it.
        mover: PlayerId,
    }

    /// The live board of `archive` as seat `seat` sees it, just before the
    /// first move `pick` takes: a move of `seat`'s own when `own`, else one
    /// of another seat's. The camera stands as far from the move as the map
    /// lets it, at a view ten tiles a side.
    fn next_move(
        archive: &str,
        seat: usize,
        own: bool,
        pick: impl Fn(&NextMovePick) -> bool,
    ) -> NextMove {
        let replay = ReplayParser::new()
            .parse(
                &std::fs::read(
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("../../assets/replays")
                        .join(archive),
                )
                .unwrap(),
            )
            .unwrap();
        let map_id = replay.games[0].maps_id.as_u32();
        let map_data: AwbwMapData = serde_json::from_slice(
            &std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join(format!("../../assets/maps/{map_id}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        let mut adapter = RecordedAdapter::new(&replay, &map_data).unwrap();
        let viewer = adapter.state().players[seat].id().clone();
        for action in &replay.turns {
            let before = adapter.state().clone();
            let mover = before.turn.active_player.clone();
            let transition = adapter.advance(action).unwrap();
            let seen = transition.observe(&viewer).unwrap();
            let mover_saw = transition.observe(&mover).unwrap();
            let pick_from = NextMovePick {
                seen: &seen,
                mover_saw: &mover_saw,
            };
            if (mover == viewer) != own || !pick(&pick_from) {
                continue;
            }
            let observation = observe(&AwbwVisibility, &before, &viewer).unwrap();
            let app = live_board_app(&replay, &map_data, observation, &pick_from);
            return NextMove {
                app,
                seen,
                mover_saw,
                mover,
            };
        }
        panic!("{archive} has no such move for seat {seat}");
    }

    struct NextMovePick<'a> {
        seen: &'a awvm::semantic::ObservedTransition,
        mover_saw: &'a awvm::semantic::ObservedTransition,
    }

    impl NextMovePick<'_> {
        /// The whole of the walk, as the seat that made it saw it.
        fn walked(&self) -> Vec<Pos> {
            walk_of(self.mover_saw)
        }
    }

    fn walk_of(transition: &awvm::semantic::ObservedTransition) -> Vec<Pos> {
        transition
            .events
            .iter()
            .find_map(|event| match event {
                awvm::semantic::ObservedEvent::UnitMoved { path, .. } if path.len() > 1 => {
                    Some(path.clone())
                }
                _ => None,
            })
            .unwrap_or_default()
    }

    fn live_board_app(
        replay: &awbw_replay::AwbwReplay,
        map_data: &AwbwMapData,
        observation: awvm::semantic::Observation,
        pick: &NextMovePick,
    ) -> App {
        use crate::core::view::{ViewTransform, Viewport};
        use crate::features::CameraCommand;

        let mut app = App::new();
        app.add_plugins(GameWorldPlugin);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::from_map(
                &AwbwMap::try_from(map_data).unwrap(),
            ));
        app.world_mut().insert_resource(LiveMatchBootstrap {
            key: crate::modes::play::feed::LiveKey {
                match_id: "test".to_string(),
                viewer: None,
            },
            index: 0,
            players: replay.games[0]
                .players
                .iter()
                .map(|player| LiveMatchPlayer {
                    player_id: player.id.as_u32(),
                    faction_id: player.faction.id(),
                })
                .collect(),
            observation,
        });
        app.init_resource::<ReplayAdvanceLock>()
            .init_resource::<super::super::turn_view::TurnView>()
            .init_resource::<LiveFollow>()
            .init_resource::<CameraTaken>()
            .init_resource::<CommittedCommand>()
            .init_resource::<ReturningTransport>()
            .init_resource::<LiveFeed>()
            .init_resource::<crate::features::camera::FollowAsked>()
            .add_message::<CameraCommand>();
        initialize_live_semantic_world(app.world_mut());

        // Ten tiles a side, in the corner of the map furthest from the walk.
        let viewport = Viewport::from_physical(160, 160, 1.0);
        let game_map = app.world().resource::<GameMap>();
        let walked = pick.walked();
        let start = crate::core::coords::tile_center_world_position(
            walked.first().copied().unwrap_or(Pos::new(0, 0)),
            game_map,
        )
        .to_vec2();
        let (width, height) = (game_map.width(), game_map.height());
        let corner = [
            Pos::new(0, 0),
            Pos::new(width - 1, 0),
            Pos::new(0, height - 1),
            Pos::new(width - 1, height - 1),
        ]
        .into_iter()
        .map(|tile| crate::core::coords::tile_center_world_position(tile, game_map).to_vec2())
        .max_by(|a, b| a.distance(start).total_cmp(&b.distance(start)))
        .unwrap();
        let center = crate::features::camera::focus_within_map(corner, game_map, &viewport, 1.0);
        app.insert_resource(viewport)
            .insert_resource(ViewTransform { center, scale: 1.0 });
        app
    }

    /// Queue `transition` for the board and let it take it, as a frame does.
    fn play(app: &mut App, transition: awvm::semantic::ObservedTransition) {
        app.world_mut()
            .resource_mut::<LiveFeed>()
            .push_next(transition);
        app.world_mut()
            .run_system_once(apply_pending_live_transition)
            .unwrap();
    }

    /// The follow the board asked the camera for, taken as the camera
    /// takes it.
    fn follows(app: &mut App) -> Vec<(Vec2, f32)> {
        app.world_mut()
            .resource_mut::<crate::features::camera::FollowAsked>()
            .take_step()
            .into_iter()
            .collect()
    }

    /// Another seat's walk, which the viewer watches all of.
    fn watched_walk(pick: &NextMovePick) -> bool {
        let walked = pick.walked();
        walked.len() > 2 && walk_of(pick.seen) == walked
    }

    #[test]
    fn another_seats_move_off_screen_is_followed() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        play(&mut board.app, board.seen.clone());

        // The walk waits for the camera's slide, as a replay's does.
        assert!(crate::features::camera::is_following(board.app.world()));
        let walker = board
            .app
            .world()
            .resource::<ReplayAdvanceLock>()
            .active_entity()
            .unwrap();
        let walk = board.app.world().get::<UnitPathAnimation>(walker).unwrap();
        assert_eq!(walk.elapsed, std::time::Duration::ZERO);

        let followed = follows(&mut board.app);
        assert_eq!(followed.len(), 1, "{followed:?}");
        assert_eq!(
            board.app.world().resource::<LiveFollow>().playing,
            Some(board.mover.clone())
        );
    }

    /// While the match is read, a step played out is followed and a line
    /// picked in the log is gone to. A scrub leaves the camera where it is.
    #[test]
    fn a_reading_moves_the_camera_for_a_step_or_a_line_and_not_a_scrub() {
        use crate::modes::play::review::{
            PendingReviewTransition, apply_pending_review_transition,
        };

        for (is_step, is_line, moved) in [
            (true, false, [1, 0]),
            (false, true, [0, 1]),
            (false, false, [0, 0]),
        ] {
            let NextMove {
                mut app, mut seen, ..
            } = next_move("1362397.zip", 0, false, watched_walk);
            let tile = is_line.then(|| walk_of(&seen)[0]);
            if !is_step {
                seen.events.clear();
            }
            app.insert_resource(PendingReviewTransition(Some((seen, tile))));
            app.world_mut()
                .run_system_once(apply_pending_review_transition)
                .unwrap();
            let lines = app
                .world()
                .resource::<Messages<crate::features::CameraCommand>>()
                .len();
            assert_eq!(
                [follows(&mut app).len(), lines],
                moved,
                "step {is_step}, line {is_line}"
            );
        }
    }

    /// Another seat's first move waits for the front of its turn to cross the
    /// board. The viewer's own turn holds nothing up, nor does a front that is
    /// not shown: under reduced motion, or while catching up.
    #[test]
    fn a_seats_first_move_waits_for_the_front_of_its_turn() {
        let NextMove {
            mut app,
            seen,
            mover,
            ..
        } = next_move("1362397.zip", 0, false, |_| true);
        app.insert_resource(Time::<()>::default());
        let viewer = seen.post.recipient.clone().unwrap();
        let turn_of = |seat: &PlayerId| {
            let mut turn = seen.clone();
            turn.events.clear();
            turn.post.turn.active_player = seat.clone();
            turn
        };
        let taken = |app: &App| app.world().resource::<LiveFeed>().ready() == 0;

        for (reduced, catch_up, forgets, waits) in [
            (false, 0, false, true),
            (false, 0, true, true),
            (true, 0, false, false),
            (false, 1, false, false),
        ] {
            play(&mut app, turn_of(&viewer));
            app.insert_resource(ReducedMotion(reduced));
            app.world_mut().resource_mut::<LiveFollow>().catch_up = catch_up;
            play(&mut app, turn_of(&mover));
            assert!(taken(&app), "nothing waits on the viewer's own turn");

            play(&mut app, turn_of(&mover));
            assert_eq!(
                !taken(&app),
                waits,
                "reduced {reduced}, catching up {catch_up}"
            );
            // Until the front is across, or the queue is dropped.
            if forgets {
                app.world_mut().resource_mut::<LiveFollow>().forget_queue();
            } else {
                app.world_mut().resource_mut::<Time>().advance_by(MOMENT);
            }
            app.world_mut()
                .run_system_once(apply_pending_live_transition)
                .unwrap();
            assert!(taken(&app));
        }
    }

    #[test]
    fn the_viewers_own_move_is_not_followed() {
        let mut board = next_move("1362397.zip", 0, true, |pick| pick.walked().len() > 2);
        play(&mut board.app, board.seen.clone());

        assert_eq!(follows(&mut board.app), []);
        assert_eq!(board.app.world().resource::<LiveFollow>().playing, None);
    }

    #[test]
    fn a_watcher_follows_every_seat_and_has_the_camera_back_each_turn() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        board.app.insert_resource(ReplayViewpoint::Spectator);
        play(&mut board.app, board.seen.clone());
        assert_eq!(follows(&mut board.app).len(), 1);

        // A watcher who took the camera has it back as the next seat's turn
        // begins.
        board
            .app
            .world_mut()
            .run_system_once(watch_while_others_play)
            .unwrap();
        board.app.world_mut().resource_mut::<CameraTaken>().take();
        let mut next_turn = awvm::semantic::ObservedTransition {
            post: board.seen.post.clone(),
            events: Vec::new(),
        };
        next_turn.post.turn.active_player = next_turn
            .post
            .players
            .iter()
            .map(|player| player.id().clone())
            .find(|seat| *seat != board.mover)
            .unwrap();
        board
            .app
            .world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        play(&mut board.app, next_turn);
        assert!(!board.app.world().resource::<CameraTaken>().is_taken());
    }

    /// Under fog the camera follows what the viewer's projection shows, never
    /// the move behind it: a walk wholly out of their sight takes it nowhere.
    #[test]
    fn a_fogged_move_out_of_sight_is_not_followed() {
        let unseen = |pick: &NextMovePick| {
            let walked = pick.walked();
            let board = &pick.seen.post.board;
            walked.len() > 2
                && walk_of(pick.seen).is_empty()
                && walked.iter().all(|tile| {
                    board
                        .get(*tile)
                        .is_some_and(|tile| tile.visibility != TileVisibility::Visible)
                })
        };
        let archive = "replay_1633458_fog-omitted-hp.zip";
        let mut board = next_move(archive, 0, false, unseen);
        play(&mut board.app, board.seen.clone());
        assert_eq!(follows(&mut board.app), []);

        // Seen from the seat that made it, the same walk is off screen and
        // followed: only the projection keeps the camera from it.
        let mut mover_seat = next_move(archive, 1, true, |pick| *pick.mover_saw == board.mover_saw);
        assert_eq!(mover_seat.mover, board.mover);
        LiveTransitionCommand {
            transition: board.mover_saw.clone(),
            follow: true,
        }
        .apply(mover_seat.app.world_mut());
        assert_eq!(follows(&mut mover_seat.app).len(), 1);
    }

    /// The board comes back to a frame `gap` after its last, with
    /// `transitions` queued, and notices whether it was away.
    fn come_back_after(
        app: &mut App,
        gap: Duration,
        transitions: impl IntoIterator<Item = awvm::semantic::ObservedTransition>,
    ) {
        let mut feed = app.world_mut().resource_mut::<LiveFeed>();
        for transition in transitions {
            feed.push_next(transition);
        }
        let mut time = Time::<bevy::time::Real>::default();
        let start = time.startup();
        time.update_with_instant(start);
        time.update_with_instant(start + gap);
        app.insert_resource(time);
        app.world_mut().run_system_once(notice_backlog).unwrap();
    }

    /// A move with the moves queued behind it, `queued` in all.
    fn move_and_after(board: &NextMove, queued: usize) -> Vec<awvm::semantic::ObservedTransition> {
        let filler = awvm::semantic::ObservedTransition {
            post: board.seen.post.clone(),
            events: Vec::new(),
        };
        std::iter::once(board.seen.clone())
            .chain(std::iter::repeat_n(filler, queued - 1))
            .collect()
    }

    /// More than [`BACKLOG`] moves found by a board back from being away are
    /// caught up on without the camera; as many found by a board that never
    /// went away, as a server's seat sends its whole turn, or no more than
    /// that found on coming back, are followed.
    #[test]
    fn a_backlog_found_on_coming_back_is_caught_up_on_without_the_camera() {
        let frame = Duration::from_millis(16);
        for (gap, queued, followed) in [
            (AWAY, BACKLOG + 1, false),
            (frame, BACKLOG + 1, true),
            (AWAY, BACKLOG, true),
        ] {
            let mut board = next_move("1362397.zip", 0, false, watched_walk);
            if !followed {
                // A move skimmed just before the page was hidden.
                let world = board.app.world_mut();
                crate::modes::replay::beats::follow_watched_step(vec![Pos::new(0, 0)], world);
                crate::modes::replay::beats::follow_watched_step(vec![Pos::new(1, 1)], world);
                follows(&mut board.app);
            }
            let transitions = move_and_after(&board, queued);
            come_back_after(&mut board.app, gap, transitions);
            if !followed {
                assert!(
                    !board
                        .app
                        .world()
                        .resource::<crate::features::camera::FollowAsked>()
                        .has_skimmed_step(),
                    "the skimmed move is not gone to during the catch-up"
                );
            }
            board
                .app
                .world_mut()
                .run_system_once(apply_pending_live_transition)
                .unwrap();
            assert_eq!(
                follows(&mut board.app).len(),
                usize::from(followed),
                "{queued} queued after {gap:?}"
            );
            assert_eq!(
                board.app.world().resource::<LiveFollow>().playing.is_some(),
                followed
            );
        }
    }

    /// The catch-up ends with the backlog found: the move after it is
    /// followed again.
    #[test]
    fn the_move_after_a_backlog_is_followed() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        let filler = awvm::semantic::ObservedTransition {
            post: board.seen.post.clone(),
            events: Vec::new(),
        };
        come_back_after(
            &mut board.app,
            AWAY,
            std::iter::repeat_n(filler, BACKLOG + 1),
        );
        for _ in 0..=BACKLOG {
            assert!(board.app.world().resource::<LiveFollow>().is_catching_up());
            board
                .app
                .world_mut()
                .run_system_once(apply_pending_live_transition)
                .unwrap();
        }
        assert!(!board.app.world().resource::<LiveFollow>().is_catching_up());

        play(&mut board.app, board.seen.clone());
        assert_eq!(follows(&mut board.app).len(), 1);
    }

    /// A turn that comes to the player without its turn beginning on the
    /// board, as one handed back from review does, still gives them back the
    /// camera they took: the other side's next turn is followed.
    #[test]
    fn a_turn_handed_back_from_review_gives_the_camera_back() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        let viewer = board.seen.post.recipient.clone().unwrap();
        let watch = |app: &mut App| {
            app.world_mut()
                .run_system_once(watch_while_others_play)
                .unwrap();
        };
        watch(&mut board.app);
        board.app.world_mut().resource_mut::<CameraTaken>().take();
        assert!(board.app.world().resource::<CameraTaken>().is_taken());

        // The board handed back with the match on the player's turn: the
        // position alone, with nothing played to reach it.
        let mut handed_back = awvm::semantic::ObservedTransition {
            post: board.seen.post.clone(),
            events: Vec::new(),
        };
        handed_back.post.turn.active_player = viewer;
        play(&mut board.app, handed_back);
        watch(&mut board.app);
        let camera = board.app.world().resource::<CameraTaken>();
        assert!(!camera.is_taken() && !camera.is_watching());

        // The player ends the turn, and the other side's move is followed.
        let turn_over = awvm::semantic::ObservedTransition {
            post: board.seen.post.clone(),
            events: Vec::new(),
        };
        play(&mut board.app, turn_over);
        watch(&mut board.app);
        assert!(board.app.world().resource::<CameraTaken>().is_watching());
        play(&mut board.app, board.seen.clone());
        assert_eq!(
            board.app.world().resource::<LiveFollow>().playing,
            Some(board.mover.clone())
        );
        // Steps this close together are skimmed: the camera goes to the
        // last once they stop.
        assert_eq!(follows(&mut board.app), []);
        assert!(
            board
                .app
                .world()
                .resource::<crate::features::camera::FollowAsked>()
                .has_skimmed_step()
        );
    }

    /// Steps skimmed while the player has the camera are not kept to go to:
    /// the turn that gives it back frames their army, not the other side's
    /// last step.
    #[test]
    fn a_step_skimmed_while_the_camera_is_taken_is_not_kept() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        board
            .app
            .world_mut()
            .run_system_once(watch_while_others_play)
            .unwrap();
        board.app.world_mut().resource_mut::<CameraTaken>().take();
        assert!(board.app.world().resource::<CameraTaken>().is_taken());

        let step = awvm::semantic::ObservedTransition {
            post: board.seen.post.clone(),
            events: Vec::new(),
        };
        play(&mut board.app, step);
        play(&mut board.app, board.seen.clone());
        assert_eq!(follows(&mut board.app), []);
        assert!(
            !board
                .app
                .world()
                .resource::<crate::features::camera::FollowAsked>()
                .has_skimmed_step(),
            "nothing kept for the player's turn"
        );
    }

    /// A reconnect's board is asked for before the turn the host owed the
    /// viewer is handed over (the page's session asks as the board's frame
    /// comes). So the board it replaces, at an older number, takes nothing
    /// more: the turn waits for the reconnect's board, which plays it whole,
    /// framed, told and played out, not put on as a bare position.
    #[test]
    fn a_turn_sent_right_behind_a_reconnects_board_is_played_on_it() {
        use awvm::event::PublicEventKind;
        use awvm::semantic::ObservedEvent;
        use std::sync::{Arc, Mutex};

        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        let viewer = board.seen.post.recipient.clone().unwrap();
        let mut turn = board.seen.clone();
        turn.post.turn.active_player = viewer;
        turn.events = vec![ObservedEvent::PublicEvent {
            kind: PublicEventKind::TurnSelected,
        }];
        let told = Arc::new(Mutex::new(Vec::new()));
        let heard = Arc::clone(&told);
        board
            .app
            .insert_resource(crate::features::event_bus::EventSink::<
                crate::features::event_bus::BoardMoment,
            >::new(move |moment| {
                heard.lock().unwrap().push(moment.kind)
            }));
        let key = crate::modes::play::feed::LiveKey::of("test", &board.seen.post);
        let mut reconnect = crate::loading::tests::live_match(true);
        reconnect.match_id = "test".to_string();
        reconnect.observation = board.seen.post.clone();
        reconnect.index = 2;
        let mut reconnect = crate::loading::RequestedBoard::from(reconnect);
        let mut feed = board.app.world_mut().resource_mut::<LiveFeed>();
        // The board on screen stands at 1 as the socket drops; the
        // reconnect's board stands at 2, and the turn is the 3rd action.
        feed.play(key.clone(), 1, board.seen.post.clone());
        feed.ask(&mut reconnect);
        feed.offer("test", 3, turn);
        board
            .app
            .world_mut()
            .run_system_once(apply_pending_live_transition)
            .unwrap();
        assert!(
            !board
                .app
                .world()
                .resource::<super::super::turn_view::TurnView>()
                .is_pending(),
            "the board replaced takes no move"
        );

        board
            .app
            .world_mut()
            .resource_mut::<LiveFeed>()
            .play(key, 2, board.seen.post.clone());
        board
            .app
            .world_mut()
            .run_system_once(apply_pending_live_transition)
            .unwrap();
        assert!(
            board
                .app
                .world()
                .resource::<super::super::turn_view::TurnView>()
                .is_pending(),
            "the viewer's turn is framed"
        );
        assert_eq!(
            *told.lock().unwrap(),
            [crate::features::event_bus::BoardMomentKind::Turn],
            "and told the page"
        );
    }

    /// The gap rule's cost, on the board: a turn put on past a number the
    /// host skipped is the position it carries, with nothing played, so it is
    /// not framed; the same turn in order is. The board is never left behind.
    #[test]
    fn a_turn_put_on_past_a_gap_is_not_framed_where_one_in_order_is() {
        use awvm::event::PublicEventKind;
        use awvm::semantic::ObservedEvent;

        for (index, framed) in [(2u32, true), (3, false)] {
            let mut board = next_move("1362397.zip", 0, false, watched_walk);
            let viewer = board.seen.post.recipient.clone().unwrap();
            let mut turn = board.seen.clone();
            turn.post.turn.active_player = viewer;
            turn.events = vec![ObservedEvent::PublicEvent {
                kind: PublicEventKind::TurnSelected,
            }];
            let key = crate::modes::play::feed::LiveKey::of("test", &board.seen.post);
            let mut feed = board.app.world_mut().resource_mut::<LiveFeed>();
            feed.play(key, 1, board.seen.post.clone());
            feed.offer("test", index, turn);
            board
                .app
                .world_mut()
                .run_system_once(apply_pending_live_transition)
                .unwrap();
            assert_eq!(
                board
                    .app
                    .world()
                    .resource::<super::super::turn_view::TurnView>()
                    .is_pending(),
                framed,
                "the turn numbered {index}"
            );
            let report = crate::modes::play::feed::LiveFeedReport::read(board.app.world());
            assert_eq!(report.in_play.map(|board| board.at), Some(index));
        }
    }

    /// A seat that leaves off another's turn made that move: the viewer's own
    /// resignation is never followed, whoever holds the turn.
    #[test]
    fn the_viewers_own_resignation_off_their_turn_is_not_followed() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        let viewer = board.seen.post.recipient.clone().unwrap();
        let mut resigned = board.seen.clone();
        for player in &mut resigned.post.players {
            if player.id() == &viewer {
                match player {
                    ObservedPlayer::Private { status, .. }
                    | ObservedPlayer::Public { status, .. } => *status = PlayerStatus::Resigned,
                }
            }
        }
        resigned
            .events
            .push(awvm::semantic::ObservedEvent::PublicEvent {
                kind: PublicEventKind::PlayerStatusChanged,
            });
        play(&mut board.app, resigned);
        assert_eq!(follows(&mut board.app), []);
        assert_eq!(board.app.world().resource::<LiveFollow>().playing, None);

        // The seat whose turn it is still moves, and is followed.
        board
            .app
            .world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        play(&mut board.app, board.seen.clone());
        assert_eq!(follows(&mut board.app).len(), 1);
    }

    /// The day the live match is on goes with the board to its reload, as
    /// whose turn it is does, so a turn of the player's that comes round
    /// again while the board is away is told from the one it left.
    #[test]
    fn the_live_day_goes_with_the_board_to_its_reload() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        board
            .app
            .world_mut()
            .resource_mut::<super::super::turn_view::TurnView>()
            .open();
        let mut seen = board.seen.clone();
        seen.post.turn.day = 7;
        play(&mut board.app, seen);

        board
            .app
            .init_resource::<crate::core::board_scope::HandedTurn>();
        board
            .app
            .world_mut()
            .run_system_cached(super::super::turn_view::carry_turn)
            .unwrap();
        assert_eq!(
            board
                .app
                .world()
                .resource::<crate::core::board_scope::HandedTurn>()
                .day_before,
            Some(7)
        );
    }

    /// A follow the player stopped stays stopped on the board that replaces
    /// this one, for the rest of the turn it was stopped on.
    #[test]
    fn a_stopped_follow_goes_with_the_board_to_its_reload() {
        let board = next_move("1362397.zip", 0, false, watched_walk);
        let mut world = World::new();
        world.insert_resource(LiveFollow {
            stopped: Some(board.mover.clone()),
            ..LiveFollow::default()
        });
        world.init_resource::<KeptFollow>();
        world.run_system_cached(carry_follow).unwrap();
        assert_eq!(
            world.resource::<KeptFollow>().stopped,
            Some(board.mover.clone())
        );

        // Back on the same turn, it is stopped again.
        let restored = |world: &mut World, turn: PlayerId| {
            world.insert_resource(LiveFollow::default());
            world.insert_resource(awbrn_bevy::replay::ReplayState {
                active_player_id: Some(turn),
                ..Default::default()
            });
            world.run_system_cached(restore_follow).unwrap();
            world.resource::<LiveFollow>().stopped.clone()
        };
        assert_eq!(
            restored(&mut world, board.mover.clone()),
            Some(board.mover.clone())
        );
        // On another turn, it is over.
        assert_eq!(restored(&mut world, PlayerId::from("somebody else")), None);
    }

    #[test]
    fn a_tap_while_a_move_plays_stops_the_follow_for_the_rest_of_that_turn() {
        use crate::features::input::{PointerGesture, PointerGestureKind};

        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        board.app.init_resource::<ButtonInput<KeyCode>>();
        board.app.init_resource::<SelectedUnit>();
        board
            .app
            .init_resource::<crate::modes::play::inspect::InspectedUnit>();
        board.app.add_message::<PointerGesture>();
        play(&mut board.app, board.seen.clone());
        assert_eq!(follows(&mut board.app).len(), 1);
        assert!(
            board
                .app
                .world()
                .resource::<ReplayAdvanceLock>()
                .is_active()
        );

        board.app.world_mut().write_message(PointerGesture {
            kind: PointerGestureKind::Tap,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        });
        board
            .app
            .world_mut()
            .run_system_once(stop_follow_on_press)
            .unwrap();
        let stopped = board.app.world().resource::<LiveFollow>();
        assert_eq!(stopped.stopped, Some(board.mover.clone()));
        assert_eq!(stopped.playing, None);

        // The seat's next move is not followed, nor any other this turn.
        board
            .app
            .world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        play(&mut board.app, board.seen.clone());
        assert_eq!(board.app.world().resource::<LiveFollow>().playing, None);

        // The turn passing on lets the next one be followed.
        let mut turn_over = board.seen.clone();
        turn_over.post.turn.active_player = PlayerId::from("somebody else");
        board
            .app
            .world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        board
            .app
            .world_mut()
            .resource_mut::<super::super::turn_view::TurnView>()
            .saw_live_turn(&board.mover);
        play(&mut board.app, turn_over);
        assert_eq!(board.app.world().resource::<LiveFollow>().stopped, None);
    }

    #[test]
    fn escape_with_a_unit_read_puts_the_unit_away_and_leaves_the_follow() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        let mut keys = ButtonInput::<KeyCode>::default();
        keys.press(KeyCode::Escape);
        board.app.insert_resource(keys);
        board.app.init_resource::<SelectedUnit>();
        board
            .app
            .insert_resource(crate::modes::play::inspect::InspectedUnit(Some(
                Entity::from_raw_u32(1).unwrap(),
            )));
        board
            .app
            .add_message::<crate::features::input::PointerGesture>();
        play(&mut board.app, board.seen.clone());
        board
            .app
            .world_mut()
            .run_system_once(stop_follow_on_press)
            .unwrap();
        assert_eq!(board.app.world().resource::<LiveFollow>().stopped, None);

        // With nothing in hand, Escape ends it.
        board
            .app
            .insert_resource(crate::modes::play::inspect::InspectedUnit(None));
        board
            .app
            .world_mut()
            .run_system_once(stop_follow_on_press)
            .unwrap();
        assert_eq!(
            board.app.world().resource::<LiveFollow>().stopped,
            Some(board.mover.clone())
        );
    }

    #[test]
    fn the_camera_is_watched_while_another_seat_plays() {
        let mut board = next_move("1362397.zip", 0, false, watched_walk);
        let watching = |app: &mut App| {
            app.world_mut()
                .run_system_once(watch_while_others_play)
                .unwrap();
            app.world().resource::<CameraTaken>().is_watching()
        };
        assert!(watching(&mut board.app), "the other seat's turn");
        let seat = viewer_seat(board.app.world().get_resource::<ReplayViewpoint>())
            .unwrap()
            .clone();
        board
            .app
            .world_mut()
            .resource_mut::<super::super::turn_view::TurnView>()
            .saw_live_turn(&seat);
        assert!(!watching(&mut board.app), "the viewer's own turn");
        board.app.insert_resource(ReplayViewpoint::Spectator);
        assert!(watching(&mut board.app), "a watcher has no turn");
    }

    #[test]
    fn live_bootstrap_seeds_the_player_roster_and_power_meter() {
        use crate::features::player_roster::{PlayerFunds, PlayerPowerMeters, PlayerRosterConfig};

        let replay = ReplayParser::new()
            .parse(
                &std::fs::read(
                    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/replays/1362397.zip"),
                )
                .unwrap(),
            )
            .unwrap();
        let map_data: AwbwMapData = serde_json::from_slice(
            &std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/maps/162795.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let adapter = RecordedAdapter::new(&replay, &map_data).unwrap();
        let recipient = adapter.state().players[0].id().clone();
        let observation = observe(&AwbwVisibility, adapter.state(), &recipient).unwrap();

        let mut app = App::new();
        app.add_plugins(GameWorldPlugin);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::from_map(
                &AwbwMap::try_from(&map_data).unwrap(),
            ));
        app.world_mut().insert_resource(LiveMatchBootstrap {
            key: crate::modes::play::feed::LiveKey {
                match_id: "test".to_string(),
                viewer: None,
            },
            index: 0,
            players: replay.games[0]
                .players
                .iter()
                .map(|player| LiveMatchPlayer {
                    player_id: player.id.as_u32(),
                    faction_id: player.faction.id(),
                })
                .collect(),
            observation,
        });
        app.world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        initialize_live_semantic_world(app.world_mut());

        let config = app.world().resource::<PlayerRosterConfig>();
        assert_eq!(config.players.len(), replay.games[0].players.len());
        assert!(
            config.players.iter().all(|player| player.co_key.is_some()),
            "every live player should resolve a CO portrait from its commander"
        );

        // The recipient's own funds are private and only they observe them.
        assert_eq!(
            app.world().resource::<PlayerFunds>().get(&recipient),
            replay.games[0]
                .players
                .iter()
                .find(|player| awvm_awbw::player_id(player.id) == recipient)
                .unwrap()
                .funds
        );

        // Power charge is public, so it is seeded for every player.
        let meters = app.world().resource::<PlayerPowerMeters>();
        for player in &config.players {
            assert!(
                meters.get(&player.player_id).is_some(),
                "power meter is public and should be seeded for player {}",
                player.player_id
            );
        }
    }

    /// After a drop the transport is picked up again, its remaining cargo
    /// first on its orders, and the menu opens without a caret.
    #[test]
    fn a_transport_with_cargo_left_stays_in_hand_after_a_drop() {
        let mut app = friendly_board(5, 5);
        let lander = lander_on_a_port(&mut app, Pos::new(2, 2));
        let first = load(&mut app, lander, awbrn_types::Unit::Infantry, 99);
        let second = load(&mut app, lander, awbrn_types::Unit::Mech, 70);
        let sent = capture::<UnloadCommandRequested>(&mut app);
        let menus = capture::<UnitActionsChanged>(&mut app);

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 2));
        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen { index: 0 });
        app.update();
        click_tile(&mut app, Pos::new(1, 2));
        assert_eq!(sent.lock().unwrap().len(), 1);

        // The server accepts: the infantry stands spent beside the Lander.
        app.world_mut()
            .entity_mut(first)
            .remove::<CarriedBy>()
            .insert(MapPosition::from(Pos::new(1, 2)));
        app.world_mut()
            .run_system_once(settle_committed_unload)
            .unwrap();
        sync_test_observation(&mut app);
        app.update();

        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(lander)
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        let unloads = offered_unloads(&app);
        assert_eq!(unloads.len(), 1);
        assert_eq!(unloads[0].0, unit_id_of(&app, second));
        assert!(
            !unloads[0].1.contains(&Pos::new(1, 2)),
            "the infantry stands there now"
        );
        let menu = (menus.lock().unwrap().last())
            .and_then(|event| event.menu.clone())
            .unwrap();
        assert!(matches!(menu.options[0].action, UnitOrder::Unload { .. }));
        assert!(!menu.opens_with_caret);
        let inspected = app
            .world()
            .resource::<Messages<crate::features::input::InspectTile>>()
            .iter_current_update_messages()
            .last()
            .copied();
        assert_eq!(
            inspected,
            Some(crate::features::input::InspectTile(Pos::new(2, 2))),
            "a finger's readout follows the transport back into hand"
        );
    }

    /// The menu after a move asks where cargo could land from the
    /// destination. The move is sent alone, and the unload only once the
    /// transport stands where the drop was aimed from.
    #[test]
    fn an_unload_after_a_move_waits_for_the_move_to_land() {
        for lands_at in [Pos::new(3, 1), Pos::new(2, 1)] {
            let mut app = friendly_board(6, 4);
            let apc = spawn_unit(
                &mut app,
                Pos::new(1, 1),
                awbrn_types::Unit::Apc,
                PlayerFaction::OrangeStar,
                true,
                Some(70),
            );
            let cargo = load(&mut app, apc, awbrn_types::Unit::Infantry, 99);
            let moves = capture::<MoveCommandRequested>(&mut app);
            let unloads = capture::<UnloadCommandRequested>(&mut app);
            capture::<UnitActionsChanged>(&mut app);

            click_tile(&mut app, Pos::new(1, 1));
            click_tile(&mut app, Pos::new(3, 1));
            assert_eq!(
                offered_unloads(&app),
                vec![(unit_id_of(&app, cargo), neighbors_of(Pos::new(3, 1)))]
            );

            click_tile(&mut app, Pos::new(4, 1));
            let sent_moves = moves.lock().unwrap().clone();
            assert_eq!(sent_moves.len(), 1);
            assert_eq!(sent_moves[0].action, PostMoveAction::Wait);
            assert_eq!(sent_moves[0].path.last(), Some(&Tile::new(3, 1)));
            assert!(
                unloads.lock().unwrap().is_empty(),
                "nothing waits on a move unsent"
            );

            // The move resolves, where it was aimed or stopped short by a unit
            // the fog was hiding.
            app.world_mut()
                .entity_mut(apc)
                .remove::<UnitActive>()
                .insert(MapPosition::from(lands_at));
            app.update();

            if lands_at == Pos::new(3, 1) {
                assert_eq!(
                    unloads.lock().unwrap().as_slice(),
                    &[UnloadCommandRequested {
                        transport_id: unit_id_of(&app, apc),
                        cargo_id: unit_id_of(&app, cargo),
                        position: Tile::new(4, 1),
                    }]
                );
                assert_eq!(
                    app.world()
                        .resource::<CommittedCommand>()
                        .0
                        .as_ref()
                        .map(|s| s.kind),
                    Some(CommittedKind::Unload)
                );
            } else {
                assert!(unloads.lock().unwrap().is_empty());
                assert_eq!(app.world().resource::<SelectedUnit>().0, None);
            }
        }
    }
}
