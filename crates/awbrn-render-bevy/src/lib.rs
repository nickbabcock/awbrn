//! Bevy's window and camera, kept in step with the client's view state, and
//! the scene drawn as Bevy sprites and meshes.

mod atlases;
mod sprites;
mod tiled;

use awbrn_client::core::view::{PointerMoved, PointerPosition, ViewTransform, Viewport};
use awbrn_client::scene::{SceneGlobals, SceneTextures, SceneTiled};
use bevy::asset::AssetEventSystems;
use bevy::camera::visibility::VisibilitySystems;
use bevy::camera::{CameraUpdateSystems, ScalingMode};
use bevy::prelude::*;

#[derive(Debug)]
pub struct BevyRenderPlugin;

impl Plugin for BevyRenderPlugin {
    fn build(&self, app: &mut App) {
        add_scene_systems(app);
        app.add_systems(Startup, (spawn_camera, atlases::load_atlases))
            .add_systems(
                PreUpdate,
                (viewport_from_window, pointer_from_cursor).chain(),
            )
            .add_systems(
                PostUpdate,
                (
                    camera_from_view
                        .before(TransformSystems::Propagate)
                        .before(CameraUpdateSystems),
                    clear_color_from_globals.run_if(resource_changed::<SceneGlobals>),
                ),
            );
    }
}

/// Runs before Bevy bounds, propagates and culls what it draws, and before
/// asset events, so the images and meshes made here reach the renderer this
/// frame.
fn add_scene_systems(app: &mut App) {
    app.init_resource::<atlases::SceneTextureImages>()
        .init_resource::<tiled::TileImages>()
        .add_systems(
            PostUpdate,
            (
                atlases::realise_scene_textures.run_if(resource_changed::<SceneTextures>),
                (
                    sprites::remove_sprites,
                    tiled::remove_tiled,
                    sprites::sync_visibility,
                    sprites::sync_sprites,
                    sprites::sync_quads,
                    tiled::sync_tiled.run_if(any_with_component::<SceneTiled>),
                ),
            )
                .chain()
                .before(TransformSystems::Propagate)
                .before(VisibilitySystems::CalculateBounds)
                .before(VisibilitySystems::VisibilityPropagate)
                .before(AssetEventSystems),
        );
}

/// The scene systems, with stand-in atlases: a ui, unit and terrain atlas of
/// four 2×2 frames each, whose images are not loaded.
#[cfg(test)]
pub(crate) fn scene_test_app() -> App {
    let mut app = App::new();
    app.init_resource::<Assets<Image>>()
        .init_resource::<Assets<TextureAtlasLayout>>()
        .init_resource::<Assets<Mesh>>()
        .init_resource::<Assets<ColorMaterial>>()
        .init_resource::<SceneTextures>();
    let world = app.world_mut();
    let mut layout = || {
        world
            .resource_mut::<Assets<TextureAtlasLayout>>()
            .add(TextureAtlasLayout::from_grid(
                UVec2::splat(2),
                2,
                2,
                None,
                None,
            ))
    };
    let (ui, unit, terrain) = (layout(), layout(), layout());
    let mut image = || world.resource_mut::<Assets<Image>>().reserve_handle();
    let (ui_image, unit_image, terrain_image) = (image(), image(), image());
    app.insert_resource(atlases::UiAtlasResource {
        texture: ui_image,
        layout: ui,
    })
    .insert_resource(atlases::UnitAtlasResource {
        texture: unit_image,
        layout: unit,
    })
    .insert_resource(atlases::TerrainAtlasResource {
        texture: terrain_image,
        layout: terrain,
    });
    add_scene_systems(&mut app);
    app
}

fn spawn_camera(mut commands: Commands, view: Res<ViewTransform>) {
    commands.spawn((
        Camera2d,
        Projection::Orthographic(OrthographicProjection {
            scaling_mode: ScalingMode::WindowSize,
            scale: view.world_units_per_pixel(),
            ..OrthographicProjection::default_2d()
        }),
        Transform::from_translation(view.center.extend(0.0)),
        Msaa::Off,
    ));
}

fn clear_color_from_globals(mut commands: Commands, globals: Res<SceneGlobals>) {
    commands.insert_resource(ClearColor(sprites::color(globals.clear_color)));
}

fn viewport_from_window(windows: Query<&Window>, mut viewport: ResMut<Viewport>) {
    let Ok(window) = windows.single() else {
        return;
    };
    viewport.set_if_neq(Viewport::from_physical(
        window.physical_width(),
        window.physical_height(),
        window.resolution.scale_factor(),
    ));
}

/// Only frames with cursor events touch the position, so a backend that writes
/// [`PointerPosition`] itself is left alone.
fn pointer_from_cursor(
    mut moved: MessageReader<CursorMoved>,
    mut left: MessageReader<CursorLeft>,
    windows: Query<&Window>,
    viewport: Res<Viewport>,
    mut position: ResMut<PointerPosition>,
    mut pointer_moved: MessageWriter<PointerMoved>,
) {
    let mut any = left.read().count() > 0;
    for event in moved.read() {
        any = true;
        pointer_moved.write(PointerMoved {
            position: event.position,
        });
    }
    if any {
        let cursor = windows.single().ok().and_then(Window::cursor_position);
        position.set_if_neq(match cursor {
            Some(cursor) => PointerPosition::over(&viewport, cursor),
            None => PointerPosition(None),
        });
    }
}

fn camera_from_view(
    view: Res<ViewTransform>,
    viewport: Res<Viewport>,
    mut cameras: Query<(&mut Transform, &mut Projection), With<Camera>>,
) {
    let Ok((mut transform, mut projection)) = cameras.single_mut() else {
        return;
    };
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
    use awbrn_client::AwbrnPlugin;
    use bevy::window::WindowResolution;

    /// The adapter orders itself against Bevy's and the client's systems, and
    /// a bad edge only shows once the schedules are built.
    #[test]
    fn every_schedule_builds() {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            bevy::image::ImagePlugin::default(),
            bevy::state::app::StatesPlugin,
            bevy::input::InputPlugin,
            bevy::window::WindowPlugin {
                primary_window: None,
                ..default()
            },
            TransformPlugin,
            AwbrnPlugin::default(),
            BevyRenderPlugin,
        ));
        app.finish();
        app.cleanup();

        let world = app.world_mut();
        let labels: Vec<_> = world
            .resource::<Schedules>()
            .iter()
            .map(|(_, schedule)| schedule.label())
            .collect();
        for label in labels {
            let mut schedule = world.resource_mut::<Schedules>().remove(label).unwrap();
            schedule
                .initialize(world)
                .unwrap_or_else(|error| panic!("{label:?}: {error}"));
            world.add_schedule(schedule);
        }
    }

    fn adapter_app() -> App {
        let mut app = App::new();
        app.init_resource::<Viewport>()
            .init_resource::<ViewTransform>()
            .init_resource::<PointerPosition>()
            .add_message::<PointerMoved>()
            .add_message::<CursorMoved>()
            .add_message::<CursorLeft>()
            .add_systems(
                Update,
                (viewport_from_window, pointer_from_cursor, camera_from_view).chain(),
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
        let (width, height) = (window.width(), window.height());
        app.world_mut().spawn(window);

        app.update();

        let viewport = *app.world().resource::<Viewport>();
        assert_eq!(viewport.size, Vec2::new(width, height));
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
    fn the_view_drives_the_camera() {
        let mut app = adapter_app();
        let camera = app
            .world_mut()
            .spawn((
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
