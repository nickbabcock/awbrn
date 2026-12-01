//! Bevy plugin for AWBRN with support for multiple game modes.
//!
//! ```mermaid
//! stateDiagram-v2
//!     [*] --> Menu
//!
//!     state AppState {
//!         Menu --> Loading : ReplayToLoad resource<br/>or PendingGameStart resource
//!         Loading --> InGame : LoadingState Complete
//!         InGame --> Menu : User action
//!
//!         state Loading {
//!             [*] --> LoadingReplay : Replay mode
//!             [*] --> LoadingAssets : Game mode or<br/>after replay parsed
//!             LoadingReplay --> LoadingAssets : Replay parsed<br/>map loading starts
//!             LoadingAssets --> Complete : Map loaded
//!             Complete --> [*] : Transition to InGame
//!         }
//!     }
//!
//!     state GameMode {
//!         None --> Replay : ReplayToLoad resource
//!         None --> Game : PendingGameStart resource
//!         Replay --> None : Reset
//!         Game --> None : Reset
//!     }
//!
//!     note right of GameMode : Independent state<br/>determines active systems<br/>in InGame
//! ```

use crate::core::{GameMode, LoadingState};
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

        // Cross-plugin OnEnter(Complete) scheduling
        app.add_systems(
            OnEnter(LoadingState::Complete),
            event_bus::emit_map_dimensions
                .run_if(resource_exists::<event_bus::EventSink<event_bus::MapDimensions>>),
        );
        app.add_systems(
            OnEnter(LoadingState::Complete),
            crate::features::input::spawn_tile_cursor,
        );
        app.add_systems(
            OnEnter(LoadingState::Complete),
            crate::modes::replay::bootstrap::initialize_loaded_replay_world
                .run_if(in_state(GameMode::Replay)),
        );
        app.add_systems(
            OnEnter(LoadingState::Complete),
            crate::modes::play::initialize_live_semantic_world.run_if(in_state(GameMode::Game)),
        );
        app.add_systems(
            OnEnter(LoadingState::Complete),
            crate::modes::editor::initialize_editor_world.run_if(in_state(GameMode::Editor)),
        );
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
