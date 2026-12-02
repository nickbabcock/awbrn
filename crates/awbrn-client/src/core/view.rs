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
