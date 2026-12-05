pub mod camera;
pub mod event_bus;
pub mod input;
pub mod player_display;
pub mod player_roster;
pub mod visibility;
pub mod weather;
pub mod whole_map;

pub use awbrn_bevy::world::{CurrentWeather, FriendlyFactions, ViewerVisibility};
pub use camera::{BoardCover, CameraCommand, ReducedMotion};
pub use event_bus::{
    BoardView, DeleteUnitCommandRequested, EventSink, HoveredCargoUnit, HoveredTile, HoveredUnit,
    InspectedSight, InspectedUnitReadout, MapDimensions, MoveCommandRequested, NewDay,
    PlayerRosterEntry, PlayerRosterSnapshot, PlayerRosterStats, PostMoveAction, ProductionOption,
    ProductionOptionsChanged, ProductionSite, ReplayLoaded, ReplayLoadedPlayer, TileHoverChanged,
    TileSelected, UnitActionOption, UnitActionsChanged, UnitInspectionChanged, UnitOrder,
    UnloadCommandRequested,
};
pub use input::{SelectedTile, TileCursor};

use bevy::prelude::*;

#[derive(Debug)]
pub struct FeaturesPlugin;

impl Plugin for FeaturesPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            weather::WeatherPlugin,
            camera::CameraPlugin,
            input::InputPlugin,
            visibility::VisibilityPlugin,
            player_display::PlayerDisplayPlugin,
            player_roster::PlayerRosterScopePlugin,
            whole_map::WholeMapPlugin,
        ));
    }
}
