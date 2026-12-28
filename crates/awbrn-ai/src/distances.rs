//! The routes from every tile to every property.

use std::cmp::Reverse;
use std::collections::BinaryHeap;

use awvm::ruleset::{self, MovementClass, Terrain, TerrainTrait};
use awvm::semantic::{Board, WeatherKind};

/// The distance of a tile that no route reaches.
pub(crate) const FAR: u8 = 99;
/// The classes with routes of their own ([`class_of`]).
const CLASSES: [MovementClass; 3] = [
    MovementClass::Foot,
    MovementClass::Treads,
    MovementClass::Lander,
];

/// The movement points from each tile to each property in clear weather.
#[derive(Debug, Default)]
pub(crate) struct Distances {
    terrain: Vec<Terrain>,
    pub(crate) width: usize,
    /// By property in board order, then by class, then by tile.
    pub(crate) points: Vec<[Vec<u8>; CLASSES.len()]>,
}

impl Distances {
    pub(crate) fn build(&mut self, board: &Board) {
        let tiles = || board.tiles().map(|tile| tile.terrain);
        let width = usize::from(board.dimensions().width());
        if self.width == width && tiles().eq(self.terrain.iter().copied()) {
            return;
        }
        self.terrain = tiles().collect();
        self.width = width;
        self.points = (0..self.terrain.len())
            .filter(|cell| ruleset::terrain_has(self.terrain[*cell], TerrainTrait::Capturable))
            .map(|cell| CLASSES.map(|class| self.routes(cell, class)))
            .collect();
    }

    fn routes(&self, target: usize, class: MovementClass) -> Vec<u8> {
        let cost = |cell: usize| {
            ruleset::movement_cost(self.terrain[cell], WeatherKind::Clear, class)
                .map(|cost| cost as u8)
        };
        let mut points = vec![FAR; self.terrain.len()];
        let mut open = BinaryHeap::from([Reverse((0, target))]);
        points[target] = 0;
        while let Some(Reverse((distance, cell))) = open.pop() {
            if distance > points[cell] {
                continue;
            }
            let next = distance.saturating_add(cost(cell).unwrap_or(1));
            let column = cell % self.width;
            let neighbors = [
                (column > 0).then(|| cell - 1),
                (column + 1 < self.width).then_some(cell + 1),
                cell.checked_sub(self.width),
                Some(cell + self.width).filter(|cell| *cell < points.len()),
            ];
            for neighbor in neighbors.into_iter().flatten() {
                if next < points[neighbor] && cost(neighbor).is_some() {
                    points[neighbor] = next;
                    open.push(Reverse((next, neighbor)));
                }
            }
        }
        points
    }
}

/// The index in [`CLASSES`] of the routes of a unit. Mechs use those on foot, and
/// the other land units those of treads. Aircraft fly straight.
pub(crate) const fn class_of(class: MovementClass) -> Option<usize> {
    match class {
        MovementClass::Foot | MovementClass::Boot => Some(0),
        MovementClass::Air => None,
        MovementClass::Sea | MovementClass::Lander => Some(2),
        _ => Some(1),
    }
}
