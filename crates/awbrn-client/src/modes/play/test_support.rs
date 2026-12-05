use crate::core::{AppState, GameMode};
use crate::features::camera::{FocusBoardOn, FrameBoardOn};
use crate::features::event_bus::{EventSink, UnitOrder};
use crate::features::input::{
    BoardPoint, DragOwner, PointerGesture, PointerGestureKind, PointerIsCoarse, ReturnToTouchFloor,
};
use crate::modes::play::inspect;
use crate::modes::play::{OfferedActions, PlayPlugin, SelectedUnit, orthogonal_neighbors};
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::StrongIdMap;
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::initialize_terrain_semantic_world;
use awbrn_bevy::world::{
    BoardIndex, CarriedBy, Faction, FriendlyFactions, Fuel, GameMap, Unit, UnitActive,
};
use awbrn_map::Dimensions;
use awbrn_map::Pos;
use awbrn_types::{GraphicalTerrain, PlayerFaction};
use awvm::semantic::{AwbwVisibility, PlayerId, State, observe};
use bevy::prelude::*;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Resource, Default)]
struct TestNextUnitId(u32);

/// A board unit's health out of 100, where it is not full.
#[derive(Component, Debug, Clone, Copy)]
pub(super) struct TestHp(pub(super) u32);

#[derive(Resource)]
pub(super) struct TestObservationSync;

/// Whether the match the test observation describes has fog.
///
/// Off by default, because most of what these tests exercise has nothing
/// to do with sight. The tests that do read a unit's sight turn it on,
/// which is also the only condition under which the board paints it.
#[derive(Resource, Default)]
struct TestFog(bool);

pub(super) fn set_fog(app: &mut App) {
    app.insert_resource(TestFog(true));
}

pub(super) fn play_test_app() -> App {
    test_app(GameMode::Game)
}

/// A playing board with `first` set up before the play mode is added, as
/// the app adds the plugins that come before it.
pub(super) fn play_test_app_after(first: impl FnOnce(&mut App)) -> App {
    test_app_after(GameMode::Game, first)
}

/// A board being stepped through rather than played.
///
/// The play mode's own systems all stand down here, which is the point:
/// what is left is the board, the tap, and the reading.
pub(super) fn replay_test_app() -> App {
    test_app(GameMode::Replay)
}

fn test_app(mode: GameMode) -> App {
    test_app_after(mode, |_| {})
}

fn test_app_after(mode: GameMode, first: impl FnOnce(&mut App)) -> App {
    let mut app = App::new();
    app.add_plugins(bevy::state::app::StatesPlugin);
    app.insert_state(AppState::InGame);
    app.insert_state(mode);
    app.add_message::<PointerGesture>();
    app.add_message::<crate::features::input::TileClicked>();
    app.add_message::<crate::features::input::InspectTile>();
    app.add_message::<ReturnToTouchFloor>();
    app.init_resource::<BoardIndex>();
    app.init_resource::<GameMap>();
    app.init_resource::<FriendlyFactions>();
    app.init_resource::<StrongIdMap<UnitId>>();
    app.init_resource::<ButtonInput<KeyCode>>();
    app.init_resource::<crate::features::input::KeyboardCursor>();
    app.add_message::<bevy::input::keyboard::KeyboardInput>();
    app.init_resource::<DragOwner>();
    app.init_resource::<PointerIsCoarse>();
    app.init_resource::<TestNextUnitId>();
    app.init_resource::<TestFog>();
    app.insert_resource(TestObservationSync);
    app.init_resource::<crate::core::view::Viewport>();
    app.init_resource::<crate::core::view::ViewTransform>();
    app.init_resource::<crate::core::view::PointerPosition>();
    app.add_message::<FocusBoardOn>();
    app.add_message::<FrameBoardOn>();
    first(&mut app);
    app.add_plugins((PlayPlugin, inspect::InspectionPlugin));
    app
}

/// A gesture on the middle of `tile`.
pub(super) fn gesture(app: &App, kind: PointerGestureKind, tile: Option<Pos>) -> PointerGesture {
    let game_map = app.world().resource::<GameMap>();
    PointerGesture {
        kind,
        delta: Vec2::ZERO,
        board: tile.map(|tile| BoardPoint::tile_center(tile, game_map)),
        coarse: false,
    }
}

pub(super) fn send(app: &mut App, kind: PointerGestureKind, tile: Option<Pos>) {
    sync_test_observation(app);
    let gesture = gesture(app, kind, tile);
    app.world_mut()
        .resource_mut::<Messages<PointerGesture>>()
        .write(gesture);
    app.update();
}

pub(super) fn sync_test_observation(app: &mut App) {
    if !app.world().contains_resource::<TestObservationSync>() {
        return;
    }
    let game_map = app.world().resource::<GameMap>();
    let (width, height) = (game_map.width(), game_map.height());
    let tiles: Vec<Vec<_>> = (0..height)
        .map(|y| {
            (0..width)
                .map(|x| {
                    let graphical = game_map
                        .terrain_at(Pos::new(x, y))
                        .unwrap_or(GraphicalTerrain::Plain);
                    let terrain = awvm_awbw::semantic_terrain(graphical.as_terrain());
                    serde_json::json!({ "terrain": terrain })
                })
                .collect()
        })
        .collect();
    let mut query = app.world_mut().query::<(
        &MapPosition,
        &Unit,
        &Faction,
        Option<&Fuel>,
        Has<UnitActive>,
        &UnitId,
        Option<&TestHp>,
    )>();
    let unit_json = |unit: &Unit,
                     faction: &Faction,
                     fuel: Option<&Fuel>,
                     active: bool,
                     id: &UnitId,
                     hp: Option<&TestHp>,
                     location: serde_json::Value| {
        let owner = if faction.0 == PlayerFaction::OrangeStar {
            "0"
        } else {
            "1"
        };
        serde_json::json!({
            "id": id.0.get(),
            "kind": unit.0,
            "owner": owner,
            "hp": hp.map_or(100, |hp| hp.0),
            "fuel": fuel.map_or_else(|| awvm::ruleset::profile(unit.0).max_fuel, |fuel| u64::from(fuel.value())),
            "ammo": awvm::ruleset::profile(unit.0).max_ammo,
            "action": if active && owner == "0" { "ready" } else { "spent" },
            "concealment": "exposed",
            "location": location
        })
    };
    let mut units: Vec<_> = query
        .iter(app.world())
        .map(|(position, unit, faction, fuel, active, id, hp)| {
            let location = serde_json::json!({
                "type": "board",
                "position": [position.position().x, position.position().y]
            });
            unit_json(unit, faction, fuel, active, id, hp, location)
        })
        .collect();
    let mut cargo = app.world_mut().query::<(
        &Unit,
        &Faction,
        Option<&Fuel>,
        Has<UnitActive>,
        &UnitId,
        &CarriedBy,
    )>();
    let mut slots = HashMap::<Entity, u8>::new();
    for (unit, faction, fuel, active, id, carried_by) in cargo.iter(app.world()) {
        let Some(transport) = app.world().get::<UnitId>(carried_by.0) else {
            continue;
        };
        let slot = slots.entry(carried_by.0).or_default();
        let location = serde_json::json!({
            "type": "cargo",
            "transport": transport.0.get(),
            "slot": *slot
        });
        *slot += 1;
        units.push(unit_json(unit, faction, fuel, active, id, None, location));
    }
    let value = serde_json::json!({
        "ruleset": { "id": "awbw", "revision": "2026-07-10" },
        "settings": {
            "fog": app.world().resource::<TestFog>().0,
            "income_per_property": 1000, "starting_funds": 0,
            "powers": "disabled", "tags": false, "weather": "clear",
            "lab_units": [], "unit_bans": [], "commander_bans": { "lead": [], "backup": [] },
            "capture_limit": null, "day_limit": null, "unit_limit": null
        },
        "board": { "width": width, "height": height, "tiles": tiles },
        "teams": [
            { "id": "red-team", "status": "active" },
            { "id": "blue-team", "status": "active" }
        ],
        "players": [
            { "id": "0", "team": "red-team", "funds": 0, "status": "active", "commanders": [{ "id": "nell", "active": true, "power_charge": 0, "power_uses": 0 }], "power_state": { "type": "none" } },
            { "id": "1", "team": "blue-team", "funds": 0, "status": "active", "commanders": [{ "id": "nell", "active": true, "power_charge": 0, "power_uses": 0 }], "power_state": { "type": "none" } }
        ],
        "turn": { "day": 1, "active_player": "0", "phase": "unit-action", "order": ["0", "1"], "position": 0 },
        "weather": { "kind": "clear", "remaining_turns": 0 },
        "units": units,
        "next_unit_id": null,
        "match": { "status": "active", "draw_offers": [] }
    });
    let state: State = serde_json::from_value(value).expect("test ECS should form an AWVM state");
    // One projection per seat, the way an archive holds them. A live match
    // sends only its own, and every test that speaks for a seated player
    // reads only its own, so holding both changes nothing there and is
    // what lets a test take no seat at all.
    let observations: Vec<_> = state
        .players
        .seats()
        .map(|(_, player)| observe(&AwbwVisibility, &state, player.id()).unwrap())
        .collect();
    let mut recipients = awbrn_bevy::replay::RecipientObservations::default();
    recipients.set(observations);
    app.world_mut().insert_resource(recipients);
    // A test that has taken a seat of its own keeps it.
    if !app
        .world()
        .contains_resource::<awbrn_bevy::replay::ReplayViewpoint>()
    {
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
    }
}

/// Pick up the unit on `from` and drag it, the way a finger would: a drag
/// carries the unit already in hand, so the unit is selected first.
pub(super) fn drag_unit(app: &mut App, from: Pos, over: &[Pos], release: Pos) {
    let in_hand = app
        .world()
        .resource::<SelectedUnit>()
        .0
        .is_some_and(|selected| selected.origin == from);
    if !in_hand {
        click_tile(app, from);
    }
    send(app, PointerGestureKind::DragStart, Some(from));
    for step in over {
        send(app, PointerGestureKind::DragMove, Some(*step));
    }
    send(app, PointerGestureKind::DragMove, Some(release));
    send(app, PointerGestureKind::DragEnd, Some(release));
}

pub(super) fn set_plain_map(app: &mut App, width: u8, height: u8) {
    app.world_mut()
        .resource_mut::<GameMap>()
        .set(awbrn_map::AwbrnMap::new(
            Dimensions::new(width, height),
            GraphicalTerrain::Plain,
        ));
    initialize_terrain_semantic_world(app.world_mut());
}

pub(super) fn spawn_unit(
    app: &mut App,
    position: Pos,
    unit: awbrn_types::Unit,
    faction: PlayerFaction,
    active: bool,
    fuel: Option<u32>,
) -> Entity {
    let id = {
        let mut next = app.world_mut().resource_mut::<TestNextUnitId>();
        let id = next.0;
        next.0 += 1;
        id
    };
    let mut entity = app.world_mut().spawn((
        MapPosition::from(position),
        Unit(unit),
        Faction(faction),
        UnitId(awvm::semantic::UnitId::new(id)),
    ));
    if active {
        entity.insert(UnitActive);
    }
    if let Some(fuel) = fuel {
        entity.insert(Fuel(fuel));
    }
    entity.id()
}

pub(super) fn click_tile(app: &mut App, position: Pos) {
    send(app, PointerGestureKind::Tap, Some(position));
}

/// A tap from a pointer that may or may not be a finger.
pub(super) fn tap_tile(app: &mut App, position: Pos, coarse: bool) {
    sync_test_observation(app);
    app.world_mut().resource_mut::<PointerIsCoarse>().0 = coarse;
    let mut tap = gesture(app, PointerGestureKind::Tap, Some(position));
    tap.coarse = coarse;
    app.world_mut()
        .resource_mut::<Messages<PointerGesture>>()
        .write(tap);
    app.update();
}

pub(super) fn capture<T: Send + Sync + 'static>(app: &mut App) -> Arc<Mutex<Vec<T>>> {
    let received = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&received);
    app.world_mut()
        .insert_resource(EventSink::<T>::new(move |event| {
            sink.lock().unwrap().push(event);
        }));
    received
}

pub(super) fn friendly_board(width: u8, height: u8) -> App {
    let mut app = play_test_app();
    set_plain_map(&mut app, width, height);
    app.world_mut()
        .resource_mut::<FriendlyFactions>()
        .0
        .insert(PlayerFaction::OrangeStar);
    app
}

/// Put a unit of ours aboard `transport`.
pub(super) fn load(app: &mut App, transport: Entity, unit: awbrn_types::Unit, fuel: u32) -> Entity {
    let cargo = spawn_unit(
        app,
        Pos::new(0, 0),
        unit,
        PlayerFaction::OrangeStar,
        false,
        Some(fuel),
    );
    app.world_mut()
        .entity_mut(cargo)
        .remove::<MapPosition>()
        .insert(CarriedBy(transport));
    cargo
}

/// A ready Lander standing on a port among plains, so its cargo has
/// somewhere to land on every side.
pub(super) fn lander_on_a_port(app: &mut App, at: Pos) -> Entity {
    app.world_mut().resource_mut::<GameMap>().set_terrain(
        at,
        GraphicalTerrain::Property(awbrn_types::Property::Port(awbrn_types::Faction::Neutral)),
    );
    initialize_terrain_semantic_world(app.world_mut());
    spawn_unit(
        app,
        at,
        awbrn_types::Unit::Lander,
        PlayerFaction::OrangeStar,
        true,
        Some(99),
    )
}

/// The Unload rows offered, by cargo, with the tiles each may land on.
pub(super) fn offered_unloads(app: &App) -> Vec<(u32, Vec<Pos>)> {
    app.world()
        .resource::<OfferedActions>()
        .0
        .iter()
        .filter_map(|option| match &option.action {
            UnitOrder::Unload { cargo_id, tiles } => {
                let mut tiles: Vec<_> = tiles.iter().copied().map(Pos::from).collect();
                tiles.sort();
                Some((*cargo_id, tiles))
            }
            _ => None,
        })
        .collect()
}

/// Where the first Unload row stands on the offered orders.
pub(super) fn unload_row(app: &App) -> usize {
    app.world()
        .resource::<OfferedActions>()
        .0
        .iter()
        .position(|option| matches!(option.action, UnitOrder::Unload { .. }))
        .expect("an Unload row")
}

pub(super) fn unit_id_of(app: &App, entity: Entity) -> u32 {
    app.world().get::<UnitId>(entity).unwrap().0.get()
}

pub(super) fn neighbors_of(position: Pos) -> Vec<Pos> {
    let mut tiles: Vec<_> = orthogonal_neighbors(position).collect();
    tiles.sort();
    tiles
}

/// Steer the board with a key, the way the page forwards one.
pub(super) fn press_key(app: &mut App, key_code: KeyCode) {
    press_key_repeat(app, key_code, false);
}

pub(super) fn press_key_repeat(app: &mut App, key_code: KeyCode, repeat: bool) {
    use bevy::input::keyboard::{Key, KeyboardInput, NativeKey};

    sync_test_observation(app);
    app.world_mut().write_message(KeyboardInput {
        key_code,
        logical_key: Key::Unidentified(NativeKey::Unidentified),
        state: bevy::input::ButtonState::Pressed,
        text: None,
        repeat,
        window: Entity::PLACEHOLDER,
    });
    app.update();
}

/// A board with the camera and the pointer recognizer running, on a 400x300
/// canvas at 2x centered on (8, -16), the middle of tile (10, 10) on a 20x20
/// map.
pub(super) fn camera_board() -> App {
    use crate::features::input::{PointerSet, PointerState, recognize_pointer_gestures};
    let mut app = keyboard_board(20, 20);
    app.init_resource::<Time>()
        .init_resource::<PointerState>()
        .add_message::<bevy::input::mouse::MouseButtonInput>()
        .add_message::<bevy::input::mouse::MouseWheel>()
        .add_message::<TouchInput>()
        .add_message::<crate::core::view::PointerMoved>()
        .insert_resource(crate::core::view::Viewport::from_physical(400, 300, 1.0))
        .insert_resource(crate::core::view::ViewTransform {
            center: Vec2::new(8.0, -16.0),
            scale: 2.0,
        })
        .insert_resource(crate::features::ReducedMotion(true))
        .configure_sets(
            Update,
            (
                PointerSet::Recognize,
                PointerSet::Claim,
                PointerSet::Consume,
            )
                .chain(),
        )
        .add_systems(
            Update,
            recognize_pointer_gestures.in_set(PointerSet::Recognize),
        )
        .add_plugins((
            crate::features::camera::CameraPlugin,
            crate::features::whole_map::WholeMapPlugin,
        ));
    app
}

pub(super) fn keyboard_board(width: u8, height: u8) -> App {
    let mut app = play_test_app();
    set_plain_map(&mut app, width, height);
    app.world_mut()
        .resource_mut::<FriendlyFactions>()
        .0
        .insert(PlayerFaction::OrangeStar);
    app
}
