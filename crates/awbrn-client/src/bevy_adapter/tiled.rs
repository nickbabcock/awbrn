//! Scene tilings as a mesh with a repeating texture.

use super::atlases::{AtlasImages, TerrainAtlasResource};
use crate::scene::{SceneAtlas, SceneTiled};
use bevy::asset::RenderAssetUsages;
use bevy::image::{ImageAddressMode, ImageSampler, ImageSamplerDescriptor, TextureFormatPixelInfo};
use bevy::math::Affine2;
use bevy::platform::collections::HashMap;
use bevy::prelude::*;
use bevy::render::render_resource::{Extent3d, TextureDimension};
use bevy::sprite_render::AlphaMode2d;

/// Each repeated part of a frame, cut once into its own image.
#[derive(Debug, Resource, Default)]
pub(super) struct TileImages(HashMap<(SceneAtlas, URect), Handle<Image>>);

/// A tiling is drawn once its atlas image has loaded, so one without a mesh is
/// tried again each frame.
type Undrawn = Or<(Changed<SceneTiled>, Without<Mesh2d>)>;

#[allow(clippy::too_many_arguments)]
pub(super) fn sync_tiled(
    mut commands: Commands,
    tilings: Query<(Entity, &SceneTiled), Undrawn>,
    atlases: AtlasImages,
    layouts: Res<Assets<TextureAtlasLayout>>,
    mut images: ResMut<Assets<Image>>,
    mut tiles: ResMut<TileImages>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<ColorMaterial>>,
) {
    for (entity, tiled) in &tilings {
        let tile = atlases.get(tiled.atlas).and_then(|(image, layout)| {
            let frame = match layout {
                Some(layout) => *layouts.get(layout)?.textures.get(tiled.frame)?,
                None => URect::from_corners(UVec2::ZERO, images.get(image)?.size()),
            };
            let rect = tiled.rect.as_urect();
            let cut = URect::from_corners(frame.min + rect.min, frame.min + rect.max);
            let key = (tiled.atlas, cut);
            if !tiles.0.contains_key(&key) {
                let tile = repeating_tile(images.get(image)?, cut);
                tiles.0.insert(key, images.add(tile));
            }
            tiles.0.get(&key).cloned()
        });
        let Some(tile) = tile else {
            commands
                .entity(entity)
                .try_remove::<(Mesh2d, MeshMaterial2d<ColorMaterial>)>();
            continue;
        };
        commands.entity(entity).try_insert((
            Mesh2d(meshes.add(Rectangle::from_size(tiled.size))),
            MeshMaterial2d(materials.add(ColorMaterial {
                texture: Some(tile),
                uv_transform: Affine2::from_scale(tiled.size / tiled.rect.size()),
                alpha_mode: AlphaMode2d::Opaque,
                ..default()
            })),
        ));
    }
}

pub(super) fn remove_tiled(
    mut commands: Commands,
    mut removed: RemovedComponents<SceneTiled>,
    remaining: Query<Has<SceneTiled>>,
) {
    for entity in removed.read() {
        if let Ok(false) = remaining.get(entity) {
            commands
                .entity(entity)
                .try_remove::<(Mesh2d, MeshMaterial2d<ColorMaterial>)>();
        }
    }
}

/// `rect` of `source` as its own image, sampled to repeat.
fn repeating_tile(source: &Image, rect: URect) -> Image {
    let source_width = source.texture_descriptor.size.width as usize;
    let pixel_size = source
        .texture_descriptor
        .format
        .pixel_size()
        .expect("an atlas image must use a byte-addressable texture format");
    let source_data = source
        .data
        .as_ref()
        .expect("an atlas image should have CPU-side pixel data");
    let row_stride = source_width * pixel_size;
    let copy_width = rect.width() as usize * pixel_size;

    let mut data = Vec::with_capacity((rect.width() * rect.height()) as usize * pixel_size);
    for y in rect.min.y..rect.max.y {
        let row_start = y as usize * row_stride + rect.min.x as usize * pixel_size;
        data.extend_from_slice(&source_data[row_start..row_start + copy_width]);
    }

    let mut image = Image::new(
        Extent3d {
            width: rect.width(),
            height: rect.height(),
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        data,
        source.texture_descriptor.format,
        RenderAssetUsages::default(),
    );
    let mut sampler = ImageSamplerDescriptor::nearest();
    sampler.set_address_mode(ImageAddressMode::Repeat);
    image.sampler = ImageSampler::Descriptor(sampler);
    image
}

/// The map backdrop's plain tile in each weather, until the backdrop is drawn
/// as a [`SceneTiled`].
#[derive(Resource, Clone)]
pub(crate) struct BackdropTexturesResource {
    pub(crate) clear: Handle<Image>,
    pub(crate) snow: Handle<Image>,
    pub(crate) rain: Handle<Image>,
}

impl BackdropTexturesResource {
    pub(crate) fn texture_for(&self, weather: awbrn_types::Weather) -> Handle<Image> {
        match weather {
            awbrn_types::Weather::Clear => self.clear.clone(),
            awbrn_types::Weather::Snow => self.snow.clone(),
            awbrn_types::Weather::Rain => self.rain.clone(),
        }
    }
}

pub(super) fn initialize_backdrop_textures(
    mut commands: Commands,
    terrain_atlas: Res<TerrainAtlasResource>,
    mut images: ResMut<Assets<Image>>,
) {
    let Some(atlas_image) = images.get(&terrain_atlas.texture) else {
        return;
    };
    let [clear, snow, rain] = [
        awbrn_types::Weather::Clear,
        awbrn_types::Weather::Snow,
        awbrn_types::Weather::Rain,
    ]
    .map(|weather| {
        let rect = awbrn_content::plain_backdrop_rect(weather);
        let min = UVec2::new(rect.x, rect.y);
        repeating_tile(
            atlas_image,
            URect::from_corners(min, min + UVec2::new(rect.width, rect.height)),
        )
    });

    commands.insert_resource(BackdropTexturesResource {
        clear: images.add(clear),
        snow: images.add(snow),
        rain: images.add(rain),
    });
}

#[cfg(test)]
mod tests {
    use super::super::scene_test_app;
    use super::*;
    use bevy::mesh::VertexAttributeValues;

    /// An RGBA8 image whose texel at (x, y) is `[x, y, 0, 255]`.
    fn numbered_image(width: u32, height: u32) -> Image {
        let data = (0..height)
            .flat_map(|y| (0..width).flat_map(move |x| [x as u8, y as u8, 0, 255]))
            .collect();
        Image::new(
            Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            data,
            bevy::render::render_resource::TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::default(),
        )
    }

    fn load_terrain(app: &mut App, image: Image) {
        let texture = app.world().resource::<TerrainAtlasResource>().texture.id();
        app.world_mut()
            .resource_mut::<Assets<Image>>()
            .insert(texture, image)
            .unwrap();
    }

    fn tile_of(app: &App, entity: Entity) -> Option<(Vec<u8>, UVec2, Affine2, Vec2)> {
        let world = app.world();
        let mesh = world.get::<Mesh2d>(entity)?;
        let material = world.get::<MeshMaterial2d<ColorMaterial>>(entity)?;
        let material = world.resource::<Assets<ColorMaterial>>().get(material)?;
        let image = world
            .resource::<Assets<Image>>()
            .get(material.texture.as_ref()?)?;
        let ImageSampler::Descriptor(sampler) = &image.sampler else {
            panic!("a tile repeats");
        };
        assert_eq!(sampler.address_mode_u, ImageAddressMode::Repeat);
        assert_eq!(sampler.address_mode_v, ImageAddressMode::Repeat);
        assert_eq!(material.alpha_mode, AlphaMode2d::Opaque);
        let Some(VertexAttributeValues::Float32x3(points)) = world
            .resource::<Assets<Mesh>>()
            .get(mesh)?
            .attribute(Mesh::ATTRIBUTE_POSITION)
        else {
            panic!("a mesh has positions");
        };
        let max = points
            .iter()
            .fold(Vec2::ZERO, |max, p| max.max(Vec2::new(p[0], p[1])));
        Some((
            image.data.clone()?,
            image.size(),
            material.uv_transform,
            max * 2.0,
        ))
    }

    #[test]
    fn a_tiling_repeats_part_of_a_frame_once_its_image_loads() {
        let mut app = scene_test_app();
        let entity = app
            .world_mut()
            .spawn(SceneTiled {
                atlas: SceneAtlas::Terrain,
                frame: 3,
                rect: Rect::new(0.0, 1.0, 2.0, 2.0),
                size: Vec2::new(8.0, 4.0),
            })
            .id();
        app.update();
        assert!(tile_of(&app, entity).is_none());

        load_terrain(&mut app, numbered_image(4, 4));
        app.update();
        let (data, size, uv, mesh) = tile_of(&app, entity).unwrap();
        assert_eq!(data, [2, 3, 0, 255, 3, 3, 0, 255]);
        assert_eq!(size, UVec2::new(2, 1));
        assert_eq!(uv, Affine2::from_scale(Vec2::new(4.0, 4.0)));
        assert_eq!(mesh, Vec2::new(8.0, 4.0));

        app.world_mut().get_mut::<SceneTiled>(entity).unwrap().frame = 0;
        app.update();
        let (data, ..) = tile_of(&app, entity).unwrap();
        assert_eq!(data, [0, 1, 0, 255, 1, 1, 0, 255]);

        app.world_mut().entity_mut(entity).remove::<SceneTiled>();
        app.update();
        assert!(!app.world().entity(entity).contains::<Mesh2d>());
        assert!(
            !app.world()
                .entity(entity)
                .contains::<MeshMaterial2d<ColorMaterial>>()
        );
    }

    #[test]
    fn the_backdrop_is_the_bottom_of_each_plain_cell() {
        let mut app = scene_test_app();
        app.add_systems(Update, initialize_backdrop_textures);
        app.update();
        assert!(!app.world().contains_resource::<BackdropTexturesResource>());

        let width = awbrn_content::TILESHEET_COLUMNS * awbrn_content::TERRAIN_SPRITE_WIDTH;
        let height = awbrn_content::TILESHEET_ROWS * awbrn_content::TERRAIN_SPRITE_HEIGHT;
        load_terrain(&mut app, numbered_image(width, height));
        app.update();

        let backdrops = app.world().resource::<BackdropTexturesResource>().clone();
        for weather in [
            awbrn_types::Weather::Clear,
            awbrn_types::Weather::Snow,
            awbrn_types::Weather::Rain,
        ] {
            let images = app.world().resource::<Assets<Image>>();
            let image = images.get(&backdrops.texture_for(weather)).unwrap();
            let cell =
                awbrn_content::spritesheet_index(weather, awbrn_types::GraphicalTerrain::Plain)
                    .index() as u32;
            let x = cell % awbrn_content::TILESHEET_COLUMNS * awbrn_content::TERRAIN_SPRITE_WIDTH;
            let y = (cell / awbrn_content::TILESHEET_COLUMNS + 1)
                * awbrn_content::TERRAIN_SPRITE_HEIGHT
                - awbrn_content::TILE_SIZE;
            assert_eq!(image.size(), UVec2::splat(awbrn_content::TILE_SIZE));
            let texel = |dx: u32, dy: u32| image.pixel_bytes(UVec3::new(dx, dy, 0)).unwrap();
            assert_eq!(texel(0, 0), [x as u8, y as u8, 0, 255], "{weather:?}");
            assert_eq!(
                texel(15, 15),
                [(x + 15) as u8, (y + 15) as u8, 0, 255],
                "{weather:?}"
            );
            let ImageSampler::Descriptor(sampler) = &image.sampler else {
                panic!("a backdrop repeats");
            };
            assert_eq!(sampler.address_mode_u, ImageAddressMode::Repeat);
        }
    }
}
