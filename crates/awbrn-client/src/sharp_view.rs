//! Bevy's half of the resampled board (see [`Prescale`]): while the
//! board is prescaled, the board camera draws into an image of its own at
//! the prescale, and a second camera shows that image on the canvas through
//! a quad that filters it (see [`SharpViewFilter`]). The web's Pixi backend
//! does the same from the draw list, with the same filter, so the two draw
//! the whole-map view alike.
//!
//! Only a host whose Bevy renders adds this, with this crate's `render`
//! feature, which brings the quad's material: elsewhere it would be an idle
//! camera and an image nothing fills.

#[cfg(feature = "render")]
mod filter;

use crate::bevy_adapter::{BoardCamera, camera_from_view};
use crate::core::view::{Prescale, PrescaledTarget, ViewTransform, Viewport};
use bevy::asset::RenderAssetUsages;
use bevy::camera::visibility::RenderLayers;
use bevy::camera::{CameraUpdateSystems, ImageRenderTarget, RenderTarget};
use bevy::prelude::*;
use wgpu_types::{Extent3d, TextureDimension, TextureFormat, TextureUsages};

#[derive(Debug)]
pub struct SharpViewPlugin;

/// The camera that shows the prescaled board on the canvas. Hosts give it
/// their render settings as required components, as for [`BoardCamera`].
#[derive(Component, Debug, Default)]
pub struct SharpViewCamera;

/// The quad over the canvas that shows the prescaled board, a world unit a
/// device pixel as [`SharpViewCamera`] sees it.
#[derive(Component, Debug, Default)]
pub struct SharpViewQuad;

/// How [`SharpViewQuad`] filters the prescaled board onto the canvas, read
/// from `image` in linear light.
///
/// Each device pixel's middle is found in the image's pixels, `offset` and
/// `ratio` as [`PrescaledTarget`] has them, and blends the two texels either
/// side of it, on each axis, by how much of the device pixel each covers,
/// taken as a device pixel `ratio` image pixels wide: a device pixel within
/// a texel is that texel's color, and only one across a texel's edge is a
/// blend. The four texels are read whole and blended in the shader, as
/// Pixi's presenter (web/src/engine/render/pixi/presenter.ts) does, so no
/// hardware filter's rounding comes between the two.
#[derive(Component, Debug, Clone, Default, PartialEq)]
pub struct SharpViewFilter {
    pub image: Handle<Image>,
    /// Device pixels from the canvas's top left to the image's.
    pub offset: Vec2,
    /// Image pixels per device pixel.
    pub ratio: f32,
}

/// The layer only the sharp view's camera and quad are on.
const SHARP_VIEW_LAYER: usize = 1;

/// The image the board is drawn into while it is prescaled. Freed once it
/// is drawn straight again.
#[derive(Resource, Debug, Default)]
struct SharpViewImage(Option<Handle<Image>>);

impl Plugin for SharpViewPlugin {
    fn build(&self, app: &mut App) {
        // The quad's material needs Bevy's renderer, which an app without
        // one, such as a test's, leaves out even with the feature on.
        #[cfg(feature = "render")]
        if app.is_plugin_added::<bevy::render::RenderPlugin>() {
            app.add_plugins(filter::SharpViewFilterPlugin);
        }
        app.init_resource::<Prescale>()
            .init_resource::<SharpViewImage>()
            .add_systems(Startup, spawn_sharp_view)
            .add_systems(
                PostUpdate,
                place_sharp_view
                    .after(camera_from_view)
                    .before(TransformSystems::Propagate)
                    .before(CameraUpdateSystems),
            );
    }

    #[cfg(feature = "render")]
    fn finish(&self, app: &mut App) {
        if app.is_plugin_added::<bevy::render::RenderPlugin>()
            && !app.is_plugin_added::<filter::SharpViewFilterPlugin>()
        {
            tracing::error!(
                "SharpViewPlugin was added before Bevy's RenderPlugin, so it has no material \
                 to show a prescaled board with: the whole map will not show at a fractional fit"
            );
        }
    }
}

fn spawn_sharp_view(mut commands: Commands) {
    commands.spawn((
        // First, so its required components win over the ones Camera2d brings.
        SharpViewCamera,
        Camera2d,
        Camera {
            // After the board camera, which fills its image.
            order: 1,
            is_active: false,
            ..default()
        },
        RenderLayers::layer(SHARP_VIEW_LAYER),
    ));
    commands.spawn((
        SharpViewQuad,
        SharpViewFilter::default(),
        Transform::default(),
        Visibility::Hidden,
        RenderLayers::layer(SHARP_VIEW_LAYER),
    ));
}

type BoardCameraItem<'a> = (&'a mut Transform, &'a mut Projection, &'a mut RenderTarget);
type SharpCameraItem<'a> = (&'a mut Camera, &'a mut Transform, &'a mut Projection);
type SharpQuadItem<'a> = (
    &'a mut SharpViewFilter,
    &'a mut Transform,
    &'a mut Visibility,
);
type OnlyBoardCamera = (
    With<BoardCamera>,
    Without<SharpViewCamera>,
    Without<SharpViewQuad>,
);
type OnlySharpCamera = (
    With<SharpViewCamera>,
    Without<BoardCamera>,
    Without<SharpViewQuad>,
);
type OnlySharpQuad = (
    With<SharpViewQuad>,
    Without<BoardCamera>,
    Without<SharpViewCamera>,
);

#[allow(clippy::too_many_arguments)]
fn place_sharp_view(
    prescale: Res<Prescale>,
    view: Res<ViewTransform>,
    viewport: Res<Viewport>,
    mut images: ResMut<Assets<Image>>,
    mut image: ResMut<SharpViewImage>,
    board: Single<BoardCameraItem, OnlyBoardCamera>,
    sharp: Single<SharpCameraItem, OnlySharpCamera>,
    quad: Single<SharpQuadItem, OnlySharpQuad>,
) {
    let (mut board_transform, mut board_projection, mut board_target) = board.into_inner();
    let (mut camera, mut camera_transform, mut camera_projection) = sharp.into_inner();
    let (mut filter, mut quad_transform, mut visibility) = quad.into_inner();

    let Some(target) = prescale.target(&view, &viewport) else {
        // Straight: the board camera draws to the canvas as it placed it.
        if let Some(handle) = image.0.take() {
            images.remove(&handle);
            *board_target = RenderTarget::default();
            camera.is_active = false;
            filter.image = Handle::default();
            *visibility = Visibility::Hidden;
        }
        return;
    };

    let (handle, resized) = sharp_view_image(&mut images, &mut image, target.size);
    if board_target.as_image() != Some(&handle) {
        *board_target = RenderTarget::Image(ImageRenderTarget {
            handle: handle.clone(),
            scale_factor: 1.0,
        });
    }
    // Bevy refits a camera to an image it draws into once it hears of the
    // image's new size, which may be a frame late; a changed projection
    // refits it now.
    if resized {
        board_projection.set_changed();
    }
    let (center, world_per_pixel) = board_pose(&target, prescale.0);
    place_camera(
        &mut board_transform,
        &mut board_projection,
        center,
        world_per_pixel,
    );

    // The canvas in device pixels, y up, its top left at the origin.
    let canvas = viewport.physical_size();
    // Bevy fits a camera to its window when the projection changes, and the
    // wasm canvas resizes without a `WindowResized`, as `camera_from_view`
    // says: an idle camera last fitted the canvas it was made on.
    if !camera.is_active || viewport.is_changed() {
        camera_projection.set_changed();
    }
    camera.is_active = true;
    place_camera(
        &mut camera_transform,
        &mut camera_projection,
        Vec2::new(canvas.x, -canvas.y) * 0.5,
        viewport.scale_factor,
    );
    let canvas_middle = Vec3::new(canvas.x * 0.5, -canvas.y * 0.5, 0.0);
    let canvas_size = canvas.extend(1.0);
    if quad_transform.translation != canvas_middle || quad_transform.scale != canvas_size {
        quad_transform.translation = canvas_middle;
        quad_transform.scale = canvas_size;
    }
    let changed = filter.set_if_neq(SharpViewFilter {
        image: handle,
        offset: target.offset,
        ratio: target.ratio,
    });
    // A resized image is a new texture the material must bind, though the
    // filter reads the same.
    if resized && !changed {
        filter.set_changed();
    }
    visibility.set_if_neq(Visibility::Visible);
}

/// The image the board is prescaled into, `size` pixels across: the last
/// one, resized if it must be, and whether it is new or resized.
fn sharp_view_image(
    images: &mut Assets<Image>,
    image: &mut SharpViewImage,
    size: UVec2,
) -> (Handle<Image>, bool) {
    let extent = Extent3d {
        width: size.x,
        height: size.y,
        depth_or_array_layers: 1,
    };
    if let Some(handle) = &image.0 {
        if images.get(handle).is_some_and(|image| image.size() == size) {
            return (handle.clone(), false);
        }
        if let Some(mut existing) = images.get_mut(handle) {
            existing.resize(extent);
            return (handle.clone(), true);
        }
    }
    // An sRGB target, as the canvas's is: the board blends onto it in linear
    // light, and the filter that shows it reads it back in linear light.
    let mut target = Image::new_uninit(
        extent,
        TextureDimension::D2,
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::default(),
    );
    target.texture_descriptor.usage =
        TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST | TextureUsages::RENDER_ATTACHMENT;
    let handle = images.add(target);
    image.0 = Some(handle.clone());
    (handle, true)
}

/// Where the board camera stands to draw into `target` at `prescale` device
/// pixels per world unit: the world point at the target's middle, and world
/// units per target pixel.
fn board_pose(target: &PrescaledTarget, prescale: u32) -> (Vec2, f32) {
    let prescale = prescale as f32;
    // Target pixels are y down from its top left; the world is y up.
    let middle = (target.size.as_vec2() * 0.5 - target.origin) / prescale;
    (Vec2::new(middle.x, -middle.y), 1.0 / prescale)
}

fn place_camera(
    transform: &mut Mut<Transform>,
    projection: &mut Mut<Projection>,
    center: Vec2,
    world_per_pixel: f32,
) {
    if transform.translation.truncate() != center {
        transform.translation.x = center.x;
        transform.translation.y = center.y;
    }
    if let Projection::Orthographic(orthographic) = projection.as_ref()
        && orthographic.scale != world_per_pixel
        && let Projection::Orthographic(orthographic) = projection.as_mut()
    {
        orthographic.scale = world_per_pixel;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sharp_view_app() -> App {
        let mut app = App::new();
        app.insert_resource(Assets::<Image>::default())
            .insert_resource(Viewport::from_physical(919, 600, 1.0))
            .insert_resource(ViewTransform {
                center: Vec2::ZERO,
                scale: 1.53,
            })
            .add_plugins(SharpViewPlugin)
            .add_systems(PostUpdate, camera_from_view);
        app.world_mut().spawn((
            BoardCamera,
            Camera2d,
            Projection::Orthographic(OrthographicProjection::default_2d()),
        ));
        app
    }

    #[test]
    fn a_prescaled_board_is_drawn_into_an_image_the_second_camera_shows() {
        let mut app = sharp_view_app();
        app.update();
        let board_target = |app: &mut App| {
            let world = app.world_mut();
            world
                .query_filtered::<&RenderTarget, With<BoardCamera>>()
                .single(world)
                .unwrap()
                .clone()
        };
        let sharp_active = |app: &mut App| {
            let world = app.world_mut();
            world
                .query_filtered::<&Camera, With<SharpViewCamera>>()
                .single(world)
                .unwrap()
                .is_active
        };
        assert!(matches!(board_target(&mut app), RenderTarget::Window(_)));
        assert!(!sharp_active(&mut app));

        app.insert_resource(Prescale(1));
        app.update();
        let RenderTarget::Image(target) = board_target(&mut app) else {
            panic!("the board camera draws into an image");
        };
        assert!(sharp_active(&mut app));
        let images = app.world().resource::<Assets<Image>>();
        let expected = Prescale(1)
            .target(app.world().resource(), app.world().resource())
            .unwrap();
        assert_eq!(images.get(&target.handle).unwrap().size(), expected.size);
        let world = app.world_mut();
        let (filter, transform, visibility) = world
            .query_filtered::<(&SharpViewFilter, &Transform, &Visibility), With<SharpViewQuad>>()
            .single(world)
            .unwrap();
        assert_eq!(filter.image, target.handle);
        assert_eq!(filter.offset, expected.offset);
        assert_eq!(filter.ratio, expected.ratio);
        // Over the whole canvas, as the sharp camera sees it.
        assert_eq!(transform.translation, Vec3::new(459.5, -300.0, 0.0));
        assert_eq!(transform.scale, Vec3::new(919.0, 600.0, 1.0));
        assert_eq!(*visibility, Visibility::Visible);

        // The board camera puts the target's origin pixel on world (0, 0),
        // a world unit to a target pixel over the prescale, wherever the view
        // stands.
        app.insert_resource(ViewTransform {
            center: Vec2::new(30.0, -20.0),
            scale: 1.53,
        });
        for prescale in [1, 2] {
            app.insert_resource(Prescale(prescale));
            app.update();
            let expected = Prescale(prescale)
                .target(app.world().resource(), app.world().resource())
                .unwrap();
            let world = app.world_mut();
            let (transform, projection) = world
                .query_filtered::<(&Transform, &Projection), With<BoardCamera>>()
                .single(world)
                .unwrap();
            let Projection::Orthographic(projection) = projection else {
                panic!("an orthographic board camera");
            };
            let world_per_pixel = 1.0 / prescale as f32;
            assert_eq!(projection.scale, world_per_pixel);
            let half = expected.size.as_vec2() * 0.5;
            let origin = Vec2::new(
                (expected.origin.x - half.x) * world_per_pixel,
                (half.y - expected.origin.y) * world_per_pixel,
            ) + transform.translation.truncate();
            assert!(origin.abs_diff_eq(Vec2::ZERO, 1e-4), "{prescale}: {origin}");
        }

        // A new canvas at rest resizes the image the board is drawn into.
        app.insert_resource(Prescale(1));
        app.update();
        let size = |app: &App| {
            let images = app.world().resource::<Assets<Image>>();
            images.get(&target.handle).unwrap().size()
        };
        let before = size(&app);
        app.insert_resource(Viewport::from_physical(1001, 640, 1.0));
        app.update();
        let expected = Prescale(1)
            .target(app.world().resource(), app.world().resource())
            .unwrap();
        assert_ne!(expected.size, before);
        assert_eq!(size(&app), expected.size);

        app.insert_resource(Prescale(0));
        app.update();
        assert!(matches!(board_target(&mut app), RenderTarget::Window(_)));
        assert!(!sharp_active(&mut app));
        assert!(app.world().resource::<Assets<Image>>().is_empty());
    }

    #[test]
    fn a_resting_prescaled_board_leaves_its_camera_be() {
        #[derive(Resource, Default)]
        struct Moves(usize);
        type CameraMoved = Or<(Changed<Transform>, Changed<Projection>)>;
        fn count_moves(
            mut moves: ResMut<Moves>,
            moved: Query<(), (With<BoardCamera>, CameraMoved)>,
        ) {
            moves.0 += moved.iter().count();
        }
        let mut app = sharp_view_app();
        app.init_resource::<Moves>()
            .add_systems(Last, count_moves)
            .insert_resource(Prescale(1));
        app.update();
        app.update();
        app.world_mut().resource_mut::<Moves>().0 = 0;
        for _ in 0..3 {
            app.update();
        }
        assert_eq!(app.world().resource::<Moves>().0, 0);
    }
}
