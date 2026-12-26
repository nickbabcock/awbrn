use crate::core::coords::TILE_SIZE;
use crate::core::{DrawLayer, VisualFootprint};
use awbrn_map::Pos;
use bevy::prelude::*;

pub(crate) const COURSE_ARROW_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: 16.0,
    height: 16.0,
    z_index: DrawLayer::COURSE_ARROW,
};

/// The line a route is drawn in, and the ink on both sides of it, which keeps
/// it apart from snow and a gray road alike.
const ROUTE_LINE_COLOR: Color = Color::WHITE;
const ROUTE_INK_COLOR: Color = Color::srgb(0.075, 0.067, 0.094);

/// The line of a route the unit cannot take.
const REFUSED_LINE_COLOR: Color = Color::srgb(0.56, 0.545, 0.596);

/// How wide the line and its ink are, in texels.
const ROUTE_LINE_WIDTH: f32 = 2.0;
const ROUTE_INK_WIDTH: f32 = 4.0;

/// How a course is drawn: the depths of its line and ink, and the line's
/// color. The ink of one piece never lies over the line of another.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct CourseArrowLook {
    line: Color,
    line_z: f32,
    ink_z: f32,
}

impl CourseArrowLook {
    /// A route being proposed lies on the ground, under the units it passes
    /// and the one it may end on, so it never hides who stands in the way. It
    /// sits a little over the walked depths, so the two never share one in the
    /// frame the walk takes over from the proposal.
    pub(crate) const PROPOSED: Self = Self {
        line: ROUTE_LINE_COLOR,
        line_z: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.75,
        ink_z: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.4,
    };

    /// A route the unit cannot take: the same line, gone gray.
    pub(crate) const REFUSED: Self = Self {
        line: REFUSED_LINE_COLOR,
        ..Self::PROPOSED
    };

    /// A route being walked lies under every unit, so the walker is never
    /// under its own route: it covers the line as it goes, and the pieces it
    /// has passed are gone.
    pub(crate) const WALKED: Self = Self {
        line: ROUTE_LINE_COLOR,
        line_z: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.6,
        ink_z: DrawLayer::MOVE_RANGE_OVERLAY as f32 + 0.3,
    };
}

/// The rectangles that draw one piece of a course.
///
/// `center` is the middle of the piece's tile; its depth is ignored for
/// `look`'s. The rectangles of one color never overlap, so a fading route
/// fades evenly.
pub(crate) fn course_arrow_piece(
    spawn: &CourseArrowSpawn,
    center: Vec3,
    look: CourseArrowLook,
) -> Vec<(Sprite, Transform)> {
    let rotation = Quat::from_rotation_z(spawn.rotation_degrees.to_radians());
    let half = TILE_SIZE * 0.5;
    let mut pieces = Vec::with_capacity(4);
    for (color, width, z) in [
        (look.line, ROUTE_LINE_WIDTH, look.line_z),
        (ROUTE_INK_COLOR, ROUTE_INK_WIDTH, look.ink_z),
    ] {
        let side = width * 0.5;
        // As a rectangle's corners about the tile's middle, y up, for a route
        // that comes in from the top.
        let rects = match spawn.kind {
            CourseArrowSpriteKind::Body => {
                vec![Rect::new(-side, -half, side, half)]
            }
            CourseArrowSpriteKind::Curved => vec![
                Rect::new(-side, side, side, half),
                Rect::new(-half, -side, side, side),
            ],
            // The end of a route is a square on the tile it leads to.
            CourseArrowSpriteKind::Tip => {
                let end = side + 2.0;
                vec![
                    Rect::new(-side, end, side, half),
                    Rect::new(-end, -end, end, end),
                ]
            }
        };
        pieces.extend(rects.into_iter().map(|rect| {
            let at = center.truncate() + (rotation * rect.center().extend(0.0)).truncate();
            (
                Sprite::from_color(color, rect.size()),
                Transform::from_translation(at.extend(z)).with_rotation(rotation),
            )
        }));
    }
    pieces
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CourseArrowSpriteKind {
    Body,
    Curved,
    Tip,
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
