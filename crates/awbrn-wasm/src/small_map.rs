//! The minimap beside a match's board.
//!
//! [`seated_small_map`] is a free function: the picture is drawn from the
//! match's map and its seats, not from a board, so a page has it whether or
//! not a board is loaded, and it is drawn in the browser rather than stored.
//! The pixels go to the browser as they are drawn, and the browser encodes
//! them, so this build carries no image encoder.

use awbrn_client::loading::seated_map;
use awbrn_map::ValidatedMapDocument;
use image::RgbaImage;
use wasm_bindgen::prelude::*;

/// A drawn smallmap: `width` by `height` pixels, four bytes each (red, green,
/// blue, alpha), row by row from the top left.
#[wasm_bindgen]
#[derive(Debug)]
pub struct SmallMapPixels {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

#[wasm_bindgen]
impl SmallMapPixels {
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.width
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.height
    }

    /// The pixels, handed over: what is left holds none.
    #[wasm_bindgen(js_name = takeRgba)]
    pub fn take_rgba(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.rgba)
    }
}

impl From<RgbaImage> for SmallMapPixels {
    fn from(image: RgbaImage) -> Self {
        Self {
            width: image.width(),
            height: image.height(),
            rgba: image.into_raw(),
        }
    }
}

/// Draw a match's map as a smallmap.
///
/// Four pixels for each tile, terrain only, as the map's own small picture is
/// drawn, with each seat's holdings in the army it sat in, as its board draws
/// them: `armies` gives each seat's army, as an AWBW faction id, in seat order.
#[wasm_bindgen]
pub fn seated_small_map(map_data: JsValue, armies: Vec<u8>) -> Result<SmallMapPixels, JsError> {
    let map = serde_wasm_bindgen::from_value::<ValidatedMapDocument>(map_data)
        .map_err(|error| JsError::new(&format!("Invalid awbrn match map: {error}")))?;
    Ok(draw(&map, armies).into())
}

fn draw(map: &ValidatedMapDocument, armies: Vec<u8>) -> RgbaImage {
    awbrn_image::render_small_map(&seated_map(map.map(), armies))
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_map::{AwbrnMapDocument, AwbrnMapMetadata, AwbwMap};
    use awbrn_types::PlayerFaction;

    fn with_hqs(left: &str, right: &str) -> ValidatedMapDocument {
        AwbrnMapDocument::from_awbw_map(
            &AwbwMap::parse_txt(&format!("{left},{right}")).unwrap(),
            AwbrnMapMetadata {
                name: "Two HQs".to_string(),
                author: "test".to_string(),
                player_count: 2,
            },
        )
        .validate()
        .unwrap()
    }

    fn own_picture(map: &ValidatedMapDocument) -> RgbaImage {
        awbrn_image::render_small_map(map.map())
    }

    #[test]
    fn a_seat_in_an_army_the_map_does_not_draw_is_drawn_in_its_own() {
        // The map draws Orange Star's HQ and Blue Moon's; the seats sat as
        // Orange Star and Brown Desert.
        let seated = draw(
            &with_hqs("42", "47"),
            vec![
                PlayerFaction::OrangeStar.id(),
                PlayerFaction::BrownDesert.id(),
            ],
        );
        // Orange Star's HQ and Brown Desert's (terrain 100), as a map that
        // draws those two would show them.
        assert_eq!(seated, own_picture(&with_hqs("42", "100")));
        assert_ne!(seated, own_picture(&with_hqs("42", "47")));
    }

    #[test]
    fn seats_in_the_maps_own_armies_draw_the_maps_picture() {
        let map = with_hqs("42", "47");
        let seated = draw(
            &map,
            vec![PlayerFaction::OrangeStar.id(), PlayerFaction::BlueMoon.id()],
        );
        assert_eq!(seated, own_picture(&map));
    }

    #[test]
    fn the_pixels_are_the_pictures_row_by_row() {
        let picture = draw(&with_hqs("42", "47"), Vec::new());
        let mut pixels = SmallMapPixels::from(picture.clone());
        assert_eq!((pixels.width(), pixels.height()), (8, 4));
        assert_eq!(pixels.take_rgba(), picture.into_raw());
        assert!(pixels.take_rgba().is_empty());
    }
}
