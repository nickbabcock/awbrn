//! What moves the camera, as one state the rest of the camera can only
//! change through the transitions here.
//!
//! [`CameraMotion`] says what moves the view now: nothing, a drag, a wheel
//! or pinch, a finger's glide, or a flight. Each is one variant of
//! [`Motion`], so starting one ends the last, and what may run alongside
//! another lives inside the variant that allows it. The state is private to
//! this module: a system outside it asks a question of the motion or starts
//! a move, and each move says what it ends.

use super::aim::{Aim, Place, ScaleAim};
use super::{FLING_CATCH_SPEED, Glide, WHEEL_IDLE_SECS};
use crate::core::view::ViewTransform;
use crate::features::event_bus::{ViewMotion, ViewMover};
use bevy::prelude::*;

/// A camera move in progress: from one pose to another over `duration`.
///
/// The pose is worked out afresh each frame from the two ends, so the
/// device-pixel snap never accumulates into it. When the scale changes, the
/// board point the two poses share stays where it is on the canvas, which is
/// what keeps a zoom anchored.
///
/// `to` is where `aim` puts the view under the limits it was last resolved
/// against (see [`CameraMotion::retarget`]).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Flight {
    pub(super) from: ViewTransform,
    pub(super) to: ViewTransform,
    /// What the flight is meant to show.
    pub(super) aim: Aim,
    pub(super) elapsed: f32,
    pub(super) duration: f32,
    /// Who sent the camera.
    pub(super) by: ViewMover,
    /// The viewer asked to be shown this place: the locator, Back, a line
    /// picked in the log, the cursor or a selection. The board's follows
    /// leave it to land (see [`super::Hold::Placing`]).
    pub(super) asked: bool,
}

impl Flight {
    fn pose(&self) -> ViewTransform {
        let t = (self.elapsed / self.duration.max(f32::EPSILON)).clamp(0.0, 1.0);
        // Ease out: quick to answer, gentle to land.
        let eased = 1.0 - (1.0 - t).powi(3);
        let (from, to) = (self.from, self.to);
        let scale = (from.scale.ln() + (to.scale.ln() - from.scale.ln()) * eased).exp();
        let span = 1.0 / from.scale - 1.0 / to.scale;
        // How far along the line between the centers the shared board point
        // puts the center at this scale; a pure pan has no such point.
        let along = if span.abs() <= 1e-4 / from.scale {
            eased
        } else {
            (1.0 / from.scale - 1.0 / scale) / span
        };
        ViewTransform {
            center: from.center.lerp(to.center, along),
            scale,
        }
    }

    pub(super) fn changes_scale(&self) -> bool {
        (self.from.scale - self.to.scale).abs() > self.to.scale * 1e-4
    }

    /// Carry the flight on by `secs`: the pose it puts the camera at, and
    /// whether that is where it lands.
    fn advance(&mut self, secs: f32) -> (ViewTransform, bool) {
        self.elapsed += secs;
        if self.elapsed >= self.duration {
            (self.to, true)
        } else {
            (self.pose(), false)
        }
    }
}

/// A wheel or pinch in progress, which settles on a resting scale when it ends.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct ZoomGesture {
    /// The scale the gesture started from.
    start: f32,
    /// The canvas point the gesture zooms about, in logical pixels.
    anchor: Vec2,
    /// Seconds since the gesture last zoomed, counted from the frame after.
    idle: f32,
    /// Whether the gesture zoomed this frame, which counts for nothing toward
    /// its end however long the frame was.
    zoomed_now: bool,
    /// Whether two fingers are on the board, which holds the gesture open.
    pinching: bool,
    /// Whether the gesture has moved the scale from `start` at any point,
    /// so one that comes back to it is still zooming until it settles.
    moved: bool,
}

impl ZoomGesture {
    /// A gesture that has just zoomed from `start`, about `anchor`.
    fn new(start: f32, anchor: Vec2) -> Self {
        Self {
            start,
            anchor,
            idle: 0.0,
            zoomed_now: true,
            pinching: false,
            moved: false,
        }
    }

    /// The gesture zooms again about `anchor`, from `shown`, where the last
    /// zoom left the scale.
    fn zoomed(&mut self, shown: f32, anchor: Vec2) {
        self.moved |= self.is_off_start(shown);
        self.anchor = anchor;
        self.idle = 0.0;
        self.zoomed_now = true;
    }

    /// The gesture can end: a blur or a lifted finger means no more is
    /// coming, so it settles at the next chance.
    fn end(&mut self) {
        self.pinching = false;
        self.zoomed_now = false;
        self.idle = WHEEL_IDLE_SECS;
    }

    /// Whether the gesture has moved the scale on screen from where it
    /// started, `scale` now, or did on the way here: a wheel turned in and
    /// back out is one zoom until it settles.
    fn has_zoomed(&self, scale: f32) -> bool {
        self.moved || self.is_off_start(scale)
    }

    fn is_off_start(&self, scale: f32) -> bool {
        (scale - self.start).abs() > self.start * 1e-4
    }
}

/// A finger's glide under way: where it set out from, and how long it has
/// run.
#[derive(Debug, Clone, Copy, PartialEq)]
struct GlideFlight {
    from: ViewTransform,
    glide: Glide,
    elapsed: f32,
}

impl GlideFlight {
    fn pose(&self) -> ViewTransform {
        ViewTransform {
            center: self.from.center + self.glide.offset(self.elapsed),
            scale: self.from.scale,
        }
    }

    /// Where the glide comes to rest.
    fn end(&self) -> ViewTransform {
        ViewTransform {
            center: self.from.center + self.glide.offset(f32::INFINITY),
            scale: self.from.scale,
        }
    }

    /// Whether a press now catches the glide rather than acting: the board
    /// still glides faster than [`FLING_CATCH_SPEED`].
    fn is_catchable(&self) -> bool {
        self.glide.velocity(self.elapsed).length() * self.from.scale >= FLING_CATCH_SPEED
    }

    /// Carry the glide on by `secs`: the pose it puts the camera at, if it
    /// has set out, and whether it has come to rest.
    fn advance(&mut self, secs: f32) -> (Option<ViewTransform>, bool) {
        if !std::mem::replace(&mut self.glide.under_way, true) {
            return (None, false);
        }
        self.elapsed += secs;
        if self.elapsed >= self.glide.secs() {
            (Some(self.end()), true)
        } else {
            (Some(self.pose()), false)
        }
    }
}

/// What moves under a drag besides the drag itself.
#[derive(Debug, Clone, Copy, PartialEq)]
enum UnderDrag {
    /// The wheel zooms the board the drag holds.
    Gesture(ZoomGesture),
    /// A zoom settling, from the wheel, a key, the whole map or Back, which
    /// the drag carries along. Any other flight is dropped as the drag takes
    /// hold: the player has taken the wheel.
    Flight(Flight),
}

/// What moves the camera. Each way it can move is one variant, so starting
/// one ends the last: a wheel stops a flight, a press catches a glide, a
/// fling ends a drag. What else must run alongside lives inside the variant
/// that allows it, such as a zoom carried under a drag.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
enum Motion {
    /// The camera stands where it is.
    #[default]
    Still,
    /// The board was let go of, as a drag ended or a cover shut a glide out
    /// of its room. It rests where it is, or springs back from past its
    /// edge, when the camera settles this frame.
    Released,
    /// A drag pans the board.
    Dragging(Option<UnderDrag>),
    /// A wheel or two fingers zoom the board freely, and it settles on a
    /// resting scale once they stop.
    Zooming(ZoomGesture),
    /// The board glides on from a finger's fling.
    Gliding(GlideFlight),
    /// The camera eases to a pose.
    Flying(Flight),
}

/// How the view stands toward the map's edge, for keeping it on the map.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EdgeHold {
    /// A drag holds the board, and may pull it a little past the edge.
    Stretch,
    /// Nothing carries the view anywhere: past the edge, it goes back.
    Rest,
    /// A flight or a glide carries the view, which is where it lands.
    Away,
}

/// The camera's motion, and who chose the scale it shows: what the page is
/// told of it in [`BoardView`](crate::features::event_bus::BoardView).
///
/// The state is private to this module. Every move goes through the
/// methods, which say what each move ends.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct CameraMotion {
    now: Motion,
    /// Who chose the scale the camera shows, or is heading for.
    scaled_by: ViewMover,
    /// How many times the player has moved the camera: a drag or each move
    /// of it, a wheel's notch or a pinch, a fling, a key or a place they
    /// asked for. Counted where the player acts (see [`Self::player_moved`]).
    player_moves: u32,
}

impl CameraMotion {
    /// The flight under way, its own or under a drag.
    pub(super) fn flight(&self) -> Option<&Flight> {
        match &self.now {
            Motion::Flying(flight) | Motion::Dragging(Some(UnderDrag::Flight(flight))) => {
                Some(flight)
            }
            _ => None,
        }
    }

    /// The wheel or pinch under way, on its own or under a drag.
    pub(super) fn gesture(&self) -> Option<&ZoomGesture> {
        match &self.now {
            Motion::Zooming(gesture) | Motion::Dragging(Some(UnderDrag::Gesture(gesture))) => {
                Some(gesture)
            }
            _ => None,
        }
    }

    fn gesture_mut(&mut self) -> Option<&mut ZoomGesture> {
        match &mut self.now {
            Motion::Zooming(gesture) | Motion::Dragging(Some(UnderDrag::Gesture(gesture))) => {
                Some(gesture)
            }
            _ => None,
        }
    }

    /// Who chose the scale the camera shows, or is heading for.
    pub(super) fn scaled_by(&self) -> ViewMover {
        self.scaled_by
    }

    /// Where the camera will be: the end of its flight or glide, or `view`.
    pub(crate) fn destination(&self, view: &ViewTransform) -> ViewTransform {
        match &self.now {
            Motion::Gliding(glide) => glide.end(),
            _ => self.flight().map_or(*view, |flight| flight.to),
        }
    }

    /// Where a glide under way comes to rest.
    pub(super) fn glide_end(&self) -> Option<ViewTransform> {
        match &self.now {
            Motion::Gliding(glide) => Some(glide.end()),
            _ => None,
        }
    }

    /// Whether the player's hand is on the camera: a drag, or a wheel or
    /// pinch that has not settled. A place asked for meanwhile, by the
    /// locator or the cursor, is gone to once it lets go.
    pub(super) fn is_in_hand(&self) -> bool {
        matches!(self.now, Motion::Dragging(_) | Motion::Zooming(_))
    }

    /// Whether the camera stands where it is, at most held by a drag with
    /// nothing under it: a scale the board sets now is not one anything
    /// under way would set again.
    pub(super) fn stands(&self) -> bool {
        matches!(
            self.now,
            Motion::Still | Motion::Released | Motion::Dragging(None)
        )
    }

    /// Whether the camera is gliding on from a finger's fling.
    pub(crate) fn is_gliding(&self) -> bool {
        matches!(self.now, Motion::Gliding(_))
    }

    /// Whether a press now catches the glide rather than acting: the board
    /// still glides faster than [`FLING_CATCH_SPEED`].
    pub(crate) fn is_catchable(&self) -> bool {
        matches!(&self.now, Motion::Gliding(glide) if glide.is_catchable())
    }

    /// Whether the camera is on its way somewhere: a flight or a glide.
    pub(crate) fn is_traveling(&self) -> bool {
        self.flight().is_some() || self.is_gliding()
    }

    /// Whether the board is sliding the camera to show a step, a zoom it
    /// carries under a drag included.
    pub(crate) fn is_following(&self) -> bool {
        self.flight()
            .is_some_and(|flight| flight.by == ViewMover::Follow)
    }

    /// How many times the player has moved the camera, wrapping: a step the
    /// board put off for later is not gone to once this moves.
    pub(crate) fn player_moves(&self) -> u32 {
        self.player_moves
    }

    /// The player moved the camera: with their hand, a key, or by asking for
    /// a place. Moves the camera makes on its own account, such as springing
    /// back to the edge, settling a zoom or landing under reduced motion,
    /// are not counted, whoever they are credited to.
    pub(crate) fn player_moved(&mut self) {
        self.player_moves = self.player_moves.wrapping_add(1);
    }

    /// Whether the camera is on its way to a place the viewer asked to see
    /// (see [`Flight::asked`]).
    pub(super) fn is_placing(&self) -> bool {
        self.flight().is_some_and(|flight| flight.asked)
    }

    /// The flight just sent is to a place the viewer asked to see. Nothing
    /// when the camera landed there at once.
    pub(super) fn mark_asked(&mut self) {
        // A place waits out the hand, so it never sets out under a drag, but
        // a zoom key pressed under one, as Back's flight is carried, zooms on
        // the way to that place (see `step_zoom`).
        if let Motion::Flying(flight) | Motion::Dragging(Some(UnderDrag::Flight(flight))) =
            &mut self.now
        {
            flight.asked = true;
        }
    }

    /// What the scale of the flight under way means.
    pub(super) fn scale_aim(&self) -> Option<ScaleAim> {
        self.flight().map(|flight| flight.aim.scale)
    }

    /// Whether the scale is changing: a wheel or pinch, or a flight to
    /// another scale.
    pub(super) fn is_zooming(&self) -> bool {
        self.gesture().is_some() || self.flight().is_some_and(Flight::changes_scale)
    }

    /// How the view stands toward the map's edge.
    pub(super) fn edge_hold(&self) -> EdgeHold {
        match self.now {
            // However the drag got past the edge, a zoom under it included, it
            // springs back when it lets go.
            Motion::Dragging(None | Some(UnderDrag::Gesture(_))) => EdgeHold::Stretch,
            Motion::Still | Motion::Released | Motion::Zooming(_) => EdgeHold::Rest,
            Motion::Dragging(Some(UnderDrag::Flight(_)))
            | Motion::Flying(_)
            | Motion::Gliding(_) => EdgeHold::Away,
        }
    }

    /// How the view moves, as the page is told it, the camera showing
    /// `scale`. A wheel or pinch zooms once it has moved the scale: one held
    /// at a limit changes nothing the page shows.
    pub(super) fn report(&self, scale: f32) -> Option<ViewMotion> {
        if matches!(self.now, Motion::Still | Motion::Released) {
            return None;
        }
        let zooming = match self.gesture() {
            Some(gesture) => gesture.has_zoomed(scale),
            None => self.is_zooming(),
        };
        Some(ViewMotion { zooming })
    }

    /// `by` sets the scale from `from` to `to`: it chose the scale when it
    /// changes it.
    pub(super) fn rescale(&mut self, from: f32, to: f32, by: ViewMover) {
        if (from - to).abs() > to * 1e-4 {
            self.scaled_by = by;
        }
    }

    /// Whether a wheel or pinch under way started outside `fit..=max`: what
    /// [`Self::keep_gesture_within`] would change.
    pub(super) fn is_gesture_outside(&self, fit: f32, max: f32) -> bool {
        self.gesture()
            .is_some_and(|gesture| gesture.start != gesture.start.clamp(fit, max))
    }

    /// The limits are `fit..=max` now. A wheel or pinch under way started at
    /// a scale they no longer show zooms on as if it had started at the
    /// nearest they do: the scale the board took the view to meanwhile is no
    /// zoom of the viewer's to report or settle on.
    pub(super) fn keep_gesture_within(&mut self, fit: f32, max: f32) {
        if let Some(gesture) = self.gesture_mut() {
            gesture.start = gesture.start.clamp(fit, max);
        }
    }

    /// Send the camera from `view` to `to`, where `aim` puts it now, over
    /// `secs`, or show `to` now when `secs` is zero.
    ///
    /// The flight ends a glide, a flight under way, and a wheel or pinch,
    /// which a key takes over from. Under a drag it goes on under it, and
    /// one that lands now leaves the drag holding the board.
    pub(super) fn fly(
        &mut self,
        view: &mut ViewTransform,
        to: ViewTransform,
        aim: Aim,
        secs: f32,
        by: ViewMover,
    ) {
        self.rescale(self.destination(view).scale, to.scale, by);
        let flight = (secs > 0.0 && *view != to).then_some(Flight {
            from: *view,
            to,
            aim,
            elapsed: 0.0,
            duration: secs,
            by,
            asked: false,
        });
        if flight.is_none() && *view != to {
            *view = to;
        }
        self.now = match self.now {
            Motion::Dragging(_) => Motion::Dragging(flight.map(UnderDrag::Flight)),
            Motion::Still
            | Motion::Released
            | Motion::Zooming(_)
            | Motion::Gliding(_)
            | Motion::Flying(_) => flight.map_or(Motion::Still, Motion::Flying),
        };
    }

    /// Show `to` now, ending every move but a drag's hold.
    pub(super) fn cut(&mut self, view: &mut ViewTransform, to: ViewTransform, by: ViewMover) {
        let aim = Aim::new(ScaleAim::Near(to.scale), Place::Center(to.center));
        self.fly(view, to, aim, 0.0, by);
    }

    /// Show `to` now, as the board puts itself in place, leaving the
    /// player's hand on the camera: a drag holds on, and a wheel or pinch
    /// still settles once it stops. A flight or a glide ends.
    pub(super) fn show(&mut self, view: &mut ViewTransform, to: ViewTransform, by: ViewMover) {
        match self.now {
            Motion::Zooming(_) | Motion::Dragging(Some(UnderDrag::Gesture(_))) => {
                self.rescale(view.scale, to.scale, by);
                if *view != to {
                    *view = to;
                }
            }
            Motion::Still
            | Motion::Released
            | Motion::Dragging(None | Some(UnderDrag::Flight(_)))
            | Motion::Gliding(_)
            | Motion::Flying(_) => self.cut(view, to, by),
        }
    }

    /// The wheel zoomed the camera from the scale shown, at `anchor` on the
    /// canvas: the gesture to zoom by, begun now unless one is under way. It
    /// ends a flight or a glide, which it moves the board out from under,
    /// and goes on under a drag. The caller credits the viewer with the
    /// scale once it has zoomed (see [`Self::rescale`]): a notch held at a
    /// limit chose nothing.
    pub(super) fn zoom_by_hand(&mut self, shown: f32, anchor: Vec2) {
        self.player_moved();
        if let Some(gesture) = self.gesture_mut() {
            gesture.zoomed(shown, anchor);
            return;
        }
        let gesture = ZoomGesture::new(shown, anchor);
        self.now = match self.now {
            Motion::Dragging(_) => Motion::Dragging(Some(UnderDrag::Gesture(gesture))),
            Motion::Still
            | Motion::Released
            | Motion::Zooming(_)
            | Motion::Gliding(_)
            | Motion::Flying(_) => Motion::Zooming(gesture),
        };
    }

    /// Two fingers zoomed the camera, as the wheel does, and hold the
    /// gesture open until one lifts.
    pub(super) fn pinch(&mut self, shown: f32, anchor: Vec2) {
        self.zoom_by_hand(shown, anchor);
        if let Some(gesture) = self.gesture_mut() {
            gesture.pinching = true;
        }
    }

    /// The fingers of a pinch are no longer two: the pinch can settle. A
    /// wheel's gesture goes on, whatever fingers land or lift meanwhile.
    pub(super) fn end_pinch(&mut self) {
        if let Some(gesture) = self.gesture_mut().filter(|gesture| gesture.pinching) {
            gesture.end();
        }
    }

    /// No more is coming of a wheel or pinch, as the board lost focus: it
    /// settles at the next chance.
    pub(super) fn end_gesture(&mut self) {
        if let Some(gesture) = self.gesture_mut() {
            gesture.end();
        }
    }

    /// Count `secs` more of a wheel or pinch standing idle: where it started
    /// and what it zoomed about, once it has stood long enough to settle.
    /// Fingers still down hold it open.
    ///
    /// It hands back where to settle from rather than flying there itself,
    /// so the caller takes the view mutably, which marks it changed, only in
    /// the frame it settles: [`Self::fly`] then ends the gesture.
    pub(super) fn gesture_idles(&mut self, secs: f32) -> Option<(f32, Vec2)> {
        let gesture = self.gesture_mut()?;
        if gesture.pinching || std::mem::take(&mut gesture.zoomed_now) {
            return None;
        }
        gesture.idle += secs;
        (gesture.idle >= WHEEL_IDLE_SECS).then_some((gesture.start, gesture.anchor))
    }

    /// A drag takes hold of the board. A wheel or pinch, or a zoom flying,
    /// goes on under it; any other flight is dropped, as the player has
    /// taken the wheel, and a glide was caught by the press it began with.
    pub(super) fn hold(&mut self) {
        self.player_moved();
        self.now = match self.now {
            Motion::Dragging(Some(UnderDrag::Flight(flight))) if !flight.changes_scale() => {
                Motion::Dragging(None)
            }
            Motion::Dragging(under) => Motion::Dragging(under),
            Motion::Zooming(gesture) => Motion::Dragging(Some(UnderDrag::Gesture(gesture))),
            Motion::Flying(flight) if flight.changes_scale() => {
                Motion::Dragging(Some(UnderDrag::Flight(flight)))
            }
            Motion::Still | Motion::Released | Motion::Gliding(_) | Motion::Flying(_) => {
                Motion::Dragging(None)
            }
        };
    }

    /// The drag moved the board by `shift` canvas pixels: a zoom settling
    /// under it is carried along, each end of it moved as far on the board at
    /// its own scale, and kept where `keep_on_map` keeps a pose. Where it
    /// lands is the drag's from then: its aim keeps only its scale.
    pub(super) fn dragged(&mut self, shift: Vec2, keep_on_map: impl Fn(ViewTransform) -> Vec2) {
        self.hold();
        if let Motion::Dragging(Some(UnderDrag::Flight(zoom))) = &mut self.now {
            for pose in [&mut zoom.from, &mut zoom.to] {
                pose.center -= shift / pose.scale;
                pose.center = keep_on_map(*pose);
            }
            zoom.aim.place = Place::Center(zoom.to.center);
        }
    }

    /// The drag lets go of the board, and what moved under it goes on.
    /// Whether that is a zoom, from the wheel or a key, which a fling leaves
    /// to land.
    ///
    /// A board let go of past its edge springs back to it, unless a wheel
    /// still zooms it: then it goes back at once as the gesture goes on, as
    /// a spring would have to end the gesture it flew under.
    pub(super) fn let_go(&mut self) -> bool {
        let (now, zooming) = match self.now {
            Motion::Dragging(Some(UnderDrag::Gesture(gesture))) => (Motion::Zooming(gesture), true),
            Motion::Dragging(Some(UnderDrag::Flight(flight))) => {
                (Motion::Flying(flight), flight.changes_scale())
            }
            Motion::Dragging(None) => (Motion::Released, false),
            Motion::Still
            | Motion::Released
            | Motion::Zooming(_)
            | Motion::Gliding(_)
            | Motion::Flying(_) => return false,
        };
        self.now = now;
        zooming
    }

    /// Send the board gliding from `view`.
    pub(super) fn glide(&mut self, view: &ViewTransform, glide: Glide) {
        self.player_moved();
        self.now = Motion::Gliding(GlideFlight {
            from: *view,
            glide,
            elapsed: 0.0,
        });
    }

    /// A cover shut the glide out of the room it was gliding into: the
    /// board is let go of where it is, and springs back to the new edge.
    pub(super) fn release_glide(&mut self) {
        if self.is_gliding() {
            self.now = Motion::Released;
        }
    }

    /// Stop a glide where it is: a press catches it, the edges it was planned
    /// to have moved, or the viewer asked for less motion.
    pub(super) fn stop_glide(&mut self) {
        if self.is_gliding() {
            self.now = Motion::Still;
        }
    }

    /// Stop a follow where it is, unless it carries a zoom still settling.
    pub(super) fn stop_following(&mut self) {
        if self.is_following() && !self.is_zooming() {
            self.now = Motion::Still;
        }
    }

    /// Where the flight under way would land were its aim resolved by
    /// `resolve` now, when that is not where it is going: what
    /// [`Self::retarget`] would change.
    pub(super) fn retargets(&self, resolve: impl FnOnce(&Aim) -> ViewTransform) -> bool {
        self.flight()
            .is_some_and(|flight| resolve(&flight.aim) != flight.to)
    }

    /// Land the flight under way where its aim is now, as `resolve` puts
    /// it. A scale the limits moved is the board's: nobody chose the change,
    /// as nobody does when the limits move under a camera at rest.
    pub(super) fn retarget(&mut self, resolve: impl FnOnce(&Aim) -> ViewTransform) {
        let (Motion::Flying(flight) | Motion::Dragging(Some(UnderDrag::Flight(flight)))) =
            &mut self.now
        else {
            return;
        };
        let to = resolve(&flight.aim);
        let going = std::mem::replace(&mut flight.to, to);
        self.rescale(going.scale, to.scale, ViewMover::Board);
    }

    /// Settle a board let go of: whether it was, so that it springs back
    /// from past its edge. It rests from now.
    ///
    /// Like [`Self::gesture_idles`], it hands back data rather than
    /// springing itself: most frames nothing is past the edge, and the
    /// caller leaves the view untouched then.
    pub(super) fn settle_release(&mut self) -> bool {
        let released = self.now == Motion::Released;
        if released {
            self.now = Motion::Still;
        }
        released
    }

    /// Carry the camera on by `secs`, setting `view` where it goes.
    pub(super) fn advance(&mut self, secs: f32, view: &mut ViewTransform) {
        match &mut self.now {
            Motion::Flying(flight) => {
                let (pose, landed) = flight.advance(secs);
                *view = pose;
                if landed {
                    self.now = Motion::Still;
                }
            }
            Motion::Dragging(under) => {
                if let Some(UnderDrag::Flight(flight)) = under {
                    let (pose, landed) = flight.advance(secs);
                    *view = pose;
                    if landed {
                        *under = None;
                    }
                }
            }
            Motion::Gliding(glide) => {
                let (pose, rested) = glide.advance(secs);
                if let Some(pose) = pose {
                    *view = pose;
                }
                if rested {
                    self.now = Motion::Still;
                }
            }
            Motion::Still | Motion::Released | Motion::Zooming(_) => {}
        }
    }
}

#[cfg(test)]
impl CameraMotion {
    /// A second's glide from `from`, 300 world units to the right.
    pub(crate) fn gliding_from(from: ViewTransform) -> Self {
        let axis = |distance| super::GlideAxis {
            distance,
            decay: super::FLING_DECAY_SECS,
            secs: 1.0,
        };
        let glide = Glide {
            x: axis(300.0),
            y: axis(0.0),
            under_way: true,
        };
        Self::gliding(from, glide)
    }

    /// `glide` from `from`, just set out.
    pub(super) fn gliding(from: ViewTransform, glide: Glide) -> Self {
        let mut motion = Self::default();
        motion.glide(&from, glide);
        motion
    }

    /// The same glide, `elapsed` seconds on.
    pub(crate) fn at(mut self, elapsed: f32) -> Self {
        self.advance(elapsed, &mut ViewTransform::default());
        self
    }

    /// How fast the glide moves the view's center, in world units a second.
    pub(super) fn glide_velocity(&self) -> Option<Vec2> {
        match &self.now {
            Motion::Gliding(glide) => Some(glide.glide.velocity(glide.elapsed)),
            _ => None,
        }
    }

    /// A drag under way.
    pub(crate) fn dragging() -> Self {
        let mut motion = Self::default();
        motion.hold();
        motion
    }

    /// A wheel zooming the board from `start`.
    pub(crate) fn zooming(start: f32) -> Self {
        let mut motion = Self::default();
        motion.zoom_by_hand(start, Vec2::ZERO);
        motion
    }

    /// Setting out on `flight`.
    pub(super) fn flying(flight: Flight) -> Self {
        assert_eq!(flight.elapsed, 0.0, "a flight sets out from its start");
        let mut motion = Self::default();
        let mut view = flight.from;
        motion.fly(&mut view, flight.to, flight.aim, flight.duration, flight.by);
        if flight.asked {
            motion.mark_asked();
        }
        motion
    }
}
