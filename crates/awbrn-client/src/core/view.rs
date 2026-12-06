//! The canvas, the view of the board, and the mouse, as the backend reports them.

use bevy::prelude::*;

/// The scale a board opens at, in logical pixels per world unit.
pub const DEFAULT_CAMERA_SCALE: f32 = 2.0;

/// The canvas the board is drawn on.
#[derive(Resource, Debug, Clone, Copy, PartialEq)]
pub struct Viewport {
    /// In logical pixels.
    pub size: Vec2,
    pub scale_factor: f32,
}

impl Default for Viewport {
    fn default() -> Self {
        Self {
            size: Vec2::ZERO,
            scale_factor: 1.0,
        }
    }
}

impl Viewport {
    pub fn from_physical(width: u32, height: u32, scale_factor: f32) -> Self {
        Self {
            size: Vec2::new(width as f32, height as f32) / scale_factor,
            scale_factor,
        }
    }

    pub fn width(&self) -> f32 {
        self.size.x
    }

    pub fn height(&self) -> f32 {
        self.size.y
    }

    pub fn is_empty(&self) -> bool {
        self.size.x <= 0.0 || self.size.y <= 0.0
    }

    pub fn center(&self) -> Vec2 {
        self.size * 0.5
    }

    /// Device pixels, which are whole.
    pub fn physical_size(&self) -> Vec2 {
        (self.size * self.scale_factor).round()
    }

    pub fn contains(&self, point: Vec2) -> bool {
        point.x >= 0.0 && point.y >= 0.0 && point.x <= self.size.x && point.y <= self.size.y
    }
}

/// Whether the camera has a canvas to fit, which a headless app never does.
pub(crate) fn viewport_has_area(viewport: Res<Viewport>) -> bool {
    !viewport.is_empty()
}

/// What part of the world the board view shows.
#[derive(Resource, Debug, Clone, Copy, PartialEq)]
pub struct ViewTransform {
    /// The world point in the middle of the viewport.
    pub center: Vec2,
    /// Logical pixels per world unit.
    pub scale: f32,
}

impl Default for ViewTransform {
    fn default() -> Self {
        Self {
            center: Vec2::ZERO,
            scale: DEFAULT_CAMERA_SCALE,
        }
    }
}

impl ViewTransform {
    pub fn world_units_per_pixel(&self) -> f32 {
        1.0 / self.scale
    }

    pub fn viewport_to_world(&self, viewport: &Viewport, position: Vec2) -> Vec2 {
        self.center
            + Vec2::new(
                position.x - viewport.width() * 0.5,
                viewport.height() * 0.5 - position.y,
            ) * self.world_units_per_pixel()
    }

    pub fn world_to_viewport(&self, viewport: &Viewport, world: Vec2) -> Vec2 {
        let offset = (world - self.center) / self.world_units_per_pixel();
        Vec2::new(
            offset.x + viewport.width() * 0.5,
            viewport.height() * 0.5 - offset.y,
        )
    }
}

/// `offset` world units rounded to whole device pixels at the scale `view`
/// draws `viewport` at, or to whole world units without a view to read.
/// While the board is prescaled (see [`Prescale`]) it is drawn on the
/// target's pixels rather than the canvas's, so the offset is rounded to
/// those: the prescale's many to a world unit.
///
/// A sprite on its way somewhere, moved by such an offset from where it
/// stands at rest, keeps the place on the pixel grid a sprite at rest has, as
/// the camera puts world (0, 0) on a device pixel and a prescaled target
/// puts it on one of its own. Left fractional, its edges would fall between
/// pixels, which each renderer rounds its own way.
pub fn device_pixel_offset(
    offset: Vec2,
    view: Option<&ViewTransform>,
    viewport: Option<&Viewport>,
    prescale: Option<&Prescale>,
) -> Vec2 {
    let device = match prescale {
        Some(&Prescale(per_unit)) if per_unit > 0 => per_unit as f32,
        _ => view
            .zip(viewport)
            .map(|(view, viewport)| view.scale * viewport.scale_factor)
            .filter(|device| device.is_finite() && *device > 0.0)
            .unwrap_or(1.0),
    };
    (offset * device).round() / device
}

/// How the board is drawn at a scale that puts no whole number of device
/// pixels under each map pixel, which only the whole-map view rests at.
///
/// Drawn straight, such a scale gives texels of two widths that shimmer as
/// the board moves. Drawn resampled instead, the board is drawn at the
/// prescale, target pixels per world unit, into a target of its own, and
/// that target is filtered onto the canvas at the scale in linear light by
/// how much of each texel a device pixel covers: every texel is the same
/// size, its middle its own color, and only the device pixel across its
/// edge a blend of it and its neighbor. A prescale of 0 draws the board
/// straight.
///
/// The prescale is 1, a target pixel per texel: the world is texel exact,
/// so nothing is lost drawing it so. Below half a device pixel per world
/// unit a filter of two taps skips texels, and the board is drawn straight.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Prescale(pub u32);

/// The least device pixels per world unit a board is prescaled at.
const PRESCALE_MIN_DEVICE: f32 = 0.5;
/// How close to a whole number device pixels per world unit must be to be
/// drawn straight.
const PRESCALE_WHOLE_TOLERANCE: f32 = 1e-3;
/// The largest prescaled target, in device pixels a side: WebGPU's least
/// maximum texture size, which WebGL2 devices meet in practice.
const PRESCALE_MAX_TARGET: f32 = 8192.0;

/// Where a prescaled board is drawn: a target of its own, which covers the
/// canvas once filtered down.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PrescaledTarget {
    /// The target's size in its pixels.
    pub size: UVec2,
    /// Target pixels from its top left to world (0, 0), y down: whole, so
    /// texels land on its pixels.
    pub origin: Vec2,
    /// Target pixels per canvas device pixel: the prescale over the scale.
    pub ratio: f32,
    /// Canvas device pixels from the canvas's top left to the target's.
    pub offset: Vec2,
}

impl Prescale {
    /// The prescale a board drawn at `scale` logical pixels per world unit
    /// on `viewport` takes when it rests there.
    pub fn for_scale(scale: f32, viewport: &Viewport) -> Self {
        let device = scale * viewport.scale_factor;
        if viewport.is_empty()
            || !device.is_finite()
            || device < PRESCALE_MIN_DEVICE
            || (device - device.round()).abs() <= PRESCALE_WHOLE_TOLERANCE
        {
            return Self(0);
        }
        let target = viewport.physical_size() / device + 1.0;
        if target.max_element() > PRESCALE_MAX_TARGET {
            return Self(0);
        }
        Self(1)
    }

    /// The target `view` is drawn into on `viewport`, or `None` when it is
    /// drawn straight.
    pub fn target(self, view: &ViewTransform, viewport: &Viewport) -> Option<PrescaledTarget> {
        let device = view.scale * viewport.scale_factor;
        if self.0 == 0 || device.is_nan() || device <= 0.0 {
            return None;
        }
        let ratio = self.0 as f32 / device;
        Some(prescaled_target(
            viewport.physical_size(),
            canvas_origin(view, viewport),
            ratio,
        ))
    }
}

/// Device pixels per world unit a board drawn straight rests at are a whole
/// number of these, so that the tile grid, its corners on multiples of eight
/// world units, has them on the 256ths of a pixel GPUs snap corners to.
const STRAIGHT_SCALE_GRID: f32 = 1.0 / 4096.0;

/// The scale at or just below `fit` that the whole map, drawn straight
/// below [`PRESCALE_MIN_DEVICE`], rests at on `viewport`.
///
/// Drawn straight, each device pixel takes the texel its center falls in. A
/// center on a texel edge, or a hair from one, takes whichever texel the
/// renderer's rounding favors, and two renderers favor different ones:
/// GPUs snap each corner they draw to a 256th of a pixel, which moves an
/// edge up to a 512th of one, and the renderers draw from corners of their
/// own. So the scale is a whole number `k` of 4096ths of a device pixel per
/// world unit, with `k / 2` odd.
///
/// Terrain, and whatever else is drawn on the tile grid with its corners on
/// multiples of eight world units, then has its corners on the snapping grid,
/// and they are not moved. Sprites drawn off it, as units and their digits
/// are at half texels, may still be moved by up to a 512th of a pixel.
///
/// A center is `(2m + 1) * 1024 / (k / 2)` texels from world (0, 0), so
/// within 1024 texels of the map's middle, all of a map under 128 columns
/// and 126 rows, no center is a whole number of texels away, and each keeps
/// at least a 2048th of a device pixel from any edge. No scale does better
/// further out, on maps of up to 255 tiles: corners on the snapping grid
/// make the scale a whole number `b` of 2048ths. With `b` odd, as here, the
/// center `b / 2` pixels out is 1024 texels out, on an edge; with `b` even,
/// some centers lie on edges nearer in.
///
/// The nudge is under four 4096ths of a device pixel per texel: under a
/// device pixel across a map of 64 tiles, and four across one of 255. At or
/// above that floor the board is prescaled, and `fit` is kept.
pub(crate) fn straight_fit(fit: f32, viewport: &Viewport) -> f32 {
    let device = fit * viewport.scale_factor;
    if viewport.is_empty() || !device.is_finite() || device <= 0.0 || device >= PRESCALE_MIN_DEVICE
    {
        return fit;
    }
    let steps = ((device / STRAIGHT_SCALE_GRID - 2.0) / 4.0).floor() * 4.0 + 2.0;
    if steps < 2.0 {
        return fit;
    }
    (steps * STRAIGHT_SCALE_GRID / viewport.scale_factor).min(fit)
}

/// Device pixels from the canvas's top left to world (0, 0), rounded to the
/// whole pixel the camera snaps to, so texels land on device pixels.
pub fn canvas_origin(view: &ViewTransform, viewport: &Viewport) -> Vec2 {
    (view.world_to_viewport(viewport, Vec2::ZERO) * viewport.scale_factor).round()
}

/// The target that covers a canvas `canvas` device pixels across, with
/// world (0, 0) `canvas_origin` device pixels from its top left, at `ratio`
/// target pixels per device pixel. Bevy draws into it, and the draw list
/// hands it to a renderer outside Bevy, so the two never work it out apart.
pub fn prescaled_target(canvas: Vec2, canvas_origin: Vec2, ratio: f32) -> PrescaledTarget {
    let origin = (canvas_origin * ratio).ceil();
    // The canvas's top left, in target pixels: in [0, 1).
    let start = origin - canvas_origin * ratio;
    let size = (start + canvas * ratio).ceil().as_uvec2().max(UVec2::ONE);
    PrescaledTarget {
        size,
        origin,
        ratio,
        offset: canvas_origin - origin / ratio,
    }
}

/// The mouse moved over the canvas, to `position` in logical pixels.
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub struct PointerMoved {
    pub position: Vec2,
}

/// Where the mouse is over the canvas, in logical pixels, or `None` once it
/// has left.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq)]
pub struct PointerPosition(pub Option<Vec2>);

impl PointerPosition {
    /// The pointer at `position`, which is off the canvas past its right and
    /// bottom edges as well as its left and top, as winit reports it.
    pub fn over(viewport: &Viewport, position: Vec2) -> Self {
        let inside = position.x >= 0.0
            && position.y >= 0.0
            && position.x < viewport.width()
            && position.y < viewport.height();
        Self(inside.then_some(position))
    }
}

/// What a backend reports about the mouse, in logical pixels.
#[derive(Message, Debug, Clone, Copy, PartialEq)]
pub enum PointerInput {
    Moved(Vec2),
    /// The mouse stayed put while the logical pixel changed size.
    Rescaled(Vec2),
    Left,
}

/// Backend ingress into the view resources, in `PreUpdate`.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct ViewInputSystems;

/// Folds pointer input into [`PointerPosition`], and judges the last sample
/// again when the viewport changes under a mouse that stays put.
pub fn track_pointer(
    mut input: MessageReader<PointerInput>,
    viewport: Res<Viewport>,
    mut sample: Local<Option<Vec2>>,
    mut position: ResMut<PointerPosition>,
    mut moved: MessageWriter<PointerMoved>,
) {
    if input.is_empty() && !viewport.is_changed() {
        return;
    }
    for input in input.read() {
        *sample = match *input {
            PointerInput::Moved(at) => {
                moved.write(PointerMoved { position: at });
                Some(at)
            }
            PointerInput::Rescaled(at) => Some(at),
            PointerInput::Left => None,
        };
    }
    let over = sample.map_or(PointerPosition(None), |at| {
        PointerPosition::over(&viewport, at)
    });
    position.set_if_neq(over);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Below half a device pixel per texel the fit drops to the snapping
    /// grid, by under four steps of it; at or above it, on a canvas with no
    /// size, or too small for a step, the fit is kept.
    #[test]
    fn a_straight_fit_lands_on_the_snapping_grid() {
        let viewport = Viewport::from_physical(315, 600, 1.25);
        let fit = 0.43 / 1.25;
        let steps = straight_fit(fit, &viewport) * 1.25 * 4096.0;
        assert!((steps - steps.round()).abs() < 1e-3, "{steps}");
        assert_eq!(steps.round() as u32 % 4, 2, "{steps}");
        assert!(
            steps <= 0.43 * 4096.0 && steps > 0.43 * 4096.0 - 4.0,
            "{steps}"
        );

        let sharp = 0.5 / 1.25;
        assert_eq!(straight_fit(sharp, &viewport), sharp);
        let empty = Viewport::from_physical(0, 0, 1.25);
        assert_eq!(straight_fit(fit, &empty), fit);
        let tiny = 1.0 / 4096.0 / 1.25;
        assert_eq!(straight_fit(tiny, &viewport), tiny);

        // A fit a hair under a step, where the step taken back to logical
        // pixels rounds up past it, is kept to.
        let viewport = Viewport::from_physical(315, 600, 1.1);
        for steps in (1002..2048).step_by(4) {
            let fit = f32::from_bits((steps as f32 / 4096.0 / 1.1).to_bits() - 1);
            assert!(straight_fit(fit, &viewport) <= fit, "{steps}");
        }
    }

    #[test]
    fn physical_size_round_trips_through_logical_pixels() {
        let viewport = Viewport::from_physical(2013, 1190, 1.25);

        assert!(viewport.size.abs_diff_eq(Vec2::new(1610.4, 952.0), 0.001));
        assert_eq!(viewport.physical_size(), Vec2::new(2013.0, 1190.0));
    }

    #[test]
    fn viewport_and_world_conversions_invert_each_other() {
        let viewport = Viewport::from_physical(400, 300, 1.0);
        let view = ViewTransform {
            center: Vec2::new(10.0, -20.0),
            scale: 2.0,
        };

        // The middle of the canvas is the view's center, and y grows upward.
        assert_eq!(
            view.viewport_to_world(&viewport, viewport.center()),
            view.center
        );
        assert_eq!(
            view.viewport_to_world(&viewport, Vec2::new(220.0, 140.0)),
            Vec2::new(20.0, -15.0)
        );

        let world = Vec2::new(-37.5, 81.25);
        let there_and_back =
            view.viewport_to_world(&viewport, view.world_to_viewport(&viewport, world));
        assert!(there_and_back.abs_diff_eq(world, 0.0001));
    }

    #[test]
    fn a_pointer_past_the_canvas_is_not_over_it() {
        let viewport = Viewport::from_physical(400, 300, 1.0);

        assert_eq!(
            PointerPosition::over(&viewport, Vec2::ZERO).0,
            Some(Vec2::ZERO)
        );
        assert_eq!(
            PointerPosition::over(&viewport, Vec2::new(400.0, 10.0)).0,
            None
        );
        assert_eq!(
            PointerPosition::over(&viewport, Vec2::new(10.0, -1.0)).0,
            None
        );
        assert_eq!(
            PointerPosition::over(&viewport, Vec2::new(10.0, 300.0)).0,
            None
        );
    }

    #[test]
    fn a_viewport_without_area_is_empty() {
        use bevy::ecs::system::RunSystemOnce;

        for (width, height, has_area) in [(400, 300, true), (400, 0, false), (0, 300, false)] {
            let viewport = Viewport::from_physical(width, height, 1.0);
            assert_eq!(viewport.is_empty(), !has_area);
            let mut world = World::new();
            world.insert_resource(viewport);
            assert_eq!(world.run_system_once(viewport_has_area).unwrap(), has_area);
        }
    }

    #[test]
    fn only_a_scale_between_whole_device_pixels_is_prescaled() {
        let viewport = Viewport::from_physical(1000, 800, 1.25);
        let prescale = |scale: f32| Prescale::for_scale(scale, &viewport).0;
        // 2 and 2.5 device pixels.
        assert_eq!(prescale(1.6), 0);
        assert_eq!(prescale(2.0), 1);
        // Just above a whole device pixel, and just below the next.
        assert_eq!(prescale(1.21 / 1.25), 1);
        assert_eq!(prescale(2.9 / 1.25), 1);
        // Below one, from half of one, at one.
        assert_eq!(prescale(0.6 / 1.25), 1);
        assert_eq!(prescale(0.45 / 1.25), 0);
        // No canvas, nothing to prescale.
        assert_eq!(Prescale::for_scale(1.5, &Viewport::default()).0, 0);
        // A target past the largest texture is drawn straight.
        let wide = Viewport::from_physical(7000, 800, 1.0);
        assert_eq!(Prescale::for_scale(1.5, &wide).0, 1);
        assert_eq!(Prescale::for_scale(0.6, &wide).0, 0);
    }

    #[test]
    fn a_prescaled_target_covers_the_canvas_with_texels_on_its_pixels() {
        let viewport = Viewport::from_physical(919, 600, 1.0);
        let view = ViewTransform {
            center: Vec2::new(3.0, -2.0),
            scale: 1.53,
        };
        let target = Prescale(2).target(&view, &viewport).unwrap();
        assert_eq!(target.ratio, 2.0 / 1.53);
        // As `prescaledTarget` in web/src/engine/render/draw_list/geometry.ts
        // works it out for world (0, 0) at (455, 297).
        assert_eq!(target.size, UVec2::new(1202, 786));
        assert_eq!(target.origin, Vec2::new(595.0, 389.0));
        assert_eq!(target.origin, target.origin.round());
        // The target's pixel for a canvas device pixel lies within it, for
        // the canvas's corners.
        for corner in [Vec2::ZERO, viewport.physical_size()] {
            let at = (corner - target.offset) * target.ratio;
            assert!(at.cmpge(Vec2::ZERO).all(), "{at}");
            assert!(at.cmple(target.size.as_vec2()).all(), "{at}");
        }
        // It starts within a target pixel of the canvas.
        assert!(target.offset.cmple(Vec2::ZERO).all());
        assert!(
            (target.offset * target.ratio)
                .cmpgt(Vec2::splat(-1.0))
                .all()
        );
        // A world point is where the view puts it on the canvas, from world
        // (0, 0) on its nearest device pixel, where the camera snaps it.
        let world = Vec2::new(16.0, -32.0);
        let canvas =
            view.world_to_viewport(&viewport, Vec2::ZERO).round() + Vec2::new(16.0, 32.0) * 1.53;
        let in_target = target.origin + Vec2::new(world.x, -world.y) * 2.0;
        let back = in_target / target.ratio + target.offset;
        assert!(back.abs_diff_eq(canvas, 0.01), "{back} != {canvas}");

        // At a target pixel per texel, as the board is prescaled, the target
        // is the smaller, and enlarged onto the canvas.
        let target = Prescale(1).target(&view, &viewport).unwrap();
        assert_eq!(target.size, UVec2::new(602, 394));
        assert_eq!(target.origin, Vec2::new(298.0, 195.0));
        for corner in [Vec2::ZERO, viewport.physical_size()] {
            let at = (corner - target.offset) * target.ratio;
            assert!(at.cmpge(Vec2::ZERO).all(), "{at}");
            assert!(at.cmple(target.size.as_vec2()).all(), "{at}");
        }
        assert_eq!(Prescale(0).target(&view, &viewport), None);
    }

    #[test]
    fn a_moving_offset_lands_on_whole_device_pixels() {
        let viewport = Viewport::from_physical(1600, 1000, 1.25);
        let view = ViewTransform {
            center: Vec2::ZERO,
            scale: 2.4,
        };
        // Three device pixels per world unit.
        let offset = device_pixel_offset(
            Vec2::new(5.55, -0.2),
            Some(&view),
            Some(&viewport),
            Some(&Prescale(0)),
        );
        assert!(offset.abs_diff_eq(Vec2::new(17.0, -1.0) / 3.0, 1e-6));
        // Without a view, whole world units.
        assert_eq!(
            device_pixel_offset(Vec2::new(5.55, -0.2), None, None, None),
            Vec2::new(6.0, 0.0)
        );
        // Prescaled, as at the whole map, whole pixels of the target: two to
        // a world unit here, whatever the canvas's scale.
        let whole_map = ViewTransform {
            center: Vec2::ZERO,
            scale: 1.1276,
        };
        assert_eq!(
            device_pixel_offset(
                Vec2::new(5.55, -0.2),
                Some(&whole_map),
                Some(&viewport),
                Some(&Prescale(2)),
            ),
            Vec2::new(5.5, 0.0)
        );
        assert_eq!(
            device_pixel_offset(
                Vec2::new(5.55, -0.2),
                Some(&whole_map),
                Some(&viewport),
                Some(&Prescale(1)),
            ),
            Vec2::new(6.0, 0.0)
        );
    }

    #[test]
    fn contains_includes_the_edges() {
        let viewport = Viewport::from_physical(400, 300, 1.0);

        assert!(viewport.contains(Vec2::ZERO));
        assert!(viewport.contains(Vec2::new(400.0, 300.0)));
        assert!(!viewport.contains(Vec2::new(-0.1, 10.0)));
        assert!(!viewport.contains(Vec2::new(10.0, 300.1)));
    }

    #[test]
    fn pointer_input_is_judged_against_the_viewport() {
        let mut app = App::new();
        app.insert_resource(Viewport::from_physical(400, 300, 1.0))
            .init_resource::<PointerPosition>()
            .add_message::<PointerInput>()
            .add_message::<PointerMoved>()
            .add_systems(Update, track_pointer);

        app.world_mut()
            .write_message(PointerInput::Moved(Vec2::new(10.0, 20.0)));
        app.update();
        assert_eq!(
            app.world().resource::<PointerPosition>().0,
            Some(Vec2::new(10.0, 20.0))
        );

        app.world_mut()
            .write_message(PointerInput::Moved(Vec2::new(500.0, 20.0)));
        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, None);
        let moves: Vec<_> = app
            .world()
            .resource::<Messages<PointerMoved>>()
            .iter_current_update_messages()
            .copied()
            .collect();
        assert_eq!(
            moves,
            [PointerMoved {
                position: Vec2::new(500.0, 20.0)
            }]
        );

        app.world_mut()
            .write_message(PointerInput::Moved(Vec2::new(10.0, 20.0)));
        app.world_mut().write_message(PointerInput::Left);
        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, None);
    }

    #[test]
    fn a_resize_judges_a_still_pointer_again_without_moving_it() {
        let mut app = App::new();
        app.insert_resource(Viewport::from_physical(400, 300, 1.0))
            .init_resource::<PointerPosition>()
            .add_message::<PointerInput>()
            .add_message::<PointerMoved>()
            .add_systems(Update, track_pointer);
        let at = Vec2::new(350.0, 20.0);
        let moves = |app: &App| {
            app.world()
                .resource::<Messages<PointerMoved>>()
                .iter_current_update_messages()
                .count()
        };

        app.world_mut().write_message(PointerInput::Moved(at));
        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, Some(at));

        app.insert_resource(Viewport::from_physical(300, 300, 1.0));
        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, None);
        assert_eq!(moves(&app), 0);

        app.insert_resource(Viewport::from_physical(400, 300, 1.0));
        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, Some(at));
        assert_eq!(moves(&app), 0);

        app.world_mut()
            .write_message(PointerInput::Rescaled(Vec2::new(175.0, 10.0)));
        app.update();
        assert_eq!(
            app.world().resource::<PointerPosition>().0,
            Some(Vec2::new(175.0, 10.0))
        );
        assert_eq!(moves(&app), 0);
    }
}
