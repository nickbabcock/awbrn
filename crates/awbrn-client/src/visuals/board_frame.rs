//! The board's frame: a line around the map's tiles.
//!
//! The engine draws the whole frame, in the world, under everything else on
//! the board, so the sprites that overhang the first tile row, a city's roof,
//! a factory's smoke, stand over it as they stand over the dark row it
//! crosses, rather than the line cutting across them. It moves with the
//! camera, every renderer draws it alike, and the camera leaves room for it
//! around the whole map (see `ZoomLimits`), as the page does around the
//! board's box (`tableLayout`).
//!
//! It is four opaque sides, one along each edge of the tiles. Each reaches a
//! step of the grid in under the map's backdrop, which is opaque too and
//! drawn over it, so no seam opens between them; without the backdrop, as
//! while its sheet is missing, the board shows a line around nothing rather
//! than a slab. It is drawn only once the backdrop is there to cover it, its
//! image loaded.
//!
//! The line is [`FRAME_LINE_PX`] logical pixels rounded up to whole device
//! pixels ([`frame_line`]). Its outer edge lands on a whole device pixel, or on
//! a whole texel while the board is drawn resampled (see [`Prescale`]), so it
//! is filtered as the terrain is; its inner edge is the backdrop's.

use awbrn_bevy::world::GameMap;
use bevy::prelude::*;
use bevy::sprite::SpriteAlphaMode;

use crate::core::coords::map_tiles_world_rect;
use crate::core::view::{Prescale, ViewTransform, Viewport};
use crate::core::{AppState, DrawLayer, SpriteUpdate, run_sprite_update};
use crate::features::whole_map::WholeMapOutline;
use crate::visuals::map::{MapBackdrop, sync_map_backdrop};
use tracing::warn;

/// One side of the frame.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoardFrame {
    Top,
    Bottom,
    Left,
    Right,
}

impl BoardFrame {
    const ALL: [Self; 4] = [Self::Top, Self::Bottom, Self::Left, Self::Right];

    fn index(self) -> usize {
        self as usize
    }
}

/// The frame's line, in logical pixels: the page's `BOARD_LINE_PX`.
pub const FRAME_LINE_PX: f32 = 2.0;

/// The page's `ink700`, which it frames a board with.
const FRAME_COLOR: Color = Color::srgb_u8(0x28, 0x3d, 0x78);

/// How far past a whole number of device pixels a line may fall and still be
/// taken as that many.
const LINE_SLOP: f32 = 1e-3;

/// The frame's line at `ratio` device pixels per logical pixel, in logical
/// pixels: [`FRAME_LINE_PX`] rounded up to whole device pixels. The page
/// rounds it alike (`frameLine`), and both leave this much room around the
/// map on every side.
pub fn frame_line(ratio: f32) -> f32 {
    let ratio = if ratio.is_finite() && ratio > 0.0 {
        ratio
    } else {
        1.0
    };
    frame_line_device(ratio) / ratio
}

/// [`frame_line`] in device pixels.
fn frame_line_device(ratio: f32) -> f32 {
    (FRAME_LINE_PX * ratio - LINE_SLOP).ceil().max(1.0)
}

#[derive(Debug)]
pub(crate) struct BoardFramePlugin;

impl Plugin for BoardFramePlugin {
    fn build(&self, app: &mut App) {
        // Once the frame's view is settled, in time for Bevy to draw the
        // frame as the draw list does, and after the backdrop it waits on is
        // laid down.
        run_sprite_update(app)
            .init_resource::<Prescale>()
            .add_systems(
                SpriteUpdate,
                place_board_frame
                    .after(sync_map_backdrop)
                    .run_if(in_state(AppState::InGame).and_then(resource_exists::<GameMap>)),
            );
    }
}

/// The frame's four sides in world space, y up, around the tiles `map`, in
/// [`BoardFrame`] order, or `None` when there is nothing to frame.
///
/// Each side's outer edge is a line past the device pixel the backdrop's
/// edge is drawn up to (the nearest one: a pixel is drawn when its center is
/// covered), or past the texel it falls on while the board is drawn
/// resampled. Its inner edge is a step of that grid in under the backdrop.
/// The top and bottom run the whole way across, corners included; the left
/// and right run between them.
fn frame_sides(
    map: Rect,
    view: &ViewTransform,
    viewport: &Viewport,
    prescale: Prescale,
) -> Option<[Rect; 4]> {
    let device = view.scale * viewport.scale_factor;
    if map.is_empty() || !device.is_finite() || device <= 0.0 {
        return None;
    }
    let line_device = frame_line_device(viewport.scale_factor);
    // World units per step of the grid, and steps across the line: never
    // wider than the room the camera leaves for it, nor under a step.
    let (step, line) = match prescale.target(view, viewport) {
        Some(_) => {
            let texels = prescale.0 as f32;
            (
                1.0 / texels,
                (line_device / device * texels + LINE_SLOP).floor().max(1.0),
            )
        }
        None => (1.0 / device, line_device),
    };
    let edge_min = map.min.map(|x| (x / step).round());
    let edge_max = map.max.map(|x| (x / step).round());
    // A map too small to hold a step under each side has nothing to frame.
    if (edge_max - edge_min).min_element() < 2.0 {
        return None;
    }
    let outer = Rect {
        min: (edge_min - line) * step,
        max: (edge_max + line) * step,
    };
    let inner = Rect {
        min: (edge_min + 1.0) * step,
        max: (edge_max - 1.0) * step,
    };
    Some([
        Rect::new(outer.min.x, inner.max.y, outer.max.x, outer.max.y),
        Rect::new(outer.min.x, outer.min.y, outer.max.x, inner.min.y),
        Rect::new(outer.min.x, inner.min.y, inner.min.x, inner.max.y),
        Rect::new(inner.max.x, inner.min.y, outer.max.x, inner.max.y),
    ])
}

/// The map's backdrop, neither a side of the frame nor the whole map's
/// outline.
type TheBackdrop = (
    With<MapBackdrop>,
    Without<BoardFrame>,
    Without<WholeMapOutline>,
);

/// Size and place the frame around the board on screen, for the camera's
/// scale this frame, spawning its sides with the first board. It is hidden
/// until the backdrop that covers it is drawn.
#[allow(clippy::too_many_arguments)]
fn place_board_frame(
    mut commands: Commands,
    game_map: Res<GameMap>,
    view: Res<ViewTransform>,
    viewport: Res<Viewport>,
    prescale: Res<Prescale>,
    images: Res<Assets<Image>>,
    backdrops: Query<&Sprite, TheBackdrop>,
    mut sides: Query<
        (&BoardFrame, &mut Sprite, &mut Transform, &mut Visibility),
        Without<WholeMapOutline>,
    >,
) {
    let covered = backdrops
        .iter()
        .any(|backdrop| images.contains(&backdrop.image));
    let wanted = covered
        .then(|| frame_sides(map_tiles_world_rect(&game_map), &view, &viewport, *prescale))
        .flatten();
    match sides.iter().len() {
        0 => {
            for side in BoardFrame::ALL {
                let rect = wanted.map(|rects| rects[side.index()]);
                // Opaque, as the backdrop over it is: a renderer draws every
                // opaque sprite first, in the order of its depth, and a
                // transparent one after them all, which would put the frame
                // over the backdrop.
                let sprite = Sprite {
                    custom_size: rect.map(|rect| rect.size()),
                    alpha_mode: SpriteAlphaMode::Opaque,
                    ..Sprite::from_color(FRAME_COLOR, Vec2::ZERO)
                };
                commands.spawn((
                    side,
                    sprite,
                    Transform::from_translation(side_translation(rect)),
                    if rect.is_some() {
                        Visibility::Inherited
                    } else {
                        Visibility::Hidden
                    },
                    // Gone with the backdrop it frames when no board
                    // follows; the next board spawns it again.
                    DespawnOnEnter(AppState::Menu),
                ));
            }
            return;
        }
        4 => {}
        count => {
            // Only this system spawns them, all four at once.
            warn!("{count} board frame sides, not 4");
            return;
        }
    }
    for (side, mut sprite, mut transform, mut visibility) in &mut sides {
        let Some(rect) = wanted.map(|rects| rects[side.index()]) else {
            visibility.set_if_neq(Visibility::Hidden);
            continue;
        };
        let size = Some(rect.size());
        if sprite.custom_size != size {
            sprite.custom_size = size;
        }
        let translation = side_translation(Some(rect));
        if transform.translation != translation {
            transform.translation = translation;
        }
        visibility.set_if_neq(Visibility::Inherited);
    }
}

fn side_translation(rect: Option<Rect>) -> Vec3 {
    rect.map_or(Vec2::ZERO, |rect| rect.center())
        .extend(f32::from(DrawLayer::FRAME))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::coords::backdrop_world_translation;
    use awbrn_map::{AwbrnMap, Dimensions};
    use awbrn_types::GraphicalTerrain;

    fn viewport(ratio: f32) -> Viewport {
        Viewport {
            size: Vec2::new(800.0, 600.0),
            scale_factor: ratio,
        }
    }

    fn device_px(x: f32, view: &ViewTransform, viewport: &Viewport) -> f32 {
        x * view.scale * viewport.scale_factor
    }

    /// A board of `width` by `height` plains at scale 2 and a ratio of 1,
    /// without a backdrop yet.
    fn frame_app(width: u8, height: u8) -> App {
        let mut app = App::new();
        let mut game_map = GameMap::default();
        game_map.set(AwbrnMap::new(
            Dimensions::new(width, height),
            GraphicalTerrain::Plain,
        ));
        app.add_plugins((
            MinimalPlugins,
            bevy::state::app::StatesPlugin,
            BoardFramePlugin,
        ))
        .init_state::<AppState>()
        .insert_state(AppState::InGame)
        .init_resource::<Assets<Image>>()
        .insert_resource(game_map)
        .insert_resource(ViewTransform {
            center: Vec2::ZERO,
            scale: 2.0,
        })
        .insert_resource(viewport(1.0));
        app
    }

    /// Lay the backdrop down, its image loaded.
    fn lay_backdrop(app: &mut App) -> Entity {
        let image = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        app.world_mut()
            .spawn((MapBackdrop, Sprite::from_image(image)))
            .id()
    }

    fn placed(app: &mut App) -> Vec<(BoardFrame, Sprite, Transform, Visibility)> {
        let mut sides = app
            .world_mut()
            .query::<(&BoardFrame, &Sprite, &Transform, &Visibility)>();
        let mut placed: Vec<_> = sides
            .iter(app.world())
            .map(|(side, sprite, transform, visibility)| {
                (*side, sprite.clone(), *transform, *visibility)
            })
            .collect();
        placed.sort_by_key(|(side, ..)| side.index());
        placed
    }

    fn rect_of(sprite: &Sprite, transform: &Transform) -> Rect {
        Rect::from_center_size(
            transform.translation.truncate(),
            sprite.custom_size.unwrap(),
        )
    }

    /// The line in whole device pixels at each ratio, from the table the
    /// page's `frameLine` is held to as well (`table_layout.test.ts`): a
    /// device pixel apart, the page would box the map a step smaller or
    /// larger than the engine fits it.
    #[test]
    fn the_line_is_two_logical_pixels_in_whole_device_pixels() {
        let table: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../web/test/fixtures/frame_line.json"
        ))
        .unwrap();
        let lines = table["lines"].as_array().unwrap();
        assert!(lines.len() > 10);
        for line in lines {
            let ratio = line["ratio"].as_f64().unwrap() as f32;
            let device = line["device"].as_f64().unwrap() as f32;
            assert!((frame_line(ratio) * ratio - device).abs() < 1e-4, "{ratio}");
        }
        assert_eq!(frame_line(f32::NAN), 2.0);
    }

    /// The frame lies under the backdrop, which in turn lies under every
    /// sprite on the board: the first row's tall terrain, a city's roof or
    /// a factory's smoke past its tile, stands over the line rather than the
    /// line crossing it.
    #[test]
    fn the_frame_lies_under_the_board() {
        let mut app = frame_app(10, 6);
        lay_backdrop(&mut app);
        app.update();
        let sides = placed(&mut app);
        assert_eq!(sides.len(), 4);
        for (side, sprite, transform, visibility) in sides {
            assert_eq!(visibility, Visibility::Inherited, "{side:?}");
            // Drawn with the opaque sprites, the backdrop among them: Pixi
            // draws every transparent sprite after every opaque one, so a
            // transparent side would cover the backdrop under it.
            assert!(matches!(sprite.alpha_mode, SpriteAlphaMode::Opaque));
            let z = transform.translation.z;
            for layer in [
                DrawLayer::BACKDROP,
                DrawLayer::FOG_OVERLAY,
                DrawLayer::TERRAIN,
                DrawLayer::UNIT,
            ] {
                assert!(z < f32::from(layer), "{z} not under layer {layer}");
            }
            assert!(z < backdrop_world_translation(f32::from(DrawLayer::BACKDROP)).z);
        }
    }

    /// Without the backdrop drawn over it, or before its image loads, the
    /// frame is not drawn.
    #[test]
    fn the_frame_waits_for_its_backdrop() {
        let mut app = frame_app(10, 6);
        app.update();
        let hidden = |app: &mut App| {
            placed(app)
                .iter()
                .all(|(_, _, _, visibility)| *visibility == Visibility::Hidden)
        };
        assert_eq!(placed(&mut app).len(), 4);
        assert!(hidden(&mut app), "no backdrop");

        let backdrop = app.world_mut().spawn((MapBackdrop, Sprite::default())).id();
        let loading = Handle::<Image>::Uuid(bevy::asset::uuid::Uuid::from_u128(7), default());
        app.world_mut().get_mut::<Sprite>(backdrop).unwrap().image = loading;
        app.update();
        assert!(hidden(&mut app), "its image loading");

        app.world_mut().despawn(backdrop);
        lay_backdrop(&mut app);
        app.update();
        assert!(!hidden(&mut app));
        // A second update spawns no more sides.
        app.update();
        assert_eq!(placed(&mut app).len(), 4);
    }

    /// A line around the tiles, two device pixels wide at a ratio of 1 and
    /// scale 2, one world unit: each side reaches one more under the tiles.
    #[test]
    fn the_frame_goes_a_line_around_the_tiles() {
        let mut app = frame_app(10, 6);
        lay_backdrop(&mut app);
        app.update();
        let tiles = Rect::from_center_size(Vec2::new(0.0, -8.0), Vec2::new(160.0, 96.0));
        let outer = Rect {
            min: tiles.min - Vec2::ONE,
            max: tiles.max + Vec2::ONE,
        };
        let inner = Rect {
            min: tiles.min + Vec2::splat(0.5),
            max: tiles.max - Vec2::splat(0.5),
        };
        let sides: Vec<Rect> = placed(&mut app)
            .iter()
            .map(|(_, sprite, transform, _)| rect_of(sprite, transform))
            .collect();
        assert_eq!(
            sides,
            [
                Rect::new(outer.min.x, inner.max.y, outer.max.x, outer.max.y),
                Rect::new(outer.min.x, outer.min.y, outer.max.x, inner.min.y),
                Rect::new(outer.min.x, inner.min.y, inner.min.x, inner.max.y),
                Rect::new(inner.max.x, inner.min.y, outer.max.x, inner.max.y),
            ]
        );
    }

    /// At fractional ratios, each side lies on whole device pixels, shows
    /// the line's whole device pixels past the tiles' drawn edge, and
    /// reaches a device pixel in under them; the top and bottom take the
    /// corners.
    #[test]
    fn the_four_sides_lie_on_whole_device_pixels() {
        let map = Rect::new(-168.0, -104.0, 168.0, 88.0);
        for (ratio, scale) in [
            (1.25, 0.91),
            (1.25, 1.6),
            (1.5, 2.0),
            (1.75, 1.13),
            (1.0, 1.37),
        ] {
            let view = ViewTransform {
                center: Vec2::ZERO,
                scale,
            };
            let viewport = viewport(ratio);
            let line = frame_line(ratio) * ratio;
            let [top, bottom, left, right] =
                frame_sides(map, &view, &viewport, Prescale(0)).unwrap();
            let px = |x: f32| device_px(x, &view, &viewport);
            for rect in [top, bottom, left, right] {
                for x in [rect.min.x, rect.min.y, rect.max.x, rect.max.y] {
                    assert!((px(x) - px(x).round()).abs() < 1e-3, "{x} at {ratio}");
                }
            }
            let edge = |x: f32| px(x).round();
            let close = |a: f32, b: f32| (a - b).abs() < 1e-3;
            // Past the tiles: the line.
            assert!(
                close(px(top.max.y) - edge(map.max.y), line),
                "top at {ratio}"
            );
            assert!(
                close(edge(map.min.y) - px(bottom.min.y), line),
                "bottom at {ratio}"
            );
            assert!(
                close(edge(map.min.x) - px(left.min.x), line),
                "left at {ratio}"
            );
            assert!(
                close(px(right.max.x) - edge(map.max.x), line),
                "right at {ratio}"
            );
            // Under the tiles: a device pixel.
            assert!(
                close(edge(map.max.y) - px(top.min.y), 1.0),
                "top at {ratio}"
            );
            assert!(
                close(px(bottom.max.y) - edge(map.min.y), 1.0),
                "bottom at {ratio}"
            );
            assert!(
                close(px(left.max.x) - edge(map.min.x), 1.0),
                "left at {ratio}"
            );
            assert!(
                close(edge(map.max.x) - px(right.min.x), 1.0),
                "right at {ratio}"
            );
            // The corners: the top and bottom run the whole way across, and
            // the sides meet them.
            assert_eq!((top.min.x, top.max.x), (left.min.x, right.max.x));
            assert_eq!((bottom.min.x, bottom.max.x), (left.min.x, right.max.x));
            assert_eq!((left.min.y, left.max.y), (bottom.max.y, top.min.y));
            assert_eq!((right.min.y, right.max.y), (bottom.max.y, top.min.y));
        }
    }

    #[test]
    fn a_resampled_board_puts_whole_texels_under_the_frame() {
        let map = Rect::new(-168.0, -104.0, 168.0, 88.0);
        let view = ViewTransform {
            center: Vec2::ZERO,
            scale: 2.0,
        };
        // 2.5 device pixels a world unit: the line's three device pixels
        // take one texel, the most that stays within them.
        let viewport = viewport(1.25);
        let [top, bottom, left, right] = frame_sides(map, &view, &viewport, Prescale(1)).unwrap();
        assert_eq!(top.max.y, map.max.y + 1.0);
        assert_eq!(bottom.min.y, map.min.y - 1.0);
        assert_eq!(left.min.x, map.min.x - 1.0);
        assert_eq!(right.max.x, map.max.x + 1.0);
        assert_eq!(top.min.y, map.max.y - 1.0);
    }
}
