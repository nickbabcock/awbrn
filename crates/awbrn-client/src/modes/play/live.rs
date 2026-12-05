use super::{
    CommittedCommand, CommittedKind, CommittedSnapshot, PlaySelectionState,
    PlayUnitSelectionParams, ReturningTransport, SelectedUnit, clear_selection_state,
    propose_in_place, select_unit, selectable_unit_at, unit_unloads,
};
use crate::features::event_bus::{EventSink, UnloadCommandRequested, player_id_from_js};
use crate::features::input::BoardCursor;
use crate::loading::{LiveMatchBootstrap, PendingLiveTransitions};
use crate::modes::replay::presentation::{LiveTransitionCommand, ReplayAdvanceLock};
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{GameMap, Unit, UnitActive};
use bevy::prelude::*;
use std::collections::HashMap;

pub(crate) fn initialize_live_semantic_world(world: &mut World) {
    awbrn_bevy::world::initialize_terrain_semantic_world(world);
    let Some(bootstrap) = world.remove_resource::<LiveMatchBootstrap>() else {
        return;
    };

    seed_live_presentation(world, &bootstrap.players, &bootstrap.observation);
    let transition = awvm::semantic::ObservedTransition {
        post: bootstrap.observation,
        events: Vec::new(),
    };
    if let Err(error) = awbrn_bevy::replay::apply_observed_transition(world, &transition) {
        error!("Could not initialize live typed presentation state: {error}");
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

pub(crate) fn apply_pending_live_transition(
    mut commands: Commands,
    mut pending: Option<ResMut<PendingLiveTransitions>>,
    lock: Res<ReplayAdvanceLock>,
    mut committed: ResMut<CommittedCommand>,
    mut returning: ResMut<ReturningTransport>,
    mut turn_view: ResMut<super::turn_view::TurnView>,
) {
    if lock.is_active() {
        return;
    }
    let Some(transition) = pending
        .as_deref_mut()
        .and_then(|pending| pending.0.pop_front())
    else {
        return;
    };
    turn_view.saw_live_turn(&transition.post.turn.active_player);
    if super::turn_view::begins_viewers_turn(&transition) {
        turn_view.turn_began();
    }
    settle_unload(&mut committed, &mut returning);
    commands.queue(LiveTransitionCommand { transition });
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
        position,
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
    use awbrn_map::{AwbwMap, AwbwMapData};
    use awbrn_types::PlayerFaction;
    use awbw_replay::ReplayParser;
    use awvm::semantic::{AwbwVisibility, observe};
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
        let menu = menus.lock().unwrap().last().cloned().unwrap();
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
            assert_eq!(sent_moves[0].path.last(), Some(&Pos::new(3, 1)));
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
                        position: Pos::new(4, 1),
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
