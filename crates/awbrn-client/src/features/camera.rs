use crate::core::coords::{
    TILE_SIZE, WorldPos, map_visual_world_size, tile_center_world_position, world_to_tile_grid,
};
use crate::core::view::{
    DEFAULT_CAMERA_SCALE, PointerPosition, ViewTransform, Viewport, viewport_has_area,
};
use crate::features::event_bus::{BoardView, EventSink, MapDimensions, TileRect, TileSize};
use crate::features::input::{
    DragOwner, PointerGesture, PointerGestureKind, PointerIsCoarse, PointerSet, ReturnToTouchFloor,
};
use awbrn_bevy::world::GameMap;
use awbrn_map::Pos;
use bevy::input::{
    mouse::{MouseScrollUnit, MouseWheel},
    touch::TouchPhase,
};
use bevy::prelude::*;
use std::collections::BTreeMap;

impl ViewTransform {
    pub(crate) fn set_scale_clamped(&mut self, scale: f32, min_scale: f32) {
        self.scale = scale.clamp(min_scale, MAX_CAMERA_SCALE);
    }

    fn zoomed_in(&self) -> f32 {
        (self.scale * KEYBOARD_ZOOM_FACTOR).min(MAX_CAMERA_SCALE)
    }

    fn zoomed_out(&self) -> f32 {
        self.scale / KEYBOARD_ZOOM_FACTOR
    }

    /// Whether a tile is currently drawn too small to be committed to by touch.
    ///
    /// Zooming out past this stays allowed, because orienting on a large map
    /// needs it. What changes below the floor is what a tap may do, not whether
    /// the player may look.
    pub(crate) fn is_below_touch_floor(&self) -> bool {
        self.scale < touch_floor_scale()
    }
}

/// The scale at which a tile reaches [`TOUCH_FLOOR_TILE_PX`].
pub fn touch_floor_scale() -> f32 {
    TOUCH_FLOOR_TILE_PX / TILE_SIZE
}

/// The smallest a tile may be drawn and still be reliably tapped, in logical
/// pixels.
///
/// Below Apple's 44pt and Material's 48dp, and deliberately so. Those minimums
/// describe a blind tap on a control the finger cannot adjust. Neither gesture
/// here is that: a drag lands anywhere and is corrected before release while
/// the route redraws, and a tap is pulled to the nearest reachable tile. The
/// floor therefore only has to protect the bare tap that selects a unit, which
/// is the cheapest and most recoverable thing a player can do. Holding a strict
/// 44 would cost about three tiles of view on a 390px phone and buy nothing the
/// interaction model does not already provide.
pub const TOUCH_FLOOR_TILE_PX: f32 = 40.0;

const KEYBOARD_ZOOM_FACTOR: f32 = 1.25;
const MAX_CAMERA_SCALE: f32 = 4.0;
/// What the canvas shows where there is no map: the ink the board sits on.
const BOARD_CLEAR_COLOR: Color = Color::srgb_u8(0x0a, 0x11, 0x28);
const MIN_CAMERA_SCALE: f32 = 0.2;
const TOUCH_WHEEL_PIXEL_ZOOM_RATE: f32 = 0.0015;
const TOUCH_WHEEL_LINE_ZOOM_RATE: f32 = 0.12;

#[derive(Debug, Clone, Copy)]
struct TouchCameraContact {
    position: Vec2,
    previous_position: Vec2,
}

#[derive(Resource, Debug, Default)]
struct TouchCameraState {
    contacts: BTreeMap<u64, TouchCameraContact>,
}

/// Bring this part of the board into view.
///
/// Selecting a unit on a phone is worth nothing if the tiles it can reach are
/// off screen, and a player should not have to pan to see the consequence of
/// the tap they just made.
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub struct FocusBoardOn {
    /// The middle of what must be visible, in world units.
    pub world: Vec2,
}

/// How far the fit scale may grow on a board smaller than its canvas.
///
/// A match keeps a small board at the opening scale. The editor lets it fill
/// the canvas, so the board a map maker draws on gets the room.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum FitCeiling {
    #[default]
    Opening,
    Maximum,
}

impl FitCeiling {
    fn scale(self) -> f32 {
        match self {
            FitCeiling::Opening => DEFAULT_CAMERA_SCALE,
            FitCeiling::Maximum => MAX_CAMERA_SCALE,
        }
    }
}

/// Where the camera is traveling to, if anywhere.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
struct CameraGoal(Option<Vec2>);

/// Whether the viewer asked for less motion (`prefers-reduced-motion`). When
/// set, every move that would slide lands at once, whether the page or the
/// board asked for it.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReducedMotion(pub bool);

/// Send the camera to `target`, sliding there when `ease` and landing this
/// frame otherwise.
fn head_for(target: Vec2, ease: bool, goal: &mut CameraGoal, view: &mut ViewTransform) {
    if ease {
        goal.0 = Some(target);
    } else {
        goal.0 = None;
        view.center = target;
    }
}

/// A request from the page to move the camera.
///
/// The page draws the board keys, the locator and the whole-map view, and
/// these are what they ask for. The camera answers in [`BoardView`].
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub enum CameraCommand {
    /// Multiply the scale by `factor`, keeping the board under `anchor` still.
    ///
    /// `anchor` is in canvas logical pixels, and the middle of the canvas when
    /// absent. The result is clamped to the fit scale and the maximum.
    ZoomBy { factor: f32, anchor: Option<Vec2> },
    /// Show the whole map, in the middle of the canvas.
    FitBoard,
    /// Zoom to exactly `scale`, centered on `tile` when one is given.
    ZoomTo { scale: f32, tile: Option<Pos> },
    /// Move the view to `tile` at the same scale, sliding there when `ease`.
    CenterOn { tile: Pos, ease: bool },
    /// Go back to the view the last [`Self::FitBoard`] or [`Self::ZoomTo`]
    /// left. Nothing happens when there is none.
    RestoreView,
}

/// The view the last jump left, so Back can return to it.
///
/// A jump is a whole-map view or an exact zoom, which the player asked for
/// from somewhere other than the board and expects to undo in one press.
/// The pose belongs to the board it was taken on: it is dropped when the app
/// leaves the game, because every new board loads through that exit.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
struct ViewToRestore(Option<ViewTransform>);

/// Requests that arrived while the viewport was empty, for the board they
/// were made on.
#[derive(Resource, Debug, Default)]
struct HeldCameraRequests {
    commands: Vec<CameraCommand>,
    focus: Option<FocusBoardOn>,
}

/// The last [`BoardView`] sent, so an unchanged view is not sent again.
///
/// Dropped with the board, like [`ViewToRestore`], so the first view of the
/// next board is always sent even when it happens to match the last one.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
struct SentBoardView(Option<BoardView>);

/// How much of the remaining distance the camera closes each second.
///
/// The board is a place, not a document: it slides to what the player asked for
/// rather than cutting, which is what keeps a phone player oriented when the
/// view moves without them having moved it.
const CAMERA_EASE_PER_SECOND: f32 = 12.0;

/// Close enough to stop; below this the movement is invisible anyway.
const CAMERA_EASE_EPSILON: f32 = 0.25;

pub(crate) fn compute_map_dimensions(game_map: &GameMap, scale: f32) -> MapDimensions {
    let map_size = map_visual_world_size(game_map);
    MapDimensions {
        width: map_size.x * scale,
        height: map_size.y * scale,
    }
}

fn map_world_size(game_map: &GameMap) -> Vec2 {
    map_visual_world_size(game_map)
}

fn minimum_camera_scale(game_map: &GameMap, viewport: &Viewport, ceiling: FitCeiling) -> f32 {
    let map_size = map_world_size(game_map);
    if map_size.x <= 0.0 || map_size.y <= 0.0 {
        return DEFAULT_CAMERA_SCALE;
    }

    let fit_scale = (viewport.width() / map_size.x).min(viewport.height() / map_size.y);
    fit_scale.clamp(MIN_CAMERA_SCALE, ceiling.scale())
}

/// The middle of the drawn map, terrain overhang included.
///
/// World space is centered on it by construction, which is also why the camera
/// opens there.
const MAP_CENTER_WORLD: Vec2 = Vec2::ZERO;

/// The world-space center of `tile`, or `None` when it is not on the map.
fn tile_center_on_map(tile: Pos, game_map: &GameMap) -> Option<Vec2> {
    (tile.x < game_map.width() && tile.y < game_map.height())
        .then(|| tile_center_world_position(tile, game_map).to_vec2())
}

/// What the camera shows of the board, or `None` before there is a map.
fn compute_board_view(
    game_map: &GameMap,
    viewport: &Viewport,
    ceiling: FitCeiling,
    camera_scale: f32,
    camera_translation: Vec2,
) -> Option<BoardView> {
    if game_map.width() == 0 || game_map.height() == 0 || camera_scale <= 0.0 {
        return None;
    }

    let world_size = viewport.size / camera_scale;
    let top_left =
        WorldPos::from_bevy(camera_translation + Vec2::new(-world_size.x, world_size.y) * 0.5);
    let origin = world_to_tile_grid(top_left, game_map);
    let size = world_size / TILE_SIZE;

    Some(BoardView {
        scale: camera_scale,
        fit_scale: minimum_camera_scale(game_map, viewport, ceiling),
        max_scale: MAX_CAMERA_SCALE,
        touch_floor_scale: touch_floor_scale(),
        view: TileRect {
            x: origin.x,
            y: origin.y,
            width: size.x,
            height: size.y,
        },
        map: TileSize {
            width: u32::from(game_map.width()),
            height: u32::from(game_map.height()),
        },
    })
}

fn viewport_delta_to_world_delta(
    viewport_delta: Vec2,
    world_units_per_viewport_pixel: f32,
) -> Vec2 {
    Vec2::new(viewport_delta.x, -viewport_delta.y) * world_units_per_viewport_pixel
}

fn device_pixel_snapped_camera_translation(
    camera_translation: Vec2,
    world_units_per_viewport_pixel: f32,
    viewport: &Viewport,
) -> Option<Vec2> {
    let scale_factor = viewport.scale_factor;
    if !scale_factor.is_finite()
        || scale_factor <= 0.0
        || !world_units_per_viewport_pixel.is_finite()
        || world_units_per_viewport_pixel <= 0.0
    {
        return None;
    }

    let physical_origin = viewport.physical_size() * 0.5;
    let physical_pixels_per_world_unit = scale_factor / world_units_per_viewport_pixel;
    let world_units_per_physical_pixel = world_units_per_viewport_pixel / scale_factor;
    let world_origin_physical = physical_origin
        + Vec2::new(
            -camera_translation.x * physical_pixels_per_world_unit,
            camera_translation.y * physical_pixels_per_world_unit,
        );
    let physical_delta = world_origin_physical.round() - world_origin_physical;

    Some(Vec2::new(
        camera_translation.x - physical_delta.x * world_units_per_physical_pixel,
        camera_translation.y + physical_delta.y * world_units_per_physical_pixel,
    ))
}

/// The snapped center, when it differs from where the view stands.
fn device_pixel_snap(view: &ViewTransform, viewport: &Viewport) -> Option<Vec2> {
    device_pixel_snapped_camera_translation(view.center, view.world_units_per_pixel(), viewport)
        .filter(|snapped| !view.center.abs_diff_eq(*snapped, 0.000_001))
}

/// Put the camera at `pose`, with the scale clamped to what this canvas allows.
fn place_camera(
    view: &mut ViewTransform,
    viewport: &Viewport,
    game_map: &GameMap,
    ceiling: FitCeiling,
    pose: ViewTransform,
) {
    view.set_scale_clamped(
        pose.scale,
        minimum_camera_scale(game_map, viewport, ceiling),
    );
    view.center = pose.center;
}

fn zoom_camera_at_viewport_position(
    view: &mut ViewTransform,
    viewport: &Viewport,
    min_scale: f32,
    viewport_position: Vec2,
    target_scale: f32,
) {
    let before = view.viewport_to_world(viewport, viewport_position);
    view.set_scale_clamped(target_scale, min_scale);
    let after = view.viewport_to_world(viewport, viewport_position);
    view.center += before - after;
}

#[allow(clippy::too_many_arguments)]
fn handle_camera_scaling(
    keyboard_input: Res<ButtonInput<KeyCode>>,
    viewport: Res<Viewport>,
    pointer: Res<PointerPosition>,
    game_map: Res<GameMap>,
    ceiling: Res<FitCeiling>,
    mut goal: ResMut<CameraGoal>,
    mut view: ResMut<ViewTransform>,
    mut wheel_reader: MessageReader<MouseWheel>,
) {
    let viewport = viewport.as_ref();

    if keyboard_input.just_pressed(KeyCode::Equal) {
        goal.0 = None;
        let target = view.zoomed_in();
        zoom_camera_at_viewport_position(
            &mut view,
            viewport,
            minimum_camera_scale(game_map.as_ref(), viewport, *ceiling),
            viewport.center(),
            target,
        );
    } else if keyboard_input.just_pressed(KeyCode::Minus) {
        goal.0 = None;
        let target = view.zoomed_out();
        zoom_camera_at_viewport_position(
            &mut view,
            viewport,
            minimum_camera_scale(game_map.as_ref(), viewport, *ceiling),
            viewport.center(),
            target,
        );
    }

    for wheel in wheel_reader.read() {
        goal.0 = None;
        let rate = match wheel.unit {
            MouseScrollUnit::Line => TOUCH_WHEEL_LINE_ZOOM_RATE,
            MouseScrollUnit::Pixel => TOUCH_WHEEL_PIXEL_ZOOM_RATE,
        };
        let target = view.scale * (-wheel.y * rate).exp();
        let anchor = pointer.0.unwrap_or_else(|| viewport.center());

        zoom_camera_at_viewport_position(
            &mut view,
            viewport,
            minimum_camera_scale(game_map.as_ref(), viewport, *ceiling),
            anchor,
            target,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_touch_camera(
    viewport: Res<Viewport>,
    game_map: Res<GameMap>,
    ceiling: Res<FitCeiling>,
    mut goal: ResMut<CameraGoal>,
    mut touch_reader: MessageReader<TouchInput>,
    mut touch_state: ResMut<TouchCameraState>,
    mut view: ResMut<ViewTransform>,
) {
    let viewport = viewport.as_ref();

    let mut changed = false;
    let mut contact_set_changed = false;
    for touch in touch_reader.read() {
        changed = true;
        match touch.phase {
            TouchPhase::Started => {
                contact_set_changed = true;
                touch_state.contacts.insert(
                    touch.id,
                    TouchCameraContact {
                        position: touch.position,
                        previous_position: touch.position,
                    },
                );
            }
            TouchPhase::Moved => {
                if let Some(contact) = touch_state.contacts.get_mut(&touch.id) {
                    contact.position = touch.position;
                }
            }
            TouchPhase::Ended | TouchPhase::Canceled => {
                contact_set_changed = true;
                touch_state.contacts.remove(&touch.id);
            }
        }
    }

    if !changed {
        return;
    }

    if contact_set_changed {
        for contact in touch_state.contacts.values_mut() {
            contact.previous_position = contact.position;
        }
        return;
    }

    // A single contact is a gesture, not a camera movement. It may turn out to
    // be a unit being dragged, and only the play machine knows that, so
    // one-finger panning happens in `pan_camera_on_unclaimed_drag` after the
    // claim has been made. Two contacts are always a pinch, once there is a
    // view to pinch.
    if touch_state.contacts.len() == 2 && !viewport.is_empty() {
        let contacts = touch_state.contacts.values().copied().collect::<Vec<_>>();
        let previous_centroid =
            (contacts[0].previous_position + contacts[1].previous_position) * 0.5;
        let current_centroid = (contacts[0].position + contacts[1].position) * 0.5;
        let previous_distance = contacts[0]
            .previous_position
            .distance(contacts[1].previous_position);
        let current_distance = contacts[0].position.distance(contacts[1].position);

        if previous_distance > 0.0 && current_distance > 0.0 {
            goal.0 = None;
            let target = view.scale * current_distance / previous_distance;
            let before = view.viewport_to_world(viewport, previous_centroid);

            let min_scale = minimum_camera_scale(game_map.as_ref(), viewport, *ceiling);
            view.set_scale_clamped(target, min_scale);

            let after = view.viewport_to_world(viewport, current_centroid);
            view.center += before - after;
        }
    }

    for contact in touch_state.contacts.values_mut() {
        contact.previous_position = contact.position;
    }
}

/// Pan on any drag the play machine did not claim for a unit.
///
/// This is the whole of pointer panning, for mouse and finger alike. The left
/// button used to pan and commit a tile at the same time, because the click
/// fired on press while the pan ran on the same button; a drag now commits
/// nothing, and a tap is the only thing that does.
fn pan_camera_on_unclaimed_drag(
    owner: Res<DragOwner>,
    mut goal: ResMut<CameraGoal>,
    mut gestures: MessageReader<PointerGesture>,
    mut view: ResMut<ViewTransform>,
) {
    if *owner != DragOwner::Camera {
        gestures.clear();
        return;
    }

    for gesture in gestures.read() {
        if gesture.kind != PointerGestureKind::DragMove {
            continue;
        }
        // A player who pans has taken the wheel. Continuing to steer toward an
        // earlier goal would drag the view back out from under them.
        goal.0 = None;
        let world_delta =
            viewport_delta_to_world_delta(gesture.delta, view.world_units_per_pixel());
        view.center -= world_delta;
    }
}

/// Bring the board up to the touch floor the first time a finger arrives.
///
/// The default zoom is chosen for a mouse, and on a phone it is the trap this
/// whole pass exists to remove: the zoom that lets a player see the battlefield
/// is the zoom at which they cannot reliably touch it. Nothing knows the
/// pointer is coarse until one is used, so the correction happens on the first
/// touch rather than at load.
fn apply_touch_floor_on_first_board(
    coarse: Res<PointerIsCoarse>,
    mut requests: MessageReader<ReturnToTouchFloor>,
    viewport: Res<Viewport>,
    game_map: Res<GameMap>,
    ceiling: Res<FitCeiling>,
    mut view: ResMut<ViewTransform>,
) {
    let request = requests.read().last().copied();
    if (request.is_none() && !(coarse.is_changed() && coarse.0)) || !view.is_below_touch_floor() {
        return;
    }
    let viewport = viewport.as_ref();

    // A tap that asked keeps its tile under the finger. The first touch names
    // no tile, and the board grows about its middle.
    let anchor = request
        .and_then(|request| tile_center_on_map(request.tile, game_map.as_ref()))
        .map(|world| view.world_to_viewport(viewport, world))
        .unwrap_or_else(|| viewport.center());
    zoom_camera_at_viewport_position(
        &mut view,
        viewport,
        minimum_camera_scale(game_map.as_ref(), viewport, *ceiling),
        anchor,
        touch_floor_scale(),
    );
}

/// Do what the page asked of the camera.
///
/// Every command but an eased [`CameraCommand::CenterOn`] lands this frame:
/// the page asked for a view, not a journey, and a scale that changes at once
/// with a position that slides would read as two moves.
///
/// Commands sent while the viewport is empty wait for it.
#[allow(clippy::too_many_arguments)]
fn apply_camera_commands(
    mut requests: MessageReader<CameraCommand>,
    mut held: ResMut<HeldCameraRequests>,
    viewport: Res<Viewport>,
    game_map: Res<GameMap>,
    ceiling: Res<FitCeiling>,
    reduced_motion: Res<ReducedMotion>,
    mut goal: ResMut<CameraGoal>,
    mut view_to_restore: ResMut<ViewToRestore>,
    mut view: ResMut<ViewTransform>,
) {
    held.commands.extend(requests.read().copied());
    if held.commands.is_empty() || viewport.is_empty() {
        return;
    }
    let viewport = viewport.as_ref();
    let game_map = game_map.as_ref();

    for request in std::mem::take(&mut held.commands) {
        let current = *view;
        match request {
            CameraCommand::ZoomBy { factor, anchor } => {
                if !factor.is_finite() || factor <= 0.0 {
                    continue;
                }
                goal.0 = None;
                zoom_camera_at_viewport_position(
                    &mut view,
                    viewport,
                    minimum_camera_scale(game_map, viewport, *ceiling),
                    anchor.unwrap_or_else(|| viewport.center()),
                    current.scale * factor,
                );
            }
            CameraCommand::FitBoard => {
                goal.0 = None;
                view_to_restore.0 = Some(current);
                place_camera(
                    &mut view,
                    viewport,
                    game_map,
                    *ceiling,
                    ViewTransform {
                        scale: minimum_camera_scale(game_map, viewport, *ceiling),
                        center: MAP_CENTER_WORLD,
                    },
                );
            }
            CameraCommand::ZoomTo { scale, tile } => {
                if !scale.is_finite() || scale <= 0.0 {
                    continue;
                }
                goal.0 = None;
                view_to_restore.0 = Some(current);
                match tile.and_then(|tile| tile_center_on_map(tile, game_map)) {
                    Some(center) => place_camera(
                        &mut view,
                        viewport,
                        game_map,
                        *ceiling,
                        ViewTransform { scale, center },
                    ),
                    None => zoom_camera_at_viewport_position(
                        &mut view,
                        viewport,
                        minimum_camera_scale(game_map, viewport, *ceiling),
                        viewport.center(),
                        scale,
                    ),
                }
            }
            CameraCommand::CenterOn { tile, ease } => {
                let Some(center) = tile_center_on_map(tile, game_map) else {
                    continue;
                };
                head_for(center, ease && !reduced_motion.0, &mut goal, &mut view);
            }
            CameraCommand::RestoreView => {
                let Some(pose) = view_to_restore.0.take() else {
                    continue;
                };
                goal.0 = None;
                place_camera(&mut view, viewport, game_map, *ceiling, pose);
            }
        }
    }
}

/// Keep the board from being drawn smaller than the canvas it fills.
///
/// The fit scale moves when the canvas does, so a board left at the old fit is
/// raised to the new one when the canvas grows. Zooming never goes below it.
fn keep_scale_at_or_above_fit(
    viewport: Res<Viewport>,
    game_map: Res<GameMap>,
    ceiling: Res<FitCeiling>,
    mut view: ResMut<ViewTransform>,
) {
    let viewport = viewport.as_ref();
    let fit_scale = minimum_camera_scale(game_map.as_ref(), viewport, *ceiling);
    if view.scale >= fit_scale {
        return;
    }
    zoom_camera_at_viewport_position(&mut view, viewport, fit_scale, viewport.center(), fit_scale);
}

/// The last focus request, kept until the viewport has area to frame it in.
fn accept_focus_requests(
    mut requests: MessageReader<FocusBoardOn>,
    mut held: ResMut<HeldCameraRequests>,
    reduced_motion: Res<ReducedMotion>,
    game_map: Option<Res<GameMap>>,
    viewport: Res<Viewport>,
    mut goal: ResMut<CameraGoal>,
    mut view: ResMut<ViewTransform>,
) {
    if let Some(request) = requests.read().last() {
        held.focus = Some(*request);
    }
    if viewport.is_empty() {
        return;
    }
    let Some(request) = held.focus.take() else {
        return;
    };
    let target = match game_map {
        Some(game_map) => focus_within_map(request.world, &game_map, &viewport, view.scale),
        None => request.world,
    };
    head_for(target, !reduced_motion.0, &mut goal, &mut view);
}

/// Where the camera may center to show `world` without looking past the map.
///
/// On an axis the whole map fits, the map stays in the middle: framing a
/// selection there would only slide the board off its own frame. On a cropped
/// axis the view stops at the map's edge.
fn focus_within_map(world: Vec2, game_map: &GameMap, viewport: &Viewport, scale: f32) -> Vec2 {
    let map_half = map_world_size(game_map) * 0.5;
    let view_half = viewport.size * 0.5 / scale.max(f32::EPSILON);
    let reach = (map_half - view_half).max(Vec2::ZERO);
    MAP_CENTER_WORLD + (world - MAP_CENTER_WORLD).clamp(-reach, reach)
}

/// Slide toward whatever was last asked for, frame by frame.
fn ease_camera_toward_goal(
    time: Res<Time>,
    mut goal: ResMut<CameraGoal>,
    mut view: ResMut<ViewTransform>,
) {
    let Some(target) = goal.0 else {
        return;
    };

    let current = view.center;
    if current.distance(target) <= CAMERA_EASE_EPSILON {
        view.center = target;
        goal.0 = None;
        return;
    }

    let step = 1.0 - (-CAMERA_EASE_PER_SECOND * time.delta_secs()).exp();
    view.center = current.lerp(target, step.clamp(0.0, 1.0));
}

fn snap_camera_to_device_pixels(viewport: Res<Viewport>, mut view: ResMut<ViewTransform>) {
    if let Some(snapped) = device_pixel_snap(&view, &viewport) {
        view.center = snapped;
    }
}

/// Tell the page what the camera shows, once a frame at most and only on change.
fn emit_board_view(
    viewport: Res<Viewport>,
    game_map: Res<GameMap>,
    ceiling: Res<FitCeiling>,
    view: Res<ViewTransform>,
    sink: Res<EventSink<BoardView>>,
    mut sent: ResMut<SentBoardView>,
) {
    let Some(view) = compute_board_view(
        game_map.as_ref(),
        &viewport,
        *ceiling,
        view.scale,
        view.center,
    ) else {
        return;
    };
    if sent.0 == Some(view) {
        return;
    }
    sent.0 = Some(view);
    sink.emit(view);
}

/// Forget everything that described the board being left.
fn forget_board_views(
    mut view_to_restore: ResMut<ViewToRestore>,
    mut sent: ResMut<SentBoardView>,
    mut held: ResMut<HeldCameraRequests>,
) {
    view_to_restore.0 = None;
    sent.0 = None;
    *held = HeldCameraRequests::default();
}

fn emit_map_dimensions_on_scale_change(
    game_map: Res<GameMap>,
    view: Res<ViewTransform>,
    sink: Res<EventSink<MapDimensions>>,
    mut sent_scale: Local<Option<f32>>,
) {
    if *sent_scale == Some(view.scale) {
        return;
    }
    *sent_scale = Some(view.scale);
    sink.emit(compute_map_dimensions(&game_map, view.scale));
}

/// The camera's phases in a frame, inside [`PointerSet::Consume`]. Focus asked
/// for between [`CameraSystems::Input`] and [`CameraSystems::Focus`] lands this
/// frame, and later requests the next. Whatever reads the view for this
/// frame's picture, such as a menu anchor, runs after [`CameraSystems::Settle`].
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum CameraSystems {
    /// Move the camera as the player and the page asked directly.
    Input,
    /// Take the focus requests this frame's input led to.
    Focus,
    /// Ease toward the goal and keep the view on the canvas.
    Settle,
}

#[derive(Debug)]
pub struct CameraPlugin;

impl Plugin for CameraPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<FitCeiling>()
            .init_resource::<TouchCameraState>()
            .init_resource::<CameraGoal>()
            .init_resource::<ReducedMotion>()
            .init_resource::<ViewToRestore>()
            .init_resource::<SentBoardView>()
            .init_resource::<HeldCameraRequests>()
            .insert_resource(ClearColor(BOARD_CLEAR_COLOR))
            .add_message::<FocusBoardOn>()
            .add_message::<CameraCommand>()
            .configure_sets(
                Update,
                (
                    CameraSystems::Input,
                    CameraSystems::Focus,
                    CameraSystems::Settle,
                )
                    .chain()
                    .in_set(PointerSet::Consume),
            )
            .add_systems(
                Update,
                (
                    // Touch bookkeeping and requests run without a viewport,
                    // so nothing they read expires while it is empty.
                    (
                        apply_touch_floor_on_first_board.run_if(
                            in_state(crate::core::AppState::InGame).and_then(viewport_has_area),
                        ),
                        handle_touch_camera,
                        // Before the zoom, so the board grabbed stays under
                        // the pointer the zoom is anchored on.
                        pan_camera_on_unclaimed_drag.run_if(viewport_has_area),
                        handle_camera_scaling.run_if(viewport_has_area),
                        apply_camera_commands,
                    )
                        .chain()
                        .in_set(CameraSystems::Input),
                    accept_focus_requests.in_set(CameraSystems::Focus),
                    (
                        keep_scale_at_or_above_fit.run_if(in_state(crate::core::AppState::InGame)),
                        ease_camera_toward_goal,
                        snap_camera_to_device_pixels,
                    )
                        .chain()
                        .run_if(viewport_has_area)
                        .in_set(CameraSystems::Settle),
                ),
            )
            .add_systems(OnExit(crate::core::AppState::InGame), forget_board_views)
            .add_systems(
                Update,
                emit_board_view
                    .run_if(
                        in_state(crate::core::AppState::InGame)
                            .and_then(resource_exists::<EventSink<BoardView>>)
                            .and_then(viewport_has_area),
                    )
                    .after(PointerSet::Consume)
                    .after(CameraSystems::Settle),
            )
            .add_systems(
                Update,
                emit_map_dimensions_on_scale_change
                    .run_if(
                        in_state(crate::core::AppState::InGame)
                            .and_then(resource_exists::<EventSink<MapDimensions>>),
                    )
                    .after(PointerSet::Consume)
                    .after(CameraSystems::Settle),
            );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_map::AwbrnMap;
    use awbrn_types::GraphicalTerrain;
    use std::sync::{Arc, Mutex};

    fn test_map(width: u8, height: u8) -> GameMap {
        let mut game_map = GameMap::default();
        game_map.set(AwbrnMap::new(
            awbrn_map::Dimensions::new(width, height),
            GraphicalTerrain::Plain,
        ));
        game_map
    }

    fn test_viewport(width: u32, height: u32) -> Viewport {
        Viewport::from_physical(width, height, 1.0)
    }

    fn test_view(scale: f32) -> ViewTransform {
        ViewTransform {
            center: Vec2::ZERO,
            scale,
        }
    }

    fn world_origin_physical_position(
        camera_translation: Vec2,
        world_units_per_viewport_pixel: f32,
        viewport: &Viewport,
    ) -> Vec2 {
        let scale_factor = viewport.scale_factor;
        let physical = viewport.physical_size();
        Vec2::new(
            physical.x * 0.5 - camera_translation.x * scale_factor / world_units_per_viewport_pixel,
            physical.y * 0.5 + camera_translation.y * scale_factor / world_units_per_viewport_pixel,
        )
    }

    #[test]
    fn zoom_keeps_anchor_world_position_stable() {
        let game_map = test_map(40, 40);
        let viewport = test_viewport(400, 300);
        let mut view = ViewTransform {
            center: Vec2::new(10.0, 20.0),
            scale: 2.0,
        };
        let anchor = Vec2::new(120.0, 80.0);

        let before = view.viewport_to_world(&viewport, anchor);

        zoom_camera_at_viewport_position(
            &mut view,
            &viewport,
            minimum_camera_scale(&game_map, &viewport, FitCeiling::Opening),
            anchor,
            3.0,
        );

        let after = view.viewport_to_world(&viewport, anchor);

        assert!(before.abs_diff_eq(after, 0.001));
        assert!((view.scale - 3.0).abs() < 0.001);
    }

    #[test]
    fn zoom_does_not_restrict_an_offscreen_camera_position() {
        let game_map = test_map(10, 10);
        let viewport = test_viewport(400, 300);
        let mut view = ViewTransform {
            center: Vec2::new(10_000.0, -10_000.0),
            scale: 2.0,
        };

        zoom_camera_at_viewport_position(
            &mut view,
            &viewport,
            minimum_camera_scale(&game_map, &viewport, FitCeiling::Opening),
            viewport.center(),
            3.0,
        );

        assert!(
            view.center
                .abs_diff_eq(Vec2::new(10_000.0, -10_000.0), 0.001)
        );
    }

    /// The scale after one input from 2.0, with a goal in flight that the
    /// input cancels.
    fn zoom(app: &mut App, input: impl FnOnce(&mut World)) -> f32 {
        let world = app.world_mut();
        world.insert_resource(test_view(2.0));
        world.resource_mut::<CameraGoal>().0 = Some(Vec2::new(100.0, 100.0));
        world.resource_mut::<ButtonInput<KeyCode>>().reset_all();
        input(world);
        app.update();
        assert_eq!(app.world().resource::<CameraGoal>().0, None);
        app.world().resource::<ViewTransform>().scale
    }

    fn press(key: KeyCode) -> impl FnOnce(&mut World) {
        move |world| world.resource_mut::<ButtonInput<KeyCode>>().press(key)
    }

    fn wheel(y: f32) -> impl FnOnce(&mut World) {
        move |world| {
            world.write_message(MouseWheel {
                unit: MouseScrollUnit::Line,
                x: 0.0,
                y,
                window: Entity::PLACEHOLDER,
                phase: TouchPhase::Moved,
            });
        }
    }

    #[test]
    fn user_zoom_cancels_an_in_flight_camera_goal() {
        let mut app = App::new();
        app.init_resource::<ButtonInput<KeyCode>>()
            .insert_resource(test_map(40, 40))
            .init_resource::<FitCeiling>()
            .init_resource::<CameraGoal>()
            .init_resource::<PointerPosition>()
            .insert_resource(test_viewport(400, 300))
            .add_message::<MouseWheel>()
            .add_systems(Update, handle_camera_scaling);

        assert_eq!(zoom(&mut app, press(KeyCode::Equal)), 2.5);
        assert_eq!(zoom(&mut app, press(KeyCode::Minus)), 1.6);
        assert!((zoom(&mut app, wheel(1.0)) - 1.7738).abs() < 1e-4);
        assert!((zoom(&mut app, wheel(-1.0)) - 2.2550).abs() < 1e-4);
    }

    fn camera_command_app(viewport: Viewport, game_map: GameMap) -> App {
        let mut app = App::new();
        app.insert_resource(game_map)
            .init_resource::<FitCeiling>()
            .init_resource::<CameraGoal>()
            .init_resource::<ReducedMotion>()
            .init_resource::<ViewToRestore>()
            .init_resource::<HeldCameraRequests>()
            .insert_resource(viewport)
            .insert_resource(test_view(DEFAULT_CAMERA_SCALE))
            .add_message::<CameraCommand>()
            .add_systems(Update, apply_camera_commands);
        app
    }

    fn send(app: &mut App, command: CameraCommand) {
        app.world_mut().write_message(command);
        app.update();
    }

    fn camera_pose(app: &mut App) -> ViewTransform {
        *app.world().resource::<ViewTransform>()
    }

    fn camera_board_view(app: &mut App) -> BoardView {
        let pose = camera_pose(app);
        let world = app.world();
        compute_board_view(
            world.resource::<GameMap>(),
            world.resource::<Viewport>(),
            *world.resource::<FitCeiling>(),
            pose.scale,
            pose.center,
        )
        .unwrap()
    }

    #[test]
    fn board_view_reports_the_canvas_in_tiles() {
        let game_map = test_map(10, 10);
        let viewport = test_viewport(320, 160);

        let view =
            compute_board_view(&game_map, &viewport, FitCeiling::Opening, 2.0, Vec2::ZERO).unwrap();

        // The canvas spans 160 by 80 map pixels: ten tiles by five, around the
        // middle of the drawn map, which sits half a tile above the grid's
        // middle because of the overhang row.
        assert_eq!(
            view.view,
            TileRect {
                x: 0.0,
                y: 2.0,
                width: 10.0,
                height: 5.0,
            }
        );
        assert_eq!(
            view.map,
            TileSize {
                width: 10,
                height: 10
            }
        );
        assert_eq!(view.scale, 2.0);
        assert_eq!(view.max_scale, MAX_CAMERA_SCALE);
        assert_eq!(view.touch_floor_scale, touch_floor_scale());
        // 320 / 160 and 160 / 176 map pixels: the height binds.
        assert!((view.fit_scale - 160.0 / 176.0).abs() < 0.001);
    }

    #[test]
    fn board_view_moves_with_the_camera() {
        let game_map = test_map(10, 10);
        let viewport = test_viewport(320, 160);

        let view = compute_board_view(
            &game_map,
            &viewport,
            FitCeiling::Opening,
            2.0,
            Vec2::new(32.0, -16.0),
        )
        .unwrap();

        assert_eq!((view.view.x, view.view.y), (2.0, 3.0));
    }

    #[test]
    fn fit_board_shows_the_whole_map_in_the_middle() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.world_mut().resource_mut::<ViewTransform>().center = Vec2::new(120.0, -80.0);

        send(&mut app, CameraCommand::FitBoard);

        let view = camera_board_view(&mut app);
        assert_eq!(view.scale, view.fit_scale);
        assert!(camera_pose(&mut app).center.abs_diff_eq(Vec2::ZERO, 0.001));
        // The whole map, overhang row included, is inside the canvas, and the
        // axis that binds is filled exactly.
        assert!(view.view.x <= 0.0 && view.view.x + view.view.width >= 40.0);
        assert!(view.view.y >= -1.001 && view.view.y <= -0.999);
        assert!((view.view.height - 41.0).abs() < 0.001);
    }

    #[test]
    fn zoom_by_clamps_to_the_fit_scale_and_the_maximum() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));

        send(
            &mut app,
            CameraCommand::ZoomBy {
                factor: 100.0,
                anchor: None,
            },
        );
        assert_eq!(camera_pose(&mut app).scale, MAX_CAMERA_SCALE);

        send(
            &mut app,
            CameraCommand::ZoomBy {
                factor: 0.0001,
                anchor: None,
            },
        );
        let view = camera_board_view(&mut app);
        assert_eq!(view.scale, view.fit_scale);

        send(
            &mut app,
            CameraCommand::ZoomBy {
                factor: f32::NAN,
                anchor: None,
            },
        );
        assert_eq!(camera_pose(&mut app).scale, view.fit_scale);
    }

    #[test]
    fn zoom_by_keeps_the_board_under_the_anchor_still() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        let viewport = test_viewport(400, 300);
        let anchor = Vec2::new(300.0, 60.0);
        let before = camera_pose(&mut app);
        let world_before = before.viewport_to_world(&viewport, anchor);

        send(
            &mut app,
            CameraCommand::ZoomBy {
                factor: 1.25,
                anchor: Some(anchor),
            },
        );

        let after = camera_pose(&mut app);
        assert!((after.scale - 2.5).abs() < 0.001);
        let world_after = after.viewport_to_world(&viewport, anchor);
        assert!(world_before.abs_diff_eq(world_after, 0.001));
    }

    #[test]
    fn zoom_to_a_tile_then_restore_view_returns_to_the_last_view() {
        let game_map = test_map(40, 40);
        let tile_center = tile_center_on_map(Pos::new(30, 5), &game_map).unwrap();
        let mut app = camera_command_app(test_viewport(400, 300), game_map);
        send(
            &mut app,
            CameraCommand::ZoomBy {
                factor: 1.25,
                anchor: Some(Vec2::new(10.0, 10.0)),
            },
        );
        let left = camera_pose(&mut app);

        send(
            &mut app,
            CameraCommand::ZoomTo {
                scale: 3.0,
                tile: Some(Pos::new(30, 5)),
            },
        );
        let jumped = camera_pose(&mut app);
        assert_eq!(jumped.scale, 3.0);
        assert!(jumped.center.abs_diff_eq(tile_center, 0.001));

        send(&mut app, CameraCommand::RestoreView);
        assert_eq!(camera_pose(&mut app), left);

        // Back is spent: a second press has nothing to return to.
        send(&mut app, CameraCommand::FitBoard);
        send(&mut app, CameraCommand::RestoreView);
        send(&mut app, CameraCommand::RestoreView);
        assert_eq!(camera_pose(&mut app), left);
    }

    #[test]
    fn center_on_moves_at_the_same_scale_eased_or_not() {
        let game_map = test_map(40, 40);
        let tile_center = tile_center_on_map(Pos::new(3, 4), &game_map).unwrap();
        let mut app = camera_command_app(test_viewport(400, 300), game_map);

        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(3, 4),
                ease: true,
            },
        );
        assert_eq!(app.world().resource::<CameraGoal>().0, Some(tile_center));
        assert_eq!(camera_pose(&mut app).center, Vec2::ZERO);

        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(3, 4),
                ease: false,
            },
        );
        assert_eq!(app.world().resource::<CameraGoal>().0, None);
        let pose = camera_pose(&mut app);
        assert_eq!(pose.center, tile_center);
        assert_eq!(pose.scale, DEFAULT_CAMERA_SCALE);

        // A tile off the map is not a place to go.
        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(40, 0),
                ease: false,
            },
        );
        assert_eq!(camera_pose(&mut app).center, tile_center);
    }

    #[test]
    fn reduced_motion_lands_every_move_at_once() {
        let game_map = test_map(40, 40);
        let tile_center = tile_center_on_map(Pos::new(3, 4), &game_map).unwrap();
        let mut app = camera_command_app(test_viewport(400, 300), game_map);
        app.add_message::<FocusBoardOn>()
            .add_systems(Update, accept_focus_requests.before(apply_camera_commands))
            .insert_resource(ReducedMotion(true));

        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(3, 4),
                ease: true,
            },
        );
        assert_eq!(app.world().resource::<CameraGoal>().0, None);
        assert_eq!(camera_pose(&mut app).center, tile_center);

        // Framing a selection is the board's own move, not the page's, and
        // lands the same way.
        let framed = Vec2::new(-48.0, 32.0);
        app.world_mut()
            .write_message(FocusBoardOn { world: framed });
        app.update();
        assert_eq!(app.world().resource::<CameraGoal>().0, None);
        assert_eq!(camera_pose(&mut app).center, framed);

        app.insert_resource(ReducedMotion(false));
        let eased = Vec2::new(64.0, -32.0);
        app.world_mut().write_message(FocusBoardOn { world: eased });
        app.update();
        assert_eq!(app.world().resource::<CameraGoal>().0, Some(eased));
        assert_eq!(camera_pose(&mut app).center, framed);
    }

    #[test]
    fn framing_a_selection_never_looks_past_the_map() {
        // A 10x10 map is 160x176 world units with its overhang row; at 2x a
        // 400x300 canvas shows 200x150, so it fits across and is cropped down.
        let mut app = camera_command_app(test_viewport(400, 300), test_map(10, 10));
        app.add_message::<FocusBoardOn>()
            .add_systems(Update, accept_focus_requests.before(apply_camera_commands))
            .insert_resource(ReducedMotion(true));

        app.world_mut().write_message(FocusBoardOn {
            world: Vec2::new(-64.0, 80.0),
        });
        app.update();
        // Across, the map stays in the middle; down, the view stops at its top.
        assert_eq!(camera_pose(&mut app).center, Vec2::new(0.0, 13.0));
    }

    #[test]
    fn a_tap_below_the_floor_returns_to_it_with_the_tile_held_in_place() {
        let game_map = test_map(40, 40);
        let tile = Pos::new(30, 6);
        let tile_world = tile_center_on_map(tile, &game_map).unwrap();
        let viewport = test_viewport(400, 300);
        let mut app = App::new();
        app.insert_resource(game_map)
            .init_resource::<FitCeiling>()
            .init_resource::<PointerIsCoarse>()
            .insert_resource(viewport)
            .insert_resource(test_view(0.5))
            .add_message::<ReturnToTouchFloor>()
            .add_systems(Update, apply_touch_floor_on_first_board);
        let on_screen_before = test_view(0.5).world_to_viewport(&viewport, tile_world);

        app.world_mut().write_message(ReturnToTouchFloor { tile });
        app.update();

        let pose = camera_pose(&mut app);
        assert_eq!(pose.scale, touch_floor_scale());
        let on_screen_after = pose.world_to_viewport(&viewport, tile_world);
        assert!(on_screen_before.abs_diff_eq(on_screen_after, 0.001));
    }

    #[test]
    fn a_grown_canvas_raises_the_scale_to_the_new_fit() {
        // A 40×40 board draws 640×656 world units, which fits 320×328 at 0.5.
        let mut app = App::new();
        app.insert_resource(test_map(40, 40))
            .init_resource::<FitCeiling>()
            .insert_resource(test_viewport(320, 328))
            .insert_resource(test_view(0.5))
            .add_systems(Update, keep_scale_at_or_above_fit);
        app.update();
        assert_eq!(camera_pose(&mut app).scale, 0.5);

        app.insert_resource(test_viewport(640, 656));
        app.update();

        assert_eq!(camera_pose(&mut app), test_view(1.0));
    }

    /// The camera plugin as it runs in the app, over a 40×40 board.
    fn camera_plugin_app(viewport: Viewport) -> App {
        let mut app = App::new();
        app.add_plugins(bevy::state::app::StatesPlugin)
            .init_state::<crate::core::AppState>()
            .insert_resource(test_map(40, 40))
            .insert_resource(viewport)
            .init_resource::<ViewTransform>()
            .init_resource::<PointerPosition>()
            .init_resource::<DragOwner>()
            .init_resource::<PointerIsCoarse>()
            .init_resource::<ButtonInput<KeyCode>>()
            .insert_resource(Time::<()>::default())
            .add_message::<TouchInput>()
            .add_message::<MouseWheel>()
            .add_message::<PointerGesture>()
            .add_message::<ReturnToTouchFloor>()
            .add_plugins(CameraPlugin);
        app
    }

    fn touch_at(app: &mut App, id: u64, phase: TouchPhase, x: f32) {
        app.world_mut().write_message(TouchInput {
            phase,
            position: Vec2::new(x, 150.0),
            window: Entity::PLACEHOLDER,
            force: None,
            id,
        });
    }

    #[test]
    fn a_touch_that_ends_without_a_viewport_leaves_no_stale_contact() {
        let mut app = camera_plugin_app(test_viewport(400, 300));
        touch_at(&mut app, 1, TouchPhase::Started, 100.0);
        touch_at(&mut app, 2, TouchPhase::Started, 300.0);
        app.update();

        app.insert_resource(Viewport::default());
        touch_at(&mut app, 2, TouchPhase::Ended, 300.0);
        // Long enough for the message to expire.
        for _ in 0..3 {
            app.update();
        }
        app.insert_resource(test_viewport(400, 300));
        touch_at(&mut app, 3, TouchPhase::Started, 300.0);
        app.update();
        touch_at(&mut app, 3, TouchPhase::Moved, 350.0);
        app.update();

        // The fingers spread from 200 to 250 pixels apart.
        assert_eq!(camera_pose(&mut app).scale, DEFAULT_CAMERA_SCALE * 1.25);
    }

    #[test]
    fn a_command_sent_without_a_viewport_lands_when_it_returns() {
        let mut app = camera_plugin_app(Viewport::default());
        app.world_mut().write_message(CameraCommand::ZoomTo {
            scale: 3.0,
            tile: None,
        });
        for _ in 0..3 {
            app.update();
        }
        assert_eq!(camera_pose(&mut app).scale, DEFAULT_CAMERA_SCALE);

        app.insert_resource(test_viewport(400, 300));
        app.update();

        assert_eq!(camera_pose(&mut app).scale, 3.0);
    }

    #[test]
    fn requests_held_for_a_board_are_dropped_with_it() {
        use crate::core::AppState;

        let mut app = camera_plugin_app(Viewport::default());
        let go_to = |app: &mut App, state| {
            app.world_mut()
                .resource_mut::<NextState<AppState>>()
                .set(state);
            app.update();
        };
        go_to(&mut app, AppState::InGame);
        app.world_mut().write_message(CameraCommand::ZoomTo {
            scale: 3.0,
            tile: None,
        });
        app.world_mut().write_message(FocusBoardOn {
            world: Vec2::new(100.0, -50.0),
        });
        app.update();
        go_to(&mut app, AppState::Loading);

        app.insert_resource(test_viewport(400, 300));
        app.update();

        assert_eq!(camera_pose(&mut app), test_view(DEFAULT_CAMERA_SCALE));
        assert_eq!(app.world().resource::<CameraGoal>().0, None);
    }

    #[test]
    fn board_view_is_sent_once_per_change() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.init_resource::<SentBoardView>()
            .insert_resource(EventSink::<BoardView>::new(move |view| {
                sink_sent.lock().unwrap().push(view);
            }))
            .add_systems(Update, emit_board_view.after(apply_camera_commands));

        app.update();
        app.update();
        assert_eq!(sent.lock().unwrap().len(), 1);

        send(&mut app, CameraCommand::FitBoard);
        app.update();
        let sent = sent.lock().unwrap();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[1].scale, sent[1].fit_scale);
    }

    #[test]
    fn minimum_camera_scale_can_zoom_out_to_fit_large_maps() {
        let game_map = test_map(40, 40);
        let viewport = test_viewport(400, 300);

        let min_scale = minimum_camera_scale(&game_map, &viewport, FitCeiling::Opening);

        assert!(min_scale < DEFAULT_CAMERA_SCALE);
        assert!(min_scale >= MIN_CAMERA_SCALE);
    }

    #[test]
    fn a_raised_ceiling_lets_a_small_board_fill_its_canvas() {
        // Ten tiles by ten, plus the overhang row, at three times their size.
        let game_map = test_map(10, 10);
        let viewport = test_viewport(480, 528);

        assert_eq!(
            minimum_camera_scale(&game_map, &viewport, FitCeiling::Opening),
            DEFAULT_CAMERA_SCALE
        );
        assert_eq!(
            minimum_camera_scale(&game_map, &viewport, FitCeiling::Maximum),
            3.0
        );
    }

    #[test]
    fn viewport_drag_delta_converts_to_inverse_camera_motion() {
        let delta = viewport_delta_to_world_delta(Vec2::new(10.0, 12.0), 0.5);

        assert!(delta.abs_diff_eq(Vec2::new(5.0, -6.0), 0.001));
    }

    #[test]
    fn odd_physical_width_snaps_camera_to_device_pixels() {
        let viewport = Viewport::from_physical(2013, 1190, 1.25);
        let snapped = device_pixel_snapped_camera_translation(Vec2::ZERO, 0.5, &viewport).unwrap();

        assert!(snapped.abs_diff_eq(Vec2::new(-0.2, 0.0), 0.000_001));
        assert!(
            world_origin_physical_position(snapped, 0.5, &viewport)
                .abs_diff_eq(Vec2::new(1007.0, 595.0), 0.000_001)
        );
    }

    #[test]
    fn even_physical_width_keeps_aligned_camera_unchanged() {
        let viewport = Viewport::from_physical(2014, 1190, 1.25);
        let snapped = device_pixel_snapped_camera_translation(Vec2::ZERO, 0.5, &viewport).unwrap();

        assert!(snapped.abs_diff_eq(Vec2::ZERO, 0.000_001));
        assert!(
            world_origin_physical_position(snapped, 0.5, &viewport)
                .abs_diff_eq(Vec2::new(1007.0, 595.0), 0.000_001)
        );
    }

    #[test]
    fn nonzero_camera_translation_snaps_world_origin_to_integer_physical_pixels() {
        let viewport = Viewport::from_physical(2013, 1191, 1.25);
        let snapped =
            device_pixel_snapped_camera_translation(Vec2::new(3.7, -2.9), 0.5, &viewport).unwrap();
        let origin_physical = world_origin_physical_position(snapped, 0.5, &viewport);

        assert!(origin_physical.abs_diff_eq(origin_physical.round(), 0.000_001));
    }

    #[test]
    fn the_fit_scale_follows_the_axis_that_binds() {
        // 160 / 160 across against 400 / 176 down: the width binds.
        assert_eq!(
            minimum_camera_scale(
                &test_map(10, 10),
                &test_viewport(160, 400),
                FitCeiling::Opening
            ),
            1.0
        );
        // A board with no width has nothing to fit, even on a canvas one tile tall.
        assert_eq!(
            minimum_camera_scale(
                &test_map(0, 10),
                &test_viewport(400, 16),
                FitCeiling::Opening
            ),
            DEFAULT_CAMERA_SCALE
        );
    }

    #[test]
    fn a_tile_drawn_at_forty_pixels_is_on_the_touch_floor() {
        assert_eq!(touch_floor_scale(), 2.5);
        assert!(!test_view(2.5).is_below_touch_floor());
        assert!(test_view(2.49).is_below_touch_floor());
    }

    #[test]
    fn map_dimensions_are_sent_once_per_scale() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        let mut app = App::new();
        app.insert_resource(test_map(10, 10))
            .insert_resource(test_view(2.0))
            .insert_resource(EventSink::<MapDimensions>::new(move |map| {
                sink_sent.lock().unwrap().push((map.width, map.height));
            }))
            .add_systems(Update, emit_map_dimensions_on_scale_change);

        app.update();
        app.update();
        app.world_mut().resource_mut::<ViewTransform>().center = Vec2::new(30.0, -12.0);
        app.update();
        assert_eq!(sent.lock().unwrap().len(), 1, "a pan keeps the scale");
        app.world_mut().resource_mut::<ViewTransform>().scale = 0.5;
        app.update();

        // 160 by 176 world units: ten tiles across, ten down plus the overhang row.
        assert_eq!(*sent.lock().unwrap(), [(320.0, 352.0), (80.0, 88.0)]);
    }

    fn touch(id: u64, phase: TouchPhase, x: f32, y: f32) -> TouchInput {
        TouchInput {
            phase,
            position: Vec2::new(x, y),
            window: Entity::PLACEHOLDER,
            force: None,
            id,
        }
    }

    fn touches(app: &mut App, events: &[TouchInput]) {
        for event in events {
            app.world_mut().write_message(*event);
        }
        app.update();
    }

    #[test]
    fn a_pinch_zooms_about_the_fingers_and_follows_them() {
        let mut app = App::new();
        app.insert_resource(test_map(40, 40))
            .init_resource::<FitCeiling>()
            .init_resource::<TouchCameraState>()
            .insert_resource(CameraGoal(Some(Vec2::new(100.0, 100.0))))
            .insert_resource(test_viewport(400, 300))
            .insert_resource(test_view(2.0))
            .add_message::<TouchInput>()
            .add_systems(Update, handle_touch_camera);

        touches(
            &mut app,
            &[
                touch(0, TouchPhase::Started, 50.0, 100.0),
                touch(1, TouchPhase::Started, 150.0, 100.0),
            ],
        );

        // The fingers spread from 100 px apart to 150 and their middle moves
        // from (100, 100) to (125, 100). The board point that was under it,
        // (-50, 25), is under it still.
        touches(&mut app, &[touch(1, TouchPhase::Moved, 200.0, 100.0)]);
        let pose = camera_pose(&mut app);
        assert_eq!(pose.scale, 3.0);
        assert!(pose.center.abs_diff_eq(Vec2::new(-25.0, 8.3333), 0.001));
        assert_eq!(app.world().resource::<CameraGoal>().0, None);

        // Fingers that meet or part from one point zoom nothing, nor does one alone.
        touches(&mut app, &[touch(1, TouchPhase::Moved, 50.0, 100.0)]);
        touches(&mut app, &[touch(1, TouchPhase::Moved, 250.0, 100.0)]);
        touches(&mut app, &[touch(0, TouchPhase::Ended, 50.0, 100.0)]);
        touches(&mut app, &[touch(1, TouchPhase::Moved, 300.0, 200.0)]);
        assert_eq!(camera_pose(&mut app), pose);
    }

    #[test]
    fn an_unclaimed_drag_pans_the_board_with_the_pointer() {
        /// Gestures the recognizer reports in the next frame.
        #[derive(Resource, Default)]
        struct Recognized(Vec<PointerGesture>);

        let mut app = App::new();
        app.init_resource::<DragOwner>()
            .init_resource::<Recognized>()
            .insert_resource(CameraGoal(Some(Vec2::new(100.0, 100.0))))
            .insert_resource(ViewTransform {
                center: Vec2::new(10.0, 10.0),
                scale: 2.0,
            })
            .add_message::<PointerGesture>()
            .add_systems(
                Update,
                (
                    |mut recognized: ResMut<Recognized>,
                     mut gestures: MessageWriter<PointerGesture>| {
                        gestures.write_batch(recognized.0.drain(..));
                    },
                    pan_camera_on_unclaimed_drag,
                )
                    .chain(),
            );
        let drag = |kind, delta| PointerGesture {
            kind,
            delta,
            board: None,
            coarse: false,
        };
        let recognize = |app: &mut App, gestures: Vec<PointerGesture>| {
            app.world_mut().resource_mut::<Recognized>().0 = gestures;
            app.update();
        };

        // Only moves pan; a start is ignored.
        recognize(
            &mut app,
            vec![
                drag(PointerGestureKind::DragStart, Vec2::new(30.0, 30.0)),
                drag(PointerGestureKind::DragMove, Vec2::new(8.0, -4.0)),
            ],
        );
        // Eight pixels right and four up at 2x: the board moves four units
        // right and two up, so the view's center moves the other way.
        assert_eq!(camera_pose(&mut app).center, Vec2::new(6.0, 8.0));
        assert_eq!(app.world().resource::<CameraGoal>().0, None);

        app.insert_resource(DragOwner::Unit);
        recognize(
            &mut app,
            vec![drag(PointerGestureKind::DragMove, Vec2::new(8.0, -4.0))],
        );
        assert_eq!(camera_pose(&mut app).center, Vec2::new(6.0, 8.0));

        // The unit's move is still buffered when the camera gets the drag back.
        app.insert_resource(DragOwner::Camera);
        recognize(&mut app, Vec::new());
        assert_eq!(camera_pose(&mut app).center, Vec2::new(6.0, 8.0));
    }

    /// A page command and a focus request in one frame: the focus moves from
    /// the view the page asked for.
    #[test]
    fn focus_in_the_same_frame_moves_from_the_page_view() {
        let mut app = camera_plugin_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(true));
        app.world_mut().write_message(CameraCommand::ZoomTo {
            scale: 3.0,
            tile: Some(Pos::new(0, 0)),
        });
        app.world_mut().write_message(FocusBoardOn {
            world: Vec2::new(100.0, 50.0),
        });
        app.update();

        assert_eq!(
            camera_pose(&mut app),
            ViewTransform {
                center: Vec2::new(100.0, 50.0),
                scale: 3.0,
            }
        );
    }

    #[test]
    fn a_wheel_during_a_drag_keeps_the_grabbed_point_under_the_pointer() {
        let viewport = test_viewport(400, 300);
        let mut app = camera_plugin_app(viewport);
        let pointer = Vec2::new(300.0, 150.0);
        let delta = Vec2::new(40.0, 0.0);
        let grabbed = test_view(2.0).viewport_to_world(&viewport, pointer - delta);

        app.insert_resource(PointerPosition(Some(pointer)));
        app.world_mut().write_message(PointerGesture {
            kind: PointerGestureKind::DragMove,
            delta,
            board: None,
            coarse: false,
        });
        wheel(-3.0)(app.world_mut());
        app.update();

        let view = camera_pose(&mut app);
        assert!(view.scale > 2.0);
        // The device-pixel snap may move it by up to half a pixel.
        let landed = view.world_to_viewport(&viewport, grabbed);
        assert!(landed.abs_diff_eq(pointer, 0.5), "{landed} != {pointer}");
    }

    #[test]
    fn the_camera_eases_toward_its_goal_and_lands_when_close() {
        let mut time = Time::<()>::default();
        // ln 2 / 12 s is the time to close half the remaining distance.
        time.advance_by(std::time::Duration::from_secs_f32(
            std::f32::consts::LN_2 / 12.0,
        ));
        let goal = Vec2::new(100.0, -40.0);
        let mut app = App::new();
        app.insert_resource(time)
            .insert_resource(CameraGoal(Some(goal)))
            .insert_resource(test_view(2.0))
            .add_systems(Update, ease_camera_toward_goal);

        app.update();
        assert!(
            camera_pose(&mut app)
                .center
                .abs_diff_eq(Vec2::new(50.0, -20.0), 0.01)
        );
        assert_eq!(app.world().resource::<CameraGoal>().0, Some(goal));

        app.world_mut().resource_mut::<ViewTransform>().center = Vec2::new(99.9, -39.9);
        app.update();
        assert_eq!(camera_pose(&mut app).center, goal);
        assert_eq!(app.world().resource::<CameraGoal>().0, None);
    }

    #[test]
    fn the_camera_snaps_to_device_pixels_only_when_off_them() {
        #[derive(Resource, Default)]
        struct ViewChanged(bool);

        let mut app = App::new();
        app.insert_resource(Viewport::from_physical(2013, 1190, 1.25))
            .insert_resource(test_view(2.0))
            .init_resource::<ViewChanged>()
            .add_systems(
                Update,
                (
                    snap_camera_to_device_pixels,
                    |view: Res<ViewTransform>, mut changed: ResMut<ViewChanged>| {
                        changed.0 = view.is_changed();
                    },
                )
                    .chain(),
            );

        app.update();
        // An odd width puts the middle half a device pixel off, 0.2 units at
        // 1.25 device pixels per logical pixel and 2x.
        assert!(
            camera_pose(&mut app)
                .center
                .abs_diff_eq(Vec2::new(-0.2, 0.0), 0.000_001)
        );
        assert!(app.world().resource::<ViewChanged>().0);
        app.update();
        assert!(
            !app.world().resource::<ViewChanged>().0,
            "a snapped view is left alone"
        );

        let even = Viewport::from_physical(2014, 1190, 1.25);
        assert_eq!(device_pixel_snap(&test_view(2.0), &even), None);
    }
}
