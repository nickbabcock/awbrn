pub mod animation;
pub(crate) mod course_arrow;
pub mod fog_overlay;
pub mod map;
pub(crate) mod outline;
pub mod units;

use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

pub use units::{OverlayKind, OverlayVisual, UnitOverlayRegistry};

/// Resource to store loaded UI atlas for reuse
#[derive(Debug, Resource)]
pub struct UiAtlasResource {
    pub texture: Handle<Image>,
    pub layout: Handle<TextureAtlasLayout>,
}

/// Resource to store the unit sprite atlas for reuse.
#[derive(Debug, Resource)]
pub struct UnitAtlasResource {
    pub texture: Handle<Image>,
    pub layout: Handle<TextureAtlasLayout>,
}

/// Resource to store the terrain sprite atlas for reuse.
#[derive(Debug, Resource)]
pub struct TerrainAtlasResource {
    pub texture: Handle<Image>,
    pub layout: Handle<TextureAtlasLayout>,
}

pub(crate) fn ui_atlas_layout() -> TextureAtlasLayout {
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

/// System parameter for building sprites from the UI atlas.
#[derive(SystemParam)]
pub(crate) struct UiAtlas<'w> {
    atlas_res: Res<'w, UiAtlasResource>,
}

impl<'w> UiAtlas<'w> {
    /// Creates a sprite from the UI atlas for the given sprite name.
    ///
    /// # Panics
    ///
    /// Panics if the sprite name is not found.
    pub(crate) fn sprite_for(&self, sprite_name: &str) -> Sprite {
        let sprite_index = awbrn_content::ui_atlas_index(sprite_name)
            .unwrap_or_else(|| panic!("{} not found in UI atlas", sprite_name));

        Sprite::from_atlas_image(
            self.atlas_res.texture.clone(),
            TextureAtlas {
                layout: self.atlas_res.layout.clone(),
                index: sprite_index,
            },
        )
    }
}

#[derive(Debug)]
pub struct RenderPlugin;

impl Plugin for RenderPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            units::UnitRenderingPlugin,
            map::MapVisualsPlugin,
            animation::AnimationPlugin,
            fog_overlay::FogOverlayPlugin,
        ))
        .add_systems(Startup, setup_unit_atlas);
    }
}

fn setup_unit_atlas(
    mut commands: Commands,
    asset_loader: crate::loading::ClientAssetLoader,
    mut texture_atlas_layouts: ResMut<Assets<TextureAtlasLayout>>,
) {
    let texture = asset_loader.load_unit_texture();
    let layout = TextureAtlasLayout::from_grid(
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
    );
    let layout = texture_atlas_layouts.add(layout);

    commands.insert_resource(UnitAtlasResource { texture, layout });
}
