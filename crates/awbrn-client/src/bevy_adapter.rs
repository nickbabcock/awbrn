//! Bevy's window and camera, kept in step with the client's view state.

use crate::core::view::{
    PointerInput, Prescale, ViewInputSystems, ViewTransform, Viewport, track_pointer,
};
use crate::sharp_view::SharpViewCamera;
use bevy::camera::CameraUpdateSystems;
use bevy::prelude::*;
use bevy::window::WindowScaleFactorChanged;

#[derive(Debug)]
pub struct BevyAdapterPlugin;

/// The camera that draws the board. Hosts give it their render settings as
/// required components.
#[derive(Component, Debug, Default)]
pub struct BoardCamera;

impl Plugin for BevyAdapterPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<Prescale>()
            .add_systems(Startup, spawn_camera)
            .add_systems(
                PreUpdate,
                (viewport_from_window, pointer_from_cursor)
                    .chain()
                    .in_set(ViewInputSystems)
                    .before(track_pointer),
            )
            .add_systems(
                PostUpdate,
                camera_from_view
                    .before(TransformSystems::Propagate)
                    .before(CameraUpdateSystems),
            );
    }
}

fn spawn_camera(mut commands: Commands, view: Res<ViewTransform>) {
    commands.spawn((
        // First, so its required components win over the ones Camera2d brings.
        BoardCamera,
        Camera2d,
        Transform::from_translation(view.center.extend(0.0)),
    ));
}

fn viewport_from_window(window: Single<&Window>, mut viewport: ResMut<Viewport>) {
    viewport.set_if_neq(Viewport::from_physical(
        window.physical_width(),
        window.physical_height(),
        window.resolution.scale_factor(),
    ));
}

fn pointer_from_cursor(
    mut moved: MessageReader<CursorMoved>,
    mut left: MessageReader<CursorLeft>,
    mut rescaled: MessageReader<WindowScaleFactorChanged>,
    windows: Query<&Window>,
    mut input: MessageWriter<PointerInput>,
) {
    for event in moved.read() {
        input.write(PointerInput::Moved(event.position));
    }
    // The window's cursor says which came last when a frame has both.
    let cursor = windows.single().ok().and_then(Window::cursor_position);
    if rescaled.read().count() > 0
        && let Some(at) = cursor
    {
        input.write(PointerInput::Rescaled(at));
    }
    if left.read().count() > 0 && cursor.is_none() {
        input.write(PointerInput::Left);
    }
}

pub(crate) fn camera_from_view(
    view: Res<ViewTransform>,
    viewport: Res<Viewport>,
    prescale: Res<Prescale>,
    sharp_view: Query<(), With<SharpViewCamera>>,
    camera: Single<(&mut Transform, &mut Projection), With<BoardCamera>>,
) {
    // A prescaled board is drawn into the sharp view's image, which places
    // the camera for it.
    if !sharp_view.is_empty() && prescale.target(&view, &viewport).is_some() {
        return;
    }
    let (mut transform, mut projection) = camera.into_inner();
    // The wasm canvas resizes without a WindowResized, and Bevy's camera only
    // refits to its window on that or on a changed projection.
    if viewport.is_changed() {
        projection.set_changed();
    }
    if transform.translation.truncate() != view.center {
        transform.translation.x = view.center.x;
        transform.translation.y = view.center.y;
    }
    let scale = view.world_units_per_pixel();
    if let Projection::Orthographic(orthographic) = projection.as_ref()
        && orthographic.scale != scale
        && let Projection::Orthographic(orthographic) = projection.as_mut()
    {
        orthographic.scale = scale;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::view::{PointerMoved, PointerPosition};
    use bevy::ecs::system::RunSystemOnce;
    use bevy::window::WindowResolution;

    fn adapter_app() -> App {
        let mut app = App::new();
        app.init_resource::<Viewport>()
            .init_resource::<ViewTransform>()
            .init_resource::<Prescale>()
            .init_resource::<PointerPosition>()
            .add_message::<PointerInput>()
            .add_message::<PointerMoved>()
            .add_message::<CursorMoved>()
            .add_message::<CursorLeft>()
            .add_message::<WindowScaleFactorChanged>()
            .add_systems(
                Update,
                (
                    viewport_from_window,
                    pointer_from_cursor,
                    track_pointer,
                    camera_from_view,
                )
                    .chain(),
            );
        app
    }

    #[test]
    fn the_window_fills_the_viewport() {
        let mut app = adapter_app();
        let mut resolution = WindowResolution::new(2013, 1190);
        resolution.set_scale_factor_override(Some(1.25));
        let window = Window {
            resolution,
            ..default()
        };
        app.world_mut().spawn(window);

        app.update();

        let viewport = *app.world().resource::<Viewport>();
        assert_eq!(viewport.size, Vec2::new(1610.4, 952.0));
        assert_eq!(viewport.scale_factor, 1.25);
        assert_eq!(viewport.physical_size(), Vec2::new(2013.0, 1190.0));
    }

    #[test]
    fn cursor_events_become_pointer_input() {
        let mut app = adapter_app();
        let mut window = Window::default();
        window.set_cursor_position(Some(Vec2::new(12.0, 34.0)));
        let window = app.world_mut().spawn(window).id();

        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, None);

        app.world_mut().write_message(CursorMoved {
            window,
            position: Vec2::new(12.0, 34.0),
            delta: None,
        });
        app.update();
        assert_eq!(
            app.world().resource::<PointerPosition>().0,
            Some(Vec2::new(12.0, 34.0))
        );
        let moves: Vec<_> = app
            .world()
            .resource::<Messages<PointerMoved>>()
            .iter_current_update_messages()
            .copied()
            .collect();
        assert_eq!(
            moves,
            [PointerMoved {
                position: Vec2::new(12.0, 34.0)
            }]
        );

        app.world_mut()
            .get_mut::<Window>(window)
            .unwrap()
            .set_cursor_position(None);
        app.world_mut().write_message(CursorLeft { window });
        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, None);
    }

    #[test]
    fn a_frame_with_both_cursor_events_keeps_the_later() {
        let mut app = adapter_app();
        let window = app.world_mut().spawn(Window::default()).id();
        let pointer_inputs = |app: &App| -> Vec<PointerInput> {
            app.world()
                .resource::<Messages<PointerInput>>()
                .iter_current_update_messages()
                .copied()
                .collect()
        };
        let moved = CursorMoved {
            window,
            position: Vec2::new(12.0, 34.0),
            delta: None,
        };

        // An idle frame off the canvas reports nothing.
        app.update();
        assert_eq!(pointer_inputs(&app), []);

        app.world_mut().write_message(moved.clone());
        app.world_mut().write_message(CursorLeft { window });
        app.update();
        assert_eq!(app.world().resource::<PointerPosition>().0, None);

        app.world_mut()
            .get_mut::<Window>(window)
            .unwrap()
            .set_cursor_position(Some(Vec2::new(12.0, 34.0)));
        app.world_mut().write_message(CursorLeft { window });
        app.world_mut().write_message(moved);
        app.update();
        assert_eq!(
            app.world().resource::<PointerPosition>().0,
            Some(Vec2::new(12.0, 34.0))
        );
    }

    #[test]
    fn a_scale_change_moves_the_pointer_in_logical_pixels_without_a_move() {
        let mut app = adapter_app();
        let mut window = Window::default();
        window.set_cursor_position(Some(Vec2::new(100.0, 60.0)));
        let window = app.world_mut().spawn(window).id();
        app.world_mut().write_message(CursorMoved {
            window,
            position: Vec2::new(100.0, 60.0),
            delta: None,
        });
        app.update();

        app.world_mut()
            .get_mut::<Window>(window)
            .unwrap()
            .resolution
            .set_scale_factor_override(Some(2.0));
        app.world_mut().write_message(WindowScaleFactorChanged {
            window,
            scale_factor: 2.0,
        });
        app.update();

        assert_eq!(
            app.world().resource::<PointerPosition>().0,
            Some(Vec2::new(50.0, 30.0))
        );
        let moves = app
            .world()
            .resource::<Messages<PointerMoved>>()
            .iter_current_update_messages()
            .count();
        assert_eq!(moves, 0);
    }

    #[test]
    fn the_board_cameras_own_requirements_win() {
        #[derive(Component, Debug, PartialEq)]
        struct Setting(u8);

        let mut app = App::new();
        app.register_required_components_with::<Camera, Setting>(|| Setting(1))
            .register_required_components_with::<BoardCamera, Setting>(|| Setting(2))
            .init_resource::<ViewTransform>();
        app.world_mut().run_system_once(spawn_camera).unwrap();

        let world = app.world_mut();
        let setting = world
            .query_filtered::<&Setting, With<BoardCamera>>()
            .single(world)
            .unwrap();
        assert_eq!(*setting, Setting(2));
    }

    #[test]
    fn the_view_drives_the_camera() {
        let mut app = adapter_app();
        let camera = app
            .world_mut()
            .spawn((
                BoardCamera,
                Camera::default(),
                Projection::Orthographic(OrthographicProjection::default_2d()),
                Transform::from_xyz(0.0, 0.0, 7.0),
            ))
            .id();
        *app.world_mut().resource_mut::<ViewTransform>() = ViewTransform {
            center: Vec2::new(5.0, -3.0),
            scale: 4.0,
        };

        app.update();

        let entity = app.world().entity(camera);
        assert_eq!(
            entity.get::<Transform>().unwrap().translation,
            Vec3::new(5.0, -3.0, 7.0)
        );
        let Some(Projection::Orthographic(orthographic)) = entity.get::<Projection>() else {
            panic!("orthographic camera");
        };
        assert_eq!(orthographic.scale, 0.25);
    }
}
