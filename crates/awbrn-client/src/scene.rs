//! Backend-neutral vocabulary for what the client draws.

use bevy::prelude::Color;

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
}

impl From<Rgba> for Color {
    fn from(c: Rgba) -> Self {
        Color::srgba(c.r, c.g, c.b, c.a)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_to_the_same_bevy_color() {
        let rgba = Rgba::new(0.18, 0.82, 0.9, 0.28);
        assert_eq!(Color::from(rgba), Color::srgba(0.18, 0.82, 0.9, 0.28));
        assert_eq!(
            Color::from(Rgba::rgb_u8(0x0a, 0x11, 0x28)),
            Color::srgb_u8(0x0a, 0x11, 0x28)
        );
        assert_eq!(
            Color::from(Rgba::WHITE.with_alpha(0.5)),
            Color::srgba(1.0, 1.0, 1.0, 0.5)
        );
    }
}
