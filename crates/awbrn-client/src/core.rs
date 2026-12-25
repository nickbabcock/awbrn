pub(crate) mod board_scope;
pub mod coords;
pub(crate) mod frame;
pub mod view;

use awbrn_bevy::match_scope::MatchScopeExt;
use awbrn_bevy::world::{GameMap, TerrainTile, Unit};
use awbrn_bevy::{GameWorldPlugin, MapPosition};
use bevy::prelude::*;

/// Z-layer ordering for rendering. Higher values render on top.
/// Within each layer, a small y-based offset (0.001 per row) provides depth sorting.
#[derive(Debug)]
pub struct DrawLayer;

impl DrawLayer {
    /// The board's frame, under everything else on the board: the backdrop
    /// covers all of it but the line around the tiles, and the sprites that
    /// overhang the first tile row stand over that.
    pub const FRAME: i8 = -2;
    pub const BACKDROP: i8 = -1;
    /// The fog over the ground between the terrain sprites, under them: a
    /// fogged tile's own sprite is tinted instead, so a tall one at the
    /// fog's edge is shaded whole by the tile it stands on.
    pub const FOG_OVERLAY: i8 = 0;
    pub const TERRAIN: i8 = 1;
    pub const MOVE_RANGE_OVERLAY: i8 = 3;
    pub const UNIT: i8 = 4;
    pub const COURSE_ARROW: i8 = 5;
    /// Marks that sit above the units and their HP digits, such as the aim
    /// point of an area strike.
    pub const STRIKE_MARK: i8 = 6;
    /// The marks an action is shown with: a traveling reticle, the flash a
    /// shot lands with, an explosion, a capture count.
    pub const ACTION_EFFECT: i8 = 7;
    /// Falling snow and rain.
    pub const WEATHER: i8 = 8;
    pub const CURSOR: i8 = 10;
}

/// Where a frame's sprites are last spawned and changed: after every
/// [`Update`] write to the board, and before [`PostUpdate`]. Bevy's renderer
/// gives each new or changed sprite its mesh and material early in
/// PostUpdate, so a sprite spawned or changed later in the frame is drawn a
/// frame late, a frame after the draw list shows it.
#[derive(bevy::ecs::schedule::ScheduleLabel, Debug, Clone, PartialEq, Eq, Hash)]
pub struct SpriteUpdate;

/// Run [`SpriteUpdate`] each frame between [`Update`] and [`PostUpdate`],
/// once however many plugins ask for it.
pub(crate) fn run_sprite_update(app: &mut App) -> &mut App {
    use bevy::ecs::schedule::ScheduleLabel;
    let order = app
        .world_mut()
        .get_resource_mut::<bevy::app::MainScheduleOrder>();
    // Without the main schedule, nothing would run the sprites' systems.
    debug_assert!(
        order.is_some(),
        "SpriteUpdate needs the main schedule's MainScheduleOrder"
    );
    if let Some(mut order) = order
        && !order.labels.contains(&SpriteUpdate.intern())
    {
        order.insert_after(Update, SpriteUpdate);
    }
    app.init_schedule(SpriteUpdate)
}

#[derive(Component, Copy, Clone, Debug)]
pub struct VisualFootprint {
    pub width: f32,
    pub height: f32,
    pub z_index: i8,
}

/// Observer that triggers when MapPosition is inserted
pub(crate) fn on_map_position_insert(
    trigger: On<Insert<MapPosition>>,
    mut query: Query<(
        &mut Transform,
        &VisualFootprint,
        &MapPosition,
        Option<&crate::visuals::animation::UnitPathAnimation>,
    )>,
    game_map: Res<GameMap>,
) {
    let entity = trigger.entity;

    let Ok((mut transform, sprite_size, map_position, walk)) = query.get_mut(entity) else {
        warn!("Entity {:?} not found in query for MapPosition", entity);
        return;
    };

    // A walk still under way owns the transform. One cut to a single tile is
    // over, so the unit goes where its position says.
    if walk.is_some_and(|walk| walk.path.len() >= 2) {
        return;
    }

    let final_world_pos =
        coords::map_position_to_world_translation(sprite_size, *map_position, game_map.as_ref());

    transform.translation = final_world_pos;

    debug!(
        "Observer: Updated Transform for entity {:?} to position ({}, {}) -> {:?}",
        entity,
        map_position.x(),
        map_position.y(),
        final_world_pos
    );
}

#[derive(Debug)]
pub struct CorePlugin;

impl Plugin for CorePlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(GameWorldPlugin)
            .init_state::<AppState>()
            .init_state::<GameMode>()
            .init_resource::<view::Viewport>()
            // The next match opens at the view a first board opens at, its
            // scale as well as its place, rather than where, and as near, the
            // last was looked at: from the whole map, say, a board the page
            // opens at no scale of its own would stay at the whole map.
            .init_match_resource::<view::ViewTransform>()
            .init_resource::<view::PointerPosition>()
            .add_message::<view::PointerMoved>()
            .add_message::<view::PointerInput>()
            .add_systems(
                PreUpdate,
                view::track_pointer.in_set(view::ViewInputSystems),
            )
            .add_observer(on_map_position_insert);
        board_scope::configure_board_phases(app);
        frame::configure_frame(app);

        // Register visual required components for game types defined in awbrn-bevy
        app.world_mut()
            .register_required_components_with::<Unit, VisualFootprint>(|| VisualFootprint {
                width: 23.0,
                height: 24.0,
                z_index: DrawLayer::UNIT,
            });
        app.world_mut()
            .register_required_components::<Unit, Visibility>();
        app.world_mut()
            .register_required_components_with::<TerrainTile, VisualFootprint>(|| {
                VisualFootprint {
                    width: 16.0,
                    height: 32.0,
                    z_index: DrawLayer::TERRAIN,
                }
            });
        app.world_mut()
            .register_required_components::<MapPosition, Transform>();
    }
}

#[derive(States, Debug, Clone, Copy, Eq, PartialEq, Hash, Default)]
pub enum AppState {
    /// No board: none asked for yet, or the last put away.
    #[default]
    Menu,
    /// A board is loading. The board before it, if any, stays drawn.
    Loading,
    /// The board is built and played on.
    InGame,
}

#[derive(States, Debug, Clone, Copy, Eq, PartialEq, Hash, Default)]
pub enum GameMode {
    #[default]
    None,
    Replay,
    Game,
    /// A board that is being drawn on rather than played.
    Editor,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Test MapPosition -> Transform observer including updates
    #[test]
    fn test_map_position_observer() {
        let mut app = App::new();

        app.add_plugins(GameWorldPlugin)
            .add_observer(on_map_position_insert);

        // Register visual required components needed for the observer
        app.world_mut()
            .register_required_components_with::<Unit, VisualFootprint>(|| VisualFootprint {
                width: 23.0,
                height: 24.0,
                z_index: DrawLayer::UNIT,
            });
        app.world_mut()
            .register_required_components_with::<TerrainTile, VisualFootprint>(|| {
                VisualFootprint {
                    width: 16.0,
                    height: 32.0,
                    z_index: DrawLayer::TERRAIN,
                }
            });
        app.world_mut()
            .register_required_components::<MapPosition, Transform>();

        let terrain_entity = app
            .world_mut()
            .spawn((
                MapPosition::new(5, 3),
                TerrainTile {
                    terrain: awbrn_types::GraphicalTerrain::Plain,
                },
            ))
            .id();

        let unit_entity = app
            .world_mut()
            .spawn((MapPosition::new(8, 2), Unit(awbrn_types::Unit::Infantry)))
            .id();

        app.update();

        let terrain_transform = *app
            .world()
            .entity(terrain_entity)
            .get::<Transform>()
            .unwrap();
        let unit_transform = *app.world().entity(unit_entity).get::<Transform>().unwrap();

        assert!(
            terrain_transform
                .translation
                .abs_diff_eq(Vec3::new(80.0, -48.0, 1.0), 0.1)
        );
        assert!(
            unit_transform
                .translation
                .abs_diff_eq(Vec3::new(124.5, -36.0, 4.0), 0.1)
        );

        app.world_mut()
            .entity_mut(terrain_entity)
            .insert(MapPosition::new(1, 7));
        app.world_mut()
            .entity_mut(unit_entity)
            .insert(MapPosition::new(9, 1));

        app.update();

        let updated_terrain_transform = *app
            .world()
            .entity(terrain_entity)
            .get::<Transform>()
            .unwrap();
        let updated_unit_transform = *app.world().entity(unit_entity).get::<Transform>().unwrap();

        assert!(
            updated_terrain_transform
                .translation
                .abs_diff_eq(Vec3::new(16.0, -112.0, 1.0), 0.1)
        );
        assert!(
            updated_unit_transform
                .translation
                .abs_diff_eq(Vec3::new(140.5, -20.0, 4.0), 0.1)
        );

        assert_ne!(
            terrain_transform.translation, updated_terrain_transform.translation,
            "Terrain transform should change when MapPosition is updated"
        );
        assert_ne!(
            unit_transform.translation, updated_unit_transform.translation,
            "Unit transform should change when MapPosition is updated"
        );
    }
}
