use crate::PixelRect;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UiAtlasFrame {
    name: &'static str,
    rect: PixelRect,
}

impl UiAtlasFrame {
    pub const fn new(name: &'static str, x: u32, y: u32, width: u32, height: u32) -> Self {
        Self {
            name,
            rect: PixelRect::new(x, y, width, height),
        }
    }

    pub const fn name(&self) -> &'static str {
        self.name
    }

    pub const fn rect(&self) -> PixelRect {
        self.rect
    }
}

include!("generated/ui_atlas.rs");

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
        assert_eq!(manifest.sprites.len(), UI_ATLAS_FRAMES.len());
        for (index, sprite) in manifest.sprites.iter().enumerate() {
            let frame = UI_ATLAS_FRAMES[index];
            assert_eq!(
                (frame.name(), frame.rect()),
                (sprite.name.as_str(), sprite.rect())
            );
            assert_eq!(ui_atlas_index(&sprite.name), Some(index));
        }
        assert_eq!(ui_atlas_index("Missing.png"), None);
    }
}
