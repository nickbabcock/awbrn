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
    AttackAim, AttackPreview, AttackPreviewChanged, BoardFailed, BoardMoment, BoardMomentKind,
    BoardOpened, BoardView, DeleteUnitCommandRequested, DestinationRefused, EndTurnRequested,
    EventSink, HoveredCargoUnit, HoveredTile, HoveredUnit, IdleUnit, InspectedUnitReadout,
    MapDimensions, MoveCommandRequested, NewDay, PlayerRosterEntry, PlayerRosterSnapshot,
    PlayerRosterStats, PostMoveAction, ProductionOption, ProductionOptionsChanged, ProductionSite,
    RefusalReason, ReplayLoaded, ReplayLoadedPlayer, ReplayPositionChanged, ReplayViewpointChanged,
    ScreenPoint, TileHoverChanged, TileRect, TileSelected, TileSize, TurnReadinessChanged,
    UnitActionOption, UnitActionsChanged, UnitActionsMenu, UnitInspectionChanged, UnitOrder,
    UnloadCommandRequested, ViewMotion, ViewMover,
};
pub use json_plugin::*;
pub use loading::{
    BoardRequest, LiveMatch, LiveMatchPlayer, MapAssetPathResolver, MatchMap, MatchPlayers,
    MovePlannerToLoad, RequestedBoard, StaticAssetPathResolver, request_board,
};
pub use modes::editor::{
    EditorArmy, EditorCommand, EditorCommandQueue, EditorSession, EditorStateChanged,
    editor_document, send_editor_command,
};
pub use modes::planner::{
    AreaStrikePreview, AreaStrikesPreviewed, PlannerAfterStrikes, PlannerEdit, PlannerLuck,
    PlannerSelectedUnit, PlannerSelectionChanged, PreviewedAreaStrike, StruckUnit,
};
pub use modes::play::feed::{LiveFeed, LiveFeedBoard, LiveFeedHeld, LiveFeedReport, LiveKey};
pub use modes::play::lesson::{
    LessonArmy, LessonCapture, LessonCargo, LessonOutcome, LessonReport, LessonSetup, LessonUnit,
    open_lesson, order_lesson, play_lesson, play_lesson_cpu, return_lesson,
};
