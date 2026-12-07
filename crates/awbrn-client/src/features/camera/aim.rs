//! What a camera move means, kept apart from the numbers it comes to.
//!
//! A flight stores its [`Aim`]: the whole map, a scale chosen, a point zoomed
//! about, a tile or a range brought into view. [`Bounds::resolve`] turns an
//! aim into a pose against the canvas, pixel ratio and map of this frame, and
//! the camera resolves every flight's aim afresh each frame. A canvas that
//! changes size, a new pixel ratio or a map that changes shape under a flight
//! therefore needs no rule of its own: the flight lands where its aim is now,
//! as it would had it landed first and the limits changed after.

use super::{
    BoardCover, FrameBoardOn, MAP_CENTER_WORLD, ZoomLimits, below_cover, edge_reach, focus_from,
    frame_from, zoomed_pose,
};
use crate::core::view::{ViewTransform, Viewport};
use awbrn_bevy::world::GameMap;
use bevy::prelude::*;

/// The scale a move is meant to land on.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum ScaleAim {
    /// The whole map: the fit, whatever the canvas makes it.
    Fit,
    /// This scale, or the resting scale nearest it once the limits no longer
    /// rest there.
    Near(f32),
    /// A key's step from `from` to the stop `stop`: that stop, or the
    /// resting scale nearest it on the same side of `from` once the limits no
    /// longer rest there. A step out never comes back in past where it set
    /// out, nor a step in back out, however the stops move under it.
    Step { from: f32, stop: f32 },
}

/// Where a move is meant to put the view.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Place {
    /// Keep the board under `anchor`, in canvas logical pixels, where `from`
    /// shows it: a zoom.
    About { from: ViewTransform, anchor: Vec2 },
    /// Center on this point, kept within the edges the view rests in.
    Center(Vec2),
    /// Bring `world` into view from a view centered at `from`, as
    /// [`focus_from`] does: a tile, a step.
    Show { from: Vec2, world: Vec2 },
    /// Bring a range of tiles into view from a view centered at `from`, as
    /// [`frame_from`] does: a selection.
    Frame { from: Vec2, frame: FrameBoardOn },
}

/// What a move is meant to show: a place, at a scale.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Aim {
    pub(crate) scale: ScaleAim,
    pub(crate) place: Place,
}

impl Aim {
    pub(crate) fn new(scale: ScaleAim, place: Place) -> Self {
        Self { scale, place }
    }
}

/// What the camera works within this frame: the canvas, the map drawn on
/// it, how far it zooms, and how much of its foot the page covers.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Bounds<'a> {
    pub(crate) viewport: &'a Viewport,
    pub(crate) game_map: &'a GameMap,
    pub(crate) limits: ZoomLimits,
    pub(crate) cover: BoardCover,
}

impl Bounds<'_> {
    /// The scale `aim` lands on now.
    pub(crate) fn scale(&self, aim: ScaleAim) -> f32 {
        match aim {
            ScaleAim::Fit => self.limits.fit,
            ScaleAim::Near(scale) if self.limits.is_at_rest(scale) => scale,
            ScaleAim::Near(scale) => self.limits.nearest_rest(scale),
            ScaleAim::Step { from, stop } => {
                let near = self.scale(ScaleAim::Near(stop));
                if stop < from && near >= from {
                    self.limits.next_rest(from, false)
                } else if stop > from && near <= from {
                    self.limits.next_rest(from, true)
                } else {
                    near
                }
            }
        }
    }

    /// Where the view may rest at `scale`: within the map's edges, and past
    /// the foot as far as the cover lets it.
    pub(crate) fn rest_reach(&self, scale: f32) -> Rect {
        below_cover(
            edge_reach(self.game_map, self.viewport, scale),
            self.cover.world(self.viewport, scale),
        )
    }

    /// The pose `aim` puts the view at now.
    pub(crate) fn resolve(&self, aim: &Aim) -> ViewTransform {
        let scale = self.scale(aim.scale);
        let center = match aim.place {
            Place::About { from, anchor } => {
                return zoomed_pose(
                    &from,
                    self.viewport,
                    self.game_map,
                    &self.limits,
                    anchor,
                    scale,
                );
            }
            Place::Center(center) => {
                let reach = self.rest_reach(scale);
                let offset = center - MAP_CENTER_WORLD;
                let kept = offset.clamp(reach.min, reach.max);
                // A center within reach is kept as it is, to the last bit.
                if kept == offset {
                    center
                } else {
                    MAP_CENTER_WORLD + kept
                }
            }
            Place::Show { from, world } => {
                focus_from(from, world, self.game_map, self.viewport, scale)
            }
            Place::Frame { from, frame } => {
                let half = self.viewport.size * 0.5 / scale.max(f32::EPSILON);
                let world = frame_from(from, frame, half);
                focus_from(from, world, self.game_map, self.viewport, scale)
            }
        };
        ViewTransform { center, scale }
    }
}
