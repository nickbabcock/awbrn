//! Fog of war: each fogged tile's terrain sprite is tinted, and a black veil
//! darkens the ground under it, which shows where the sprite is clear.
//!
//! The sprite is tinted rather than covered so a tall one (a city, a
//! mountain) at the fog's edge is shaded whole by its own tile, not split
//! where it reaches over the row above.

use awbrn_map::{Dimensions, Pos};
use bevy::prelude::*;

use crate::core::{
    AppState, DrawLayer, GameMode, SpriteUpdate, VisualFootprint, run_sprite_update,
};
use crate::features::visibility::ViewerVisibility;
use crate::projection::ClientProjectionSet;
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::{GameMap, TerrainTile};
use awbrn_content::{FOG_OVERLAY_ALPHA, FOG_TINT_LINEAR};

#[derive(Component, Debug)]
pub struct FogOverlayTile;

#[derive(Component)]
struct FogTilePosition(Pos);

/// The board shape the overlay is laid out for.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FogGrid(Dimensions);

const FOG_OVERLAY_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: 16.0,
    height: 16.0,
    z_index: DrawLayer::FOG_OVERLAY,
};

/// Whether the overlay is laid out for a board of another shape.
pub(crate) fn fog_grid_stale(game_map: Res<GameMap>, grid: Option<Res<FogGrid>>) -> bool {
    grid.is_some_and(|grid| grid.0 != game_map.dimensions())
}

/// Lays the overlay out for the board's shape, every tile clear until
/// [`ViewerVisibility`] next changes.
pub(crate) fn respawn_fog_overlay_tiles(
    mut commands: Commands,
    game_map: Res<GameMap>,
    tiles: Query<Entity, With<FogOverlayTile>>,
) {
    for tile in &tiles {
        commands.entity(tile).despawn();
    }
    commands.insert_resource(FogGrid(game_map.dimensions()));
    for y in 0..game_map.height() {
        for x in 0..game_map.width() {
            let pos = Pos::new(x, y);
            let world_pos = crate::core::coords::position_to_world_translation(
                &FOG_OVERLAY_SPRITE_SIZE,
                pos,
                &game_map,
            );

            commands.spawn((
                FogOverlayTile,
                FogTilePosition(pos),
                Sprite::from_color(
                    Color::srgba(0.0, 0.0, 0.0, 0.0),
                    Vec2::new(
                        FOG_OVERLAY_SPRITE_SIZE.width,
                        FOG_OVERLAY_SPRITE_SIZE.height,
                    ),
                ),
                Transform::from_translation(world_pos),
                // Laid out afresh as each board is entered, and gone with
                // the board when none follows.
                DespawnOnEnter(AppState::Menu),
            ));
        }
    }
}

fn update_fog_overlay(
    visibility: Res<ViewerVisibility>,
    mut query: Query<(&FogTilePosition, &mut Sprite), With<FogOverlayTile>>,
) {
    for (tile_pos, mut sprite) in &mut query {
        let target_alpha = if visibility.is_fogged(tile_pos.0) {
            FOG_OVERLAY_ALPHA
        } else {
            0.0
        };
        if sprite.color.alpha() != target_alpha {
            sprite.color.set_alpha(target_alpha);
        }
    }
}

/// The tint a fogged tile's terrain sprite takes: the light the veil leaves
/// of the ground beside it.
pub const FOG_TINT: Color = Color::linear_rgb(FOG_TINT_LINEAR, FOG_TINT_LINEAR, FOG_TINT_LINEAR);

/// Tints each terrain sprite by its own tile's fog: every one when the fog
/// changes, otherwise those drawn anew, which come untinted.
fn tint_fogged_terrain(
    visibility: Res<ViewerVisibility>,
    mut terrain: Query<(&MapPosition, &mut Sprite), With<TerrainTile>>,
) {
    let all = visibility.is_changed();
    for (position, mut sprite) in &mut terrain {
        if !all && !sprite.is_changed() {
            continue;
        }
        let color = if visibility.is_fogged(position.position()) {
            FOG_TINT
        } else {
            Color::WHITE
        };
        if sprite.color != color {
            sprite.color = color;
        }
    }
}

#[derive(Debug)]
pub struct FogOverlayPlugin;

impl Plugin for FogOverlayPlugin {
    fn build(&self, app: &mut App) {
        // After the mode's bootstrap has set the board.
        run_sprite_update(app)
            // On the board built as the game is entered.
            .add_systems(
                OnEnter(AppState::InGame),
                respawn_fog_overlay_tiles.after(crate::core::board_scope::BoardEnter::Build),
            )
            .add_systems(
                Update,
                // Fogged from the board as this frame's edits left it.
                update_fog_overlay
                    .after(crate::features::input::PointerSet::Present)
                    // Short-circuited, so a board that sets its fog while
                    // loading still reads as changed once it is in game.
                    .run_if(
                        in_state(AppState::InGame)
                            .and_then(in_state(GameMode::Game).or_else(in_state(GameMode::Replay)))
                            .and_then(resource_changed::<ViewerVisibility>),
                    ),
            )
            .add_systems(
                Update,
                // After the terrain sprites are drawn anew, which come
                // untinted.
                tint_fogged_terrain
                    .after(ClientProjectionSet::SyncRender)
                    .run_if(
                        in_state(AppState::InGame)
                            .and_then(in_state(GameMode::Game).or_else(in_state(GameMode::Replay))),
                    ),
            )
            // After every Update write to the board, so several resizes in one
            // frame lay the overlay out once, and Bevy draws it that frame.
            .add_systems(
                SpriteUpdate,
                respawn_fog_overlay_tiles
                    .run_if(in_state(AppState::InGame).and_then(fog_grid_stale)),
            );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_types::GraphicalTerrain;
    use bevy::ecs::system::RunSystemOnce;

    fn fog_overlay_test_app() -> App {
        let mut app = App::new();
        app.init_resource::<GameMap>();
        app.init_resource::<ViewerVisibility>();
        app
    }

    fn fog_everything(app: &mut App, width: u8, height: u8) {
        app.world_mut()
            .resource_mut::<ViewerVisibility>()
            .reset(true, Dimensions::new(width, height));
    }

    #[test]
    fn spawn_creates_correct_number_of_overlay_entities() {
        let mut app = fog_overlay_test_app();
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                Dimensions::new(3, 2),
                GraphicalTerrain::Plain,
            ));

        app.world_mut()
            .run_system_once(respawn_fog_overlay_tiles)
            .unwrap();

        let count = app
            .world_mut()
            .query_filtered::<Entity, With<FogOverlayTile>>()
            .iter(app.world())
            .count();
        assert_eq!(count, 6);
    }

    #[test]
    fn fog_active_with_hidden_map_sets_overlay_alpha() {
        let mut app = fog_overlay_test_app();
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                Dimensions::new(2, 2),
                GraphicalTerrain::Plain,
            ));
        fog_everything(&mut app, 2, 2);

        app.world_mut()
            .run_system_once(respawn_fog_overlay_tiles)
            .unwrap();
        app.world_mut().run_system_once(update_fog_overlay).unwrap();

        let mut query = app
            .world_mut()
            .query_filtered::<&Sprite, With<FogOverlayTile>>();
        for sprite in query.iter(app.world()) {
            assert!(
                (sprite.color.alpha() - FOG_OVERLAY_ALPHA).abs() < f32::EPSILON,
                "fogged tile overlay alpha should be {}",
                FOG_OVERLAY_ALPHA
            );
        }
    }

    #[test]
    fn fog_inactive_sets_overlay_alpha_zero() {
        let mut app = fog_overlay_test_app();
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                Dimensions::new(2, 2),
                GraphicalTerrain::Plain,
            ));

        app.world_mut()
            .run_system_once(respawn_fog_overlay_tiles)
            .unwrap();
        app.world_mut().run_system_once(update_fog_overlay).unwrap();

        let mut query = app
            .world_mut()
            .query_filtered::<&Sprite, With<FogOverlayTile>>();
        for sprite in query.iter(app.world()) {
            assert!(
                sprite.color.alpha().abs() < f32::EPSILON,
                "inactive fog overlay alpha should be 0"
            );
        }
    }

    #[test]
    fn revealed_tiles_get_alpha_zero() {
        let mut app = fog_overlay_test_app();
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                Dimensions::new(2, 1),
                GraphicalTerrain::Plain,
            ));
        fog_everything(&mut app, 2, 1);
        app.world_mut()
            .resource_mut::<ViewerVisibility>()
            .set_tile_visible(Pos::new(0, 0));

        app.world_mut()
            .run_system_once(respawn_fog_overlay_tiles)
            .unwrap();
        app.world_mut().run_system_once(update_fog_overlay).unwrap();

        let mut query = app
            .world_mut()
            .query_filtered::<(&FogTilePosition, &Sprite), With<FogOverlayTile>>();
        for (tile_pos, sprite) in query.iter(app.world()) {
            if tile_pos.0 == Pos::new(0, 0) {
                assert!(
                    sprite.color.alpha().abs() < f32::EPSILON,
                    "revealed tile should have alpha 0"
                );
            } else {
                assert!(
                    (sprite.color.alpha() - FOG_OVERLAY_ALPHA).abs() < f32::EPSILON,
                    "hidden tile should have alpha {}",
                    FOG_OVERLAY_ALPHA
                );
            }
        }
    }

    /// A terrain sprite takes its own tile's fog as the fog comes and goes,
    /// and again when it is drawn anew under fog, as weather or a capture
    /// draws it.
    #[test]
    fn a_terrain_sprite_follows_its_own_tiles_fog() {
        let mut app = fog_overlay_test_app();
        app.add_systems(Update, tint_fogged_terrain);
        let tile = |app: &mut App, x| {
            app.world_mut()
                .spawn((
                    MapPosition(Pos::new(x, 0)),
                    TerrainTile {
                        terrain: GraphicalTerrain::Plain,
                    },
                    Sprite::default(),
                ))
                .id()
        };
        let (seen, fogged) = (tile(&mut app, 0), tile(&mut app, 1));
        let colors = |app: &App| {
            [seen, fogged].map(|entity| app.world().get::<Sprite>(entity).unwrap().color)
        };

        fog_everything(&mut app, 2, 1);
        app.world_mut()
            .resource_mut::<ViewerVisibility>()
            .set_tile_visible(Pos::new(0, 0));
        app.update();
        assert_eq!(colors(&app), [Color::WHITE, FOG_TINT]);

        app.world_mut()
            .resource_mut::<ViewerVisibility>()
            .set_tile_visible(Pos::new(1, 0));
        app.update();
        assert_eq!(colors(&app), [Color::WHITE; 2], "cleared");

        fog_everything(&mut app, 2, 1);
        app.update();
        assert_eq!(colors(&app), [FOG_TINT; 2], "fogged again");

        app.world_mut().entity_mut(fogged).insert(Sprite::default());
        app.update();
        assert_eq!(colors(&app), [FOG_TINT; 2], "redrawn under fog");
    }
}
