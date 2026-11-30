use crate::core::AppState;
use crate::core::coords::{backdrop_world_translation, map_tile_world_size};
use crate::features::weather::CurrentWeather;
use crate::projection::{ClientProjectionSet, ProjectedTerrainRenderState};
use crate::render::animation::TerrainAnimation;
use crate::scene::{RenderLayer, SceneAtlas, SceneSprite, SceneTiled};
use awbrn_bevy::world::GameMap;
use awbrn_types::GraphicalTerrain;
use bevy::prelude::*;
use std::time::Duration;

#[derive(Component, Debug)]
pub struct MapBackdrop;

#[derive(Component)]
pub(crate) struct AnimatedTerrain;

/// The bottom tile of the weather's plain sprite, as a frame and the part of
/// it repeated.
fn backdrop_tile(weather: awbrn_types::Weather) -> (usize, Rect) {
    let index = awbrn_content::spritesheet_index(weather, GraphicalTerrain::Plain).index();
    let cell = awbrn_content::terrain_sprite_rect(index);
    let tile = awbrn_content::plain_backdrop_rect(weather);
    let min = Vec2::new((tile.x - cell.x) as f32, (tile.y - cell.y) as f32);
    let size = Vec2::new(tile.width as f32, tile.height as f32);
    (index as usize, Rect::from_corners(min, min + size))
}

pub(crate) fn setup_map_backdrops(
    mut commands: Commands,
    current_weather: Res<CurrentWeather>,
    game_map: Res<GameMap>,
    backdrops: Query<Entity, With<MapBackdrop>>,
) {
    if !backdrops.is_empty() {
        return;
    }

    let (frame, rect) = backdrop_tile(current_weather.weather());
    commands.spawn((
        SceneTiled {
            atlas: SceneAtlas::Terrain,
            frame,
            rect,
            size: map_tile_world_size(&game_map),
        },
        Transform::from_translation(backdrop_world_translation(RenderLayer::BACKDROP as f32)),
        MapBackdrop,
    ));
}

pub(crate) fn refresh_map_backdrop_on_weather_change(
    current_weather: Res<CurrentWeather>,
    mut backdrop: Query<&mut SceneTiled, With<MapBackdrop>>,
) {
    let (frame, rect) = backdrop_tile(current_weather.weather());
    for mut tiled in &mut backdrop {
        tiled.set_if_neq(SceneTiled {
            frame,
            rect,
            ..*tiled
        });
    }
}

type TerrainVisualItem<'a> = (Entity, &'a ProjectedTerrainRenderState);

pub(crate) fn sync_changed_terrain_visuals(
    mut commands: Commands,
    terrain_tiles: Query<TerrainVisualItem<'_>, Changed<ProjectedTerrainRenderState>>,
    current_weather: Option<Res<CurrentWeather>>,
) {
    let weather = current_weather
        .as_ref()
        .map_or(awbrn_types::Weather::Clear, |weather| weather.weather());

    for (entity, projected_state) in &terrain_tiles {
        insert_terrain_visual(commands.entity(entity), weather, projected_state.0);
    }
}

pub(crate) fn sync_all_terrain_visuals_on_weather_change(
    mut commands: Commands,
    terrain_tiles: Query<(Entity, &ProjectedTerrainRenderState)>,
    current_weather: Res<CurrentWeather>,
) {
    let weather = current_weather.weather();

    for (entity, projected_state) in &terrain_tiles {
        insert_terrain_visual(commands.entity(entity), weather, projected_state.0);
    }
}

fn insert_terrain_visual(
    mut entity_commands: EntityCommands,
    weather: awbrn_types::Weather,
    terrain: GraphicalTerrain,
) {
    let sprite_index = awbrn_content::spritesheet_index(weather, terrain);

    entity_commands.insert(SceneSprite::new(
        SceneAtlas::Terrain,
        sprite_index.index() as usize,
    ));

    if sprite_index.animation_frames() > 1 {
        let frame_durations = awbrn_content::get_terrain_animation_frames(terrain);
        let initial_duration = frame_durations
            .as_ref()
            .map(|f| f.get_duration(0))
            .unwrap_or(300);
        entity_commands.insert((
            TerrainAnimation {
                start_index: sprite_index.index(),
                frame_count: sprite_index.animation_frames(),
                current_frame: 0,
                frame_timer: Timer::new(
                    Duration::from_millis(initial_duration as u64),
                    TimerMode::Once,
                ),
                frame_durations,
            },
            AnimatedTerrain,
        ));
    } else {
        entity_commands.remove::<(TerrainAnimation, AnimatedTerrain)>();
    }
}

#[derive(Debug)]
pub struct MapVisualsPlugin;

impl Plugin for MapVisualsPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            setup_map_backdrops.run_if(in_state(AppState::InGame)),
        )
        .add_systems(
            Update,
            refresh_map_backdrop_on_weather_change
                .run_if(resource_changed::<CurrentWeather>)
                .run_if(in_state(AppState::InGame)),
        )
        .add_systems(
            Update,
            sync_changed_terrain_visuals.in_set(ClientProjectionSet::SyncRender),
        )
        .add_systems(
            Update,
            sync_all_terrain_visuals_on_weather_change
                .in_set(ClientProjectionSet::SyncRender)
                .run_if(resource_changed::<CurrentWeather>),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::coords::TILE_SIZE;
    use crate::features::{FriendlyFactions, ViewerVisibility};
    use crate::projection::project_terrain_render_state;
    use awbrn_bevy::MapPosition;
    use awbrn_bevy::world::TerrainTile;
    use awbrn_types::{Faction, PlayerFaction, Property, SeaDirection, Weather};
    use bevy::ecs::system::RunSystemOnce;

    fn terrain_render_test_app() -> App {
        let mut app = App::new();
        app.insert_resource(CurrentWeather::default());
        app.init_resource::<ViewerVisibility>();
        app.init_resource::<FriendlyFactions>();
        app.add_systems(
            Update,
            (
                project_terrain_render_state,
                sync_changed_terrain_visuals,
                sync_all_terrain_visuals_on_weather_change
                    .run_if(resource_changed::<CurrentWeather>),
            )
                .chain(),
        );
        app
    }

    fn terrain_frame(app: &App, entity: Entity) -> usize {
        let sprite = app.world().get::<SceneSprite>(entity).unwrap();
        assert_eq!(sprite.atlas, SceneAtlas::Terrain);
        sprite.frame
    }

    #[test]
    fn terrain_insert_sets_sprite_state_for_static_terrain() {
        let mut app = terrain_render_test_app();

        let entity = app
            .world_mut()
            .spawn((
                MapPosition::new(0, 0),
                TerrainTile {
                    terrain: GraphicalTerrain::Plain,
                },
            ))
            .id();
        app.update();

        assert_eq!(
            terrain_frame(&app, entity),
            awbrn_content::spritesheet_index(Weather::Clear, GraphicalTerrain::Plain).index()
                as usize
        );
        assert!(
            app.world()
                .entity(entity)
                .get::<TerrainAnimation>()
                .is_none()
        );
        assert!(
            app.world()
                .entity(entity)
                .get::<AnimatedTerrain>()
                .is_none()
        );
    }

    #[test]
    fn terrain_replace_refreshes_sprite_and_animation_components() {
        let mut app = terrain_render_test_app();

        let entity = app
            .world_mut()
            .spawn((
                MapPosition::new(0, 0),
                TerrainTile {
                    terrain: GraphicalTerrain::Property(Property::City(Faction::Player(
                        PlayerFaction::OrangeStar,
                    ))),
                },
            ))
            .id();
        app.update();

        assert!(app.world().entity(entity).contains::<TerrainAnimation>());
        assert!(app.world().entity(entity).contains::<AnimatedTerrain>());

        app.world_mut().entity_mut(entity).insert(TerrainTile {
            terrain: GraphicalTerrain::Sea(SeaDirection::N_E_S_W),
        });
        app.update();

        assert_eq!(
            terrain_frame(&app, entity),
            awbrn_content::spritesheet_index(
                Weather::Clear,
                GraphicalTerrain::Sea(SeaDirection::N_E_S_W)
            )
            .index() as usize
        );
        assert!(
            app.world()
                .entity(entity)
                .get::<TerrainAnimation>()
                .is_none()
        );
        assert!(
            app.world()
                .entity(entity)
                .get::<AnimatedTerrain>()
                .is_none()
        );

        app.world_mut().entity_mut(entity).insert(TerrainTile {
            terrain: GraphicalTerrain::Property(Property::City(Faction::Player(
                PlayerFaction::OrangeStar,
            ))),
        });
        app.update();

        assert_eq!(
            terrain_frame(&app, entity),
            awbrn_content::spritesheet_index(
                Weather::Clear,
                GraphicalTerrain::Property(Property::City(Faction::Player(
                    PlayerFaction::OrangeStar,
                )))
            )
            .index() as usize
        );
        assert!(app.world().entity(entity).contains::<TerrainAnimation>());
        assert!(app.world().entity(entity).contains::<AnimatedTerrain>());
    }

    #[test]
    fn projected_terrain_state_refreshes_sprite_state() {
        let mut app = terrain_render_test_app();

        let entity = app
            .world_mut()
            .spawn((
                MapPosition::new(0, 0),
                TerrainTile {
                    terrain: GraphicalTerrain::Plain,
                },
            ))
            .id();
        app.update();

        app.world_mut().entity_mut(entity).remove::<TerrainTile>();
        app.world_mut()
            .entity_mut(entity)
            .insert(ProjectedTerrainRenderState(GraphicalTerrain::Sea(
                SeaDirection::N_E_S_W,
            )));
        app.update();

        assert_eq!(
            terrain_frame(&app, entity),
            awbrn_content::spritesheet_index(
                Weather::Clear,
                GraphicalTerrain::Sea(SeaDirection::N_E_S_W)
            )
            .index() as usize
        );
    }

    #[test]
    fn weather_change_refreshes_all_terrain_visuals() {
        let mut app = terrain_render_test_app();

        let entity = app
            .world_mut()
            .spawn((
                MapPosition::new(0, 0),
                TerrainTile {
                    terrain: GraphicalTerrain::Plain,
                },
            ))
            .id();
        app.update();

        let clear_index = terrain_frame(&app, entity);

        app.world_mut()
            .resource_mut::<CurrentWeather>()
            .set(Weather::Snow);
        app.update();

        let snow_index = terrain_frame(&app, entity);

        assert_eq!(
            clear_index,
            awbrn_content::spritesheet_index(Weather::Clear, GraphicalTerrain::Plain).index()
                as usize
        );
        assert_eq!(
            snow_index,
            awbrn_content::spritesheet_index(Weather::Snow, GraphicalTerrain::Plain).index()
                as usize
        );
    }

    fn backdrop_app(width: u8, height: u8) -> App {
        let mut app = App::new();
        app.init_resource::<GameMap>();
        app.insert_resource(CurrentWeather::default());
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(width, height),
                GraphicalTerrain::Plain,
            ));
        app
    }

    fn backdrop(app: &mut App) -> (SceneTiled, Transform) {
        let mut query = app
            .world_mut()
            .query_filtered::<(&SceneTiled, &Transform), With<MapBackdrop>>();
        let items: Vec<_> = query.iter(app.world()).collect();
        assert_eq!(items.len(), 1);
        (*items[0].0, *items[0].1)
    }

    #[test]
    fn setup_map_backdrops_spawns_one_tiling_for_current_weather() {
        let mut app = backdrop_app(3, 2);
        app.world_mut()
            .run_system_once(setup_map_backdrops)
            .unwrap();
        app.world_mut()
            .run_system_once(setup_map_backdrops)
            .unwrap();

        let (tiled, transform) = backdrop(&mut app);
        assert_eq!(
            transform.translation,
            Vec3::new(0.0, -TILE_SIZE / 2.0, RenderLayer::BACKDROP as f32)
        );
        assert_eq!(tiled.atlas, SceneAtlas::Terrain);
        assert_eq!(
            tiled.frame,
            awbrn_content::spritesheet_index(Weather::Clear, GraphicalTerrain::Plain).index()
                as usize
        );
        assert_eq!(tiled.size, Vec2::new(48.0, 32.0));
        assert_eq!(tiled.rect.size(), Vec2::splat(TILE_SIZE));
    }

    #[test]
    fn the_backdrop_is_the_bottom_tile_of_each_plain_sprite() {
        for weather in [Weather::Clear, Weather::Snow, Weather::Rain] {
            let (frame, rect) = backdrop_tile(weather);
            assert_eq!(
                frame,
                awbrn_content::spritesheet_index(weather, GraphicalTerrain::Plain).index() as usize,
                "{weather:?}"
            );
            assert_eq!(rect, Rect::new(0.0, 16.0, 16.0, 32.0), "{weather:?}");
        }
    }

    #[test]
    fn refresh_map_backdrop_on_weather_change_updates_existing_tiling() {
        let mut app = backdrop_app(2, 2);
        app.world_mut()
            .run_system_once(setup_map_backdrops)
            .unwrap();
        app.world_mut()
            .resource_mut::<CurrentWeather>()
            .set(Weather::Snow);
        app.world_mut()
            .run_system_once(refresh_map_backdrop_on_weather_change)
            .unwrap();

        let (tiled, _) = backdrop(&mut app);
        assert_eq!(
            tiled.frame,
            awbrn_content::spritesheet_index(Weather::Snow, GraphicalTerrain::Plain).index()
                as usize
        );
        assert_eq!(tiled.size, Vec2::new(32.0, 32.0));
    }
}
