//! A board coordinate as the browser wire writes it.

use awvm::semantic::Pos;
use serde::{Deserialize, Serialize};

/// A tile on the board, from the top-left tile, as the page reads it:
/// `{ "x": …, "y": … }`.
///
/// The VM spells a coordinate `[x, y]`, which `spec/model/violations.md` makes
/// canonical, and [`Pos`] serializes that way. Every coordinate that crosses
/// to the page or comes back from it is a `Tile` instead, so its JSON and its
/// TypeScript declaration are derived from this one definition and cannot
/// disagree. Convert with `From` at the edge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
pub struct Tile {
    pub x: u8,
    pub y: u8,
}

impl Tile {
    pub const fn new(x: u8, y: u8) -> Self {
        Self { x, y }
    }
}

impl From<Pos> for Tile {
    fn from(position: Pos) -> Self {
        Self::new(position.x, position.y)
    }
}

impl From<Tile> for Pos {
    fn from(tile: Tile) -> Self {
        Pos::new(tile.x, tile.y)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tile_is_written_as_a_point_and_a_pos_as_a_pair() {
        let tile = Tile::from(Pos::new(2, 5));
        assert_eq!(serde_json::to_string(&tile).unwrap(), r#"{"x":2,"y":5}"#);
        assert_eq!(
            serde_json::to_string(&Some(tile)).unwrap(),
            r#"{"x":2,"y":5}"#
        );
        assert_eq!(serde_json::to_string(&Pos::from(tile)).unwrap(), "[2,5]");
    }
}
