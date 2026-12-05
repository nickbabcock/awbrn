#![warn(clippy::mod_module_files)]

mod awbrn_plugin;
mod bevy_adapter;
pub mod core;
pub mod draw_list;
pub mod features;
mod json_plugin;
pub mod loading;
pub mod modes;
pub mod projection;
pub mod replay_archive;
pub mod sharp_view;
pub mod textures;
pub mod visuals;

pub use awbrn_plugin::AwbrnPlugin;
pub use bevy_adapter::BoardCamera;
pub use features::event_bus::{
    AttackAim, AttackPreviewChanged, BoardMoment, BoardMomentKind, BoardView,
    DeleteUnitCommandRequested, DestinationRefused, EndTurnRequested, EventSink, HoveredCargoUnit,
    HoveredTile, HoveredUnit, InspectedUnitReadout, MapDimensions, MoveCommandRequested, NewDay,
    PlayerRosterEntry, PlayerRosterSnapshot, PlayerRosterStats, PostMoveAction, ProductionOption,
    ProductionOptionsChanged, ProductionSite, RefusalReason, ReplayLoaded, ReplayLoadedPlayer,
    ReplayPositionChanged, ReplayViewpointChanged, ScreenPoint, TileHoverChanged, TileRect,
    TileSelected, TileSize, TurnReadinessChanged, UnitActionOption, UnitActionsChanged,
    UnitActionsMenu, UnitInspectionChanged, UnitOrder, UnloadCommandRequested,
};
pub use json_plugin::*;
pub use loading::{
    LiveMatchPlayer, MapAssetPathResolver, MatchMapUnseen, MatchPlayers, MovePlannerToLoad,
    PendingEditorMap, PendingGameStart, PendingLiveMatch, PendingLiveTransitions, PendingMatchMap,
    ReplayToLoad, StaticAssetPathResolver, leave_match_board,
};
pub use modes::editor::{
    EditorArmy, EditorCommand, EditorCommandQueue, EditorSession, EditorStateChanged,
    editor_document, editor_is_open,
};
pub use modes::planner::{
    AreaStrikePreview, AreaStrikesPreviewed, PlannerAfterStrikes, PlannerEdit, PlannerLuck,
    PlannerSelectedUnit, PlannerSelectionChanged, PreviewedAreaStrike, StruckUnit,
};
