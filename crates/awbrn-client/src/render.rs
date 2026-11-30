pub mod animation;
pub(crate) mod course_arrow;
pub mod fog_overlay;
pub mod map;
pub(crate) mod outline;
pub mod units;

use crate::bevy_adapter::UiAtlasResource;
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

pub use units::{OverlayKind, OverlayVisual, UnitOverlayRegistry};

/// System parameter for building sprites from the UI atlas.
#[derive(SystemParam)]
pub(crate) struct UiAtlas<'w> {
    atlas_res: Res<'w, UiAtlasResource>,
}

#[allow(clippy::disallowed_types)] // ported with the last UiAtlas user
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
        ));
    }
}
