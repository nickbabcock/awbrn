//! What a seat may send, read from what it wrote.
//!
//! A seat's command arrives as whatever the far end of a websocket wrote. The
//! stored log is read with [`GameCommand`]'s own `Deserialize`, which is
//! lenient the way serde is: it takes an array for an object, drops a field it
//! does not know, and reads a `null` action as none. That leniency is harmless
//! in a log the host wrote itself, and it has to stay so that every log ever
//! written still replays. It is not harmless at the edge, where a check the
//! host makes on the message's own shape can be stepped around by writing the
//! same command another way. So a seat's command is held to the one spelling
//! the log records, and the host-only command is refused here, on the command
//! as read, whatever it was written as.

use awbrn_game::GameCommand;
use serde::Deserialize;
use serde_json::Value;

use crate::GameServer;

/// Why a seat's command was refused before it reached the match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeatCommandError {
    /// It is not a command at all.
    Malformed(String),
    /// It reads as a command, but not as the match writes one: an array for
    /// an object, a field the command does not have, or a `null` for a value
    /// left out.
    NotCanonical,
    /// Only the host gives this command.
    HostOnly,
    /// A move names more steps than the board has tiles, which no move can
    /// take without revisiting one or leaving the board.
    PathTooLong { length: usize, limit: usize },
}

impl std::fmt::Display for SeatCommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Malformed(reason) => f.write_str(reason),
            Self::NotCanonical => {
                f.write_str("command is not written the way the match records it")
            }
            Self::HostOnly => f.write_str("only the server may time a seat out"),
            Self::PathTooLong { length, limit } => write!(
                f,
                "path has {length} steps, more than the {limit} tiles on the board"
            ),
        }
    }
}

impl std::error::Error for SeatCommandError {}

/// Read a command a seat sent to `server`'s match.
///
/// Accepted is exactly what the match would write to its log for the same
/// command, so the command a seat sends and the one the log keeps are the same
/// text. Anything but an object is refused unread, and the length of a move's
/// path is bounded before anything else is read of it.
pub fn read_seat_command(
    server: &GameServer,
    value: &Value,
) -> Result<GameCommand, SeatCommandError> {
    // Every command is an object. Anything else is refused before it is
    // read, which would walk all of it, an array's path too.
    if !value.is_object() {
        return Err(SeatCommandError::NotCanonical);
    }
    if let Some(steps) = value.get("path").and_then(Value::as_array) {
        check_path_length(server, steps.len())?;
    }

    let command = GameCommand::deserialize(value)
        .map_err(|error| SeatCommandError::Malformed(error.to_string()))?;

    if matches!(command, GameCommand::Timeout) {
        return Err(SeatCommandError::HostOnly);
    }

    let canonical = serde_json::to_value(&command)
        .map_err(|error| SeatCommandError::Malformed(error.to_string()))?;
    if canonical != *value {
        return Err(SeatCommandError::NotCanonical);
    }

    Ok(command)
}

/// Refuse a path of `length` steps when it has more than the board has tiles.
///
/// No move takes more steps than that without revisiting a tile or leaving the
/// board, so a longer one is refused before a step of it is read.
pub(crate) fn check_path_length(
    server: &GameServer,
    length: usize,
) -> Result<(), SeatCommandError> {
    let board = &server.state().board;
    let limit = usize::from(board.width()) * usize::from(board.height());
    if length > limit {
        return Err(SeatCommandError::PathTooLong { length, limit });
    }
    Ok(())
}
