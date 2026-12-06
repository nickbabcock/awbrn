//! How a unit that cannot act and a fogged tile are shaded, in one place, so
//! the sheet baked for spent units, the image renderer and the client's fog
//! agree.

use crate::FOG_OVERLAY_ALPHA;

/// How much darker a unit that cannot act is drawn: the sRGB gray that white
/// becomes.
///
/// The darkening, not the graying, is what tells a spent unit of an army
/// that is gray already (Grey Sky, and the dark Black Hole and Amber
/// Blossom) from a ready one.
///
/// Darker than the AWBW Replay Player's 0.8 on purpose: its gray is a plain
/// average of the sRGB channels, which dims a saturated color further than
/// the Rec. 709 luminance taken here does, so at 0.8 a spent Grey Sky unit
/// was hard to tell from a ready one.
pub const SPENT_UNIT_DARKEN_SRGB: f32 = 0.7;

/// How far a unit that cannot act moves toward its own gray.
pub const SPENT_UNIT_GRAYSCALE: f32 = 0.5;

/// The linear-light factor a fogged tile's sprites are multiplied by: what a
/// black veil at [`FOG_OVERLAY_ALPHA`] leaves of them.
pub const FOG_TINT_LINEAR: f32 = 1.0 - FOG_OVERLAY_ALPHA;

/// A texel of the spent unit sheet, from the same texel of the unit sheet.
///
/// Shaped as the AWBW Replay Player draws a unit that cannot act (darkened,
/// then half way to gray), but in linear light with the gray taken from the
/// Rec. 709 luminance, so a color keeps its lightness as it grays, and
/// darkened further to make up for that (see [`SPENT_UNIT_DARKEN_SRGB`]).
/// Alpha is kept.
pub fn spent_unit_texel([r, g, b, a]: [u8; 4]) -> [u8; 4] {
    let darken = srgb_to_linear(SPENT_UNIT_DARKEN_SRGB);
    let [r, g, b] = [r, g, b].map(|channel| srgb_to_linear(f32::from(channel) / 255.0) * darken);
    let gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let [r, g, b] =
        [r, g, b].map(|channel| encode_srgb8(channel + (gray - channel) * SPENT_UNIT_GRAYSCALE));
    [r, g, b, a]
}

/// Decode one sRGB-encoded component (0..=1) to linear light.
pub fn srgb_to_linear(value: f32) -> f32 {
    if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    }
}

/// Encode one linear-light component (0..=1) back to sRGB.
pub fn linear_to_srgb(value: f32) -> f32 {
    if value <= 0.0031308 {
        value * 12.92
    } else {
        1.055 * value.powf(1.0 / 2.4) - 0.055
    }
}

fn encode_srgb8(linear: f32) -> u8 {
    (linear_to_srgb(linear).clamp(0.0, 1.0) * 255.0).round() as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_spent_gray_only_darkens() {
        // The darken is a multiply in linear light: about 0.7 of a gray, not
        // 0.7 of its value.
        for (gray, darkened) in [(200, 139), (255, 179)] {
            assert_eq!(
                spent_unit_texel([gray, gray, gray, 255]),
                [darkened, darkened, darkened, 255]
            );
        }
    }

    #[test]
    fn a_spent_color_goes_half_way_to_its_gray() {
        // Orange Star's red: the red falls, the green and blue rise toward
        // the shared gray, and the hue is kept but muted.
        let [r, g, b, a] = spent_unit_texel([248, 56, 0, 200]);
        assert_eq!(a, 200);
        assert!(r > g && g > b, "{r} {g} {b}");
        assert!(r < 248 && g > 56 && b > 0, "{r} {g} {b}");
    }

    #[test]
    fn transfer_functions_round_trip() {
        for value in [0.0, 0.002, 0.04, 0.2, 0.5, 0.9, 1.0] {
            assert!((linear_to_srgb(srgb_to_linear(value)) - value).abs() < 1e-5);
        }
    }
}
