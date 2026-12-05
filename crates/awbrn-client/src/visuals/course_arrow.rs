use crate::core::{DrawLayer, VisualFootprint};
use crate::visuals::UiAtlas;
use awbrn_content::UiFrame;
use awbrn_map::Pos;
use bevy::prelude::*;

pub(crate) const COURSE_ARROW_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: 16.0,
    height: 16.0,
    z_index: DrawLayer::COURSE_ARROW,
};

/// The ink a course arrow is cased in.
///
/// The arrow is red, and so is one army in four: drawn straight over an Orange
/// Star unit or a red roof, its edge was guesswork. Sprite art outlines a shape
/// in dark ink before coloring it, and the field boundaries already do
/// (`visuals::outline`). The arrow's ink is solid, as the units' own outlines
/// are: it is a solid shape on the board rather than a hairline around one,
/// and the board blends in linear light, where a translucent dark edge comes
/// out little darker than what it lies on.
pub(crate) const COURSE_ARROW_CASING_COLOR: Color = Color::srgb(0.06, 0.05, 0.08);

/// The arrow's own art, untinted, so the route proposed and the route walked
/// are one arrow.
pub(crate) const COURSE_ARROW_COLOR: Color = Color::WHITE;

/// Where the casing stands out past the art: one texel each way across both
/// axes. Four copies of the piece in ink, under it, make the outline; the
/// diagonals stay open, as a hand-drawn outline leaves them.
const CASING_OFFSETS: [Vec2; 4] = [Vec2::X, Vec2::NEG_X, Vec2::Y, Vec2::NEG_Y];

/// The depths one course arrow is drawn at.
///
/// Every fill of an arrow shares one depth: the pieces are a tile each and
/// never overlap. A casing reaches a texel into the next tile, so it sits under
/// every fill, and each of its four copies has a depth of its own: two copies
/// that point the same way, of two pieces, are the same shift of two tiles
/// that do not overlap, so they do not either, while two copies that point
/// different ways would overlap at one depth and be drawn in no set order.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct CourseArrowDepth {
    fill: f32,
    casing: f32,
}

impl CourseArrowDepth {
    /// A route being proposed lies on the ground as well, under the units it
    /// passes and the one it may end on, so the arrow never hides who stands
    /// in the way. It sits a little over the walked depths, so the two never
    /// share one in the frame the walk takes over from the proposal.
    pub(crate) const PROPOSED: Self = Self {
        fill: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.75,
        casing: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.4,
    };

    /// A route the unit cannot take lies under the range's glass, whole and
    /// cased, so the glass fades it as one layer over it: the arrow keeps its
    /// shape, and reads as a way the range does not offer. Faded sprite by
    /// sprite instead, the casing's copies stacked to near solid ink where
    /// they overlap, and the fill alone had no edge to read.
    pub(crate) const REFUSED: Self = Self {
        fill: DrawLayer::MOVE_RANGE_OVERLAY as f32 - 0.25,
        casing: DrawLayer::MOVE_RANGE_OVERLAY as f32 - 0.6,
    };

    /// A route being walked lies on the ground, over the range glass and
    /// under every unit, so the walker is never under its own arrow: it
    /// covers the arrow as it goes, and the pieces it has passed are gone.
    pub(crate) const WALKED: Self = Self {
        fill: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.6,
        casing: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.3,
    };

    #[cfg(test)]
    pub(crate) fn fill(self) -> f32 {
        self.fill
    }

    fn casing(self, copy: usize) -> f32 {
        self.casing + copy as f32 * 0.01
    }
}

/// The sprites that draw one piece of a course arrow, its fill first.
///
/// `center` is the middle of the piece's tile; its depth is ignored for
/// `depth`'s.
pub(crate) fn course_arrow_piece(
    spawn: &CourseArrowSpawn,
    center: Vec3,
    depth: CourseArrowDepth,
    ui_atlas: &UiAtlas,
) -> [(Sprite, Transform); 5] {
    let rotation = Quat::from_rotation_z(spawn.rotation_degrees.to_radians());
    let at = |offset: Vec2, z: f32| {
        Transform::from_translation((center.truncate() + offset).extend(z)).with_rotation(rotation)
    };
    let sprite = |color: Color| {
        let mut sprite = ui_atlas.sprite(spawn.kind.frame());
        sprite.color = color;
        sprite
    };
    let casing = |copy: usize| {
        (
            sprite(COURSE_ARROW_CASING_COLOR),
            at(CASING_OFFSETS[copy], depth.casing(copy)),
        )
    };
    [
        (sprite(COURSE_ARROW_COLOR), at(Vec2::ZERO, depth.fill)),
        casing(0),
        casing(1),
        casing(2),
        casing(3),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CourseArrowSpriteKind {
    Body,
    Curved,
    Tip,
}

impl CourseArrowSpriteKind {
    pub(crate) fn frame(self) -> UiFrame {
        match self {
            Self::Body => UiFrame::ArrowBody,
            Self::Curved => UiFrame::ArrowCurved,
            Self::Tip => UiFrame::ArrowTip,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct CourseArrowSpawn {
    pub(crate) kind: CourseArrowSpriteKind,
    pub(crate) position: Pos,
    pub(crate) rotation_degrees: f32,
    /// Index in the source path; replay presentation uses it for its stagger
    /// and visibility mask.
    pub(crate) path_index: usize,
}

pub(crate) fn course_arrow_tip(
    previous: Pos,
    position: Pos,
    path_index: usize,
) -> CourseArrowSpawn {
    let diff_x = position.x as isize - previous.x as isize;
    let diff_y = position.y as isize - previous.y as isize;
    let rotation_degrees = if diff_x > 0 {
        90.0
    } else if diff_x < 0 {
        -90.0
    } else if diff_y > 0 {
        0.0
    } else {
        180.0
    };
    CourseArrowSpawn {
        kind: CourseArrowSpriteKind::Tip,
        position,
        rotation_degrees,
        path_index,
    }
}

/// Mode-neutral arrow geometry for a board path.
pub(crate) fn build_course_arrow_spawns(path: &[Pos]) -> Vec<CourseArrowSpawn> {
    if path.len() < 2 {
        return Vec::new();
    }

    let mut spawns = Vec::with_capacity(path.len() - 1);
    for index in 1..path.len() - 1 {
        let (previous, current, next) = (path[index - 1], path[index], path[index + 1]);
        let diff_x = next.x as isize - previous.x as isize;
        let diff_y = next.y as isize - previous.y as isize;
        let (kind, rotation_degrees) = if diff_x.abs() >= 2 {
            (
                CourseArrowSpriteKind::Body,
                if diff_x > 0 { 90.0 } else { -90.0 },
            )
        } else if diff_y.abs() >= 2 {
            (
                CourseArrowSpriteKind::Body,
                if diff_y > 0 { 180.0 } else { 0.0 },
            )
        } else {
            let prev_x = current.x as isize - previous.x as isize;
            let prev_y = current.y as isize - previous.y as isize;
            let connects_north = prev_y > 0 || current.y as isize - next.y as isize > 0;
            let connects_east = prev_x < 0 || next.x as isize - current.x as isize > 0;
            let connects_south = prev_y < 0 || next.y as isize - current.y as isize > 0;
            let connects_west = prev_x > 0 || current.x as isize - next.x as isize > 0;
            let rotation = if connects_west && connects_north {
                Some(0.0)
            } else if connects_north && connects_east {
                Some(-90.0)
            } else if connects_east && connects_south {
                Some(180.0)
            } else if connects_south && connects_west {
                Some(90.0)
            } else {
                None
            };
            let Some(rotation) = rotation else {
                continue;
            };
            (CourseArrowSpriteKind::Curved, rotation)
        };
        spawns.push(CourseArrowSpawn {
            kind,
            position: current,
            rotation_degrees,
            path_index: index,
        });
    }
    spawns.push(course_arrow_tip(
        path[path.len() - 2],
        path[path.len() - 1],
        path.len() - 1,
    ));
    spawns
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_straight_and_curved_geometry() {
        let straight = build_course_arrow_spawns(&[Pos::new(0, 0), Pos::new(1, 0), Pos::new(2, 0)]);
        assert_eq!(straight[0].kind, CourseArrowSpriteKind::Body);
        assert_eq!(straight[1].kind, CourseArrowSpriteKind::Tip);

        let curved = build_course_arrow_spawns(&[Pos::new(0, 0), Pos::new(1, 0), Pos::new(1, 1)]);
        assert_eq!(curved[0].kind, CourseArrowSpriteKind::Curved);
        assert_eq!(curved[1].kind, CourseArrowSpriteKind::Tip);
    }

    #[test]
    fn repeated_middle_tile_skips_only_that_segment() {
        let spawns = build_course_arrow_spawns(&[
            Pos::new(0, 0),
            Pos::new(1, 0),
            Pos::new(1, 0),
            Pos::new(2, 0),
            Pos::new(3, 0),
        ]);

        assert_eq!(spawns.len(), 2);
        assert_eq!(spawns[0].path_index, 3);
        assert_eq!(spawns[1].kind, CourseArrowSpriteKind::Tip);
    }
}
