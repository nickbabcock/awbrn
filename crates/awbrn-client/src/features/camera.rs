//! The board camera: what part of the map the canvas shows, and at what size.
//!
//! The art is pixel art, so the camera rests only where every map pixel
//! covers a whole number of device pixels: n device pixels per texel, which
//! at a pixel ratio of 2 makes 2.5x a resting scale and at 1 makes it not one.
//! A wheel or a pinch zooms freely while it lasts and settles on the nearest
//! such scale when it ends; the zoom keys step between them; the whole map is
//! the largest that fits. The whole map alone may rest between them, at the
//! exact fit, when the whole step would leave much of the canvas empty or no
//! whole step is left: it is then drawn resampled (see [`Prescale`]).
//!
//! With the scale whole, the world origin snapped to a device pixel puts
//! every texel edge on one, so a pan moves the board rigidly.

use crate::core::AppState;
use crate::core::board_scope::{BoardEnter, BoardExit, BoardScopeExt, KeptJump};
use crate::core::coords::{
    TILE_SIZE, WorldPos, map_visual_world_size, tile_center_world_position, world_to_tile_grid,
};
use crate::core::view::{
    DEFAULT_CAMERA_SCALE, PointerPosition, Prescale, ViewTransform, Viewport, viewport_has_area,
};
use crate::features::event_bus::{
    BoardView, EventSink, MapDimensions, TileRect, TileSize, ViewMover,
};
use crate::features::input::{
    DragOwner, PointerGesture, PointerGestureKind, PointerIsCoarse, PointerSet, ReturnToTouchFloor,
};
use crate::features::whole_map::WholeMap;
use crate::visuals::board_frame::frame_line;
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::{GameMap, Unit};
use awbrn_map::Pos;
use bevy::ecs::system::SystemState;
use bevy::input::{
    ButtonState,
    keyboard::KeyboardFocusLost,
    mouse::{MouseButtonInput, MouseScrollUnit, MouseWheel},
    touch::TouchPhase,
};
use bevy::prelude::*;
use std::collections::BTreeMap;

mod aim;
mod motion;

use aim::{Aim, Bounds, Place, ScaleAim};
pub(crate) use motion::CameraMotion;
use motion::EdgeHold;
#[cfg(test)]
use motion::Flight;

impl ViewTransform {
    /// Whether a tile is currently drawn too small to be committed to by touch.
    ///
    /// Zooming out past this stays allowed, because orienting on a large map
    /// needs it. What changes below the floor is what a tap may do, not whether
    /// the player may look.
    ///
    /// A resting scale is a whole number of device pixels per map pixel give
    /// or take [`REST_TOLERANCE`] of one, so the floor gives as much: the
    /// stop that reaches the floor at a ratio such as 0.8001 rests a hair
    /// under 2.5 and still counts.
    pub(crate) fn is_below_touch_floor(&self) -> bool {
        self.scale < touch_floor_scale() * (1.0 - REST_TOLERANCE)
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

/// The largest scale, in logical pixels per map pixel. The resting maximum is
/// the largest whole number of device pixels per map pixel within it.
const MAX_CAMERA_SCALE: f32 = 4.0;
/// What the canvas shows where there is no map: the ink the board sits on.
const BOARD_CLEAR_COLOR: Color = Color::srgb_u8(0x0c, 0x0a, 0x12);
const MIN_CAMERA_SCALE: f32 = 0.2;
const TOUCH_WHEEL_PIXEL_ZOOM_RATE: f32 = 0.0015;
const TOUCH_WHEEL_LINE_ZOOM_RATE: f32 = 0.12;

/// The least a zoom key changes the scale by, as a ratio. The keys step
/// through whole device pixels per map pixel, skipping those closer than this
/// to the last, so a press always reads as a zoom on a dense screen too.
///
/// A tenth is about the least a zoom reads as one. Up to a pixel ratio of 2
/// that is every whole step (the closest, 8 over 7, is 14%); at 3 the last
/// step under the maximum, 11, gives way to it.
const ZOOM_KEY_MIN_RATIO: f32 = 1.1;
/// How long a zoom key, the whole map, Back and a settling gesture take.
const ZOOM_EASE_SECS: f32 = 0.15;
/// How long a slide to a place on the board takes.
pub(crate) const PAN_EASE_SECS: f32 = 0.25;
/// A wheel gesture ends when no wheel event has come for this long.
const WHEEL_IDLE_SECS: f32 = 0.12;
/// A gesture that zoomed by more than this (as a log ratio, about 6%; a wheel
/// notch is 7% or more) is deliberate: it settles at least one resting scale
/// away from where it started, so one notch is never undone by the settle,
/// while a nudge of a trackpad settles back.
const GESTURE_COMMIT_LN: f32 = 0.06;
/// How close to a whole device pixel per map pixel a scale must be to rest.
const REST_TOLERANCE: f32 = 1e-3;
/// How far past the view's edge the map's edge may rest, in world units: a
/// tile, so the last row and column read as the edge without leaving the
/// view empty.
const EDGE_SLACK: f32 = TILE_SIZE;
/// How much further a drag may pull the map past [`EDGE_SLACK`] before it
/// holds, in world units. It springs back when the drag ends.
const EDGE_STRETCH: f32 = TILE_SIZE;
/// How much of a drag past the slack moves the board: the pull feels the
/// edge before it reaches the end of the stretch.
const EDGE_STRETCH_GIVE: f32 = 0.35;
/// How long a board pulled past its edge takes to spring back.
const EDGE_SPRING_SECS: f32 = 0.15;
/// How far back from its last move a finger's speed is read, in seconds: the
/// moves of its last few frames, fitted with a curve read at the newest, so
/// a flick that sped up to the end glides at the speed it ended on.
const FLING_SAMPLE_SECS: f32 = 0.08;
/// How long a finger may stand still before it lifts and still glide, in
/// seconds: about the frame or two a lift arrives after the last move, and
/// less than a finger held still to stop the board.
const FLING_STILL_SECS: f32 = 0.05;
/// The least speed a finger glides on, in logical pixels a second. Slower,
/// a careful drag stops exactly where it lets go.
const FLING_MIN_SPEED: f32 = 150.0;
/// The most speed a glide starts at, in logical pixels a second, so that a
/// strong flick crosses a few screens and never a whole map: a glide travels
/// about [`FLING_DECAY_SECS`] times its speed.
const FLING_MAX_SPEED: f32 = 4500.0;
/// How fast a glide slows: its speed falls by a factor of e every this many
/// seconds, whatever the frame rate.
const FLING_DECAY_SECS: f32 = 0.2;
/// The speed a glide comes to rest from, in logical pixels a second. A glide
/// lasts [`FLING_DECAY_SECS`] times the log of its starting speed over this:
/// a third of a second at the least speed, half a second at 300 and a second
/// at the most.
const FLING_REST_SPEED: f32 = 30.0;
/// The least speed at which a press catches a glide, in logical pixels a
/// second: a press then only stops the board. Slower, the board has all but
/// stopped to the eye, so a press stops it and does what it would anyway:
/// taps, picks up a unit, paints.
const FLING_CATCH_SPEED: f32 = 2.0 * FLING_REST_SPEED;
/// How much of each edge the whole-map view may leave out, in world units,
/// to show the map at the next whole device pixel per map pixel: a tile,
/// as much as the view may pan past an edge.
const OVERVIEW_CROP: f32 = TILE_SIZE;
/// The most of a map's width or height the whole-map view may leave out at
/// each edge, so a small map is not cropped by a tile.
const OVERVIEW_CROP_SHARE: f32 = 0.05;
/// How far, in logical pixels, a map drawn at a whole step may fall short of
/// the canvas and still be taken as reaching its edge, or past its frame's
/// room and still be taken as leaving it.
const EDGE_TOLERANCE: f32 = 1e-3;
/// How much larger than the whole-step fit the exact fit must be for the
/// whole-map view to take it: a tenth, below which the whole step already
/// fills most of the canvas and keeps every texel exact.
const OVERVIEW_SHARP_GAIN: f32 = 1.1;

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

/// Bring these tiles into view, from the tile centered at `low` to the one
/// centered at `high`, moving the board as little as that takes.
///
/// What a selection asks for. A range already in view leaves the board
/// still, so the unit stays under the finger that picked it up and a drag
/// from it carries it; one partly out of view slides just far enough in.
/// Across a range wider than the view, the board moves only as far as it
/// takes to keep the unit's own tile in view: the rest of the range is a
/// pan away, and the unit stays where the player last saw it.
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub struct FrameBoardOn {
    /// The center of the lowest, leftmost tile, in world units.
    pub low: Vec2,
    /// The center of the highest, rightmost tile.
    pub high: Vec2,
    /// The center of the unit's own tile, among them.
    pub unit: Vec2,
}

/// How much of the canvas's foot the page covers, in logical pixels.
///
/// A phone's orders stand over the foot of the board when they need the
/// room, rather than resizing it under the unit being ordered. While they
/// do, the board may rest that much further past its bottom edge, so the
/// last row can stand above them, and [`KeepClearOfCover`] is framed in the
/// part of the canvas they leave.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
pub struct BoardCover {
    pub bottom: f32,
}

impl BoardCover {
    /// The covered height in world units at `scale`, leaving at least a
    /// tile of the view uncovered.
    fn world(self, viewport: &Viewport, scale: f32) -> f32 {
        let scale = scale.max(f32::EPSILON);
        let most = (viewport.size.y / scale - TILE_SIZE).max(0.0);
        (self.bottom / scale).clamp(0.0, most)
    }
}

/// What a [`BoardCover`] must not hide: the tiles the orders are about, the
/// unit's destination and what it fires on, framed as [`FrameBoardOn`]
/// frames them, with the destination as its unit.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
pub struct KeepClearOfCover(pub Option<FrameBoardOn>);

/// How far inside the view's edge [`FrameBoardOn`] keeps its tiles.
const FRAME_MARGIN: f32 = TILE_SIZE;

/// Where the camera centers to show what `frame` asks for, from `center`,
/// with `view_half` world units shown each side of it.
fn frame_from(center: Vec2, frame: FrameBoardOn, view_half: Vec2) -> Vec2 {
    let half_tile = Vec2::splat(TILE_SIZE * 0.5);
    let room = (view_half - FRAME_MARGIN).max(Vec2::ZERO);
    let range = (
        frame.low.min(frame.high) - half_tile,
        frame.low.max(frame.high) + half_tile,
    );
    let unit = (frame.unit - half_tile, frame.unit + half_tile);
    // The least move that puts `low..high` inside the room, or its middle
    // in the middle when it is wider.
    let keep = |center: f32, low: f32, high: f32, room: f32| {
        if high - low > 2.0 * room {
            (low + high) * 0.5
        } else {
            center.clamp(high - room, low + room)
        }
    };
    let axis = |axis: usize| {
        let (low, high) = if range.1[axis] - range.0[axis] > 2.0 * room[axis] {
            unit
        } else {
            range
        };
        keep(center[axis], low[axis], high[axis], room[axis])
    };
    Vec2::new(axis(0), axis(1))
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

/// The scales the camera may come to rest at on a canvas, for a map.
///
/// Scales are in logical pixels per map pixel; `ratio` device pixels make a
/// logical one. A resting scale puts a whole number of device pixels under
/// each map pixel, or is the fit itself, which may not.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ZoomLimits {
    /// Device pixels per logical pixel.
    ratio: f32,
    /// The whole map: the largest resting scale it fits at, and the smallest
    /// scale the camera goes to.
    fit: f32,
    /// The largest resting scale.
    max: f32,
}

/// Device pixels per logical pixel, or 1 when the viewport does not say.
fn pixel_ratio(viewport: &Viewport) -> f32 {
    let ratio = viewport.scale_factor;
    if ratio.is_finite() && ratio > 0.0 {
        ratio
    } else {
        1.0
    }
}

/// `x` rounded to the nearest whole number, halves up.
fn round_half_up(x: f32) -> f32 {
    (x + 0.5).floor()
}

impl ZoomLimits {
    fn new(game_map: &GameMap, viewport: &Viewport, ceiling: FitCeiling) -> Self {
        let ratio = pixel_ratio(viewport);
        // At least the whole step that reaches the touch floor: below a ratio
        // of 0.5 no whole step up to 4x may, and a finger held under the floor
        // could never commit a tap.
        let floor_device = (touch_floor_scale() * ratio - REST_TOLERANCE).ceil();
        let max_device = (MAX_CAMERA_SCALE * ratio + REST_TOLERANCE)
            .floor()
            .max(floor_device)
            .max(1.0);
        let ceiling_device = match ceiling {
            // The opening scale at the nearest whole device pixel.
            FitCeiling::Opening => round_half_up(ceiling.scale() * ratio).max(1.0),
            FitCeiling::Maximum => max_device,
        }
        .min(max_device);

        let map_size = map_visual_world_size(game_map);
        let fits_at = |room: Vec2, size: Vec2| {
            if size.x <= 0.0 || size.y <= 0.0 {
                DEFAULT_CAMERA_SCALE
            } else {
                (room.x / size.x).min(room.y / size.y)
            }
        };
        // The whole map is shown with the board's frame around it, so it
        // fits within the canvas less the frame's line on every side.
        let framed = (viewport.size - 2.0 * frame_line(ratio)).max(Vec2::ZERO);
        let raw_device = fits_at(framed, map_size).max(MIN_CAMERA_SCALE) * ratio;
        // The tolerance takes up rounding, not the frame: a whole step it
        // reaches is kept only while the map still leaves its frame whole.
        let snapped = (raw_device + REST_TOLERANCE).floor();
        let frames = (map_size * snapped / ratio)
            .cmple(framed + EDGE_TOLERANCE)
            .all();
        let fit_device = if raw_device >= 1.0 - REST_TOLERANCE && frames {
            snapped
        } else if raw_device >= 1.0 {
            raw_device.floor()
        } else {
            raw_device
        };
        // In a match, the next whole step may show all but a strip of up
        // to a tile at each edge, which the view may pan to: a larger, sharp
        // overview is worth that strip, where a smaller or a resampled one
        // is not. Along an axis the map overruns, the frame past its edge is
        // out of view with the strip, as in any view panned to the edge. But
        // along each axis the map must either overrun the canvas or leave
        // its frame whole: a step that only shaves the frame, the map itself
        // in view, is not taken. So in a band two lines wide below each whole
        // step, this deliberately picks the exact fit, drawn resampled, over
        // the sharp cropped step: a whole frame is worth the softer texels.
        // A 27×21 map on a 433 to 435 pixel canvas at a ratio of 1 opens at
        // about 0.99x rather than 1x. A map being drawn is shown whole.
        let crop = (map_size * OVERVIEW_CROP_SHARE).min(Vec2::splat(OVERVIEW_CROP));
        let cropped_device = (fits_at(viewport.size, map_size - 2.0 * crop).max(MIN_CAMERA_SCALE)
            * ratio
            + REST_TOLERANCE)
            .floor();
        let drawn = map_size * cropped_device / ratio;
        let frames_or_overruns = |drawn: f32, framed: f32, canvas: f32| {
            drawn <= framed + EDGE_TOLERANCE || drawn >= canvas - EDGE_TOLERANCE
        };
        let keeps_frame = frames_or_overruns(drawn.x, framed.x, viewport.size.x)
            && frames_or_overruns(drawn.y, framed.y, viewport.size.y);
        let fit_device = if ceiling == FitCeiling::Opening && cropped_device >= 1.0 && keeps_frame {
            fit_device.max(cropped_device)
        } else {
            fit_device
        };
        // Short of that, a whole step that leaves much of the canvas empty
        // gives way to the exact fit, drawn resampled (see
        // `Prescale`): softer by up to a device pixel at each texel edge,
        // which a map that fills the canvas is worth. A map being drawn
        // stays whole, where every texel must read.
        let fit_device = if ceiling == FitCeiling::Opening
            && raw_device >= 1.0
            && raw_device >= fit_device * OVERVIEW_SHARP_GAIN
        {
            raw_device
        } else {
            fit_device
        };

        // Drawn straight, the whole map's scale keeps the device pixels'
        // centers off the texel edges, where renderers round apart (see
        // `straight_fit`). The nudged scale is the fit, to the whole map and
        // all that reads it.
        let fit = fit_device.min(ceiling_device) / ratio;
        Self {
            ratio,
            fit: crate::core::view::straight_fit(fit, viewport),
            max: max_device / ratio,
        }
    }

    fn clamp(&self, scale: f32) -> f32 {
        scale.clamp(self.fit, self.max)
    }

    fn device(&self, scale: f32) -> f32 {
        scale * self.ratio
    }

    fn is_fit(&self, scale: f32) -> bool {
        (scale - self.fit).abs() <= self.fit * 1e-4
    }

    /// Whether the camera may rest at `scale`.
    fn is_at_rest(&self, scale: f32) -> bool {
        if self.is_fit(scale) {
            return true;
        }
        let device = self.device(scale);
        scale > self.fit
            && scale <= self.max * (1.0 + 1e-4)
            && device >= 1.0 - REST_TOLERANCE
            && (device - device.round()).abs() <= REST_TOLERANCE
    }

    /// The resting scale `n` device pixels per map pixel make, or the fit
    /// when that is below it.
    fn whole(&self, n: f32) -> f32 {
        if n < 1.0 {
            return self.fit;
        }
        let scale = n / self.ratio;
        if scale <= self.fit * (1.0 + 1e-4) {
            self.fit
        } else {
            scale.min(self.max)
        }
    }

    /// The largest resting scale at or below `scale`.
    fn rest_at_or_below(&self, scale: f32) -> f32 {
        self.whole((self.device(self.clamp(scale)) + REST_TOLERANCE).floor())
    }

    /// The smallest resting scale at or above `scale`.
    fn rest_at_or_above(&self, scale: f32) -> f32 {
        let scale = self.clamp(scale);
        if self.is_fit(scale) {
            return self.fit;
        }
        self.whole((self.device(scale) - REST_TOLERANCE).ceil().max(1.0))
    }

    /// The resting scale nearest `scale`, judged by ratio, halves up.
    fn nearest_rest(&self, scale: f32) -> f32 {
        let below = self.rest_at_or_below(scale);
        let above = self.rest_at_or_above(scale);
        let scale = self.clamp(scale);
        if (scale / below).ln() < (above / scale).ln() {
            below
        } else {
            above
        }
    }

    /// The next resting scale past `scale`, up when `up`. A scale at the end
    /// stays.
    fn next_rest(&self, scale: f32, up: bool) -> f32 {
        let device = self.device(self.clamp(scale));
        if up {
            self.whole((device + REST_TOLERANCE).floor().max(0.0) + 1.0)
        } else {
            self.whole((device - REST_TOLERANCE).ceil() - 1.0)
        }
    }

    /// Where a wheel or pinch that started at `start` and reached `scale`
    /// comes to rest: the nearest resting scale, but at least the next one
    /// over from `start` when the gesture was deliberate.
    fn settle(&self, start: f32, scale: f32) -> f32 {
        let nearest = self.nearest_rest(scale);
        let zoomed = (scale / start).ln();
        let start = self.nearest_rest(start);
        if zoomed.abs() > GESTURE_COMMIT_LN && (nearest - start).abs() <= start * 1e-4 {
            self.next_rest(start, zoomed > 0.0)
        } else {
            nearest
        }
    }

    /// The scales the zoom keys stop at, smallest first: the fit, then whole
    /// device pixels per map pixel, counted from one so every map shares
    /// them, and the maximum. Each is at least [`ZOOM_KEY_MIN_RATIO`] past the
    /// last: one too close to a whole fit is skipped, and one too close to
    /// the maximum gives way to it.
    pub(crate) fn key_stops(&self) -> Vec<f32> {
        let far_enough = |from: f32, to: f32| to >= from * ZOOM_KEY_MIN_RATIO - REST_TOLERANCE;
        let mut stops = vec![self.fit];
        // A fit below one device pixel is the one blurred stop, so the first
        // whole one stays however close.
        let fit_device = self.device(self.fit);
        let mut last = if fit_device >= 1.0 - REST_TOLERANCE {
            fit_device
        } else {
            0.0
        };
        let max_device = self.device(self.max).round();
        let mut n = 1.0_f32;
        while n < max_device {
            if far_enough(last, n) {
                stops.push(self.whole(n));
                last = n;
            }
            n = (n + 1.0).max((n * ZOOM_KEY_MIN_RATIO - REST_TOLERANCE).ceil());
        }
        if self.max > self.fit * (1.0 + 1e-4) {
            if stops.len() > 1 && !far_enough(last, max_device) {
                stops.pop();
            }
            stops.push(self.max);
        }
        stops
    }

    /// The key stop `steps` stops away from `scale`, in or out.
    fn step(&self, scale: f32, steps: i32) -> f32 {
        let stops = self.key_stops();
        let mut scale = self.clamp(scale);
        // More steps than stops would only stay at the end.
        let count = steps.unsigned_abs().min(stops.len() as u32);
        for _ in 0..count {
            scale = if steps > 0 {
                stops
                    .iter()
                    .copied()
                    .find(|stop| *stop > scale * (1.0 + 1e-4))
                    .unwrap_or(self.max)
            } else {
                stops
                    .iter()
                    .rev()
                    .copied()
                    .find(|stop| *stop < scale * (1.0 - 1e-4))
                    .unwrap_or(self.fit)
            };
        }
        scale
    }
}

/// The glide a finger flung the board on: it carries on the way the finger
/// was going and slows to a stop, on each axis apart, so that an edge can
/// stop one axis and leave the other.
///
/// Like any flight, its pose is worked out afresh each frame from the time
/// it has run, so it travels the same at any frame rate.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Glide {
    x: GlideAxis,
    y: GlideAxis,
    /// Whether it moves the board from the frame it starts in. A finger
    /// that lifts in the frame of its last move has already moved the board
    /// as far as it went, so the glide takes over from the next frame; one
    /// whose lift comes a frame later left that frame's motion to the glide,
    /// and the board would stand still for a frame without it.
    under_way: bool,
}

/// One axis of a [`Glide`].
#[derive(Debug, Clone, Copy, PartialEq)]
struct GlideAxis {
    /// How far the view's center travels, in world units.
    distance: f32,
    /// The time constant it slows by, in seconds.
    decay: f32,
    /// When it comes to rest, in seconds.
    secs: f32,
}

impl GlideAxis {
    /// How far along the axis the glide is after `t` seconds.
    fn offset(&self, t: f32) -> f32 {
        if t >= self.secs {
            return self.distance;
        }
        self.distance * glide_progress(t.max(0.0), self.decay, self.secs)
    }

    /// How fast the glide moves along the axis after `t` seconds, in world
    /// units a second.
    fn velocity(&self, t: f32) -> f32 {
        if t >= self.secs {
            return 0.0;
        }
        self.distance * glide_rate(t.max(0.0), self.decay, self.secs)
    }
}

impl Glide {
    /// How far the glide has moved the view's center after `t` seconds.
    fn offset(&self, t: f32) -> Vec2 {
        Vec2::new(self.x.offset(t), self.y.offset(t))
    }

    /// How fast the glide moves the view's center after `t` seconds, in
    /// world units a second.
    fn velocity(&self, t: f32) -> Vec2 {
        Vec2::new(self.x.velocity(t), self.y.velocity(t))
    }

    /// How long the glide lasts: until its last moving axis rests.
    fn secs(&self) -> f32 {
        [self.x, self.y]
            .iter()
            .filter(|axis| axis.distance != 0.0)
            .map(|axis| axis.secs)
            .fold(0.0, f32::max)
    }
}

/// How far a glide that slows with the time constant `decay` and rests at
/// `secs` has come after `t`, as a share of the way.
///
/// The speed falls exponentially, less the little it would still have at
/// `secs`, so it arrives with none rather than stopping short of a crawl.
fn glide_progress(t: f32, decay: f32, secs: f32) -> f32 {
    let decay = decay.max(1e-4);
    let tail = (-secs / decay).exp() / decay;
    let traveled = |t: f32| 1.0 - (-t / decay).exp() - t * tail;
    let whole = traveled(secs);
    if whole <= f32::EPSILON {
        return 1.0;
    }
    (traveled(t) / whole).clamp(0.0, 1.0)
}

/// How fast [`glide_progress`] grows after `t`, a share of the way a second.
fn glide_rate(t: f32, decay: f32, secs: f32) -> f32 {
    let decay = decay.max(1e-4);
    let tail = (-secs / decay).exp() / decay;
    let whole = 1.0 - (-secs / decay).exp() - secs * tail;
    if whole <= f32::EPSILON {
        return 0.0;
    }
    (((-t / decay).exp() / decay - tail) / whole).max(0.0)
}

/// How far such a glide travels for each world unit a second it starts at.
fn glide_reach(decay: f32, secs: f32) -> f32 {
    let decay = decay.max(1e-4);
    let tail = (-secs / decay).exp();
    let whole = 1.0 - tail - secs / decay * tail;
    decay * whole / (1.0 - tail).max(f32::EPSILON)
}

/// The time constant a glide lasting `secs` must slow by to travel `reach`
/// for each world unit a second it starts at, no slower than a free glide:
/// a glide toward an edge brakes to rest on it.
fn braking_decay(reach: f32, secs: f32) -> f32 {
    let (mut low, mut high) = (0.0, FLING_DECAY_SECS);
    for _ in 0..24 {
        let mid = (low + high) * 0.5;
        if glide_reach(mid, secs) < reach {
            low = mid;
        } else {
            high = mid;
        }
    }
    (low + high) * 0.5
}

/// The glide a finger let go of at `velocity` sends the view on from
/// `center` at `scale`, kept within `reach` of the map's middle, or none
/// when the finger was too slow to glide.
///
/// `velocity` is how the view's center was moving, in world units a second.
/// An axis headed past the edge brakes to rest on it. One already past it
/// springs back as a drag let go there does, unless it was heading back in
/// fast enough to glide inside the edge: then it glides on in, as a phone's
/// lists do. Either way the glide never meets the spring.
fn plan_glide(center: Vec2, velocity: Vec2, scale: f32, reach: Rect) -> Option<Glide> {
    let speed = velocity.length() * scale;
    // A speed that is not a number glides nowhere either.
    if speed.is_nan() || speed < FLING_MIN_SPEED {
        return None;
    }
    let velocity = velocity * (FLING_MAX_SPEED / speed).min(1.0);
    let secs = FLING_DECAY_SECS * (speed.min(FLING_MAX_SPEED) / FLING_REST_SPEED).ln();
    let free_reach = glide_reach(FLING_DECAY_SECS, secs);
    let axis = |from: f32, speed: f32, low: f32, high: f32| {
        let free = speed * free_reach;
        let to = (from + free).clamp(low, high);
        let room = to - from;
        if to == from + free {
            GlideAxis {
                distance: free,
                decay: FLING_DECAY_SECS,
                secs,
            }
        } else if room * speed > 0.0 && room.abs() < free.abs() {
            GlideAxis {
                distance: room,
                decay: braking_decay(room.abs() / speed.abs(), secs),
                secs,
            }
        } else {
            GlideAxis {
                distance: room,
                decay: EDGE_SPRING_SECS / 3.0,
                secs: EDGE_SPRING_SECS,
            }
        }
    };
    let from = center - MAP_CENTER_WORLD;
    let glide = Glide {
        x: axis(from.x, velocity.x, reach.min.x, reach.max.x),
        y: axis(from.y, velocity.y, reach.min.y, reach.max.y),
        under_way: false,
    };
    // Less than half a logical pixel to go is no glide.
    let distance = Vec2::new(glide.x.distance, glide.y.distance);
    (distance.length() * scale >= 0.5).then_some(glide)
}

/// How fast the view's center was moving at the newest of `samples`, in
/// world units a second, read from those of the last [`FLING_SAMPLE_SECS`].
/// Each sample is the board's clock and how far the drag had pulled the
/// center then, oldest first.
///
/// A curve fitted through them by least squares is read at the newest, so a
/// flick that sped up to the end, as most do, is read at the speed it ended
/// on rather than the average over the window. Two samples give the speed
/// between them. A fit that heads against the average saw the finger turn
/// back before it lifted, which is no way to glide: it reads as still. So
/// does a last move against the average, which a fit through the moves
/// before it still reads as forward.
///
/// Each sample is stamped with the frame that drained its move, not the
/// move's own time, so on a jittery frame clock the fit wanders. It is kept
/// no slower than half the average over the window, where a wandering fit
/// would read a steady finger far too slow, yet a finger that slowed toward
/// the end reads near the speed it ended on; and no faster than twice the
/// average, which a finger speeding up steadily from rest reaches and does
/// not pass.
fn release_velocity(samples: &std::collections::VecDeque<(std::time::Duration, Vec2)>) -> Vec2 {
    let Some(&(newest_at, newest)) = samples.back() else {
        return Vec2::ZERO;
    };
    let window = std::time::Duration::from_secs_f32(FLING_SAMPLE_SECS);
    let recent: Vec<(f64, Vec2)> = samples
        .iter()
        .filter(|(at, _)| newest_at.saturating_sub(*at) <= window)
        .map(|&(at, pulled)| (-(newest_at - at).as_secs_f64(), pulled - newest))
        .collect();
    let Some(&(oldest_t, oldest)) = recent.first() else {
        return Vec2::ZERO;
    };
    if oldest_t >= 0.0 {
        return Vec2::ZERO;
    }
    // The average over the window: from the oldest sample to the newest.
    let average = oldest / oldest_t as f32;
    if recent.len() < 3 {
        return average;
    }
    // The newest sample is the origin, so the one before it is the last
    // move backward.
    if (-recent[recent.len() - 2].1).dot(average) < 0.0 {
        return Vec2::ZERO;
    }
    // p(t) = a + b t + c t², t counted back from the newest: p'(0) = b.
    let moment = |k: i32| recent.iter().map(|(t, _)| t.powi(k)).sum::<f64>();
    let (m0, m1, m2, m3, m4) = (moment(0), moment(1), moment(2), moment(3), moment(4));
    let det = |a: [[f64; 3]; 3]| {
        a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
            - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
            + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0])
    };
    let normal = [[m0, m1, m2], [m1, m2, m3], [m2, m3, m4]];
    let whole = det(normal);
    // Distinct times make it solvable; frames all but on top of one another
    // make it too close to call.
    if whole.is_nan() || whole.abs() <= 1e-9 * m0 * m2 * m4 {
        return average;
    }
    let slope = |axis: fn(Vec2) -> f32| {
        let weighted = |k: i32| {
            recent
                .iter()
                .map(|(t, pulled)| t.powi(k) * f64::from(axis(*pulled)))
                .sum::<f64>()
        };
        let (r0, r1, r2) = (weighted(0), weighted(1), weighted(2));
        // Cramer's rule for b.
        det([[m0, r0, m2], [m1, r1, m3], [m2, r2, m4]]) / whole
    };
    let fitted = Vec2::new(slope(|p| p.x) as f32, slope(|p| p.y) as f32);
    if !fitted.is_finite() {
        return average;
    }
    if fitted.dot(average) <= 0.0 {
        return Vec2::ZERO;
    }
    fitted.clamp_length(0.5 * average.length(), 2.0 * average.length())
}

/// Where a finger panning the board has pulled it lately, from which its
/// release is read for a fling.
#[derive(Resource, Debug, Default)]
struct FingerTrail {
    /// Whether the drag under way is a finger's, panning the board.
    following: bool,
    /// How far the drag has pulled the view's center, in world units.
    pulled: Vec2,
    /// `pulled` at each recent frame that moved it, with the board's clock
    /// then, oldest first; no older than [`FLING_SAMPLE_SECS`] before the
    /// newest.
    samples: std::collections::VecDeque<(std::time::Duration, Vec2)>,
}

impl FingerTrail {
    /// A finger begins to pan the board at `now`.
    fn follow(&mut self, now: std::time::Duration) {
        self.following = true;
        self.pulled = Vec2::ZERO;
        self.samples.clear();
        self.samples.push_back((now, Vec2::ZERO));
    }

    /// Note where the drag has pulled the view by `now`.
    fn note(&mut self, now: std::time::Duration) {
        if !self.following {
            return;
        }
        match self.samples.back_mut() {
            Some((at, pulled)) if *at == now => *pulled = self.pulled,
            _ => self.samples.push_back((now, self.pulled)),
        }
        let window = std::time::Duration::from_secs_f32(FLING_SAMPLE_SECS);
        while self
            .samples
            .front()
            .is_some_and(|(at, _)| now.saturating_sub(*at) > window)
        {
            self.samples.pop_front();
        }
    }

    /// Stop following, and say how the finger let go, if it was a finger's
    /// pan: as fast as its last moves, unless it stood still for
    /// [`FLING_STILL_SECS`] before it lifted.
    ///
    /// The lift itself is no sample. It often reaches the board a frame
    /// after the last move, and counting that frame as the finger standing
    /// still would read a flick as half as fast as it went.
    fn let_go(&mut self, now: std::time::Duration) -> Option<Release> {
        if !self.following {
            return None;
        }
        let still = std::time::Duration::from_secs_f32(FLING_STILL_SECS);
        let last_move = self.samples.back().map(|(at, _)| *at);
        let moving = last_move.is_some_and(|at| now.saturating_sub(at) <= still);
        let velocity = if moving {
            release_velocity(&self.samples)
        } else {
            Vec2::ZERO
        };
        self.forget();
        Some(Release {
            velocity,
            with_last_move: last_move == Some(now),
        })
    }

    fn forget(&mut self) {
        self.following = false;
        self.samples.clear();
    }
}

/// How a finger let go of the board it was panning.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Release {
    /// How fast it was moving the view's center, in world units a second.
    velocity: Vec2,
    /// Whether it lifted in the frame of its last move, which has already
    /// moved the board as far as the finger did.
    with_last_move: bool,
}

/// Whether the viewer asked for less motion (`prefers-reduced-motion`). When
/// set, every move that would slide lands at once, whether the page or the
/// board asked for it.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReducedMotion(pub bool);

/// How long after the last finger leaves the board the board waits before
/// it moves the camera to show another seat's move.
pub(crate) const TOUCH_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// Whether the player has the camera while another seat plays.
///
/// While it is not the player's turn on a live board, the board follows the
/// other seats' moves and turns to the player's army as their turn begins. A
/// player who moves the camera in the meantime, by a pan, the wheel, a
/// pinch, a zoom key, the locator or the whole map, has taken it, and the
/// board moves it for neither until their next turn has begun.
///
/// A finger on the board holds the follow while it is down and for
/// [`TOUCH_GRACE`] after it lifts, whatever it does: a tap that reads a unit
/// is not swept away from under it, and the view does not slide under a
/// finger about to pan. A finger that pans or pinches takes the camera, as a
/// mouse does.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct CameraTaken {
    /// Another seat is playing, so a move of the player's takes the camera.
    watching: bool,
    /// The player has moved the camera since.
    taken: bool,
    /// A finger is on the board.
    touching: bool,
    /// When the last finger left the board, on the board's clock.
    lifted_at: Option<std::time::Duration>,
}

impl CameraTaken {
    /// Whether another seat is playing.
    pub(crate) fn is_watching(&self) -> bool {
        self.watching
    }

    /// Say whether another seat is playing.
    pub(crate) fn watch(&mut self, watching: bool) {
        self.watching = watching;
    }

    /// The player moved the camera: it is theirs while another seat plays.
    pub(crate) fn take(&mut self) {
        if self.watching {
            self.taken = true;
        }
    }

    /// Whether the player has taken the camera.
    pub(crate) fn is_taken(&self) -> bool {
        self.taken
    }

    /// The player's turn has begun: the board may move the camera again once
    /// another seat plays. Whether they had taken it.
    pub(crate) fn give_back(&mut self) -> bool {
        std::mem::take(&mut self.taken)
    }

    /// Take the camera again for the player who had it on the board this one
    /// replaces.
    pub(crate) fn keep_taken(&mut self, taken: bool) {
        self.taken |= taken;
    }

    /// Whether the board leaves the camera alone at `now`: the player has
    /// taken it, or a finger is on the board or only just left it. Read
    /// through [`hold`].
    fn holds(&self, now: std::time::Duration) -> bool {
        self.watching
            && (self.taken
                || self.touching
                || self
                    .lifted_at
                    .is_some_and(|lifted| now < lifted + TOUCH_GRACE))
    }

    /// Whether a finger is on the board at `now`.
    fn touch(&mut self, touching: bool, now: std::time::Duration) {
        if self.touching && !touching {
            self.lifted_at = Some(now);
        }
        self.touching = touching;
    }
}

/// Where the camera is heading: the end of its flight, or where it stands
/// when it is not moving. A focus is measured from here, so whether one
/// would move the view is too.
pub(crate) fn camera_destination(world: &World) -> Option<ViewTransform> {
    let view = world.get_resource::<ViewTransform>()?;
    Some(
        world
            .get_resource::<CameraMotion>()
            .map_or(*view, |motion| motion.destination(view)),
    )
}

/// Where the camera is heading, for a system: the end of its flight, or
/// where it stands. See [`camera_destination`].
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct CameraHeading<'w> {
    view: Res<'w, ViewTransform>,
    motion: Option<Res<'w, CameraMotion>>,
}

impl CameraHeading<'_> {
    /// Where the camera will be.
    pub(crate) fn destination(&self) -> ViewTransform {
        self.motion
            .as_ref()
            .map_or(*self.view, |motion| motion.destination(&self.view))
    }
}

/// What keeps the board from moving the camera on its own.
///
/// The one place it is decided, read through [`hold`], for every move the
/// board or the viewer asks of the camera besides their own hand:
///
/// - A follow of a step, a replay's beat or another seat's move, goes only
///   while the camera is [`Hold::Free`]. Turned down otherwise, it is
///   dropped, and nothing waits on it; a step put off while the viewer skims
///   is forgotten.
/// - A placement the board makes on its own, framing a turn or clearing the
///   cover, waits for or is dropped under the player's own motion and a
///   place they asked for (see [`Hold::lets_board_frame`]).
/// - A place the viewer asked for, with the locator, Back, a line picked in
///   the log, the cursor or a selection, waits out [`Hold::Hand`] and goes
///   once it lets go, in the order they were asked.
///
/// The arms are in order: the first that holds is the one read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Hold {
    /// The player's hand is on it: a drag, or a wheel or pinch that has not
    /// settled.
    Hand,
    /// A finger's fling carries it.
    Glide,
    /// It is on its way to a place the viewer asked to see, which a follow
    /// would take the view away from before it got there. A zoom the viewer
    /// asked for is not one, unless it zooms on the way to such a place: the
    /// board follows a step with it.
    Placing,
    /// The player took it while another seat plays, or a finger rests on
    /// the board or only just left it (see [`CameraTaken`]).
    Taken,
    /// The whole map is open, which shows every step already.
    WholeMap,
    /// Nothing holds it.
    Free,
}

impl Hold {
    /// Whether the board may move the camera to follow a step.
    pub(crate) fn lets_board_follow(self) -> bool {
        self == Self::Free
    }

    /// Whether the board may put the view somewhere of its own accord, as
    /// it frames the army whose turn begins or clears the cover: not while
    /// the player moves the camera, nor on the way to a place they asked
    /// for. A camera taken from the board while another seat played was
    /// given back as the turn came, and the whole map is framed at its fit.
    pub(crate) fn lets_board_frame(self) -> bool {
        matches!(self, Self::Free | Self::WholeMap | Self::Taken)
    }

    /// Whether the player's own motion carries the camera: their hand or
    /// their fling.
    pub(crate) fn moves_with_player(self) -> bool {
        matches!(self, Self::Hand | Self::Glide)
    }

    /// Whether a place the viewer asked for waits for the hand to let go.
    pub(crate) fn holds_places(self) -> bool {
        self == Self::Hand
    }
}

/// What holds the camera at `now`, from its motion, whether the whole map
/// is open and, on a live board, whether the player took it (see [`Hold`]).
pub(crate) fn hold(
    motion: &CameraMotion,
    taken: Option<&CameraTaken>,
    whole_map: bool,
    now: std::time::Duration,
) -> Hold {
    if motion.is_in_hand() {
        Hold::Hand
    } else if motion.is_gliding() {
        Hold::Glide
    } else if motion.is_placing() {
        Hold::Placing
    } else if taken.is_some_and(|taken| taken.holds(now)) {
        Hold::Taken
    } else if whole_map {
        Hold::WholeMap
    } else {
        Hold::Free
    }
}

/// Whether the board may put the view somewhere of its own accord now (see
/// [`Hold::lets_board_frame`]). Neither a camera the player took nor the
/// whole map keeps it from that, so only the motion is read.
pub(crate) fn board_may_frame(motion: &CameraMotion) -> bool {
    hold(motion, None, false, std::time::Duration::ZERO).lets_board_frame()
}

/// How long a skimmed step stands, with no press after it, before the
/// camera goes to it: a step taken sooner after the last is skimmed, as the
/// camera chasing every one would only swing about.
pub const SKIM_SETTLE: std::time::Duration = std::time::Duration::from_millis(250);

/// Whether a step taken at `now` is past the skim: the last one, taken at
/// `since`, has stood [`SKIM_SETTLE`] with no press after it, or there was
/// none.
pub(crate) fn skim_settled(since: Option<std::time::Duration>, now: std::time::Duration) -> bool {
    since.is_none_or(|since| now >= since + SKIM_SETTLE)
}

/// How far inside the view's edge a followed step must lie to count as on
/// screen, in tiles.
pub const FOLLOW_MARGIN_TILES: f32 = 2.0;

/// Where the camera goes to show `action`, the world rectangle of a step's
/// tiles, from a view of `view`: the step's middle, or nowhere when the step
/// lies `margin` inside the view already.
pub(crate) fn follow_target(action: Rect, view: Rect, margin: f32) -> Option<Vec2> {
    let inner = view.inflate(-margin);
    let on_screen = !inner.is_empty() && inner.contains(action.min) && inner.contains(action.max);
    (!on_screen).then(|| action.center())
}

/// A step put off while the viewer skims through steps.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Skimmed {
    /// The world rectangle of its tiles.
    action: Rect,
    /// How long the slide to it takes.
    secs: f32,
    /// When it was taken, or the last step with nothing to show after it.
    taken: std::time::Duration,
    /// [`CameraMotion::player_moves`] as it was taken: a move of the
    /// player's since forgets it.
    moves: u32,
}

/// What the board has asked the camera to show, which the camera alone
/// answers.
///
/// A step the board shows, a replay's beat or a live move of another seat,
/// is automatic: the camera follows it only while nothing holds it (see
/// [`Hold`]), turns it down otherwise, and drops it with nothing waiting on
/// it. A step soon after the last is skimmed: put off until the presses
/// stop, gone to then only if the player has not moved the camera since.
/// A place the viewer asks for is a [`CameraCommand`], which waits its turn
/// with the others they asked for (see [`show_log_line`]).
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct FollowAsked {
    /// A step to bring into view now, where to and over how long, until the
    /// camera answers.
    step: Option<(Vec2, f32)>,
    /// The newest step put off while the viewer skims.
    skimmed: Option<Skimmed>,
    /// When the board last showed a step, so the next one soon after it is
    /// skimmed.
    stepped_at: Option<std::time::Duration>,
}

impl FollowAsked {
    /// Whether a skimmed step is still to be gone to.
    pub(crate) fn has_skimmed_step(&self) -> bool {
        self.skimmed.is_some()
    }
}

#[cfg(test)]
impl FollowAsked {
    /// The board asking the camera to follow `step`, as [`FollowReads::ask`]
    /// leaves it.
    pub(crate) fn asking(step: Option<(Vec2, f32)>) -> Self {
        Self {
            step,
            ..Self::default()
        }
    }

    /// The step asked for and not yet answered.
    pub(crate) fn step(&self) -> Option<(Vec2, f32)> {
        self.step
    }

    /// Answer, or ask, as the camera or the board would.
    pub(crate) fn set_step(&mut self, step: Option<(Vec2, f32)>) {
        self.step = step;
    }

    /// The board showed a step at `at`.
    pub(crate) fn stepped(&mut self, at: std::time::Duration) {
        self.stepped_at = Some(at);
    }

    /// Take the step asked for, as the camera does.
    pub(crate) fn take_step(&mut self) -> Option<(Vec2, f32)> {
        self.step.take()
    }
}

/// What a step asked to be followed is measured against: the board clock,
/// what holds the camera, and where it is heading.
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct FollowReads<'w> {
    time: Option<Res<'w, Time>>,
    motion: Option<Res<'w, CameraMotion>>,
    whole_map: Option<Res<'w, WholeMap>>,
    taken: Option<Res<'w, CameraTaken>>,
    view: Option<Res<'w, ViewTransform>>,
    viewport: Option<Res<'w, Viewport>>,
}

impl FollowReads<'_> {
    /// The board clock, which beats, skims and the touch grace are timed by.
    fn now(&self) -> std::time::Duration {
        self.time
            .as_deref()
            .map_or(std::time::Duration::ZERO, Time::elapsed)
    }

    /// What holds the camera now (see [`hold`]).
    fn hold(&self) -> Hold {
        let still = CameraMotion::default();
        let motion = self.motion.as_deref().unwrap_or(&still);
        let whole_map = self.whole_map.as_deref().is_some_and(WholeMap::is_open);
        hold(motion, self.taken.as_deref(), whole_map, self.now())
    }

    /// How many times the player has moved the camera (see
    /// [`CameraMotion::player_moves`]).
    fn player_moves(&self) -> u32 {
        self.motion.as_deref().map_or(0, CameraMotion::player_moves)
    }

    /// Where the camera is heading and what it shows: a step lying in it is
    /// on screen. `None` while there is no view to show it in.
    fn heading_view(&self) -> Option<(ViewTransform, Rect)> {
        let view = self.view.as_deref()?;
        let heading = self
            .motion
            .as_deref()
            .map_or(*view, |motion| motion.destination(view));
        let viewport = self.viewport.as_deref()?;
        (!viewport.is_empty() && heading.scale > 0.0).then(|| {
            let shown = Rect::from_center_size(heading.center, viewport.size / heading.scale);
            (heading, shown)
        })
    }

    /// Ask the camera to bring `action`, the world rectangle of a step's
    /// tiles, into view as the board shows the step, sliding there over
    /// `secs`, or landing at once for zero. A step on screen already asks
    /// nothing.
    ///
    /// The camera answers as it next reads what it was asked, in
    /// [`apply_camera_commands`]: it slides, lands, or turns the follow
    /// down, by its own rules (see [`answer_follow`]). [`is_following`]
    /// says whether a step still waits on it. A follow asked while anything
    /// holds the camera is dropped at once, so nothing waits on it.
    fn ask(&self, mut asked: Mut<FollowAsked>, action: Rect, secs: f32) {
        let target = self
            .heading_view()
            .and_then(|(_, shown)| follow_target(action, shown, FOLLOW_MARGIN_TILES * TILE_SIZE));
        if !self.hold().lets_board_follow() {
            asked.step = None;
        } else if let Some(target) = target {
            asked.step = Some((target, secs));
        }
    }
}

/// What a follow is asked with, from the world.
type FollowState = SystemState<(FollowReads<'static>, Option<ResMut<'static, FollowAsked>>)>;

/// [`FollowReads::ask`], from the world.
#[cfg(test)]
pub(crate) fn ask_to_follow(world: &mut World, action: Rect, secs: f32) {
    let mut state = FollowState::new(world);
    if let Ok((camera, Some(asked))) = state.get_mut(world) {
        camera.ask(asked.into(), action, secs);
    }
}

/// The board shows a watched step, whose tiles cover `action` (none for a
/// step with nothing on the board to show, such as a turn ending): bring it
/// into view sliding over `secs`, at once, or, when `skims` and it comes
/// soon after the last, once the viewer stops skimming through steps (see
/// [`SKIM_SETTLE`]).
pub(crate) fn follow_step(world: &mut World, action: Option<Rect>, secs: f32, skims: bool) {
    let mut state = FollowState::new(world);
    let Ok((camera, Some(mut asked))) = state.get_mut(world) else {
        return;
    };
    let now = camera.now();
    let free = camera.hold().lets_board_follow();
    let moves = camera.player_moves();
    let at_once = !skims || skim_settled(asked.stepped_at, now);
    asked.stepped_at = Some(now);
    if at_once || !free {
        asked.skimmed = None;
        if let Some(action) = action.filter(|_| at_once) {
            camera.ask(asked.into(), action, secs);
        }
        return;
    }
    match action {
        Some(action) => {
            asked.skimmed = Some(Skimmed {
                action,
                secs,
                taken: now,
                moves,
            });
        }
        // A step with nothing to show leaves the camera to go to the last
        // one that had, once the presses stop.
        None => {
            if let Some(skimmed) = &mut asked.skimmed {
                skimmed.taken = now;
            }
        }
    }
}

/// Bring the newest skimmed step into view once the presses stop, unless
/// anything held the camera since it was taken: a move of the player's
/// meanwhile, even one already over, or anything that holds it now (see
/// [`Hold`]). The board never moves the view for a step the player took the
/// camera from.
pub(crate) fn follow_after_skimming(camera: FollowReads, asked: Option<ResMut<FollowAsked>>) {
    let Some(mut asked) = asked else {
        return;
    };
    let now = camera.now();
    let free = camera.hold().lets_board_follow();
    let moves = camera.player_moves();
    let Some(skimmed) = asked.skimmed else {
        return;
    };
    if free && skimmed.moves == moves && !skim_settled(Some(skimmed.taken), now) {
        return;
    }
    asked.skimmed = None;
    // Asked as any step is, and turned down by the same hold.
    if skimmed.moves == moves {
        camera.ask(asked.into(), skimmed.action, skimmed.secs);
    }
}

/// Forget a step the camera was still to go to: a seek, a backlog caught
/// up, a review or a follow the player stopped shows a place of its own. A
/// step skimmed is forgotten, and so is a line picked in the log that still
/// waits for the player's hand: the log has moved on from it.
pub(crate) fn forget_stale_asks(world: &mut World) {
    // Read first: with nothing to forget, nothing is marked changed.
    if let Some(mut asked) = world.get_resource_mut::<FollowAsked>()
        && asked.skimmed.is_some()
    {
        asked.skimmed = None;
    }
    if let Some(mut held) = world.get_resource_mut::<HeldCameraRequests>()
        && held.commands.iter().any(Waiting::is_log_line)
    {
        held.commands.retain(|waiting| !waiting.is_log_line());
    }
}

/// The viewer asked to see `action`, the world rectangle of a step's tiles,
/// as a line picked in the log does (see [`CameraCommand::ShowLogLine`]). It is the
/// later word over a step or a skim asked before it, and waits its turn
/// with the other places the viewer asked for.
pub(crate) fn show_log_line(world: &mut World, action: Rect) {
    if let Some(mut asked) = world.get_resource_mut::<FollowAsked>() {
        *asked = FollowAsked {
            stepped_at: asked.stepped_at,
            ..FollowAsked::default()
        };
    }
    if let Some(mut commands) = world.get_resource_mut::<Messages<CameraCommand>>() {
        commands.write(CameraCommand::ShowLogLine { area: action });
    }
}

/// Whether the camera has yet to show a step the board asked it to follow:
/// the ask is unanswered, or the slide is under way. A step's walk or beat
/// waits for it, so it is not spent off screen; a follow turned down, or
/// cut short by the player, holds nothing up. A step skimmed, or a place
/// the viewer asked for, holds nothing up either.
pub(crate) fn is_following(world: &World) -> bool {
    follows(world.get_resource(), world.get_resource())
}

/// [`is_following`], from the asks and the camera's motion.
fn follows(asked: Option<&FollowAsked>, motion: Option<&CameraMotion>) -> bool {
    asked.is_some_and(|asked| asked.step.is_some())
        || motion.is_some_and(CameraMotion::is_following)
}

/// [`is_following`], for a system, and whether a skimmed step is still to
/// be gone to.
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct CameraFollowing<'w> {
    asked: Option<Res<'w, FollowAsked>>,
    motion: Option<Res<'w, CameraMotion>>,
}

impl CameraFollowing<'_> {
    pub(crate) fn is_following(&self) -> bool {
        follows(self.asked.as_deref(), self.motion.as_deref())
    }

    /// Whether a skimmed step is still to be gone to.
    pub(crate) fn has_skimmed_step(&self) -> bool {
        self.asked
            .as_deref()
            .is_some_and(FollowAsked::has_skimmed_step)
    }
}

/// Whether a view `heading` takes, on `viewport`, shows any of the tiles
/// centered at `places` whole: the whole of the tile, not only its middle.
pub(crate) fn shows_a_place_whole(
    places: &[Vec2],
    heading: &ViewTransform,
    viewport: &Viewport,
) -> bool {
    if viewport.is_empty() || heading.scale <= 0.0 {
        return false;
    }
    let shown = Rect::from_center_size(heading.center, viewport.size / heading.scale)
        .inflate(-TILE_SIZE / 2.0);
    places.iter().any(|place| shown.contains(*place))
}

/// What the scale the camera heads for means: the aim of its flight, the
/// whole map while that is open, or the scale it heads for.
fn scale_aim(motion: &CameraMotion, view: &ViewTransform, whole_map: bool) -> ScaleAim {
    match motion.scale_aim() {
        Some(aim) => aim,
        None if whole_map => ScaleAim::Fit,
        None => ScaleAim::Near(motion.destination(view).scale),
    }
}

/// Send the camera to show `aim` as the bounds put it now, over `secs`.
fn fly_to(
    aim: Aim,
    secs: f32,
    by: ViewMover,
    bounds: &Bounds,
    motion: &mut CameraMotion,
    view: &mut ViewTransform,
) {
    let to = bounds.resolve(&aim);
    motion.fly(view, to, aim, secs, by);
}

/// Send the camera to `place` at the scale it is heading for, sliding there
/// when `ease` and landing this frame otherwise.
fn head_for(
    place: Place,
    scale: ScaleAim,
    ease: bool,
    by: ViewMover,
    bounds: &Bounds,
    motion: &mut CameraMotion,
    view: &mut ViewTransform,
) {
    let secs = if ease { PAN_EASE_SECS } else { 0.0 };
    fly_to(Aim::new(scale, place), secs, by, bounds, motion, view);
}

/// A request from the page to move the camera.
///
/// The page draws the board keys, the locator and the whole-map view, and
/// these are what they ask for. The camera answers in [`BoardView`].
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub enum CameraCommand {
    /// Step `steps` zoom stops in (positive) or out (negative), keeping the
    /// board under `anchor` still.
    ///
    /// The stops are whole device pixels per map pixel, from the fit scale
    /// to the maximum. `anchor` is in canvas logical pixels, and the middle of
    /// the canvas when absent.
    ZoomStep { steps: i32, anchor: Option<Vec2> },
    /// Show the whole map, in the middle of the canvas, with the view left
    /// outlined on it until the camera leaves the whole map.
    FitBoard,
    /// Show the whole map of a board that has just opened or changed shape,
    /// as [`Self::FitBoard`] does but with no view to go back to.
    FitNewBoard,
    /// Zoom to `scale`, centered on `tile` when one is given. The scale lands
    /// on the nearest resting scale.
    ///
    /// The page does not send it; tests and the scene baselines set a view
    /// with it.
    ZoomTo { scale: f32, tile: Option<Pos> },
    /// Move the view to `tile` at the same scale, sliding there when `ease`.
    /// Near the map's edge the view stops at the edge, as [`FocusBoardOn`]
    /// does, rather than centering the tile.
    CenterOn { tile: Pos, ease: bool },
    /// Rest the view at `center`, as [`frame_army`] chose it, kept within the
    /// slack a drag may rest in, landing this frame unless `ease`. Reduced
    /// motion lands it either way.
    Frame { center: Vec2, ease: bool },
    /// Go back to the view the last [`Self::FitBoard`] or [`Self::ZoomTo`]
    /// left. Nothing happens when there is none.
    RestoreView,
    /// Bring `area`, a world rectangle such as the tiles of a step picked in
    /// the log, into view at the scale the camera has, landing this frame,
    /// unless it lies inside the view already.
    ///
    /// The page does not send it; the board does, for a line picked in the
    /// log (see [`show_log_line`]).
    ShowLogLine { area: Rect },
    /// Show the board at `scale`, landed on the nearest resting scale and
    /// this frame. The first time, the view frames [`BoardHome`] when the
    /// mode named one, else the middle of the map; after that it keeps its
    /// center.
    OpenView { scale: f32 },
}

impl CameraCommand {
    /// Whether the player asked for this move, with a key, the locator or
    /// the whole map, rather than the board making it on its own: framing
    /// the army, opening the view.
    fn is_players(&self) -> bool {
        !matches!(
            self,
            Self::Frame { .. } | Self::OpenView { .. } | Self::FitNewBoard
        )
    }

    /// Whether it takes the view to a place the viewer asked to see, which
    /// waits for their hand to let go of the camera (see [`Hold`]).
    fn is_place(&self) -> bool {
        matches!(
            self,
            Self::CenterOn { .. } | Self::RestoreView | Self::ShowLogLine { .. }
        )
    }

    /// Who moves the camera for it.
    fn mover(&self) -> ViewMover {
        if self.is_players() {
            ViewMover::Viewer
        } else {
            ViewMover::Board
        }
    }
}

/// What a board opens on, when the mode has something better than where the
/// camera stands, such as the player's own army.
///
/// The places are framed at once at the scale the camera has, again each
/// time the view changes size before the board opens, as the canvas takes
/// its place on the page and the scale comes to rest, and again by a
/// [`CameraCommand::OpenView`] at the scale it opens at, unless anything
/// else has moved the camera first: once the player has looked somewhere,
/// that is where an opening leaves the view. Dropped with the board.
#[derive(Resource, Debug, Clone, Default, PartialEq)]
pub(crate) struct BoardHome {
    places: Option<Vec<Vec2>>,
    /// Where the army is based, which settles a tie between groups of it.
    anchor: Option<Vec2>,
    /// The places are named and not yet framed.
    fresh: bool,
    /// The board has been opened or moved, so an opening keeps its center.
    opened: bool,
    /// How much of the world the view showed when the places were last
    /// framed, in world units across.
    framed_in: Option<Vec2>,
}

impl BoardHome {
    /// Frame `places` now, and as the board opens, settling a tie between
    /// groups of them toward `anchor` as [`frame_places`] does.
    pub(crate) fn open_on(&mut self, places: Vec<Vec2>, anchor: Option<Vec2>) {
        self.places = Some(places);
        self.anchor = anchor;
        self.fresh = true;
        self.framed_in = None;
    }

    #[cfg(test)]
    pub(crate) fn places(&self) -> Option<&[Vec2]> {
        self.places.as_deref()
    }

    /// The view has been taken somewhere else, by the player or the board:
    /// forget the places, and leave the view where it is when it opens.
    pub(crate) fn settle(&mut self) {
        *self = BoardHome {
            opened: true,
            ..BoardHome::default()
        };
    }
}

/// How far from the middle of a view `view` world units across a place may
/// stand and be shown whole, the unit on it included, with
/// [`OPENING_MARGIN`] of ground between it and the edge.
///
/// A group no wider than this leaves the view room to be moved by more than
/// a unit's height and keep the group whole, so a unit beyond the group can
/// always be shown whole or left out whole rather than cut.
fn frame_reach(view: Vec2) -> Vec2 {
    let unit = place_extent(Vec2::ZERO).size();
    ((view - unit - Vec2::splat(OPENING_MARGIN * 2.0)) * 0.5).max(Vec2::splat(TILE_SIZE * 0.5))
}

/// The middle of as many of `places` as a view `view` world units across
/// shows whole, a tile in from its edges (see [`frame_reach`]): all of them
/// when they fit, else the largest group a view centered on one of them takes
/// in. Of groups as large, the one whose middle is nearest `anchor`, where
/// the army is based, else the first.
pub(crate) fn frame_places(places: &[Vec2], anchor: Option<Vec2>, view: Vec2) -> Option<Vec2> {
    let reach = frame_reach(view);
    let middle = |group: &mut dyn Iterator<Item = Vec2>| {
        let (low, high) = group.fold(
            (Vec2::splat(f32::INFINITY), Vec2::splat(f32::NEG_INFINITY)),
            |(low, high), place| (low.min(place), high.max(place)),
        );
        low.is_finite().then(|| (low + high) * 0.5)
    };
    let center = middle(&mut places.iter().copied())?;
    if places
        .iter()
        .all(|place| (*place - center).abs().cmple(reach).all())
    {
        return Some(center);
    }
    let around = |at: Vec2| {
        places
            .iter()
            .copied()
            .filter(move |place| (*place - at).abs().cmple(reach).all())
    };
    let most = places.iter().map(|at| around(*at).count()).max()?;
    let groups = places
        .iter()
        .filter(|at| around(**at).count() == most)
        .filter_map(|at| middle(&mut around(*at)));
    match anchor {
        Some(anchor) => groups.min_by(|a, b| {
            a.distance_squared(anchor)
                .total_cmp(&b.distance_squared(anchor))
        }),
        None => groups.into_iter().next(),
    }
}

/// How much ground an opening keeps between a unit it frames and the view's
/// edge, where the view is large enough: a tile.
const OPENING_MARGIN: f32 = TILE_SIZE;

/// How far a unit stands above the top of its tile: it is drawn 24 texels
/// tall on a 16-texel tile, standing on the tile's bottom edge.
const UNIT_OVERHANG: f32 = 8.0;

/// What of a place must be seen to see it whole, as its lowest and highest
/// world corners, y up: its tile, and the top of the unit standing on it.
fn place_extent(place: Vec2) -> Rect {
    Rect {
        min: place - Vec2::splat(TILE_SIZE * 0.5),
        max: place + Vec2::new(TILE_SIZE * 0.5, TILE_SIZE * 0.5 + UNIT_OVERHANG),
    }
}

/// Where the view rests to show the army at `places` at `scale`: about the
/// group of them [`frame_places`] takes, cutting none of them at the view's
/// edge, as [`open_on_places`] rests. `None` when there are no places.
pub(crate) fn frame_army(
    places: &[Vec2],
    anchor: Option<Vec2>,
    game_map: &GameMap,
    viewport: &Viewport,
    scale: f32,
) -> Option<Vec2> {
    let framed = frame_places(places, anchor, viewport.size / scale.max(f32::EPSILON))?;
    Some(open_on_places(framed, places, game_map, viewport, scale))
}

/// Where the view rests to open on `places`, framed about `framed` (see
/// [`frame_places`]).
///
/// No unit is cut by the view's edge: each place the view reaches is shown
/// whole, or left out whole. A unit half off the top read as a unit the board
/// had lost, and a front line is where one stands. The places the frame took
/// in are shown whole and, where the view is large enough, [`OPENING_MARGIN`]
/// in from its edge. Within that the view rests as near `framed` as the map's
/// edge lets it, and goes past the edge into the slack a drag may rest in
/// only as far as it must.
fn open_on_places(
    framed: Vec2,
    places: &[Vec2],
    game_map: &GameMap,
    viewport: &Viewport,
    scale: f32,
) -> Vec2 {
    let half = viewport.size * 0.5 / scale.max(f32::EPSILON);
    // The places the frame took in, as [`frame_places`] takes them.
    let took = frame_reach(half * 2.0);
    let extents: Vec<(Rect, bool)> = places
        .iter()
        .map(|place| {
            let taken = (*place - framed).abs().cmple(took).all();
            (place_extent(*place), taken)
        })
        .collect();
    let rest = rest_showing(framed, extents, OPENING_MARGIN, game_map, viewport, scale);
    level_rows(rest, places, game_map, viewport, scale)
}

/// The most of a tile or a unit [`level_rows`] may leave past the view's edge.
const LEVEL_CUT: f32 = 4.0;

/// `center`, or the same with the first and last rows as far from the view's
/// edges, where all but part of a row is in view. The board then opens filled
/// to the top, rather than under the empty row the tallest terrain rises
/// into. A unit of `places` that would lose its top keeps the view as it is.
fn level_rows(
    center: Vec2,
    places: &[Vec2],
    game_map: &GameMap,
    viewport: &Viewport,
    scale: f32,
) -> Vec2 {
    let half = viewport.size.y * 0.5 / scale.max(f32::EPSILON);
    let rows = f32::from(game_map.height()) * TILE_SIZE * 0.5;
    if half > rows || rows - half >= TILE_SIZE * 0.5 {
        return center;
    }
    let level = MAP_CENTER_WORLD.y - TILE_SIZE * 0.5;
    let is_cut = |place: &Vec2| {
        let extent = place_extent(*place);
        extent.max.y - LEVEL_CUT > level + half || extent.min.y + LEVEL_CUT < level - half
    };
    if places.iter().any(is_cut) {
        return center;
    }
    Vec2::new(center.x, level)
}

/// Where the view rests near `wanted` showing each extent marked taken
/// whole, `margin` in from its edge where it is large enough, and cutting no
/// extent it reaches: each is shown whole or left out whole. Within that the
/// view rests as near `wanted` as the map's edge lets it, and goes past the
/// edge into the slack a drag may rest in only as far as it must.
fn rest_showing(
    wanted: Vec2,
    extents: Vec<(Rect, bool)>,
    margin: f32,
    game_map: &GameMap,
    viewport: &Viewport,
    scale: f32,
) -> Vec2 {
    // A view edge on a place's edge is not a cut of it.
    const SLOP: f32 = 0.01;
    let half = viewport.size * 0.5 / scale.max(f32::EPSILON);
    let flush = focus_within_map(wanted, game_map, viewport, scale);
    let reach = edge_reach(game_map, viewport, scale);
    let (least, most) = (
        MAP_CENTER_WORLD + reach.min.min(reach.max),
        MAP_CENTER_WORLD + reach.min.max(reach.max),
    );
    // Where a view showing the places taken whole may rest, so the only
    // places that count are those such a view could reach.
    let (low, high) = (extents.iter().filter(|(_, taken)| *taken)).fold(
        (Vec2::splat(f32::INFINITY), Vec2::splat(f32::NEG_INFINITY)),
        |(low, high), (extent, _)| (low.min(extent.min), high.max(extent.max)),
    );
    let window = (least.max(high - half), most.min(low + half));
    let (least, most) = if low.is_finite() && window.0.cmple(window.1).all() {
        window
    } else {
        (least, most)
    };
    let extents: Vec<(Rect, bool)> = extents
        .into_iter()
        .filter(|(extent, _)| {
            extent.min.cmplt(most + half).all() && extent.max.cmpgt(least - half).all()
        })
        .collect();

    // Along each axis, the view rests as wanted, or with the edge of a place
    // on its edge: inside, with the margin or without it, or outside. Of
    // every pair of those, the nearest that does best is where it rests.
    let stops = |axis: usize| -> Vec<f32> {
        let half = half[axis];
        let mut stops = vec![flush[axis]];
        for (extent, _) in &extents {
            let (low, high) = (extent.min[axis], extent.max[axis]);
            stops.extend([
                low - margin + half,
                high + margin - half,
                low + half,
                high - half,
                low - half,
                high + half,
            ]);
        }
        for stop in &mut stops {
            *stop = stop.clamp(least[axis], most[axis]);
        }
        stops.sort_by(f32::total_cmp);
        stops.dedup();
        stops
    };
    // How a view resting at `center` fails: places taken left out or cut,
    // places cut, and the axes along which places taken stand nearer the
    // edge than the margin.
    let score = |center: Vec2| {
        let (from, to) = (center - half, center + half);
        let (mut taken_out, mut cut, mut taken_close) = (0, 0, 0);
        for (extent, taken) in &extents {
            let reached = extent.min.cmplt(to - SLOP).all() && extent.max.cmpgt(from + SLOP).all();
            let inside = extent.min.cmpge(from - SLOP).all() && extent.max.cmple(to + SLOP).all();
            cut += usize::from(reached && !inside);
            if *taken {
                taken_out += usize::from(!inside);
                // Each edge a place is too near counts, so a margin kept
                // across counts where one down cannot be.
                let close =
                    extent.min.cmplt(from + margin - SLOP) | extent.max.cmpgt(to - margin + SLOP);
                taken_close += close.bitmask().count_ones();
            }
        }
        (taken_out, cut, taken_close)
    };
    let (xs, ys) = (stops(0), stops(1));
    let mut best = (score(flush.clamp(least, most)), flush.clamp(least, most));
    for &x in &xs {
        for &y in &ys {
            let center = Vec2::new(x, y);
            let rank = score(center);
            let nearer = || center.distance_squared(flush) < best.1.distance_squared(flush);
            if rank < best.0 || (rank == best.0 && nearer()) {
                best = (rank, center);
            }
        }
    }
    best.1
}

/// The board as the camera frames it: the canvas, the map drawn on it, and
/// how far the fit may grow.
#[derive(bevy::ecs::system::SystemParam)]
struct BoardFrame<'w> {
    viewport: Res<'w, Viewport>,
    game_map: Res<'w, GameMap>,
    ceiling: Res<'w, FitCeiling>,
    cover: Option<Res<'w, BoardCover>>,
}

impl BoardFrame<'_> {
    /// How far the camera zooms on this board.
    fn limits(&self) -> ZoomLimits {
        ZoomLimits::new(&self.game_map, &self.viewport, *self.ceiling)
    }

    /// What the camera works within now, which every aim is resolved
    /// against.
    fn bounds(&self) -> Bounds<'_> {
        Bounds {
            viewport: &self.viewport,
            game_map: &self.game_map,
            limits: self.limits(),
            cover: self.cover.as_deref().copied().unwrap_or_default(),
        }
    }
}

/// The camera as the board's own gestures may put it back: what it shows,
/// whether it is still on its way somewhere, and a cut to a view it showed.
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct CameraCut<'w> {
    view: ResMut<'w, ViewTransform>,
    motion: Option<ResMut<'w, CameraMotion>>,
}

impl CameraCut<'_> {
    /// What the camera shows now.
    pub(crate) fn view(&self) -> ViewTransform {
        *self.view
    }

    /// Where the camera will be: the end of its flight, or where it is.
    pub(crate) fn destination(&self) -> ViewTransform {
        self.motion
            .as_ref()
            .map_or(*self.view, |motion| motion.destination(&self.view))
    }

    /// Whether the camera is on its way somewhere.
    pub(crate) fn is_flying(&self) -> bool {
        self.motion
            .as_ref()
            .is_some_and(|motion| motion.is_traveling())
    }

    /// Stop where the camera is going and show `pose` now, as it was. A
    /// wheel or pinch under way still settles once it stops.
    pub(crate) fn cut_to(&mut self, pose: ViewTransform) {
        match self.motion.as_mut() {
            Some(motion) => {
                let mut view = *self.view;
                motion.show(&mut view, pose, ViewMover::Board);
                if *self.view != view {
                    *self.view = view;
                }
            }
            None if *self.view != pose => *self.view = pose,
            None => {}
        }
    }
}

/// Where the camera is, how it moves, and the jumps it can undo: what a
/// command from the page moves.
#[derive(bevy::ecs::system::SystemParam)]
struct PageCamera<'w> {
    view: ResMut<'w, ViewTransform>,
    motion: ResMut<'w, CameraMotion>,
    view_to_restore: ResMut<'w, ViewToRestore>,
    whole_map: ResMut<'w, WholeMap>,
}

/// The view the last jump left, so Back can return to it.
///
/// A jump is a whole-map view or an exact zoom, which the player asked for
/// from somewhere other than the board and expects to undo in one press.
/// The pose belongs to the board it was taken on: it is dropped when the app
/// leaves the game, because every new board loads through that exit.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
struct ViewToRestore(Option<ViewTransform>);

/// Leave the board's jump for the board after it: the whole map left open,
/// and the view Back returns to. Only the same match sent again for the same
/// seat takes it (see [`reopen_kept_jump`]).
fn carry_jump(
    whole_map: Res<WholeMap>,
    view_to_restore: Res<ViewToRestore>,
    floor: Res<TouchFloorChecked>,
    mut kept: ResMut<KeptJump>,
) {
    *kept = KeptJump {
        whole_map_left: whole_map.left(),
        back_to: view_to_restore.0,
        touch_floor_checked: floor.0,
    };
}

/// Put back the jump of the board this one replaces, the same match sent
/// again for the same seat: it keeps its view, so a whole map it was showing
/// is still showing, and Back still leads out of it.
fn reopen_kept_jump(
    loading: Res<crate::loading::BoardLoading>,
    kept_jump: Res<KeptJump>,
    mut whole_map: ResMut<WholeMap>,
    mut view_to_restore: ResMut<ViewToRestore>,
    mut floor: ResMut<TouchFloorChecked>,
) {
    if !loading.keeps_jump() {
        return;
    }
    let kept = *kept_jump;
    if let Some(left) = kept.whole_map_left {
        whole_map.open(left);
    }
    view_to_restore.0 = kept.back_to;
    floor.0 = kept.touch_floor_checked;
}

/// A request to bring part of the board into view.
#[derive(Debug, Clone, Copy, PartialEq)]
enum HeldFocus {
    On(FocusBoardOn),
    Frame(FrameBoardOn),
}

/// A request waiting for the camera.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Waiting {
    Command(CameraCommand),
    Focus(HeldFocus),
}

impl Waiting {
    /// Whether it is a line picked in the log (see [`show_log_line`]).
    fn is_log_line(&self) -> bool {
        matches!(self, Self::Command(CameraCommand::ShowLogLine { .. }))
    }
}

/// Requests waiting for the camera, for the board they were made on: all
/// of them while the viewport is empty, and the places the viewer asked for
/// while their hand is on the camera. One queue, in the order they were
/// asked, so the later word is the one the camera ends on.
#[derive(Resource, Debug, Default)]
struct HeldCameraRequests {
    commands: Vec<Waiting>,
    /// The last opening asked for, with the board it was asked for (see
    /// [`crate::loading::BoardLoading::board`]), which waits for that board
    /// and is dropped with it.
    opening: Option<(u32, f32)>,
}

/// Let go of the requests held for the board being left. Only an opening is
/// kept, which was asked for the board to come.
fn let_go_of_held_requests(mut held: ResMut<HeldCameraRequests>) {
    held.commands.clear();
}

/// The last [`BoardView`] sent, so an unchanged view is not sent again.
///
/// Dropped with the board, like [`ViewToRestore`], so the first view of the
/// next board is always sent even when it happens to match the last one.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
struct SentBoardView(Option<BoardView>);

/// The center before the last device-pixel snap, and the snapped center.
///
/// A pan or a zoom adds to the center the player steered, not to the snapped
/// one, so a drag of a fraction of a device pixel a frame still moves the
/// board, and the board stays under the pointer.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
struct SnappedCenter(Option<(Vec2, Vec2)>);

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

/// What the camera shows of the board, or `None` before there is a map. It
/// says the whole map is closed and the view at rest: whether it is open,
/// and how the view moves, are the caller's to say.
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
    let limits = ZoomLimits::new(game_map, viewport, ceiling);

    Some(BoardView {
        scale: camera_scale,
        fit_scale: limits.fit,
        max_scale: limits.max,
        touch_floor_scale: touch_floor_scale(),
        whole_map: false,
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
        motion: None,
        scaled_by: ViewMover::Board,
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

/// Set the scale to `target_scale`, within `limits`, keeping the board under
/// `viewport_position` still.
fn zoom_camera_at_viewport_position(
    view: &mut ViewTransform,
    viewport: &Viewport,
    limits: &ZoomLimits,
    viewport_position: Vec2,
    target_scale: f32,
) {
    let before = view.viewport_to_world(viewport, viewport_position);
    view.scale = limits.clamp(target_scale);
    let after = view.viewport_to_world(viewport, viewport_position);
    view.center += before - after;
}

/// The pose `view` reaches by zooming to `scale` about `anchor`, kept on the
/// map.
fn zoomed_pose(
    view: &ViewTransform,
    viewport: &Viewport,
    game_map: &GameMap,
    limits: &ZoomLimits,
    anchor: Vec2,
    scale: f32,
) -> ViewTransform {
    let mut to = *view;
    zoom_camera_at_viewport_position(&mut to, viewport, limits, anchor, scale);
    to.center = keep_center_on_map(to.center, game_map, viewport, to.scale);
    to
}

/// How long a zoom takes, or zero when the viewer asked for less motion.
fn zoom_ease(reduced_motion: &ReducedMotion) -> f32 {
    if reduced_motion.0 {
        0.0
    } else {
        ZOOM_EASE_SECS
    }
}

/// Step `steps` zoom stops from where the camera is heading, about `anchor`.
/// A key during a gesture takes over from it.
///
/// The stop is the viewer's: a flight to it lands on it, or, should the
/// limits change on the way, on the resting scale nearest it that still
/// steps the way the key did.
fn step_zoom(
    steps: i32,
    anchor: Vec2,
    bounds: &Bounds,
    reduced_motion: &ReducedMotion,
    motion: &mut CameraMotion,
    view: &mut ViewTransform,
) {
    // From where the camera is heading, so a step during a slide or another
    // step lands where those were going, zoomed about the anchor.
    let heading = motion.destination(view);
    // A zoom on the way to a place the viewer asked for is still on its way
    // there, only closer: the board's follows leave it be as they left the
    // place.
    let placing = motion.is_placing();
    let stop = bounds.limits.step(heading.scale, steps);
    let aim = Aim::new(
        ScaleAim::Step {
            from: heading.scale,
            stop,
        },
        Place::About {
            from: heading,
            anchor,
        },
    );
    fly_to(
        aim,
        zoom_ease(reduced_motion),
        ViewMover::Viewer,
        bounds,
        motion,
        view,
    );
    if placing {
        motion.mark_asked();
    }
}

/// Restore the center the last snap moved, unless something else has moved
/// the camera since.
fn unsnap_camera(snapped: Res<SnappedCenter>, mut view: ResMut<ViewTransform>) {
    if let Some((precise, at)) = snapped.0
        && view.center == at
    {
        view.bypass_change_detection().center = precise;
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_camera_scaling(
    keyboard_input: Res<ButtonInput<KeyCode>>,
    board: BoardFrame<'_>,
    pointer: Res<PointerPosition>,
    reduced_motion: Res<ReducedMotion>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
    mut wheel_reader: MessageReader<MouseWheel>,
    mut taken: Option<ResMut<CameraTaken>>,
) {
    let viewport = board.viewport.as_ref();
    let bounds = board.bounds();
    let limits = bounds.limits;

    let steps = i32::from(keyboard_input.just_pressed(KeyCode::Equal))
        - i32::from(keyboard_input.just_pressed(KeyCode::Minus));
    if steps != 0 {
        if let Some(taken) = taken.as_deref_mut() {
            taken.take();
        }
        motion.player_moved();
        step_zoom(
            steps,
            viewport.center(),
            &bounds,
            &reduced_motion,
            &mut motion,
            &mut view,
        );
    }

    for wheel in wheel_reader.read() {
        // A sideways swipe zooms nothing, and leaves a move under way alone.
        if wheel.y == 0.0 {
            continue;
        }
        // The wheel moves the board itself, at once: the settle comes when it
        // stops. It moves the scale on screen, so it starts there: a flight
        // it cancels never reached its end. The scale shown is within this
        // frame's limits already (see `hold_camera_to_limits`), so the wheel zooms,
        // and is credited, only from there.
        let rate = match wheel.unit {
            MouseScrollUnit::Line => TOUCH_WHEEL_LINE_ZOOM_RATE,
            MouseScrollUnit::Pixel => TOUCH_WHEEL_PIXEL_ZOOM_RATE,
        };
        let shown = view.scale;
        let target = shown * (-wheel.y * rate).exp();
        let anchor = pointer.0.unwrap_or_else(|| viewport.center());
        motion.zoom_by_hand(shown, anchor);

        zoom_camera_at_viewport_position(&mut view, viewport, &limits, anchor, target);
        motion.rescale(shown, view.scale, ViewMover::Viewer);
    }
}

/// Follow the fingers on the board: a finger coming down, or a mouse button
/// on a device that has both, catches a glide (whether that press also acts
/// is the gesture recognizer's to say; see [`CameraMotion::is_catchable`]),
/// and two fingers pinch.
fn handle_touch_camera(
    board: BoardFrame<'_>,
    mut motion: ResMut<CameraMotion>,
    // A board drawn without a mouse has no buttons to read.
    buttons: Option<MessageReader<MouseButtonInput>>,
    mut touch_reader: MessageReader<TouchInput>,
    mut touch_state: ResMut<TouchCameraState>,
    mut view: ResMut<ViewTransform>,
) {
    let viewport = board.viewport.as_ref();
    if buttons.is_some_and(|mut buttons| {
        buttons
            .read()
            .any(|button| button.state == ButtonState::Pressed)
    }) {
        motion.stop_glide();
    }

    let mut changed = false;
    let mut contact_set_changed = false;
    for touch in touch_reader.read() {
        changed = true;
        match touch.phase {
            TouchPhase::Started => {
                contact_set_changed = true;
                motion.stop_glide();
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
        // A pinch ends when it is no longer two fingers, and settles then.
        if touch_state.contacts.len() != 2 {
            motion.end_pinch();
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
            // From the scale on screen, as the wheel does, within this
            // frame's limits already.
            let limits = board.limits();
            let shown = view.scale;
            motion.pinch(shown, current_centroid);
            let target = shown * current_distance / previous_distance;
            let before = view.viewport_to_world(viewport, previous_centroid);

            view.scale = limits.clamp(target);
            motion.rescale(shown, view.scale, ViewMover::Viewer);

            let after = view.viewport_to_world(viewport, current_centroid);
            view.center += before - after;
        }
    }

    for contact in touch_state.contacts.values_mut() {
        contact.previous_position = contact.position;
    }
}

/// Keep [`CameraTaken`] told whether a finger is on the board.
///
/// A finger that lands while the board slides to show another seat's move
/// stops the slide where it is, so the board does not move under it. A zoom
/// still settling goes on, even one a follow carries, and so does a slide of
/// a camera the player took. Any other slide, such as one that keeps the
/// board clear of a cover, is left to land.
fn hold_follow_under_fingers(
    touches: Res<TouchCameraState>,
    time: Option<Res<Time>>,
    mut taken: ResMut<CameraTaken>,
    mut motion: ResMut<CameraMotion>,
) {
    let touching = !touches.contacts.is_empty();
    if touching == taken.touching {
        return;
    }
    let now = time.map_or(std::time::Duration::ZERO, |time| time.elapsed());
    taken.touch(touching, now);
    if touching && taken.is_watching() && !taken.is_taken() {
        motion.stop_following();
    }
}

/// What a finger letting go of the board needs to fling it: the clock, the
/// trail the finger left, and whatever keeps the board from gliding.
#[derive(bevy::ecs::system::SystemParam)]
struct Fling<'w> {
    time: Option<Res<'w, Time>>,
    trail: ResMut<'w, FingerTrail>,
    reduced_motion: Res<'w, ReducedMotion>,
    whole_map: Res<'w, WholeMap>,
    touches: Res<'w, TouchCameraState>,
}

impl Fling<'_> {
    fn now(&self) -> std::time::Duration {
        self.time
            .as_ref()
            .map_or(std::time::Duration::ZERO, |time| time.elapsed())
    }
}

/// Pan on any drag the play machine did not claim for a unit.
///
/// This is the whole of pointer panning, for mouse and finger alike. The left
/// button used to pan and commit a tile at the same time, because the click
/// fired on press while the pan ran on the same button; a drag now commits
/// nothing, and a tap is the only thing that does.
///
/// A finger that lets go of the board while it moves flings it: the board
/// glides on the way the finger was going and slows to a stop (see
/// [`plan_glide`]). Only a finger's pan does; a mouse drag stops where it
/// lets go, and a unit's drag, the editor's brush and a pinch move no board
/// to fling. Nor does the board glide under reduced motion or on the whole
/// map. A board let go past its edge springs back to it (see
/// [`keep_view_on_map`]).
#[allow(clippy::too_many_arguments)]
fn pan_camera_on_unclaimed_drag(
    owner: Res<DragOwner>,
    viewport: Option<Res<Viewport>>,
    board: Option<(Res<GameMap>, Res<Viewport>)>,
    cover: Res<BoardCover>,
    mut motion: ResMut<CameraMotion>,
    mut gestures: MessageReader<PointerGesture>,
    mut view: ResMut<ViewTransform>,
    mut fling: Fling<'_>,
) {
    if *owner != DragOwner::Camera {
        gestures.clear();
        motion.let_go();
        fling.trail.forget();
        return;
    }

    // A drag starts and ends with no view to pan, so a release while the
    // canvas is empty still lets go; only the moves wait for a view.
    let no_area = viewport.is_some_and(|viewport| viewport.is_empty());
    let now = fling.now();
    for gesture in gestures.read() {
        match gesture.kind {
            PointerGestureKind::DragStart => {
                motion.hold();
                if gesture.coarse {
                    fling.trail.follow(now);
                } else {
                    fling.trail.forget();
                }
            }
            PointerGestureKind::DragEnd => {
                // A zoom still settling, from a wheel or a key, is left to
                // land.
                let zooming = motion.let_go();
                let release = fling.trail.let_go(now);
                if let Some(release) = release.filter(|_| !no_area && !zooming) {
                    fling_board(release, board.as_ref(), &cover, &fling, &mut motion, &view);
                }
            }
            PointerGestureKind::DragCancel => {
                motion.let_go();
                fling.trail.forget();
            }
            PointerGestureKind::Tap => {}
            PointerGestureKind::DragMove => {}
        }
        if gesture.kind != PointerGestureKind::DragMove || no_area {
            continue;
        }
        let world_delta =
            viewport_delta_to_world_delta(gesture.delta, view.world_units_per_pixel());
        let pulled = view.center - world_delta;
        // The finger's own way, as the edge lets it pull the board or not.
        fling.trail.pulled -= world_delta;
        fling.trail.note(now);
        view.center = match &board {
            Some((game_map, viewport)) => {
                let reach = below_cover(
                    edge_reach(game_map, viewport, view.scale),
                    cover.world(viewport, view.scale),
                );
                stretch_past_edge(view.center, pulled, reach)
            }
            None => pulled,
        };
        // A zoom settling under the drag carries on, carried by it. A
        // player who pans has taken the wheel: any other flight would drag
        // the view back out from under them, and is dropped.
        // The edge holds the zoom as it holds the view at rest.
        let shift = viewport_delta_to_world_delta(gesture.delta, 1.0);
        motion.dragged(shift, |pose| match &board {
            Some((game_map, viewport)) => {
                keep_center_on_map(pose.center, game_map, viewport, pose.scale)
            }
            None => pose.center,
        });
    }
}

/// Send the board gliding from a finger let go as `release` says, unless it
/// may not glide or the finger was too slow.
fn fling_board(
    release: Release,
    board: Option<&(Res<GameMap>, Res<Viewport>)>,
    cover: &BoardCover,
    fling: &Fling<'_>,
    motion: &mut CameraMotion,
    view: &ViewTransform,
) {
    let Some((game_map, viewport)) = board else {
        return;
    };
    // Nor does the board glide from under another finger still down, one
    // that came down as this one lifted: it was not there to catch it.
    let touched = !fling.touches.contacts.is_empty();
    if fling.reduced_motion.0 || fling.whole_map.is_open() || touched {
        return;
    }
    let reach = below_cover(
        edge_reach(game_map, viewport, view.scale),
        cover.world(viewport, view.scale),
    );
    let Some(mut glide) = plan_glide(view.center, release.velocity, view.scale, reach) else {
        return;
    };
    glide.under_way = !release.with_last_move;
    motion.glide(view, glide);
    // The fling takes the camera in `apply_camera_commands`, later this
    // frame, as every frame the player holds it does.
}

/// Whether this board has been brought up to the touch floor for a coarse
/// pointer yet. Dropped with the board.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
struct TouchFloorChecked(bool);

/// Bring the board up to the touch floor as it opens on a coarse pointer.
///
/// The default zoom is chosen for a mouse, and on a phone it is the trap this
/// whole pass exists to remove: the zoom that lets a player see the battlefield
/// is the zoom at which they cannot reliably touch it. The page says whether
/// its pointer is coarse before the board loads, so the board opens at the
/// floor and the first touch acts like any other. A coarse pointer the page
/// did not report shows itself by its first touch instead; the board grows
/// about that finger, so the tile under it stays and the tap still lands on
/// it.
///
/// A tap that asked shows its tile whole with the ring of tiles about it,
/// units standing on them included, and cuts no unit at the view's edge, as
/// an opening does (see [`open_on_places`]): a tap at the map's edge, or in
/// the band past it, would otherwise leave its neighbors half out of view.
#[allow(clippy::too_many_arguments)]
fn apply_touch_floor_on_first_board(
    coarse: Res<PointerIsCoarse>,
    mut checked: ResMut<TouchFloorChecked>,
    mut requests: MessageReader<ReturnToTouchFloor>,
    mut touches: MessageReader<TouchInput>,
    board: BoardFrame<'_>,
    units: Query<(&MapPosition, &Visibility), With<Unit>>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
) {
    let request = requests.read().last().copied();
    let touched = touches
        .read()
        .filter(|touch| touch.phase == TouchPhase::Started)
        .last()
        .map(|touch| touch.position);
    let opening = coarse.0 && !std::mem::replace(&mut checked.0, true);
    if (request.is_none() && !opening) || !view.is_below_touch_floor() {
        return;
    }
    let viewport = board.viewport.as_ref();
    let limits = board.limits();

    // A tap that asked keeps its tile under the finger, as far as showing it
    // whole allows (below), and so does the touch that first showed the
    // pointer is coarse. A board opening grows
    // about its middle, which is what it opened on.
    let anchor = request
        .and_then(|request| tile_center_on_map(request.tile, &board.game_map))
        .map(|world| view.world_to_viewport(viewport, world))
        .or(touched)
        .unwrap_or_else(|| viewport.center());
    let mut to = *view;
    zoom_camera_at_viewport_position(
        &mut to,
        viewport,
        &limits,
        anchor,
        limits.rest_at_or_above(touch_floor_scale()),
    );
    if let Some(request) = request {
        let shown = units
            .iter()
            .filter(|(_, visibility)| **visibility != Visibility::Hidden)
            .filter_map(|(position, _)| tile_center_on_map(position.position(), &board.game_map))
            .map(|place| (place_extent(place), false));
        let extents = tile_ring(request.tile, &board.game_map)
            .map(|place| (place_extent(place), true))
            .chain(shown)
            .collect();
        to.center = rest_showing(to.center, extents, 0.0, &board.game_map, viewport, to.scale);
    }
    // The board gives a finger tiles big enough to tap: it is no zoom of
    // the player's, and ends any.
    motion.cut(&mut view, to, ViewMover::Board);
}

/// The centers of `tile` and the tiles about it that lie on the map.
fn tile_ring(tile: Pos, game_map: &GameMap) -> impl Iterator<Item = Vec2> + '_ {
    (-1..=1)
        .flat_map(move |dy| (-1..=1).map(move |dx| (dx, dy)))
        .filter_map(move |(dx, dy)| {
            let x = u8::try_from(i16::from(tile.x) + dx).ok()?;
            let y = u8::try_from(i16::from(tile.y) + dy).ok()?;
            tile_center_on_map(Pos::new(x, y), game_map)
        })
}

/// Do what the page asked of the camera, then answer the board's ask to
/// follow a step.
///
/// A zoom step, the whole map, Back and an eased [`CameraCommand::CenterOn`]
/// slide there; [`CameraCommand::ZoomTo`] lands this frame, as the page asked
/// for a view, not a journey. Under reduced motion everything lands at once.
///
/// Commands sent while the viewport is empty wait for it, and so does a
/// place asked for while the player's hand is on the camera (see [`Hold`]).
/// A follow asked for with no view to show it in is turned down.
#[allow(clippy::too_many_arguments)]
fn apply_camera_commands(
    mut requests: MessageReader<CameraCommand>,
    mut held: ResMut<HeldCameraRequests>,
    mut asked: ResMut<FollowAsked>,
    board: BoardFrame<'_>,
    reduced_motion: Res<ReducedMotion>,
    camera: PageCamera<'_>,
    mut home: ResMut<BoardHome>,
    coarse: Option<Res<PointerIsCoarse>>,
    load: Option<Res<crate::loading::BoardLoading>>,
    mut taken: Option<ResMut<CameraTaken>>,
    time: Option<Res<Time>>,
) {
    let PageCamera {
        mut view,
        mut motion,
        mut view_to_restore,
        mut whole_map,
    } = camera;
    let coarse = coarse.is_some_and(|coarse| coarse.0);
    // The board asked for last, taken before anything of the frame reads it.
    let latest = load
        .as_deref()
        .map_or(0, crate::loading::BoardLoading::board);
    let loading = load
        .as_deref()
        .is_some_and(crate::loading::BoardLoading::is_loading);
    for request in requests.read().copied() {
        match request {
            CameraCommand::OpenView { scale } => {
                held.opening = Some((latest, scale));
            }
            request => {
                if request.is_players() {
                    motion.player_moved();
                }
                held.commands.push(Waiting::Command(request));
            }
        }
    }
    let follow = asked.step.take();
    if board.viewport.is_empty() {
        return;
    }
    // An opening asked for as a board loads is that board's, and waits for
    // it: shown on the board being left, it would open nothing. One whose
    // board was itself replaced before it arrived has nothing to open.
    if !loading
        && let Some((asked_for, scale)) = held.opening.take()
        && asked_for == latest
    {
        held.commands
            .insert(0, Waiting::Command(CameraCommand::OpenView { scale }));
    }
    let now = time
        .as_ref()
        .map_or(std::time::Duration::ZERO, |time| time.elapsed());
    let hold_now = |motion: &CameraMotion, taken: Option<&CameraTaken>, whole_map: &WholeMap| {
        hold(motion, taken, whole_map.is_open(), now)
    };
    // Whether the player moves the camera, a drag or pinch read this frame
    // included: a turn is framed before the camera reads them.
    let steering = hold_now(&motion, taken.as_deref(), &whole_map).moves_with_player();
    if steering {
        home.settle();
    }
    // A request of the player's takes the camera before any is applied, so
    // a follow read in the same frame is dropped.
    let players = |waiting: &Waiting| match waiting {
        Waiting::Command(command) => command.is_players(),
        Waiting::Focus(_) => true,
    };
    if (steering || held.commands.iter().any(players))
        && let Some(taken) = taken.as_deref_mut()
    {
        taken.take();
    }
    let viewport = board.viewport.as_ref();
    let game_map = board.game_map.as_ref();
    let bounds = board.bounds();
    let limits = bounds.limits;
    let ease = zoom_ease(&reduced_motion);

    // Whether a place the viewer asked for was gone to this frame: the
    // board's follow read with it is the earlier word, and is dropped.
    let mut placed = false;
    let mut waiting = Vec::new();
    for asked_for in std::mem::take(&mut held.commands) {
        // A place asked for under the player's hand is gone to once it lets
        // go, from where it left the board. Whatever else the player asks
        // goes in the order asked, behind anything of theirs still waiting:
        // a zoom button or the whole map gone to ahead of a waiting place
        // would end a wheel or pinch partway through the queue, and the
        // place would then take the view from the later word. The board's
        // own commands are decided at once.
        let (place, players) = match asked_for {
            Waiting::Command(command) => (command.is_place(), command.is_players()),
            Waiting::Focus(_) => (true, true),
        };
        if (players && !waiting.is_empty())
            || (place && hold_now(&motion, taken.as_deref(), &whole_map).holds_places())
        {
            waiting.push(asked_for);
            continue;
        }
        let request = match asked_for {
            Waiting::Command(command) => command,
            Waiting::Focus(focus) => {
                home.settle();
                placed |= go_to_focus(
                    focus,
                    &bounds,
                    whole_map.is_open(),
                    &reduced_motion,
                    &mut motion,
                    &mut view,
                );
                continue;
            }
        };
        // What a jump leaves is where the camera was heading.
        let current = motion.destination(&view);
        if !matches!(request, CameraCommand::OpenView { .. }) {
            home.settle();
        }
        let by = request.mover();
        match request {
            CameraCommand::ZoomStep { steps, anchor } => {
                step_zoom(
                    steps,
                    anchor.unwrap_or_else(|| viewport.center()),
                    &bounds,
                    &reduced_motion,
                    &mut motion,
                    &mut view,
                );
            }
            CameraCommand::FitBoard | CameraCommand::FitNewBoard => {
                if request == CameraCommand::FitNewBoard {
                    // A board of a new shape has no view to go back to: the
                    // one left, and its outline, were on the old board.
                    view_to_restore.0 = None;
                    whole_map.close();
                }
                // A second press while the whole map is open keeps the view
                // Back returns to, rather than taking the whole map's own.
                if request == CameraCommand::FitBoard && !whole_map.is_open() {
                    view_to_restore.0 = Some(current);
                    whole_map.open(WholeMap::view_rect(&current, viewport));
                }
                // The whole map, wherever the fit is when it lands.
                let aim = Aim::new(ScaleAim::Fit, Place::Center(MAP_CENTER_WORLD));
                fly_to(aim, ease, by, &bounds, &mut motion, &mut view);
            }
            CameraCommand::ZoomTo { scale, tile } => {
                if !scale.is_finite() || scale <= 0.0 {
                    continue;
                }
                view_to_restore.0 = Some(current);
                whole_map.close();
                let scale = limits.nearest_rest(scale);
                let mut to = *view;
                match tile.and_then(|tile| tile_center_on_map(tile, game_map)) {
                    Some(center) => to = ViewTransform { scale, center },
                    None => zoom_camera_at_viewport_position(
                        &mut to,
                        viewport,
                        &limits,
                        viewport.center(),
                        scale,
                    ),
                }
                motion.cut(&mut view, to, by);
            }
            CameraCommand::CenterOn { tile, ease } => {
                let Some(center) = tile_center_on_map(tile, game_map) else {
                    continue;
                };
                let place = Place::Show {
                    from: current.center,
                    world: center,
                };
                let scale = scale_aim(&motion, &view, whole_map.is_open());
                let ease = ease && !reduced_motion.0;
                head_for(place, scale, ease, by, &bounds, &mut motion, &mut view);
                motion.mark_asked();
                placed = true;
            }
            CameraCommand::Frame { center, ease } => {
                // A turn framed as the player takes hold of the board is
                // dropped, as it is when they had hold of it a frame earlier,
                // and so is one on the way to a place they asked for.
                if !hold_now(&motion, taken.as_deref(), &whole_map).lets_board_frame() {
                    continue;
                }
                let place = Place::Center(keep_center_on_map(
                    center,
                    game_map,
                    viewport,
                    current.scale,
                ));
                let scale = scale_aim(&motion, &view, whole_map.is_open());
                let ease = ease && !reduced_motion.0;
                head_for(place, scale, ease, by, &bounds, &mut motion, &mut view);
            }
            CameraCommand::RestoreView => {
                whole_map.close();
                let Some(pose) = view_to_restore.0.take() else {
                    continue;
                };
                let aim = Aim::new(ScaleAim::Near(pose.scale), Place::Center(pose.center));
                fly_to(aim, ease, by, &bounds, &mut motion, &mut view);
                motion.mark_asked();
                placed = true;
            }
            CameraCommand::ShowLogLine { area } => {
                // Cut to, unless it is on screen by then.
                let shown = Rect::from_center_size(current.center, viewport.size / current.scale);
                let Some(world) = follow_target(area, shown, FOLLOW_MARGIN_TILES * TILE_SIZE)
                else {
                    continue;
                };
                let place = Place::Show {
                    from: current.center,
                    world,
                };
                let scale = scale_aim(&motion, &view, whole_map.is_open());
                head_for(place, scale, false, by, &bounds, &mut motion, &mut view);
                placed = true;
            }
            CameraCommand::OpenView { scale } => {
                if !scale.is_finite() || scale <= 0.0 {
                    continue;
                }
                let mut scale = limits.nearest_rest(scale);
                // A finger opens no smaller than it can work at.
                if coarse && scale < touch_floor_scale() {
                    scale = limits.rest_at_or_above(touch_floor_scale());
                }
                let opening = !home.opened;
                let anchor = home.anchor;
                let framed = std::mem::take(&mut home.places).and_then(|places| {
                    let framed = frame_places(&places, anchor, viewport.size / scale)?;
                    Some(open_on_places(framed, &places, game_map, viewport, scale))
                });
                home.settle();
                // Once the board has opened only the scale changes: the view
                // stays where the player was looking.
                let center = match framed {
                    Some(framed) => framed,
                    None if opening => level_rows(MAP_CENTER_WORLD, &[], game_map, viewport, scale),
                    None => keep_center_on_map(current.center, game_map, viewport, scale),
                };
                motion.cut(&mut view, ViewTransform { scale, center }, by);
            }
        }
    }
    held.commands = waiting;

    if let Some((target, secs)) = follow {
        // Anything that holds the camera turns the follow down, and so does
        // a place the viewer asked for and was taken to this frame.
        let free = hold_now(&motion, taken.as_deref(), &whole_map).lets_board_follow();
        let followed = free
            && !placed
            && answer_follow(
                target,
                secs,
                scale_aim(&motion, &view, false),
                &bounds,
                &reduced_motion,
                &mut motion,
                &mut view,
            );
        // The view has been taken to the step: a home framed again as the
        // canvas changes size would take it back before it got there. A
        // follow that moves nothing leaves the home on screen to be framed.
        if followed {
            home.settle();
        }
    }

    // A home named since is framed now at the scale the camera has, cut
    // rather than flown: the board is only now in place to look at. Until
    // the board opens, a view that changes size frames it again: the canvas
    // a board loads into can still be taking its place on the page, and a
    // board the page does not open, as on a narrow one, opens on what the
    // view shows once it has.
    let shows = viewport.size / view.scale.max(f32::EPSILON);
    let reframe = !home.opened && home.places.is_some() && home.framed_in != Some(shows);
    if std::mem::take(&mut home.fresh) || reframe {
        let framed = home.places.as_deref().and_then(|places| {
            let framed = frame_places(places, home.anchor, shows)?;
            Some(open_on_places(
                framed, places, game_map, viewport, view.scale,
            ))
        });
        match framed {
            Some(center) => {
                let to = ViewTransform {
                    center,
                    scale: view.scale,
                };
                motion.show(&mut view, to, ViewMover::Board);
            }
            // Nothing to frame stops the camera where it stands.
            None => {
                let here = *view;
                motion.show(view.bypass_change_detection(), here, ViewMover::Board);
            }
        }
        home.framed_in = Some(shows);
        // A board that has already opened has no opening left to frame it.
        if home.opened {
            home.places = None;
        }
    }
}

/// Answer the board's ask to bring `target` into view as it shows a step,
/// sliding there over `secs` at the scale `scale` means, once nothing holds
/// the camera (see [`Hold`]) and no place the viewer asked for was gone to
/// in the same frame.
///
/// Near the map's edge the view stops at the edge, as [`FocusBoardOn`]
/// does, and a step it shows already from there, or a slide shorter than
/// half a pixel, moves nothing. Reduced motion lands it at once, as does a
/// `secs` of zero.
///
/// Whether the camera follows, sliding or landing.
fn answer_follow(
    target: Vec2,
    secs: f32,
    scale: ScaleAim,
    bounds: &Bounds,
    reduced_motion: &ReducedMotion,
    motion: &mut CameraMotion,
    view: &mut ViewTransform,
) -> bool {
    let current = motion.destination(view);
    let aim = Aim::new(
        scale,
        Place::Show {
            from: current.center,
            world: target,
        },
    );
    let to = bounds.resolve(&aim);
    if to.center.distance(current.center) * current.scale < 0.5 {
        return false;
    }
    let secs = if reduced_motion.0 || !secs.is_finite() {
        0.0
    } else {
        secs.max(0.0)
    };
    motion.fly(view, to, aim, secs, ViewMover::Follow);
    true
}

/// Hold the camera to what it works within this frame: the canvas, its
/// pixel ratio, the zoom limits and the cover, whichever changed.
///
/// Every move keeps what it was meant to show (see [`aim`]), and this is the
/// one place it is resolved again, every frame, before anything reads the
/// camera or moves it:
///
/// - A flight lands where its aim is now: the whole map at the fit there is
///   now, a zoom step on the stop nearest it, a tile shown as the new canvas
///   shows it. A scale the change moved is the board's.
/// - A wheel or pinch under way zooms on from within the limits, as if it
///   had started there, and the scale it shows is brought within them: what
///   the change took up is no zoom of the viewer's to report or settle on.
/// - A camera standing at a scale it no longer rests at goes to the nearest
///   it does, about the middle of the canvas, and an open whole map stays
///   whole at the new fit: the board's choice, not the viewer's.
/// - A glide was planned to the old edges: it would glide past the new one
///   and jump back, or rest short of it. It stops where it is. One a cover
///   shut out of the room it was gliding into is let go there, and springs
///   back to the new edge as a board a drag let go there does. A cover that
///   only adds room leaves the glide be, and is framed once it rests.
/// - On a canvas of a new size or pixel ratio, under new limits or a new
///   cover, the whole map outlines the view Back now returns to.
///
/// So a resize, a new pixel ratio or new limits under any move needs no rule
/// of its own, and the wheel, the pinch and the page's commands later this
/// frame work from a camera already within them.
#[allow(clippy::too_many_arguments)]
fn hold_camera_to_limits(
    board: BoardFrame<'_>,
    whole_map: ResMut<WholeMap>,
    view_to_restore: Res<ViewToRestore>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
    // The limits the last frame worked within. Kept across boards: a new
    // board's first frame compares against the last board's, which can only
    // stop a glide, and a new board has none.
    mut last: Local<Option<ZoomLimits>>,
) {
    let bounds = board.bounds();
    let limits = bounds.limits;
    let viewport = board.viewport.as_ref();
    let new_canvas = board.viewport.is_changed();
    let new_limits = last.replace(limits).is_some_and(|before| before != limits);
    let new_cover = board.cover.as_ref().is_some_and(|cover| cover.is_changed());

    if let Some(end) = motion.glide_end() {
        let shut_out = new_cover && {
            let reach = bounds.rest_reach(end.scale);
            is_past(end.center - MAP_CENTER_WORLD, widen(reach, 0.01))
        };
        if shut_out {
            motion.release_glide();
        } else if new_canvas || new_limits {
            motion.stop_glide();
        }
    }

    // Read first: a camera within its limits is marked changed by none of
    // this.
    if motion.retargets(|aim| bounds.resolve(aim)) {
        motion.retarget(|aim| bounds.resolve(aim));
    }
    if motion.is_gesture_outside(limits.fit, limits.max) {
        motion.keep_gesture_within(limits.fit, limits.max);
    }
    if motion.gesture().is_some() && limits.clamp(view.scale) != view.scale {
        let shown = view.scale;
        zoom_camera_at_viewport_position(
            &mut view,
            viewport,
            &limits,
            viewport.center(),
            limits.clamp(shown),
        );
        motion.rescale(shown, view.scale, ViewMover::Board);
    }
    if motion.stands() {
        let aim = if whole_map.is_open() {
            ScaleAim::Fit
        } else {
            ScaleAim::Near(view.scale)
        };
        let scale = bounds.scale(aim);
        if scale != view.scale {
            let shown = view.scale;
            zoom_camera_at_viewport_position(
                &mut view,
                viewport,
                &limits,
                viewport.center(),
                scale,
            );
            motion.rescale(shown, scale, ViewMover::Board);
        }
    }

    outline_back_on_new_bounds(
        new_canvas || new_limits || new_cover,
        &bounds,
        &view_to_restore,
        whole_map,
    );
}

/// Outline, on a canvas of a new size or pixel ratio, under new limits or
/// a new cover, the view Back now returns to: the pose kept shows more or
/// less of the map than it did when the whole map was opened, rests at
/// another scale, or is kept to another reach.
fn outline_back_on_new_bounds(
    new_bounds: bool,
    bounds: &Bounds,
    view_to_restore: &ViewToRestore,
    mut whole_map: ResMut<WholeMap>,
) {
    if !new_bounds || !whole_map.is_open() {
        return;
    }
    let Some(pose) = view_to_restore.0 else {
        return;
    };
    // Where Back lands: at the scale it rests at, kept within the reach.
    let back = Aim::new(ScaleAim::Near(pose.scale), Place::Center(pose.center));
    let back = bounds.resolve(&back);
    whole_map.open(WholeMap::view_rect(&back, bounds.viewport));
}

/// Land a flight under way, and stop a glide where it is, as the viewer
/// turns reduced motion on: every move would have landed at once had it been
/// on when the move began. A wheel or pinch is the viewer's own hand, and
/// goes on.
fn land_on_reduced_motion(
    reduced_motion: Res<ReducedMotion>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
) {
    if !reduced_motion.is_changed() || !reduced_motion.0 {
        return;
    }
    if motion.is_gliding() {
        motion.stop_glide();
    } else if let Some(flight) = motion.flight().copied() {
        motion.cut(&mut view, flight.to, flight.by);
    }
}

/// Land a follow under way at once while the canvas has no area: with no
/// view to slide in, it would stand still, and the step it shows, and every
/// step after it, would wait on it until the canvas came back.
fn land_follow_without_a_view(
    viewport: Res<Viewport>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
) {
    if !viewport.is_empty() || !motion.is_following() {
        return;
    }
    if let Some(flight) = motion.flight().copied() {
        motion.cut(&mut view, flight.to, flight.by);
    }
}

/// Bring the cursor or a selection into view as it is asked for, unless it
/// must wait: while the viewport is empty, under the player's hand, or
/// behind a place asked for before it that still waits (see
/// [`HeldCameraRequests`]). Only the newest focus waits: the cursor's last
/// word is the one that counts.
#[allow(clippy::too_many_arguments)]
fn accept_focus_requests(
    mut requests: MessageReader<FocusBoardOn>,
    mut frames: MessageReader<FrameBoardOn>,
    mut held: ResMut<HeldCameraRequests>,
    reduced_motion: Res<ReducedMotion>,
    board: BoardFrame<'_>,
    whole_map: Res<WholeMap>,
    mut motion: ResMut<CameraMotion>,
    mut home: ResMut<BoardHome>,
    mut view: ResMut<ViewTransform>,
    mut taken: Option<ResMut<CameraTaken>>,
    time: Option<Res<Time>>,
) {
    // A selection frames after any focus the same frame, which is the
    // later word.
    let asked = requests
        .read()
        .last()
        .map(|request| HeldFocus::On(*request));
    let framed = frames
        .read()
        .last()
        .map(|request| HeldFocus::Frame(*request));
    let Some(request) = framed.or(asked) else {
        return;
    };
    home.settle();
    motion.player_moved();
    // The keyboard's cursor, or a unit the player picked up, taking the
    // view with it.
    if let Some(taken) = taken.as_deref_mut() {
        taken.take();
    }
    let now = time.map_or(std::time::Duration::ZERO, |time| time.elapsed());
    // Behind a place still waiting, it waits its turn.
    let waits = board.viewport.is_empty()
        || !held.commands.is_empty()
        || hold(&motion, taken.as_deref(), whole_map.is_open(), now).holds_places();
    if waits {
        held.commands
            .retain(|waiting| !matches!(waiting, Waiting::Focus(_)));
        held.commands.push(Waiting::Focus(request));
        return;
    }
    go_to_focus(
        request,
        &board.bounds(),
        whole_map.is_open(),
        &reduced_motion,
        &mut motion,
        &mut view,
    );
}

/// Bring `request`, the cursor or a selection, into view from where the
/// camera is heading, sliding there unless reduced motion: a place the
/// viewer asked for. Whether the camera moves: a range in view already, or
/// a place it is heading for, leaves it be.
fn go_to_focus(
    request: HeldFocus,
    bounds: &Bounds,
    whole_map: bool,
    reduced_motion: &ReducedMotion,
    motion: &mut CameraMotion,
    view: &mut ViewTransform,
) -> bool {
    let heading = motion.destination(view);
    let place = match request {
        HeldFocus::On(request) => Place::Show {
            from: heading.center,
            world: request.world,
        },
        HeldFocus::Frame(frame) => {
            let view_half = bounds.viewport.size * 0.5 / heading.scale.max(f32::EPSILON);
            // Already in view: the board holds still.
            if frame_from(heading.center, frame, view_half) == heading.center {
                return false;
            }
            Place::Frame {
                from: heading.center,
                frame,
            }
        }
    };
    let scale = scale_aim(motion, view, whole_map);
    // Where the camera is heading already: what takes it there goes on as
    // it was, and a follow on its way there still shows its step.
    if bounds.resolve(&Aim::new(scale, place)) == heading {
        return false;
    }
    head_for(
        place,
        scale,
        !reduced_motion.0,
        ViewMover::Viewer,
        bounds,
        motion,
        view,
    );
    motion.mark_asked();
    true
}

/// Where the camera may center to show `world` without looking past the map.
///
/// On an axis the whole map fits, the map stays in the middle: framing a
/// selection there would only slide the board off its own frame. On a cropped
/// axis the view stops at the map's edge.
pub(crate) fn focus_within_map(
    world: Vec2,
    game_map: &GameMap,
    viewport: &Viewport,
    scale: f32,
) -> Vec2 {
    let map_half = map_world_size(game_map) * 0.5;
    let view_half = viewport.size * 0.5 / scale.max(f32::EPSILON);
    let reach = (map_half - view_half).max(Vec2::ZERO);
    MAP_CENTER_WORLD + (world - MAP_CENTER_WORLD).clamp(-reach, reach)
}

/// Where the camera goes to show `world` from `current`: as
/// [`focus_within_map`], except that a view resting in the slack past an
/// edge already shows that edge, and stays rather than stepping in to it.
pub(crate) fn focus_from(
    current: Vec2,
    world: Vec2,
    game_map: &GameMap,
    viewport: &Viewport,
    scale: f32,
) -> Vec2 {
    let target = focus_within_map(world, game_map, viewport, scale) - MAP_CENTER_WORLD;
    let flush =
        focus_within_map(Vec2::splat(f32::MAX), game_map, viewport, scale) - MAP_CENTER_WORLD;
    let slack = edge_reach(game_map, viewport, scale);
    let current = current - MAP_CENTER_WORLD;
    let axis = |current: f32, target: f32, flush: f32, low: f32, high: f32| {
        let at_edge = flush > 0.0 && target.abs() >= flush && target * current > 0.0;
        let slack = if current > 0.0 { high } else { -low };
        if at_edge && current.abs() > flush && current.abs() <= slack {
            current
        } else {
            target
        }
    };
    MAP_CENTER_WORLD
        + Vec2::new(
            axis(current.x, target.x, flush.x, slack.min.x, slack.max.x),
            axis(current.y, target.y, flush.y, slack.min.y, slack.max.y),
        )
}

/// How far from the map's middle the camera may rest at `scale`: the
/// offsets of the center from it, the least and the most per axis.
///
/// On an axis where the map is larger than the view, the map's edge may pass
/// the view's by [`EDGE_SLACK`], or by as much as the map overflows when that
/// is less, so the slack grows from nothing as the map outgrows the view. On
/// an axis where the map fits, it stays in the middle.
///
/// The top is the exception. The drawn map already has a row of overhang
/// above the first tile row, mostly empty, which is slack of its own: the
/// view goes no further than the top of it, so the tallest sprites on the
/// first row show whole and the top reads as far from the tiles as the other
/// edges.
fn edge_reach(game_map: &GameMap, viewport: &Viewport, scale: f32) -> Rect {
    let map_half = map_world_size(game_map) * 0.5;
    let view_half = viewport.size * 0.5 / scale.max(f32::EPSILON);
    let spare = (map_half - view_half).max(Vec2::ZERO);
    let reach = spare + spare.min(Vec2::splat(EDGE_SLACK));
    Rect {
        min: -reach,
        max: Vec2::new(reach.x, spare.y),
    }
}

/// Whether `offset` from the map's middle lies past `reach` on either axis.
fn is_past(offset: Vec2, reach: Rect) -> bool {
    offset.cmplt(reach.min).any() || offset.cmpgt(reach.max).any()
}

/// `reach` grown by `by` on every side.
fn widen(reach: Rect, by: f32) -> Rect {
    Rect {
        min: reach.min - by,
        max: reach.max + by,
    }
}

/// Where the camera may rest at `scale`: within [`edge_reach`] of the map's
/// middle.
fn keep_center_on_map(center: Vec2, game_map: &GameMap, viewport: &Viewport, scale: f32) -> Vec2 {
    let reach = edge_reach(game_map, viewport, scale);
    MAP_CENTER_WORLD + (center - MAP_CENTER_WORLD).clamp(reach.min, reach.max)
}

/// `reach` let past the bottom edge by `covered` world units, so the last
/// row can stand above a [`BoardCover`].
fn below_cover(reach: Rect, covered: f32) -> Rect {
    Rect {
        min: reach.min - Vec2::new(0.0, covered),
        max: reach.max,
    }
}

/// What [`keep_clear_of_cover`] remembers between frames.
#[derive(Debug, Default)]
struct CoverWatch {
    /// The cover or its tiles changed and have not been framed yet, as
    /// while a drag, or a wheel or pinch zoom that has not settled, holds
    /// the board.
    pending: bool,
    /// Where the board was before the cover moved it, and where the cover
    /// put it.
    moved: Option<(Vec2, Vec2)>,
}

/// Frame [`KeepClearOfCover`] in what [`BoardCover`] leaves of the canvas
/// whenever either or the canvas changes, moving the board as little as
/// that takes, once the player lets go of the camera: a drag, or a wheel or
/// pinch that has not settled, holds it until then. With the cover gone,
/// the board goes back to where it was before the cover moved it, unless
/// anything else has moved it since: then it stays, kept from resting past
/// its edge.
#[allow(clippy::too_many_arguments)]
fn keep_clear_of_cover(
    board: BoardFrame<'_>,
    clear: Res<KeepClearOfCover>,
    reduced_motion: Res<ReducedMotion>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
    mut watch: Local<CoverWatch>,
) {
    let Some(cover) = board.cover.as_ref() else {
        return;
    };
    let (game_map, viewport) = (board.game_map.as_ref(), board.viewport.as_ref());
    // A canvas of a new size leaves another part of itself uncovered for
    // the tiles: framed in the old one, they could lie under the cover.
    let resized = board.viewport.is_changed() && clear.0.is_some() && cover.bottom > 0.0;
    watch.pending |= cover.is_changed() || clear.is_changed() || resized;
    // A follow under way lands first: framed from where it was going, the
    // step it shows could be framed off screen while the board waits on it.
    let busy = !board_may_frame(&motion) || motion.is_following();
    if !watch.pending || busy || game_map.width() == 0 || game_map.height() == 0 {
        return;
    }
    watch.pending = false;
    let heading = motion.destination(&view);
    if watch
        .moved
        .is_some_and(|(_, placed)| !placed.abs_diff_eq(heading.center, 0.01))
    {
        watch.moved = None;
    }
    let covered = cover.world(viewport, heading.scale);
    let target = match clear.0 {
        Some(frame) if covered > 0.0 => {
            // Framed in the uncovered part: a view as wide, whose foot is
            // the cover's top.
            let half = viewport.size * 0.5 / heading.scale.max(f32::EPSILON);
            let lift = Vec2::new(0.0, covered * 0.5);
            frame_from(heading.center + lift, frame, half - lift) - lift
        }
        _ if covered > 0.0 => heading.center,
        _ => watch
            .moved
            .take()
            .map_or(heading.center, |(before, _)| before),
    };
    let reach = below_cover(edge_reach(game_map, viewport, heading.scale), covered);
    let target = MAP_CENTER_WORLD + (target - MAP_CENTER_WORLD).clamp(reach.min, reach.max);
    if target == heading.center {
        return;
    }
    if covered > 0.0 {
        let before = watch.moved.map_or(heading.center, |(before, _)| before);
        watch.moved = Some((before, target));
    }
    let bounds = board.bounds();
    let aim = Aim::new(ScaleAim::Near(heading.scale), Place::Center(target));
    let secs = if reduced_motion.0 { 0.0 } else { PAN_EASE_SECS };
    fly_to(aim, secs, ViewMover::Board, &bounds, &mut motion, &mut view);
}

/// Where a drag from `from` toward `to` takes the center, with the edge at
/// `reach`: freely inside it, and past it at [`EDGE_STRETCH_GIVE`] of the
/// drag, up to [`EDGE_STRETCH`] more, where it holds.
fn stretch_past_edge(from: Vec2, to: Vec2, reach: Rect) -> Vec2 {
    // Each side of an axis has its own edge, the one `to` is toward, and
    // is worked as a distance out from the middle.
    let axis = |from: f32, to: f32, low: f32, high: f32| {
        let reach = if to >= 0.0 { high } else { -low };
        let limit = reach + EDGE_STRETCH;
        if to.abs() <= reach || (to.abs() <= from.abs() && to * from >= 0.0) {
            // Inside the edge, or back toward it: as dragged, but never
            // further out than the stretch.
            return to.clamp(-limit, limit);
        }
        // Past the edge, the drag moves the board by only part of itself.
        let edge = if to * from > 0.0 {
            from.abs().max(reach)
        } else {
            reach
        };
        (edge + (to.abs() - edge) * EDGE_STRETCH_GIVE)
            .min(limit)
            .copysign(to)
    };
    let (from, to) = (from - MAP_CENTER_WORLD, to - MAP_CENTER_WORLD);
    MAP_CENTER_WORLD
        + Vec2::new(
            axis(from.x, to.x, reach.min.x, reach.max.x),
            axis(from.y, to.y, reach.min.y, reach.max.y),
        )
}

/// Settle a wheel or pinch on a resting scale once it has stopped.
fn settle_ended_gesture(
    time: Res<Time>,
    board: BoardFrame<'_>,
    reduced_motion: Res<ReducedMotion>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
) {
    let Some((start, anchor)) = motion.gesture_idles(time.delta_secs()) else {
        return;
    };
    let bounds = board.bounds();
    let scale = bounds.limits.settle(start, view.scale);
    let aim = Aim::new(
        ScaleAim::Near(scale),
        Place::About {
            from: *view,
            anchor,
        },
    );
    fly_to(
        aim,
        zoom_ease(&reduced_motion),
        ViewMover::Viewer,
        &bounds,
        &mut motion,
        &mut view,
    );
}

/// Move the camera along its flight or glide, landing at the end.
fn fly_camera(time: Res<Time>, mut motion: ResMut<CameraMotion>, mut view: ResMut<ViewTransform>) {
    // Read first: borrowing the two to advance marks both changed, and a
    // camera at rest changes neither.
    if !motion.is_traveling() {
        return;
    }
    motion.advance(time.delta_secs(), &mut view);
}

/// Keep the map's edges within a tile of the view's, unless the camera is on
/// its way somewhere that is. A drag may pull the board further, and it
/// springs back when the drag lets go; anything else past the edge is put
/// back at once.
fn keep_view_on_map(
    viewport: Res<Viewport>,
    game_map: Res<GameMap>,
    cover: Res<BoardCover>,
    reduced_motion: Res<ReducedMotion>,
    mut motion: ResMut<CameraMotion>,
    mut view: ResMut<ViewTransform>,
) {
    if game_map.width() == 0 || game_map.height() == 0 {
        return;
    }
    let reach = below_cover(
        edge_reach(&game_map, &viewport, view.scale),
        cover.world(&viewport, view.scale),
    );
    match motion.edge_hold() {
        EdgeHold::Stretch => {
            let stretch = widen(reach, EDGE_STRETCH);
            let center =
                MAP_CENTER_WORLD + (view.center - MAP_CENTER_WORLD).clamp(stretch.min, stretch.max);
            if center != view.center {
                view.center = center;
            }
            return;
        }
        EdgeHold::Away => return,
        EdgeHold::Rest => {}
    }
    let spring = if motion.settle_release() && !reduced_motion.0 {
        EDGE_SPRING_SECS
    } else {
        0.0
    };
    let center = MAP_CENTER_WORLD + (view.center - MAP_CENTER_WORLD).clamp(reach.min, reach.max);
    if center == view.center {
        return;
    }
    let to = ViewTransform {
        center,
        scale: view.scale,
    };
    if spring > 0.0 {
        let aim = Aim::new(ScaleAim::Near(to.scale), Place::Center(to.center));
        motion.fly(&mut view, to, aim, spring, ViewMover::Viewer);
    } else {
        // Put back at once: only the view's center moves, under whatever
        // else moves the camera.
        view.center = to.center;
    }
}

fn snap_camera_to_device_pixels(
    viewport: Res<Viewport>,
    mut snapped_center: ResMut<SnappedCenter>,
    mut view: ResMut<ViewTransform>,
) {
    let precise = view.center;
    let Some(snapped) = device_pixel_snap(&view, &viewport) else {
        snapped_center.0 = None;
        return;
    };
    snapped_center.0 = Some((precise, snapped));
    if view.is_changed() {
        view.center = snapped;
    } else {
        // Nothing moved the camera this frame: this puts back the snapped
        // center `unsnap_camera` took away, which is no change.
        view.bypass_change_detection().center = snapped;
    }
}

/// Leave the whole map once the camera heads anywhere but it: a wheel, a
/// pinch, a zoom key or a tap that zooms in leaves it as Back does, and the
/// outline of the view left goes with it.
fn leave_whole_map_off_fit(
    board: BoardFrame<'_>,
    motion: Res<CameraMotion>,
    view: Res<ViewTransform>,
    mut whole_map: ResMut<WholeMap>,
) {
    if !whole_map.is_open() {
        return;
    }
    let fit = board.limits().fit;
    let heading = motion.destination(&view).scale;
    if (heading - fit).abs() > fit * REST_TOLERANCE {
        whole_map.close();
    }
}

/// Draw the board resampled while it rests at a scale between whole
/// device pixels, which only the whole map does. On the way there and away
/// the board is drawn straight, as every zoom passes such scales.
fn choose_prescale(
    viewport: Res<Viewport>,
    view: Res<ViewTransform>,
    motion: Res<CameraMotion>,
    mut prescale: ResMut<Prescale>,
) {
    let next = if !motion.is_zooming() {
        Prescale::for_scale(view.scale, &viewport)
    } else {
        Prescale(0)
    };
    prescale.set_if_neq(next);
}

fn draw_straight(mut prescale: ResMut<Prescale>) {
    prescale.set_if_neq(Prescale(0));
}

/// Tell the page what the camera shows, once a frame at most and only on change.
#[allow(clippy::too_many_arguments)]
fn emit_board_view(
    viewport: Res<Viewport>,
    game_map: Res<GameMap>,
    ceiling: Res<FitCeiling>,
    view: Res<ViewTransform>,
    whole_map: Res<WholeMap>,
    motion: Res<CameraMotion>,
    sink: Res<EventSink<BoardView>>,
    mut sent: ResMut<SentBoardView>,
) {
    let Some(mut view) = compute_board_view(
        game_map.as_ref(),
        &viewport,
        *ceiling,
        view.scale,
        view.center,
    ) else {
        return;
    };
    view.whole_map = whole_map.is_open();
    view.motion = motion.report(view.scale);
    view.scaled_by = motion.scaled_by();
    if sent.0 == Some(view) {
        return;
    }
    sent.0 = Some(view);
    sink.emit(view);
}

/// End any gesture when the board loses focus: the fingers or the wheel
/// that made it may never say they stopped, and a gesture that never ends
/// never settles. It settles now, and the touches are forgotten.
fn end_gestures_on_blur(
    mut blurred: MessageReader<KeyboardFocusLost>,
    mut motion: ResMut<CameraMotion>,
    mut touches: ResMut<TouchCameraState>,
) {
    if blurred.read().count() == 0 {
        return;
    }
    touches.contacts.clear();
    // A drag the blur cut off lets go, and springs back if it pulled.
    motion.let_go();
    motion.end_gesture();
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
/// frame's picture runs in [`PointerSet::Present`], or after
/// [`CameraSystems::Settle`] for a reader that is itself part of
/// [`PointerSet::Consume`], such as a menu anchor.
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum CameraSystems {
    /// Hold the camera to the canvas, pixel ratio and limits of this frame
    /// (see [`hold_camera_to_limits`]), before anything reads or moves it.
    Limits,
    /// Move the camera as the player and the page asked directly.
    Input,
    /// Take the focus requests this frame's input led to.
    Focus,
    /// Ease toward the goal and keep the view on the canvas.
    Settle,
}

#[derive(Debug)]
pub struct CameraPlugin;

/// Set up what the camera knows of the board on screen. Its motion, a
/// follow asked for, the view the page was told of and the board's home are
/// the board's own, and go with it: carried on, they would move or settle
/// the next.
fn init_board_views(app: &mut App) -> &mut App {
    app.init_board_resource::<TouchCameraState>()
        .init_board_resource::<CameraMotion>()
        .init_board_resource::<FollowAsked>()
        .init_board_resource::<SnappedCenter>()
        .init_board_resource::<FingerTrail>()
        .init_board_resource::<BoardHome>()
        .init_board_resource::<ViewToRestore>()
        .init_board_resource::<TouchFloorChecked>()
        .init_board_resource::<SentBoardView>()
        .init_resource::<HeldCameraRequests>()
        .add_systems(
            OnExit(AppState::InGame),
            let_go_of_held_requests.in_set(BoardExit::Forget),
        )
}

impl Plugin for CameraPlugin {
    fn build(&self, app: &mut App) {
        init_board_views(app)
            .init_resource::<FitCeiling>()
            .init_resource::<WholeMap>()
            .init_resource::<CameraTaken>()
            .init_resource::<ReducedMotion>()
            .init_resource::<Prescale>()
            .init_resource::<BoardCover>()
            .init_resource::<KeepClearOfCover>()
            .insert_resource(ClearColor(BOARD_CLEAR_COLOR))
            .add_message::<FocusBoardOn>()
            .add_message::<FrameBoardOn>()
            .add_message::<CameraCommand>()
            .add_message::<KeyboardFocusLost>()
            .configure_sets(
                Update,
                (
                    CameraSystems::Limits,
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
                    (
                        unsnap_camera,
                        land_follow_without_a_view.run_if(in_state(AppState::InGame)),
                        (hold_camera_to_limits, land_on_reduced_motion)
                            .chain()
                            .run_if(in_state(AppState::InGame).and_then(viewport_has_area)),
                    )
                        .chain()
                        .in_set(CameraSystems::Limits),
                    // Touch bookkeeping and requests run without a viewport,
                    // so nothing they read expires while it is empty.
                    (
                        end_gestures_on_blur,
                        apply_touch_floor_on_first_board
                            .run_if(in_state(AppState::InGame).and_then(viewport_has_area)),
                        handle_touch_camera,
                        hold_follow_under_fingers,
                        // Before the zoom, so the board grabbed stays under
                        // the pointer the zoom is anchored on.
                        pan_camera_on_unclaimed_drag,
                        handle_camera_scaling.run_if(viewport_has_area),
                        apply_camera_commands,
                    )
                        .chain()
                        .in_set(CameraSystems::Input),
                    (
                        accept_focus_requests,
                        keep_clear_of_cover
                            .run_if(in_state(AppState::InGame).and_then(viewport_has_area)),
                    )
                        .chain()
                        .in_set(CameraSystems::Focus),
                    (
                        (settle_ended_gesture, fly_camera, keep_view_on_map)
                            .chain()
                            .run_if(in_state(AppState::InGame)),
                        snap_camera_to_device_pixels,
                    )
                        .chain()
                        .run_if(viewport_has_area)
                        .in_set(CameraSystems::Settle),
                ),
            )
            .add_systems(
                OnExit(AppState::InGame),
                carry_jump.in_set(BoardExit::Carry),
            )
            .add_systems(
                OnEnter(AppState::InGame),
                reopen_kept_jump.in_set(BoardEnter::Restore),
            )
            .add_systems(
                OnExit(AppState::InGame),
                draw_straight.in_set(BoardExit::Forget),
            )
            .add_systems(
                Update,
                choose_prescale
                    .run_if(in_state(AppState::InGame))
                    .in_set(PointerSet::Present),
            )
            .add_systems(
                Update,
                leave_whole_map_off_fit
                    .run_if(in_state(AppState::InGame).and_then(viewport_has_area))
                    .in_set(CameraSystems::Settle)
                    .after(snap_camera_to_device_pixels),
            )
            .add_systems(
                Update,
                emit_board_view
                    .run_if(
                        in_state(AppState::InGame)
                            .and_then(resource_exists::<EventSink<BoardView>>)
                            .and_then(viewport_has_area),
                    )
                    .in_set(PointerSet::Present),
            )
            .add_systems(
                Update,
                emit_map_dimensions_on_scale_change
                    .run_if(
                        in_state(AppState::InGame)
                            .and_then(resource_exists::<EventSink<MapDimensions>>),
                    )
                    .in_set(PointerSet::Present),
            );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl ViewTransform {
        pub(crate) fn set_scale_clamped(&mut self, scale: f32, min_scale: f32) {
            self.scale = scale.clamp(min_scale, MAX_CAMERA_SCALE);
        }
    }

    fn minimum_camera_scale(game_map: &GameMap, viewport: &Viewport, ceiling: FitCeiling) -> f32 {
        ZoomLimits::new(game_map, viewport, ceiling).fit
    }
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
            &ZoomLimits::new(&game_map, &viewport, FitCeiling::Opening),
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
            &ZoomLimits::new(&game_map, &viewport, FitCeiling::Opening),
            viewport.center(),
            3.0,
        );

        assert!(
            view.center
                .abs_diff_eq(Vec2::new(10_000.0, -10_000.0), 0.001)
        );
    }

    /// A slide from the middle of the board at 2x toward (100, 100).
    fn far_flight() -> Flight {
        Flight {
            from: test_view(2.0),
            to: ViewTransform {
                center: Vec2::new(100.0, 100.0),
                scale: 2.0,
            },
            aim: Aim::new(ScaleAim::Near(2.0), Place::Center(Vec2::new(100.0, 100.0))),
            elapsed: 0.0,
            duration: PAN_EASE_SECS,
            by: ViewMover::Board,
            asked: false,
        }
    }

    /// The same slide, sent to show another seat's move.
    fn follow_flight() -> Flight {
        Flight {
            by: ViewMover::Follow,
            ..far_flight()
        }
    }

    /// Where the camera is sliding to, if anywhere.
    fn goal(app: &App) -> Option<Vec2> {
        let motion = app.world().resource::<CameraMotion>();
        motion.is_traveling().then(|| {
            motion
                .destination(app.world().resource::<ViewTransform>())
                .center
        })
    }

    /// Ask the camera to follow a step to `world`, as the board does, and
    /// let it answer.
    fn send_follow(app: &mut App, world: Vec2, secs: f32) {
        app.world_mut().resource_mut::<FollowAsked>().step = Some((world, secs));
        app.update();
    }

    /// The scale after one input from 2.0, with a slide in flight that the
    /// input cancels.
    fn zoom(app: &mut App, input: impl FnOnce(&mut World)) -> f32 {
        let world = app.world_mut();
        world.insert_resource(test_view(2.0));
        world.insert_resource(CameraMotion::flying(far_flight()));
        world.resource_mut::<ButtonInput<KeyCode>>().reset_all();
        input(world);
        app.update();
        assert_eq!(goal(app), None);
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
            .init_resource::<CameraMotion>()
            .insert_resource(ReducedMotion(true))
            .init_resource::<PointerPosition>()
            .insert_resource(test_viewport(400, 300))
            .add_message::<MouseWheel>()
            .add_systems(Update, handle_camera_scaling);

        // The keys step a whole device pixel per map pixel; the wheel zooms
        // freely while it turns.
        assert_eq!(zoom(&mut app, press(KeyCode::Equal)), 3.0);
        assert_eq!(zoom(&mut app, press(KeyCode::Minus)), 1.0);
        assert!((zoom(&mut app, wheel(1.0)) - 1.7738).abs() < 1e-4);
        assert!((zoom(&mut app, wheel(-1.0)) - 2.2550).abs() < 1e-4);
    }

    #[test]
    fn a_zoom_key_takes_the_camera_while_another_seat_plays() {
        let mut app = App::new();
        let mut taken = CameraTaken::default();
        taken.watch(true);
        app.init_resource::<ButtonInput<KeyCode>>()
            .insert_resource(test_map(40, 40))
            .init_resource::<FitCeiling>()
            .init_resource::<CameraMotion>()
            .insert_resource(ReducedMotion(true))
            .init_resource::<PointerPosition>()
            .insert_resource(test_viewport(400, 300))
            .insert_resource(test_view(DEFAULT_CAMERA_SCALE))
            .insert_resource(taken)
            .add_message::<MouseWheel>()
            .add_systems(Update, handle_camera_scaling);
        app.update();
        assert!(!app.world().resource::<CameraTaken>().is_taken());
        zoom(&mut app, press(KeyCode::Equal));
        assert!(app.world().resource::<CameraTaken>().is_taken());
    }

    /// Something done to a test app, named in a table of cases.
    type AppStep = fn(&mut App);

    fn camera_command_app(viewport: Viewport, game_map: GameMap) -> App {
        let mut app = App::new();
        app.insert_resource(game_map)
            .init_resource::<FitCeiling>()
            .init_resource::<CameraMotion>()
            .init_resource::<FollowAsked>()
            .init_resource::<ReducedMotion>()
            .init_resource::<ViewToRestore>()
            .init_resource::<WholeMap>()
            .init_resource::<HeldCameraRequests>()
            .init_resource::<BoardHome>()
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

    /// A turn framed in the frame the player takes hold of the board is
    /// dropped, as one framed while they already held it is: the turn is
    /// framed before the camera reads this frame's drag.
    #[test]
    fn a_turn_framed_as_the_player_takes_hold_is_dropped() {
        let far = Vec2::new(400.0, -300.0);
        for held in [false, true] {
            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            if held {
                app.insert_resource(CameraMotion::dragging());
            }
            let before = camera_pose(&mut app).center;
            send(
                &mut app,
                CameraCommand::Frame {
                    center: far,
                    ease: true,
                },
            );
            if held {
                assert_eq!(goal(&app), None);
                assert_eq!(camera_pose(&mut app).center, before);
            } else {
                assert!(
                    goal(&app).is_some(),
                    "a turn is framed when nothing holds the board"
                );
            }
        }

        // The drag that takes hold of the board is read in the same frame
        // the turn is framed in, after the turn asked.
        for drag in [false, true] {
            let mut app = camera_plugin_app(test_viewport(400, 300));
            app.update();
            let before = camera_pose(&mut app).center;
            if drag {
                app.world_mut().write_message(PointerGesture {
                    kind: PointerGestureKind::DragStart,
                    delta: Vec2::ZERO,
                    board: None,
                    coarse: false,
                });
            }
            app.world_mut().write_message(CameraCommand::Frame {
                center: far,
                ease: true,
            });
            app.update();
            if drag {
                assert_eq!(goal(&app), None);
                assert_eq!(camera_pose(&mut app).center, before);
            } else {
                assert!(goal(&app).is_some(), "a turn is framed with no drag");
            }
        }
    }

    /// Whether the player has the camera after `command`, sent while another
    /// seat plays.
    fn takes(command: CameraCommand) -> bool {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        let mut taken = CameraTaken::default();
        taken.watch(true);
        app.insert_resource(taken);
        send(&mut app, command);
        app.world().resource::<CameraTaken>().is_taken()
    }

    #[test]
    fn the_player_takes_the_camera_with_the_keys_the_locator_and_the_whole_map() {
        let tile = Pos::new(30, 30);
        for command in [
            CameraCommand::ZoomStep {
                steps: 1,
                anchor: None,
            },
            CameraCommand::FitBoard,
            CameraCommand::RestoreView,
            CameraCommand::CenterOn { tile, ease: true },
            CameraCommand::ZoomTo {
                scale: 2.0,
                tile: Some(tile),
            },
        ] {
            assert!(takes(command), "{command:?}");
        }
        // What the board does on its own takes nothing.
        let world = Vec2::new(100.0, 100.0);
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        let mut taken = CameraTaken::default();
        taken.watch(true);
        app.insert_resource(taken);
        send_follow(&mut app, world, 0.25);
        assert!(
            !app.world().resource::<CameraTaken>().is_taken(),
            "a follow"
        );
        for command in [
            CameraCommand::Frame {
                center: world,
                ease: true,
            },
            CameraCommand::OpenView { scale: 2.0 },
            CameraCommand::FitNewBoard,
        ] {
            assert!(!takes(command), "{command:?}");
        }
    }

    #[test]
    fn a_pan_or_a_wheel_takes_the_camera_only_while_another_seat_plays() {
        for watching in [true, false] {
            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            let mut taken = CameraTaken::default();
            taken.watch(watching);
            app.insert_resource(taken)
                .insert_resource(CameraMotion::dragging());
            app.update();
            assert_eq!(
                app.world().resource::<CameraTaken>().is_taken(),
                watching,
                "a drag, watching: {watching}"
            );

            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            app.insert_resource(taken)
                .insert_resource(CameraMotion::zooming(2.0));
            app.update();
            assert_eq!(
                app.world().resource::<CameraTaken>().is_taken(),
                watching,
                "a wheel, watching: {watching}"
            );
        }
    }

    /// A follow the board asked for the frame before the player takes hold
    /// of the camera is turned down as the camera reads both, on a live
    /// board or a replay: the player's hand wins, and the step waits for
    /// nothing.
    #[test]
    fn a_follow_asked_as_the_player_takes_hold_is_turned_down() {
        let far = Vec2::new(400.0, -300.0);
        for watching in [true, false] {
            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            let mut taken = CameraTaken::default();
            taken.watch(watching);
            app.insert_resource(taken)
                .insert_resource(CameraMotion::dragging());
            let before = camera_pose(&mut app).center;
            send_follow(&mut app, far, PAN_EASE_SECS);
            assert_eq!(goal(&app), None, "watching: {watching}");
            assert_eq!(camera_pose(&mut app).center, before);
            assert!(!is_following(app.world()), "watching: {watching}");
        }
    }

    /// A follow read in the same frame as a command of the player's is
    /// dropped wherever it falls among them: the zoom is taken from where
    /// the player was, not from where the follow was going.
    #[test]
    fn a_follow_sent_with_a_command_of_the_players_is_dropped() {
        let zoom = CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        };
        let run = |commands: &[CameraCommand], follow: bool| {
            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            let mut taken = CameraTaken::default();
            taken.watch(true);
            app.insert_resource(taken);
            for command in commands {
                app.world_mut().write_message(*command);
            }
            if follow {
                app.world_mut().resource_mut::<FollowAsked>().step =
                    Some((Vec2::new(400.0, -300.0), PAN_EASE_SECS));
            }
            app.update();
            let motion = app.world().resource::<CameraMotion>();
            let heading = motion.destination(app.world().resource::<ViewTransform>());
            let follows = motion.is_following();
            let taken = app.world().resource::<CameraTaken>().is_taken();
            (heading, follows, taken)
        };
        let (alone, follows, _) = run(&[zoom], false);
        assert!(!follows, "a zoom is no follow");
        let (both, _, taken) = run(&[zoom], true);
        assert!(taken);
        assert_eq!(both, alone);
        let (followed, follows, _) = run(&[], true);
        assert_ne!(followed.center, alone.center, "the follow would move");
        assert!(follows, "a follow's slide is marked as one");
    }

    /// A focus the keyboard's cursor or a unit picked up asks for takes the
    /// camera with it while another seat plays.
    #[test]
    fn a_cursor_or_a_unit_picked_up_takes_the_camera() {
        let world = Vec2::new(100.0, 100.0);
        for frame in [false, true] {
            let mut app = camera_plugin_app(test_viewport(400, 300));
            app.world_mut().resource_mut::<CameraTaken>().watch(true);
            app.update();
            if frame {
                app.world_mut().write_message(FrameBoardOn {
                    low: world,
                    high: world,
                    unit: world,
                });
            } else {
                app.world_mut().write_message(FocusBoardOn { world });
            }
            app.update();
            assert!(
                app.world().resource::<CameraTaken>().is_taken(),
                "frame: {frame}"
            );
        }
    }

    #[test]
    fn a_finger_holds_the_follow_while_down_and_for_a_moment_after() {
        let at = std::time::Duration::from_secs;
        for watching in [true, false] {
            let mut app = camera_plugin_app(test_viewport(400, 300));
            app.world_mut()
                .resource_mut::<CameraTaken>()
                .watch(watching);
            app.world_mut().resource_mut::<Time>().advance_to(at(1));
            touch_at(&mut app, 1, TouchPhase::Started, 100.0);
            app.update();
            let taken = |app: &App| *app.world().resource::<CameraTaken>();
            assert_eq!(taken(&app).holds(at(5)), watching, "down");

            app.world_mut().resource_mut::<Time>().advance_to(at(5));
            touch_at(&mut app, 1, TouchPhase::Ended, 100.0);
            app.update();
            assert_eq!(
                taken(&app).holds(at(5) + TOUCH_GRACE / 2),
                watching,
                "just lifted"
            );
            assert!(!taken(&app).holds(at(5) + TOUCH_GRACE), "after the grace");
            assert!(
                !taken(&app).is_taken(),
                "a finger that only touched takes nothing"
            );
        }

        let mut taken = CameraTaken::default();
        taken.watch(true);
        taken.take();
        assert!(taken.holds(at(100)), "taken until given back");
        assert!(taken.give_back());
        assert!(!taken.holds(at(100)));
    }

    /// A finger that lands as the board slides to another seat's move stops
    /// the slide; one on a board whose camera the player took, or one that
    /// follows no seat, leaves the slide to land, as it does a follow that
    /// carries a zoom still settling.
    #[test]
    fn a_finger_stops_a_follow_under_way() {
        let zooming = Flight {
            to: ViewTransform {
                center: Vec2::new(100.0, 100.0),
                scale: 3.0,
            },
            ..follow_flight()
        };
        for (watching, taken, flight) in [
            (true, false, follow_flight()),
            (true, true, follow_flight()),
            (false, false, follow_flight()),
            (true, false, zooming),
        ] {
            let mut camera = CameraTaken::default();
            camera.watch(watching);
            if taken {
                camera.take();
            }
            let mut app = App::new();
            app.insert_resource(test_map(40, 40))
                .init_resource::<FitCeiling>()
                .init_resource::<TouchCameraState>()
                .insert_resource(CameraMotion::flying(flight))
                .insert_resource(test_viewport(400, 300))
                .insert_resource(test_view(2.0))
                .insert_resource(camera)
                .add_message::<TouchInput>()
                .add_systems(
                    Update,
                    (handle_touch_camera, hold_follow_under_fingers).chain(),
                );
            touches(&mut app, &[touch(0, TouchPhase::Started, 50.0, 100.0)]);
            let zooms = flight.changes_scale();
            assert_eq!(
                goal(&app).is_some(),
                !watching || taken || zooms,
                "watching: {watching}, taken: {taken}, zooms: {zooms}"
            );
        }
    }

    /// A finger that lands as the board slides clear of a cover leaves the
    /// slide to land: only a follow is stopped under it.
    #[test]
    fn a_finger_leaves_a_cover_slide_to_land() {
        let mut camera = CameraTaken::default();
        camera.watch(true);
        let mut app = App::new();
        app.insert_resource(test_map(20, 20))
            .insert_resource(test_viewport(400, 300))
            .insert_resource(test_view(2.0))
            .insert_resource(ReducedMotion(false))
            .insert_resource(camera)
            .init_resource::<FitCeiling>()
            .init_resource::<CameraMotion>()
            .init_resource::<TouchCameraState>()
            .init_resource::<BoardCover>()
            .add_message::<TouchInput>()
            .add_systems(
                Update,
                (
                    keep_clear_of_cover,
                    handle_touch_camera,
                    hold_follow_under_fingers,
                )
                    .chain(),
            );
        app.world_mut().resource_mut::<ViewTransform>().center = cover_tile(10, 13);
        app.insert_resource(cover_order(cover_tile(10, 15)));
        app.update();
        app.insert_resource(BoardCover { bottom: 150.0 });
        app.update();
        let slide = goal(&app).expect("the board slides clear of the cover");

        touches(&mut app, &[touch(0, TouchPhase::Started, 50.0, 100.0)]);
        assert!(app.world().resource::<CameraTaken>().touching);
        assert_eq!(goal(&app), Some(slide));
    }

    #[test]
    fn a_view_shows_a_place_whole_only_with_the_whole_of_its_tile() {
        let viewport = test_viewport(160, 160);
        let view = ViewTransform {
            center: Vec2::ZERO,
            scale: 1.0,
        };
        // The view is 160 world units a side, so its edge is 80 out.
        let inside = Vec2::new(80.0 - TILE_SIZE / 2.0, 0.0);
        let cut = Vec2::new(80.0 - TILE_SIZE / 4.0, 0.0);
        assert!(shows_a_place_whole(&[inside], &view, &viewport));
        assert!(!shows_a_place_whole(&[cut], &view, &viewport));
        assert!(shows_a_place_whole(&[cut, inside], &view, &viewport));
        assert!(!shows_a_place_whole(&[], &view, &viewport));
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
        // 320 / 160 and 160 / 176 map pixels: the height binds, at 0.91x;
        // 1x leaves out 8 map pixels at the top and the bottom, a twentieth
        // of the map, so the whole map is shown at 1x.
        assert_eq!(view.fit_scale, 1.0);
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
        app.insert_resource(ReducedMotion(true));

        send(&mut app, CameraCommand::FitBoard);

        let view = camera_board_view(&mut app);
        assert_eq!(view.scale, view.fit_scale);
        assert!(camera_pose(&mut app).center.abs_diff_eq(Vec2::ZERO, 0.001));
        // The whole map, overhang row included, is inside the canvas with
        // the frame's line on every side, and the axis that binds is filled
        // to within a device pixel, shared above and below: drawn straight,
        // the fit rests on the snapping grid.
        assert!(view.view.x <= 0.0 && view.view.x + view.view.width >= 40.0);
        let slack = view.view.height - 41.0;
        let spare = slack * TILE_SIZE * view.fit_scale - 2.0 * frame_line(1.0);
        assert!((0.0..1.0).contains(&spare), "{spare}");
        assert!(
            (view.view.y + 1.0 + slack / 2.0).abs() < 0.001,
            "{}",
            view.view.y
        );
    }

    #[test]
    fn zoom_steps_stop_at_the_fit_scale_and_the_maximum() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(ReducedMotion(true));

        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: 100,
                anchor: None,
            },
        );
        assert_eq!(camera_pose(&mut app).scale, MAX_CAMERA_SCALE);

        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: -100,
                anchor: None,
            },
        );
        let view = camera_board_view(&mut app);
        assert_eq!(view.scale, view.fit_scale);

        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: 0,
                anchor: None,
            },
        );
        assert_eq!(camera_pose(&mut app).scale, view.fit_scale);
    }

    #[test]
    fn a_zoom_step_keeps_the_board_under_the_anchor_still() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(ReducedMotion(true));
        let viewport = test_viewport(400, 300);
        let anchor = Vec2::new(300.0, 60.0);
        let before = camera_pose(&mut app);
        let world_before = before.viewport_to_world(&viewport, anchor);

        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: 1,
                anchor: Some(anchor),
            },
        );

        let after = camera_pose(&mut app);
        assert_eq!(after.scale, 3.0);
        let world_after = after.viewport_to_world(&viewport, anchor);
        assert!(world_before.abs_diff_eq(world_after, 0.001));
    }

    #[test]
    fn zoom_to_a_tile_then_restore_view_returns_to_the_last_view() {
        let game_map = test_map(40, 40);
        let tile_center = tile_center_on_map(Pos::new(30, 5), &game_map).unwrap();
        let mut app = camera_command_app(test_viewport(400, 300), game_map);
        app.insert_resource(ReducedMotion(true));
        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: 1,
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

    /// Whole map pressed again while it shows keeps the view Back returns
    /// to, not the whole map's own.
    #[test]
    fn a_second_whole_map_keeps_the_view_to_go_back_to() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(ReducedMotion(true));
        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: 1,
                anchor: Some(Vec2::new(10.0, 10.0)),
            },
        );
        let left = camera_pose(&mut app);

        send(&mut app, CameraCommand::FitBoard);
        assert!(app.world().resource::<WholeMap>().is_open());
        send(&mut app, CameraCommand::FitBoard);

        // Back still goes to the view left first.
        send(&mut app, CameraCommand::RestoreView);
        assert_eq!(camera_pose(&mut app), left);
        assert!(!app.world().resource::<WholeMap>().is_open());
    }

    /// A board that changes shape while the whole map is open, as the
    /// editor resizes one, opens fitted with nothing to go back to: the view
    /// left and its outline were on the board it replaced.
    #[test]
    fn a_new_board_under_the_whole_map_leaves_nothing_to_go_back_to() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(ReducedMotion(true));
        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: 1,
                anchor: Some(Vec2::new(10.0, 10.0)),
            },
        );
        send(&mut app, CameraCommand::FitBoard);
        assert!(app.world().resource::<WholeMap>().is_open());

        send(&mut app, CameraCommand::FitNewBoard);
        assert!(!app.world().resource::<WholeMap>().is_open());
        let fitted = camera_pose(&mut app);
        send(&mut app, CameraCommand::RestoreView);
        assert_eq!(camera_pose(&mut app), fitted);
    }

    #[test]
    fn center_on_moves_at_the_same_scale_eased_or_not() {
        let game_map = test_map(40, 40);
        let tile_center = tile_center_on_map(Pos::new(15, 16), &game_map).unwrap();
        let mut app = camera_command_app(test_viewport(400, 300), game_map);

        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(15, 16),
                ease: true,
            },
        );
        assert_eq!(goal(&app), Some(tile_center));
        assert_eq!(camera_pose(&mut app).center, Vec2::ZERO);

        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(15, 16),
                ease: false,
            },
        );
        assert_eq!(goal(&app), None);
        let pose = camera_pose(&mut app);
        assert_eq!(pose.center, tile_center);
        assert_eq!(pose.scale, DEFAULT_CAMERA_SCALE);

        // A corner tile brings the view to the corner, not past it: the map
        // is 640×656 units against 200×150 shown at 2x.
        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(0, 0),
                ease: false,
            },
        );
        assert_eq!(camera_pose(&mut app).center, Vec2::new(-220.0, 253.0));
        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(15, 16),
                ease: false,
            },
        );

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

    /// The view an army is framed in, on a phone held upright, with each of
    /// its places and whether the view shows it whole, leaves it out whole,
    /// or cuts it.
    fn phone_frame(places: &[Vec2]) -> (Rect, Vec<(Vec2, &'static str)>) {
        let game_map = test_map(21, 19);
        let viewport = test_viewport(390, 502);
        let scale = 8.0 / 3.0;
        let half = viewport.size * 0.5 / scale;
        let center = frame_army(places, None, &game_map, &viewport, scale).unwrap();
        let view = Rect {
            min: center - half,
            max: center + half,
        };
        const SLOP: f32 = 0.01;
        let seen = places
            .iter()
            .map(|place| {
                let extent = place_extent(*place);
                let whole = extent.min.cmpge(view.min - SLOP).all()
                    && extent.max.cmple(view.max + SLOP).all();
                let apart = extent.max.cmple(view.min + SLOP).any()
                    || extent.min.cmpge(view.max - SLOP).any();
                let seen = match (whole, apart) {
                    (true, _) => "whole",
                    (false, true) => "apart",
                    (false, false) => "cut",
                };
                (*place, seen)
            })
            .collect();
        (view, seen)
    }

    /// A front-line unit stood half off the top of a phone as the turn
    /// began. A group against the foot of the map leaves the view nowhere to
    /// go to step round a unit above it, so the view shows the group whole
    /// and the unit whole or not at all.
    #[test]
    fn an_army_is_framed_cutting_none_of_its_units() {
        let game_map = test_map(21, 19);
        let at = |x: u8, y: u8| tile_center_world_position(Pos::new(x, y), &game_map).to_vec2();
        // The group's first row, and the tile of the unit above it.
        for (first, (column, row)) in [
            (13, (0, 7)),
            (13, (9, 7)),
            (14, (3, 7)),
            (14, (0, 8)),
            (15, (6, 8)),
            (15, (0, 9)),
        ] {
            let group = [at(5, first), at(6, first + 2), at(4, first + 3)];
            let (view, seen) = phone_frame(&[group[0], group[1], group[2], at(column, row)]);
            for (place, seen) in seen {
                assert_ne!(seen, "cut", "{place} in {view:?}, unit on {column}, {row}");
                if group.contains(&place) {
                    assert_eq!(seen, "whole", "{place} in {view:?}");
                }
            }
        }
    }

    /// Armies of a few units each, strewn at random from a fixed seed: the
    /// view frames each without cutting a unit wherever any resting place
    /// within the slack would, the group it takes in shown whole.
    #[test]
    fn a_strewn_army_is_framed_cutting_none_of_its_units_where_any_view_could() {
        let game_map = test_map(21, 19);
        let viewport = test_viewport(390, 502);
        let scale = 8.0 / 3.0;
        let half = viewport.size * 0.5 / scale;
        let at = |x: u8, y: u8| tile_center_world_position(Pos::new(x, y), &game_map).to_vec2();
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = |n: u64| {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            ((seed >> 33) % n) as u8
        };
        let reach = edge_reach(&game_map, &viewport, scale);
        let (least, most) = (MAP_CENTER_WORLD + reach.min, MAP_CENTER_WORLD + reach.max);
        let mut unavoidable = 0;
        for _ in 0..3000 {
            let count = 2 + usize::from(next(7));
            let mut places: Vec<Vec2> = Vec::new();
            while places.len() < count {
                let place = at(next(21), next(19));
                if !places.contains(&place) {
                    places.push(place);
                }
            }
            let (view, seen) = phone_frame(&places);
            let framed = frame_places(&places, None, half * 2.0).unwrap();
            let took = frame_reach(half * 2.0);
            let taken = |place: Vec2| (place - framed).abs().cmple(took).all();
            for (place, seen) in &seen {
                if taken(*place) {
                    assert_eq!(*seen, "whole", "{place} in {view:?} of {places:?}");
                }
            }
            if seen.iter().all(|(_, seen)| *seen != "cut") {
                continue;
            }
            // Every resting place a half unit apart within the slack.
            let steps = ((most - least) * 2.0).ceil().as_uvec2();
            let clear = (0..=steps.x).any(|x| {
                (0..=steps.y).any(|y| {
                    let center = (least + Vec2::new(x as f32, y as f32) * 0.5).min(most);
                    let (from, to) = (center - half, center + half);
                    places.iter().all(|place| {
                        let extent = place_extent(*place);
                        let whole = extent.min.cmpge(from - 0.01).all()
                            && extent.max.cmple(to + 0.01).all();
                        let apart = extent.max.cmple(from + 0.01).any()
                            || extent.min.cmpge(to - 0.01).any();
                        whole || (!taken(*place) && apart)
                    })
                })
            });
            assert!(
                !clear,
                "{places:?} cut in {view:?}, where a view could cut none"
            );
            unavoidable += 1;
        }
        // Most armies leave the view a resting place that cuts none.
        assert!(unavoidable < 60, "{unavoidable}");
    }

    /// Where the view has room, a framed unit has a tile of ground between it
    /// and the view's edge, the top of the unit included.
    #[test]
    fn an_army_is_framed_a_tile_in_from_the_edge_where_it_fits() {
        let game_map = test_map(21, 19);
        let at = |x: u8, y: u8| tile_center_world_position(Pos::new(x, y), &game_map).to_vec2();
        for places in [
            vec![at(10, 9)],
            vec![at(5, 6), at(7, 12)],
            vec![at(10, 12), at(12, 8)],
        ] {
            let (view, _) = phone_frame(&places);
            for place in places {
                let extent = place_extent(place);
                assert!(
                    (extent.min - view.min)
                        .cmpge(Vec2::splat(TILE_SIZE - 0.01))
                        .all()
                        && (view.max - extent.max)
                            .cmpge(Vec2::splat(TILE_SIZE - 0.01))
                            .all(),
                    "{place} in {view:?}"
                );
            }
        }
    }

    #[test]
    fn the_board_opens_on_its_home_once_and_then_keeps_its_center() {
        // Without a home the board opens on the middle of the map, wherever
        // the last board left the camera.
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(ViewTransform {
            center: Vec2::new(100.0, 100.0),
            scale: 1.0,
        });
        send(&mut app, CameraCommand::OpenView { scale: 3.0 });
        assert_eq!(camera_pose(&mut app), test_view(3.0));

        // A home near the corner is framed at the scale the board opens at,
        // and the view stops a little into the slack past the corner's edge:
        // a tile of ground beside the corner's unit, and above it as much of
        // a tile as the slack past the top allows.
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.world_mut().resource_mut::<BoardHome>().open_on(
            vec![Vec2::new(-300.0, 300.0), Vec2::new(-200.0, 200.0)],
            None,
        );
        app.insert_resource(test_view(1.0));
        send(&mut app, CameraCommand::OpenView { scale: 2.0 });
        assert_eq!(goal(&app), None);
        assert_eq!(
            camera_pose(&mut app),
            ViewTransform {
                center: Vec2::new(-224.0, 253.0),
                scale: 2.0,
            }
        );

        // Opening again, as a turn ends, changes only the scale.
        let looking = Vec2::new(100.0, -50.0);
        app.insert_resource(ViewTransform {
            center: looking,
            scale: 2.0,
        });
        send(&mut app, CameraCommand::OpenView { scale: 3.0 });
        assert_eq!(
            camera_pose(&mut app),
            ViewTransform {
                center: looking,
                scale: 3.0,
            }
        );
    }

    #[test]
    fn a_board_a_part_of_a_row_too_tall_opens_with_its_rows_level() {
        // 19 rows of 48 pixels in 900: 6 pixels past each edge once level.
        let game_map = test_map(21, 19);
        let viewport = test_viewport(1010, 900);
        let at = |y: u8| tile_center_world_position(Pos::new(10, y), &game_map).to_vec2();
        let open = |places: &[Vec2]| open_on_places(at(9), places, &game_map, &viewport, 3.0).y;
        let level = (at(0).y + at(18).y) * 0.5;
        assert_eq!(open(&[at(1), at(18)]), level);
        // A unit on the first row would lose its head.
        let raised = open(&[at(0)]);
        assert!(raised + 150.0 >= place_extent(at(0)).max.y, "{raised}");
        // A map with more than a row to hide opens on its army alone.
        assert_ne!(
            open_on_places(at(2), &[at(2)], &game_map, &test_viewport(1010, 600), 3.0).y,
            level
        );
    }

    #[test]
    fn an_opening_asked_for_as_a_board_loads_waits_for_that_board() {
        use crate::loading::BoardLoading;
        let opened_on = |loads: usize| {
            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            init_board_views(&mut app).init_resource::<BoardLoading>();
            let looking = ViewTransform {
                center: Vec2::new(100.0, -50.0),
                scale: 2.0,
            };
            app.insert_resource(looking);
            // The page has asked for a board, which the frame took before
            // anything read it, and for its opening.
            app.world_mut()
                .resource_mut::<BoardLoading>()
                .begin(0, false, false);
            send(&mut app, CameraCommand::OpenView { scale: 3.0 });
            assert_eq!(camera_pose(&mut app), looking);

            // Any other board asked for after it begins loading, the board
            // being left is let go of, and the last one arrives.
            for _ in 1..loads {
                app.world_mut()
                    .resource_mut::<BoardLoading>()
                    .begin(0, false, false);
            }
            app.update();
            assert_eq!(camera_pose(&mut app), looking);
            app.world_mut().run_schedule(OnExit(AppState::InGame));
            app.world_mut().resource_mut::<BoardLoading>().finish();
            app.insert_resource(test_view(1.0));
            app.update();
            camera_pose(&mut app)
        };
        // The board the opening was asked with opens at it.
        assert_eq!(opened_on(1), test_view(3.0));
        // A different board asked for before the first arrived: the opening
        // was the first's, and opens nothing.
        assert_eq!(opened_on(2), test_view(1.0));
    }

    #[test]
    fn a_home_is_framed_at_once_and_again_by_an_opening_unless_the_view_moved_first() {
        let corner = vec![Vec2::new(-300.0, 300.0), Vec2::new(-200.0, 200.0)];
        let new_board = || {
            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            app.world_mut()
                .resource_mut::<BoardHome>()
                .open_on(corner.clone(), None);
            app.update();
            app
        };
        // Named before the page opens the board, the home is framed at the
        // scale the camera has, and again at the opening's.
        let mut app = new_board();
        assert_eq!(camera_pose(&mut app).center, Vec2::new(-224.0, 253.0));
        send(&mut app, CameraCommand::OpenView { scale: 1.0 });
        assert_eq!(
            camera_pose(&mut app),
            ViewTransform {
                center: Vec2::new(-124.0, 178.0),
                scale: 1.0,
            }
        );

        // A board loaded again, as after a reconnect, that the player looks
        // around before the page opens it: the opening, as a turn ends, keeps
        // where they looked, whatever moved the view.
        let moves: [(&str, AppStep); 4] = [
            ("a jump", |app| {
                send(
                    app,
                    CameraCommand::CenterOn {
                        tile: Pos::new(30, 20),
                        ease: false,
                    },
                );
            }),
            ("a focus", |app| {
                app.world_mut().write_message(FocusBoardOn {
                    world: Vec2::new(300.0, -200.0),
                });
                app.update();
            }),
            ("a drag", |app| {
                app.insert_resource(CameraMotion::dragging());
                app.update();
                app.insert_resource(CameraMotion::default());
            }),
            ("a pinch", |app| {
                app.insert_resource(CameraMotion::zooming(2.0));
                app.update();
            }),
        ];
        for (name, moved) in moves {
            let mut app = new_board();
            app.insert_resource(ReducedMotion(true))
                .add_message::<FocusBoardOn>()
                .add_message::<FrameBoardOn>()
                .add_systems(Update, accept_focus_requests.before(apply_camera_commands));
            moved(&mut app);
            let looking = camera_pose(&mut app).center;
            send(&mut app, CameraCommand::OpenView { scale: 3.0 });
            assert_eq!(
                camera_pose(&mut app),
                ViewTransform {
                    center: keep_center_on_map(
                        looking,
                        &test_map(40, 40),
                        &test_viewport(400, 300),
                        3.0
                    ),
                    scale: 3.0,
                },
                "{name}"
            );
        }
    }

    #[test]
    fn a_cover_over_the_foot_frames_the_orders_tiles_above_it_and_lets_go() {
        let mut app = cover_app();
        let center = |app: &App| app.world().resource::<ViewTransform>().center;
        let rest = keep_center_on_map(
            cover_tile(10, 19),
            &test_map(20, 20),
            &test_viewport(400, 300),
            2.0,
        );
        app.world_mut().resource_mut::<ViewTransform>().center = rest;
        app.insert_resource(cover_order(cover_tile(10, 19)));
        app.update();
        assert_eq!(center(&app), rest, "nothing covers the board yet");

        // Half the canvas covered: the last row stands a tile above the
        // cover, the board resting past its bottom edge to put it there.
        app.insert_resource(BoardCover { bottom: 150.0 });
        app.update();
        let lifted = center(&app);
        // At 2x, the 300 pixel canvas is 150 world units high, and the
        // 150 pixel cover hides the lower 75 of them.
        let (view_half, cover) = (300.0 / 2.0 / 2.0, 150.0 / 2.0);
        let cover_top = lifted.y - view_half + cover;
        let tile_foot = cover_tile(10, 19).y - TILE_SIZE * 0.5;
        assert!((tile_foot - TILE_SIZE - cover_top).abs() < 0.001);
        assert_eq!(lifted.x, rest.x);
        app.update();
        assert_eq!(center(&app), lifted, "and stays");

        // A tile already clear of the cover leaves the board still.
        app.insert_resource(cover_order(cover_tile(10, 18)));
        app.update();
        assert_eq!(center(&app), lifted);

        // The cover gone, the board comes back to its edge.
        app.insert_resource(BoardCover::default());
        app.update();
        assert_eq!(center(&app), rest);
    }

    /// A canvas that grows shorter under open orders frames their tile in
    /// what the cover leaves of it now, once the board has slid clear of
    /// the cover or while it slides: kept where the taller canvas framed
    /// it, the tile would lie partly under the cover.
    #[test]
    fn a_canvas_of_a_new_height_frames_the_orders_tile_above_the_cover_again() {
        for sliding in [false, true] {
            let mut app = cover_app();
            app.insert_resource(ReducedMotion(!sliding))
                .insert_resource(Time::<()>::default())
                .add_systems(Update, fly_camera.before(keep_clear_of_cover));
            let center = |app: &App| app.world().resource::<ViewTransform>().center;
            let tile = cover_tile(10, 19);
            app.world_mut().resource_mut::<ViewTransform>().center =
                keep_center_on_map(tile, &test_map(20, 20), &test_viewport(400, 300), 2.0);
            app.insert_resource(cover_order(tile))
                .insert_resource(BoardCover { bottom: 100.0 });
            advance(&mut app, 1.0 / 60.0);
            if !sliding {
                // At 2x the 100 pixel cover hides the lower 50 world units.
                let cover_top = center(&app).y - 300.0 / 2.0 / 2.0 + 50.0;
                assert!(tile.y - TILE_SIZE * 0.5 >= cover_top, "framed above it");
            }

            app.insert_resource(test_viewport(400, 200));
            for _ in 0..30 {
                advance(&mut app, 1.0 / 60.0);
            }
            assert!(!app.world().resource::<CameraMotion>().is_traveling());
            let cover_top = center(&app).y - 200.0 / 2.0 / 2.0 + 50.0;
            assert!(
                tile.y - TILE_SIZE * 0.5 >= cover_top,
                "framed above the cover on the shorter canvas, sliding: {sliding}"
            );
        }
    }

    fn cover_app() -> App {
        let mut app = App::new();
        app.insert_resource(test_map(20, 20))
            .insert_resource(test_viewport(400, 300))
            .insert_resource(test_view(2.0))
            .insert_resource(ReducedMotion(true))
            .init_resource::<FitCeiling>()
            .init_resource::<CameraMotion>()
            .init_resource::<BoardCover>()
            .init_resource::<KeepClearOfCover>()
            .add_systems(Update, (keep_clear_of_cover, keep_view_on_map).chain());
        app
    }

    fn cover_tile(x: u8, y: u8) -> Vec2 {
        tile_center_world_position(Pos::new(x, y), &test_map(20, 20)).to_vec2()
    }

    fn cover_order(unit: Vec2) -> KeepClearOfCover {
        KeepClearOfCover(Some(FrameBoardOn {
            low: unit,
            high: unit,
            unit,
        }))
    }

    #[test]
    fn the_board_goes_back_once_the_orders_close_unless_moved_since() {
        let mut app = cover_app();
        let center = |app: &App| app.world().resource::<ViewTransform>().center;
        let start = cover_tile(10, 13);
        app.world_mut().resource_mut::<ViewTransform>().center = start;
        app.insert_resource(cover_order(cover_tile(10, 15)));
        app.update();
        assert_eq!(center(&app), start);

        app.insert_resource(BoardCover { bottom: 150.0 });
        app.update();
        let lifted = center(&app);
        assert!(lifted.y < start.y, "the board rises clear of the orders");

        // Closed, the orders leave the board where they found it.
        app.insert_resource(BoardCover::default());
        app.update();
        assert_eq!(center(&app), start);

        // Moved since by anything else, it stays where that left it, kept
        // from resting past its edge.
        app.insert_resource(BoardCover { bottom: 150.0 });
        app.update();
        let panned = center(&app) + Vec2::new(0.0, TILE_SIZE);
        app.world_mut().resource_mut::<ViewTransform>().center = panned;
        app.update();
        app.insert_resource(BoardCover::default());
        app.update();
        assert_ne!(panned, start);
        assert_eq!(center(&app), panned);
        let past_edge = center(&app) - Vec2::new(0.0, 4.0 * TILE_SIZE);
        app.insert_resource(BoardCover { bottom: 150.0 });
        app.update();
        app.world_mut().resource_mut::<ViewTransform>().center = past_edge;
        app.update();
        app.insert_resource(BoardCover::default());
        app.update();
        let flush = keep_center_on_map(past_edge, &test_map(20, 20), &test_viewport(400, 300), 2.0);
        assert_ne!(flush, past_edge);
        assert_eq!(center(&app), flush);
    }

    #[test]
    fn a_cover_that_changes_under_a_glide_waits_for_it_to_rest() {
        let mut app = cover_app();
        let center = |app: &App| app.world().resource::<ViewTransform>().center;
        let start = cover_tile(10, 13);
        app.world_mut().resource_mut::<ViewTransform>().center = start;
        app.insert_resource(cover_order(cover_tile(10, 15)));
        app.update();
        let view = *app.world().resource::<ViewTransform>();
        let glide = CameraMotion::gliding_from(view);
        app.insert_resource(glide);

        // The orders open over the board as it glides: the glide goes on.
        app.insert_resource(BoardCover { bottom: 150.0 });
        app.update();
        assert_eq!(*app.world().resource::<CameraMotion>(), glide);
        assert_eq!(center(&app), start);

        // Once it rests, the board rises clear of the orders.
        app.insert_resource(CameraMotion::default());
        app.update();
        assert!(center(&app).y < start.y, "{}", center(&app));
    }

    #[test]
    fn a_cover_that_changes_under_a_drag_or_a_pinch_is_framed_once_it_lets_go() {
        let holds: [(&str, AppStep, AppStep); 2] = [
            (
                "a drag",
                |app| {
                    app.insert_resource(CameraMotion::dragging());
                },
                |app| {
                    app.insert_resource(CameraMotion::default());
                },
            ),
            // Two fingers on the board cancel the drag, so only the pinch
            // holds it.
            (
                "a pinch",
                |app| {
                    app.insert_resource(CameraMotion::zooming(2.0));
                },
                |app| {
                    app.insert_resource(CameraMotion::default());
                },
            ),
        ];
        for (name, hold, let_go) in holds {
            let mut app = cover_app();
            let center = |app: &App| app.world().resource::<ViewTransform>().center;
            let start = cover_tile(10, 13);
            app.world_mut().resource_mut::<ViewTransform>().center = start;
            hold(&mut app);
            app.insert_resource(cover_order(cover_tile(10, 15)));
            app.insert_resource(BoardCover { bottom: 150.0 });
            app.update();
            assert_eq!(center(&app), start, "{name} has the board");

            let_go(&mut app);
            app.update();
            assert!(center(&app).y < start.y, "framed once {name} lets go");
        }
    }

    #[test]
    fn a_home_is_framed_again_as_the_view_changes_size_until_the_board_opens() {
        let corner = vec![Vec2::new(-300.0, 300.0), Vec2::new(-200.0, 200.0)];
        // Named while the canvas is still wider than the map, the home is
        // framed in the middle across, the only place the view can be.
        let mut app = camera_command_app(test_viewport(1600, 300), test_map(40, 40));
        app.world_mut()
            .resource_mut::<BoardHome>()
            .open_on(corner.clone(), None);
        app.update();
        assert_eq!(camera_pose(&mut app).center.x, 0.0);

        // The canvas takes its place on the page, and the home is framed
        // in it, as it would have been had the board loaded into it.
        app.insert_resource(test_viewport(400, 300));
        app.update();
        assert_eq!(camera_pose(&mut app).center, Vec2::new(-224.0, 253.0));

        // So is a scale that comes to rest elsewhere.
        app.insert_resource(test_view(1.0));
        app.update();
        assert_eq!(camera_pose(&mut app).center, Vec2::new(-124.0, 178.0));

        // Once the player has moved the view, a new size leaves it be.
        app.insert_resource(CameraMotion::dragging());
        app.update();
        app.insert_resource(CameraMotion::default());
        let looking = Vec2::new(40.0, -60.0);
        app.insert_resource(ViewTransform {
            center: looking,
            scale: 1.0,
        });
        app.insert_resource(test_viewport(500, 300));
        app.update();
        assert_eq!(camera_pose(&mut app).center, looking);
    }

    /// A follow the camera takes up settles the home it leaves: the view
    /// changing size as it sets out does not frame the home again and cut
    /// the slide short. One it turns down leaves the home to be framed.
    #[test]
    fn a_follow_taken_up_leaves_the_home_unframed_on_a_new_size() {
        let corner = vec![Vec2::new(-300.0, 300.0), Vec2::new(-200.0, 200.0)];
        let step = Vec2::new(200.0, -150.0);
        for taken in [false, true] {
            let mut app = camera_command_app(test_viewport(1600, 300), test_map(40, 40));
            let mut camera = CameraTaken::default();
            camera.watch(true);
            if taken {
                camera.take();
            }
            app.insert_resource(camera)
                .insert_resource(ReducedMotion(false));
            app.world_mut()
                .resource_mut::<BoardHome>()
                .open_on(corner.clone(), None);
            app.update();
            assert_eq!(camera_pose(&mut app).center.x, 0.0);

            // Another seat's step off screen, asked for as the canvas takes
            // its place on the page.
            app.insert_resource(test_viewport(400, 300));
            send_follow(&mut app, step, PAN_EASE_SECS);
            if taken {
                assert!(!is_following(app.world()));
                assert_eq!(camera_pose(&mut app).center, Vec2::new(-224.0, 253.0));
                continue;
            }
            assert!(is_following(app.world()), "the slide goes on");
            let going = goal(&app).expect("on its way to the step");
            assert_ne!(going, Vec2::new(-224.0, 253.0));

            app.insert_resource(test_viewport(500, 300));
            app.update();
            assert_eq!(goal(&app), Some(going), "and keeps going on a new size");
        }
    }

    #[test]
    fn a_view_resting_past_an_edge_stays_for_a_focus_on_that_edge() {
        // At 2x the 40×40 map's edge rests flush at 220 across, and a tile
        // further at 236.
        let (game_map, viewport) = (test_map(40, 40), test_viewport(400, 300));
        let from =
            |current: Vec2, world: Vec2| focus_from(current, world, &game_map, &viewport, 2.0);
        let past = Vec2::new(-236.0, 0.0);
        assert_eq!(from(past, Vec2::new(-300.0, 0.0)), past);
        assert_eq!(from(past, Vec2::new(-228.0, 0.0)), past);
        // Inside the edge, or toward the other one, it goes as before.
        assert_eq!(from(past, Vec2::new(-210.0, 0.0)), Vec2::new(-210.0, 0.0));
        assert_eq!(from(past, Vec2::new(300.0, 0.0)), Vec2::new(220.0, 0.0));
        // From inside, a focus on the edge stops flush with it.
        assert_eq!(
            from(Vec2::ZERO, Vec2::new(-300.0, 0.0)),
            Vec2::new(-220.0, 0.0)
        );
    }

    #[test]
    fn reduced_motion_lands_every_move_at_once() {
        let game_map = test_map(40, 40);
        let tile_center = tile_center_on_map(Pos::new(15, 16), &game_map).unwrap();
        let mut app = camera_command_app(test_viewport(400, 300), game_map);
        app.add_message::<FocusBoardOn>()
            .add_message::<FrameBoardOn>()
            .add_systems(Update, accept_focus_requests.before(apply_camera_commands))
            .insert_resource(ReducedMotion(true));

        send(
            &mut app,
            CameraCommand::CenterOn {
                tile: Pos::new(15, 16),
                ease: true,
            },
        );
        assert_eq!(goal(&app), None);
        assert_eq!(camera_pose(&mut app).center, tile_center);

        // Framing a selection is the board's own move, not the page's, and
        // lands the same way.
        let framed = Vec2::new(-48.0, 32.0);
        app.world_mut()
            .write_message(FocusBoardOn { world: framed });
        app.update();
        assert_eq!(goal(&app), None);
        assert_eq!(camera_pose(&mut app).center, framed);

        app.insert_resource(ReducedMotion(false));
        let eased = Vec2::new(64.0, -32.0);
        app.world_mut().write_message(FocusBoardOn { world: eased });
        app.update();
        assert_eq!(goal(&app), Some(eased));
        assert_eq!(camera_pose(&mut app).center, framed);
    }

    #[test]
    fn a_replay_follow_measures_from_where_the_camera_is_heading() {
        let game_map = test_map(40, 40);
        let far = Pos::new(30, 30);
        let far_world = tile_center_world_position(far, &game_map).to_vec2();
        let mut app = camera_command_app(test_viewport(320, 320), game_map);
        app.insert_resource(ReducedMotion(false));
        let follows = |app: &mut App, tile: Pos| {
            crate::modes::replay::beats::follow_tiles(&[tile], true, app.world_mut());
            app.world().resource::<FollowAsked>().step.is_some()
        };

        assert!(follows(&mut app, far), "the far corner is off screen");
        app.update();
        assert!(goal(&app).is_some(), "the camera is on its way");
        // Still far from the view, but where the camera is going: no second
        // slide for the next action there to wait for.
        assert!(camera_pose(&mut app).center.distance(far_world) > 160.0);
        assert!(!follows(&mut app, far));
        // An action away from where it is going is followed.
        assert!(follows(&mut app, Pos::new(2, 2)));
    }

    #[test]
    fn a_follow_slides_for_as_long_as_it_is_asked_to() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        let to = Vec2::new(64.0, -32.0);
        send_follow(&mut app, to, PAN_EASE_SECS * 0.5);
        assert_eq!(goal(&app), Some(to));
        let flight = *app.world().resource::<CameraMotion>().flight().unwrap();
        assert_eq!(flight.duration, PAN_EASE_SECS * 0.5);
        assert_eq!(flight.by, ViewMover::Follow);
        assert!(is_following(app.world()));
        // Where the camera is heading is where it will be.
        assert_eq!(
            camera_destination(app.world()).map(|pose| pose.center),
            Some(to)
        );
        assert_ne!(camera_pose(&mut app).center, to);

        // At no length, or with less motion, it lands at once.
        let back = Vec2::new(-16.0, 16.0);
        send_follow(&mut app, back, 0.0);
        assert_eq!(goal(&app), None);
        assert_eq!(camera_pose(&mut app).center, back);
        assert!(!is_following(app.world()), "landed: nothing to wait for");
        app.insert_resource(ReducedMotion(true));
        send_follow(&mut app, to, PAN_EASE_SECS);
        assert_eq!(goal(&app), None);
        assert_eq!(camera_pose(&mut app).center, to);
        assert_eq!(
            camera_destination(app.world()).map(|pose| pose.center),
            Some(to)
        );
    }

    /// The camera alone decides whether it follows a step: the player's
    /// camera wins, and so does the whole map, which shows every step
    /// already. A follow turned down holds nothing up.
    #[test]
    fn a_follow_is_turned_down_while_the_player_has_the_camera_or_the_whole_map() {
        let answered = |setup: AppStep| {
            let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
            app.insert_resource(ReducedMotion(false));
            setup(&mut app);
            let before = camera_pose(&mut app).center;
            send_follow(&mut app, Vec2::new(200.0, -150.0), PAN_EASE_SECS);
            let following = is_following(app.world());
            if !following {
                assert_eq!(camera_pose(&mut app).center, before);
            }
            following
        };
        assert!(answered(|_| {}), "nobody's camera");
        assert!(
            answered(|app| {
                let mut taken = CameraTaken::default();
                taken.watch(true);
                app.insert_resource(taken);
            }),
            "another seat playing"
        );
        assert!(
            !answered(|app| {
                let mut taken = CameraTaken::default();
                taken.watch(true);
                taken.take();
                app.insert_resource(taken);
            }),
            "the player's camera wins"
        );
        assert!(
            !answered(|app| {
                app.world_mut()
                    .resource_mut::<WholeMap>()
                    .open(Rect::new(0.0, 0.0, 16.0, 16.0));
            }),
            "the whole map shows it already"
        );
        assert!(
            !answered(|app| {
                app.insert_resource(CameraMotion::zooming(2.0));
            }),
            "a wheel"
        );
        assert!(
            !answered(|app| {
                app.insert_resource(CameraMotion::gliding_from(test_view(DEFAULT_CAMERA_SCALE)));
            }),
            "a fling's glide"
        );
    }

    /// A replay's follow asked in the frame the viewer zooms with a key
    /// goes to the step at the scale the zoom is heading for: the view
    /// shows the step, and the zoom is still the viewer's.
    #[test]
    fn a_replay_follow_keeps_the_zoom_asked_with_it() {
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(test_view(2.0));
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        let step = Vec2::new(200.0, -150.0);
        send_follow(&mut app, step, PAN_EASE_SECS);
        let motion = app.world().resource::<CameraMotion>();
        let going = motion.destination(app.world().resource::<ViewTransform>());
        assert_eq!(
            going,
            ViewTransform {
                center: step,
                scale: 3.0
            }
        );
        assert_eq!(motion.scaled_by(), ViewMover::Viewer);
        assert!(is_following(app.world()));
    }

    /// An action by the map's edge is never inside the follow's margin once
    /// the view rests at that edge, but the camera stops there: the follow
    /// moves nothing, and holds nothing up.
    #[test]
    fn a_follow_the_view_at_the_edge_shows_already_holds_nothing_up() {
        let game_map = test_map(40, 40);
        let viewport = test_viewport(320, 320);
        let corner = focus_within_map(Vec2::new(-10_000.0, 10_000.0), &game_map, &viewport, 2.0);
        let mut app = camera_command_app(viewport, game_map);
        app.insert_resource(ReducedMotion(false))
            .insert_resource(ViewTransform {
                center: corner,
                scale: 2.0,
            });
        crate::modes::replay::beats::follow_tiles(&[Pos::new(0, 0)], true, app.world_mut());
        assert!(is_following(app.world()), "asked");
        app.update();
        assert_eq!(goal(&app), None);
        assert_eq!(camera_pose(&mut app).center, corner);
        assert!(!is_following(app.world()));

        // Nor does a slide shorter than half a pixel, as from a view
        // snapped a hair off the edge: there is nothing to wait for.
        let hair = corner + Vec2::new(0.1, -0.1);
        app.insert_resource(ViewTransform {
            center: hair,
            scale: 2.0,
        });
        crate::modes::replay::beats::follow_tiles(&[Pos::new(0, 0)], true, app.world_mut());
        app.update();
        assert_eq!(camera_pose(&mut app).center, hair);
        assert!(!is_following(app.world()));

        // An action across the map is slid to, and waited on until the
        // camera lands.
        crate::modes::replay::beats::follow_tiles(&[Pos::new(30, 30)], true, app.world_mut());
        app.update();
        assert!(goal(&app).is_some());
        assert!(is_following(app.world()));
        app.add_systems(Update, fly_camera)
            .insert_resource(Time::<()>::default());
        advance(&mut app, PAN_EASE_SECS);
        assert_eq!(goal(&app), None);
        assert!(!is_following(app.world()));
    }

    /// The page is told whether the camera is moving and whether the move
    /// changes the scale, and who chose the scale it rests at, so it speaks
    /// only of the viewer's own zooms.
    #[test]
    fn the_page_is_told_how_the_camera_moves_and_who_chose_its_scale() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(EventSink::<BoardView>::new(move |view| {
            sink_sent.lock().unwrap().push(view);
        }));
        advance(&mut app, 1.0 / 60.0);
        let last = || *sent.lock().unwrap().last().expect("a view is sent");
        let at_rest = last();
        assert_eq!(
            (at_rest.motion, at_rest.scaled_by),
            (None, ViewMover::Board)
        );

        // A zoom key: the viewer zooms, and chose the scale it lands on.
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        let moving = |zooming| Some(crate::features::event_bus::ViewMotion { zooming });
        assert_eq!(last().motion, moving(true));
        assert_eq!(last().scaled_by, ViewMover::Viewer);
        advance(&mut app, 1.0);
        assert_eq!(last().motion, None);
        assert_eq!(last().scaled_by, ViewMover::Viewer);

        // A follow slides without zooming; the scale is still the viewer's.
        app.world_mut().resource_mut::<FollowAsked>().step =
            Some((Vec2::new(200.0, -150.0), PAN_EASE_SECS));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(last().motion, moving(false));
        assert!(is_following(app.world()));
        advance(&mut app, 1.0);
        assert_eq!((last().motion, last().scaled_by), (None, ViewMover::Viewer));

        // A drag is the viewer's, and zooms nothing.
        app.world_mut().write_message(PointerGesture {
            kind: PointerGestureKind::DragStart,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        });
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(last().motion, moving(false));
        app.world_mut().write_message(PointerGesture {
            kind: PointerGestureKind::DragEnd,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        });
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(last().motion, None);

        // A new pixel ratio puts the scale on the nearest one at rest: the
        // board chose that one.
        let zoomed = last().scale;
        app.insert_resource(Viewport::from_physical(500, 375, 1.25));
        advance(&mut app, 1.0 / 60.0);
        assert_ne!(last().scale, zoomed);
        assert_eq!((last().motion, last().scaled_by), (None, ViewMover::Board));
    }

    /// A wheel held at a limit moves nothing, and the page is not told the
    /// camera zooms: its frame stays where it is.
    #[test]
    fn a_wheel_at_a_limit_is_no_zoom_to_the_page() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(true))
            .insert_resource(EventSink::<BoardView>::new(move |view| {
                sink_sent.lock().unwrap().push(view);
            }));
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        let fit = camera_pose(&mut app).scale;
        sent.lock().unwrap().clear();
        wheel(1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).scale, fit, "at the fit already");
        let sent = sent.lock().unwrap();
        assert!(
            sent.iter()
                .all(|view| view.motion.is_none_or(|motion| !motion.zooming)),
            "{sent:?}"
        );
    }

    /// A wheel turned and brought back to where it started is one zoom
    /// until it settles: the frame does not come back between its notches.
    #[test]
    fn a_wheel_turned_in_and_back_out_zooms_until_it_settles() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(true))
            .insert_resource(EventSink::<BoardView>::new(move |view| {
                sink_sent.lock().unwrap().push(view);
            }));
        send(
            &mut app,
            CameraCommand::ZoomTo {
                scale: 2.0,
                tile: None,
            },
        );
        let last = || *sent.lock().unwrap().last().expect("a view is sent");
        let zooming = |view: BoardView| view.motion.is_some_and(|motion| motion.zooming);
        wheel(-1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        assert!(camera_pose(&mut app).scale > 2.0);
        assert!(zooming(last()));
        wheel(1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        assert!((camera_pose(&mut app).scale - 2.0).abs() < 1e-4);
        assert!(zooming(last()), "back where it started, still zooming");

        advance(&mut app, 1.0);
        assert_eq!(last().motion, None);
        assert_eq!(camera_pose(&mut app).scale, 2.0);
    }

    /// A canvas grown under the wheel raises the fit above where the wheel
    /// started: the board took the scale up, and the wheel neither zooms
    /// from the old fit nor is credited with the new one.
    #[test]
    fn a_fit_raised_under_the_wheel_is_the_boards_and_no_zoom() {
        let arms: [(&str, bool); 2] =
            [("in the same frame", true), ("as the wheel lingers", false)];
        for (name, same_frame) in arms {
            let sent = Arc::new(Mutex::new(Vec::new()));
            let sink_sent = Arc::clone(&sent);
            // A 40×40 board, its frame around it, fits 324×332 at 0.5, and
            // 644×660 at 1.
            let mut app = in_game_camera_app(test_viewport(324, 332));
            app.insert_resource(ReducedMotion(true))
                .insert_resource(EventSink::<BoardView>::new(move |view| {
                    sink_sent.lock().unwrap().push(view);
                }));
            send(
                &mut app,
                CameraCommand::ZoomTo {
                    scale: 0.5,
                    tile: None,
                },
            );
            assert_eq!(camera_pose(&mut app).scale, 0.5);
            sent.lock().unwrap().clear();

            // A notch out, against the fit.
            wheel(1.0)(app.world_mut());
            if !same_frame {
                advance(&mut app, 1.0 / 60.0);
                assert_eq!(camera_pose(&mut app).scale, 0.5);
            }
            app.insert_resource(test_viewport(644, 660));
            advance(&mut app, 1.0 / 60.0);
            assert_eq!(camera_pose(&mut app).scale, 1.0, "{name}");
            advance(&mut app, 1.0);

            let sent = sent.lock().unwrap();
            assert!(
                sent.iter()
                    .all(|view| view.motion.is_none_or(|motion| !motion.zooming)),
                "{name}: {sent:?}"
            );
            let rest = sent.last().unwrap();
            assert_eq!((rest.scale, rest.motion), (1.0, None), "{name}");
            assert_eq!(rest.scaled_by, ViewMover::Board, "{name}");
        }
    }

    /// A pinch in the frame a grown canvas raises the fit zooms only from
    /// the new fit, as the wheel does: fingers drawn in against it are no
    /// zoom, and the scale is the board's.
    #[test]
    fn a_fit_raised_under_a_pinch_is_the_boards_and_no_zoom() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        // A 40×40 board, its frame around it, fits 324×332 at 0.5, and
        // 644×660 at 1.
        let mut app = in_game_camera_app(test_viewport(324, 332));
        app.insert_resource(ReducedMotion(true))
            .insert_resource(test_view(0.5))
            .insert_resource(EventSink::<BoardView>::new(move |view| {
                sink_sent.lock().unwrap().push(view);
            }));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).scale, 0.5);
        app.world_mut()
            .write_message(touch(0, TouchPhase::Started, 100.0, 150.0));
        app.world_mut()
            .write_message(touch(1, TouchPhase::Started, 200.0, 150.0));
        advance(&mut app, 1.0 / 60.0);
        sent.lock().unwrap().clear();

        app.insert_resource(test_viewport(644, 660));
        app.world_mut()
            .write_message(touch(1, TouchPhase::Moved, 190.0, 150.0));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).scale, 1.0);
        app.world_mut()
            .write_message(touch(0, TouchPhase::Ended, 100.0, 150.0));
        app.world_mut()
            .write_message(touch(1, TouchPhase::Ended, 190.0, 150.0));
        advance(&mut app, 1.0 / 60.0);
        advance(&mut app, 1.0);

        let sent = sent.lock().unwrap();
        assert!(
            sent.iter()
                .all(|view| view.motion.is_none_or(|motion| !motion.zooming)),
            "{sent:?}"
        );
        let rest = sent.last().unwrap();
        assert_eq!((rest.scale, rest.motion), (1.0, None));
        assert_eq!(rest.scaled_by, ViewMover::Board);
    }

    /// A fit that rises past where the wheel started, though not past where
    /// it has zoomed to, is where the wheel zooms from: brought back down
    /// to the new fit, it rests there rather than a stop further in.
    #[test]
    fn a_fit_raised_past_where_the_wheel_started_is_where_it_settles_from() {
        // A 40×40 board, its frame around it, fits 324×332 at 0.5, and
        // 644×660 at 1.
        let mut app = in_game_camera_app(test_viewport(324, 332));
        app.insert_resource(ReducedMotion(true))
            .insert_resource(test_view(0.5));
        advance(&mut app, 1.0 / 60.0);
        for _ in 0..7 {
            wheel(-1.0)(app.world_mut());
            advance(&mut app, 1.0 / 60.0);
        }
        let zoomed_in = camera_pose(&mut app).scale;
        assert!(zoomed_in > 1.0, "{zoomed_in}");

        app.insert_resource(test_viewport(644, 660));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).scale, zoomed_in, "above the new fit");
        let scaled_by = |app: &App| app.world().resource::<CameraMotion>().scaled_by();
        assert_eq!(
            scaled_by(&app),
            ViewMover::Viewer,
            "the board moved no scale"
        );
        for _ in 0..7 {
            wheel(1.0)(app.world_mut());
            advance(&mut app, 1.0 / 60.0);
        }
        assert_eq!(camera_pose(&mut app).scale, 1.0, "held at the new fit");
        advance(&mut app, 1.0);
        assert_eq!(camera_pose(&mut app).scale, 1.0);
    }

    /// A wheel or pinch that ends on a resting scale chose it: the settle
    /// moves nothing, so the zoom itself credits the viewer.
    #[test]
    fn a_wheel_or_pinch_that_ends_on_a_resting_scale_is_the_viewers() {
        let zooms: [(&str, AppStep); 2] = [
            ("a wheel to the closest scale", |app| {
                wheel(-50.0)(app.world_mut());
                advance(app, 1.0 / 60.0);
            }),
            ("a pinch from 2× to 3×", |app| {
                app.world_mut()
                    .write_message(touch(0, TouchPhase::Started, 50.0, 100.0));
                app.world_mut()
                    .write_message(touch(1, TouchPhase::Started, 150.0, 100.0));
                advance(app, 1.0 / 60.0);
                app.world_mut()
                    .write_message(touch(1, TouchPhase::Moved, 200.0, 100.0));
                advance(app, 1.0 / 60.0);
                assert_eq!(camera_pose(app).scale, 3.0);
                app.world_mut()
                    .write_message(touch(0, TouchPhase::Ended, 50.0, 100.0));
                app.world_mut()
                    .write_message(touch(1, TouchPhase::Ended, 200.0, 100.0));
                advance(app, 1.0 / 60.0);
            }),
        ];
        for (name, zoom) in zooms {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            app.insert_resource(ReducedMotion(true))
                .insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            let scaled_by = |app: &App| app.world().resource::<CameraMotion>().scaled_by();
            assert_eq!(scaled_by(&app), ViewMover::Board, "{name}");
            zoom(&mut app);
            let zoomed = camera_pose(&mut app).scale;
            advance(&mut app, 1.0);
            assert_eq!(
                camera_pose(&mut app).scale,
                zoomed,
                "{name}: nothing to settle"
            );
            assert_eq!(scaled_by(&app), ViewMover::Viewer, "{name}");
        }
    }

    /// A place asked for while the player's hand is on the camera is gone
    /// to once it lets go, not taken from under the hand.
    #[test]
    fn a_place_asked_for_under_the_hand_is_gone_to_once_it_lets_go() {
        let gesture = |kind| PointerGesture {
            kind,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        };
        let asks: [(&str, AppStep); 2] = [
            ("the cursor's focus", |app| {
                app.world_mut().write_message(FocusBoardOn {
                    world: Vec2::new(120.0, -80.0),
                });
            }),
            ("the locator", |app| {
                app.world_mut().write_message(CameraCommand::CenterOn {
                    tile: Pos::new(14, 3),
                    ease: true,
                });
            }),
        ];
        for (name, ask) in asks {
            let new_board = || {
                let mut app = in_game_camera_app(test_viewport(400, 300));
                app.insert_resource(ReducedMotion(true));
                advance(&mut app, 1.0 / 60.0);
                app
            };
            // Where the place is, asked with no hand on the camera.
            let mut free = new_board();
            ask(&mut free);
            advance(&mut free, 1.0 / 60.0);
            let place = camera_pose(&mut free);

            let mut app = new_board();
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragStart));
            advance(&mut app, 1.0 / 60.0);
            let held = camera_pose(&mut app);
            assert_ne!(held, place, "{name}: a place to go to");
            ask(&mut app);
            advance(&mut app, 1.0 / 60.0);
            advance(&mut app, 1.0 / 60.0);
            assert_eq!(camera_pose(&mut app), held, "{name}: under the hand");

            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragEnd));
            advance(&mut app, 1.0 / 60.0);
            assert!(
                camera_pose(&mut app).center.abs_diff_eq(place.center, 0.5),
                "{name}: {:?}",
                camera_pose(&mut app)
            );
        }
    }

    #[test]
    fn framing_a_selection_never_looks_past_the_map() {
        // A 10x10 map is 160x176 world units with its overhang row; at 2x a
        // 400x300 canvas shows 200x150, so it fits across and is cropped down.
        let mut app = camera_command_app(test_viewport(400, 300), test_map(10, 10));
        app.add_message::<FocusBoardOn>()
            .add_message::<FrameBoardOn>()
            .add_systems(Update, accept_focus_requests.before(apply_camera_commands))
            .insert_resource(ReducedMotion(true));

        app.world_mut().write_message(FocusBoardOn {
            world: Vec2::new(-64.0, 80.0),
        });
        app.update();
        // Across, the map stays in the middle; down, the view stops at its top.
        assert_eq!(camera_pose(&mut app).center, Vec2::new(0.0, 13.0));
    }

    /// The touch floor's system alone, over `game_map` at `scale`.
    fn touch_floor_app(game_map: GameMap, viewport: Viewport, scale: f32) -> App {
        let mut app = App::new();
        app.insert_resource(game_map)
            .init_resource::<FitCeiling>()
            .init_resource::<PointerIsCoarse>()
            .init_resource::<CameraMotion>()
            .insert_resource(viewport)
            .insert_resource(test_view(scale))
            .init_resource::<TouchFloorChecked>()
            .add_message::<ReturnToTouchFloor>()
            .add_message::<TouchInput>()
            .add_systems(Update, apply_touch_floor_on_first_board);
        app
    }

    #[test]
    fn a_tap_below_the_floor_returns_to_it_with_the_tile_held_in_place() {
        let game_map = test_map(40, 40);
        // Far enough in that the tiles about it are shown whole where it is.
        let tile = Pos::new(24, 16);
        let tile_world = tile_center_on_map(tile, &game_map).unwrap();
        let viewport = test_viewport(400, 300);
        let mut app = touch_floor_app(test_map(40, 40), viewport, 0.5);
        let on_screen_before = test_view(0.5).world_to_viewport(&viewport, tile_world);

        app.world_mut().write_message(ReturnToTouchFloor { tile });
        app.update();

        // 2.5x is not a whole number of device pixels at a pixel ratio of 1:
        // the floor rounds up to the next scale that is.
        let pose = camera_pose(&mut app);
        assert_eq!(pose.scale, 3.0);
        let on_screen_after = pose.world_to_viewport(&viewport, tile_world);
        assert!(on_screen_before.abs_diff_eq(on_screen_after, 0.001));
    }

    /// A phone's whole map, a 20×20 board fit across a tall canvas, and a
    /// tap in the band above it that jumps to the corner tile, with units on
    /// the tiles about it and one further along the edge.
    #[test]
    fn a_jump_to_the_edge_shows_the_tile_and_its_ring_cutting_no_unit() {
        let game_map = test_map(20, 20);
        let viewport = test_viewport(390, 700);
        let fit = 390.0 / 320.0;
        let mut app = touch_floor_app(test_map(20, 20), viewport, fit);
        let units = [
            Pos::new(0, 1),
            Pos::new(1, 1),
            Pos::new(0, 3),
            Pos::new(4, 0),
        ];
        for at in units {
            app.world_mut().spawn((
                MapPosition::from(at),
                Unit(awbrn_types::Unit::Infantry),
                Visibility::Inherited,
            ));
        }

        // The corners, where the edge already shows the ring, and a tile two
        // in from the side, whose neighbor a zoom held about it would cut.
        for tile in [
            Pos::new(0, 0),
            Pos::new(19, 0),
            Pos::new(0, 19),
            Pos::new(2, 10),
        ] {
            app.insert_resource(test_view(fit));
            app.world_mut().write_message(ReturnToTouchFloor { tile });
            app.update();

            let pose = camera_pose(&mut app);
            assert!(pose.scale >= touch_floor_scale());
            let half = viewport.size * 0.5 / pose.scale;
            let (from, to) = (pose.center - half, pose.center + half);
            let inside = |extent: Rect| {
                extent.min.cmpge(from - 0.01).all() && extent.max.cmple(to + 0.01).all()
            };
            let outside = |extent: Rect| {
                extent.max.cmple(from + 0.01).any() || extent.min.cmpge(to - 0.01).any()
            };
            // The tile and the eight around it that lie on the map.
            let ring = (-1i16..=1).flat_map(|dy| (-1i16..=1).map(move |dx| (dx, dy)));
            for (dx, dy) in ring {
                let (Ok(x), Ok(y)) = (
                    u8::try_from(i16::from(tile.x) + dx),
                    u8::try_from(i16::from(tile.y) + dy),
                ) else {
                    continue;
                };
                if let Some(place) = tile_center_on_map(Pos::new(x, y), &game_map) {
                    assert!(inside(place_extent(place)), "{tile:?}: {place} is cut");
                }
            }
            for at in units {
                let extent = place_extent(tile_center_on_map(at, &game_map).unwrap());
                assert!(
                    inside(extent) || outside(extent),
                    "{tile:?}: the unit on {at:?} is cut"
                );
            }
        }
    }

    #[test]
    fn a_tap_below_the_floor_reaches_it_at_a_low_pixel_ratio() {
        // At a ratio of 0.4375 no whole number of device pixels per map pixel
        // up to 4x reaches 2.5x: the floor is the next one past it.
        let viewport = Viewport {
            size: Vec2::new(400.0, 300.0),
            scale_factor: 0.4375,
        };
        let mut app = touch_floor_app(test_map(40, 40), viewport, 0.5);

        app.world_mut().write_message(ReturnToTouchFloor {
            tile: Pos::new(20, 20),
        });
        app.update();

        let pose = camera_pose(&mut app);
        assert!(!pose.is_below_touch_floor(), "{}", pose.scale);
        assert_eq!(pose.scale, 2.0 / 0.4375);
    }

    #[test]
    fn the_touch_floor_is_a_resting_scale_at_every_pixel_ratio() {
        for ratio in [
            0.3, 0.4001, 0.4125, 0.4375, 0.45, 0.495, 0.8001, 1.0, 1.2001, 1.25, 1.5, 2.0, 3.0,
        ] {
            let limits = limits_at(
                Vec2::new(400.0, 300.0),
                ratio,
                (40, 40),
                FitCeiling::Opening,
            );
            let floor = limits.rest_at_or_above(touch_floor_scale());
            assert!(!test_view(floor).is_below_touch_floor(), "{ratio}: {floor}");
            assert!(limits.is_at_rest(floor), "{ratio}: {floor}");
        }
    }

    #[test]
    fn a_grown_canvas_raises_the_scale_to_the_new_fit() {
        // A 40×40 board draws 640×656 world units, which fits 324×332 at 0.5
        // with its frame around it.
        let mut app = App::new();
        app.insert_resource(test_map(40, 40))
            .init_resource::<FitCeiling>()
            .insert_resource(test_viewport(324, 332))
            .insert_resource(test_view(0.5))
            .insert_resource({
                // The viewer zoomed out to 0.5.
                let mut motion = CameraMotion::default();
                motion.cut(&mut test_view(1.0), test_view(0.5), ViewMover::Viewer);
                motion
            })
            .init_resource::<WholeMap>()
            .init_resource::<ViewToRestore>()
            .add_systems(Update, hold_camera_to_limits);
        app.update();
        assert_eq!(camera_pose(&mut app).scale, 0.5);
        let scaled_by = |app: &App| app.world().resource::<CameraMotion>().scaled_by();
        assert_eq!(scaled_by(&app), ViewMover::Viewer);

        app.insert_resource(test_viewport(644, 660));
        app.update();

        assert_eq!(camera_pose(&mut app), test_view(1.0));
        // The page is told the board chose the new scale, not the player.
        assert_eq!(scaled_by(&app), ViewMover::Board);
    }

    /// The camera plugin as it runs in the app, over a 40×40 board.
    fn camera_plugin_app(viewport: Viewport) -> App {
        let mut app = App::new();
        app.add_plugins(bevy::state::app::StatesPlugin)
            .init_state::<AppState>();
        crate::core::frame::configure_frame(&mut app);
        crate::core::board_scope::configure_board_phases(&mut app)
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

    /// The jump a board leaves is taken up by the same match's board for
    /// the same seat, loaded again, and by no other board.
    #[test]
    fn a_jump_carried_is_reopened_only_by_the_same_seats_reload() {
        use crate::loading::BoardLoading;
        let reopened = |reload: bool, same_seat: bool| {
            let mut app = camera_plugin_app(test_viewport(400, 300));
            app.init_resource::<BoardLoading>();
            let enter = |app: &mut App, state| {
                app.world_mut()
                    .resource_mut::<NextState<AppState>>()
                    .set(state);
                app.update();
            };
            enter(&mut app, AppState::InGame);
            app.insert_resource(ViewToRestore(Some(test_view(2.0))));
            app.insert_resource(TouchFloorChecked(true));
            enter(&mut app, AppState::Loading);
            assert_eq!(app.world().resource::<ViewToRestore>().0, None);
            app.world_mut()
                .resource_mut::<BoardLoading>()
                .begin(0, reload, same_seat);
            enter(&mut app, AppState::InGame);
            (
                app.world().resource::<ViewToRestore>().0,
                app.world().resource::<TouchFloorChecked>().0,
            )
        };
        assert_eq!(reopened(true, true), (Some(test_view(2.0)), true));
        assert_eq!(reopened(true, false), (None, false), "another seat");
        assert_eq!(reopened(false, true), (None, false), "another board");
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
        assert_eq!(goal(&app), None);
    }

    #[test]
    fn board_view_is_sent_once_per_change() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(ReducedMotion(true));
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

    /// Whole map and a zoom handled in one frame: the whole map closes in
    /// the frame it opened, so the view never says it is open.
    #[test]
    fn whole_map_and_a_zoom_in_one_frame_never_say_it_is_open() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink_sent = Arc::clone(&sent);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(EventSink::<BoardView>::new(move |view| {
            sink_sent.lock().unwrap().push(view);
        }));
        advance(&mut app, 1.0 / 60.0);
        let before = *sent.lock().unwrap().last().expect("a view is sent");
        assert!(!before.whole_map);

        app.world_mut().write_message(CameraCommand::FitBoard);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        advance(&mut app, 1.0);

        let sent = sent.lock().unwrap();
        assert!(sent.iter().all(|view| !view.whole_map), "{sent:?}");
        let last = sent.last().unwrap();
        assert!(last.scale > last.fit_scale);
        assert!(!app.world().resource::<WholeMap>().is_open());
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
        // Ten tiles by ten, plus the overhang row, at three times their size,
        // and the frame's line on every side.
        let game_map = test_map(10, 10);
        let viewport = test_viewport(484, 532);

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

    /// A finger landing while the wheel zooms ends only a pinch: the
    /// wheel's zoom goes on until it stands idle.
    #[test]
    fn a_finger_leaves_the_wheels_zoom_to_go_on() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        advance(&mut app, 1.0 / 60.0);
        wheel(-1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        let zooming = |app: &App| app.world().resource::<CameraMotion>().gesture().is_some();
        assert!(zooming(&app));
        app.world_mut()
            .write_message(touch(0, TouchPhase::Started, 50.0, 100.0));
        advance(&mut app, 1.0 / 60.0);
        assert!(zooming(&app), "a finger ends no wheel");
        advance(&mut app, WHEEL_IDLE_SECS * 2.0);
        assert!(!zooming(&app), "it settles once it stands idle");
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
            .insert_resource(CameraMotion::flying(far_flight()))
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
        assert_eq!(goal(&app), None);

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
            .init_resource::<BoardCover>()
            .init_resource::<FingerTrail>()
            .init_resource::<ReducedMotion>()
            .init_resource::<WholeMap>()
            .init_resource::<TouchCameraState>()
            .insert_resource(CameraMotion::flying(far_flight()))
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
        assert_eq!(goal(&app), None);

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

    /// A drag let go of while the canvas has no area is let go of: the board
    /// is not left thinking the player still holds it once the canvas is back.
    #[test]
    fn a_drag_released_while_the_canvas_is_empty_ends() {
        let mut app = camera_plugin_app(test_viewport(400, 300));
        let gesture = |kind, delta| PointerGesture {
            kind,
            delta,
            board: None,
            coarse: false,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart, Vec2::ZERO));
        app.update();
        assert!(app.world().resource::<CameraMotion>().is_in_hand());

        app.insert_resource(Viewport::default());
        let center = app.world().resource::<ViewTransform>().center;
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragMove, Vec2::new(20.0, 0.0)));
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragEnd, Vec2::ZERO));
        for _ in 0..3 {
            app.update();
        }
        // A move with no view to pan pans nothing.
        assert_eq!(app.world().resource::<ViewTransform>().center, center);

        app.insert_resource(test_viewport(400, 300));
        app.update();
        assert!(!app.world().resource::<CameraMotion>().is_in_hand());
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
    fn a_slide_lands_on_time_without_a_creeping_tail() {
        let goal_center = Vec2::new(100.0, -40.0);
        let mut app = App::new();
        app.init_resource::<Time>()
            .insert_resource(CameraMotion::flying(Flight {
                from: test_view(2.0),
                to: ViewTransform {
                    center: goal_center,
                    scale: 2.0,
                },
                aim: Aim::new(ScaleAim::Near(2.0), Place::Center(goal_center)),
                elapsed: 0.0,
                duration: PAN_EASE_SECS,
                by: ViewMover::Board,
                asked: false,
            }))
            .insert_resource(test_view(2.0))
            .add_systems(Update, fly_camera);

        advance(&mut app, PAN_EASE_SECS * 0.5);
        // Halfway through the time, an ease out is seven eighths of the way.
        assert!(
            camera_pose(&mut app)
                .center
                .abs_diff_eq(Vec2::new(87.5, -35.0), 0.01)
        );
        assert_eq!(goal(&app), Some(goal_center));

        advance(&mut app, PAN_EASE_SECS * 0.5);
        assert_eq!(camera_pose(&mut app).center, goal_center);
        assert_eq!(goal(&app), None);
    }

    #[test]
    fn the_camera_snaps_to_device_pixels_only_when_off_them() {
        #[derive(Resource, Default)]
        struct ViewChanged(bool);

        let mut app = App::new();
        app.insert_resource(Viewport::from_physical(2013, 1190, 1.25))
            .insert_resource(test_view(2.0))
            .init_resource::<SnappedCenter>()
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

    fn advance(app: &mut App, secs: f32) {
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs_f32(secs));
        app.update();
    }

    /// The camera plugin over a 40×40 board, with a board in play.
    fn in_game_camera_app(viewport: Viewport) -> App {
        let mut app = camera_plugin_app(viewport);
        app.world_mut()
            .resource_mut::<NextState<AppState>>()
            .set(AppState::InGame);
        app.update();
        app
    }

    /// The canvas the whole map fits in: `size` less the frame's line on
    /// every side.
    fn framed(size: Vec2, ratio: f32) -> Vec2 {
        size - 2.0 * frame_line(ratio)
    }

    fn limits_at(size: Vec2, ratio: f32, map: (u8, u8), ceiling: FitCeiling) -> ZoomLimits {
        let viewport = Viewport {
            size,
            scale_factor: ratio,
        };
        ZoomLimits::new(&test_map(map.0, map.1), &viewport, ceiling)
    }

    /// Drawn straight, below half a device pixel a texel, the whole map
    /// rests a hair below the exact fit, on the grid GPUs snap corners to,
    /// where every device pixel's center over the map within 1024 texels of
    /// its middle keeps a 2048th of a pixel, about a thousandth of a texel,
    /// from the texel edges: all of a map under 128 columns and 126 rows,
    /// the middle of a larger one. Exactly 7/16 of a device pixel a texel
    /// puts centers on edges.
    #[test]
    fn a_whole_map_drawn_straight_keeps_pixel_centers_off_texel_edges() {
        // Looking at the map's middle, world (0, 0) is drawn at the middle
        // of the canvas, rounded to a whole device pixel; texel edges fall
        // on whole world units. The map lies within half its size and a tile
        // of it, wherever the board rests; the clearance holds within 1024
        // texels of it.
        let clearance = |scale: f32, viewport: &Viewport, map: Vec2| {
            let device = f64::from(scale * viewport.scale_factor);
            let pixels = viewport.physical_size().as_dvec2();
            let origin = (pixels * 0.5).round();
            let axis = |pixels: f64, origin: f64, map: f32| {
                (0..pixels as u32)
                    .map(|pixel| (f64::from(pixel) + 0.5 - origin) / device)
                    .filter(|texels| texels.abs() < f64::from((map * 0.5 + TILE_SIZE).min(1024.0)))
                    .map(|texels| (texels - texels.round()).abs() * device)
                    .fold(f64::INFINITY, f64::min)
            };
            axis(pixels.x, origin.x, map.x).min(axis(pixels.y, origin.y, map.y))
        };
        let fits = |game_map: &GameMap, viewport: &Viewport| {
            let size = map_visual_world_size(game_map);
            // In device pixels, as the canvas is counted, so a tie the
            // canvas makes is held exactly.
            let ratio = viewport.scale_factor;
            let line = (frame_line(ratio) * ratio).round();
            let room = (viewport.physical_size() - 2.0 * line) / ratio;
            // A map too large to show whole at the least scale rests there.
            let exact = (room.x / size.x).min(room.y / size.y).max(MIN_CAMERA_SCALE);
            let fit = ZoomLimits::new(game_map, viewport, FitCeiling::Opening).fit;
            (exact, fit, clearance(fit, viewport, size))
        };
        let margin = 1.0 / 2048.0 * (1.0 - 1e-3);
        let mut checked = 0;
        for ratio in [1.25, 1.5, 2.0] {
            for (columns, rows) in [
                (46, 30),
                (40, 41),
                (30, 50),
                (40, 87),
                (37, 37),
                (255, 30),
                (40, 255),
                (255, 255),
            ] {
                let game_map = test_map(columns, rows);
                for height in [300.0_f32, 480.0, 560.0] {
                    // Device pixels: 252, 259 and 265 wide at 1.25 among them.
                    for width in 200..=560 {
                        let viewport =
                            Viewport::from_physical(width, (height * ratio).round() as u32, ratio);
                        let (exact, fit, clearance) = fits(&game_map, &viewport);
                        if exact * ratio >= 0.5 {
                            continue;
                        }
                        let case = format!("{columns}x{rows} on {width}x{height} at {ratio}");
                        let steps = fit * ratio * 4096.0;
                        assert!(
                            fit <= exact && steps > exact * ratio * 4096.0 - 4.0,
                            "{case}: {fit} against {exact}"
                        );
                        assert!(
                            (steps - steps.round()).abs() < 1e-2 && steps.round() as u32 % 4 == 2,
                            "{case}: {steps}"
                        );
                        assert!(clearance >= margin, "{case}: {clearance}");
                        checked += 1;
                    }
                }
            }
        }
        assert!(checked > 1000, "{checked}");

        // 280 device pixels across 640 texels: 7/16, which ties every 7. The
        // frame's line takes three device pixels at each side.
        let viewport = Viewport::from_physical(286, 750, 1.25);
        let game_map = test_map(40, 40);
        let size = map_visual_world_size(&game_map);
        let (exact, fit, clearance_at_fit) = fits(&game_map, &viewport);
        assert_eq!(exact * 1.25, 7.0 / 16.0);
        assert!(clearance(exact, &viewport, size) < 1e-5);
        assert!(
            fit < exact && clearance_at_fit >= margin,
            "{fit} {clearance_at_fit}"
        );

        // 315 device pixels across 736 texels: the first column's center is
        // 368 texels left of the middle, on an edge, where no row's is.
        let viewport = Viewport::from_physical(321, 250, 1.25);
        let game_map = test_map(46, 30);
        let size = map_visual_world_size(&game_map);
        let (exact, fit, clearance_at_fit) = fits(&game_map, &viewport);
        assert!(clearance(exact, &viewport, size) < 1e-5);
        assert!(
            fit < exact && clearance_at_fit >= margin,
            "{fit} {clearance_at_fit}"
        );
    }

    #[test]
    fn zoom_keys_step_through_whole_device_pixels_per_map_pixel() {
        // A 40×40 map on a 100×75 canvas fits below one device pixel per map
        // pixel at every ratio here, so the fit leads the stops.
        let cases: [(f32, &[f32]); 7] = [
            (1.0, &[1.0, 2.0, 3.0, 4.0]),
            (1.25, &[1.0, 2.0, 3.0, 4.0, 5.0]),
            (1.5, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0]),
            // Every whole step, 7 included.
            (2.0, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]),
            // The maximum, 12, is within 1.1x of 11: that gives way to it.
            (
                3.0,
                &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 12.0],
            ),
            (1.75, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0]),
            (2.25, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0]),
        ];
        for (ratio, devices) in cases {
            let limits = limits_at(Vec2::new(100.0, 75.0), ratio, (40, 40), FitCeiling::Opening);
            let stops = limits.key_stops();
            assert!(limits.fit * ratio < 1.0, "{ratio}");
            assert_eq!(stops[0], limits.fit);
            let found: Vec<f32> = stops[1..].iter().map(|stop| stop * ratio).collect();
            assert_eq!(found.len(), devices.len(), "{ratio}: {found:?}");
            for (found, device) in found.iter().zip(devices) {
                assert!(
                    (found - device).abs() < 1e-4,
                    "{ratio}: {found} != {device}"
                );
            }
            assert_eq!(*stops.last().unwrap(), MAX_CAMERA_SCALE);
            for stop in &stops {
                assert!(limits.is_at_rest(*stop), "{ratio}: {stop}");
            }

            // The keys walk the stops both ways and stop at the ends.
            let mut scale = limits.fit;
            for stop in &stops[1..] {
                scale = limits.step(scale, 1);
                assert_eq!(scale, *stop);
            }
            assert_eq!(limits.step(scale, 1), limits.max);
            assert_eq!(limits.step(limits.max, -100), limits.fit);
        }
    }

    #[test]
    fn a_zoom_key_off_the_stops_or_at_an_odd_fit_goes_to_the_next_stop() {
        // From between stops, a key goes to the next stop that way.
        let limits = limits_at(Vec2::new(100.0, 75.0), 2.0, (40, 40), FitCeiling::Opening);
        assert_eq!(limits.step(3.5, 1), 4.0);
        assert_eq!(limits.step(3.5, -1), 3.0);
        // A fit below one device pixel keeps one, however close.
        let limits = limits_at(
            Vec2::new(160.0, 176.0) * 0.75,
            1.0,
            (10, 10),
            FitCeiling::Opening,
        );
        assert_eq!(limits.step(limits.fit, 1), 1.0);

        // Any number of steps ends at an end, at once.
        assert_eq!(limits.step(2.0, i32::MAX), limits.max);
        assert_eq!(limits.step(2.0, i32::MIN), limits.fit);

        // A fit of 7.6 device pixels at 3 rests at 7: 8 is far enough from
        // that to stop at, and 11 gives way to the maximum.
        let raw = 7.3 / 3.0;
        let limits = limits_at(
            Vec2::new(160.0, 176.0) * raw,
            3.0,
            (10, 10),
            FitCeiling::Maximum,
        );
        let devices: Vec<f32> = limits.key_stops().iter().map(|stop| stop * 3.0).collect();
        assert_eq!(devices.len(), 5, "{devices:?}");
        for (found, device) in devices.iter().zip([7.0, 8.0, 9.0, 10.0, 12.0]) {
            assert!((found - device).abs() < 1e-4, "{devices:?}");
        }

        // A fit a hair under one device pixel is one, not a stop of its own
        // that a key would step to without zooming.
        let limits = limits_at(
            Vec2::new(160.0, 176.0) * 0.9995,
            1.0,
            (10, 10),
            FitCeiling::Opening,
        );
        assert_eq!(limits.fit, 1.0);
        assert_eq!(limits.key_stops(), [1.0, 2.0, 3.0, 4.0]);
    }

    /// The whole map leaves the frame's line free on every side: a canvas
    /// a device pixel short of the map at a whole step and the line twice
    /// over takes the step below.
    #[test]
    fn the_whole_map_leaves_room_for_its_frame() {
        // Ten tiles by ten draw 160×176 with the overhang row.
        let map = Vec2::new(160.0, 176.0);
        for ratio in [1.0_f32, 1.25, 1.5, 1.75, 2.0] {
            let line = (frame_line(ratio) * ratio).round();
            for whole in [2.0_f32, 3.0, 4.0] {
                let fits = (map * whole + 2.0 * line) / ratio;
                let short = fits - Vec2::new(1.0 / ratio, 0.0);
                let fit = |size| limits_at(size, ratio, (10, 10), FitCeiling::Maximum).fit;
                assert_eq!(fit(fits) * ratio, whole, "{whole} at {ratio}");
                assert_eq!(fit(short) * ratio, whole - 1.0, "{whole} short at {ratio}");
            }
        }
        // The exact fit, drawn resampled, and the whole step below it leave
        // the line free as well. (At 1.25 the overview crops the map, and its
        // frame with it.)
        for ratio in [1.0_f32, 2.0, 3.0] {
            let canvas = Vec2::new(663.0, 600.0);
            let limits = limits_at(canvas, ratio, (27, 21), FitCeiling::Opening);
            let drawn = Vec2::new(432.0, 352.0) * limits.fit;
            let free = (canvas - drawn) * 0.5;
            assert!(
                free.min_element() >= frame_line(ratio) - 1e-3,
                "{free} at {ratio}"
            );
        }
    }

    /// A whole step the rest tolerance reaches, a device pixel short of the
    /// map and its frame, is not taken: the exact fit leaves the frame whole.
    #[test]
    fn a_step_within_the_rest_tolerance_still_leaves_the_frame_whole() {
        // 64 tiles draw 1024 wide; a canvas one device pixel short of them
        // and the line twice over fits them at about 0.999 of a step.
        for ratio in [1.0_f32, 2.0] {
            let line = (frame_line(ratio) * ratio).round();
            let width = (1024.0 * ratio - 1.0 + 2.0 * line) / ratio;
            let room = width - 2.0 * frame_line(ratio);
            let fit = |ceiling| limits_at(Vec2::new(width, 2000.0), ratio, (64, 10), ceiling).fit;
            // In a match, the exact fit, drawn resampled.
            let opening = fit(FitCeiling::Opening);
            assert!(
                1024.0 * opening <= room + 1e-3,
                "{width} at {ratio}: {opening}"
            );
            assert!(
                1024.0 * opening > room - 0.5,
                "{width} at {ratio}: {opening}"
            );
            // A map being drawn takes the whole step below, where there is
            // one, and the exact fit where there is not.
            let drawn = fit(FitCeiling::Maximum);
            assert!(1024.0 * drawn <= room + 1e-3, "{width} at {ratio}: {drawn}");
            if ratio >= 2.0 {
                assert_eq!(drawn * ratio, 1.0, "{width} at {ratio}");
            }
        }
    }

    /// The cropped overview is taken only where, along each axis, the map
    /// either overruns the canvas, its frame out of view with the strip, or
    /// leaves its frame whole: never where the map is in view and only its
    /// frame is shaved.
    #[test]
    fn the_cropped_overview_never_shaves_only_the_frame() {
        // 27×21 tiles draw 432×352. At 1x, 432 wide wants 436 with its frame.
        let fit =
            |width: f32| limits_at(Vec2::new(width, 600.0), 1.0, (27, 21), FitCeiling::Opening).fit;
        // The frame whole, or the map past both edges: 1x.
        assert_eq!(fit(436.0), 1.0);
        assert_eq!(fit(432.0), 1.0);
        assert_eq!(fit(420.0), 1.0);
        // The map in view, with room for only part of its frame: the exact
        // fit with the frame whole, under 1x.
        for width in [433.0, 434.0, 435.0] {
            let fit = fit(width);
            assert!(fit < 1.0, "{width}: {fit}");
            assert!(
                432.0 * fit <= width - 2.0 * frame_line(1.0) + 1e-3,
                "{width}: {fit}"
            );
        }
        // Down the other axis alike: 352 tall wants 356.
        let fit = |height: f32| {
            limits_at(Vec2::new(800.0, height), 1.0, (27, 21), FitCeiling::Opening).fit
        };
        assert_eq!(fit(356.0), 1.0);
        assert_eq!(fit(345.0), 1.0);
        assert!(fit(354.0) < 1.0);
    }

    #[test]
    fn the_whole_map_rests_at_a_whole_device_scale_or_the_exact_fit() {
        // 27×21 tiles draw 432×352; 663×600, less the frame's line on every
        // side, fits them at about 1.52x.
        let canvas = Vec2::new(663.0, 600.0);
        let exact_at = |ratio: f32| framed(canvas, ratio).x / 432.0;
        let exact = exact_at(1.0);
        let fit = |ratio, ceiling| limits_at(canvas, ratio, (27, 21), ceiling).fit;
        // One device pixel would leave a third of the canvas empty: the
        // exact fit it is, drawn resampled.
        assert_eq!(fit(1.0, FitCeiling::Opening), exact);
        // At 1.25 it fits at one device pixel, 0.8x, and two, 1.6x, leave
        // out 14 logical pixels at each side, under a tile: 1.6x it is.
        assert_eq!(fit(1.25, FitCeiling::Opening), 1.6);
        assert_eq!(fit(1.5, FitCeiling::Opening), exact_at(1.5));
        // Three device pixels, 1.5x, fill all but 2% of it.
        assert_eq!(fit(2.0, FitCeiling::Opening), 1.5);
        assert_eq!(fit(3.0, FitCeiling::Opening), exact_at(3.0));
        // A map being drawn keeps every texel whole.
        assert_eq!(fit(1.0, FitCeiling::Maximum), 1.0);
        assert_eq!(fit(1.5, FitCeiling::Maximum), 2.0 / 1.5);
        let limits = limits_at(canvas, 1.0, (27, 21), FitCeiling::Opening);
        assert!(limits.is_at_rest(exact));
        // The exact fit is the bottom of the ladder: the keys, a wheel and a
        // pinch leave it for the whole stops above it and come back to it.
        assert_eq!(limits.key_stops()[..3], [exact, 2.0, 3.0]);
        assert_eq!(limits.step(exact, 1), 2.0);
        assert_eq!(limits.step(2.0, -1), exact);
        assert_eq!(limits.settle(exact, exact * 1.1), 2.0);
        assert_eq!(limits.settle(2.0, 1.8), exact);
        assert_eq!(limits.nearest_rest(1.2), exact);
        assert_eq!(limits.nearest_rest(1.9), 2.0);

        // Below one device pixel per map pixel no whole step is left, and
        // the fit is exact.
        let small = limits_at(Vec2::new(300.0, 300.0), 1.0, (27, 21), FitCeiling::Opening);
        assert!((small.fit - framed(Vec2::splat(300.0), 1.0).x / 432.0).abs() < 1e-6);
        assert!(small.is_at_rest(small.fit));
        // Unless one device pixel leaves out no more than a tile at a side:
        // 432×352 at 1x in 410×340 leaves out 11 and 6.
        let near = limits_at(Vec2::new(410.0, 340.0), 1.0, (27, 21), FitCeiling::Opening);
        assert_eq!(near.fit, 1.0);

        // A small map is held at the opening scale, at the nearest whole
        // device pixel, unless the ceiling is raised.
        let large = Vec2::new(2000.0, 2000.0);
        let fit = |ratio, ceiling| limits_at(large, ratio, (10, 10), ceiling).fit;
        assert_eq!(fit(1.0, FitCeiling::Opening), 2.0);
        assert_eq!(fit(1.25, FitCeiling::Opening), 2.4);
        assert_eq!(fit(1.25, FitCeiling::Maximum), 4.0);
        assert_eq!(fit(1.1, FitCeiling::Maximum), 4.0 / 1.1);
    }

    #[test]
    fn a_gesture_settles_on_the_nearest_resting_scale_at_least_a_step_away() {
        let limits = limits_at(Vec2::new(100.0, 75.0), 1.0, (40, 40), FitCeiling::Opening);
        // One wheel notch is deliberate, and is not undone by the settle.
        assert_eq!(limits.settle(2.0, 2.32), 3.0);
        assert_eq!(limits.settle(2.0, 1.7), 1.0);
        // A nudge is.
        assert_eq!(limits.settle(2.0, 2.1), 2.0);
        assert_eq!(limits.settle(2.0, 1.9), 2.0);
        // Past halfway, by ratio, is the next scale; short of it, this one.
        assert_eq!(limits.settle(2.0, 2.6), 3.0);
        assert_eq!(limits.settle(3.0, 2.2), 2.0);
        assert_eq!(limits.settle(2.0, 3.6), 4.0);

        let limits = limits_at(Vec2::new(100.0, 75.0), 2.0, (40, 40), FitCeiling::Opening);
        assert_eq!(limits.settle(2.0, 2.3), 2.5);
        assert_eq!(limits.settle(2.0, 3.6), 3.5);
        let limits = limits_at(Vec2::new(100.0, 75.0), 1.25, (40, 40), FitCeiling::Opening);
        assert_eq!(limits.settle(2.4, 2.7), 3.2);
    }

    #[test]
    fn a_wheel_settles_on_a_resting_scale_about_the_pointer_once_it_stops() {
        let viewport = test_viewport(400, 300);
        let mut app = in_game_camera_app(viewport);
        let pointer = Vec2::new(300.0, 120.0);
        app.insert_resource(PointerPosition(Some(pointer)));
        let held = test_view(2.0).viewport_to_world(&viewport, pointer);

        wheel(-1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        // While it turns, the wheel zooms freely.
        assert!((camera_pose(&mut app).scale - 2.2550).abs() < 1e-3);

        let mut scales = Vec::new();
        for _ in 0..30 {
            advance(&mut app, 1.0 / 60.0);
            scales.push(camera_pose(&mut app).scale);
        }
        // It settles a whole step on, over a few frames, and no further.
        assert!(
            scales.windows(2).all(|pair| pair[0] <= pair[1]),
            "{scales:?}"
        );
        assert!(
            scales
                .iter()
                .filter(|scale| **scale > 2.26 && **scale < 3.0)
                .count()
                >= 3
        );
        let pose = camera_pose(&mut app);
        assert_eq!(pose.scale, 3.0);
        assert_eq!(goal(&app), None);
        // The board under the pointer stays under it, to the snap.
        let landed = pose.world_to_viewport(&viewport, held);
        assert!(landed.abs_diff_eq(pointer, 0.5), "{landed} != {pointer}");

        // Under reduced motion the settle lands at once.
        app.insert_resource(ReducedMotion(true));
        wheel(1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        advance(&mut app, WHEEL_IDLE_SECS);
        assert_eq!(camera_pose(&mut app).scale, 2.0);
        assert_eq!(goal(&app), None);
    }

    /// A wheel or pinch that cuts a zoom key's flight short starts from the
    /// scale on screen: zooming in from part way lands further in, not back
    /// on the scale the key left.
    #[test]
    fn a_gesture_during_a_zoom_step_settles_the_way_it_zoomed() {
        fn pinch(app: &mut App, phase: TouchPhase, id: u64, x: f32) {
            app.world_mut().write_message(TouchInput {
                phase,
                position: Vec2::new(x, 150.0),
                window: Entity::PLACEHOLDER,
                force: None,
                id,
            });
        }
        for pinched in [false, true] {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            assert_eq!(camera_pose(&mut app).scale, 2.0);
            press(KeyCode::Equal)(app.world_mut());
            if pinched {
                // The fingers land with the key, and spread the frame after.
                pinch(&mut app, TouchPhase::Started, 0, 150.0);
                pinch(&mut app, TouchPhase::Started, 1, 250.0);
            }
            advance(&mut app, 1.0 / 60.0);
            app.world_mut()
                .resource_mut::<ButtonInput<KeyCode>>()
                .clear();
            let shown = camera_pose(&mut app).scale;
            assert!(shown > 2.0 && shown < 2.4, "{pinched}: {shown}");

            if pinched {
                pinch(&mut app, TouchPhase::Moved, 1, 262.0);
                advance(&mut app, 1.0 / 60.0);
                pinch(&mut app, TouchPhase::Ended, 1, 262.0);
                pinch(&mut app, TouchPhase::Ended, 0, 150.0);
            } else {
                wheel(-1.0)(app.world_mut());
            }
            for _ in 0..60 {
                advance(&mut app, 1.0 / 60.0);
            }
            assert_eq!(camera_pose(&mut app).scale, 3.0, "{pinched}");
        }
    }

    #[test]
    fn a_wheel_burst_over_long_frames_is_one_gesture() {
        // Frames longer than the idle time: each notch arrives in its own,
        // and the frame a notch arrives in does not count toward the end.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        wheel(-1.0)(app.world_mut());
        advance(&mut app, 0.13);
        wheel(-1.0)(app.world_mut());
        advance(&mut app, 0.13);
        assert_eq!(goal(&app), None, "no settle while the wheel turns");
        // Two notches from 2x come to about 2.54x: one stop on, not two.
        for _ in 0..10 {
            advance(&mut app, 0.13);
        }
        assert_eq!(camera_pose(&mut app).scale, 3.0);

        // A slow pinch, a few percent a long frame, zooms as it goes.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        let pinch = |app: &mut App, phase, id, x| {
            app.world_mut().write_message(TouchInput {
                phase,
                position: Vec2::new(x, 150.0),
                window: Entity::PLACEHOLDER,
                force: None,
                id,
            });
        };
        pinch(&mut app, TouchPhase::Started, 0, 150.0);
        pinch(&mut app, TouchPhase::Started, 1, 250.0);
        advance(&mut app, 0.13);
        let mut spread = 100.0;
        for _ in 0..8 {
            spread *= 1.036;
            pinch(&mut app, TouchPhase::Moved, 1, 150.0 + spread);
            advance(&mut app, 0.13);
        }
        let scale = camera_pose(&mut app).scale;
        assert!((scale - 2.0 * 1.036_f32.powi(8)).abs() < 1e-3, "{scale}");
        pinch(&mut app, TouchPhase::Ended, 1, 150.0 + spread);
        for _ in 0..4 {
            advance(&mut app, 0.13);
        }
        assert_eq!(camera_pose(&mut app).scale, 3.0);
    }

    #[test]
    fn a_sideways_swipe_leaves_a_zoom_step_alone() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, ZOOM_EASE_SECS * 0.3);
        app.world_mut().write_message(MouseWheel {
            unit: MouseScrollUnit::Pixel,
            x: 40.0,
            y: 0.0,
            window: Entity::PLACEHOLDER,
            phase: TouchPhase::Moved,
        });
        advance(&mut app, ZOOM_EASE_SECS);
        assert_eq!(camera_pose(&mut app).scale, 3.0);
        assert_eq!(goal(&app), None);
    }

    #[test]
    fn a_zoom_during_a_slide_lets_the_slide_arrive() {
        let viewport = test_viewport(400, 300);
        let framed = Vec2::new(120.0, -80.0);

        // A key while a selection is being framed.
        let mut app = in_game_camera_app(viewport);
        app.world_mut()
            .write_message(FocusBoardOn { world: framed });
        advance(&mut app, PAN_EASE_SECS * 0.3);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        advance(&mut app, PAN_EASE_SECS);
        let pose = camera_pose(&mut app);
        assert_eq!(pose.scale, 3.0);
        assert!(pose.center.abs_diff_eq(framed, 0.5), "{pose:?}");

        // A wheel that settles while a selection is being framed.
        let mut app = in_game_camera_app(viewport);
        wheel(-1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        app.world_mut()
            .write_message(FocusBoardOn { world: framed });
        for _ in 0..30 {
            advance(&mut app, 1.0 / 60.0);
        }
        let pose = camera_pose(&mut app);
        assert_eq!(pose.scale, 3.0);
        assert!(pose.center.abs_diff_eq(framed, 0.5), "{pose:?}");
    }

    #[test]
    fn leaving_a_board_or_its_focus_leaves_no_move_or_gesture_behind() {
        use crate::core::AppState;

        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.world_mut().write_message(CameraCommand::FitBoard);
        wheel(-1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        app.world_mut()
            .resource_mut::<NextState<AppState>>()
            .set(AppState::Loading);
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(goal(&app), None);
        assert_eq!(app.world().resource::<CameraMotion>().gesture(), None);
        assert_eq!(app.world().resource::<SnappedCenter>().0, None);

        // Two fingers down and a lost focus: the pinch settles, and no
        // finger is left behind to hold the next one open.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        touch_at(&mut app, 1, TouchPhase::Started, 150.0);
        touch_at(&mut app, 2, TouchPhase::Started, 250.0);
        advance(&mut app, 1.0 / 60.0);
        touch_at(&mut app, 2, TouchPhase::Moved, 290.0);
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).scale, 2.8);
        app.world_mut().write_message(KeyboardFocusLost);
        for _ in 0..20 {
            advance(&mut app, 1.0 / 60.0);
        }
        assert_eq!(camera_pose(&mut app).scale, 3.0);
        assert!(
            app.world()
                .resource::<TouchCameraState>()
                .contacts
                .is_empty()
        );
        assert_eq!(app.world().resource::<CameraMotion>().gesture(), None);
    }

    #[test]
    fn a_drag_during_a_zoom_ease_stops_at_the_edge() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        let mut centers = Vec::new();
        for _ in 0..12 {
            app.world_mut().write_message(PointerGesture {
                kind: PointerGestureKind::DragMove,
                delta: Vec2::new(400.0, 0.0),
                board: None,
                coarse: false,
            });
            advance(&mut app, 1.0 / 60.0);
            centers.push(camera_pose(&mut app).center.x);
        }
        // At 3x the 400-wide canvas shows 133⅓ of the map's 640 units, so
        // the map's edge rests a tile past the view's at 269⅓ and a drag may
        // stretch it a tile more. The zoom's own ends stop at the edge; once
        // it lands the drag stretches, and is held at the end of the stretch.
        let (edge, stretched) = (320.0 - 200.0 / 3.0 + 16.0, 320.0 - 200.0 / 3.0 + 32.0);
        assert!(
            centers.iter().all(|x| *x >= -stretched - 0.34),
            "{centers:?}"
        );
        assert!(
            centers[..6].iter().all(|x| *x >= -edge - 0.34),
            "{centers:?}"
        );
        assert!((camera_pose(&mut app).center.x + stretched).abs() < 0.34);
        assert_eq!(camera_pose(&mut app).scale, 3.0);

        // Let go, and it springs back to the edge.
        app.world_mut().write_message(PointerGesture {
            kind: PointerGestureKind::DragEnd,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        });
        for _ in 0..12 {
            advance(&mut app, 1.0 / 60.0);
        }
        assert!((camera_pose(&mut app).center.x + edge).abs() < 0.34);
    }

    #[test]
    fn a_zoom_step_eases_about_its_anchor_and_lands_on_time() {
        let viewport = test_viewport(400, 300);
        let mut app = in_game_camera_app(viewport);
        let anchor = Vec2::new(100.0, 200.0);
        let held = test_view(2.0).viewport_to_world(&viewport, anchor);

        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: Some(anchor),
        });
        advance(&mut app, ZOOM_EASE_SECS * 0.4);
        let mid = camera_pose(&mut app);
        assert!(mid.scale > 2.0 && mid.scale < 3.0, "{}", mid.scale);
        let landed = mid.world_to_viewport(&viewport, held);
        assert!(landed.abs_diff_eq(anchor, 0.5), "{landed} != {anchor}");

        // A second press while it eases goes a stop past where it was going.
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: Some(anchor),
        });
        advance(&mut app, ZOOM_EASE_SECS);
        let end = camera_pose(&mut app);
        assert_eq!(end.scale, 4.0);
        assert_eq!(goal(&app), None);
        let landed = end.world_to_viewport(&viewport, held);
        assert!(landed.abs_diff_eq(anchor, 0.5), "{landed} != {anchor}");
    }

    #[test]
    fn the_whole_map_is_drawn_resampled_only_while_it_rests_between_whole_scales() {
        // 40×41 tiles in 1000×800 fit at about 1.22 device pixels a map
        // pixel, which one would leave a fifth of the canvas empty at.
        let viewport = test_viewport(1000, 800);
        let mut app = in_game_camera_app(viewport);
        let prescale = |app: &App| app.world().resource::<Prescale>().0;
        assert_eq!(prescale(&app), 0);

        send(&mut app, CameraCommand::FitBoard);
        assert_eq!(prescale(&app), 0, "on its way there it is drawn straight");
        advance(&mut app, ZOOM_EASE_SECS);
        let fit = camera_pose(&mut app).scale;
        assert!((fit - 796.0 / 656.0).abs() < 1e-4, "{fit}");
        assert_eq!(prescale(&app), 1);

        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: 1,
                anchor: None,
            },
        );
        assert_eq!(prescale(&app), 0);
        advance(&mut app, ZOOM_EASE_SECS);
        assert_eq!(camera_pose(&mut app).scale, 2.0);
        assert_eq!(prescale(&app), 0);

        send(
            &mut app,
            CameraCommand::ZoomStep {
                steps: -1,
                anchor: None,
            },
        );
        advance(&mut app, ZOOM_EASE_SECS);
        assert_eq!(camera_pose(&mut app).scale, fit);
        assert_eq!(prescale(&app), 1);

        // Leaving the game draws the next board straight until it rests.
        app.world_mut()
            .resource_mut::<NextState<AppState>>()
            .set(AppState::Menu);
        app.update();
        assert_eq!(prescale(&app), 0);
    }

    #[test]
    fn the_map_edge_rests_a_tile_inside_the_view() {
        let viewport = test_viewport(400, 300);
        let far = Vec2::new(1000.0, -1000.0);
        // 40×40 tiles are 640×656 units, against 200×150 shown at 2x: the
        // map's edge may rest a tile past the view's and no further.
        assert_eq!(
            keep_center_on_map(far, &test_map(40, 40), &viewport, 2.0),
            Vec2::new(320.0 - 100.0 + 16.0, -(328.0 - 75.0 + 16.0))
        );
        // 10×10 tiles are 160×176: across it fits, and stays in the middle;
        // down it is 13 units over each side, and may pass by as much.
        assert_eq!(
            keep_center_on_map(far, &test_map(10, 10), &viewport, 2.0),
            Vec2::new(0.0, -26.0)
        );
        // 4×4 tiles fit both ways.
        assert_eq!(
            keep_center_on_map(far, &test_map(4, 4), &viewport, 2.0),
            Vec2::ZERO
        );
        // The top is the drawn map's own, the overhang row above the first
        // tile row: the view goes no further than it, so the first row has
        // a tile of room above it, as the bottom row has below it.
        let up = keep_center_on_map(-far, &test_map(40, 40), &viewport, 2.0);
        assert_eq!(up, Vec2::new(-(320.0 - 100.0 + 16.0), 328.0 - 75.0));
        let view_top = up.y + 75.0;
        let row_0_top = test_map(40, 40).height() as f32 * TILE_SIZE * 0.5 - TILE_SIZE * 0.5;
        assert_eq!(view_top - row_0_top, TILE_SIZE);
        let view_bottom = keep_center_on_map(far, &test_map(40, 40), &viewport, 2.0).y - 75.0;
        let last_row_bottom = row_0_top - 40.0 * TILE_SIZE;
        assert_eq!(last_row_bottom - view_bottom, TILE_SIZE);

        // A drag past the edge stretches a tile further and holds; let go,
        // it springs back to the edge, or lands there at once under reduced
        // motion.
        for reduced in [false, true] {
            let mut app = in_game_camera_app(viewport);
            app.insert_resource(ReducedMotion(reduced));
            for _ in 0..20 {
                app.world_mut().write_message(PointerGesture {
                    kind: PointerGestureKind::DragMove,
                    delta: Vec2::new(200.0, 200.0),
                    board: None,
                    coarse: false,
                });
                advance(&mut app, 1.0 / 60.0);
            }
            assert_eq!(camera_pose(&mut app).center, Vec2::new(-252.0, 269.0));
            app.world_mut().write_message(PointerGesture {
                kind: PointerGestureKind::DragEnd,
                delta: Vec2::ZERO,
                board: None,
                coarse: false,
            });
            advance(&mut app, 1.0 / 60.0);
            let mid = camera_pose(&mut app).center;
            if reduced {
                assert_eq!(mid, Vec2::new(-236.0, 253.0));
            } else {
                assert_eq!(mid, Vec2::new(-252.0, 269.0));
                advance(&mut app, EDGE_SPRING_SECS * 0.5);
                let half = camera_pose(&mut app).center;
                assert!(half.x > -252.0 && half.x < -236.0, "{half}");
                advance(&mut app, EDGE_SPRING_SECS);
                assert_eq!(camera_pose(&mut app).center, Vec2::new(-236.0, 253.0));
            }
        }
    }

    #[test]
    fn a_zoom_under_a_drag_that_leaves_the_view_past_the_edge_springs_back() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        let gesture = |kind| PointerGesture {
            kind,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart));
        advance(&mut app, 1.0 / 60.0);
        // As a zoom out under the drag would leave it: past the edge's 236
        // and within the stretch's 252.
        app.insert_resource(ViewTransform {
            center: Vec2::new(-245.0, 0.0),
            scale: 2.0,
        });
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).center.x, -245.0);

        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragEnd));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).center.x, -245.0);
        advance(&mut app, EDGE_SPRING_SECS * 0.5);
        let half = camera_pose(&mut app).center.x;
        assert!(half > -245.0 && half < -236.0, "{half}");
        advance(&mut app, EDGE_SPRING_SECS);
        assert_eq!(camera_pose(&mut app).center.x, -236.0);
    }

    /// A drag let go of past the edge while the wheel still zooms it goes
    /// back to the edge at once, and the wheel's zoom settles as it would:
    /// a spring would have to end the gesture it flew under.
    #[test]
    fn a_drag_let_go_past_the_edge_under_the_wheel_goes_back_at_once() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        let gesture = |kind| PointerGesture {
            kind,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(MouseWheel {
            unit: MouseScrollUnit::Line,
            x: 0.0,
            y: -1.0,
            window: Entity::PLACEHOLDER,
            phase: TouchPhase::Moved,
        });
        advance(&mut app, 1.0 / 60.0);
        let scale = camera_pose(&mut app).scale;
        app.insert_resource(ViewTransform {
            center: Vec2::new(-1000.0, 0.0),
            scale,
        });
        advance(&mut app, 1.0 / 60.0);
        let past = camera_pose(&mut app).center.x;

        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragEnd));
        advance(&mut app, 1.0 / 60.0);
        let at = camera_pose(&mut app);
        let reach = edge_reach(
            app.world().resource::<GameMap>(),
            app.world().resource::<Viewport>(),
            at.scale,
        );
        let edge = MAP_CENTER_WORLD.x + reach.min.x;
        assert!(past < edge, "past the edge: {past} < {edge}");
        // At the edge at once, to the device pixel the snap puts it on.
        assert!(
            (at.center.x - edge).abs() <= 0.5,
            "{} at {edge}",
            at.center.x
        );
        assert!(app.world().resource::<CameraMotion>().gesture().is_some());
        advance(&mut app, 1.0);
        let pose = camera_pose(&mut app);
        assert!(
            app.world().resource::<CameraMotion>().gesture().is_none(),
            "the wheel settles"
        );
        assert_ne!(pose.scale, scale);
    }

    /// A finger flung while a zoom still settles under it leaves the zoom
    /// to land: the board does not glide out from under it.
    #[test]
    fn a_fling_leaves_a_settling_zoom_to_land() {
        let mut app = fling_app(Vec2::ZERO);
        let start = camera_pose(&mut app).scale;
        drag_then(
            &mut app,
            Vec2::new(-12.0, 0.0),
            8,
            1.0 / 60.0,
            true,
            |app| {
                app.world_mut().write_message(CameraCommand::ZoomStep {
                    steps: 1,
                    anchor: None,
                });
                advance(app, 1.0 / 60.0);
            },
        );
        assert!(!gliding(&app), "no glide from under the zoom");
        let heading = app
            .world()
            .resource::<CameraMotion>()
            .destination(app.world().resource::<ViewTransform>());
        assert!(heading.scale > start, "{heading:?}");
        advance(&mut app, 1.0);
        assert_eq!(camera_pose(&mut app).scale, heading.scale);
    }

    /// A drag takes the camera from a slide under way, which it drops at
    /// once; a zoom goes on under it, and a follow carrying one is still
    /// waited on.
    #[test]
    fn a_drag_drops_a_slide_and_carries_a_zoom() {
        let gesture = |kind| PointerGesture {
            kind,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        };
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(CameraMotion::flying(follow_flight()));
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(goal(&app), None, "the slide is dropped");
        assert!(!is_following(app.world()));

        let zoom = Flight {
            to: ViewTransform {
                center: Vec2::new(40.0, 0.0),
                scale: 3.0,
            },
            aim: Aim::new(ScaleAim::Near(3.0), Place::Center(Vec2::new(40.0, 0.0))),
            ..follow_flight()
        };
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(CameraMotion::flying(zoom));
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart));
        advance(&mut app, 1.0 / 60.0);
        assert!(app.world().resource::<CameraMotion>().is_in_hand());
        assert!(goal(&app).is_some(), "the zoom goes on");
        assert!(is_following(app.world()), "and is waited on");
    }

    /// The board putting a view in place, as it puts back the view a
    /// picked-up unit's drag left, leaves a wheel or pinch under way to
    /// settle.
    #[test]
    fn a_view_put_back_under_the_wheel_leaves_it_to_settle() {
        use bevy::ecs::system::RunSystemOnce;
        let mut app = camera_command_app(test_viewport(400, 300), test_map(40, 40));
        app.insert_resource(CameraMotion::zooming(2.0));
        let pose = ViewTransform {
            center: Vec2::new(-100.0, 50.0),
            scale: 2.5,
        };
        app.world_mut()
            .run_system_once(move |mut cut: CameraCut| cut.cut_to(pose))
            .unwrap();
        assert_eq!(camera_pose(&mut app), pose);
        assert!(
            app.world().resource::<CameraMotion>().gesture().is_some(),
            "the wheel still settles"
        );
    }

    #[test]
    fn a_drag_past_the_edge_gives_less_than_it_is_dragged() {
        let reach = Rect {
            min: Vec2::new(-100.0, -50.0),
            max: Vec2::new(100.0, 50.0),
        };
        // Inside the edge, as dragged.
        assert_eq!(
            stretch_past_edge(Vec2::ZERO, Vec2::new(90.0, -40.0), reach),
            Vec2::new(90.0, -40.0)
        );
        // Ten units past it give three and a half.
        assert_eq!(
            stretch_past_edge(Vec2::new(90.0, 0.0), Vec2::new(110.0, 0.0), reach),
            Vec2::new(103.5, 0.0)
        );
        // Back toward the edge, as dragged.
        assert_eq!(
            stretch_past_edge(Vec2::new(110.0, 0.0), Vec2::new(105.0, 0.0), reach),
            Vec2::new(105.0, 0.0)
        );
        // Never past the end of the stretch.
        assert_eq!(
            stretch_past_edge(Vec2::new(110.0, 0.0), Vec2::new(500.0, -500.0), reach),
            Vec2::new(100.0 + EDGE_STRETCH, -50.0 - EDGE_STRETCH)
        );
        // Each side holds at its own edge: a top nearer the middle than the
        // bottom stretches from there.
        let reach = Rect {
            min: Vec2::new(-100.0, -50.0),
            max: Vec2::new(100.0, 20.0),
        };
        assert_eq!(
            stretch_past_edge(Vec2::ZERO, Vec2::new(0.0, -40.0), reach),
            Vec2::new(0.0, -40.0)
        );
        assert_eq!(
            stretch_past_edge(Vec2::new(0.0, 10.0), Vec2::new(0.0, 30.0), reach),
            Vec2::new(0.0, 23.5)
        );
        assert_eq!(
            stretch_past_edge(Vec2::ZERO, Vec2::new(0.0, 500.0), reach),
            Vec2::new(0.0, 20.0 + EDGE_STRETCH)
        );
    }

    #[test]
    fn a_slow_drag_keeps_the_board_under_the_pointer_between_device_pixels() {
        // At 1.25 device pixels per logical pixel and 2.4x, a logical pixel
        // of drag is 1.25 device pixels: snapping each frame's center and
        // building on it would lose a quarter pixel a frame.
        let viewport = Viewport::from_physical(500, 400, 1.25);
        let mut app = in_game_camera_app(viewport);
        let start = camera_pose(&mut app);
        assert_eq!(start.scale, 2.4);
        for _ in 0..40 {
            app.world_mut().write_message(PointerGesture {
                kind: PointerGestureKind::DragMove,
                delta: Vec2::new(1.0, 0.0),
                board: None,
                coarse: false,
            });
            advance(&mut app, 1.0 / 60.0);
        }
        let moved = start.center.x - camera_pose(&mut app).center.x;
        let half_device_pixel = 0.5 / (2.4 * 1.25);
        assert!(
            (moved - 40.0 / 2.4).abs() <= half_device_pixel + 1e-4,
            "{moved}"
        );
    }

    #[test]
    fn an_odd_canvas_leaves_no_offset_once_it_is_even_again() {
        // 27 tiles at 2x fill 864 pixels exactly. A canvas one pixel wider for
        // a frame snaps the board half a pixel; back at 864 it is flush.
        let mut app = in_game_camera_app(test_viewport(865, 704));
        app.insert_resource(test_map(27, 21));
        advance(&mut app, 1.0 / 60.0);
        app.insert_resource(test_viewport(864, 704));
        advance(&mut app, 1.0 / 60.0);
        let pose = camera_pose(&mut app);
        assert_eq!(pose.center, Vec2::ZERO);
        let view = compute_board_view(
            &test_map(27, 21),
            &test_viewport(864, 704),
            FitCeiling::Opening,
            pose.scale,
            pose.center,
        )
        .unwrap();
        assert_eq!(view.view.x, 0.0);
    }

    #[test]
    fn a_new_pixel_ratio_brings_the_scale_to_rest_at_once() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        assert_eq!(camera_pose(&mut app).scale, 2.0);
        // 2x is 2.5 device pixels at 1.25: halves go up.
        app.insert_resource(Viewport::from_physical(500, 375, 1.25));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).scale, 2.4);
        // 2.4x is 3.6 device pixels at 1.5.
        app.insert_resource(Viewport::from_physical(600, 450, 1.5));
        advance(&mut app, 1.0 / 60.0);
        assert!((camera_pose(&mut app).scale - 4.0 / 1.5).abs() < 1e-6);
        assert_eq!(goal(&app), None);
    }

    #[test]
    fn the_whole_map_stays_whole_across_a_new_pixel_ratio_or_canvas() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        let looking = camera_pose(&mut app);
        let fit_at = |app: &App| {
            let limits = ZoomLimits::new(
                app.world().resource::<GameMap>(),
                app.world().resource::<Viewport>(),
                FitCeiling::Opening,
            );
            limits.fit
        };
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0);
        assert_eq!(camera_pose(&mut app).scale, fit_at(&app));

        for viewport in [
            Viewport::from_physical(500, 375, 1.25),
            Viewport::from_physical(600, 450, 1.5),
            Viewport::from_physical(700, 520, 1.0),
            Viewport::from_physical(800, 600, 2.0),
        ] {
            app.insert_resource(viewport);
            advance(&mut app, 1.0 / 60.0);
            let pose = camera_pose(&mut app);
            let fit = fit_at(&app);
            assert!(
                (pose.scale - fit).abs() <= fit * 1e-4,
                "{viewport:?}: {pose:?}"
            );
            // In the middle, to the device pixel the snap puts it on.
            let device_px = 1.0 / (pose.scale * viewport.scale_factor);
            assert!(
                pose.center.abs_diff_eq(MAP_CENTER_WORLD, device_px),
                "{viewport:?}: {pose:?}"
            );
        }

        // Back goes where it was before the whole map.
        app.world_mut().write_message(CameraCommand::RestoreView);
        advance(&mut app, 1.0);
        assert_eq!(camera_pose(&mut app).center, looking.center);

        // A change on the way to the whole map, to a canvas with a fit of its
        // own, heads for the new one at once.
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        app.insert_resource(Viewport::from_physical(700, 520, 1.0));
        advance(&mut app, 1.0 / 60.0);
        let fit = fit_at(&app);
        let heading = app
            .world()
            .resource::<CameraMotion>()
            .flight()
            .expect("still on the way")
            .to
            .scale;
        assert!((heading - fit).abs() <= fit * 1e-4, "heading for {heading}");
        // The new canvas chose the new fit, not the viewer: it is no zoom of
        // theirs to speak of.
        assert_eq!(
            app.world().resource::<CameraMotion>().scaled_by(),
            ViewMover::Board
        );
        advance(&mut app, 1.0);
        assert!((camera_pose(&mut app).scale - fit).abs() <= fit * 1e-4);
    }

    /// A zoom taken in the frame the canvas changes under the whole map is
    /// kept: it leaves the whole map rather than being refitted onto it.
    #[test]
    fn a_zoom_in_the_frame_the_canvas_changes_leaves_the_whole_map() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0);
        assert!(app.world().resource::<WholeMap>().is_open());

        app.insert_resource(Viewport::from_physical(600, 450, 1.0));
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        advance(&mut app, 1.0);

        let fit = ZoomLimits::new(
            app.world().resource::<GameMap>(),
            app.world().resource::<Viewport>(),
            FitCeiling::Opening,
        )
        .fit;
        assert!(camera_pose(&mut app).scale > fit);
        assert!(!app.world().resource::<WholeMap>().is_open());
    }

    /// The outline on the whole map is the view Back returns to on the
    /// canvas as it is now, not as it was when the whole map opened.
    #[test]
    fn the_outline_follows_the_canvas_back_returns_to() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        let looking = camera_pose(&mut app);
        assert_eq!(looking.scale, 2.0);
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0);

        app.insert_resource(Viewport::from_physical(800, 600, 1.0));
        advance(&mut app, 1.0 / 60.0);

        let mut expected = WholeMap::default();
        expected.open(Rect::from_center_size(
            looking.center,
            Vec2::new(800.0, 600.0) / 2.0,
        ));
        assert_eq!(*app.world().resource::<WholeMap>(), expected);
    }

    #[test]
    fn a_board_opens_at_the_touch_floor_for_a_finger_the_page_reported() {
        let mut app = camera_plugin_app(test_viewport(400, 300));
        app.insert_resource(PointerIsCoarse(true));
        app.world_mut()
            .resource_mut::<NextState<AppState>>()
            .set(AppState::InGame);
        app.update();
        // 2.5x rounds up to 3, about the middle of the board.
        let pose = camera_pose(&mut app);
        assert_eq!(pose.scale, 3.0);
        assert_eq!(pose.center, ViewTransform::default().center);

        // Zoomed out by the player, it stays: the floor is the opening's.
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: -1,
            anchor: None,
        });
        advance(&mut app, 1.0);
        assert_eq!(camera_pose(&mut app).scale, 2.0);
        touch_at(&mut app, 1, TouchPhase::Started, 100.0);
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(camera_pose(&mut app).scale, 2.0);

        // The next board opens at the floor again.
        for state in [AppState::Menu, AppState::InGame] {
            app.world_mut()
                .resource_mut::<NextState<AppState>>()
                .set(state);
            app.update();
        }
        assert_eq!(camera_pose(&mut app).scale, 3.0);
    }

    /// The page's opening scale is lifted to the touch floor for a finger, so
    /// a phone's first tap acts rather than zooms, and kept for a mouse.
    #[test]
    fn an_opening_below_the_touch_floor_is_lifted_to_it_for_a_finger() {
        for (coarse, opens_at) in [(true, 3.0), (false, 1.0)] {
            let mut app = camera_plugin_app(test_viewport(400, 300));
            app.insert_resource(PointerIsCoarse(coarse));
            app.world_mut()
                .resource_mut::<NextState<AppState>>()
                .set(AppState::InGame);
            app.update();
            app.world_mut()
                .write_message(CameraCommand::OpenView { scale: 1.0 });
            advance(&mut app, 1.0);
            assert_eq!(camera_pose(&mut app).scale, opens_at, "coarse: {coarse}");
        }
    }

    #[test]
    fn a_first_touch_the_page_did_not_report_grows_the_board_about_the_finger() {
        let viewport = test_viewport(400, 300);
        let mut app = in_game_camera_app(viewport);
        let before = camera_pose(&mut app);
        assert_eq!(before.scale, 2.0);
        let finger = Vec2::new(100.0, 150.0);
        let under = before.viewport_to_world(&viewport, finger);
        // The finger shows the pointer is coarse, as the gestures would.
        app.insert_resource(PointerIsCoarse(true));
        touch_at(&mut app, 1, TouchPhase::Started, finger.x);
        app.update();
        let after = camera_pose(&mut app);
        assert_eq!(after.scale, 3.0);
        assert!(
            after
                .viewport_to_world(&viewport, finger)
                .abs_diff_eq(under, 1.0 / 3.0),
            "{after:?}"
        );
    }

    #[test]
    fn a_frame_moves_the_board_only_as_far_as_its_tiles_need() {
        // 200×150 world units shown, a tile kept inside each edge.
        let half = Vec2::new(100.0, 75.0);
        let frame = |low: (f32, f32), high: (f32, f32), unit: (f32, f32)| FrameBoardOn {
            low: low.into(),
            high: high.into(),
            unit: unit.into(),
        };
        // In view: no move.
        assert_eq!(
            frame_from(
                Vec2::ZERO,
                frame((-40.0, -30.0), (40.0, 30.0), (0.0, 0.0)),
                half
            ),
            Vec2::ZERO
        );
        // Off the right and the foot: in just far enough, a tile inside.
        assert_eq!(
            frame_from(
                Vec2::ZERO,
                frame((40.0, -80.0), (120.0, 0.0), (80.0, -40.0)),
                half
            ),
            Vec2::new(120.0 + 8.0 + 16.0 - 100.0, -80.0 - 8.0 - 16.0 + 75.0)
        );
        // Taller than the view, the unit in view: still that way, where
        // centering the range would have slid it 100 up.
        assert_eq!(
            frame_from(
                Vec2::ZERO,
                frame((0.0, -200.0), (0.0, 0.0), (0.0, -40.0)),
                half
            ),
            Vec2::ZERO
        );
        // Taller than the view, the unit by the foot: in just far enough to
        // keep its own tile a tile inside.
        assert_eq!(
            frame_from(
                Vec2::ZERO,
                frame((0.0, -200.0), (0.0, 0.0), (0.0, -64.0)),
                half
            ),
            Vec2::new(0.0, -64.0 - 8.0 - 16.0 + 75.0)
        );
    }

    /// A finger's pan in the camera's own words: pressed, dragged `step`
    /// logical pixels a frame for `frames` frames of `frame` seconds, and let
    /// go in the frame after.
    fn drag_and_let_go(app: &mut App, step: Vec2, frames: usize, frame: f32, coarse: bool) {
        drag_then(app, step, frames, frame, coarse, |_| {});
    }

    /// [`drag_and_let_go`], with `before_release` done just before the
    /// frame the finger lets go in.
    fn drag_then(
        app: &mut App,
        step: Vec2,
        frames: usize,
        frame: f32,
        coarse: bool,
        before_release: impl FnOnce(&mut App),
    ) {
        let gesture = |kind, delta| PointerGesture {
            kind,
            delta,
            board: None,
            coarse,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart, Vec2::ZERO));
        advance(app, frame);
        for _ in 0..frames {
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragMove, step));
            advance(app, frame);
        }
        before_release(app);
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragEnd, Vec2::ZERO));
        advance(app, frame);
    }

    fn gliding(app: &App) -> bool {
        app.world().resource::<CameraMotion>().is_gliding()
    }

    /// The board in play at 2x on a 400x300 canvas, with motion allowed,
    /// centered at `center`. The left edge rests at x = -236.
    fn fling_app(center: Vec2) -> App {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ViewTransform { center, scale: 2.0 });
        advance(&mut app, 1.0 / 60.0);
        app
    }

    /// Where the camera stands each frame of `frame` seconds until it rests.
    fn glide_path(app: &mut App, frame: f32) -> Vec<Vec2> {
        let mut path = vec![camera_pose(app).center];
        for _ in 0..1000 {
            if !app.world().resource::<CameraMotion>().is_traveling() {
                return path;
            }
            advance(app, frame);
            path.push(camera_pose(app).center);
        }
        panic!("the glide never rested");
    }

    fn trail_of(
        samples: &[(f32, Vec2)],
    ) -> std::collections::VecDeque<(std::time::Duration, Vec2)> {
        samples
            .iter()
            .map(|&(at, pulled)| (std::time::Duration::from_secs_f32(at), pulled))
            .collect()
    }

    #[test]
    fn a_release_is_read_from_the_last_moves_of_the_finger() {
        // Steady at 600 units a second, read over the last 80 ms of frames.
        let steady: Vec<_> = (0..20)
            .map(|frame| (frame as f32 / 60.0, Vec2::new(10.0 * frame as f32, 0.0)))
            .collect();
        let velocity = release_velocity(&trail_of(&steady));
        assert!(
            velocity.abs_diff_eq(Vec2::new(600.0, 0.0), 0.5),
            "{velocity}"
        );
        // Two samples give the speed between them.
        let velocity = release_velocity(&trail_of(&steady[18..]));
        assert!(
            velocity.abs_diff_eq(Vec2::new(600.0, 0.0), 0.5),
            "{velocity}"
        );

        // A flick that slowed at the end is read at the end: what came
        // before the last 80 ms counts for nothing.
        let mut slowed = steady.clone();
        let last = slowed.last().copied().unwrap();
        slowed.extend((1..=6).map(|frame| {
            (
                last.0 + frame as f32 / 60.0,
                last.1 + Vec2::new(0.0, -frame as f32),
            )
        }));
        let velocity = release_velocity(&trail_of(&slowed));
        assert!(
            velocity.abs_diff_eq(Vec2::new(0.0, -60.0), 0.5),
            "{velocity}"
        );

        // A finger that never moved has no speed.
        assert_eq!(release_velocity(&trail_of(&steady[..1])), Vec2::ZERO);
        assert_eq!(release_velocity(&trail_of(&[])), Vec2::ZERO);

        // The trail keeps only the last 80 ms, and merges moves in a frame.
        let mut trail = FingerTrail::default();
        trail.follow(std::time::Duration::ZERO);
        for frame in 1..=30 {
            trail.pulled += Vec2::new(5.0, 0.0);
            let at = std::time::Duration::from_secs_f32(frame as f32 / 120.0);
            trail.note(at);
            trail.pulled += Vec2::new(5.0, 0.0);
            trail.note(at);
        }
        assert!(trail.samples.len() <= 11, "{}", trail.samples.len());
        // The lift a frame later is read as the moves before it went: ten
        // units a frame at 120 Hz.
        let let_go = std::time::Duration::from_secs_f32(31.0 / 120.0);
        let release = trail.let_go(let_go).unwrap();
        assert!((release.velocity.x - 1200.0).abs() < 1.0, "{release:?}");
        assert!(!release.with_last_move);
        assert_eq!(trail.let_go(let_go), None, "let go once");

        // A finger that stood still before it lifted has no speed.
        let mut trail = FingerTrail::default();
        trail.follow(std::time::Duration::ZERO);
        for frame in 1..=30 {
            trail.pulled += Vec2::new(10.0, 0.0);
            trail.note(std::time::Duration::from_secs_f32(frame as f32 / 120.0));
        }
        let stood = 30.0 / 120.0 + FLING_STILL_SECS * 1.1;
        let release = trail.let_go(std::time::Duration::from_secs_f32(stood));
        assert_eq!(release.map(|release| release.velocity), Some(Vec2::ZERO));

        // A lift in the frame of the last move says so.
        let mut trail = FingerTrail::default();
        trail.follow(std::time::Duration::ZERO);
        let last = std::time::Duration::from_secs_f32(10.0 / 120.0);
        for frame in 1..=10 {
            trail.pulled += Vec2::new(10.0, 0.0);
            trail.note(std::time::Duration::from_secs_f32(frame as f32 / 120.0));
        }
        let release = trail.let_go(last).unwrap();
        assert!(release.with_last_move);
        assert!((release.velocity.x - 1200.0).abs() < 1.0, "{release:?}");
    }

    #[test]
    fn only_a_finger_moving_fast_enough_glides() {
        let reach = Rect::from_center_size(Vec2::ZERO, Vec2::splat(10_000.0));
        let at = |speed: f32| plan_glide(Vec2::ZERO, Vec2::new(speed / 2.0, 0.0), 2.0, reach);
        // The threshold is in logical pixels: at 2x, half as many units.
        assert_eq!(at(FLING_MIN_SPEED * 0.99), None);
        assert_eq!(at(0.0), None);
        assert_eq!(at(f32::NAN), None);
        let slow = at(FLING_MIN_SPEED * 1.01).expect("glides");
        let fast = at(FLING_MAX_SPEED).expect("glides");
        let faster = at(FLING_MAX_SPEED * 3.0).expect("glides");
        // A glide goes about its decay times its speed, and the fastest no
        // further than the most speed takes it.
        let went = |glide: Glide| glide.x.distance * 2.0;
        assert!(went(slow) > 0.0 && went(slow) < FLING_MIN_SPEED * FLING_DECAY_SECS);
        assert!(
            (went(fast) - FLING_MAX_SPEED * FLING_DECAY_SECS).abs()
                < FLING_MAX_SPEED * FLING_DECAY_SECS * 0.05,
            "{}",
            went(fast)
        );
        assert_eq!(fast, faster);
        // Slow ones rest sooner: within a second whatever the speed.
        assert!(slow.secs() < 0.4, "{}", slow.secs());
        assert!((fast.secs() - 1.0).abs() < 0.01, "{}", fast.secs());
        assert_eq!(slow.y.distance, 0.0);
    }

    #[test]
    fn a_glide_travels_the_same_at_any_frame_rate() {
        let reach = Rect::from_center_size(Vec2::ZERO, Vec2::splat(10_000.0));
        let glide = plan_glide(Vec2::ZERO, Vec2::new(900.0, -400.0), 2.0, reach).unwrap();
        let run = |hz: u32| {
            let mut app = App::new();
            app.init_resource::<Time>()
                .insert_resource(test_view(2.0))
                .insert_resource(CameraMotion::gliding(test_view(2.0), glide))
                .add_systems(Update, fly_camera);
            // The frame the finger lets go moves the board as the finger did.
            app.update();
            assert_eq!(camera_pose(&mut app).center, Vec2::ZERO);
            // A sixth of a second is a whole number of frames at either rate.
            let per_sixth = hz / 6;
            let mut path = Vec::new();
            let mut steps = Vec::new();
            let mut last = Vec2::ZERO;
            for frame in 1..=hz * 2 {
                advance(&mut app, 1.0 / hz as f32);
                let at = camera_pose(&mut app).center;
                steps.push(at.distance(last));
                last = at;
                if frame % per_sixth == 0 {
                    path.push(at);
                }
            }
            (path, steps)
        };
        let (slow, slow_steps) = run(30);
        let (fast, fast_steps) = run(144);
        for (a, b) in slow.iter().zip(&fast) {
            assert!(a.abs_diff_eq(*b, 0.01), "{a} at 30 Hz, {b} at 144 Hz");
        }
        assert_eq!(slow.last(), Some(&glide.offset(f32::INFINITY)));
        // It slows every frame, at either rate, until it rests.
        for steps in [slow_steps, fast_steps] {
            assert!(
                steps.windows(2).all(|pair| pair[1] <= pair[0] + 1e-4),
                "{steps:?}"
            );
            assert_eq!(steps.last(), Some(&0.0));
        }
    }

    #[test]
    fn a_fling_glides_on_the_way_the_finger_went_and_rests() {
        let mut app = fling_app(Vec2::ZERO);
        // 15 px a frame at 120 Hz to the left, at 2x: the view's center
        // goes right at 900 units a second.
        drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true);
        assert!(gliding(&app));
        let released = camera_pose(&mut app).center;
        let path = glide_path(&mut app, 1.0 / 60.0);
        let rested = *path.last().unwrap();
        let went = rested - released;
        assert!(went.x > 100.0 && went.y == 0.0, "{went}");
        assert!(path.windows(2).all(|pair| pair[1].x >= pair[0].x - 1e-3));
        // Within the second the fastest glide takes.
        assert!(path.len() <= 62, "{} frames", path.len());
        assert!(!gliding(&app));
    }

    #[test]
    fn a_fling_into_an_edge_brakes_to_rest_on_it() {
        // Let go 36 units in from the left edge, going left at 1500 units
        // a second.
        let mut app = fling_app(Vec2::new(-100.0, 0.0));
        drag_and_let_go(&mut app, Vec2::new(25.0, 0.0), 8, 1.0 / 120.0, true);
        assert!(gliding(&app));
        let path = glide_path(&mut app, 1.0 / 60.0);
        // The drag left it at -200; the lift, a frame later, glided on.
        assert!(path[0].x < -200.0, "{path:?}");
        // Never past the edge, never back: no bounce at all.
        assert!(
            path.windows(2).all(|pair| pair[1].x <= pair[0].x + 1e-3),
            "{path:?}"
        );
        assert!(path.iter().all(|at| at.x >= -236.0 - 1e-3), "{path:?}");
        assert_eq!(path.last().unwrap().x, -236.0);
        // And it stays there.
        advance(&mut app, EDGE_SPRING_SECS * 2.0);
        assert_eq!(camera_pose(&mut app).center.x, -236.0);

        // Into a corner: each axis brakes on its own edge.
        let reach = edge_reach(&test_map(40, 40), &test_viewport(400, 300), 2.0);
        let mut app = fling_app(Vec2::new(-100.0, reach.max.y - 130.0));
        // Right and down: the view goes left and up.
        drag_and_let_go(&mut app, Vec2::new(25.0, 25.0), 8, 1.0 / 120.0, true);
        let path = glide_path(&mut app, 1.0 / 60.0);
        assert_eq!(*path.last().unwrap(), Vec2::new(reach.min.x, reach.max.y));
        assert!(path.windows(2).all(|pair| pair[1].x <= pair[0].x + 1e-3));
        assert!(path.windows(2).all(|pair| pair[1].y >= pair[0].y - 1e-3));
        assert!(path.iter().all(|at| at.y <= reach.max.y + 1e-3), "{path:?}");
    }

    #[test]
    fn a_fling_let_go_past_the_edge_springs_back_once() {
        // Pulled past the left edge, still going as the finger lifts.
        let mut app = fling_app(Vec2::new(-230.0, 0.0));
        drag_and_let_go(&mut app, Vec2::new(12.0, 0.0), 8, 1.0 / 120.0, true);
        let released = camera_pose(&mut app).center.x;
        assert!(released < -236.0, "{released}");
        let path = glide_path(&mut app, 1.0 / 120.0);
        // Straight back to the edge, as quick as a drag's spring.
        assert!(
            path.windows(2).all(|pair| pair[1].x >= pair[0].x - 1e-3),
            "{path:?}"
        );
        assert!(path.iter().all(|at| at.x <= -236.0 + 1e-3), "{path:?}");
        assert_eq!(path.last().unwrap().x, -236.0);
        assert!(path.len() as f32 / 120.0 <= EDGE_SPRING_SECS + 0.02);
    }

    #[test]
    fn a_fling_let_go_past_the_edge_heading_back_in_glides_on_in() {
        // Pulled out to the end of the stretch past the left edge, held, then
        // flicked back in, still past the edge as the finger lifts.
        let mut app = fling_app(Vec2::new(-236.0, 0.0));
        let gesture = |kind, delta| PointerGesture {
            kind,
            delta,
            board: None,
            coarse: true,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart, Vec2::ZERO));
        advance(&mut app, 1.0 / 120.0);
        for _ in 0..10 {
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragMove, Vec2::new(12.0, 0.0)));
            advance(&mut app, 1.0 / 120.0);
        }
        assert_eq!(camera_pose(&mut app).center.x, -252.0);
        advance(&mut app, 0.2);
        for _ in 0..3 {
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragMove, Vec2::new(-4.0, 0.0)));
            advance(&mut app, 1.0 / 120.0);
        }
        assert_eq!(camera_pose(&mut app).center.x, -246.0);
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragEnd, Vec2::ZERO));
        advance(&mut app, 1.0 / 120.0);
        assert!(gliding(&app));
        // On in across the edge without a stop on it, slowing to rest inside.
        let path = glide_path(&mut app, 1.0 / 120.0);
        assert!(
            path.windows(2).all(|pair| pair[1].x >= pair[0].x - 1e-3),
            "{path:?}"
        );
        assert!(path.last().unwrap().x > -236.0 + 16.0, "{path:?}");
    }

    #[test]
    fn only_a_finger_panning_the_board_flings_it() {
        let flung = |owner: DragOwner, coarse: bool, setup: &dyn Fn(&mut App)| {
            let mut app = fling_app(Vec2::ZERO);
            app.insert_resource(owner);
            setup(&mut app);
            drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, coarse);
            gliding(&app)
        };
        let nothing = |_: &mut App| {};
        assert!(flung(DragOwner::Camera, true, &nothing));
        assert!(!flung(DragOwner::Camera, false, &nothing), "a mouse");
        assert!(!flung(DragOwner::Unit, true, &nothing), "a unit's drag");
        assert!(!flung(DragOwner::Brush, true, &nothing), "the brush");
        assert!(
            !flung(DragOwner::Camera, true, &|app| {
                app.insert_resource(ReducedMotion(true));
            }),
            "reduced motion"
        );
        // The whole map open as the finger lets go.
        let mut app = fling_app(Vec2::ZERO);
        drag_then(
            &mut app,
            Vec2::new(-15.0, 0.0),
            12,
            1.0 / 120.0,
            true,
            |app| {
                let left = Rect::from_center_size(Vec2::ZERO, Vec2::ONE);
                app.world_mut().resource_mut::<WholeMap>().open(left);
            },
        );
        assert!(!gliding(&app), "the whole map");

        // A drag the second finger of a pinch cut off is no fling.
        let mut app = fling_app(Vec2::ZERO);
        let gesture = |kind, delta| PointerGesture {
            kind,
            delta,
            board: None,
            coarse: true,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart, Vec2::ZERO));
        for _ in 0..12 {
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragMove, Vec2::new(-15.0, 0.0)));
            advance(&mut app, 1.0 / 120.0);
        }
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragCancel, Vec2::ZERO));
        advance(&mut app, 1.0 / 120.0);
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragEnd, Vec2::ZERO));
        advance(&mut app, 1.0 / 120.0);
        assert!(!gliding(&app), "a pinch");
    }

    #[test]
    fn a_new_finger_stops_a_glide_where_it_is() {
        let mut app = fling_app(Vec2::ZERO);
        drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true);
        advance(&mut app, 0.1);
        assert!(gliding(&app));
        app.world_mut()
            .write_message(touch(7, TouchPhase::Started, 100.0, 100.0));
        advance(&mut app, 1.0 / 60.0);
        assert!(!gliding(&app));
        let stopped = camera_pose(&mut app);
        app.world_mut()
            .write_message(touch(7, TouchPhase::Ended, 100.0, 100.0));
        advance(&mut app, 0.5);
        assert_eq!(camera_pose(&mut app), stopped);
    }

    #[test]
    fn a_fling_takes_the_camera_and_holds_off_the_board_until_it_rests() {
        let mut app = fling_app(Vec2::ZERO);
        let mut taken = CameraTaken::default();
        taken.watch(true);
        app.insert_resource(taken);
        drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true);
        assert!(app.world().resource::<CameraTaken>().is_taken());
        assert!(gliding(&app));
        let heading_of = |app: &App| {
            app.world()
                .resource::<CameraMotion>()
                .destination(app.world().resource::<ViewTransform>())
        };
        let heading = heading_of(&app);

        // Nothing the board does on its own moves it from under the glide.
        let steering = |app: &mut App| {
            let mut state = SystemState::<FollowReads>::new(app.world_mut());
            state.get(app.world()).unwrap().hold().moves_with_player()
        };
        assert!(steering(&mut app));
        app.world_mut().resource_mut::<FollowAsked>().step = Some((Vec2::new(-300.0, 100.0), 0.2));
        app.world_mut().write_message(CameraCommand::Frame {
            center: Vec2::new(-300.0, 100.0),
            ease: true,
        });
        advance(&mut app, 1.0 / 60.0);
        assert!(gliding(&app));
        assert_eq!(heading_of(&app), heading);
        assert!(!is_following(app.world()), "the follow is turned down");

        // Once it rests, they may.
        glide_path(&mut app, 1.0 / 60.0);
        assert!(!steering(&mut app));
    }

    /// How far the board moves each frame of a finger's steady pan at 120 Hz
    /// and on past its release: the lift in the frame of the last move, or
    /// in the frame after.
    fn release_steps(lift_with_last_move: bool) -> Vec<f32> {
        let mut app = fling_app(Vec2::ZERO);
        let frame = 1.0 / 120.0;
        let gesture = |kind, delta| PointerGesture {
            kind,
            delta,
            board: None,
            coarse: true,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart, Vec2::ZERO));
        advance(&mut app, frame);
        let mut at = vec![camera_pose(&mut app).center.x];
        for moved in 1..=12 {
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragMove, Vec2::new(-15.0, 0.0)));
            if lift_with_last_move && moved == 12 {
                app.world_mut()
                    .write_message(gesture(PointerGestureKind::DragEnd, Vec2::ZERO));
            }
            advance(&mut app, frame);
            at.push(camera_pose(&mut app).center.x);
        }
        if !lift_with_last_move {
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragEnd, Vec2::ZERO));
            advance(&mut app, frame);
            at.push(camera_pose(&mut app).center.x);
        }
        assert!(gliding(&app));
        for _ in 0..6 {
            advance(&mut app, frame);
            at.push(camera_pose(&mut app).center.x);
        }
        at.windows(2).map(|pair| pair[1] - pair[0]).collect()
    }

    #[test]
    fn the_board_never_stands_still_as_the_finger_lets_go() {
        // 7.5 units a frame under the finger at 2x; the glide carries on at
        // the finger's speed, with no frame where the board stops between.
        for lift_with_last_move in [false, true] {
            let steps = release_steps(lift_with_last_move);
            let said = format!("lift with the last move: {lift_with_last_move}, {steps:?}");
            // The pan, the release frame and the one after at the finger's
            // speed, give or take the half-unit device pixels at 2x.
            assert!(
                steps[..14].iter().all(|step| (6.5..=8.0).contains(step)),
                "{said}"
            );
            // Then slowing, a little each frame, never stopping.
            assert!(steps.iter().all(|step| *step > 0.0), "{said}");
            assert!(
                steps.windows(2).all(|pair| pair[1] <= pair[0] + 0.5),
                "{said}"
            );
        }
    }

    #[test]
    fn a_glide_starts_at_the_fingers_release_speed() {
        let reach = Rect::new(-236.0, -1000.0, 1000.0, 1000.0);
        // Free on both axes.
        let velocity = Vec2::new(900.0, -400.0);
        let glide = plan_glide(Vec2::ZERO, velocity, 2.0, reach).unwrap();
        assert!(
            glide.velocity(0.0).abs_diff_eq(velocity, 1.0),
            "{}",
            glide.velocity(0.0)
        );
        // Toward an edge it brakes harder to rest on it, but sets off at the
        // finger's speed all the same.
        let velocity = Vec2::new(-1500.0, 200.0);
        let glide = plan_glide(
            MAP_CENTER_WORLD + Vec2::new(-100.0, 0.0),
            velocity,
            2.0,
            reach,
        )
        .unwrap();
        assert!(glide.x.decay < FLING_DECAY_SECS, "{glide:?}");
        assert!((glide.x.distance + 136.0).abs() < 1e-3, "{glide:?}");
        assert!(
            glide.velocity(0.0).abs_diff_eq(velocity, 1.5),
            "{}",
            glide.velocity(0.0)
        );
        assert_eq!(glide.velocity(glide.secs()), Vec2::ZERO);
    }

    #[test]
    fn a_flick_that_speeds_up_is_read_at_the_speed_it_ended_on() {
        // Speeding up steadily to 2160 units a second over 120 ms, at 120 Hz;
        // the average over the last 80 ms is 1440.
        let accel = 2160.0 / 0.12;
        let at = |t: f32| Vec2::new(0.5 * accel * t * t, 0.0);
        let flick: Vec<_> = (0..=14)
            .map(|frame| frame as f32 / 120.0 + 0.12 - 14.0 / 120.0)
            .map(|t| (t, at(t)))
            .collect();
        let velocity = release_velocity(&trail_of(&flick));
        assert!((velocity.x - 2160.0).abs() < 216.0, "{velocity}");

        // On a frame clock that jitters by a few milliseconds too.
        let jitter: [f32; 8] = [0.0, 0.003, -0.002, 0.004, -0.003, 0.001, -0.004, 0.002];
        let jittered: Vec<_> = flick
            .iter()
            .enumerate()
            .map(|(frame, &(t, _))| t + jitter[frame % jitter.len()].min(0.12 - t))
            .map(|t| (t, at(t)))
            .collect();
        let velocity = release_velocity(&trail_of(&jittered));
        assert!((velocity.x - 2160.0).abs() < 216.0, "{velocity}");

        // Slowing steadily from 1000 to 400 units a second over the last
        // 80 ms, the average over which is 700: read at 400.
        let slowing = |t: f32| Vec2::new(1300.0 * t - 0.5 * 7500.0 * t * t, 0.0);
        let flick: Vec<_> = (0..=14)
            .map(|frame| frame as f32 / 120.0)
            .map(|t| (t, slowing(t)))
            .collect();
        let velocity = release_velocity(&trail_of(&flick));
        assert!((velocity.x - 400.0).abs() < 40.0, "{velocity}");

        // A jittery frame clock reads the finger no faster than twice the
        // average over the window, and no slower than half of it.
        let reads = |xs: [f32; 5]| {
            let samples: Vec<_> = xs
                .iter()
                .enumerate()
                .map(|(frame, &x)| (frame as f32 / 120.0, Vec2::new(x, 0.0)))
                .collect();
            let average = xs[4] / (4.0 / 120.0);
            (release_velocity(&trail_of(&samples)).x, average)
        };
        let (late_jump, average) = reads([0.0, 0.0, 0.0, 0.0, 10.0]);
        assert!((late_jump - 2.0 * average).abs() < 1e-2, "{late_jump}");
        let (easing, average) = reads([0.0, 4.0, 7.0, 9.0, 10.5]);
        assert!((easing - 0.5 * average).abs() < 1e-2, "{easing}");
    }

    #[test]
    fn a_finger_that_turns_back_before_it_lifts_flings_nothing() {
        // 600 units a second forward, then three frames back at 480, as a
        // finger pulled back to set a unit in the middle.
        let mut pulled_back: Vec<_> = (0..=12)
            .map(|frame| (frame as f32 / 120.0, Vec2::new(5.0 * frame as f32, 0.0)))
            .collect();
        for back in 1..=3 {
            pulled_back.push((
                (12 + back) as f32 / 120.0,
                Vec2::new(60.0 - 4.0 * back as f32, 0.0),
            ));
        }
        assert_eq!(release_velocity(&trail_of(&pulled_back)), Vec2::ZERO);

        // Slowing from 600 to nothing over 100 ms, then rolling a unit back
        // as it lifts.
        let mut wobble: Vec<_> = (0..=12)
            .map(|frame| frame as f32 / 120.0)
            .map(|t| (t, Vec2::new(600.0 * t - 3000.0 * t * t, 0.0)))
            .collect();
        let (_, last) = *wobble.last().unwrap();
        wobble.push((13.0 / 120.0, last - Vec2::X));
        assert_eq!(release_velocity(&trail_of(&wobble)), Vec2::ZERO);

        // Panned at the speed of a flick, then pulled back three frames
        // before the lift: the board stays where the finger left it.
        let mut app = fling_app(Vec2::ZERO);
        let frame = 1.0 / 120.0;
        let gesture = |kind, delta| PointerGesture {
            kind,
            delta,
            board: None,
            coarse: true,
        };
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragStart, Vec2::ZERO));
        advance(&mut app, frame);
        let moves = [Vec2::new(-15.0, 0.0); 12]
            .into_iter()
            .chain([Vec2::new(12.0, 0.0); 3]);
        for delta in moves {
            app.world_mut()
                .write_message(gesture(PointerGestureKind::DragMove, delta));
            advance(&mut app, frame);
        }
        let left_at = camera_pose(&mut app).center;
        app.world_mut()
            .write_message(gesture(PointerGestureKind::DragEnd, Vec2::ZERO));
        for _ in 0..30 {
            advance(&mut app, frame);
        }
        assert!(!gliding(&app));
        assert_eq!(camera_pose(&mut app).center, left_at);
    }

    #[test]
    fn a_finger_that_turns_back_only_as_it_lifts_flings_nothing() {
        // A steady 15 units a frame forward, then one back in the last frame:
        // the fit through the window still heads forward, and the floor
        // would read it at half the average.
        let turned: Vec<_> = [0.0, 15.0, 30.0, 45.0, 44.0]
            .into_iter()
            .enumerate()
            .map(|(frame, x)| (frame as f32 * 0.016, Vec2::new(x, 0.0)))
            .collect();
        assert_eq!(release_velocity(&trail_of(&turned)), Vec2::ZERO);
        // Its last move forward, however short, still glides.
        let mut eased = turned.clone();
        eased.last_mut().unwrap().1.x = 46.0;
        assert!(release_velocity(&trail_of(&eased)).x > 0.0);
    }

    #[test]
    fn only_a_glide_still_visibly_moving_is_caught() {
        let view = ViewTransform {
            center: Vec2::ZERO,
            scale: 2.0,
        };
        let glide = CameraMotion::gliding_from(view);
        assert!(glide.is_catchable());
        // Find where it slows below the catch speed: a press before that
        // catches it, a press after acts, though it still glides.
        let crossing = (0..1000)
            .map(|ms| ms as f32 / 1000.0)
            .find(|&t| !glide.at(t).is_catchable())
            .unwrap();
        let speed = |t: f32| glide.at(t).glide_velocity().unwrap().length() * view.scale;
        assert!((speed(crossing) - FLING_CATCH_SPEED).abs() < 2.0);
        assert!(glide.at(crossing - 0.01).is_catchable());
        assert!(!glide.at(crossing + 0.01).is_catchable());
        assert!(glide.at(crossing + 0.01).is_gliding());
        assert!(!CameraMotion::default().is_catchable());
    }

    /// Zoom limits that change under a glide, the canvas staying as it
    /// is, as an editor's map changes size, stop it where it is: it was
    /// planned to the old edges.
    #[test]
    fn a_glide_stops_where_it_is_on_new_zoom_limits() {
        let mut app = fling_app(Vec2::ZERO);
        drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true);
        advance(&mut app, 1.0 / 120.0);
        assert!(gliding(&app));
        app.insert_resource(test_map(36, 36));
        advance(&mut app, 1.0 / 120.0);
        assert!(!gliding(&app));
        let stopped = camera_pose(&mut app);
        for _ in 0..30 {
            advance(&mut app, 1.0 / 60.0);
        }
        assert_eq!(camera_pose(&mut app), stopped);
    }

    /// Less motion asked for while the camera moves lands a flight where it
    /// was going at once, and stops a glide where it is.
    #[test]
    fn less_motion_asked_for_mid_move_lands_it() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        let heading = app
            .world()
            .resource::<CameraMotion>()
            .flight()
            .expect("on its way")
            .to;
        assert_ne!(camera_pose(&mut app).scale, heading.scale);
        app.insert_resource(ReducedMotion(true));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(goal(&app), None);
        assert_eq!(camera_pose(&mut app).scale, heading.scale);
        assert!(
            camera_pose(&mut app)
                .center
                .abs_diff_eq(heading.center, 0.5)
        );

        let mut app = fling_app(Vec2::ZERO);
        drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true);
        advance(&mut app, 1.0 / 120.0);
        assert!(gliding(&app));
        app.insert_resource(ReducedMotion(true));
        advance(&mut app, 1.0 / 120.0);
        assert!(!gliding(&app));
        let stopped = camera_pose(&mut app);
        advance(&mut app, 0.5);
        assert_eq!(camera_pose(&mut app), stopped);
    }

    #[test]
    fn a_mouse_press_stops_a_glide_where_it_is() {
        let mut app = fling_app(Vec2::ZERO);
        app.add_message::<MouseButtonInput>();
        drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true);
        advance(&mut app, 0.1);
        assert!(gliding(&app));
        app.world_mut().write_message(MouseButtonInput {
            button: MouseButton::Left,
            state: ButtonState::Pressed,
            window: Entity::PLACEHOLDER,
        });
        advance(&mut app, 1.0 / 60.0);
        assert!(!gliding(&app));
        let stopped = camera_pose(&mut app);
        advance(&mut app, 0.5);
        assert_eq!(camera_pose(&mut app), stopped);
    }

    #[test]
    fn no_glide_starts_under_another_finger() {
        // A second finger comes down as the first lifts from its flick.
        let mut app = fling_app(Vec2::ZERO);
        drag_then(
            &mut app,
            Vec2::new(-15.0, 0.0),
            12,
            1.0 / 120.0,
            true,
            |app| {
                app.world_mut()
                    .write_message(touch(9, TouchPhase::Started, 100.0, 100.0));
            },
        );
        assert!(!gliding(&app));
        let at = camera_pose(&mut app);
        advance(&mut app, 0.3);
        assert_eq!(camera_pose(&mut app), at);
    }

    #[test]
    fn a_new_canvas_stops_a_glide_where_it_is() {
        // Flung toward the right edge, which rests at x = 236 on this canvas.
        let mut app = fling_app(Vec2::ZERO);
        drag_and_let_go(&mut app, Vec2::new(-25.0, 0.0), 8, 1.0 / 120.0, true);
        assert!(gliding(&app));
        let before = camera_pose(&mut app).center;
        // A wider canvas brings that edge in to x = 186 at the same scale.
        app.insert_resource(test_viewport(600, 300));
        let reach = edge_reach(&test_map(40, 40), &test_viewport(600, 300), 2.0);
        assert_eq!(reach.max.x, 186.0);
        assert!(before.x < reach.max.x, "{before:?}");
        advance(&mut app, 1.0 / 60.0);
        // It stops in the frame the canvas changes, where it was, and stays
        // there: it neither glides past the new edge nor jumps back from it.
        assert!(!gliding(&app));
        let stopped = camera_pose(&mut app).center;
        assert!(stopped.distance(before) < 1.0, "{before:?} -> {stopped:?}");
        for _ in 0..60 {
            advance(&mut app, 1.0 / 60.0);
            assert_eq!(camera_pose(&mut app).center, stopped);
        }
    }

    #[test]
    fn a_cover_that_closes_under_a_glide_into_its_room_stops_it() {
        // The orders cover the canvas's foot, letting the board down to
        // y = -344 rather than -269.
        let cover = BoardCover { bottom: 150.0 };
        let reach = |cover: BoardCover| {
            let viewport = test_viewport(400, 300);
            below_cover(
                edge_reach(&test_map(40, 40), &viewport, 2.0),
                cover.world(&viewport, 2.0),
            )
        };
        assert_eq!(reach(cover).min.y, -344.0);
        let open = reach(BoardCover::default()).min.y;
        assert_eq!(open, -269.0);
        let flung = |cover_after: BoardCover, into_its_room: bool| {
            let mut app = fling_app(Vec2::new(0.0, -150.0));
            app.insert_resource(cover);
            advance(&mut app, 1.0 / 60.0);
            // Flung down into the room the cover made.
            drag_and_let_go(&mut app, Vec2::new(0.0, -10.0), 8, 1.0 / 120.0, true);
            assert!(gliding(&app));
            let heading = glide_end(&app);
            assert!(heading.center.y < open, "{heading:?}");
            advance(&mut app, 1.0 / 120.0);
            // Well into it, 10 world units past the old edge.
            while into_its_room && camera_pose(&mut app).center.y > open - 10.0 {
                advance(&mut app, 1.0 / 120.0);
                assert!(gliding(&app));
            }
            app.insert_resource(cover_after);
            advance(&mut app, 1.0 / 120.0);
            (app, heading)
        };

        // The orders close before the board reaches the old edge: it stops
        // where it is, rather than gliding past the edge and jumping back.
        let (mut app, _) = flung(BoardCover::default(), false);
        let path: Vec<f32> = glide_path(&mut app, 1.0 / 120.0)
            .iter()
            .map(|at| at.y)
            .collect();
        assert!(path.iter().all(|&y| y >= open), "{path:?}");
        assert_eq!(path.len(), 1, "{path:?}");
        let stopped = camera_pose(&mut app).center;
        for _ in 0..60 {
            advance(&mut app, 1.0 / 60.0);
            assert_eq!(camera_pose(&mut app).center, stopped);
        }

        // The orders close once the board is in the room they made: it
        // springs back to the edge, as a drag let go there does, rather than
        // jumping there in one frame.
        let (mut app, _) = flung(BoardCover::default(), true);
        let left = camera_pose(&mut app).center.y;
        assert!(left < open - 5.0, "{left}");
        let path: Vec<f32> = glide_path(&mut app, 1.0 / 120.0)
            .iter()
            .map(|at| at.y)
            .collect();
        assert!(path.len() > 2, "{path:?}");
        assert!(path.windows(2).all(|pair| pair[1] >= pair[0]), "{path:?}");
        assert_eq!(*path.last().unwrap(), open, "{path:?}");

        // A cover that grows under a glide leaves it be.
        let (app, heading) = flung(BoardCover { bottom: 200.0 }, false);
        assert!(gliding(&app));
        assert_eq!(glide_end(&app), heading);
    }

    /// Where the glide under way rests.
    fn glide_end(app: &App) -> ViewTransform {
        (app.world().resource::<CameraMotion>().glide_end()).expect("gliding")
    }

    #[test]
    fn a_glide_rests_on_whole_device_pixels() {
        // A phone: 390x844 at three device pixels to the logical one, 2x.
        let viewport = Viewport::from_physical(1170, 2532, 3.0);
        let mut app = in_game_camera_app(viewport);
        app.insert_resource(ViewTransform {
            center: Vec2::new(3.0, -5.0),
            scale: 2.0,
        });
        advance(&mut app, 1.0 / 60.0);
        drag_and_let_go(&mut app, Vec2::new(-13.3, 7.1), 10, 1.0 / 120.0, true);
        assert!(gliding(&app));
        let path = glide_path(&mut app, 1.0 / 60.0);
        assert!(path.len() > 10);
        for center in path {
            let origin = world_origin_physical_position(center, 0.5, &viewport);
            assert!(origin.abs_diff_eq(origin.round(), 1e-3), "{origin}");
        }
    }

    // What a move means, resolved against the limits of the frame it lands
    // in, and who may move the camera when.

    /// Run frames of a sixtieth of a second until nothing moves the camera:
    /// no flight, glide, wheel or pinch.
    fn rest(app: &mut App) {
        for _ in 0..600 {
            let motion = app.world().resource::<CameraMotion>();
            if !motion.is_traveling() && motion.gesture().is_none() {
                return;
            }
            advance(app, 1.0 / 60.0);
        }
        panic!("the camera never rested");
    }

    fn scaled_by(app: &App) -> ViewMover {
        app.world().resource::<CameraMotion>().scaled_by()
    }

    fn fit_of(viewport: &Viewport) -> f32 {
        minimum_camera_scale(&test_map(40, 40), viewport, FitCeiling::default())
    }

    /// The limits of the board in play, on its canvas now.
    fn limits_now(app: &App) -> ZoomLimits {
        let world = app.world();
        ZoomLimits::new(
            world.resource::<GameMap>(),
            world.resource::<Viewport>(),
            *world.resource::<FitCeiling>(),
        )
    }

    /// A zoom step planned in the very frame the canvas shrinks is planned
    /// against the new limits and lands on the stop it chose, the viewer's,
    /// though that stop was the old fit (r4816374451).
    #[test]
    fn a_zoom_step_in_the_frame_the_canvas_shrinks_lands_on_its_stop() {
        // A 40×40 board, its frame around it, fits 644×660 at 1, and 400×300
        // well below it.
        let mut app = in_game_camera_app(test_viewport(644, 660));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(fit_of(&test_viewport(644, 660)), 1.0);

        app.insert_resource(test_viewport(400, 300));
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: -1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, 1.0);
        assert_eq!(scaled_by(&app), ViewMover::Viewer);
        assert!(!app.world().resource::<WholeMap>().is_open());
    }

    /// The whole map asked for is the whole map it lands on: a canvas that
    /// changes size, or pixel ratio, on the way there moves the fit it
    /// lands at, and the board chose that change.
    #[test]
    fn the_whole_map_lands_on_the_fit_of_the_canvas_it_lands_in() {
        for (to, name) in [
            (test_viewport(644, 660), "a larger canvas"),
            (test_viewport(320, 240), "a smaller one"),
            (Viewport::from_physical(500, 375, 1.25), "a new pixel ratio"),
        ] {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            app.insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            app.world_mut().write_message(CameraCommand::FitBoard);
            advance(&mut app, 1.0 / 60.0);
            assert!(app.world().resource::<CameraMotion>().is_traveling());

            app.insert_resource(to);
            advance(&mut app, 1.0 / 60.0);
            rest(&mut app);
            assert_eq!(camera_pose(&mut app).scale, fit_of(&to), "{name}");
            assert!(app.world().resource::<WholeMap>().is_open(), "{name}");
            assert_eq!(scaled_by(&app), ViewMover::Board, "{name}");
        }
    }

    /// A stop the viewer chose lands where the limits now rest nearest it:
    /// the stop itself while they still rest there, else the board's choice.
    #[test]
    fn a_zoom_step_lands_on_the_stop_nearest_it_under_the_limits_it_lands_in() {
        // 2x to 1x, and mid-flight the canvas grows so the fit is above 1x:
        // the stop the step was going to is below the whole map now.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: -1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        let grown = test_viewport(1600, 1312);
        assert!(fit_of(&grown) > 1.0);
        app.insert_resource(grown);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, fit_of(&grown));
        assert_eq!(scaled_by(&app), ViewMover::Board, "the fit is the board's");

        // 1x to 2x, and mid-flight the pixel ratio turns 1.25: 2x is 2.5
        // device pixels a texel, between two stops.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(1.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        app.insert_resource(Viewport::from_physical(500, 375, 1.25));
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        let scale = camera_pose(&mut app).scale;
        assert!(limits_now(&app).is_at_rest(scale), "{scale}");
        assert_eq!(scale, 2.4);
        assert_eq!(scaled_by(&app), ViewMover::Board);

        // The same step with the canvas changed but not its stops lands on
        // the viewer's stop, theirs still.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(1.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        app.insert_resource(test_viewport(500, 400));
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, 2.0);
        assert_eq!(scaled_by(&app), ViewMover::Viewer);
    }

    /// A maximum that falls under a wheel still turning is the board's to
    /// impose: the wheel settles from within the new limits, and what the
    /// cap took is no zoom of the viewer's (r4817043244).
    #[test]
    fn a_maximum_that_falls_under_the_wheel_is_the_boards() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(true))
            .insert_resource(test_view(MAX_CAMERA_SCALE));
        advance(&mut app, 1.0 / 60.0);
        wheel(-1.0)(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        assert!(app.world().resource::<CameraMotion>().gesture().is_some());

        // At 1.1 device pixels a pixel the largest whole step is 4 device
        // pixels, below 4x.
        let dense = Viewport::from_physical(440, 330, 1.1);
        app.insert_resource(dense);
        advance(&mut app, 1.0 / 60.0);
        let max = limits_now(&app).max;
        assert!(max < MAX_CAMERA_SCALE, "{max}");
        assert_eq!(camera_pose(&mut app).scale, max);
        let limits = limits_now(&app);
        let motion = app.world().resource::<CameraMotion>();
        assert!(
            !motion.is_gesture_outside(limits.fit, limits.max),
            "{motion:?}"
        );
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, max);
        assert_eq!(scaled_by(&app), ViewMover::Board);
    }

    /// A board loaded again while the whole map was on its way in opens on
    /// the whole map, at the fit, not at the scale the flight had reached:
    /// the whole map it reopens is a place, not a scale (#450).
    #[test]
    fn a_whole_map_reopened_midway_rests_at_the_fit() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        // As a reload leaves it: the view where the flight was, at rest,
        // and the whole map reopened by the jump the board kept.
        app.insert_resource(test_view(1.3));
        let back = WholeMap::view_rect(&test_view(2.0), &test_viewport(400, 300));
        app.world_mut().resource_mut::<WholeMap>().open(back);
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(
            camera_pose(&mut app).scale,
            fit_of(&test_viewport(400, 300))
        );
        assert!(app.world().resource::<WholeMap>().is_open());
        assert_eq!(scaled_by(&app), ViewMover::Board);
    }

    /// A world rectangle a tile square about `center`.
    fn tile_rect(center: Vec2) -> Rect {
        Rect::from_center_size(center, Vec2::splat(TILE_SIZE))
    }

    fn drag(app: &mut App, kind: PointerGestureKind) {
        app.world_mut().write_message(PointerGesture {
            kind,
            delta: Vec2::ZERO,
            board: None,
            coarse: false,
        });
        advance(app, 1.0 / 60.0);
    }

    /// Whether the view shows `world` well inside its edges, as a followed
    /// step is.
    fn shows(app: &mut App, world: Vec2) -> bool {
        let view = camera_pose(app);
        let viewport = *app.world().resource::<Viewport>();
        let shown = Rect::from_center_size(view.center, viewport.size / view.scale);
        follow_target(tile_rect(world), shown, FOLLOW_MARGIN_TILES * TILE_SIZE).is_none()
    }

    /// Whether a line picked in the log waits for the camera.
    fn waits_for_log_line(app: &App) -> bool {
        (app.world().resource::<HeldCameraRequests>().commands)
            .iter()
            .any(Waiting::is_log_line)
    }

    /// A line picked in the log while the player's hand is on the camera is
    /// shown once it lets go, not dropped; a step the board shows meanwhile
    /// is dropped (r4816374447).
    #[test]
    fn a_log_jump_picked_under_the_hand_is_shown_once_it_lets_go() {
        let far = Vec2::new(-240.0, 200.0);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragStart);
        show_log_line(app.world_mut(), tile_rect(far));
        ask_to_follow(app.world_mut(), tile_rect(-far), 0.25);
        advance(&mut app, 1.0 / 60.0);
        assert!(!shows(&mut app, far), "held");
        assert!(!is_following(app.world()), "the step is dropped");
        assert!(waits_for_log_line(&app));

        drag(&mut app, PointerGestureKind::DragEnd);
        rest(&mut app);
        assert!(shows(&mut app, far), "gone to once let go");
        assert!(!waits_for_log_line(&app));
        assert!(!shows(&mut app, -far));
    }

    /// A step the board asks for while a finger's fling carries the camera
    /// is dropped as it is asked, so a press that catches the glide before
    /// the camera reads the ask finds nothing to follow (r4817043250).
    #[test]
    fn a_follow_asked_during_a_glide_is_dropped_though_a_press_then_catches_it() {
        let mut app = fling_app(Vec2::ZERO);
        drag_and_let_go(&mut app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true);
        assert!(gliding(&app));
        let far = Vec2::new(-240.0, 200.0);
        ask_to_follow(app.world_mut(), tile_rect(far), 0.25);
        assert!(!is_following(app.world()));
        app.world_mut()
            .write_message(touch(0, TouchPhase::Started, 100.0, 100.0));
        advance(&mut app, 1.0 / 60.0);
        assert!(!gliding(&app), "caught");
        rest(&mut app);
        assert!(!shows(&mut app, far));
    }

    /// A follow slide under way when the canvas loses its area lands, so the
    /// step it shows, and the beats after it, do not wait for the canvas to
    /// come back (r4817043248).
    #[test]
    fn a_follow_lands_when_the_canvas_loses_its_area() {
        let far = Vec2::new(-240.0, 200.0);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        ask_to_follow(app.world_mut(), tile_rect(far), 0.25);
        advance(&mut app, 1.0 / 60.0);
        assert!(is_following(app.world()), "on its way");
        let going = app
            .world()
            .resource::<CameraMotion>()
            .destination(app.world().resource::<ViewTransform>());

        app.insert_resource(Viewport::default());
        advance(&mut app, 1.0 / 60.0);
        assert!(!is_following(app.world()), "landed");
        assert_eq!(camera_pose(&mut app), going);
    }

    /// The orders opening while a follow slides frame their tiles once the
    /// follow has landed, from where it landed: the step is not framed off
    /// screen while its beat waits on it (r4817043237).
    #[test]
    fn cover_framing_waits_for_a_follow_to_land() {
        let mut app = cover_app();
        app.insert_resource(ReducedMotion(false))
            .insert_resource(Time::<()>::default())
            .add_systems(Update, fly_camera.before(keep_clear_of_cover));
        let to = ViewTransform {
            center: cover_tile(10, 10),
            scale: 2.0,
        };
        let aim = Aim::new(ScaleAim::Near(2.0), Place::Center(to.center));
        let mut motion = CameraMotion::default();
        motion.fly(&mut test_view(2.0), to, aim, 0.25, ViewMover::Follow);
        app.insert_resource(motion);
        app.insert_resource(cover_order(cover_tile(10, 15)))
            .insert_resource(BoardCover { bottom: 150.0 });
        advance(&mut app, 1.0 / 60.0);
        assert!(is_following(app.world()), "the follow goes on");
        for _ in 0..30 {
            advance(&mut app, 1.0 / 60.0);
        }
        assert!(!app.world().resource::<CameraMotion>().is_traveling());
        let center = camera_pose(&mut app).center;
        assert_eq!(center.x, to.center.x);
        assert!(center.y < to.center.y, "framed above the cover after");
    }

    /// A step skimmed past is not gone to once anything of the player's has
    /// moved the camera since, a hand let go of again included: the board
    /// never moves the view on its own after the player has moved it
    /// (r4816374466, r4816374471).
    #[test]
    fn a_skimmed_step_is_dropped_once_the_player_moves_the_camera() {
        let near = Vec2::new(16.0, 0.0);
        let far = Vec2::new(-240.0, 200.0);
        let moves: [(&str, AppStep); 4] = [
            ("nothing", |_| {}),
            ("a drag let go", |app| {
                drag(app, PointerGestureKind::DragStart);
                drag(app, PointerGestureKind::DragEnd);
            }),
            ("a drag held", |app| {
                drag(app, PointerGestureKind::DragStart)
            }),
            ("a zoom key", |app| {
                app.world_mut().write_message(CameraCommand::ZoomStep {
                    steps: 1,
                    anchor: None,
                });
                advance(app, 1.0 / 60.0);
            }),
        ];
        for (name, moved) in moves {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            app.insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            follow_step(app.world_mut(), Some(tile_rect(near)), 0.25, true);
            advance(&mut app, 1.0 / 60.0);
            follow_step(app.world_mut(), Some(tile_rect(far)), 0.25, true);
            assert!(app.world().resource::<FollowAsked>().has_skimmed_step());
            moved(&mut app);
            advance(&mut app, SKIM_SETTLE.as_secs_f32());
            bevy::ecs::system::RunSystemOnce::run_system_once(
                app.world_mut(),
                follow_after_skimming,
            )
            .unwrap();
            assert!(!app.world().resource::<FollowAsked>().has_skimmed_step());
            advance(&mut app, 1.0 / 60.0);
            drag(&mut app, PointerGestureKind::DragEnd);
            rest(&mut app);
            assert_eq!(shows(&mut app, far), name == "nothing", "{name}");
        }
    }

    /// Back pressed while the player's hand is on the camera goes back once
    /// it lets go, as a place asked for does.
    #[test]
    fn back_under_the_hand_goes_back_once_it_lets_go() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        drag(&mut app, PointerGestureKind::DragStart);
        app.world_mut().write_message(CameraCommand::RestoreView);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(app.world().resource::<WholeMap>().is_open(), "held");
        drag(&mut app, PointerGestureKind::DragEnd);
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, 2.0);
        assert!(!app.world().resource::<WholeMap>().is_open());
    }

    /// A key's step out from 1x to the whole map's fit, and in the next
    /// frame the canvas shrinks under it: the step lands on the new fit, the
    /// board's, rather than back in at 1x, which is nearer the old fit than
    /// the new one is. A step out never comes back in past where it set out.
    #[test]
    fn a_step_out_that_the_canvas_shrinks_under_lands_further_out() {
        let large = test_viewport(680, 510);
        let small = test_viewport(520, 390);
        assert!((fit_of(&large) - 0.78).abs() < 0.01, "{}", fit_of(&large));
        assert!((fit_of(&small) - 0.59).abs() < 0.01, "{}", fit_of(&small));
        let mut app = in_game_camera_app(large);
        app.insert_resource(test_view(1.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: -1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(goal_scale(&app), Some(fit_of(&large)), "out to the fit");
        app.insert_resource(small);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, fit_of(&small));
        assert_eq!(
            scaled_by(&app),
            ViewMover::Board,
            "the new fit is the board's"
        );

        // A step in, from the fit to 1x, that the canvas grows under so the
        // fit passes 1x, lands on the new fit, further in than it set out.
        let mut app = in_game_camera_app(small);
        app.insert_resource(test_view(fit_of(&small)));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        let grown = test_viewport(1000, 750);
        assert!(fit_of(&grown) > 1.0);
        app.insert_resource(grown);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, fit_of(&grown));

        // A step in from 1x at three device pixels a texel, to 4/3x, and the
        // window moves to a screen of one: 4/3x is nearest 1x there, where
        // the step set out. It lands on the next stop in, 2x.
        let mut app = in_game_camera_app(Viewport::from_physical(1200, 900, 3.0));
        app.insert_resource(test_view(1.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(goal_scale(&app), Some(4.0 / 3.0));
        app.insert_resource(Viewport::from_physical(400, 300, 1.0));
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert_eq!(camera_pose(&mut app).scale, 2.0);
        assert_eq!(scaled_by(&app), ViewMover::Board);
    }

    /// The scale the camera's flight is heading for.
    fn goal_scale(app: &App) -> Option<f32> {
        let motion = app.world().resource::<CameraMotion>();
        motion.flight().map(|flight| flight.to.scale)
    }

    /// A place the viewer asked for, the locator's or Back's, is not taken
    /// away by a step the board asks to follow while the camera is on its
    /// way there: in the frame the place is asked for or any frame of the
    /// slide after it. A zoom the viewer asked for is no place: the board
    /// still follows a step with it (r4816374432).
    #[test]
    fn a_follow_never_takes_the_view_from_a_place_on_its_way() {
        let place = Pos::new(4, 6);
        let place_at = tile_center_on_map(place, &test_map(40, 40)).unwrap();
        let step = -place_at;
        for frames_after in [0, 1, 5] {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            app.insert_resource(ReducedMotion(false))
                .insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            app.world_mut().write_message(CameraCommand::CenterOn {
                tile: place,
                ease: true,
            });
            for _ in 0..frames_after {
                advance(&mut app, 1.0 / 60.0);
            }
            assert!(
                !shows(&mut app, place_at) || frames_after == 0,
                "on its way"
            );
            ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
            advance(&mut app, 1.0 / 60.0);
            assert!(!is_following(app.world()), "{frames_after}: dropped");
            rest(&mut app);
            assert!(shows(&mut app, place_at), "{frames_after}: the locator's");
            assert!(!shows(&mut app, step), "{frames_after}");
        }

        // Back, from the whole map, on its way.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(ViewTransform {
                center: place_at,
                scale: 2.0,
            });
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        app.world_mut().write_message(CameraCommand::RestoreView);
        advance(&mut app, 1.0 / 60.0);
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(shows(&mut app, place_at), "Back's");
        assert!(!shows(&mut app, step));

        // Once there, the board follows again.
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(shows(&mut app, step), "followed once the place is reached");

        // Nor does the board frame a turn over the locator on its way.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::CenterOn {
            tile: place,
            ease: true,
        });
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::Frame {
            center: step,
            ease: true,
        });
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(shows(&mut app, place_at), "the turn is not framed over it");
        assert!(!shows(&mut app, step));
    }

    /// A place the viewer asked for that lands at once, under reduced motion
    /// or from the log, drops the board's follow read in the same frame: the
    /// viewer's word is the later one. A line of the log on screen already
    /// moves nothing, and leaves the follow to go.
    #[test]
    fn a_place_landed_at_once_drops_a_follow_read_with_it() {
        let place = Pos::new(4, 6);
        let place_at = tile_center_on_map(place, &test_map(40, 40)).unwrap();
        let step = -place_at;
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(true))
            .insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::CenterOn {
            tile: place,
            ease: true,
        });
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(shows(&mut app, place_at), "the locator's");

        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        show_log_line(app.world_mut(), tile_rect(place_at));
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(shows(&mut app, place_at), "the log line's");

        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        show_log_line(app.world_mut(), tile_rect(Vec2::ZERO));
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(
            shows(&mut app, step),
            "a log line on screen leaves the follow be"
        );
    }

    /// Only a move of the player's forgets a skimmed step: a zoom of theirs
    /// that reduced motion lands under it, a move the camera makes on its
    /// own account, leaves the step to be gone to once the presses stop.
    #[test]
    fn a_skimmed_step_outlasts_moves_the_camera_makes_on_its_own() {
        let near = Vec2::new(16.0, 0.0);
        let far = Vec2::new(-240.0, 200.0);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        follow_step(app.world_mut(), Some(tile_rect(near)), 0.25, true);
        advance(&mut app, 1.0 / 60.0);
        follow_step(app.world_mut(), Some(tile_rect(far)), 0.25, true);
        assert!(app.world().resource::<FollowAsked>().has_skimmed_step());
        assert!(goal(&app).is_some(), "the zoom flies on");
        app.insert_resource(ReducedMotion(true));
        advance(&mut app, 1.0 / 60.0);
        assert!(goal(&app).is_none(), "and less motion lands it");
        advance(&mut app, SKIM_SETTLE.as_secs_f32());
        bevy::ecs::system::RunSystemOnce::run_system_once(app.world_mut(), follow_after_skimming)
            .unwrap();
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(shows(&mut app, far), "the skimmed step is gone to");
    }

    /// The whole map, open as the limits change under it, outlines the view
    /// Back returns to at the scale it now rests at there, as it does on a
    /// canvas of a new size.
    #[test]
    fn the_outline_follows_new_limits_back_returns_to() {
        let viewport = test_viewport(400, 300);
        let mut app = in_game_camera_app(viewport);
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        let before = app.world().resource::<WholeMap>().left();
        let back = app.world().resource::<ViewToRestore>().0.unwrap();
        // A small map whose fit may rise to the maximum: the editor's.
        app.insert_resource(test_map(3, 3))
            .insert_resource(FitCeiling::Maximum);
        advance(&mut app, 1.0 / 60.0);
        let rests_at = limits_now(&app).nearest_rest(back.scale);
        assert_ne!(
            rests_at, back.scale,
            "Back rests elsewhere under the new limits"
        );
        let outline = WholeMap::view_rect(
            &ViewTransform {
                center: back.center,
                scale: rests_at,
            },
            &viewport,
        );
        assert_ne!(before, Some(outline));
        assert_eq!(app.world().resource::<WholeMap>().left(), Some(outline));
    }

    /// The whole map outlines where Back lands, on a canvas of a new size
    /// that keeps the view Back returns to from resting where it was, and
    /// under a cover that closes on a view resting past the map's foot: the
    /// view kept within the reach, not the center that was left.
    #[test]
    fn the_outline_is_where_back_lands() {
        let back_lands = |app: &mut App| {
            let outline = app.world().resource::<WholeMap>().left();
            app.world_mut().write_message(CameraCommand::RestoreView);
            advance(app, 1.0 / 60.0);
            let motion = app.world().resource::<CameraMotion>();
            let to = motion.destination(app.world().resource::<ViewTransform>());
            let viewport = *app.world().resource::<Viewport>();
            (outline, Some(WholeMap::view_rect(&to, &viewport)))
        };

        // Near the right edge, then a canvas too wide to rest there.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(ViewTransform {
                center: Vec2::new(200.0, 0.0),
                scale: 2.0,
            });
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        app.insert_resource(test_viewport(1000, 300));
        advance(&mut app, 1.0 / 60.0);
        let (outline, lands) = back_lands(&mut app);
        assert_eq!(outline, lands, "a wider canvas");
        assert!(lands.unwrap().center().x < 200.0, "Back stops at the edge");

        // Past the map's foot over a cover, then the cover gone.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(BoardCover { bottom: 150.0 })
            .insert_resource(ViewTransform {
                center: Vec2::new(0.0, -300.0),
                scale: 2.0,
            });
        advance(&mut app, 1.0 / 60.0);
        assert_eq!(
            camera_pose(&mut app).center.y,
            -300.0,
            "rests over the cover"
        );
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        app.insert_resource(BoardCover::default());
        advance(&mut app, 1.0 / 60.0);
        let (outline, lands) = back_lands(&mut app);
        assert_eq!(outline, lands, "the cover gone");
        assert!(lands.unwrap().center().y > -300.0, "Back stops at the foot");
    }

    /// Places the viewer asks for under their hand go once it lets go, in
    /// the order they were asked: a line picked in the log, then the
    /// locator, ends on the locator's tile; the locator then the cursor ends
    /// on the cursor's. A line picked and then left by a seek before the
    /// hand lets go is not cut to.
    #[test]
    fn places_asked_under_the_hand_go_in_the_order_asked() {
        let map = test_map(40, 40);
        let log = Vec2::new(-240.0, 200.0);
        let locator = tile_center_on_map(Pos::new(34, 30), &map).unwrap();

        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragStart);
        show_log_line(app.world_mut(), tile_rect(log));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::CenterOn {
            tile: Pos::new(34, 30),
            ease: true,
        });
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragEnd);
        rest(&mut app);
        assert!(shows(&mut app, locator), "the later word");
        assert!(!shows(&mut app, log));

        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragStart);
        app.world_mut().write_message(CameraCommand::CenterOn {
            tile: Pos::new(34, 30),
            ease: true,
        });
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(FocusBoardOn { world: log });
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragEnd);
        rest(&mut app);
        assert!(shows(&mut app, log), "the cursor, asked last");
        assert!(!shows(&mut app, locator));

        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragStart);
        app.world_mut().write_message(FocusBoardOn { world: log });
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::CenterOn {
            tile: Pos::new(34, 30),
            ease: true,
        });
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragEnd);
        rest(&mut app);
        assert!(shows(&mut app, locator), "the locator, asked last");
        assert!(!shows(&mut app, log));

        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragStart);
        show_log_line(app.world_mut(), tile_rect(log));
        advance(&mut app, 1.0 / 60.0);
        assert!(waits_for_log_line(&app));
        forget_stale_asks(app.world_mut());
        advance(&mut app, 1.0 / 60.0);
        let held_at = camera_pose(&mut app);
        drag(&mut app, PointerGestureKind::DragEnd);
        rest(&mut app);
        assert!(!shows(&mut app, log), "a line the seek left is not cut to");
        assert_eq!(camera_pose(&mut app).center, held_at.center);
    }

    /// A zoom key pressed on the way to a place the viewer asked for zooms
    /// on the way there: the board's follows leave it be until it lands, as
    /// they leave the place, whether the key is the page's or the
    /// keyboard's.
    #[test]
    fn a_zoom_key_on_the_way_to_a_place_keeps_it_from_a_follow() {
        let place = Pos::new(12, 12);
        let place_at = tile_center_on_map(place, &test_map(40, 40)).unwrap();
        let step = -place_at;
        let keys: [(&str, AppStep); 2] = [
            ("the page's", |app| {
                app.world_mut().write_message(CameraCommand::ZoomStep {
                    steps: 1,
                    anchor: None,
                });
                advance(app, 1.0 / 60.0);
            }),
            ("the keyboard's", |app| {
                press(KeyCode::Equal)(app.world_mut());
                advance(app, 1.0 / 60.0);
                (app.world_mut().resource_mut::<ButtonInput<KeyCode>>()).reset_all();
            }),
        ];
        for (name, key) in keys {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            app.insert_resource(ReducedMotion(false))
                .insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            app.world_mut().write_message(CameraCommand::CenterOn {
                tile: place,
                ease: true,
            });
            advance(&mut app, 1.0 / 60.0);
            key(&mut app);
            let motion = app.world().resource::<CameraMotion>();
            assert!(motion.is_placing(), "{name}: still on its way");
            assert_eq!(
                motion
                    .destination(app.world().resource::<ViewTransform>())
                    .scale,
                3.0,
                "{name}: zoomed"
            );
            ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
            advance(&mut app, 1.0 / 60.0);
            assert!(!is_following(app.world()), "{name}: dropped");
            rest(&mut app);
            assert!(shows(&mut app, place_at), "{name}: the locator's");
            assert!(!shows(&mut app, step), "{name}");
            assert_eq!(camera_pose(&mut app).scale, 3.0, "{name}");
        }

        // Back, carried under a drag as it changes the scale, zoomed by a
        // key under the drag, is still on its way once the drag lets go.
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(ViewTransform {
                center: place_at,
                scale: 2.0,
            });
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(CameraCommand::FitBoard);
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        app.world_mut().write_message(CameraCommand::RestoreView);
        advance(&mut app, 1.0 / 60.0);
        drag(&mut app, PointerGestureKind::DragStart);
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        advance(&mut app, 1.0 / 60.0);
        assert!(
            app.world().resource::<CameraMotion>().is_placing(),
            "under the drag"
        );
        drag(&mut app, PointerGestureKind::DragEnd);
        advance(&mut app, 1.0 / 60.0);
        assert!(
            app.world().resource::<CameraMotion>().is_placing(),
            "let go"
        );
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        assert!(!is_following(app.world()), "Back's: dropped");
        rest(&mut app);
        assert!(shows(&mut app, place_at), "Back's");
        assert!(!shows(&mut app, step));
    }

    /// A zoom button pressed while a place waits behind a wheel waits behind
    /// it too, rather than ending the wheel partway through the queue: a
    /// place asked for after the waiting one still goes after it, whether it
    /// is the cursor or a line picked in the log.
    #[test]
    fn a_place_behind_a_waiting_place_goes_after_it_though_a_zoom_comes_between() {
        let map = test_map(40, 40);
        let later = Vec2::new(-240.0, 200.0);
        let first = tile_center_on_map(Pos::new(34, 30), &map).unwrap();
        // Asks for a place at a world point.
        type Ask = fn(&mut World, Vec2);
        let asks: [(&str, Ask); 2] = [
            ("the cursor", |world, at| {
                world.write_message(FocusBoardOn { world: at });
            }),
            ("a log line", |world, at| {
                show_log_line(world, tile_rect(at))
            }),
        ];
        for (name, ask) in asks {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            app.insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            app.world_mut().write_message(MouseWheel {
                unit: MouseScrollUnit::Line,
                x: 0.0,
                y: 1.0,
                window: Entity::PLACEHOLDER,
                phase: TouchPhase::Moved,
            });
            app.world_mut().write_message(CameraCommand::CenterOn {
                tile: Pos::new(34, 30),
                ease: true,
            });
            advance(&mut app, 1.0 / 60.0);
            assert!(
                !app.world()
                    .resource::<HeldCameraRequests>()
                    .commands
                    .is_empty(),
                "{name}: the locator waits for the wheel"
            );
            app.world_mut().write_message(CameraCommand::ZoomStep {
                steps: 1,
                anchor: None,
            });
            ask(app.world_mut(), later);
            advance(&mut app, 1.0 / 60.0);
            // A frame for anything still waiting to go, as a line cut to
            // leaves nothing under way to rest from.
            advance(&mut app, 1.0 / 60.0);
            rest(&mut app);
            assert!(
                app.world()
                    .resource::<HeldCameraRequests>()
                    .commands
                    .is_empty(),
                "{name}: nothing waits"
            );
            assert!(shows(&mut app, later), "{name}: asked last");
            assert!(!shows(&mut app, first), "{name}");
        }
    }

    /// The cursor or a selection brought into view is the player's own
    /// move, so a step skimmed before it is not gone to, though reduced
    /// motion lands the focus at once or the focus is in view already and
    /// moves nothing.
    #[test]
    fn a_focus_forgets_a_skimmed_step() {
        let near = Vec2::new(16.0, 0.0);
        let far = Vec2::new(-240.0, 200.0);
        let elsewhere = Vec2::new(240.0, -200.0);
        for (name, focus, reduced) in [("landed", Some(elsewhere), true), ("in view", None, false)]
        {
            let mut app = in_game_camera_app(test_viewport(400, 300));
            app.insert_resource(ReducedMotion(reduced))
                .insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            follow_step(app.world_mut(), Some(tile_rect(near)), 0.25, true);
            advance(&mut app, 1.0 / 60.0);
            follow_step(app.world_mut(), Some(tile_rect(far)), 0.25, true);
            assert!(app.world().resource::<FollowAsked>().has_skimmed_step());
            rest(&mut app);
            let before = camera_pose(&mut app);
            // In view: the cursor on the tile the camera centers on.
            let focus = focus.unwrap_or(before.center);
            app.world_mut().write_message(FocusBoardOn { world: focus });
            advance(&mut app, 1.0 / 60.0);
            assert_eq!(goal(&app), None, "{name}: nothing under way");
            assert_eq!(
                camera_pose(&mut app) == before,
                name == "in view",
                "{name}: moved"
            );
            let at = camera_pose(&mut app);
            advance(&mut app, SKIM_SETTLE.as_secs_f32());
            bevy::ecs::system::RunSystemOnce::run_system_once(
                app.world_mut(),
                follow_after_skimming,
            )
            .unwrap();
            advance(&mut app, 1.0 / 60.0);
            rest(&mut app);
            assert!(!shows(&mut app, far), "{name}: the skim is not gone to");
            assert_eq!(camera_pose(&mut app), at, "{name}");
        }
    }

    /// A focus that waited, gone to where the camera is already heading,
    /// moves nothing, so a follow asked in the frame it goes is answered.
    #[test]
    fn a_waiting_focus_that_moves_nothing_lets_a_follow_go() {
        let viewport = test_viewport(400, 300);
        let mut app = in_game_camera_app(viewport);
        app.insert_resource(ReducedMotion(false))
            .insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        let at = camera_pose(&mut app);
        app.insert_resource(Viewport::default());
        advance(&mut app, 1.0 / 60.0);
        app.world_mut()
            .write_message(FocusBoardOn { world: at.center });
        advance(&mut app, 1.0 / 60.0);
        assert!(
            !app.world()
                .resource::<HeldCameraRequests>()
                .commands
                .is_empty(),
            "the focus waits for the canvas"
        );
        app.insert_resource(viewport);
        let step = Vec2::new(-240.0, 200.0);
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        assert!(is_following(app.world()), "the follow goes");
        rest(&mut app);
        assert!(shows(&mut app, step));
    }

    /// The whole map asked for while the locator waits behind a wheel is
    /// the later word: the locator goes first, once the wheel settles, and
    /// the whole map rests centered at the fit, however soon after the
    /// locator it was asked for (r4817515921).
    #[test]
    fn a_whole_map_asked_after_a_waiting_place_is_the_later_word() {
        let whole = |locator: bool, frames_between: usize| {
            let mut app = in_game_camera_app(test_viewport(640, 640));
            app.insert_resource(test_view(2.0));
            advance(&mut app, 1.0 / 60.0);
            app.world_mut().write_message(MouseWheel {
                unit: MouseScrollUnit::Line,
                x: 0.0,
                y: 1.0,
                window: Entity::PLACEHOLDER,
                phase: TouchPhase::Moved,
            });
            if locator {
                app.world_mut().write_message(CameraCommand::CenterOn {
                    tile: Pos::new(20, 0),
                    ease: true,
                });
            }
            advance(&mut app, 1.0 / 60.0);
            assert_eq!(
                app.world().resource::<HeldCameraRequests>().commands.len(),
                usize::from(locator),
                "the locator waits for the wheel"
            );
            for _ in 0..frames_between {
                advance(&mut app, 1.0 / 60.0);
            }
            app.world_mut().write_message(CameraCommand::FitBoard);
            // A frame for anything still waiting to go.
            advance(&mut app, 1.0 / 60.0);
            advance(&mut app, 1.0 / 60.0);
            rest(&mut app);
            assert!(app.world().resource::<WholeMap>().is_open());
            assert!(
                app.world()
                    .resource::<HeldCameraRequests>()
                    .commands
                    .is_empty()
            );
            camera_pose(&mut app)
        };
        let fit = whole(false, 1);
        for frames_between in [0, 1, 3] {
            assert_eq!(
                whole(true, frames_between),
                fit,
                "{frames_between} frames between"
            );
        }
    }

    /// The cursor asked for while the locator waits behind a wheel waits
    /// behind it, even when the board's own fit of a reshaped map, decided
    /// at once, ends the wheel in that frame: the editor's new shape. (Both
    /// then go at the new fit, which shows them both.)
    #[test]
    fn a_focus_waits_behind_a_place_when_a_new_shape_ends_the_wheel() {
        let cursor = Vec2::new(-240.0, 200.0);
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        app.world_mut().write_message(MouseWheel {
            unit: MouseScrollUnit::Line,
            x: 0.0,
            y: 1.0,
            window: Entity::PLACEHOLDER,
            phase: TouchPhase::Moved,
        });
        app.world_mut().write_message(CameraCommand::CenterOn {
            tile: Pos::new(34, 30),
            ease: true,
        });
        advance(&mut app, 1.0 / 60.0);
        assert!(
            !app.world()
                .resource::<HeldCameraRequests>()
                .commands
                .is_empty()
        );
        app.world_mut().write_message(CameraCommand::FitNewBoard);
        app.world_mut()
            .write_message(FocusBoardOn { world: cursor });
        advance(&mut app, 1.0 / 60.0);
        let queued = &app.world().resource::<HeldCameraRequests>().commands;
        assert!(
            matches!(
                queued.as_slice(),
                [
                    Waiting::Command(CameraCommand::CenterOn { .. }),
                    Waiting::Focus(_)
                ]
            ),
            "the cursor waits behind the locator: {queued:?}"
        );
        advance(&mut app, 1.0 / 60.0);
        rest(&mut app);
        assert!(
            app.world()
                .resource::<HeldCameraRequests>()
                .commands
                .is_empty()
        );
        assert!(shows(&mut app, cursor));
    }

    /// A zoom key pressed in the update the canvas grows past the scale
    /// shown steps from the new fit and is the viewer's to the end: the
    /// board's correction to the fit came before the key was read
    /// (r4817515925).
    #[test]
    fn a_zoom_key_in_the_update_the_canvas_grows_is_the_viewers() {
        let keys: [(&str, AppStep); 2] = [
            ("the page's", |app| {
                app.world_mut().write_message(CameraCommand::ZoomStep {
                    steps: 1,
                    anchor: None,
                });
                advance(app, 1.0 / 60.0);
            }),
            ("the keyboard's", |app| {
                press(KeyCode::Equal)(app.world_mut());
                advance(app, 1.0 / 60.0);
                (app.world_mut().resource_mut::<ButtonInput<KeyCode>>()).reset_all();
            }),
        ];
        for (name, key) in keys {
            let mut app = in_game_camera_app(test_viewport(324, 332));
            app.insert_resource(ReducedMotion(false))
                .insert_resource(test_view(0.5));
            advance(&mut app, 1.0 / 60.0);
            assert_eq!(camera_pose(&mut app).scale, 0.5, "{name}");
            app.insert_resource(test_viewport(644, 660));
            key(&mut app);
            assert_eq!(limits_now(&app).fit, 1.0, "{name}: the canvas grew");
            let motion = app.world().resource::<CameraMotion>();
            assert_eq!(
                motion
                    .destination(app.world().resource::<ViewTransform>())
                    .scale,
                2.0,
                "{name}: a stop past the new fit"
            );
            assert_eq!(motion.scaled_by(), ViewMover::Viewer, "{name}: on its way");
            rest(&mut app);
            assert_eq!(camera_pose(&mut app).scale, 2.0, "{name}");
            assert_eq!(
                app.world().resource::<CameraMotion>().scaled_by(),
                ViewMover::Viewer,
                "{name}: at rest"
            );
        }
    }

    /// The cursor or a selection brought into view where a follow is
    /// already taking the camera leaves the follow be: its step is still
    /// on its way into view, and its beat waits for it.
    #[test]
    fn a_focus_where_a_follow_goes_leaves_it_following() {
        let mut app = in_game_camera_app(test_viewport(400, 300));
        app.insert_resource(ReducedMotion(false))
            .insert_resource(test_view(2.0));
        advance(&mut app, 1.0 / 60.0);
        let step = Vec2::new(-240.0, 200.0);
        ask_to_follow(app.world_mut(), tile_rect(step), 0.25);
        advance(&mut app, 1.0 / 60.0);
        assert!(is_following(app.world()), "on its way");
        let going = app
            .world()
            .resource::<CameraMotion>()
            .destination(app.world().resource::<ViewTransform>());

        app.world_mut().write_message(FocusBoardOn {
            world: going.center,
        });
        advance(&mut app, 1.0 / 60.0);
        assert!(is_following(app.world()), "still following");
        rest(&mut app);
        assert_eq!(camera_pose(&mut app), going);
    }

    /// A camera state the matrix starts from: frames run to set it up, and
    /// the input that puts the camera in it, written before the frame the
    /// state begins in.
    struct MatrixState {
        name: &'static str,
        prepare: AppStep,
        input: fn(&mut World),
        /// The player's hand holds the camera: a drag, a wheel or a pinch.
        hand: bool,
        /// A finger's fling carries it.
        glide: bool,
        /// The whole map is open.
        whole_map: bool,
        /// It is on its way to a place the viewer asked for.
        placing: bool,
        /// The viewer chose the scale it shows or heads for.
        viewer_scale: bool,
    }

    /// Where the matrix's follows and places go, far from the middle of
    /// the 40×40 board.
    const MATRIX_TILE: Pos = Pos { x: 4, y: 6 };

    fn matrix_far() -> Vec2 {
        tile_center_on_map(MATRIX_TILE, &test_map(40, 40)).unwrap()
    }

    fn matrix_states() -> Vec<MatrixState> {
        let none: fn(&mut World) = |_| {};
        let nothing: AppStep = |_| {};
        let state = |name, prepare, input| MatrixState {
            name,
            prepare,
            input,
            hand: false,
            glide: false,
            whole_map: false,
            placing: false,
            viewer_scale: false,
        };
        let drag_start: fn(&mut World) = |world| {
            world.write_message(PointerGesture {
                kind: PointerGestureKind::DragStart,
                delta: Vec2::ZERO,
                board: None,
                coarse: false,
            });
        };
        vec![
            state("still", nothing, none),
            MatrixState {
                hand: true,
                ..state("dragging", nothing, drag_start)
            },
            MatrixState {
                hand: true,
                viewer_scale: true,
                ..state("a zoom under a drag", nothing, |world| {
                    world.write_message(CameraCommand::ZoomStep {
                        steps: 1,
                        anchor: None,
                    });
                    world.write_message(PointerGesture {
                        kind: PointerGestureKind::DragStart,
                        delta: Vec2::ZERO,
                        board: None,
                        coarse: false,
                    });
                })
            },
            MatrixState {
                hand: true,
                viewer_scale: true,
                ..state("a wheel", nothing, |world| wheel(-1.0)(world))
            },
            MatrixState {
                hand: true,
                viewer_scale: true,
                ..state(
                    "a pinch",
                    |app| {
                        app.world_mut()
                            .write_message(touch(0, TouchPhase::Started, 150.0, 150.0));
                        app.world_mut()
                            .write_message(touch(1, TouchPhase::Started, 250.0, 150.0));
                        advance(app, 1.0 / 60.0);
                    },
                    |world| {
                        world.write_message(touch(1, TouchPhase::Moved, 270.0, 150.0));
                    },
                )
            },
            MatrixState {
                glide: true,
                ..state(
                    "a glide",
                    |app| drag_and_let_go(app, Vec2::new(-15.0, 0.0), 12, 1.0 / 120.0, true),
                    none,
                )
            },
            MatrixState {
                viewer_scale: true,
                ..state("a zoom flight", nothing, |world| {
                    world.write_message(CameraCommand::ZoomStep {
                        steps: 1,
                        anchor: None,
                    });
                })
            },
            state("a follow flight", nothing, |world| {
                ask_to_follow(world, tile_rect(-matrix_far()), 0.25);
            }),
            MatrixState {
                placing: true,
                ..state("a place flight", nothing, |world| {
                    world.write_message(CameraCommand::CenterOn {
                        tile: Pos::new(35, 33),
                        ease: true,
                    });
                })
            },
            MatrixState {
                whole_map: true,
                ..state("a whole map flight", nothing, |world| {
                    world.write_message(CameraCommand::FitBoard);
                })
            },
            MatrixState {
                whole_map: true,
                ..state(
                    "the whole map",
                    |app| {
                        app.world_mut().write_message(CameraCommand::FitBoard);
                        advance(app, 1.0 / 60.0);
                        rest(app);
                    },
                    none,
                )
            },
        ]
    }

    /// What happens to the camera in the matrix.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum MatrixEvent {
        Resize,
        PixelRatio,
        Limits,
        HandDown,
        HandUp,
        Follow,
        Place,
        ReducedMotion,
    }

    impl MatrixEvent {
        const ALL: [Self; 8] = [
            Self::Resize,
            Self::PixelRatio,
            Self::Limits,
            Self::HandDown,
            Self::HandUp,
            Self::Follow,
            Self::Place,
            Self::ReducedMotion,
        ];

        fn changes_limits(self) -> bool {
            matches!(self, Self::Resize | Self::PixelRatio | Self::Limits)
        }

        fn happen(self, world: &mut World) {
            let gesture = |kind| PointerGesture {
                kind,
                delta: Vec2::ZERO,
                board: None,
                coarse: false,
            };
            match self {
                Self::Resize => world.insert_resource(test_viewport(560, 420)),
                Self::PixelRatio => {
                    world.insert_resource(Viewport::from_physical(500, 375, 1.25));
                }
                Self::Limits => world.insert_resource(test_map(48, 48)),
                Self::HandDown => {
                    world.write_message(gesture(PointerGestureKind::DragStart));
                }
                Self::HandUp => {
                    world.write_message(gesture(PointerGestureKind::DragEnd));
                }
                Self::Follow => ask_to_follow(world, tile_rect(matrix_far()), 0.25),
                Self::Place => {
                    world.write_message(CameraCommand::CenterOn {
                        tile: MATRIX_TILE,
                        ease: true,
                    });
                }
                Self::ReducedMotion => world.insert_resource(ReducedMotion(true)),
            }
        }
    }

    /// Every state the camera can be in, met by each thing that can happen
    /// to it, in the frame the state begins and in the frame after, on a
    /// board the player watches with the camera theirs and on one where it
    /// is not: the camera ends at rest within the limits of the canvas it
    /// ends on, the whole map stays whole and turns a follow down, a follow
    /// goes only where nothing held the camera, a place waits out the hand
    /// and then goes, less motion lands what moves, and the board's
    /// corrections are never the viewer's.
    #[test]
    fn every_camera_state_meets_every_change_in_a_frame_and_across_frames() {
        let mut failures = Vec::new();
        for state in matrix_states() {
            for event in MatrixEvent::ALL {
                for (same_frame, taken) in
                    [(true, false), (false, false), (true, true), (false, true)]
                {
                    let case = format!(
                        "{} meets {event:?} {}{}",
                        state.name,
                        if same_frame { "in its frame" } else { "after" },
                        if taken { ", the camera taken" } else { "" },
                    );
                    let mut app = in_game_camera_app(test_viewport(400, 300));
                    app.insert_resource(test_view(2.0));
                    if taken {
                        let mut camera = CameraTaken::default();
                        camera.watch(true);
                        camera.take();
                        app.insert_resource(camera);
                    }
                    advance(&mut app, 1.0 / 60.0);
                    (state.prepare)(&mut app);
                    (state.input)(app.world_mut());
                    if !same_frame {
                        advance(&mut app, 1.0 / 60.0);
                    }
                    event.happen(app.world_mut());
                    advance(&mut app, 1.0 / 60.0);

                    let mut check = |ok: bool, what: &str| {
                        if !ok {
                            failures.push(format!("{case}: {what}"));
                        }
                    };
                    let motion = *app.world().resource::<CameraMotion>();
                    if event == MatrixEvent::ReducedMotion {
                        check(!motion.is_traveling(), "less motion lands every move");
                    }
                    if event == MatrixEvent::Place && state.hand {
                        check(!shows(&mut app, matrix_far()), "a place waits out the hand");
                    }
                    if event == MatrixEvent::Follow && state.whole_map {
                        check(
                            !is_following(app.world()),
                            "the whole map turns a follow down",
                        );
                    }

                    // Let go, and let everything come to rest.
                    drag(&mut app, PointerGestureKind::DragEnd);
                    app.world_mut()
                        .write_message(touch(0, TouchPhase::Ended, 150.0, 150.0));
                    app.world_mut()
                        .write_message(touch(1, TouchPhase::Ended, 270.0, 150.0));
                    advance(&mut app, 1.0 / 60.0);
                    rest(&mut app);

                    let view = camera_pose(&mut app);
                    let limits = limits_now(&app);
                    check(limits.is_at_rest(view.scale), "rests on a resting scale");
                    let whole_map = app.world().resource::<WholeMap>().is_open();
                    if whole_map {
                        check(limits.is_fit(view.scale), "an open whole map is at the fit");
                    }
                    if state.whole_map && event != MatrixEvent::Place {
                        check(whole_map, "the whole map stays whole");
                    }
                    if event == MatrixEvent::Follow && !state.whole_map {
                        let free = !state.hand && !state.glide && !state.placing && !taken;
                        check(
                            shows(&mut app, matrix_far()) == free,
                            "followed exactly when nothing held the camera",
                        );
                    }
                    if event == MatrixEvent::Place && !state.whole_map {
                        check(shows(&mut app, matrix_far()), "a place goes once let go");
                    }
                    if event.changes_limits() && !state.viewer_scale && !state.whole_map {
                        check(
                            scaled_by(&app) != ViewMover::Viewer,
                            "a scale the limits moved is not the viewer's",
                        );
                    }
                    let flight = app.world().resource::<CameraMotion>().flight().copied();
                    check(flight.is_none(), "nothing still flies");
                }
            }
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }
}
