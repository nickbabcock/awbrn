//! The images behind each [`SceneAtlas`], as Bevy assets.

use awbrn_client::loading::StaticPathResolver;
use awbrn_client::scene::{SceneAtlas, SceneFilter, SceneTextures};
use bevy::asset::RenderAssetUsages;
use bevy::ecs::system::SystemParam;
use bevy::image::ImageSampler;
use bevy::prelude::*;
use bevy::render::render_resource::{Extent3d, TextureDimension, TextureFormat};

#[derive(Debug, Resource)]
pub(super) struct UiAtlasResource {
    pub texture: Handle<Image>,
    pub layout: Handle<TextureAtlasLayout>,
}

#[derive(Debug, Resource)]
pub(super) struct UnitAtlasResource {
    pub texture: Handle<Image>,
    pub layout: Handle<TextureAtlasLayout>,
}

#[derive(Debug, Resource)]
pub(super) struct TerrainAtlasResource {
    pub texture: Handle<Image>,
    pub layout: Handle<TextureAtlasLayout>,
}

/// The image made for each scene texture, by id.
#[derive(Debug, Resource, Default)]
pub(super) struct SceneTextureImages(Vec<Handle<Image>>);

/// Requested at startup, so they are in flight before any board loads.
pub(super) fn load_atlases(
    mut commands: Commands,
    resolver: Res<StaticPathResolver>,
    asset_server: Res<AssetServer>,
    mut layouts: ResMut<Assets<TextureAtlasLayout>>,
) {
    let load = |path: &str| asset_server.load(resolver.0.resolve_path(path));
    commands.insert_resource(UiAtlasResource {
        texture: load("textures/ui.png"),
        layout: layouts.add(ui_atlas_layout()),
    });
    commands.insert_resource(UnitAtlasResource {
        texture: load("textures/units.png"),
        layout: layouts.add(unit_atlas_layout()),
    });
    commands.insert_resource(TerrainAtlasResource {
        texture: load("textures/tiles.png"),
        layout: layouts.add(TextureAtlasLayout::from_grid(
            UVec2::new(
                awbrn_content::TERRAIN_SPRITE_WIDTH,
                awbrn_content::TERRAIN_SPRITE_HEIGHT,
            ),
            awbrn_content::TILESHEET_COLUMNS,
            awbrn_content::TILESHEET_ROWS,
            None,
            None,
        )),
    });
}

fn ui_atlas_layout() -> TextureAtlasLayout {
    let mut layout = TextureAtlasLayout::new_empty(UVec2::new(
        awbrn_content::UI_ATLAS_WIDTH,
        awbrn_content::UI_ATLAS_HEIGHT,
    ));
    for frame in &awbrn_content::UI_ATLAS_FRAMES {
        let rect = frame.rect();
        layout.textures.push(URect::new(
            rect.x,
            rect.y,
            rect.x + rect.width,
            rect.y + rect.height,
        ));
    }
    layout
}

fn unit_atlas_layout() -> TextureAtlasLayout {
    TextureAtlasLayout::from_grid(
        UVec2::new(
            awbrn_content::UNIT_SPRITE_WIDTH,
            awbrn_content::UNIT_SPRITE_HEIGHT,
        ),
        awbrn_content::UNIT_SPRITESHEET_COLUMNS,
        awbrn_content::UNIT_SPRITESHEET_ROWS,
        Some(UVec2::new(
            awbrn_content::UNIT_SPRITESHEET_PADDING_X,
            awbrn_content::UNIT_SPRITESHEET_PADDING_Y,
        )),
        Some(UVec2::new(
            awbrn_content::UNIT_SPRITESHEET_OFFSET_X,
            awbrn_content::UNIT_SPRITESHEET_OFFSET_Y,
        )),
    )
}

pub(super) fn realise_scene_textures(
    textures: Res<SceneTextures>,
    mut realised: ResMut<SceneTextureImages>,
    mut images: ResMut<Assets<Image>>,
) {
    let start = realised.0.len();
    for (_, texture) in textures.since(start) {
        let mut image = Image::new(
            Extent3d {
                width: texture.size.x,
                height: texture.size.y,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            texture.rgba8.clone(),
            TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::default(),
        );
        image.sampler = match texture.filter {
            SceneFilter::Nearest => ImageSampler::nearest(),
            SceneFilter::Linear => ImageSampler::linear(),
        };
        realised.0.push(images.add(image));
    }
}

/// The image and, for an atlas, the frame layout behind each scene atlas.
#[derive(SystemParam)]
pub(super) struct AtlasImages<'w> {
    ui: Res<'w, UiAtlasResource>,
    unit: Res<'w, UnitAtlasResource>,
    terrain: Res<'w, TerrainAtlasResource>,
    textures: Res<'w, SceneTextureImages>,
}

impl AtlasImages<'_> {
    pub(super) fn get(
        &self,
        atlas: SceneAtlas,
    ) -> Option<(&Handle<Image>, Option<&Handle<TextureAtlasLayout>>)> {
        match atlas {
            SceneAtlas::Ui => Some((&self.ui.texture, Some(&self.ui.layout))),
            SceneAtlas::Unit => Some((&self.unit.texture, Some(&self.unit.layout))),
            SceneAtlas::Terrain => Some((&self.terrain.texture, Some(&self.terrain.layout))),
            SceneAtlas::Texture(id) => self.textures.0.get(id.index()).map(|image| (image, None)),
        }
    }
}
