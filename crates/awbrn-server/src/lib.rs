pub mod ai;
#[cfg(target_family = "wasm")]
mod console_writer;
pub mod map_image;
mod player;
pub mod replay;
pub mod results;
pub mod review;
mod seat_command;
pub mod server;
mod state;
#[cfg(any(target_family = "wasm", test))]
mod subscriber;
#[cfg(target_family = "wasm")]
mod wasm;

pub use ai::{MAX_COMMANDS_PER_TURN, play_ai_turn};
pub use awbrn_ai::{AiProfile, AiTier, profile as ai_profile, profile_for_tier};
pub use awbrn_game::{
    CommandError, GameCommand, GameSetup, MatchSeed, PlayerId, PlayerSetup, PostMoveAction,
    PowerLevel, ReplayEventError, ServerUnitId, SetupError, StoredActionEvent, state_from_setup,
};
pub use awbrn_types::Co;
pub use player::PlayerRegistry;
pub use replay::{ReplayError, reconstruct_from_events};
pub use results::{MatchResults, SeatOutcome, SeatResult, SeatResultReason};
pub use review::{Arrival, Boundary, MatchReview, ReviewError, SeatSteps};
pub use seat_command::{SeatCommandError, read_seat_command};
pub use server::{GameServer, ObservedStep, Viewer};
pub use state::ServerGameState;
#[cfg(target_family = "wasm")]
pub use wasm::{LogLevel, LoggingOptions, WasmMatch, WasmMatchReview, init_logging};
