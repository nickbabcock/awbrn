use crate::core::board_scope::BoardScopeExt;
use crate::core::coords::{LogicalPx, TILE_SIZE, tile_center_world_position};
use crate::core::view::{PointerMoved, PointerPosition, ViewTransform, Viewport};
use crate::core::{DrawLayer, VisualFootprint};
use crate::features::camera::CameraMotion;
use crate::features::event_bus::{
    AmmoDisplay, EventSink, HoveredCargoUnit, HoveredTile, HoveredUnit, TileHoverChanged,
    TileSelected,
};
use crate::features::weather::CurrentWeather;
use crate::projection::{
    ClientProjectionSet, ProjectedTerrainRenderState, ProjectedUnitRenderState,
};
use crate::visuals::UiAtlas;
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::{
    Ammo, BoardIndex, CaptureProgress, Faction, FriendlyFactions, Fuel, GameMap, GraphicalHp,
    HasCargo, TerrainTile, Unit, ViewerVisibility,
};
use awbrn_content::UiFrame;
use awbrn_map::Pos;
use awbrn_types::{GraphicalTerrain, UnitExt};
use bevy::ecs::system::SystemParam;
use bevy::input::{ButtonState, mouse::MouseButtonInput, touch::TouchPhase};
use bevy::prelude::*;
use std::time::Duration;
use tracing::info;

/// Component to mark the currently selected tile
#[derive(Component, Debug)]
pub struct SelectedTile;

/// Marker component for the tile hover cursor sprite entity.
#[derive(Component, Debug)]
pub struct TileCursor;

#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileClicked {
    pub position: Pos,
}

pub(crate) const TILE_CORE_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: DrawLayer::CURSOR,
};

/// How far a pointer may travel and still be a tap.
///
/// One threshold for both pointers. A mouse used to commit on press, which made
/// every pan drag also a click at the tile the drag began on; holding it to the
/// discipline touch already had is what removes that.
const GESTURE_MOVE_THRESHOLD: f32 = 8.0;

/// Which pointer a gesture belongs to. Only one is tracked at a time: a second
/// contact means the player is pinching, and no gesture survives that.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PointerId {
    Mouse,
    Touch(u64),
}

/// What the pointer did, once it is known which it was.
///
/// The recognizer reports; it does not decide what a drag means. Whether a drag
/// moves a unit or the camera depends on what the press landed on, and only the
/// play state machine knows that. It claims the drag in [`PointerSet::Claim`]
/// and the camera takes what is left in [`PointerSet::Consume`].
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub struct PointerGesture {
    pub kind: PointerGestureKind,
    /// Viewport travel: cumulative from `start_viewport` for [`PointerGestureKind::DragStart`],
    /// and since the previous report for [`PointerGestureKind::DragMove`].
    pub delta: Vec2,
    /// Where the pointer is on the board, when it is over it.
    pub board: Option<BoardPoint>,
    /// Whether the pointer is a finger rather than a mouse.
    pub coarse: bool,
}

impl PointerGesture {
    pub fn tile(&self) -> Option<Pos> {
        self.board.map(BoardPoint::tile)
    }
}

/// A tap on the canvas past the map's edge, where the board has no tile: the
/// slack round a map, or the band either side of a whole map narrower than
/// the canvas. Its [`PointerGesture`] carries no tile, as for any press off
/// the board; this says where in the world it landed.
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub(crate) struct TapPastMap {
    pub(crate) world: Vec2,
    /// Whether the pointer is a finger rather than a mouse.
    pub(crate) coarse: bool,
}

/// A point on the board and the tile it is in, measured together on the view
/// the pointer saw, so a camera move later in the frame cannot split them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BoardPoint {
    tile: Pos,
    world: Vec2,
}

impl BoardPoint {
    /// The middle of `tile`.
    pub fn tile_center(tile: Pos, game_map: &GameMap) -> Self {
        Self {
            tile,
            world: tile_center_world_position(tile, game_map).to_vec2(),
        }
    }

    pub fn tile(self) -> Pos {
        self.tile
    }

    pub fn world(self) -> Vec2 {
        self.world
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PointerGestureKind {
    /// A press that ended where it began.
    Tap,
    /// A press that has begun to travel. `tile` is the tile it began on and
    /// `delta` is cumulative from its starting viewport position.
    DragStart,
    /// A drag report after it starts. `delta` is travel since the prior report.
    DragMove,
    /// A press released after crossing the drag threshold. This may be emitted
    /// without `DragStart`, including Started/Ended input with no Moved events.
    DragEnd,
    /// The gesture was abandoned: a second contact arrived, or the pointer left.
    DragCancel,
}

/// The order pointer handling runs in, and what reads the view it leaves.
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PointerSet {
    /// Turn raw button, cursor, and touch events into gestures.
    Recognize,
    /// Decide what a drag is for, before anything acts on it.
    Claim,
    /// Act on whatever was not claimed. The camera moves and settles here.
    Consume,
    /// Read the view the frame settled on: the tile under the pointer, and
    /// what the page and the picture are told of the view. Each system here
    /// says in which states it runs.
    Present,
}

#[derive(Debug, Clone, Copy)]
struct ActivePointer {
    id: PointerId,
    start_viewport: Vec2,
    start: Option<BoardPoint>,
    viewport: Vec2,
    dragging: bool,
    /// A gesture that a second contact interrupted. It is tracked to its
    /// release so the release cannot be read as a tap.
    abandoned: bool,
    coarse: bool,
    /// How long the press has rested before it began to drag; see
    /// [`PointerState::rested`].
    rested: Duration,
    /// The board clock at the last frame that saw the press.
    seen_at: Duration,
    /// A press that came down on a board still visibly gliding, which stops
    /// the glide and does nothing else unless it drags; see
    /// [`PointerState::caught_a_glide`].
    catching: bool,
}

/// The most of one frame that counts toward a press's rest. A frame that
/// stalls (a resize, a layout change on the first touch) cannot pass for a
/// rest the player never made, because the press and the drag after it may
/// both land on either side of the one long frame.
const REST_PER_FRAME: Duration = Duration::from_millis(100);

/// A press resting where it came down.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct RestingPress {
    /// Where on the board it came down, if on the board.
    pub(crate) point: Option<BoardPoint>,
    /// How long it has rested, counted frame by frame, each frame up to
    /// [`REST_PER_FRAME`], so it is time the board saw the press still.
    pub(crate) rested: Duration,
    pub(crate) coarse: bool,
}

#[derive(Resource, Debug, Default)]
pub(crate) struct PointerState {
    primary: Option<ActivePointer>,
    /// How long the press rested before the last drag it began; kept past the
    /// release, so a drag that starts and ends in one frame is read as well.
    drag_rest: Duration,
    /// Whether the last press caught a glide; kept past the release, as
    /// `drag_rest` is.
    caught: bool,
}

impl PointerState {
    /// The press under way while it rests: not once it drags or a second
    /// contact abandons it.
    pub(crate) fn resting(&self) -> Option<RestingPress> {
        self.primary
            .as_ref()
            .filter(|active| !active.dragging && !active.abandoned && !active.catching)
            .map(|active| RestingPress {
                point: active.start,
                rested: active.rested,
                coarse: active.coarse,
            })
    }

    /// Whether a press is under way at all.
    pub(crate) fn pressing(&self) -> bool {
        self.primary.is_some()
    }

    /// How long the press rested before the last drag began, counted as
    /// [`PointerState::resting`] counts it.
    pub(crate) fn drag_rest(&self) -> Duration {
        self.drag_rest
    }

    /// Whether the last press came down on a board still visibly gliding from
    /// a fling, to stop it: one gliding faster than the camera's catch speed
    /// (see `CameraMotion::is_catchable`).
    ///
    /// Stopping the board is all such a press asks for. It is no tap, and a
    /// press resting there picks nothing up: the player put a finger down to
    /// stop the board moving, often on a tile they never meant to choose. A
    /// drag from it pans, so nothing it starts on is carried or painted. A
    /// press in the glide's last crawl, on a board that looks still, stops it
    /// too but acts as on a still board.
    pub(crate) fn caught_a_glide(&self) -> bool {
        self.caught
    }
}

#[cfg(test)]
impl PointerState {
    /// No press under way, the last having come down on a glide or not.
    pub(crate) fn after_catching(caught: bool) -> Self {
        Self {
            caught,
            ..Self::default()
        }
    }
}

/// Who owns the drag currently in flight.
///
/// The camera pans on any drag it is not told to keep off, so the default is
/// [`DragOwner::Camera`]: a claim is something the play machine asserts, never
/// something the camera has to ask permission for.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DragOwner {
    #[default]
    Camera,
    Unit,
    /// The editor is drawing with the drag, so the board must hold still.
    Brush,
}

/// Whether the player is using a finger rather than a mouse.
///
/// Nothing can know this before a pointer is used, so it is observed rather
/// than configured, and it latches: a session that has seen a finger is a touch
/// session even while a trackpad is also attached.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PointerIsCoarse(pub bool);

/// The tile the keyboard is steering, while the keyboard is steering one.
///
/// The board has one cursor and two ways to move it, so the two answers cannot
/// both be live. This one wins while it is set, and the mouse takes the cursor
/// back the moment it moves: a player who reaches for the mouse is never left
/// fighting a cursor they cannot see.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct KeyboardCursor(pub Option<Pos>);

/// Give the cursor back to the pointer as soon as the pointer moves.
pub(crate) fn release_keyboard_cursor_to_pointer(
    mut moves: MessageReader<PointerMoved>,
    mut touches: MessageReader<TouchInput>,
    mut cursor: ResMut<KeyboardCursor>,
) {
    let pointer_moved = moves.read().count() > 0 || touches.read().count() > 0;
    if pointer_moved && cursor.0.is_some() {
        cursor.0 = None;
    }
}

/// A tap landed on a board drawn too small to commit to.
///
/// The tap selects and the camera comes back up to a size the finger can work
/// at, rather than the tap being silently dropped or, worse, honored. The
/// tapped tile stays under the finger, so the player is still looking at what
/// they reached for.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReturnToTouchFloor {
    pub tile: Pos,
}

fn tile_cursor_bundle(ui_atlas: UiAtlas) -> impl Bundle {
    (
        ui_atlas.sprite(UiFrame::EffectsTileCursor),
        Transform::from_translation(Vec3::new(0.0, 0.0, TILE_CORE_SPRITE_SIZE.z_index as f32)),
        Visibility::Hidden,
        TileCursor,
        // Each board that loads spawns its own.
        DespawnOnExit(crate::core::AppState::InGame),
    )
}

pub(crate) fn spawn_tile_cursor(mut commands: Commands, ui_atlas: UiAtlas) {
    commands.spawn(tile_cursor_bundle(ui_atlas));
}

/// The tile cursor, which is neither a tile nor what the editor's landings
/// cover.
type TheCursor = (
    With<TileCursor>,
    Without<TerrainTile>,
    Without<crate::visuals::units::UnderLanding>,
);

fn update_tile_cursor(
    projection: BoardProjection<'_>,
    keyboard_cursor: Res<KeyboardCursor>,
    coarse: Res<PointerIsCoarse>,
    inspected: Res<InspectedTile>,
    mut cursor_q: Query<(&mut Transform, &mut Visibility), TheCursor>,
) {
    let Ok((mut transform, mut visibility)) = cursor_q.single_mut() else {
        return;
    };
    let Some(center) = tile_cursor_center(&projection, &keyboard_cursor, &coarse, &inspected)
    else {
        visibility.set_if_neq(Visibility::Hidden);
        return;
    };
    let translation = center.extend(TILE_CORE_SPRITE_SIZE.z_index as f32);
    if transform.translation != translation {
        transform.translation = translation;
    }
    visibility.set_if_neq(Visibility::Visible);
}

/// Where the tile cursor stands, or `None` when it names no tile.
fn tile_cursor_center(
    projection: &BoardProjection<'_>,
    keyboard_cursor: &KeyboardCursor,
    coarse: &PointerIsCoarse,
    inspected: &InspectedTile,
) -> Option<Vec2> {
    let game_map = &projection.game_map;

    // The keyboard names a tile rather than a point, so it needs none of the
    // projection below. It is also the only cursor a player steering with the
    // keyboard can see, so it is drawn even while the mouse sits off the board.
    // A finger names the tile it tapped: the point it left behind lands on
    // another tile as soon as the camera moves.
    let named = keyboard_cursor.0.or(inspected.0.filter(|_| coarse.0));
    if let Some(tile) = named {
        return Some(tile_center_world_position(tile, game_map.as_ref()).to_vec2());
    }

    let world_pos = LogicalPx::from_window_position(projection.pointer.0?)
        .to_world(&projection.viewport, &projection.view)?;
    let map_position = world_pos.to_map_position(game_map.as_ref())?;
    Some(tile_center_world_position(map_position.position(), game_map.as_ref()).to_vec2())
}

type HoveredUnitQueryItem<'a> = (
    &'a ProjectedUnitRenderState,
    &'a Faction,
    Option<&'a GraphicalHp>,
    Option<&'a Ammo>,
    Option<&'a Fuel>,
    Option<&'a CaptureProgress>,
);

#[derive(SystemParam)]
struct HoverInfo<'w, 's> {
    board_index: Res<'w, BoardIndex>,
    weather: Res<'w, CurrentWeather>,
    visibility: Res<'w, ViewerVisibility>,
    friendly_factions: Res<'w, FriendlyFactions>,
    terrain: Query<'w, 's, &'static ProjectedTerrainRenderState>,
    units: Query<'w, 's, HoveredUnitQueryItem<'static>>,
    transports: Query<'w, 's, &'static HasCargo>,
}

/// One unit as the readout compares it.
///
/// Every field is `Copy`, so a frame that changes nothing costs a comparison
/// instead of the strings and vector the payload needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HoveredUnitKey {
    unit: Unit,
    faction: Faction,
    health: Option<u8>,
    /// `None` where the unit has no such component to read.
    ammo: Option<u32>,
    fuel: Option<u32>,
    low_fuel: bool,
    low_ammo: bool,
    /// Points already put into taking the property under it, when it is taking
    /// one.
    capture: Option<u8>,
}

/// The tile under the mouse, as the readout compares it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HoveredTileKey {
    position: Pos,
    terrain: GraphicalTerrain,
    terrain_sprite_index: u16,
    unit: Option<HoveredUnitKey>,
}

/// What the presentation was last told, in comparable form.
///
/// The cargo of the hovered unit lives beside the tile rather than inside it so
/// that its buffer survives from one frame to the next, which is what keeps the
/// per-frame read free of allocation.
#[derive(Debug, Default, PartialEq, Eq)]
struct HoverKey {
    /// `None` when the pointer is not over the board.
    tile: Option<HoveredTileKey>,
    cargo: Vec<HoveredUnitKey>,
}

/// The tile a finger is reading.
///
/// A finger cannot hover, so the readout follows what the player last pointed
/// at: a tap holds a tile until the next tap, and a drag reads the tile under
/// the finger the whole way, which is how the destination of a move can be read
/// before the finger lifts. A mouse needs none of this and keeps its cursor.
#[derive(Resource, Debug, Default)]
struct InspectedTile(Option<Pos>);

/// Where on the canvas a finger panning the board stands, until the camera has
/// moved the board for this frame's drag.
///
/// A drag is located on the view from before the camera follows it, which is
/// a frame's travel behind the board: read there, the tile under a finger
/// that holds the board still under it would flicker across every border the
/// finger passes. It is read once the camera has moved instead, and stays the
/// tile the finger grabbed unless the board stops following the finger, as
/// it does past the map's edge.
#[derive(Resource, Debug, Default)]
struct PanningFinger(Option<Vec2>);

/// Point a finger's readout at a tile the board chose, such as a transport
/// picked up again after a drop, rather than at the tile last tapped.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct InspectTile(pub Pos);

/// Follow the finger, for the readout only. This commits nothing.
///
/// It runs once the drag has an owner. A drag the camera owns moves the board
/// under the finger later in the frame, so its tile is left to
/// [`read_tile_under_panning_finger`]; any other drag, a unit's route among
/// them, reads the tile it reports. So does a release with no move in its
/// frame: the drag moves the board no further, and a glide that sets off in
/// that frame would carry another tile under the finger that let go. A brush
/// gives its drag back to the camera as the drag ends, so a last move in the
/// release's frame is read the camera's way; the camera has not moved the
/// board under a brush, so the tile comes out the same.
fn track_inspected_tile(
    mut gestures: MessageReader<PointerGesture>,
    mut chosen: MessageReader<InspectTile>,
    owner: Res<DragOwner>,
    projection: BoardProjection<'_>,
    mut inspected: ResMut<InspectedTile>,
    mut panning: ResMut<PanningFinger>,
) {
    if let Some(InspectTile(tile)) = chosen.read().last() {
        inspected.0 = Some(*tile);
        panning.0 = None;
    }
    let mut moved = false;
    for gesture in gestures.read() {
        if !gesture.coarse {
            continue;
        }
        match gesture.kind {
            PointerGestureKind::DragMove | PointerGestureKind::DragEnd
                if *owner == DragOwner::Camera
                    && (moved || gesture.kind == PointerGestureKind::DragMove) =>
            {
                moved = true;
                // Off the board, the readout holds, as below. The point was
                // located on the view the camera has not moved yet, so it
                // goes back onto the canvas through that same view.
                if let Some(point) = gesture.board {
                    panning.0 = Some(
                        projection
                            .view
                            .world_to_viewport(&projection.viewport, point.world()),
                    );
                } else if let Some(at) = panning.0.as_mut() {
                    // An earlier move in this frame left a point to read. The
                    // camera follows this move too, so the finger now stands
                    // this move's travel past that point.
                    *at += gesture.delta;
                }
            }
            PointerGestureKind::Tap
            | PointerGestureKind::DragStart
            | PointerGestureKind::DragMove
            | PointerGestureKind::DragEnd => {
                // A pointer off the board reports no tile. The tile it last
                // stood on is still the last thing the player asked about, so
                // the readout holds there rather than emptying.
                if let Some(tile) = gesture.tile() {
                    inspected.0 = Some(tile);
                    panning.0 = None;
                }
            }
            PointerGestureKind::DragCancel => {}
        }
    }
}

/// Read the tile under a finger panning the board, now the camera has moved
/// the board for this frame (see [`PanningFinger`]).
fn read_tile_under_panning_finger(
    projection: BoardProjection<'_>,
    mut panning: ResMut<PanningFinger>,
    mut inspected: ResMut<InspectedTile>,
) {
    let Some(viewport) = panning.0.take() else {
        return;
    };
    if let Some(tile) = projection.tile_at(viewport) {
        inspected.0 = Some(tile);
    }
}

#[derive(Resource, Debug, Default)]
struct HoveredTileState {
    /// What the presentation was last told.
    current: HoverKey,
    /// This frame's read, swapped in when it differs from `current`.
    scratch: HoverKey,
}

fn unit_key(
    state: &ProjectedUnitRenderState,
    health: Option<&GraphicalHp>,
    ammo: Option<&Ammo>,
    fuel: Option<&Fuel>,
    capture: Option<&CaptureProgress>,
) -> HoveredUnitKey {
    HoveredUnitKey {
        capture: capture.map(|progress| progress.value()),
        unit: state.unit,
        faction: state.faction,
        health: health
            .and_then(|hp| hp.visible())
            .map(awbrn_types::VisualHp::get),
        ammo: ammo.map(Ammo::value),
        fuel: fuel.map(Fuel::value),
        // The board's own reading, so the Warn figure and the corner mark
        // cannot disagree.
        low_fuel: state.overlays.low_fuel,
        low_ammo: state.overlays.low_ammo,
    }
}

fn cargo_details(key: HoveredUnitKey) -> HoveredCargoUnit {
    HoveredCargoUnit {
        unit: key.unit.0,
        name: key.unit.0.name().to_string(),
        faction_code: key.faction.0.country_code().to_string(),
        health: key.health,
        ammo: key.ammo,
        max_ammo: key.unit.0.max_ammo(),
        fuel: key.fuel,
        max_fuel: key.unit.0.max_fuel(),
    }
}

/// Read one tile into `key`, reusing its cargo buffer.
fn read_hovered_tile(info: &HoverInfo<'_, '_>, position: Option<Pos>, key: &mut HoverKey) {
    key.tile = None;
    key.cargo.clear();

    let Some(position) = position else {
        return;
    };
    let Ok(terrain_entity) = info.board_index.terrain_entity(position) else {
        return;
    };
    let Ok(terrain) = info.terrain.get(terrain_entity) else {
        return;
    };
    let terrain = terrain.0;

    let unit = info
        .board_index
        .unit_entity(position)
        .ok()
        .flatten()
        .and_then(|unit_entity| {
            let (state, actual_faction, health, ammo, fuel, capture) =
                info.units.get(unit_entity).ok()?;
            if !state.visible {
                return None;
            }

            // Ammunition, fuel and health of a unit the viewer can see are all
            // part of their observation, whoever owns it. Cargo is the one part
            // fog withholds from an enemy transport, per `spec/semantics/fog.md`.
            let disclose_cargo = !info.visibility.fog_active()
                || info.friendly_factions.0.contains(&actual_faction.0);
            if disclose_cargo {
                let carried = info
                    .transports
                    .get(unit_entity)
                    .into_iter()
                    .flat_map(HasCargo::iter);
                for cargo_entity in carried {
                    // A carried unit captures nothing; it is not on the ground.
                    if let Ok((state, _, health, ammo, fuel, _)) = info.units.get(cargo_entity) {
                        key.cargo.push(unit_key(state, health, ammo, fuel, None));
                    }
                }
            }

            Some(unit_key(state, health, ammo, fuel, capture))
        });

    key.tile = Some(HoveredTileKey {
        position,
        terrain,
        terrain_sprite_index: awbrn_content::spritesheet_index(info.weather.weather(), terrain)
            .index(),
        unit,
    });
}

fn hover_payload(key: &HoverKey) -> Option<HoveredTile> {
    let tile = key.tile?;
    let terrain = tile.terrain.as_terrain();

    Some(HoveredTile {
        x: tile.position.x,
        y: tile.position.y,
        terrain_name: terrain.type_name().to_string(),
        terrain_owner: terrain.owner().map(|faction| faction.name().to_string()),
        terrain_sprite_index: tile.terrain_sprite_index,
        defense_stars: tile.terrain.defense_stars(),
        // What the property still owes, rather than what has been paid into it.
        // A capture is finished by the number that reaches zero.
        capture_remaining: tile
            .unit
            .and_then(|unit| unit.capture)
            .map(|progress| CaptureProgress::REQUIRED.saturating_sub(progress)),
        unit: tile.unit.map(|unit| HoveredUnit {
            unit: unit.unit.0,
            name: unit.unit.0.name().to_string(),
            faction_code: unit.faction.0.country_code().to_string(),
            health: unit.health,
            ammo: unit.ammo,
            max_ammo: unit.unit.0.max_ammo(),
            ammo_display: AmmoDisplay::for_unit(unit.unit.0),
            fuel: unit.fuel,
            max_fuel: unit.unit.0.max_fuel(),
            low_fuel: unit.low_fuel,
            low_ammo: unit.low_ammo,
            loaded_units: key.cargo.iter().copied().map(cargo_details).collect(),
        }),
    })
}

/// Report the tile under the mouse when its visible information changes.
fn emit_tile_hover_changed(
    cursor: BoardCursor<'_>,
    info: HoverInfo<'_, '_>,
    coarse: Res<PointerIsCoarse>,
    inspected: Res<InspectedTile>,
    mut hovered: ResMut<HoveredTileState>,
    sink: If<Res<EventSink<TileHoverChanged>>>,
) {
    // A touch session has no cursor to read, and the one it reports is wherever
    // the last finger happened to leave it.
    let position = if coarse.0 && !cursor.keyboard_steers() {
        inspected.0
    } else {
        cursor.tile()
    };

    // The scratch buffer is written every frame and nothing observes this
    // resource, so its change flag would report a change that is not one.
    let hovered = hovered.bypass_change_detection();
    read_hovered_tile(&info, position, &mut hovered.scratch);

    if hovered.scratch == hovered.current {
        return;
    }

    std::mem::swap(&mut hovered.current, &mut hovered.scratch);
    sink.emit(TileHoverChanged {
        tile: hover_payload(&hovered.current),
    });
}

/// Turning a point on the screen into a point on the board.
///
/// These resources travel together everywhere this is needed, so they travel
/// as one parameter.
#[derive(SystemParam)]
pub(crate) struct BoardProjection<'w> {
    viewport: Res<'w, Viewport>,
    view: Res<'w, ViewTransform>,
    pointer: Res<'w, PointerPosition>,
    game_map: Res<'w, GameMap>,
}

impl BoardProjection<'_> {
    /// Where a viewport point lands in the world, when it is over the surface.
    pub(crate) fn world_at(&self, viewport: Vec2) -> Option<Vec2> {
        if !self.viewport.contains(viewport) {
            return None;
        }

        LogicalPx::from_window_position(viewport)
            .to_world(&self.viewport, &self.view)
            .map(|world| world.to_vec2())
    }

    /// The tile under a viewport position, when that position is over the board.
    pub(crate) fn tile_at(&self, viewport: Vec2) -> Option<Pos> {
        self.board_at(viewport).map(BoardPoint::tile)
    }

    /// Where a viewport position lands on the board, when it is over it.
    pub(crate) fn board_at(&self, viewport: Vec2) -> Option<BoardPoint> {
        let world = self.world_at(viewport)?;
        let tile = crate::core::coords::WorldPos::from_bevy(world)
            .to_map_position(self.game_map.as_ref())?
            .position();
        Some(BoardPoint { tile, world })
    }

    /// Where the middle of a tile sits on the canvas, in the same logical
    /// pixels a pointer event reports.
    ///
    /// This is `tile_at` run backwards, and it is what lets a menu open beside
    /// the tile it is about rather than beside the press that opened it.
    pub(crate) fn tile_viewport(&self, tile: Pos) -> Option<Vec2> {
        if self.viewport.is_empty() {
            return None;
        }
        let world = tile_center_world_position(tile, self.game_map.as_ref()).to_vec2();
        Some(self.view.world_to_viewport(&self.viewport, world))
    }

    /// The tile under the mouse cursor, when there is one over the board.
    pub(crate) fn pointer_tile(&self) -> Option<Pos> {
        self.tile_at(self.pointer.0?)
    }
}

/// The one tile the board is pointing at, from the two cursors that can name it.
///
/// The keyboard's answer is kept apart from the projection because a system that
/// moves the cursor must hold it mutably, and a system that only reads where the
/// board is pointing must not stop it.
#[derive(SystemParam)]
pub(crate) struct BoardCursor<'w> {
    projection: BoardProjection<'w>,
    keyboard: Res<'w, KeyboardCursor>,
}

impl BoardCursor<'_> {
    /// The tile the player is pointing at, by whichever cursor is steering.
    pub(crate) fn tile(&self) -> Option<Pos> {
        self.keyboard.0.or_else(|| self.projection.pointer_tile())
    }

    /// Whether the keyboard, rather than a pointer, holds the cursor.
    pub(crate) fn keyboard_steers(&self) -> bool {
        self.keyboard.0.is_some()
    }
}

/// Turn raw pointer events into gestures, for mouse and touch alike.
///
/// Both pointers commit on release and both must travel further than
/// [`GESTURE_MOVE_THRESHOLD`] before a press becomes a drag, so neither can
/// commit something the player was only reaching for.
#[allow(clippy::too_many_arguments)]
pub(crate) fn recognize_pointer_gestures(
    projection: BoardProjection<'_>,
    mut button_reader: MessageReader<MouseButtonInput>,
    mut cursor_reader: MessageReader<PointerMoved>,
    mut touch_reader: MessageReader<TouchInput>,
    mut state: ResMut<PointerState>,
    mut coarse: ResMut<PointerIsCoarse>,
    mut gestures: MessageWriter<PointerGesture>,
    mut past_map: MessageWriter<TapPastMap>,
    time: Option<Res<Time>>,
    motion: Option<Res<CameraMotion>>,
) {
    let pointer = projection.pointer.0;
    let catchable = motion.is_some_and(|motion| motion.is_catchable());
    let locate = |viewport: Vec2| projection.board_at(viewport);
    let now = time.map(|time| time.elapsed()).unwrap_or_default();
    // The time since the last frame counts toward a press's rest while it has
    // not begun to drag, before this frame's movement is read.
    if let Some(active) = state.primary.as_mut().filter(|active| !active.dragging) {
        active.rested += now.saturating_sub(active.seen_at).min(REST_PER_FRAME);
        active.seen_at = now;
    }

    let press = |state: &mut PointerState,
                 gestures: &mut MessageWriter<PointerGesture>,
                 id: PointerId,
                 viewport: Vec2,
                 coarse: bool| {
        // A second contact is a pinch beginning. Whatever the first was doing
        // is abandoned rather than completed, so a two-finger zoom can never
        // leave a move behind it.
        if let Some(active) = state.primary.as_mut() {
            if !active.abandoned {
                active.abandoned = true;
                if active.dragging {
                    gestures.write(PointerGesture {
                        kind: PointerGestureKind::DragCancel,
                        delta: Vec2::ZERO,
                        board: None,
                        coarse: active.coarse,
                    });
                }
            }
            return;
        }

        // A press stops the glide it lands on, which the camera does once
        // this frame's presses reach it. While the board still visibly
        // glides, that is all the press does; in the glide's last crawl it
        // acts as on a still board.
        let catching = catchable;
        state.caught = catching;
        state.primary = Some(ActivePointer {
            id,
            start_viewport: viewport,
            start: locate(viewport),
            viewport,
            dragging: false,
            abandoned: false,
            coarse,
            rested: Duration::ZERO,
            seen_at: now,
            catching,
        });
    };

    let travel = |state: &mut PointerState,
                  gestures: &mut MessageWriter<PointerGesture>,
                  id: PointerId,
                  viewport: Vec2| {
        let Some(active) = state.primary.as_mut() else {
            return;
        };
        if active.id != id || active.abandoned {
            return;
        }

        let delta = viewport - active.viewport;
        active.viewport = viewport;
        if !active.dragging {
            if active.start_viewport.distance(viewport) <= GESTURE_MOVE_THRESHOLD {
                return;
            }
            active.dragging = true;
            state.drag_rest = active.rested;
            gestures.write(PointerGesture {
                kind: PointerGestureKind::DragStart,
                delta: viewport - active.start_viewport,
                board: active.start,
                coarse: active.coarse,
            });
        }

        gestures.write(PointerGesture {
            kind: PointerGestureKind::DragMove,
            delta,
            board: locate(viewport),
            coarse: active.coarse,
        });
    };

    let release = |state: &mut PointerState,
                   gestures: &mut MessageWriter<PointerGesture>,
                   past_map: &mut MessageWriter<TapPastMap>,
                   id: PointerId,
                   viewport: Option<Vec2>,
                   cancelled: bool| {
        let Some(active) = state.primary else {
            return;
        };
        if active.id != id {
            return;
        }
        state.primary = None;

        let viewport = viewport.unwrap_or(active.viewport);
        let traveled =
            active.dragging || active.start_viewport.distance(viewport) > GESTURE_MOVE_THRESHOLD;

        if active.abandoned || cancelled {
            if active.dragging {
                gestures.write(PointerGesture {
                    kind: PointerGestureKind::DragCancel,
                    delta: Vec2::ZERO,
                    board: None,
                    coarse: active.coarse,
                });
            }
            return;
        }
        // The finger that stopped a glide and lifted where it landed has
        // done what it came to do.
        if active.catching && !traveled {
            return;
        }

        let board = locate(viewport);
        gestures.write(PointerGesture {
            kind: if traveled {
                PointerGestureKind::DragEnd
            } else {
                PointerGestureKind::Tap
            },
            delta: Vec2::ZERO,
            board,
            coarse: active.coarse,
        });
        if !traveled
            && board.is_none()
            && let Some(world) = projection.world_at(viewport)
        {
            past_map.write(TapPastMap {
                world,
                coarse: active.coarse,
            });
        }
    };

    for event in button_reader.read() {
        if event.button != MouseButton::Left {
            continue;
        }
        match event.state {
            ButtonState::Pressed => {
                let Some(viewport) = pointer else {
                    continue;
                };
                press(&mut state, &mut gestures, PointerId::Mouse, viewport, false);
            }
            ButtonState::Released => release(
                &mut state,
                &mut gestures,
                &mut past_map,
                PointerId::Mouse,
                pointer,
                false,
            ),
        }
    }

    for cursor in cursor_reader.read() {
        travel(&mut state, &mut gestures, PointerId::Mouse, cursor.position);
    }

    for touch in touch_reader.read() {
        match touch.phase {
            TouchPhase::Started => {
                if !coarse.0 {
                    coarse.0 = true;
                }
                press(
                    &mut state,
                    &mut gestures,
                    PointerId::Touch(touch.id),
                    touch.position,
                    true,
                )
            }
            TouchPhase::Moved => travel(
                &mut state,
                &mut gestures,
                PointerId::Touch(touch.id),
                touch.position,
            ),
            TouchPhase::Ended => release(
                &mut state,
                &mut gestures,
                &mut past_map,
                PointerId::Touch(touch.id),
                Some(touch.position),
                false,
            ),
            TouchPhase::Canceled => release(
                &mut state,
                &mut gestures,
                &mut past_map,
                PointerId::Touch(touch.id),
                None,
                true,
            ),
        }
    }
}

/// Replay mode still speaks in clicks, and a tap is what a click was.
pub(crate) fn emit_tile_clicked_from_taps(
    mut gestures: MessageReader<PointerGesture>,
    mut click_writer: MessageWriter<TileClicked>,
) {
    for gesture in gestures.read() {
        if gesture.kind != PointerGestureKind::Tap {
            continue;
        }
        if let Some(position) = gesture.tile() {
            click_writer.write(TileClicked { position });
        }
    }
}

pub(crate) fn handle_tile_clicks(
    board_index: Res<BoardIndex>,
    tiles: Query<&TerrainTile>,
    mut commands: Commands,
    selected: Query<Entity, With<SelectedTile>>,
    mut click_reader: MessageReader<TileClicked>,
) {
    let Some(TileClicked { position }) = click_reader.read().last().copied() else {
        return;
    };

    for entity in selected.iter() {
        commands.entity(entity).remove::<SelectedTile>();
    }

    let Ok(terrain_entity) = board_index.terrain_entity(position) else {
        return;
    };
    let Ok(tile) = tiles.get(terrain_entity) else {
        return;
    };

    commands.entity(terrain_entity).insert(SelectedTile);
    info!("Selected terrain at {:?}: {:?}", position, tile.terrain);
}

pub(crate) fn on_tile_selected(
    trigger: On<Insert<SelectedTile>>,
    tiles: Query<(&MapPosition, &TerrainTile)>,
    sink: If<Res<EventSink<TileSelected>>>,
) {
    let Ok((map_pos, tile)) = tiles.get(trigger.event_target()) else {
        return;
    };
    let pos = map_pos.position();
    sink.emit(TileSelected {
        x: pos.x,
        y: pos.y,
        terrain_type: format!("{:?}", tile.terrain),
    });
}

#[derive(Debug)]
pub struct InputPlugin;

impl Plugin for InputPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<PointerIsCoarse>();
        // A press, its drag and the tile it reads are the board's, as is the
        // keyboard's cursor: the next board starts with none.
        app.init_board_resource::<PointerState>()
            .init_board_resource::<KeyboardCursor>()
            .init_board_resource::<DragOwner>()
            .init_board_resource::<HoveredTileState>()
            .init_board_resource::<InspectedTile>()
            .init_board_resource::<PanningFinger>();
        app.add_message::<TileClicked>();
        app.add_message::<PointerGesture>();
        app.add_message::<TapPastMap>();
        app.add_message::<InspectTile>();
        app.add_message::<ReturnToTouchFloor>();
        app.add_observer(on_tile_selected);
        // In the frame's order (see `crate::core::frame`).
        app.configure_sets(
            Update,
            (
                PointerSet::Recognize,
                PointerSet::Claim,
                PointerSet::Consume,
            )
                .run_if(in_state(crate::core::AppState::InGame)),
        );
        app.add_systems(
            Update,
            (
                release_keyboard_cursor_to_pointer,
                recognize_pointer_gestures,
            )
                .chain()
                .in_set(PointerSet::Recognize),
        );
        // Once the play machine has claimed the drag or left it to the camera,
        // and before either acts on it.
        app.add_systems(
            Update,
            track_inspected_tile
                .after(PointerSet::Claim)
                .before(PointerSet::Consume)
                .run_if(in_state(crate::core::AppState::InGame)),
        );
        // The tile under a panning finger is read first, as the cursor and
        // the readout show it.
        app.add_systems(
            Update,
            (
                read_tile_under_panning_finger,
                (
                    update_tile_cursor,
                    emit_tile_hover_changed.after(ClientProjectionSet::DerivePresentation),
                ),
            )
                .chain()
                .in_set(PointerSet::Present)
                .run_if(in_state(crate::core::AppState::InGame)),
        );
        app.add_systems(
            Update,
            (emit_tile_clicked_from_taps, handle_tile_clicks)
                .chain()
                .in_set(PointerSet::Consume)
                .in_set(crate::core::frame::ModeSystems::Replay)
                // A tap is answered before the beats step.
                .before(crate::modes::replay::beats::run_action_beats),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::coords::position_to_world_translation;
    use crate::projection::ProjectedUnitOverlayFlags;
    use awbrn_bevy::world::{CarriedBy, Hiding};
    use awbrn_map::Dimensions;
    use awbrn_types::PlayerFaction;
    use bevy::ecs::system::RunSystemOnce;

    fn hover_app() -> App {
        let mut app = App::new();
        app.insert_resource(BoardIndex::new(Dimensions::new(2, 1)));
        app.init_resource::<GameMap>();
        app.init_resource::<CurrentWeather>();
        app.init_resource::<ViewerVisibility>();
        app.init_resource::<FriendlyFactions>();
        app.init_resource::<KeyboardCursor>();
        app.init_resource::<Viewport>();
        app.init_resource::<ViewTransform>();
        app.init_resource::<PointerPosition>();

        for x in 0..2 {
            let position = Pos::new(x, 0);
            let terrain = app
                .world_mut()
                .spawn(ProjectedTerrainRenderState(GraphicalTerrain::Plain))
                .id();
            app.world_mut()
                .resource_mut::<BoardIndex>()
                .set_terrain(position, terrain)
                .unwrap();
        }

        app
    }

    /// A unit the viewer can see, placed on the board at `position`.
    fn spawn_unit(
        app: &mut App,
        position: Pos,
        unit: awbrn_types::Unit,
        faction: PlayerFaction,
    ) -> Entity {
        let entity = spawn_carried_unit(app, unit, faction);
        app.world_mut()
            .resource_mut::<BoardIndex>()
            .set_unit(position, entity)
            .unwrap();
        entity
    }

    /// A unit off the board, which is what a carried unit is.
    fn spawn_carried_unit(
        app: &mut App,
        unit: awbrn_types::Unit,
        faction: PlayerFaction,
    ) -> Entity {
        app.world_mut()
            .spawn((
                ProjectedUnitRenderState {
                    unit: Unit(unit),
                    faction: Faction(faction),
                    visible: true,
                    active: true,
                    overlays: ProjectedUnitOverlayFlags::default(),
                },
                Faction(faction),
                GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(70)),
                Ammo(4),
                Fuel(50),
            ))
            .id()
    }

    /// The mouse takes the cursor back the moment it moves.
    ///
    /// Without this a player who steered with the keyboard and then reached for
    /// the mouse would be moving a cursor the board was not reading.
    #[test]
    fn a_moving_pointer_takes_the_cursor_back_from_the_keyboard() {
        let mut app = App::new();
        app.add_message::<PointerMoved>();
        app.add_message::<TouchInput>();
        app.insert_resource(KeyboardCursor(Some(Pos::new(1, 1))));
        app.add_systems(Update, release_keyboard_cursor_to_pointer);

        app.update();
        assert_eq!(
            app.world().resource::<KeyboardCursor>().0,
            Some(Pos::new(1, 1)),
            "a still pointer takes nothing"
        );

        app.world_mut().write_message(PointerMoved {
            position: Vec2::new(10.0, 10.0),
        });
        app.update();
        assert_eq!(app.world().resource::<KeyboardCursor>().0, None);
    }

    /// A finger's cursor stays on the tile it tapped. The point the finger
    /// left behind names another tile once the camera eases.
    #[test]
    fn a_touch_cursor_stays_on_the_tapped_tile() {
        let mut app = App::new();
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            Dimensions::new(3, 2),
            GraphicalTerrain::Plain,
        ));
        app.insert_resource(game_map)
            .init_resource::<KeyboardCursor>()
            .insert_resource(PointerIsCoarse(true))
            .insert_resource(InspectedTile(Some(Pos::new(2, 1))))
            .insert_resource(Viewport::from_physical(1280, 720, 1.0))
            .init_resource::<ViewTransform>()
            .insert_resource(PointerPosition(Some(Vec2::new(1.0, 1.0))))
            .add_systems(Update, update_tile_cursor);
        let cursor = app
            .world_mut()
            .spawn((Transform::default(), Visibility::Hidden, TileCursor))
            .id();

        app.update();

        let expected = position_to_world_translation(
            &TILE_CORE_SPRITE_SIZE,
            Pos::new(2, 1),
            app.world().resource::<GameMap>(),
        );
        let entity = app.world().entity(cursor);
        assert_eq!(entity.get::<Visibility>(), Some(&Visibility::Visible));
        assert_eq!(
            entity.get::<Transform>().unwrap().translation.truncate(),
            expected.truncate()
        );
    }

    /// A cursor that stays put must not read as moved to change detection.
    #[test]
    fn an_idle_cursor_is_not_marked_changed() {
        #[derive(Resource, Default, Debug, PartialEq)]
        struct CursorWrites {
            transform: usize,
            visibility: usize,
        }

        let mut app = App::new();
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            Dimensions::new(3, 2),
            GraphicalTerrain::Plain,
        ));
        app.insert_resource(game_map)
            .init_resource::<KeyboardCursor>()
            .init_resource::<PointerIsCoarse>()
            .init_resource::<InspectedTile>()
            .init_resource::<CursorWrites>()
            .insert_resource(Viewport::from_physical(1280, 720, 1.0))
            .init_resource::<ViewTransform>()
            .insert_resource(PointerPosition(Some(Vec2::new(640.0, 360.0))))
            .add_systems(
                Update,
                (
                    update_tile_cursor,
                    |changed: Query<Ref<Transform>, With<TileCursor>>,
                     visibility: Query<Ref<Visibility>, With<TileCursor>>,
                     mut writes: ResMut<CursorWrites>| {
                        writes.transform += changed.iter().filter(|t| t.is_changed()).count();
                        writes.visibility += visibility.iter().filter(|v| v.is_changed()).count();
                    },
                )
                    .chain(),
            );
        let cursor = app
            .world_mut()
            .spawn((Transform::default(), Visibility::Hidden, TileCursor))
            .id();

        app.update();
        assert_eq!(
            app.world().get::<Visibility>(cursor),
            Some(&Visibility::Visible)
        );
        let writes = |transform, visibility| CursorWrites {
            transform,
            visibility,
        };
        assert_eq!(*app.world().resource::<CursorWrites>(), writes(1, 1));
        app.update();
        assert_eq!(*app.world().resource::<CursorWrites>(), writes(1, 1));

        // Tile (2, 1) is centered on world (16, -16), 32 px right of and
        // below the middle of the canvas at 2x.
        app.insert_resource(PointerPosition(Some(Vec2::new(672.0, 392.0))));
        app.update();
        assert_eq!(
            app.world()
                .get::<Transform>(cursor)
                .unwrap()
                .translation
                .truncate(),
            Vec2::new(16.0, -16.0)
        );
        assert_eq!(*app.world().resource::<CursorWrites>(), writes(2, 1));
    }

    /// What the readout would report for `position`, without a camera.
    fn hover_at(app: &mut App, position: Pos) -> Option<HoveredTile> {
        app.world_mut()
            .run_system_once_with(
                |In(position): In<Pos>, info: HoverInfo| {
                    let mut key = HoverKey::default();
                    read_hovered_tile(&info, Some(position), &mut key);
                    hover_payload(&key)
                },
                position,
            )
            .unwrap()
    }

    #[test]
    fn unchanged_coarse_hover_emits_only_once() {
        let mut app = hover_app();
        app.init_resource::<PointerIsCoarse>()
            .init_resource::<InspectedTile>()
            .init_resource::<HoveredTileState>()
            .add_systems(Update, emit_tile_hover_changed);
        app.world_mut().resource_mut::<PointerIsCoarse>().0 = true;
        app.world_mut().resource_mut::<InspectedTile>().0 = Some(Pos::new(0, 0));

        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = std::sync::Arc::clone(&events);
        app.insert_resource(EventSink::<TileHoverChanged>::new(move |event| {
            recorded.lock().unwrap().push(event);
        }));

        app.update();
        let first = {
            let mut events = events.lock().unwrap();
            assert_eq!(events.len(), 1);
            events.pop().unwrap()
        };
        assert_eq!(first.tile.unwrap().x, 0);

        app.update();
        assert!(events.lock().unwrap().is_empty());
    }

    #[test]
    fn a_visible_enemy_discloses_its_ammunition_and_fuel_but_not_its_cargo() {
        let mut app = hover_app();
        app.world_mut()
            .resource_mut::<ViewerVisibility>()
            .reset(true, awbrn_map::Dimensions::new(2, 1));
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let transport = spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Apc,
            PlayerFaction::BlueMoon,
        );
        let cargo = spawn_carried_unit(
            &mut app,
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
        );
        app.world_mut()
            .entity_mut(cargo)
            .insert(CarriedBy(transport));

        let unit = hover_at(&mut app, Pos::new(0, 0)).unwrap().unit.unwrap();

        assert_eq!(unit.ammo, Some(4));
        assert_eq!(unit.fuel, Some(50));
        assert_eq!(unit.health, Some(7));
        assert!(unit.loaded_units.is_empty(), "fog withholds enemy cargo");
    }

    #[test]
    fn cargo_is_reported_in_the_order_it_was_loaded() {
        let mut app = hover_app();

        let transport = spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Lander,
            PlayerFaction::OrangeStar,
        );
        let mut loaded = Vec::new();
        for carried in [awbrn_types::Unit::Mech, awbrn_types::Unit::Infantry] {
            let entity = spawn_carried_unit(&mut app, carried, PlayerFaction::OrangeStar);
            app.world_mut()
                .entity_mut(entity)
                .insert(CarriedBy(transport));
            loaded.push(entity);
        }
        // Put the two carried units in separate archetypes, so a readout that
        // scans the world instead of asking the transport reports them in the
        // order the archetypes happen to sit in rather than the order they
        // were loaded in.
        app.world_mut().entity_mut(loaded[0]).insert(Hiding);

        let unit = hover_at(&mut app, Pos::new(0, 0)).unwrap().unit.unwrap();

        let names: Vec<_> = unit
            .loaded_units
            .iter()
            .map(|cargo| cargo.name.as_str())
            .collect();
        assert_eq!(names, ["Mech", "Infantry"]);
    }

    /// The readout's Warn figures follow the board's own reading of the
    /// quarter mark, so the figure and the corner mark agree.
    #[test]
    fn a_hovered_unit_carries_the_boards_low_fuel_and_ammo() {
        let mut app = hover_app();
        let unit = spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Mech,
            PlayerFaction::OrangeStar,
        );
        let hovered = hover_at(&mut app, Pos::new(0, 0)).unwrap().unit.unwrap();
        assert!(!hovered.low_fuel && !hovered.low_ammo);

        app.world_mut()
            .get_mut::<ProjectedUnitRenderState>(unit)
            .unwrap()
            .overlays = ProjectedUnitOverlayFlags {
            low_fuel: true,
            low_ammo: true,
            ..default()
        };
        let hovered = hover_at(&mut app, Pos::new(0, 0)).unwrap().unit.unwrap();
        assert!(hovered.low_fuel && hovered.low_ammo);
    }

    #[test]
    fn a_weapon_that_never_runs_out_is_not_reported_as_a_count() {
        let mut app = hover_app();
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
        );

        let unit = hover_at(&mut app, Pos::new(0, 0)).unwrap().unit.unwrap();

        assert_eq!(unit.ammo_display, AmmoDisplay::Unlimited);
        assert_eq!(
            AmmoDisplay::for_unit(awbrn_types::Unit::Apc),
            AmmoDisplay::None
        );
        assert_eq!(
            AmmoDisplay::for_unit(awbrn_types::Unit::Tank),
            AmmoDisplay::Counted
        );
    }

    #[test]
    fn mouse_release_outside_the_window_clears_the_active_pointer() {
        let mut app = App::new();
        app.init_resource::<GameMap>()
            .init_resource::<PointerState>()
            .init_resource::<PointerIsCoarse>()
            .add_message::<MouseButtonInput>()
            .add_message::<PointerMoved>()
            .add_message::<TouchInput>()
            .add_message::<PointerGesture>()
            .add_message::<TapPastMap>()
            .insert_resource(Viewport::from_physical(400, 300, 1.0))
            .init_resource::<ViewTransform>()
            .insert_resource(PointerPosition(Some(Vec2::new(100.0, 100.0))))
            .add_systems(Update, recognize_pointer_gestures);

        app.world_mut()
            .resource_mut::<Messages<MouseButtonInput>>()
            .write(MouseButtonInput {
                button: MouseButton::Left,
                state: ButtonState::Pressed,
                window: Entity::PLACEHOLDER,
            });
        app.update();
        assert!(app.world().resource::<PointerState>().primary.is_some());

        app.world_mut().resource_mut::<PointerPosition>().0 = None;
        app.world_mut()
            .resource_mut::<Messages<MouseButtonInput>>()
            .write(MouseButtonInput {
                button: MouseButton::Left,
                state: ButtonState::Released,
                window: Entity::PLACEHOLDER,
            });
        app.update();

        assert!(app.world().resource::<PointerState>().primary.is_none());
    }

    #[test]
    fn the_board_projection_maps_canvas_points_and_tiles_both_ways() {
        let mut world = World::new();
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            Dimensions::new(3, 2),
            GraphicalTerrain::Plain,
        ));
        world.insert_resource(game_map);
        world.insert_resource(Viewport::from_physical(400, 300, 1.0));
        world.insert_resource(ViewTransform {
            center: Vec2::new(16.0, -8.0),
            scale: 2.0,
        });
        let project = |world: &mut World, pointer: Option<Vec2>| {
            world.insert_resource(PointerPosition(pointer));
            world
                .run_system_once(|projection: BoardProjection| {
                    (
                        projection.world_at(Vec2::new(220.0, 140.0)),
                        projection.world_at(Vec2::new(401.0, 150.0)),
                        projection.tile_viewport(Pos::new(2, 1)),
                        projection.pointer_tile(),
                    )
                })
                .unwrap()
        };

        // Tile (2, 1) of a 3x2 board is centered on world (16, -16), 8 units
        // below the view's center at (16, -8): 16 px below the middle at 2x.
        let (world_at, past_the_edge, tile_viewport, pointer_tile) =
            project(&mut world, Some(Vec2::new(200.0, 166.0)));
        assert_eq!(world_at, Some(Vec2::new(26.0, -3.0)));
        assert_eq!(past_the_edge, None);
        assert_eq!(tile_viewport, Some(Vec2::new(200.0, 166.0)));
        assert_eq!(pointer_tile, Some(Pos::new(2, 1)));

        // (0, 0) is inside an empty canvas, so to_world must refuse it.
        world.insert_resource(Viewport::default());
        let (world_at, _, tile_viewport, pointer_tile) = project(&mut world, Some(Vec2::ZERO));
        assert_eq!((world_at, tile_viewport, pointer_tile), (None, None, None));
    }

    /// A 40x40 board of plains with the input, camera and whole map plugins,
    /// at a phone's scale with its middle in view, that has seen a finger.
    fn panning_app() -> (App, std::sync::Arc<std::sync::Mutex<Vec<TileHoverChanged>>>) {
        let dimensions = Dimensions::new(40, 40);
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            dimensions,
            GraphicalTerrain::Plain,
        ));
        let middle = tile_center_world_position(Pos::new(20, 20), &game_map).to_vec2();

        let mut app = App::new();
        app.add_plugins(bevy::state::app::StatesPlugin)
            .insert_state(crate::core::AppState::InGame);
        crate::core::frame::configure_frame(&mut app);
        crate::core::board_scope::configure_board_phases(&mut app)
            .insert_resource(BoardIndex::new(dimensions))
            .insert_resource(game_map)
            .init_resource::<CurrentWeather>()
            .init_resource::<ViewerVisibility>()
            .init_resource::<FriendlyFactions>()
            .insert_resource(Viewport::from_physical(400, 300, 1.0))
            .insert_resource(ViewTransform {
                center: middle,
                scale: 3.0,
            })
            .init_resource::<PointerPosition>()
            .init_resource::<ButtonInput<KeyCode>>()
            .insert_resource(Time::<()>::default())
            .add_message::<MouseButtonInput>()
            .add_message::<PointerMoved>()
            .add_message::<TouchInput>()
            .add_message::<bevy::input::mouse::MouseWheel>()
            .add_plugins((
                InputPlugin,
                crate::features::camera::CameraPlugin,
                crate::features::whole_map::WholeMapPlugin,
            ))
            .insert_resource(PointerIsCoarse(true));
        for x in 0..40 {
            for y in 0..40 {
                let terrain = app
                    .world_mut()
                    .spawn(ProjectedTerrainRenderState(GraphicalTerrain::Plain))
                    .id();
                app.world_mut()
                    .resource_mut::<BoardIndex>()
                    .set_terrain(Pos::new(x, y), terrain)
                    .unwrap();
            }
        }
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = std::sync::Arc::clone(&events);
        app.insert_resource(EventSink::<TileHoverChanged>::new(move |event| {
            recorded.lock().unwrap().push(event);
        }));
        app.update();
        (app, events)
    }

    fn finger(app: &mut App, phase: TouchPhase, position: Vec2) {
        app.world_mut().write_message(TouchInput {
            phase,
            position,
            window: Entity::PLACEHOLDER,
            force: None,
            id: 1,
        });
        app.update();
    }

    /// A press under way, the drag's owner, the tile a finger read and the
    /// readout told of it, and the keyboard's cursor are the board's: none
    /// of them outlives it.
    #[test]
    fn what_the_pointer_held_is_forgotten_with_the_board() {
        let (mut app, _) = panning_app();
        finger(&mut app, TouchPhase::Started, Vec2::new(200.0, 150.0));
        app.world_mut().resource_mut::<InspectedTile>().0 = Some(Pos::new(2, 2));
        app.update();
        let world = app.world_mut();
        *world.resource_mut::<DragOwner>() = DragOwner::Unit;
        world.resource_mut::<KeyboardCursor>().0 = Some(Pos::new(1, 1));
        world.resource_mut::<PanningFinger>().0 = Some(Vec2::ONE);
        assert!(world.resource::<PointerState>().pressing());
        assert_ne!(
            world.resource::<HoveredTileState>().current,
            HoverKey::default()
        );

        world
            .resource_mut::<NextState<crate::core::AppState>>()
            .set(crate::core::AppState::Loading);
        app.update();

        let world = app.world();
        assert!(!world.resource::<PointerState>().pressing());
        assert_eq!(*world.resource::<DragOwner>(), DragOwner::Camera);
        assert_eq!(world.resource::<KeyboardCursor>().0, None);
        assert_eq!(world.resource::<PanningFinger>().0, None);
        assert_eq!(world.resource::<InspectedTile>().0, None);
        assert_eq!(
            world.resource::<HoveredTileState>().current,
            HoverKey::default()
        );
    }

    /// The tile under a point on the canvas, as the board draws it now.
    fn tile_under(app: &mut App, position: Vec2) -> Option<Pos> {
        app.world_mut()
            .run_system_once_with(
                |In(position): In<Vec2>, projection: BoardProjection| projection.tile_at(position),
                position,
            )
            .unwrap()
    }

    fn inspected(app: &App) -> Option<Pos> {
        app.world().resource::<InspectedTile>().0
    }

    /// A finger panning the board holds the tile it grabbed under it, so the
    /// readout stays on that tile, and says it once, however far the finger
    /// goes. Read from where the finger was before the camera followed it,
    /// the tile would be the next one along from the moment the finger
    /// crossed a border it never crossed on the board.
    #[test]
    fn a_finger_panning_the_board_reads_the_tile_it_grabbed() {
        let (mut app, events) = panning_app();
        // Two pixels short of the next column's border at 48 px a tile.
        let grabbed_at = Vec2::new(200.0, 150.0);
        let grabbed = tile_under(&mut app, grabbed_at).unwrap();
        let mut at = grabbed_at;
        while tile_under(&mut app, at + Vec2::X * 2.0) == Some(grabbed) {
            at.x += 1.0;
        }
        let grabbed_at = at;
        let center = app.world().resource::<ViewTransform>().center;

        finger(&mut app, TouchPhase::Started, grabbed_at);
        // Past the slop a tap may travel, so the drag begins at once.
        let mut at = grabbed_at + Vec2::new(10.0, 0.0);
        for step in 0..24 {
            if step > 0 {
                at += Vec2::new(6.0, 1.0);
            }
            finger(&mut app, TouchPhase::Moved, at);
            assert_eq!(inspected(&app), Some(grabbed), "finger at {at}");
            assert_eq!(tile_under(&mut app, at), Some(grabbed), "finger at {at}");
        }
        finger(&mut app, TouchPhase::Ended, at);
        assert_eq!(inspected(&app), Some(grabbed));

        // The board did follow the finger.
        let moved = app.world().resource::<ViewTransform>().center - center;
        assert!(moved.x < -40.0, "the view moved by {moved}");
        let said: Vec<_> = events
            .lock()
            .unwrap()
            .iter()
            .map(|event| event.tile.as_ref().map(|tile| Pos::new(tile.x, tile.y)))
            .collect();
        assert_eq!(said, vec![Some(grabbed)]);
    }

    /// Past the map's edge the board stops following the finger all the way,
    /// and the readout reads the tile the finger has come to, said in the
    /// frame it comes to it.
    #[test]
    fn a_finger_pulling_the_board_past_its_edge_reads_the_tile_under_it() {
        let (mut app, events) = panning_app();
        let said = || {
            let events = events.lock().unwrap();
            let last = events.last()?.tile.as_ref()?;
            Some(Pos::new(last.x, last.y))
        };
        // The map's left edge just out of view.
        let near_edge = {
            let game_map = app.world().resource::<GameMap>();
            tile_center_world_position(Pos::new(5, 20), game_map).to_vec2()
        };
        app.world_mut().resource_mut::<ViewTransform>().center = near_edge;
        app.update();
        let start = Vec2::new(40.0, 150.0);
        finger(&mut app, TouchPhase::Started, start);
        let mut at = start;
        let mut tiles = std::collections::BTreeSet::new();
        // Far enough to bring the left edge in and pull it on past.
        for _ in 0..30 {
            at.x += 10.0;
            finger(&mut app, TouchPhase::Moved, at);
            let under = tile_under(&mut app, at);
            if under.is_some() {
                assert_eq!(inspected(&app), under, "finger at {at}");
                assert_eq!(said(), under, "said with the finger at {at}");
            }
            tiles.extend(inspected(&app));
        }
        assert!(tiles.len() > 1, "the finger stayed on {tiles:?}");
    }

    /// Two moves can reach one frame. When the last lies past the map's edge
    /// on the board as it stood before the camera followed them, the board
    /// still follows both, and the readout keeps the tile the finger grabbed,
    /// not the tile under where the first move stood.
    #[test]
    fn a_frame_whose_last_move_is_off_the_board_reads_the_tile_grabbed() {
        let (mut app, _) = panning_app();
        // The map's left edge in view, in the slack a view may rest in.
        let near_edge = {
            let game_map = app.world().resource::<GameMap>();
            tile_center_world_position(Pos::new(3, 20), game_map).to_vec2()
        };
        app.world_mut().resource_mut::<ViewTransform>().center = near_edge;
        app.update();
        let grabbed_at = Vec2::new(56.0, 150.0);
        let (on, off) = (Vec2::new(40.0, 150.0), Vec2::new(8.0, 150.0));
        let grabbed = tile_under(&mut app, grabbed_at);
        assert_eq!(grabbed.map(|tile| tile.x), Some(0));
        assert_eq!(tile_under(&mut app, on), grabbed);
        assert_eq!(tile_under(&mut app, off), None);

        finger(&mut app, TouchPhase::Started, grabbed_at);
        for position in [on, off] {
            app.world_mut().write_message(TouchInput {
                phase: TouchPhase::Moved,
                position,
                window: Entity::PLACEHOLDER,
                force: None,
                id: 1,
            });
        }
        app.update();
        assert_eq!(tile_under(&mut app, off), grabbed, "the board followed");
        assert_eq!(inspected(&app), grabbed);
    }

    /// A unit's route follows the finger across the board, and the readout
    /// reads each tile the finger comes to, as the route does: the tile the
    /// drag reports, located on the board as it stood when the finger moved.
    /// The view moves a tile under each move here, as nothing in a unit drag
    /// does today, so a readout taken from where the finger stands once the
    /// board has moved would be a tile off.
    #[test]
    fn a_unit_drag_reads_the_tile_the_drag_reports() {
        let (mut app, events) = panning_app();
        app.add_systems(
            Update,
            (|mut gestures: MessageReader<PointerGesture>, mut owner: ResMut<DragOwner>| {
                if gestures
                    .read()
                    .any(|gesture| gesture.kind == PointerGestureKind::DragStart)
                {
                    *owner = DragOwner::Unit;
                }
            })
            .in_set(PointerSet::Claim),
        );
        app.add_systems(
            Update,
            (|mut gestures: MessageReader<PointerGesture>,
              owner: Res<DragOwner>,
              mut view: ResMut<ViewTransform>| {
                let moved = gestures
                    .read()
                    .any(|gesture| gesture.kind == PointerGestureKind::DragMove);
                if moved && *owner == DragOwner::Unit {
                    view.center.x += crate::core::coords::TILE_SIZE;
                }
            })
            .in_set(PointerSet::Consume)
            .before(crate::features::camera::CameraSystems::Input),
        );
        let start = Vec2::new(200.0, 150.0);
        finger(&mut app, TouchPhase::Started, start);
        let mut at = start;
        let mut said = Vec::new();
        for _ in 0..12 {
            at.x += 12.0;
            // Where the drag is located: on the board before this frame.
            let reported = tile_under(&mut app, at);
            finger(&mut app, TouchPhase::Moved, at);
            assert_ne!(tile_under(&mut app, at), reported, "the view moved");
            assert_eq!(inspected(&app), reported, "finger at {at}");
            if said.last() != Some(&reported) {
                said.push(reported);
            }
        }
        let reported = tile_under(&mut app, at);
        finger(&mut app, TouchPhase::Ended, at);
        assert_eq!(inspected(&app), reported);
        if said.last() != Some(&reported) {
            said.push(reported);
        }

        assert!(said.len() > 2, "the finger crossed {said:?}");
        let told: Vec<_> = events
            .lock()
            .unwrap()
            .iter()
            .map(|event| event.tile.as_ref().map(|tile| Pos::new(tile.x, tile.y)))
            .collect();
        assert_eq!(told, said);
    }

    /// A finger's tap on the whole map, drawn too small to commit to, jumps,
    /// and the cursor and the readout mark the tile it jumps to.
    #[test]
    fn a_tap_on_the_whole_map_reads_the_tile_it_jumps_to() {
        let (mut app, _) = panning_app();
        app.insert_resource(crate::features::ReducedMotion(true));
        app.world_mut()
            .write_message(crate::features::CameraCommand::FitBoard);
        app.update();
        assert!(
            app.world()
                .resource::<crate::features::whole_map::WholeMap>()
                .is_open()
        );
        assert!(
            app.world()
                .resource::<ViewTransform>()
                .is_below_touch_floor()
        );
        let at = Vec2::new(150.0, 150.0);
        let tapped = tile_under(&mut app, at);
        assert!(tapped.is_some());
        assert_eq!(inspected(&app), None);

        finger(&mut app, TouchPhase::Started, at);
        finger(&mut app, TouchPhase::Ended, at);
        assert_eq!(inspected(&app), tapped);
    }

    /// The gestures recognized, as they come.
    #[derive(Resource, Default)]
    struct Seen(Vec<PointerGestureKind>);

    fn watch_gestures(app: &mut App) {
        app.init_resource::<Seen>().add_systems(
            Update,
            (|mut gestures: MessageReader<PointerGesture>, mut seen: ResMut<Seen>| {
                seen.0.extend(gestures.read().map(|gesture| gesture.kind));
            })
            .after(PointerSet::Recognize),
        );
    }

    fn seen(app: &mut App) -> Vec<PointerGestureKind> {
        std::mem::take(&mut app.world_mut().resource_mut::<Seen>().0)
    }

    /// A finger `id` doing `phase` at `position`, `secs` after the last frame.
    fn finger_after(app: &mut App, secs: f32, id: u64, phase: TouchPhase, position: Vec2) {
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_secs_f32(secs));
        app.world_mut().write_message(TouchInput {
            phase,
            position,
            window: Entity::PLACEHOLDER,
            force: None,
            id,
        });
        app.update();
    }

    fn frame_after(app: &mut App, secs: f32) {
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_secs_f32(secs));
        app.update();
    }

    fn gliding(app: &App) -> bool {
        app.world().resource::<CameraMotion>().is_gliding()
    }

    /// A finger flicked left from `from` at 1800 px a second, and let go.
    fn flick(app: &mut App, from: Vec2) {
        let frame = 1.0 / 120.0;
        finger_after(app, frame, 1, TouchPhase::Started, from);
        let mut at = from;
        for _ in 0..12 {
            at.x -= 15.0;
            finger_after(app, frame, 1, TouchPhase::Moved, at);
        }
        finger_after(app, frame, 1, TouchPhase::Ended, at);
    }

    /// The board glides on after a flick with the readout where the finger
    /// left it, telling the page nothing new; a finger put down to stop it
    /// stops it and does nothing else, and the next tap is a tap again.
    #[test]
    fn a_glide_reads_no_new_tile_and_the_finger_that_stops_it_taps_nothing() {
        let (mut app, events) = panning_app();
        watch_gestures(&mut app);
        flick(&mut app, Vec2::new(300.0, 150.0));
        assert!(gliding(&app));
        let read = inspected(&app);
        assert!(read.is_some());
        let told = events.lock().unwrap().len();
        seen(&mut app);

        let start = app.world().resource::<ViewTransform>().center;
        for _ in 0..10 {
            frame_after(&mut app, 1.0 / 60.0);
            assert_eq!(inspected(&app), read);
        }
        assert!(gliding(&app));
        assert!(app.world().resource::<ViewTransform>().center.x > start.x + 20.0);
        assert_eq!(
            events.lock().unwrap().len(),
            told,
            "the glide told the page"
        );

        // The finger that stops it, on a tile of its own.
        let stop = Vec2::new(100.0, 100.0);
        finger_after(&mut app, 1.0 / 60.0, 2, TouchPhase::Started, stop);
        assert!(!gliding(&app));
        let stopped = app.world().resource::<ViewTransform>().center;
        let pointer = app.world().resource::<PointerState>();
        assert!(pointer.caught_a_glide());
        assert_eq!(pointer.resting(), None, "a rest picks nothing up");
        frame_after(&mut app, 1.0);
        finger_after(&mut app, 1.0 / 60.0, 2, TouchPhase::Ended, stop);
        assert_eq!(seen(&mut app), Vec::new(), "no tap");
        assert_eq!(inspected(&app), read);
        assert_eq!(app.world().resource::<ViewTransform>().center, stopped);

        // The board at rest, a tap is a tap.
        finger_after(&mut app, 1.0 / 60.0, 3, TouchPhase::Started, stop);
        assert!(!app.world().resource::<PointerState>().caught_a_glide());
        finger_after(&mut app, 1.0 / 60.0, 3, TouchPhase::Ended, stop);
        assert_eq!(seen(&mut app), vec![PointerGestureKind::Tap]);
    }

    /// A finger that stops a glide and goes on to drag pans the board.
    #[test]
    fn a_finger_that_stops_a_glide_may_drag_on() {
        let (mut app, _) = panning_app();
        watch_gestures(&mut app);
        flick(&mut app, Vec2::new(300.0, 150.0));
        frame_after(&mut app, 1.0 / 60.0);
        assert!(gliding(&app));
        seen(&mut app);

        let stop = Vec2::new(200.0, 150.0);
        finger_after(&mut app, 1.0 / 60.0, 2, TouchPhase::Started, stop);
        let stopped = app.world().resource::<ViewTransform>().center;
        finger_after(
            &mut app,
            0.2,
            2,
            TouchPhase::Moved,
            stop + Vec2::new(0.0, 30.0),
        );
        finger_after(
            &mut app,
            0.2,
            2,
            TouchPhase::Ended,
            stop + Vec2::new(0.0, 30.0),
        );
        assert_eq!(
            seen(&mut app),
            vec![
                PointerGestureKind::DragStart,
                PointerGestureKind::DragMove,
                PointerGestureKind::DragEnd
            ]
        );
        let center = app.world().resource::<ViewTransform>().center;
        assert!(center.y > stopped.y + 5.0, "{center} from {stopped}");
        // Slow: no glide.
        assert!(!gliding(&app));
    }

    /// A finger that lifts a frame after its last move sets the board
    /// gliding in the frame it lifts. The readout keeps the tile the finger
    /// lifted from, not the one that first step carries under it.
    #[test]
    fn a_flick_let_go_a_frame_late_reads_the_tile_it_lifted_from() {
        let (mut app, events) = panning_app();
        // A pixel or two short of the next column's border, which the glide
        // carries leftward under the finger.
        let mut from = Vec2::new(300.0, 150.0);
        let grabbed = tile_under(&mut app, from).unwrap();
        while tile_under(&mut app, from + Vec2::X * 2.0) == Some(grabbed) {
            from.x += 1.0;
        }
        flick(&mut app, from);
        assert!(gliding(&app));
        assert_eq!(inspected(&app), Some(grabbed));
        let said: Vec<_> = events
            .lock()
            .unwrap()
            .iter()
            .map(|event| event.tile.as_ref().map(|tile| Pos::new(tile.x, tile.y)))
            .collect();
        assert_eq!(said, vec![Some(grabbed)]);
    }

    /// When a glide at the board's view slows below the catch speed.
    fn catch_ends(app: &App) -> f32 {
        let view = *app.world().resource::<ViewTransform>();
        let glide = CameraMotion::gliding_from(view);
        (0..1000)
            .map(|ms| ms as f32 / 1000.0)
            .find(|&t| !glide.at(t).is_catchable())
            .unwrap()
    }

    /// A press where the board still visibly glides only stops it; one in
    /// the glide's last crawl stops it and taps, by finger or by mouse.
    #[test]
    fn a_press_acts_once_the_glide_has_all_but_stopped() {
        let press_at = |elapsed_from_crossing: f32, mouse: bool| {
            let (mut app, _) = panning_app();
            watch_gestures(&mut app);
            let view = *app.world().resource::<ViewTransform>();
            let elapsed = catch_ends(&app) + elapsed_from_crossing;
            app.insert_resource(CameraMotion::gliding_from(view).at(elapsed));
            let at = Vec2::new(200.0, 150.0);
            let frame = 1.0 / 120.0;
            if mouse {
                app.insert_resource(PointerIsCoarse(false));
                app.world_mut().resource_mut::<PointerPosition>().0 = Some(at);
                for state in [ButtonState::Pressed, ButtonState::Released] {
                    app.world_mut().write_message(MouseButtonInput {
                        button: MouseButton::Left,
                        state,
                        window: Entity::PLACEHOLDER,
                    });
                    frame_after(&mut app, frame);
                    assert!(!gliding(&app), "any press stops it");
                }
            } else {
                finger_after(&mut app, frame, 4, TouchPhase::Started, at);
                assert!(!gliding(&app), "any press stops it");
                finger_after(&mut app, frame, 4, TouchPhase::Ended, at);
            }
            let caught = app.world().resource::<PointerState>().caught_a_glide();
            (caught, seen(&mut app))
        };
        for mouse in [false, true] {
            assert_eq!(press_at(-0.02, mouse), (true, Vec::new()), "mouse: {mouse}");
            assert_eq!(
                press_at(0.02, mouse),
                (false, vec![PointerGestureKind::Tap]),
                "mouse: {mouse}"
            );
        }
    }

    /// Letting go of a pinch flings nothing, however fast the fingers went.
    #[test]
    fn a_pinch_let_go_does_not_fling() {
        let (mut app, _) = panning_app();
        let frame = 1.0 / 120.0;
        let (mut one, mut two) = (Vec2::new(300.0, 150.0), Vec2::new(300.0, 250.0));
        finger_after(&mut app, frame, 1, TouchPhase::Started, one);
        for _ in 0..4 {
            one.x -= 15.0;
            finger_after(&mut app, frame, 1, TouchPhase::Moved, one);
        }
        finger_after(&mut app, frame, 2, TouchPhase::Started, two);
        for _ in 0..8 {
            one.x -= 15.0;
            two.x -= 25.0;
            finger_after(&mut app, frame, 1, TouchPhase::Moved, one);
            finger_after(&mut app, 0.0, 2, TouchPhase::Moved, two);
        }
        finger_after(&mut app, frame, 1, TouchPhase::Ended, one);
        assert!(!gliding(&app));
        for _ in 0..4 {
            two.x -= 25.0;
            finger_after(&mut app, frame, 2, TouchPhase::Moved, two);
        }
        finger_after(&mut app, frame, 2, TouchPhase::Ended, two);
        assert!(!gliding(&app));
    }
}
