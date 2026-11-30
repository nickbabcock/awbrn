#![allow(clippy::disallowed_types)] // ported in the terrain and backdrop port
use crate::bevy_adapter::{BackdropTexturesResource, TerrainAtlasResource};
use crate::core::AppState;
use crate::core::coords::{backdrop_world_translation, map_tile_world_size};
use crate::features::weather::CurrentWeather;
use crate::projection::{ClientProjectionSet, ProjectedTerrainRenderState};
use crate::render::animation::TerrainAnimation;
use crate::scene::RenderLayer;
use awbrn_bevy::world::GameMap;
use awbrn_types::GraphicalTerrain;
use bevy::math::Affine2;
use bevy::prelude::*;
use bevy::sprite::Anchor;
use bevy::sprite_render::AlphaMode2d;
use std::time::Duration;

#[derive(Component, Debug)]
pub struct MapBackdrop;

#[derive(Component)]
pub(crate) struct AnimatedTerrain;

pub(crate) fn setup_map_backdrops(
    mut commands: Commands,
    backdrop_textures: Res<BackdropTexturesResource>,
    current_weather: Res<CurrentWeather>,
    game_map: Res<GameMap>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<ColorMaterial>>,
    backdrops: Query<Entity, With<MapBackdrop>>,
) {
    if !backdrops.is_empty() {
        return;
    }

    let map_size = map_tile_world_size(&game_map);

    let mesh = meshes.add(Rectangle::new(map_size.x, map_size.y));
    let material = materials.add(ColorMaterial {
        texture: Some(backdrop_textures.texture_for(current_weather.weather())),
        uv_transform: Affine2::from_scale(Vec2::new(
            game_map.width() as f32,
            game_map.height() as f32,
        )),
        alpha_mode: AlphaMode2d::Opaque,
        ..default()
    });

    commands.spawn((
        Mesh2d(mesh),
        MeshMaterial2d(material),
        Transform::from_translation(backdrop_world_translation(RenderLayer::BACKDROP as f32)),
        MapBackdrop,
    ));
}

pub(crate) fn refresh_map_backdrop_on_weather_change(
    backdrop_textures: Res<BackdropTexturesResource>,
    current_weather: Res<CurrentWeather>,
    backdrop: Query<&MeshMaterial2d<ColorMaterial>, With<MapBackdrop>>,
    mut materials: ResMut<Assets<ColorMaterial>>,
) {
    let Some(material_handle) = backdrop.iter().next() else {
        return;
    };

    let Some(mut material) = materials.get_mut(&material_handle.0) else {
        return;
    };

    material.texture = Some(backdrop_textures.texture_for(current_weather.weather()));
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
        app.add_systems(
            Update,
            setup_map_backdrops
                .run_if(resource_exists::<BackdropTexturesResource>)
                .run_if(in_state(AppState::InGame)),
        )
        .add_systems(
            Update,
            refresh_map_backdrop_on_weather_change
                .run_if(resource_exists::<BackdropTexturesResource>)
                .run_if(resource_changed::<CurrentWeather>)
                .run_if(in_state(AppState::InGame)),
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
    use crate::core::coords::TILE_SIZE;
    use crate::features::{FriendlyFactions, ViewerVisibility};
    use crate::projection::project_terrain_render_state;
    use awbrn_bevy::MapPosition;
    use awbrn_bevy::world::TerrainTile;
    use awbrn_types::{Faction, PlayerFaction, Property, SeaDirection, Weather};
    use bevy::ecs::system::RunSystemOnce;
    use bevy::mesh::VertexAttributeValues;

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

    #[test]
    fn setup_map_backdrops_spawns_one_repeated_mesh_for_current_weather() {
        let mut app = App::new();
        app.init_resource::<GameMap>();
        app.init_resource::<Assets<Image>>();
        app.init_resource::<Assets<Mesh>>();
        app.init_resource::<Assets<ColorMaterial>>();
        app.insert_resource(CurrentWeather::default());
        let clear = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        let snow = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        let rain = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        app.insert_resource(BackdropTexturesResource {
            clear: clear.clone(),
            snow,
            rain,
        });
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(3, 2),
                GraphicalTerrain::Plain,
            ));

        app.world_mut()
            .run_system_once(setup_map_backdrops)
            .unwrap();

        let mut query = app.world_mut().query::<(
            &Mesh2d,
            &MeshMaterial2d<ColorMaterial>,
            &Transform,
            &MapBackdrop,
        )>();
        let items: Vec<_> = query.iter(app.world()).collect();
        assert_eq!(items.len(), 1);

        let (mesh_handle, material_handle, transform, _) = items[0];
        assert_eq!(
            transform.translation,
            Vec3::new(0.0, -TILE_SIZE / 2.0, RenderLayer::BACKDROP as f32)
        );

        let materials = app.world().resource::<Assets<ColorMaterial>>();
        let material = materials
            .get(&material_handle.0)
            .expect("backdrop material should exist");
        assert_eq!(material.texture.as_ref(), Some(&clear));
        assert_eq!(
            material.uv_transform,
            Affine2::from_scale(Vec2::new(3.0, 2.0))
        );
        assert_eq!(material.alpha_mode, AlphaMode2d::Opaque);

        let meshes = app.world().resource::<Assets<Mesh>>();
        let mesh = meshes
            .get(&mesh_handle.0)
            .expect("backdrop mesh should exist");
        let positions = mesh
            .attribute(Mesh::ATTRIBUTE_POSITION)
            .expect("rectangle mesh should have positions");
        let VertexAttributeValues::Float32x3(positions) = positions else {
            panic!("rectangle mesh positions should be Float32x3");
        };
        let xs: Vec<f32> = positions.iter().map(|pos| pos[0]).collect();
        let ys: Vec<f32> = positions.iter().map(|pos| pos[1]).collect();
        let min_x = xs.iter().copied().fold(f32::INFINITY, f32::min);
        let max_x = xs.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let min_y = ys.iter().copied().fold(f32::INFINITY, f32::min);
        let max_y = ys.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        assert_eq!(max_x - min_x, 48.0);
        assert_eq!(max_y - min_y, 32.0);
    }

    #[test]
    fn refresh_map_backdrop_on_weather_change_updates_existing_material() {
        let mut app = App::new();
        app.init_resource::<GameMap>();
        app.init_resource::<Assets<Image>>();
        app.init_resource::<Assets<Mesh>>();
        app.init_resource::<Assets<ColorMaterial>>();
        app.insert_resource(CurrentWeather::default());
        let clear = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        let snow = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        let rain = app
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(Image::default());
        app.insert_resource(BackdropTexturesResource {
            clear,
            snow: snow.clone(),
            rain,
        });
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(2, 2),
                GraphicalTerrain::Plain,
            ));

        app.world_mut()
            .run_system_once(setup_map_backdrops)
            .unwrap();
        app.world_mut()
            .resource_mut::<CurrentWeather>()
            .set(Weather::Snow);
        app.world_mut()
            .run_system_once(refresh_map_backdrop_on_weather_change)
            .unwrap();

        let mut query = app
            .world_mut()
            .query::<(&MeshMaterial2d<ColorMaterial>, &MapBackdrop)>();
        let items: Vec<_> = query.iter(app.world()).collect();
        assert_eq!(items.len(), 1);

        let materials = app.world().resource::<Assets<ColorMaterial>>();
        let material = materials
            .get(&items[0].0.0)
            .expect("backdrop material should exist");
        assert_eq!(material.texture.as_ref(), Some(&snow));
    }
}
