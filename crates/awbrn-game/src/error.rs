use std::fmt;

use crate::unit_id::ServerUnitId;

/// Error returned when a command cannot be executed.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum CommandError {
    /// It is not this player's turn.
    NotYourTurn,
    /// The referenced unit does not exist or is not owned by this player.
    InvalidUnit(ServerUnitId),
    /// The unit has already acted this turn.
    UnitAlreadyActed(ServerUnitId),
    /// The movement path is invalid (blocked, too long, wrong terrain).
    InvalidPath { reason: String },
    /// The post-move action is invalid.
    InvalidAction { reason: String },
    /// Insufficient funds to build the requested unit.
    InsufficientFunds { cost: u32, available: u32 },
    /// Insufficient charge to activate the requested power.
    InsufficientPower { cost: u32, available: u32 },
    /// The position cannot produce the requested unit type.
    InvalidBuildLocation,
    /// The game is already over.
    GameOver,
}

impl CommandError {
    /// What the seat that sent the refused command is told.
    ///
    /// The `Display` text is for the host's own log: a refused path or action
    /// carries AWVM's whole violation, and a violation is read off the
    /// authority's state, which holds everything fog hides. AWVM takes care
    /// that a violation discloses nothing the player could not see, but the
    /// text a client is sent should not rest on every rule getting that right,
    /// so a refused path or action is told by its kind alone. The rest name
    /// only the unit the seat itself named, and its own funds and power.
    pub fn seat_message(&self) -> String {
        match self {
            Self::InvalidPath { .. } => "invalid path".to_owned(),
            Self::InvalidAction { .. } => "invalid action".to_owned(),
            Self::NotYourTurn
            | Self::InvalidUnit(_)
            | Self::UnitAlreadyActed(_)
            | Self::InsufficientFunds { .. }
            | Self::InsufficientPower { .. }
            | Self::InvalidBuildLocation
            | Self::GameOver => self.to_string(),
        }
    }
}

impl fmt::Display for CommandError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotYourTurn => write!(f, "it is not your turn"),
            Self::InvalidUnit(id) => write!(f, "invalid unit {}", id.0),
            Self::UnitAlreadyActed(id) => write!(f, "unit {} has already acted", id.0),
            Self::InvalidPath { reason } => write!(f, "invalid path: {reason}"),
            Self::InvalidAction { reason } => write!(f, "invalid action: {reason}"),
            Self::InsufficientFunds { cost, available } => {
                write!(f, "insufficient funds: need {cost}, have {available}")
            }
            Self::InsufficientPower { cost, available } => {
                write!(f, "insufficient power: need {cost}, have {available}")
            }
            Self::InvalidBuildLocation => write!(f, "invalid build location"),
            Self::GameOver => write!(f, "game is over"),
        }
    }
}

impl std::error::Error for CommandError {}
