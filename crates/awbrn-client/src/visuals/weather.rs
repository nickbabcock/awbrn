//! Snow and rain falling over the board.
//!
//! Each weather is a few layers, each a small image of flakes or streaks tiled
//! over the board and falling at its own speed. A layer falls by moving the
//! part of the image it repeats, a whole texel at a time, so it costs one
//! sprite however large the board, and stays on the pixel grid of the art.

use std::f32::consts::TAU;

use awbrn_bevy::world::GameMap;
use awbrn_types::Weather;
use bevy::asset::RenderAssetUsages;
use bevy::image::ImageSampler;
use bevy::prelude::*;
use wgpu_types::{Extent3d, TextureDimension, TextureFormat};

use crate::core::coords::{backdrop_world_translation, map_tile_world_size};
use crate::core::frame::AnimateSet;
use crate::core::{AppState, DrawLayer};
use crate::features::CurrentWeather;
use crate::visuals::animation::StillBoard;

/// How long a weather takes to come in or go.
const FADE_SECS: f32 = 1.5;

/// How many texels rain falls for each one it moves left.
const RAIN_SLANT: i32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Falling {
    Snow,
    Rain,
}

impl Falling {
    fn of(weather: Weather) -> Option<Self> {
        match weather {
            Weather::Clear => None,
            Weather::Snow => Some(Self::Snow),
            Weather::Rain => Some(Self::Rain),
        }
    }
}

/// One layer of what falls.
#[derive(Component, Debug, Clone, Copy)]
struct WeatherLayer {
    kind: Falling,
    /// Counted from the nearest.
    index: usize,
}

impl WeatherLayer {
    const COUNT: usize = 3;

    /// The texels after which the pattern repeats, along both axes. They
    /// differ so the layers together repeat far less often.
    fn period(self) -> i32 {
        [128, 112, 96][self.index]
    }

    fn alpha(self) -> f32 {
        [0.9, 0.75, 0.6][self.index]
    }

    /// The part of the pattern shown at the board's top left once its clock
    /// reads `millis`.
    fn source(self, millis: u128) -> Rect {
        let period = self.period();
        let step_millis = match self.kind {
            Falling::Snow => [50, 70, 95],
            Falling::Rain => [13, 16, 20],
        }[self.index];
        // Both paths close after a period of steps.
        let step = (millis / step_millis % period as u128) as i32;
        let fallen = match self.kind {
            // Along the slant the streaks are drawn at.
            Falling::Rain => IVec2::new(-step, RAIN_SLANT * step),
            Falling::Snow => {
                let sway = (step as f32 / period as f32 * 2.0 * TAU).sin();
                IVec2::new((5.0 * sway).round() as i32, step)
            }
        };
        let min = (-fallen).rem_euclid(IVec2::splat(period)).as_vec2();
        Rect::from_corners(min, min + period as f32)
    }

    /// Two periods of the pattern a side, so that a period can be read from
    /// any texel of the first.
    fn pattern(self) -> Image {
        // Snow falls slower than rain, so it takes more flakes to fill the air.
        let cells = if self.kind == Falling::Rain { 4 } else { 6 };
        let period = self.period();
        let side = 2 * period;
        let mut texels = vec![0; (side * side * 4) as usize];
        let mut put = |x: i32, y: i32, color: [u8; 4]| {
            for corner in [(0, 0), (period, 0), (0, period), (period, period)] {
                let x = x.rem_euclid(period) + corner.0;
                let y = y.rem_euclid(period) + corner.1;
                let at = ((y * side + x) * 4) as usize;
                texels[at..at + 4].copy_from_slice(&color);
            }
        };
        let mut seed = self.index as u32;
        let mut random = |below: i32| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 16) as i32 % below
        };
        // One flake or streak in each cell, so none bunch up.
        let cell = period / cells;
        for index in 0..cells * cells {
            let x = index % cells * cell + random(cell);
            let y = index / cells * cell + random(cell);
            if self.kind == Falling::Rain {
                for i in 0..6 + random(5) {
                    put(x - i / RAIN_SLANT, y + i, [205, 225, 255, 180]);
                }
                continue;
            }
            let size = 3 - self.index as i32;
            // Shaded below, to show on snow-covered ground.
            for i in 0..size {
                put(x + i, y + size, [96, 128, 200, 220]);
            }
            for i in 0..size * size {
                put(x + i % size, y + i / size, [255; 4]);
            }
        }
        let mut image = Image::new(
            Extent3d {
                width: side as u32,
                height: side as u32,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            texels,
            TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::default(),
        );
        image.sampler = ImageSampler::nearest();
        image
    }
}

/// Bring the current weather's layers in and take any other's out, and move
/// them all on. On a still board nothing falls: the ground shows the weather.
fn fall(
    mut commands: Commands,
    time: Res<Time>,
    weather: Res<CurrentWeather>,
    still_board: Res<StillBoard>,
    game_map: Res<GameMap>,
    mut images: ResMut<Assets<Image>>,
    mut layers: Query<(Entity, &WeatherLayer, &mut Sprite)>,
) {
    let still = still_board.0;
    let kind = Falling::of(weather.weather()).filter(|_| !still);
    let millis = time.elapsed().as_millis();
    let mut is_present = false;
    for (entity, layer, mut sprite) in &mut layers {
        let wanted = Some(layer.kind) == kind;
        is_present |= wanted;
        let fade = layer.alpha() * time.delta_secs() / FADE_SECS;
        let alpha = sprite.color.alpha() + if wanted { fade } else { -fade };
        if still || alpha <= 0.0 && !wanted {
            commands.entity(entity).despawn();
            continue;
        }
        let color = Color::WHITE.with_alpha(alpha.min(layer.alpha()));
        let source = Some(layer.source(millis));
        if sprite.color != color || sprite.rect != source {
            sprite.color = color;
            sprite.rect = source;
        }
    }
    let Some(kind) = kind.filter(|_| !is_present) else {
        return;
    };
    for index in 0..WeatherLayer::COUNT {
        let layer = WeatherLayer { kind, index };
        commands.spawn((
            layer,
            Sprite {
                image: images.add(layer.pattern()),
                rect: Some(layer.source(millis)),
                color: Color::WHITE.with_alpha(0.0),
                custom_size: Some(map_tile_world_size(&game_map)),
                image_mode: SpriteImageMode::Tiled {
                    tile_x: true,
                    tile_y: true,
                    stretch_value: 1.0,
                },
                ..default()
            },
            Transform::from_translation(backdrop_world_translation(
                f32::from(DrawLayer::WEATHER) - 0.1 * index as f32,
            )),
            // Each board brings in its own.
            DespawnOnExit(AppState::InGame),
        ));
    }
}

#[derive(Debug)]
pub(crate) struct WeatherVisualsPlugin;

impl Plugin for WeatherVisualsPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            fall.in_set(AnimateSet::Weather)
                .run_if(in_state(AppState::InGame)),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_map::{AwbrnMap, Dimensions};
    use awbrn_types::GraphicalTerrain;
    use std::time::Duration;

    fn every_layer() -> impl Iterator<Item = WeatherLayer> {
        [Falling::Snow, Falling::Rain].into_iter().flat_map(|kind| {
            (0..WeatherLayer::COUNT).map(move |index| WeatherLayer { kind, index })
        })
    }

    /// Every step, the one that starts the path over among them, moves a
    /// layer down by the same whole texels.
    #[test]
    fn a_layer_falls_evenly_and_loops_without_a_jump() {
        for layer in every_layer() {
            let period = layer.period();
            let mut corners: Vec<_> = (0..30_000).map(|millis| layer.source(millis).min).collect();
            corners.dedup();
            assert!(corners.len() > 2 * period as usize);
            for pair in corners.windows(2) {
                assert_eq!(pair[0], pair[0].round());
                let moved = (pair[0] - pair[1]).as_ivec2();
                let down = moved.y.rem_euclid(period);
                let right = (moved.x + period / 2).rem_euclid(period) - period / 2;
                match layer.kind {
                    Falling::Rain => assert_eq!((right, down), (-1, RAIN_SLANT)),
                    Falling::Snow => assert!(down == 1 && right.abs() <= 1, "{right}, {down}"),
                }
            }
        }
    }

    /// So a layer shows no seam, wherever its image is read from.
    #[test]
    fn a_pattern_repeats_after_its_period() {
        for layer in every_layer() {
            let (image, period) = (layer.pattern(), layer.period() as u32);
            let at = |x, y| image.get_color_at(x, y).unwrap();
            let mut is_blank = true;
            for (x, y) in (0..period).flat_map(|y| (0..period).map(move |x| (x, y))) {
                is_blank &= at(x, y).alpha() == 0.0;
                assert_eq!(at(x, y), at(x + period, y));
                assert_eq!(at(x, y), at(x, y + period));
            }
            assert!(!is_blank);
        }
    }

    #[test]
    fn weather_fades_in_and_out_and_is_left_out_on_a_still_board() {
        let mut app = App::new();
        let mut game_map = GameMap::default();
        game_map.set(AwbrnMap::new(
            Dimensions::new(3, 2),
            GraphicalTerrain::Plain,
        ));
        app.insert_resource(game_map)
            .init_resource::<Time>()
            .init_resource::<CurrentWeather>()
            .init_resource::<StillBoard>()
            .init_resource::<Assets<Image>>()
            .add_systems(Update, fall);
        let set = |app: &mut App, weather| {
            app.world_mut()
                .resource_mut::<CurrentWeather>()
                .set(weather);
        };
        // The nearest layer of each weather after `secs`, with its alpha in
        // percent.
        let after = |app: &mut App, secs: f32| -> Vec<(Falling, i32)> {
            let mut time = app.world_mut().resource_mut::<Time>();
            time.advance_by(Duration::from_secs_f32(secs));
            app.update();
            let mut layers = app.world_mut().query::<(&WeatherLayer, &Sprite)>();
            (layers.iter(app.world()))
                .filter(|(layer, _)| layer.index == 0)
                .map(|(layer, sprite)| {
                    assert_eq!(sprite.custom_size, Some(Vec2::new(48.0, 32.0)));
                    let percent = (sprite.color.alpha() * 100.0).round();
                    (layer.kind, percent as i32)
                })
                .collect()
        };
        use Falling::{Rain, Snow};
        assert_eq!(after(&mut app, 1.0), []);

        set(&mut app, Weather::Snow);
        assert_eq!(after(&mut app, 1.0), [(Snow, 0)]);
        assert_eq!(after(&mut app, FADE_SECS / 2.0), [(Snow, 45)]);
        assert_eq!(after(&mut app, FADE_SECS), [(Snow, 90)]);

        set(&mut app, Weather::Rain);
        assert_eq!(after(&mut app, 0.0), [(Snow, 90), (Rain, 0)]);
        assert_eq!(after(&mut app, FADE_SECS / 2.0), [(Snow, 45), (Rain, 45)]);
        assert_eq!(after(&mut app, FADE_SECS), [(Rain, 90)]);

        app.insert_resource(StillBoard(true));
        assert_eq!(after(&mut app, 0.0), []);
    }
}
