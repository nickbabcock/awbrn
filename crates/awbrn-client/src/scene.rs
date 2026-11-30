//! Backend-neutral vocabulary for what the client draws.

pub mod extract;

use bevy::ecs::lifecycle::HookContext;
use bevy::ecs::world::DeferredWorld;
use bevy::prelude::*;
use serde::Serialize;

/// An sRGB-encoded colour with straight alpha.
///
/// Authored for blending in linear light, as Bevy does; a backend that blends
/// in sRGB must compensate.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgba {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
}

impl Rgba {
    pub const WHITE: Self = Self::rgb(1.0, 1.0, 1.0);

    pub const fn new(r: f32, g: f32, b: f32, a: f32) -> Self {
        Self { r, g, b, a }
    }

    pub const fn rgb(r: f32, g: f32, b: f32) -> Self {
        Self::new(r, g, b, 1.0)
    }

    pub const fn rgb_u8(r: u8, g: u8, b: u8) -> Self {
        Self::rgb(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0)
    }

    pub const fn with_alpha(self, a: f32) -> Self {
        Self { a, ..self }
    }

    /// The colour as RGBA8 texels, rounded as Bevy rounds them.
    pub fn to_rgba8(self) -> [u8; 4] {
        [self.r, self.g, self.b, self.a].map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8)
    }
}

/// Z-layer ordering for rendering. Higher values render on top.
/// Within each layer, a small y-based offset (0.001 per row) provides depth sorting.
#[derive(Debug)]
pub struct RenderLayer;

impl RenderLayer {
    pub const BACKDROP: i8 = 0;
    pub const TERRAIN: i8 = 1;
    pub const FOG_OVERLAY: i8 = 2;
    pub const MOVE_RANGE_OVERLAY: i8 = 3;
    pub const UNIT: i8 = 4;
    pub const COURSE_ARROW: i8 = 5;
    /// Marks that sit above the units and their HP digits, such as the aim
    /// point of an area strike.
    pub const STRIKE_MARK: i8 = 6;
    pub const CURSOR: i8 = 10;
}

/// Where a sprite's frames come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SceneAtlas {
    Ui,
    Unit,
    Terrain,
    /// A whole texture from [`SceneTextures`], with no frames.
    Texture(SceneTextureId),
}

/// An image cut from an atlas frame, or a whole texture. It replaces any
/// [`SceneQuad`]: an entity draws one thing.
#[derive(Component, Debug, Clone, PartialEq)]
#[require(Transform, SceneVisibility)]
#[component(on_add = replaces::<Self, SceneQuad>)]
pub struct SceneSprite {
    pub atlas: SceneAtlas,
    pub frame: usize,
    pub tint: Rgba,
    pub flip_x: bool,
    /// The point placed at the translation, from -0.5 to 0.5 of the drawn
    /// size on each axis, y up; zero is the centre.
    pub anchor: Vec2,
    /// The drawn size, when not the size of the frame.
    pub custom_size: Option<Vec2>,
    /// The part of the frame drawn, in texels from its top left.
    pub rect: Option<Rect>,
}

impl SceneSprite {
    pub fn new(atlas: SceneAtlas, frame: usize) -> Self {
        Self {
            atlas,
            frame,
            tint: Rgba::WHITE,
            flip_x: false,
            anchor: Vec2::ZERO,
            custom_size: None,
            rect: None,
        }
    }

    /// A UI atlas frame by name; panics if missing.
    pub fn ui(name: &str) -> Self {
        let frame = awbrn_content::ui_atlas_index(name)
            .unwrap_or_else(|| panic!("{name} not found in UI atlas"));
        Self::new(SceneAtlas::Ui, frame)
    }
}

/// A plain rectangle of colour, centred on the translation. It replaces any
/// [`SceneSprite`].
#[derive(Component, Debug, Clone, Copy, PartialEq)]
#[require(Transform, SceneVisibility)]
#[component(on_add = replaces::<Self, SceneSprite>)]
pub struct SceneQuad {
    pub size: Vec2,
    pub color: Rgba,
}

fn replaces<S: Component, T: Component>(mut world: DeferredWorld, context: HookContext) {
    let entity = world.entity(context.entity);
    let Some(old) = entity.get_change_ticks::<T>() else {
        return;
    };
    // Added together, each would remove the other and nothing would be drawn.
    debug_assert!(
        entity.get_change_ticks::<S>().map(|new| new.added) != Some(old.added),
        "{} and {} added to {} at once",
        std::any::type_name::<S>(),
        std::any::type_name::<T>(),
        context.entity
    );
    world.commands().entity(context.entity).try_remove::<T>();
}

/// `rect` of an atlas frame repeated over `size`, centred on the translation.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
#[require(Transform, SceneVisibility)]
pub struct SceneTiled {
    pub atlas: SceneAtlas,
    pub frame: usize,
    /// The repeated part of the frame, in texels from its top left.
    pub rect: Rect,
    pub size: Vec2,
}

/// Whether an entity is drawn; `Inherited` follows its parent. An entity
/// without one is drawn whatever its parent, and is a root for its children.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SceneVisibility {
    #[default]
    Inherited,
    Visible,
    Hidden,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub struct SceneTextureId(u32);

impl SceneTextureId {
    /// The order the texture was added in, from zero.
    pub fn index(self) -> usize {
        self.0 as usize
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SceneFilter {
    Nearest,
    Linear,
}

/// An image made at run time: sRGB-encoded RGBA8 with straight alpha, rows
/// from the top.
#[derive(Debug, Clone, PartialEq)]
pub struct SceneTexture {
    pub size: UVec2,
    pub rgba8: Vec<u8>,
    pub filter: SceneFilter,
}

/// Every [`SceneTexture`] made so far. Textures are only ever added.
#[derive(Resource, Debug, Default)]
pub struct SceneTextures(Vec<SceneTexture>);

impl SceneTextures {
    pub fn add(&mut self, texture: SceneTexture) -> SceneTextureId {
        assert_eq!(
            texture.rgba8.len(),
            (texture.size.x * texture.size.y * 4) as usize,
            "texture data must match its size"
        );
        self.0.push(texture);
        SceneTextureId(self.0.len() as u32 - 1)
    }

    /// Textures from `start` on, with their ids.
    pub fn since(&self, start: usize) -> impl Iterator<Item = (SceneTextureId, &SceneTexture)> {
        self.0
            .iter()
            .enumerate()
            .skip(start)
            .map(|(index, texture)| (SceneTextureId(index as u32), texture))
    }
}

/// Settings a backend applies to the whole canvas.
#[derive(Resource, Debug, Clone, Copy, PartialEq)]
pub struct SceneGlobals {
    /// What the canvas shows where there is no map.
    pub clear_color: Rgba,
}

impl Default for SceneGlobals {
    fn default() -> Self {
        Self {
            // The ink the board sits on.
            clear_color: Rgba::rgb_u8(0x0a, 0x11, 0x28),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[should_panic(expected = "added to")]
    fn a_sprite_and_a_quad_cannot_be_added_together() {
        World::new().spawn((
            SceneSprite::new(SceneAtlas::Ui, 0),
            SceneQuad {
                size: Vec2::ONE,
                color: Rgba::WHITE,
            },
        ));
    }
}
