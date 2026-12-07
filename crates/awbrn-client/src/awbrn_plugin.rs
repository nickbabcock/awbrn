//! Bevy plugin for AWBRN with support for multiple game modes.
//!
//! ```mermaid
//! stateDiagram-v2
//!     [*] --> Menu
//!
//!     state AppState {
//!         Menu --> Loading : BoardRequest
//!         InGame --> Loading : BoardRequest
//!         Loading --> Loading : BoardRequest
//!         Loading --> InGame : Board loaded<br/>(built as it is entered)
//!         InGame --> Menu : BoardRequest Leave,<br/>or the board could not be built
//!         Loading --> Menu : BoardRequest Leave,<br/>or the board failed to load
//!     }
//!
//!     state GameMode {
//!         None --> Replay : Replay requested
//!         None --> Game : Match, planner or map requested
//!         None --> Editor : Editor requested
//!         Replay --> None : No board, as Menu
//!         Game --> None : No board, as Menu
//!         Editor --> None : No board, as Menu
//!     }
//!
//!     note right of GameMode : Independent state, set by each request<br/>and put back to None with Menu;<br/>determines active systems in InGame
//! ```

use crate::core::board_scope::BoardEnter;
use crate::core::{AppState, GameMode};
use crate::features::event_bus;
use crate::loading::{
    DefaultStaticAssetPathResolver, LoadingPlugin, MapAssetPathResolver, StaticAssetPathResolver,
};
use crate::textures::TextureSource;
use bevy::prelude::*;
use std::sync::Arc;

pub struct AwbrnPlugin {
    map_resolver: Arc<dyn MapAssetPathResolver>,
    static_asset_resolver: Arc<dyn StaticAssetPathResolver>,
    texture_source: TextureSource,
}

impl std::fmt::Debug for AwbrnPlugin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AwbrnPlugin").finish_non_exhaustive()
    }
}

impl AwbrnPlugin {
    pub fn new(map_resolver: Arc<dyn MapAssetPathResolver>) -> Self {
        Self {
            map_resolver,
            static_asset_resolver: Arc::new(DefaultStaticAssetPathResolver),
            texture_source: TextureSource::default(),
        }
    }

    pub fn with_static_asset_resolver(
        mut self,
        static_asset_resolver: Arc<dyn StaticAssetPathResolver>,
    ) -> Self {
        self.static_asset_resolver = static_asset_resolver;
        self
    }

    pub fn with_texture_source(mut self, texture_source: TextureSource) -> Self {
        self.texture_source = texture_source;
        self
    }
}

impl Default for AwbrnPlugin {
    fn default() -> Self {
        Self {
            map_resolver: Arc::new(crate::loading::DefaultMapAssetPathResolver),
            static_asset_resolver: Arc::new(DefaultStaticAssetPathResolver),
            texture_source: TextureSource::default(),
        }
    }
}

impl Plugin for AwbrnPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            crate::core::CorePlugin,
            LoadingPlugin::new(
                Arc::clone(&self.map_resolver),
                Arc::clone(&self.static_asset_resolver),
            )
            .with_texture_source(self.texture_source),
            crate::features::FeaturesPlugin,
            crate::projection::ClientProjectionPlugin,
            crate::visuals::VisualsPlugin,
            crate::modes::replay::ReplayPlugin,
            crate::modes::play::PlayPlugin,
            crate::modes::planner::PlannerPlugin,
            // After the play mode, whose selection a reading follows.
            crate::modes::play::inspect::InspectionPlugin,
            crate::modes::editor::EditorPlugin,
            crate::bevy_adapter::BevyAdapterPlugin,
        ));

        // The board is built as the game is entered, in the frame its load
        // completes, across plugins.
        app.add_systems(
            OnEnter(AppState::InGame),
            (
                event_bus::emit_map_dimensions
                    .run_if(resource_exists::<event_bus::EventSink<event_bus::MapDimensions>>),
                crate::features::input::spawn_tile_cursor,
                crate::modes::replay::bootstrap::initialize_loaded_replay_world
                    .run_if(in_state(GameMode::Replay)),
                crate::modes::play::initialize_live_semantic_world.run_if(in_state(GameMode::Game)),
                crate::modes::editor::initialize_editor_world.run_if(in_state(GameMode::Editor)),
            )
                .in_set(BoardEnter::Build),
        );
        // With no board to follow, the last one's terrain and units go:
        // they would be drawn as though it were still in play. A board
        // replaced by another keeps them until it is built, instead.
        app.add_systems(OnEnter(AppState::Menu), awbrn_bevy::world::despawn_board);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// System ordering spans several plugins, and a cycle or a bad edge only
    /// shows once the schedules are built.
    #[test]
    fn every_schedule_builds() {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            bevy::image::ImagePlugin::default(),
            bevy::state::app::StatesPlugin,
            bevy::input::InputPlugin,
            bevy::window::WindowPlugin {
                primary_window: None,
                ..default()
            },
            TransformPlugin,
            AwbrnPlugin::default(),
        ));
        app.finish();
        app.cleanup();

        let world = app.world_mut();
        let labels: Vec<_> = world
            .resource::<Schedules>()
            .iter()
            .map(|(_, schedule)| schedule.label())
            .collect();
        for label in labels {
            let mut schedule = world.resource_mut::<Schedules>().remove(label).unwrap();
            schedule
                .initialize(world)
                .unwrap_or_else(|error| panic!("{label:?}: {error}"));
            world.add_schedule(schedule);
        }
    }
}
