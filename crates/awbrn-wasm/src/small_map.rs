//! The minimap beside a match's board.
//!
//! [`seated_small_map`] is a free function: the picture is drawn from the
//! match's map and its seats, not from a board, so a page has it whether or
//! not a board is loaded, and it is drawn in the browser rather than stored.
//! The pixels go to the browser as they are drawn, and the browser encodes
//! them, so this build carries no image encoder.

use awbrn_client::MatchPlayers;
use awbrn_client::loading::seated_map;
use awbrn_map::ValidatedMapDocument;
use image::RgbaImage;
use js_sys::Uint8ClampedArray;
use wasm_bindgen::prelude::*;
use web_sys::ImageData;

/// Draw a match's map as a smallmap.
///
/// Four pixels for each tile, terrain only, as the map's own small picture is
/// drawn, with each seat's holdings in the army it sat in, as its board draws
/// them.
#[wasm_bindgen]
pub fn seated_small_map(
    map_data: JsValue,
    #[wasm_bindgen(unchecked_param_type = "MatchPlayers")] players: JsValue,
) -> Result<ImageData, JsError> {
    let map = serde_wasm_bindgen::from_value::<ValidatedMapDocument>(map_data)
        .map_err(|error| JsError::new(&format!("Invalid awbrn match map: {error}")))?;
    let players = serde_wasm_bindgen::from_value::<MatchPlayers>(players)
        .map_err(|error| JsError::new(&format!("Invalid match players: {error}")))?;
    let picture = draw(&map, players.armies());
    // Copied out first: an `ImageData` made over a slice of this memory
    // would read the picture's pixels after they are freed, as soon as the
    // memory is used again or grows.
    let pixels = Uint8ClampedArray::from(picture.as_raw().as_slice());
    ImageData::new_with_js_u8_clamped_array_and_sh(&pixels, picture.width(), picture.height())
        .map_err(|_| JsError::new("The smallmap could not be drawn"))
}

fn draw(map: &ValidatedMapDocument, armies: impl IntoIterator<Item = u8>) -> RgbaImage {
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
}
