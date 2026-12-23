use serde::{Deserialize, Serialize};

/// Global ID used across all games on AWBW
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct AwbwPlayerId(u32);

impl AwbwPlayerId {
    pub const fn new(x: u32) -> Self {
        Self(x)
    }

    pub const fn as_u32(&self) -> u32 {
        self.0
    }
}

/// The ID of the player in a specific game
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct AwbwGamePlayerId(u32);

impl AwbwGamePlayerId {
    pub const fn new(x: u32) -> Self {
        Self(x)
    }

    pub const fn as_u32(&self) -> u32 {
        self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct AwbwGameId(u32);

impl AwbwGameId {
    pub const fn new(x: u32) -> Self {
        Self(x)
    }

    pub const fn as_u32(&self) -> u32 {
        self.0
    }
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, Default,
)]
#[serde(transparent)]
pub struct AwbwUnitId(#[serde(deserialize_with = "crate::de::str_or_u32")] u32);

impl AwbwUnitId {
    pub const fn new(x: u32) -> Self {
        Self(x)
    }

    pub const fn as_u32(&self) -> u32 {
        self.0
    }
}
