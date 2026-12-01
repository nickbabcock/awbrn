use crate::core::coords::{backdrop_world_translation, map_tile_world_size};
use crate::core::{AppState, DrawLayer};
use crate::features::weather::CurrentWeather;
use crate::loading::ClientAssetLoader;
use crate::projection::{ClientProjectionSet, ProjectedTerrainRenderState};
use crate::visuals::TerrainAtlasResource;
use crate::visuals::animation::TerrainAnimation;
use awbrn_bevy::world::GameMap;
use awbrn_types::GraphicalTerrain;
use bevy::prelude::*;
use bevy::sprite::{Anchor, SpriteAlphaMode};
use std::time::Duration;

#[derive(Component, Debug)]
pub struct MapBackdrop;

#[derive(Component)]
pub(crate) struct AnimatedTerrain;

pub(crate) fn setup_terrain_atlas(
    mut commands: Commands,
    asset_loader: ClientAssetLoader,
    mut texture_atlas_layouts: ResMut<Assets<TextureAtlasLayout>>,
) {
    let texture = asset_loader.load_terrain_texture();
    let layout = texture_atlas_layouts.add(TextureAtlasLayout::from_grid(
        UVec2::new(
            awbrn_content::TERRAIN_SPRITE_WIDTH,
            awbrn_content::TERRAIN_SPRITE_HEIGHT,
        ),
        awbrn_content::TILESHEET_COLUMNS,
        awbrn_content::TILESHEET_ROWS,
        None,
        None,
    ));

    commands.insert_resource(TerrainAtlasResource { texture, layout });
}

fn plain_frame(weather: awbrn_types::Weather) -> usize {
    awbrn_content::spritesheet_index(weather, GraphicalTerrain::Plain).index() as usize
}

/// The bottom tile of the weather's Plain frame, repeated over the board.
fn backdrop_sprite(
    terrain_atlas: &TerrainAtlasResource,
    weather: awbrn_types::Weather,
    map_size: Vec2,
) -> Sprite {
    let tile = awbrn_content::TILE_SIZE as f32;
    let frame_height = awbrn_content::TERRAIN_SPRITE_HEIGHT as f32;
    Sprite {
        image: terrain_atlas.texture.clone(),
        texture_atlas: Some(TextureAtlas {
            layout: terrain_atlas.layout.clone(),
            index: plain_frame(weather),
        }),
        // Bevy reads a rect on an atlas sprite relative to the frame.
        rect: Some(Rect::new(0.0, frame_height - tile, tile, frame_height)),
        custom_size: Some(map_size),
        image_mode: SpriteImageMode::Tiled {
            tile_x: true,
            tile_y: true,
            stretch_value: 1.0,
        },
        alpha_mode: SpriteAlphaMode::Opaque,
        ..default()
    }
}

pub(crate) fn sync_map_backdrop(
    mut commands: Commands,
    terrain_atlas: Res<TerrainAtlasResource>,
    current_weather: Res<CurrentWeather>,
    game_map: Res<GameMap>,
    mut backdrops: Query<&mut Sprite, With<MapBackdrop>>,
) {
    let size = map_tile_world_size(&game_map);
    let frame = plain_frame(current_weather.weather());
    if !backdrops.is_empty() {
        // A board of another shape or weather can load or change under it.
        for mut sprite in &mut backdrops {
            sprite
                .reborrow()
                .map_unchanged(|sprite| &mut sprite.custom_size)
                .set_if_neq(Some(size));
            if let Some(mut index) = sprite.filter_map_unchanged(|sprite| {
                sprite.texture_atlas.as_mut().map(|atlas| &mut atlas.index)
            }) {
                index.set_if_neq(frame);
            }
        }
        return;
    }

    commands.spawn((
        backdrop_sprite(&terrain_atlas, current_weather.weather(), size),
        Transform::from_translation(backdrop_world_translation(DrawLayer::BACKDROP as f32)),
        MapBackdrop,
    ));
}

type TerrainVisualItem<'a> = (Entity, &'a ProjectedTerrainRenderState);

pub(crate) fn sync_changed_terrain_visuals(
    mut commands: Commands,
    terrain_tiles: Query<TerrainVisualItem<'_>, Changed<ProjectedTerrainRenderState>>,
    current_weather: Option<Res<CurrentWeather>>,
    terrain_atlas: Res<TerrainAtlasResource>,
) {
    let weather = current_weather
        .as_ref()
        .map_or(awbrn_types::Weather::Clear, |weather| weather.weather());

    for (entity, projected_state) in &terrain_tiles {
        insert_terrain_visual(
            commands.entity(entity),
            &terrain_atlas,
            weather,
            projected_state.0,
        );
    }
}

pub(crate) fn sync_all_terrain_visuals_on_weather_change(
    mut commands: Commands,
    terrain_tiles: Query<(Entity, &ProjectedTerrainRenderState)>,
    current_weather: Res<CurrentWeather>,
    terrain_atlas: Res<TerrainAtlasResource>,
) {
    let weather = current_weather.weather();

    for (entity, projected_state) in &terrain_tiles {
        insert_terrain_visual(
            commands.entity(entity),
            &terrain_atlas,
            weather,
            projected_state.0,
        );
    }
}

fn insert_terrain_visual(
    mut entity_commands: EntityCommands,
    terrain_atlas: &TerrainAtlasResource,
    weather: awbrn_types::Weather,
    terrain: GraphicalTerrain,
) {
    let sprite_index = awbrn_content::spritesheet_index(weather, terrain);

    entity_commands.insert((
        Sprite::from_atlas_image(
            terrain_atlas.texture.clone(),
            TextureAtlas {
                layout: terrain_atlas.layout.clone(),
                index: sprite_index.index() as usize,
            },
        ),
        Anchor::default(),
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
        app.add_systems(Startup, setup_terrain_atlas)
            // After every Update write to the board, so an editor resize and
            // the backdrop land in the same frame.
            .add_systems(
                PostUpdate,
                sync_map_backdrop
                    .run_if(
                        in_state(AppState::InGame).and_then(
                            resource_changed::<GameMap>
                                .or_else(resource_changed::<CurrentWeather>)
                                .or_else(not(any_with_component::<MapBackdrop>)),
                        ),
                    )
                    .before(TransformSystems::Propagate),
            )
            .add_systems(
                Update,
                sync_changed_terrain_visuals
                    .in_set(ClientProjectionSet::SyncRender)
                    .run_if(resource_exists::<TerrainAtlasResource>),
            )
            .add_systems(
                Update,
                sync_all_terrain_visuals_on_weather_change
                    .in_set(ClientProjectionSet::SyncRender)
                    .run_if(resource_exists::<TerrainAtlasResource>)
                    .run_if(resource_changed::<CurrentWeather>),
            );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::{FriendlyFactions, ViewerVisibility};
    use crate::projection::project_terrain_render_state;
    use awbrn_bevy::MapPosition;
    use awbrn_bevy::world::TerrainTile;
    use awbrn_types::{Faction, PlayerFaction, Property, SeaDirection, Weather};

    fn terrain_render_test_app() -> App {
        let mut app = App::new();
        app.insert_resource(CurrentWeather::default());
        app.insert_resource(TerrainAtlasResource {
            texture: Handle::default(),
            layout: Handle::default(),
        });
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

    #[test]
    fn the_backdrop_changes_only_with_the_weather() {
        let mut app = App::new();
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(2, 2),
            GraphicalTerrain::Plain,
        ));
        app.insert_resource(CurrentWeather::default())
            .insert_resource(game_map)
            .insert_resource(TerrainAtlasResource {
                texture: Handle::default(),
                layout: Handle::default(),
            })
            .add_systems(Update, sync_map_backdrop);
        app.update();
        let backdrop = app
            .world_mut()
            .query_filtered::<Entity, With<MapBackdrop>>()
            .single(app.world())
            .unwrap();
        app.update();
        let changed = |app: &App| {
            app.world()
                .entity(backdrop)
                .get_change_ticks::<Sprite>()
                .unwrap()
                .changed
        };
        let before = changed(&app);

        app.world_mut()
            .resource_mut::<CurrentWeather>()
            .set(Weather::Clear);
        app.update();
        assert_eq!(changed(&app), before);

        app.world_mut()
            .resource_mut::<CurrentWeather>()
            .set(Weather::Snow);
        app.update();
        assert_ne!(changed(&app), before);
        let sprite = app.world().get::<Sprite>(backdrop).unwrap();
        assert_eq!(
            sprite.texture_atlas.as_ref().unwrap().index,
            plain_frame(Weather::Snow)
        );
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

        let sprite = app.world().entity(entity).get::<Sprite>().unwrap();
        let atlas = sprite.texture_atlas.as_ref().unwrap();

        assert_eq!(
            atlas.index,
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

        let sprite = app.world().entity(entity).get::<Sprite>().unwrap();
        let atlas = sprite.texture_atlas.as_ref().unwrap();

        assert_eq!(
            atlas.index,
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

        let sprite = app.world().entity(entity).get::<Sprite>().unwrap();
        let atlas = sprite.texture_atlas.as_ref().unwrap();

        assert_eq!(
            atlas.index,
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

        let sprite = app.world().entity(entity).get::<Sprite>().unwrap();
        let atlas = sprite.texture_atlas.as_ref().unwrap();

        assert_eq!(
            atlas.index,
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

        let clear_index = app
            .world()
            .entity(entity)
            .get::<Sprite>()
            .and_then(|sprite| sprite.texture_atlas.as_ref())
            .map(|atlas| atlas.index)
            .unwrap();

        app.world_mut()
            .resource_mut::<CurrentWeather>()
            .set(Weather::Snow);
        app.update();

        let snow_index = app
            .world()
            .entity(entity)
            .get::<Sprite>()
            .and_then(|sprite| sprite.texture_atlas.as_ref())
            .map(|atlas| atlas.index)
            .unwrap();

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
}
