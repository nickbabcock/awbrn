use crate::PixelRect;

include!("generated/ui_atlas.rs");

impl UiFrame {
    pub const fn index(self) -> usize {
        self as usize
    }

    /// The digit frame for 1–9, as the health overlay and the strike badges
    /// draw it.
    pub const fn health_digit(digit: u8) -> Option<Self> {
        Some(match digit {
            1 => Self::Health1,
            2 => Self::Health2,
            3 => Self::Health3,
            4 => Self::Health4,
            5 => Self::Health5,
            6 => Self::Health6,
            7 => Self::Health7,
            8 => Self::Health8,
            9 => Self::Health9,
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::UiAtlasManifest;

    #[test]
    fn frames_match_the_emitted_manifest() {
        let manifest: UiAtlasManifest =
            serde_json::from_str(include_str!("../../../assets/data/ui_atlas.json")).unwrap();
        assert_eq!(
            (manifest.size.width, manifest.size.height),
            (UI_ATLAS_WIDTH, UI_ATLAS_HEIGHT)
        );
        assert_eq!(manifest.sprites.len(), UiFrame::ALL.len());
        for (index, (sprite, frame)) in manifest.sprites.iter().zip(UiFrame::ALL).enumerate() {
            assert_eq!(
                (frame.name(), frame.rect(), frame.index()),
                (sprite.name.as_str(), sprite.rect(), index)
            );
        }
    }

    #[test]
    fn health_digits_cover_one_to_nine() {
        assert_eq!(UiFrame::health_digit(0), None);
        assert_eq!(
            UiFrame::health_digit(1).map(UiFrame::name),
            Some("Healthv2/1.png")
        );
        assert_eq!(
            UiFrame::health_digit(9).map(UiFrame::name),
            Some("Healthv2/9.png")
        );
        assert_eq!(UiFrame::health_digit(10), None);
    }
}
