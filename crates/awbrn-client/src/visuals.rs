pub mod animation;
pub mod board_frame;
pub(crate) mod course_arrow;
pub mod effects;
pub mod fog_overlay;
pub mod map;
pub(crate) mod outline;
pub mod units;
pub(crate) mod weather;

use awbrn_content::UiFrame;
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

/// The page's darkest ink (`web/src/theme/tokens.ts`), which the board sits on and is outlined in.
pub(crate) const INK_950: Color = Color::srgb_u8(0x0c, 0x0a, 0x12);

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

/// The atlas units that cannot act are drawn from, laid out as the unit
/// atlas but with one cell per kind and army: see
/// [`awbrn_content::spent_unit_index`].
#[derive(Debug, Resource)]
pub struct SpentUnitAtlasResource {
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
    for frame in UiFrame::ALL {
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
    pub(crate) fn sprite(&self, frame: UiFrame) -> Sprite {
        Sprite::from_atlas_image(
            self.atlas_res.texture.clone(),
            TextureAtlas {
                layout: self.atlas_res.layout.clone(),
                index: frame.index(),
            },
        )
    }
}

#[derive(Debug)]
pub struct VisualsPlugin;

impl Plugin for VisualsPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            units::UnitVisualsPlugin,
            map::MapVisualsPlugin,
            board_frame::BoardFramePlugin,
            animation::AnimationPlugin,
            fog_overlay::FogOverlayPlugin,
            effects::EffectsPlugin,
            weather::WeatherVisualsPlugin,
        ))
        .add_systems(Startup, setup_unit_atlas);
    }
}

fn setup_unit_atlas(
    mut commands: Commands,
    textures: Res<crate::textures::KeyedTextures>,
    mut texture_atlas_layouts: ResMut<Assets<TextureAtlasLayout>>,
) {
    let texture = textures.get(crate::textures::TextureKey::Units).clone();
    let layout = texture_atlas_layouts.add(unit_atlas_layout(awbrn_content::UNIT_SPRITESHEET_ROWS));
    commands.insert_resource(UnitAtlasResource { texture, layout });

    let texture = textures
        .get(crate::textures::TextureKey::UnitsSpent)
        .clone();
    let layout = texture_atlas_layouts.add(unit_atlas_layout(
        awbrn_content::SPENT_UNIT_SPRITESHEET_ROWS,
    ));
    commands.insert_resource(SpentUnitAtlasResource { texture, layout });
}

/// The unit sheet's grid, `rows` deep.
fn unit_atlas_layout(rows: u32) -> TextureAtlasLayout {
    TextureAtlasLayout::from_grid(
        UVec2::new(
            awbrn_content::UNIT_SPRITE_WIDTH,
            awbrn_content::UNIT_SPRITE_HEIGHT,
        ),
        awbrn_content::UNIT_SPRITESHEET_COLUMNS,
        rows,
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
