//! The textures the client draws from, named by key, so a backend can find
//! each one without Bevy decoding it.

use bevy::image::ImageSampler;
use bevy::prelude::*;
use serde::{Deserialize, Serialize};

/// A texture sheet. On the wire it is the logical path the asset manifest
/// knows it by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub enum TextureKey {
    #[serde(rename = "textures/tiles.png")]
    Tiles,
    #[serde(rename = "textures/units.png")]
    Units,
    /// Units that cannot act, in their idle pose, shaded as spent.
    #[serde(rename = "textures/units_spent.png")]
    UnitsSpent,
    #[serde(rename = "textures/ui.png")]
    Ui,
}

impl TextureKey {
    pub const ALL: [Self; 4] = [Self::Tiles, Self::Units, Self::UnitsSpent, Self::Ui];

    pub const fn path(self) -> &'static str {
        match self {
            Self::Tiles => "textures/tiles.png",
            Self::Units => "textures/units.png",
            Self::UnitsSpent => "textures/units_spent.png",
            Self::Ui => "textures/ui.png",
        }
    }

    /// Pixel art.
    pub fn sampler(self) -> ImageSampler {
        ImageSampler::nearest()
    }
}

/// Where the keyed textures' images come from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TextureSource {
    /// The asset server loads and decodes each sheet.
    #[default]
    AssetServer,
    /// A blank image stands in for each sheet, for a renderer that loads its
    /// own pixels.
    Placeholder,
}

/// The image the client uses for each key.
#[derive(Resource, Debug)]
pub struct KeyedTextures {
    tiles: Handle<Image>,
    units: Handle<Image>,
    units_spent: Handle<Image>,
    ui: Handle<Image>,
}

impl KeyedTextures {
    pub(crate) fn from_fn(mut image: impl FnMut(TextureKey) -> Handle<Image>) -> Self {
        Self {
            tiles: image(TextureKey::Tiles),
            units: image(TextureKey::Units),
            units_spent: image(TextureKey::UnitsSpent),
            ui: image(TextureKey::Ui),
        }
    }

    pub fn get(&self, key: TextureKey) -> &Handle<Image> {
        match key {
            TextureKey::Tiles => &self.tiles,
            TextureKey::Units => &self.units,
            TextureKey::UnitsSpent => &self.units_spent,
            TextureKey::Ui => &self.ui,
        }
    }

    pub fn key(&self, image: AssetId<Image>) -> Option<TextureKey> {
        (TextureKey::ALL.into_iter()).find(|&key| self.get(key).id() == image)
    }
}

pub(crate) fn placeholder_textures(mut commands: Commands, mut images: ResMut<Assets<Image>>) {
    let textures = KeyedTextures::from_fn(|key| {
        images.add(Image {
            sampler: key.sampler(),
            ..default()
        })
    });
    commands.insert_resource(textures);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_key_is_sent_as_its_path() {
        let paths = [
            "textures/tiles.png",
            "textures/units.png",
            "textures/units_spent.png",
            "textures/ui.png",
        ];
        assert_eq!(serde_json::to_value(TextureKey::ALL).unwrap(), json!(paths));
        assert_eq!(TextureKey::ALL.map(TextureKey::path), paths);
    }

    #[test]
    fn each_key_names_its_own_image() {
        let mut images = Assets::<Image>::default();
        let mut made = Vec::new();
        let textures = KeyedTextures::from_fn(|key| {
            let handle = images.add(Image::default());
            made.push((key, handle.clone()));
            handle
        });
        assert_eq!(made.len(), 4);
        for (key, handle) in made {
            assert_eq!(textures.get(key), &handle);
            assert_eq!(textures.key(handle.id()), Some(key));
        }
        assert_eq!(textures.key(images.add(Image::default()).id()), None);
    }
}
