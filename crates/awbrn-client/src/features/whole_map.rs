//! The whole map the player asked for, and the outline of the view they left.
//!
//! While the whole map is open the view Back returns to is outlined on the
//! board, cut to the map's tiles: a view at the map's edge also shows a strip
//! past it, and a line around nothing there would read as a stray mark. The
//! outline is part of the board, so it moves with the camera on the way to
//! the whole map and every renderer draws it alike.
//!
//! Its lines are a whole number of device pixels: a light line two units
//! wide between dark casings a unit wide, the unit a logical pixel rounded
//! to whole device pixels: one up to a pixel ratio of 1.5, two from there to
//! 2.5. The light line is then about the board frame's two logical pixels,
//! and the band covers four logical pixels of the map at most. The light
//! line reads on dark sea and the casing on bright plains. A board drawn
//! resampled (see [`Prescale`]) puts whole texels under them instead, so the
//! lines are filtered as the terrain is.
//!
//! A finger's tap on the whole map, drawn too small to commit to, jumps: the
//! board comes up to the touch floor about the tile tapped, and the tap does
//! nothing else. A tap on the canvas past the map's edge jumps to the map's
//! nearest tile.

use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

use crate::core::coords::{
    TILE_SIZE, WorldPos, map_tile_world_size, tile_center_world_position, world_to_tile_grid,
};
use crate::core::view::{Prescale, ViewTransform, Viewport};
use crate::core::{AppState, DrawLayer, SpriteUpdate, run_sprite_update};
use crate::features::input::{
    InspectTile, PointerGesture, PointerGestureKind, PointerSet, ReturnToTouchFloor, TapPastMap,
};
use awbrn_bevy::world::GameMap;
use awbrn_map::Pos;

/// The whole map the player opened, which Back leaves: the world rectangle,
/// y up, of the view they left to open it.
///
/// The camera opens it on [`crate::features::CameraCommand::FitBoard`], and
/// closes it on Back, on an exact zoom, and once the camera heads anywhere
/// but the whole map.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct WholeMap {
    left: Option<Rect>,
    /// The asks for the whole map the camera has taken; see
    /// [`crate::features::event_bus::BoardView::whole_map_asks`].
    asks: u32,
}

impl WholeMap {
    pub(crate) fn open(&mut self, left: Rect) {
        self.left = Some(left);
    }

    pub(crate) fn close(&mut self) {
        self.left = None;
    }

    pub(crate) fn is_open(&self) -> bool {
        self.left.is_some()
    }

    /// The view the player left to open it, while it is open.
    pub(crate) fn left(&self) -> Option<Rect> {
        self.left
    }

    /// Count an ask for the whole map, which the camera has taken.
    pub(crate) fn count_ask(&mut self) {
        self.asks = self.asks.wrapping_add(1);
    }

    pub(crate) fn asks(&self) -> u32 {
        self.asks
    }

    /// The view `view` shows on `viewport`, as [`Self::open`] takes it.
    pub(crate) fn view_rect(view: &ViewTransform, viewport: &Viewport) -> Rect {
        Rect::from_center_size(view.center, viewport.size / view.scale)
    }
}

/// A piece of the outline.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct WholeMapOutline(pub OutlinePart);

/// Which of the outline's two lines a piece is part of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutlinePart {
    /// The dark line either side of the light one.
    Casing,
    /// The light line.
    Line,
}

impl OutlinePart {
    /// Its four sides' places in [`outline_pieces`].
    fn slots(self) -> std::ops::Range<usize> {
        match self {
            Self::Casing => 0..4,
            Self::Line => 4..PIECES,
        }
    }

    fn color(self) -> Color {
        match self {
            Self::Casing => CASING_COLOR,
            Self::Line => LINE_COLOR,
        }
    }
}

/// Above the units, their marks and the course arrow; below the marks of an
/// action, the strike marks and the cursor, which are what the player is
/// doing now.
const OUTLINE_Z: f32 = DrawLayer::STRIKE_MARK as f32 - 0.5;
/// How far over its casing the light line sits.
const LINE_OVER_CASING_Z: f32 = 0.0005;

const CASING_COLOR: Color = Color::srgb_u8(0x0a, 0x11, 0x28);
const LINE_COLOR: Color = Color::WHITE;

/// How far off a grid line an edge may be and still be taken as on it.
const GRID_SLOP: f32 = 1e-3;

/// The four casing sides, then the four sides of the light line.
const PIECES: usize = 8;

#[derive(Debug)]
pub(crate) struct WholeMapPlugin;

impl Plugin for WholeMapPlugin {
    fn build(&self, app: &mut App) {
        run_sprite_update(app)
            .init_resource::<WholeMap>()
            .add_message::<TapPastMap>()
            .add_systems(OnExit(AppState::InGame), close_whole_map)
            .add_systems(Update, jump_from_the_whole_map.in_set(PointerSet::Claim))
            .add_systems(
                Update,
                keep_outline_pieces.after(crate::features::camera::CameraSystems::Settle),
            )
            // Once the frame's view is settled, in time for Bevy to draw the
            // outline as the draw list does.
            .add_systems(SpriteUpdate, place_whole_map_outline);
    }
}

/// A new board has no view to go back to.
fn close_whole_map(mut whole_map: ResMut<WholeMap>) {
    whole_map.close();
}

/// Whether a finger on the board now jumps from the whole map rather than
/// acting on the tile under it: while the whole map is open and drawn too
/// small to commit to.
#[derive(SystemParam)]
pub(crate) struct WholeMapJump<'w> {
    whole_map: Option<Res<'w, WholeMap>>,
    view: Res<'w, ViewTransform>,
}

impl WholeMapJump<'_> {
    /// Whether a press, by a finger when `coarse`, is a jump.
    pub(crate) fn takes(&self, coarse: bool) -> bool {
        coarse
            && self.whole_map.as_ref().is_some_and(|map| map.is_open())
            && self.view.is_below_touch_floor()
    }
}

/// Tap to jump: a finger's tap on the whole map, while it is drawn too small
/// to commit to, brings the board up to the touch floor about the tile
/// tapped, as Back's other way out of the whole map.
///
/// It is taken before any mode acts on it: the tap stays in the frame, as a
/// tap off the board, so no mode selects or commands anything with it, nor
/// paints in the editor. The tile cursor and the tile's readout follow the
/// finger after this, so the tile taken is sent to them, and they mark the
/// tile jumped to. A mouse's click acts on its tile as ever, and a finger
/// resting long on a unit does not pick it up (see `pick_up_on_rest`).
///
/// A phone's whole map is narrower than its canvas, so a band of the canvas
/// lies above and below it, and a tap there jumps to the nearest tile of the
/// map, as the nearest place on it the finger could have meant. The band has
/// no tile for the cursor to follow the finger to, so the cursor is sent to
/// the tile jumped to: it is what the board then reads out, and says.
fn jump_from_the_whole_map(
    jump: WholeMapJump,
    game_map: Option<Res<GameMap>>,
    mut gestures: MessageMutator<PointerGesture>,
    mut past_map: MessageReader<TapPastMap>,
    mut floor: MessageWriter<ReturnToTouchFloor>,
    mut inspect: MessageWriter<InspectTile>,
) {
    for gesture in gestures.read() {
        if gesture.kind != PointerGestureKind::Tap || !jump.takes(gesture.coarse) {
            continue;
        }
        if let Some(tile) = gesture.board.take().map(|point| point.tile()) {
            floor.write(ReturnToTouchFloor { tile });
            inspect.write(InspectTile(tile));
        }
    }
    let past = past_map
        .read()
        .filter(|tap| jump.takes(tap.coarse))
        .last()
        .copied();
    if let (Some(tap), Some(game_map)) = (past, game_map)
        && let Some(tile) = nearest_tile(tap.world, &game_map)
    {
        floor.write(ReturnToTouchFloor { tile });
        inspect.write(InspectTile(tile));
    }
}

/// The tile of the map nearest `world`, which may lie past its edge.
fn nearest_tile(world: Vec2, game_map: &GameMap) -> Option<Pos> {
    let (width, height) = (game_map.width(), game_map.height());
    if width == 0 || height == 0 {
        return None;
    }
    let grid = world_to_tile_grid(WorldPos::from_bevy(world), game_map).floor();
    let x = grid.x.clamp(0.0, f32::from(width - 1));
    let y = grid.y.clamp(0.0, f32::from(height - 1));
    Some(Pos::new(x as u8, y as u8))
}

/// The pieces of the outline, as world rectangles y up with their depth, or
/// `None` when there is nothing of it to draw.
///
/// The edges and widths land on whole device pixels, or on whole texels
/// while the board is drawn resampled. The view's origin sits on one, as the
/// camera snaps it, so a whole number of them from it does too.
fn outline_pieces(
    left: Rect,
    map: Rect,
    view: &ViewTransform,
    viewport: &Viewport,
    prescale: Prescale,
) -> Option<[(Rect, f32); PIECES]> {
    let device = view.scale * viewport.scale_factor;
    if !device.is_finite() || device <= 0.0 {
        return None;
    }
    let unit_device = viewport.scale_factor.round().max(1.0);
    // World units per step of the grid, and steps per unit.
    let (step, unit) = match prescale.target(view, viewport) {
        Some(_) => (
            1.0 / prescale.0 as f32,
            (unit_device / device * prescale.0 as f32).round().max(1.0),
        ),
        None => (1.0 / device, unit_device),
    };
    // Inward, so a side cut at the map's edge stays on the map mid-zoom,
    // where the edge falls between device pixels.
    let shown = left.intersect(map);
    let min = shown.min.map(|x| (x / step - GRID_SLOP).ceil() * step);
    let max = shown.max.map(|x| (x / step + GRID_SLOP).floor() * step);
    let unit = unit * step;
    // A view too small to hold its outline has none.
    if (max - min).min_element() < unit * 8.0 {
        return None;
    }

    // Each ring's sides overlap none of each other: the top and bottom run
    // the whole way across, the left and right between them.
    let ring = |inset: f32, thickness: f32| {
        let (min, max) = (min + inset, max - inset);
        [
            Rect::new(min.x, max.y - thickness, max.x, max.y),
            Rect::new(min.x, min.y, max.x, min.y + thickness),
            Rect::new(
                min.x,
                min.y + thickness,
                min.x + thickness,
                max.y - thickness,
            ),
            Rect::new(
                max.x - thickness,
                min.y + thickness,
                max.x,
                max.y - thickness,
            ),
        ]
    };
    let casing = ring(0.0, unit * 4.0);
    let light = ring(unit, unit * 2.0);
    let mut pieces = [(Rect::default(), 0.0); PIECES];
    for (piece, rect) in pieces.iter_mut().zip(casing) {
        *piece = (rect, OUTLINE_Z);
    }
    for (piece, rect) in pieces[4..].iter_mut().zip(light) {
        *piece = (rect, OUTLINE_Z + LINE_OVER_CASING_Z);
    }
    Some(pieces)
}

/// The map's tiles in world space, y up, without the row of overhang above.
fn map_tiles_rect(game_map: &GameMap) -> Rect {
    let first = tile_center_world_position(Pos::new(0, 0), game_map).to_vec2();
    let top_left = first + Vec2::new(-TILE_SIZE, TILE_SIZE) * 0.5;
    let size = map_tile_world_size(game_map);
    Rect::from_corners(top_left, top_left + Vec2::new(size.x, -size.y))
}

/// Spawn the outline's pieces as the whole map opens, and take them away
/// once it closes.
///
/// They are spawned here, with the rest of the board's marks, and placed
/// in [`place_whole_map_outline`]: a sprite spawned as late as the frame's
/// last schedule reaches one renderer a frame after the other.
fn keep_outline_pieces(
    mut commands: Commands,
    whole_map: Res<WholeMap>,
    pieces: Query<Entity, With<WholeMapOutline>>,
) {
    if !whole_map.is_open() {
        for entity in &pieces {
            commands.entity(entity).despawn();
        }
        return;
    }
    for index in pieces.iter().count()..PIECES {
        let part = if OutlinePart::Casing.slots().contains(&index) {
            OutlinePart::Casing
        } else {
            OutlinePart::Line
        };
        commands.spawn((
            WholeMapOutline(part),
            Sprite::from_color(part.color(), Vec2::ZERO),
            Transform::default(),
            Visibility::Hidden,
        ));
    }
}

/// Size and place the outline for the camera's scale this frame, once the
/// camera has settled and the board knows whether it is drawn resampled.
/// Pieces with nothing to draw are hidden.
fn place_whole_map_outline(
    whole_map: Res<WholeMap>,
    view: Res<ViewTransform>,
    viewport: Res<Viewport>,
    prescale: Res<Prescale>,
    game_map: Option<Res<GameMap>>,
    mut pieces: Query<(
        &WholeMapOutline,
        &mut Sprite,
        &mut Transform,
        &mut Visibility,
    )>,
) {
    let wanted = match (whole_map.left, game_map.as_deref()) {
        (Some(left), Some(game_map)) if game_map.width() > 0 && game_map.height() > 0 => {
            outline_pieces(left, map_tiles_rect(game_map), &view, &viewport, *prescale)
        }
        _ => None,
    };
    let Some(wanted) = wanted else {
        for (_, _, _, mut visibility) in &mut pieces {
            visibility.set_if_neq(Visibility::Hidden);
        }
        return;
    };
    // The pieces of each part are alike, so any casing takes any side.
    let mut casing = OutlinePart::Casing.slots();
    let mut line = OutlinePart::Line.slots();
    for (piece, mut sprite, mut transform, mut visibility) in &mut pieces {
        let slots = match piece.0 {
            OutlinePart::Casing => &mut casing,
            OutlinePart::Line => &mut line,
        };
        let Some(slot) = slots.next() else {
            continue;
        };
        let (rect, z) = wanted[slot];
        let size = Some(rect.size());
        if sprite.custom_size != size {
            sprite.custom_size = size;
        }
        let translation = rect.center().extend(z);
        if transform.translation != translation {
            transform.translation = translation;
        }
        visibility.set_if_neq(Visibility::Inherited);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn viewport(ratio: f32) -> Viewport {
        Viewport {
            size: Vec2::new(800.0, 600.0),
            scale_factor: ratio,
        }
    }

    fn device_px(x: f32, view: &ViewTransform, viewport: &Viewport) -> f32 {
        x * view.scale * viewport.scale_factor
    }

    #[test]
    fn the_outline_lies_on_whole_device_pixels_inside_the_map() {
        let map = Rect::new(-160.0, -160.0, 160.0, 160.0);
        let left = Rect::new(-300.0, -50.3, 40.7, 120.2);
        for (ratio, scale, unit) in [(1.0, 1.37, 1.0), (1.25, 0.91, 1.0), (2.0, 1.13, 2.0)] {
            let view = ViewTransform {
                center: Vec2::ZERO,
                scale,
            };
            let viewport = viewport(ratio);
            let pieces = outline_pieces(left, map, &view, &viewport, Prescale(0)).unwrap();
            for (rect, _) in pieces {
                for x in [rect.min.x, rect.min.y, rect.max.x, rect.max.y] {
                    let px = device_px(x, &view, &viewport);
                    assert!((px - px.round()).abs() < 1e-3, "{px} at {ratio}");
                }
                assert!(map.contains(rect.min) && map.contains(rect.max));
            }
            // The light line, on the left side, is two units wide.
            let side = pieces[6].0;
            assert!((device_px(side.width(), &view, &viewport) - 2.0 * unit).abs() < 1e-3);
            // The casing starts at the map's left edge, or the device pixel
            // inside it.
            let inside = device_px(pieces[0].0.min.x - map.min.x, &view, &viewport);
            assert!((0.0..1.0).contains(&inside), "{inside}");
        }
    }

    #[test]
    fn a_resampled_board_puts_whole_texels_under_the_outline() {
        let map = Rect::new(-160.0, -160.0, 160.0, 160.0);
        let left = Rect::new(-50.3, -50.3, 40.7, 70.2);
        let view = ViewTransform {
            center: Vec2::ZERO,
            scale: 0.84,
        };
        let viewport = viewport(1.0);
        let prescale = Prescale::for_scale(view.scale, &viewport);
        assert_eq!(prescale, Prescale(1));
        let pieces = outline_pieces(left, map, &view, &viewport, prescale).unwrap();
        for (rect, _) in pieces {
            for x in [rect.min.x, rect.min.y, rect.max.x, rect.max.y] {
                assert_eq!(x, x.round());
            }
        }
        assert_eq!(pieces[6].0.width(), 2.0);
    }

    #[test]
    fn no_two_pieces_at_one_depth_overlap() {
        let map = Rect::new(-160.0, -160.0, 160.0, 160.0);
        let left = Rect::new(-50.0, -50.0, 40.0, 70.0);
        let view = ViewTransform {
            center: Vec2::ZERO,
            scale: 2.0,
        };
        let pieces = outline_pieces(left, map, &view, &viewport(1.0), Prescale(0)).unwrap();
        for (i, (a, za)) in pieces.iter().enumerate() {
            for (b, zb) in &pieces[i + 1..] {
                if za == zb {
                    let overlap = a.intersect(*b);
                    assert!(overlap.width() <= 0.0 || overlap.height() <= 0.0);
                }
            }
        }
    }

    #[test]
    fn a_view_off_the_map_has_no_outline() {
        let map = Rect::new(-160.0, -160.0, 160.0, 160.0);
        let left = Rect::new(200.0, 0.0, 300.0, 100.0);
        let view = ViewTransform {
            center: Vec2::ZERO,
            scale: 2.0,
        };
        assert!(outline_pieces(left, map, &view, &viewport(1.0), Prescale(0)).is_none());
    }
}
