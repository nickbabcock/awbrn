use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};

use crate::{
    BridgeType, Faction, GameplayTerrain, MissileSiloStatus, PipeRubbleType, PipeSeamType,
    PipeType, PlayerFaction, Property, RiverType, RoadType, ShoalType,
};

/// Main terrain type enum that categorizes terrain by its primary function
///
/// Ref: <https://awbw.amarriner.com/terrain_map.php>
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AwbwTerrain {
    Plain,
    Mountain,
    Wood,
    River(RiverType),
    Road(RoadType),
    Bridge(BridgeType),
    Sea,
    Shoal(ShoalType),
    Reef,
    Property(Property),
    Pipe(PipeType),
    MissileSilo(MissileSiloStatus),
    PipeSeam(PipeSeamType),
    PipeRubble(PipeRubbleType),
    Teleporter,
}

/// Base code point for lossless fallback glyphs (start of Latin Extended-A,
/// `U+0100`). Terrain ids are `1..=223`, so glyphs land in `U+0101..=U+01DF` — all
/// assigned, letter-like, and disjoint from the ASCII [`AwbwTerrain::awbw_symbol`]
/// range, keeping [`AwbwTerrain::symbol`] injective.
const LOSSLESS_SYMBOL_BASE: u32 = 0x0100;

impl AwbwTerrain {
    /// Get a unique, lossless glyph for this terrain.
    ///
    /// Reuses [`Self::awbw_symbol`] where the AWBW text format defines one (so
    /// common maps stay readable in ASCII); every other terrain — exotic faction
    /// properties, player-owned com towers/labs, teleporters — maps to a distinct
    /// glyph in the Latin Extended range, derived from its unique terrain id. The
    /// mapping is total and injective, so a rendered grid round-trips through
    /// [`Self::from_symbol`].
    pub fn symbol(&self) -> char {
        self.awbw_symbol().unwrap_or_else(|| {
            char::from_u32(LOSSLESS_SYMBOL_BASE + self.id().0 as u32)
                .expect("terrain id maps into the Latin Extended block")
        })
    }

    /// Inverse of [`Self::symbol`]: recover the terrain from a lossless glyph.
    pub fn from_symbol(c: char) -> Option<AwbwTerrain> {
        if c.is_ascii() {
            // ASCII glyphs come from `awbw_symbol`; reverse that small mapping.
            (1u8..=u8::MAX)
                .filter_map(|id| AwbwTerrain::try_from(id).ok())
                .find(|terrain| terrain.awbw_symbol() == Some(c))
        } else {
            // Non-ASCII glyphs are `LOSSLESS_SYMBOL_BASE + id`; invert directly.
            let id = u8::try_from((c as u32).checked_sub(LOSSLESS_SYMBOL_BASE)?).ok()?;
            let terrain = AwbwTerrain::try_from(id).ok()?;
            // Confirm this terrain actually uses the fallback glyph (no AWBW symbol),
            // so the inverse stays exact.
            (terrain.symbol() == c).then_some(terrain)
        }
    }

    /// Get the name of this terrain
    pub const fn name(&self) -> &'static str {
        match self {
            // Basic terrains
            AwbwTerrain::Plain => "Plain",
            AwbwTerrain::Mountain => "Mountain",
            AwbwTerrain::Wood => "Wood",

            // Rivers
            AwbwTerrain::River(RiverType::Horizontal) => "HRiver",
            AwbwTerrain::River(RiverType::Vertical) => "VRiver",
            AwbwTerrain::River(RiverType::Cross) => "CRiver",
            AwbwTerrain::River(RiverType::ES) => "ESRiver",
            AwbwTerrain::River(RiverType::SW) => "SWRiver",
            AwbwTerrain::River(RiverType::WN) => "WNRiver",
            AwbwTerrain::River(RiverType::NE) => "NERiver",
            AwbwTerrain::River(RiverType::ESW) => "ESWRiver",
            AwbwTerrain::River(RiverType::SWN) => "SWNRiver",
            AwbwTerrain::River(RiverType::WNE) => "WNERiver",
            AwbwTerrain::River(RiverType::NES) => "NESRiver",

            // Roads
            AwbwTerrain::Road(RoadType::Horizontal) => "HRoad",
            AwbwTerrain::Road(RoadType::Vertical) => "VRoad",
            AwbwTerrain::Road(RoadType::Cross) => "CRoad",
            AwbwTerrain::Road(RoadType::ES) => "ESRoad",
            AwbwTerrain::Road(RoadType::SW) => "SWRoad",
            AwbwTerrain::Road(RoadType::WN) => "WNRoad",
            AwbwTerrain::Road(RoadType::NE) => "NERoad",
            AwbwTerrain::Road(RoadType::ESW) => "ESWRoad",
            AwbwTerrain::Road(RoadType::SWN) => "SWNRoad",
            AwbwTerrain::Road(RoadType::WNE) => "WNERoad",
            AwbwTerrain::Road(RoadType::NES) => "NESRoad",

            // Bridges
            AwbwTerrain::Bridge(BridgeType::Horizontal) => "HBridge",
            AwbwTerrain::Bridge(BridgeType::Vertical) => "VBridge",

            // Sea and coastal
            AwbwTerrain::Sea => "Sea",
            AwbwTerrain::Shoal(ShoalType::Horizontal) => "HShoal",
            AwbwTerrain::Shoal(ShoalType::HorizontalNorth) => "HShoalN",
            AwbwTerrain::Shoal(ShoalType::Vertical) => "VShoal",
            AwbwTerrain::Shoal(ShoalType::VerticalEast) => "VShoalE",
            AwbwTerrain::Reef => "Reef",

            AwbwTerrain::Property(x) => x.name(),

            // Pipes
            AwbwTerrain::Pipe(PipeType::Vertical) => "VPipe",
            AwbwTerrain::Pipe(PipeType::Horizontal) => "HPipe",
            AwbwTerrain::Pipe(PipeType::NE) => "NEPipe",
            AwbwTerrain::Pipe(PipeType::ES) => "ESPipe",
            AwbwTerrain::Pipe(PipeType::SW) => "SWPipe",
            AwbwTerrain::Pipe(PipeType::WN) => "WNPipe",
            AwbwTerrain::Pipe(PipeType::NorthEnd) => "NPipe End",
            AwbwTerrain::Pipe(PipeType::EastEnd) => "EPipe End",
            AwbwTerrain::Pipe(PipeType::SouthEnd) => "SPipe End",
            AwbwTerrain::Pipe(PipeType::WestEnd) => "WPipe End",

            // Missile silos
            AwbwTerrain::MissileSilo(MissileSiloStatus::Loaded) => "Missile Silo",
            AwbwTerrain::MissileSilo(MissileSiloStatus::Unloaded) => "Missile Silo Empty",

            // Pipe seams and rubble
            AwbwTerrain::PipeSeam(PipeSeamType::Horizontal) => "HPipe Seam",
            AwbwTerrain::PipeSeam(PipeSeamType::Vertical) => "VPipe Seam",
            AwbwTerrain::PipeRubble(PipeRubbleType::Horizontal) => "HPipe Rubble",
            AwbwTerrain::PipeRubble(PipeRubbleType::Vertical) => "VPipe Rubble",

            // Teleporter
            AwbwTerrain::Teleporter => "Teleporter",
        }
    }

    /// Get the ID of terrain
    pub fn id(&self) -> AwbwTerrainId {
        AwbwTerrainId::from(*self)
    }

    /// Get the faction that owns this property (if applicable)
    pub fn owner(&self) -> Option<Faction> {
        match self {
            AwbwTerrain::Property(property_type) => Some(match property_type {
                Property::City(faction) => *faction,
                Property::Base(faction) => *faction,
                Property::Airport(faction) => *faction,
                Property::Port(faction) => *faction,
                Property::HQ(faction) => Faction::Player(*faction),
                Property::ComTower(faction) => *faction,
                Property::Lab(faction) => *faction,
            }),
            _ => None,
        }
    }

    /// Check if a property is an HQ
    pub fn is_hq(&self) -> bool {
        matches!(self, AwbwTerrain::Property(Property::HQ(_)))
    }

    /// Get defense stars for the terrain (0-4 stars)
    pub fn defense_stars(&self) -> u8 {
        match self.gameplay_type() {
            GameplayTerrain::Plain => 1,
            GameplayTerrain::Mountain => 4,
            GameplayTerrain::Wood => 2,
            GameplayTerrain::River => 0,
            GameplayTerrain::Road => 0,
            GameplayTerrain::Bridge => 0,
            GameplayTerrain::Sea => 0,
            GameplayTerrain::Shoal => 0,
            GameplayTerrain::Reef => 1,
            GameplayTerrain::Property(property_category) => match property_category {
                Property::HQ(_) => 4,
                _ => 3,
            },
            GameplayTerrain::Pipe => 1,
            GameplayTerrain::PipeSeam => 1,
            GameplayTerrain::PipeRubble => 1,
            GameplayTerrain::MissileSilo(_) => 3,
            GameplayTerrain::Teleporter => 0,
        }
    }

    /// Check if terrain can be occupied by ground units
    pub fn is_land(&self) -> bool {
        !matches!(
            self.gameplay_type(),
            GameplayTerrain::River | GameplayTerrain::Sea
        )
    }

    /// Whether a shore drawn beside this terrain is drawn against land.
    ///
    /// A bridge, a river, a reef, the sea and a shoal are all water where a
    /// coastline is concerned, whatever a unit that stands on them can do.
    /// This is not [`AwbwTerrain::is_land`], which answers the movement
    /// question: that rule calls a bridge, a reef and a shoal land.
    pub const fn is_shore_land(&self) -> bool {
        !matches!(
            self,
            AwbwTerrain::Bridge(_)
                | AwbwTerrain::River(_)
                | AwbwTerrain::Reef
                | AwbwTerrain::Sea
                | AwbwTerrain::Shoal(_)
        )
    }

    /// Check if terrain can be occupied by naval units
    pub fn is_sea(&self) -> bool {
        matches!(
            self.gameplay_type(),
            GameplayTerrain::Sea | GameplayTerrain::Property(Property::Port(_))
        )
    }

    /// Check if terrain can be captured by infantry
    pub fn is_capturable(&self) -> bool {
        matches!(self, AwbwTerrain::Property(_))
    }

    /// The kind of terrain, with no drawing detail and no owner.
    ///
    /// [`AwbwTerrain::name`] names the tile the map format writes, down to the
    /// direction a shoal faces and the army that holds a headquarters. This
    /// names the terrain itself: `Shoal`, `HQ`.
    pub fn type_name(&self) -> &'static str {
        self.gameplay_type().type_name()
    }

    /// Get the gameplay-relevant terrain type
    pub fn gameplay_type(&self) -> GameplayTerrain {
        match self {
            AwbwTerrain::Plain => GameplayTerrain::Plain,
            AwbwTerrain::Mountain => GameplayTerrain::Mountain,
            AwbwTerrain::Wood => GameplayTerrain::Wood,
            AwbwTerrain::River(_) => GameplayTerrain::River,
            AwbwTerrain::Road(_) => GameplayTerrain::Road,
            AwbwTerrain::Bridge(_) => GameplayTerrain::Bridge,
            AwbwTerrain::Sea => GameplayTerrain::Sea,
            AwbwTerrain::Shoal(_) => GameplayTerrain::Shoal,
            AwbwTerrain::Reef => GameplayTerrain::Reef,
            AwbwTerrain::Property(property) => GameplayTerrain::Property(match property {
                Property::City(faction) => Property::City(*faction),
                Property::Base(faction) => Property::Base(*faction),
                Property::Airport(faction) => Property::Airport(*faction),
                Property::Port(faction) => Property::Port(*faction),
                Property::HQ(faction) => Property::HQ(*faction),
                Property::ComTower(faction) => Property::ComTower(*faction),
                Property::Lab(faction) => Property::Lab(*faction),
            }),
            AwbwTerrain::Pipe(_) => GameplayTerrain::Pipe,
            AwbwTerrain::PipeSeam(_) => GameplayTerrain::PipeSeam,
            AwbwTerrain::PipeRubble(_) => GameplayTerrain::PipeRubble,
            AwbwTerrain::MissileSilo(status) => GameplayTerrain::MissileSilo(*status),
            AwbwTerrain::Teleporter => GameplayTerrain::Teleporter,
        }
    }
}

/// Custom deserializer implementation to handle deserializing terrain from numeric IDs
impl<'de> Deserialize<'de> for AwbwTerrain {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        // First try to deserialize as a u8
        let value = u8::deserialize(deserializer)?;

        // Then use our TryFrom<u8> implementation
        AwbwTerrain::try_from(value).map_err(serde::de::Error::custom)
    }
}

impl Serialize for AwbwTerrain {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_u8(self.id().0)
    }
}

/// Newtype wrapper around u8 for terrain ID
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AwbwTerrainId(u8);

impl AwbwTerrainId {
    /// Create a new Terrain with the given ID
    pub const fn new(id: u8) -> Self {
        Self(id)
    }

    /// Return the numeric AWBW terrain ID.
    pub const fn get(self) -> u8 {
        self.0
    }
}

/// Error type for converting from u8 to terrain types
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TryFromTerrainError {
    InvalidId(u8),
}

impl fmt::Display for TryFromTerrainError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TryFromTerrainError::InvalidId(id) => write!(f, "Invalid terrain ID: {}", id),
        }
    }
}

impl std::error::Error for TryFromTerrainError {}

impl TryFromTerrainError {
    pub fn invalid_id(&self) -> u8 {
        match self {
            TryFromTerrainError::InvalidId(id) => *id,
        }
    }
}

/// Generates the id and symbol lookups from one list of `id => terrain` rows,
/// with the AWBW text-format symbol after the terrain where there is one.
macro_rules! terrain_ids {
    ($($id:literal => $variant:ident $(($($detail:tt)*))? $(, $symbol:literal)?;)*) => {
        impl AwbwTerrain {
            /// Get the AWBW text-format symbol character for this terrain, if one exists.
            ///
            /// Only a subset of terrains have an AWBW symbol — notably just the 7 classic
            /// symbol-capable factions (Orange Star, Blue Moon, Green Earth, Yellow Comet,
            /// Red Fire, Grey Sky, Black Hole) plus Neutral; everything else returns
            /// `None`. For a total, lossless glyph use [`Self::symbol`].
            pub fn awbw_symbol(&self) -> Option<char> {
                match self {
                    $(AwbwTerrain::$variant $(($($detail)*))? => [$($symbol)?].first().copied(),)*
                }
            }
        }

        impl From<AwbwTerrain> for AwbwTerrainId {
            fn from(terrain: AwbwTerrain) -> Self {
                match terrain {
                    $(AwbwTerrain::$variant $(($($detail)*))? => AwbwTerrainId($id),)*
                }
            }
        }

        impl TryFrom<u8> for AwbwTerrain {
            type Error = TryFromTerrainError;

            fn try_from(id: u8) -> Result<Self, Self::Error> {
                match id {
                    $($id => Ok(AwbwTerrain::$variant $(($($detail)*))?),)*
                    _ => Err(TryFromTerrainError::InvalidId(id)),
                }
            }
        }
    };
}

terrain_ids! {
    // Basic terrains
    1 => Plain, '.';
    2 => Mountain, '^';
    3 => Wood, '@';

    // Rivers
    4 => River(RiverType::Horizontal), '{';
    5 => River(RiverType::Vertical), '}';
    6 => River(RiverType::Cross), '~';
    7 => River(RiverType::ES), 'I';
    8 => River(RiverType::SW), 'J';
    9 => River(RiverType::WN), 'K';
    10 => River(RiverType::NE), 'L';
    11 => River(RiverType::ESW), 'M';
    12 => River(RiverType::SWN), 'N';
    13 => River(RiverType::WNE), 'O';
    14 => River(RiverType::NES), 'P';

    // Roads
    15 => Road(RoadType::Horizontal), '-';
    16 => Road(RoadType::Vertical), '=';
    17 => Road(RoadType::Cross), '+';
    18 => Road(RoadType::ES), 'A';
    19 => Road(RoadType::SW), 'B';
    20 => Road(RoadType::WN), 'C';
    21 => Road(RoadType::NE), 'D';
    22 => Road(RoadType::ESW), 'E';
    23 => Road(RoadType::SWN), 'F';
    24 => Road(RoadType::WNE), 'G';
    25 => Road(RoadType::NES), 'H';

    // Bridges
    26 => Bridge(BridgeType::Horizontal), '[';
    27 => Bridge(BridgeType::Vertical), ']';

    // Sea
    28 => Sea, ',';

    // Shoals
    29 => Shoal(ShoalType::Horizontal), '<';
    30 => Shoal(ShoalType::HorizontalNorth), '(';
    31 => Shoal(ShoalType::Vertical), '>';
    32 => Shoal(ShoalType::VerticalEast), ')';
    33 => Reef, '%';

    // Properties
    34 => Property(Property::City(Faction::Neutral)), 'a';
    35 => Property(Property::Base(Faction::Neutral)), 'b';
    36 => Property(Property::Airport(Faction::Neutral)), 'c';
    37 => Property(Property::Port(Faction::Neutral)), 'd';

    // Orange Star properties
    38 => Property(Property::City(Faction::Player(PlayerFaction::OrangeStar))), 'e';
    39 => Property(Property::Base(Faction::Player(PlayerFaction::OrangeStar))), 'f';
    40 => Property(Property::Airport(Faction::Player(PlayerFaction::OrangeStar))), 'g';
    41 => Property(Property::Port(Faction::Player(PlayerFaction::OrangeStar))), 'h';
    42 => Property(Property::HQ(PlayerFaction::OrangeStar)), 'i';

    // Blue Moon properties
    43 => Property(Property::City(Faction::Player(PlayerFaction::BlueMoon))), 'j';
    44 => Property(Property::Base(Faction::Player(PlayerFaction::BlueMoon))), 'l';
    45 => Property(Property::Airport(Faction::Player(PlayerFaction::BlueMoon))), 'm';
    46 => Property(Property::Port(Faction::Player(PlayerFaction::BlueMoon))), 'n';
    47 => Property(Property::HQ(PlayerFaction::BlueMoon)), 'o';

    // Green Earth properties
    48 => Property(Property::City(Faction::Player(PlayerFaction::GreenEarth))), 'p';
    49 => Property(Property::Base(Faction::Player(PlayerFaction::GreenEarth))), 'q';
    50 => Property(Property::Airport(Faction::Player(PlayerFaction::GreenEarth))), 'r';
    51 => Property(Property::Port(Faction::Player(PlayerFaction::GreenEarth))), 's';
    52 => Property(Property::HQ(PlayerFaction::GreenEarth)), 't';

    // Yellow Comet properties
    53 => Property(Property::City(Faction::Player(PlayerFaction::YellowComet))), 'u';
    54 => Property(Property::Base(Faction::Player(PlayerFaction::YellowComet))), 'v';
    55 => Property(Property::Airport(Faction::Player(PlayerFaction::YellowComet))), 'w';
    56 => Property(Property::Port(Faction::Player(PlayerFaction::YellowComet))), 'x';
    57 => Property(Property::HQ(PlayerFaction::YellowComet)), 'y';

    // Red Fire properties
    81 => Property(Property::City(Faction::Player(PlayerFaction::RedFire))), 'U';
    82 => Property(Property::Base(Faction::Player(PlayerFaction::RedFire))), 'T';
    83 => Property(Property::Airport(Faction::Player(PlayerFaction::RedFire))), 'S';
    84 => Property(Property::Port(Faction::Player(PlayerFaction::RedFire))), 'R';
    85 => Property(Property::HQ(PlayerFaction::RedFire)), 'Q';

    // Grey Sky properties
    86 => Property(Property::City(Faction::Player(PlayerFaction::GreySky))), 'Z';
    87 => Property(Property::Base(Faction::Player(PlayerFaction::GreySky))), 'Y';
    88 => Property(Property::Airport(Faction::Player(PlayerFaction::GreySky))), 'X';
    89 => Property(Property::Port(Faction::Player(PlayerFaction::GreySky))), 'W';
    90 => Property(Property::HQ(PlayerFaction::GreySky)), 'V';

    // Black Hole properties
    91 => Property(Property::City(Faction::Player(PlayerFaction::BlackHole))), '1';
    92 => Property(Property::Base(Faction::Player(PlayerFaction::BlackHole))), '2';
    93 => Property(Property::Airport(Faction::Player(PlayerFaction::BlackHole))), '3';
    94 => Property(Property::Port(Faction::Player(PlayerFaction::BlackHole))), '4';
    95 => Property(Property::HQ(PlayerFaction::BlackHole)), '5';

    // Brown Desert properties
    96 => Property(Property::City(Faction::Player(PlayerFaction::BrownDesert)));
    97 => Property(Property::Base(Faction::Player(PlayerFaction::BrownDesert)));
    98 => Property(Property::Airport(Faction::Player(PlayerFaction::BrownDesert)));
    99 => Property(Property::Port(Faction::Player(PlayerFaction::BrownDesert)));
    100 => Property(Property::HQ(PlayerFaction::BrownDesert));

    // Pipes
    101 => Pipe(PipeType::Vertical), 'k';
    102 => Pipe(PipeType::Horizontal), 'z';
    103 => Pipe(PipeType::NE), '!';
    104 => Pipe(PipeType::ES), '#';
    105 => Pipe(PipeType::SW), '$';
    106 => Pipe(PipeType::WN), '&';
    107 => Pipe(PipeType::NorthEnd), '*';
    108 => Pipe(PipeType::EastEnd), '|';
    109 => Pipe(PipeType::SouthEnd), '`';
    110 => Pipe(PipeType::WestEnd), '\'';

    // Missile Silos
    111 => MissileSilo(MissileSiloStatus::Loaded), '"';
    112 => MissileSilo(MissileSiloStatus::Unloaded), ';';

    // Pipe Seams
    113 => PipeSeam(PipeSeamType::Horizontal), ':';
    114 => PipeSeam(PipeSeamType::Vertical), '?';

    // Pipe Rubble
    115 => PipeRubble(PipeRubbleType::Horizontal), '/';
    116 => PipeRubble(PipeRubbleType::Vertical), '0';

    // Amber Blossom properties
    117 => Property(Property::Airport(Faction::Player(PlayerFaction::AmberBlossom)));
    118 => Property(Property::Base(Faction::Player(PlayerFaction::AmberBlossom)));
    119 => Property(Property::City(Faction::Player(PlayerFaction::AmberBlossom)));
    120 => Property(Property::HQ(PlayerFaction::AmberBlossom));
    121 => Property(Property::Port(Faction::Player(PlayerFaction::AmberBlossom)));

    // Jade Sun properties
    122 => Property(Property::Airport(Faction::Player(PlayerFaction::JadeSun)));
    123 => Property(Property::Base(Faction::Player(PlayerFaction::JadeSun)));
    124 => Property(Property::City(Faction::Player(PlayerFaction::JadeSun)));
    125 => Property(Property::HQ(PlayerFaction::JadeSun));
    126 => Property(Property::Port(Faction::Player(PlayerFaction::JadeSun)));

    // Com Towers
    127 => Property(Property::ComTower(Faction::Player(PlayerFaction::AmberBlossom)));
    128 => Property(Property::ComTower(Faction::Player(PlayerFaction::BlackHole)));
    129 => Property(Property::ComTower(Faction::Player(PlayerFaction::BlueMoon)));
    130 => Property(Property::ComTower(Faction::Player(PlayerFaction::BrownDesert)));
    131 => Property(Property::ComTower(Faction::Player(PlayerFaction::GreenEarth)));
    132 => Property(Property::ComTower(Faction::Player(PlayerFaction::JadeSun)));
    133 => Property(Property::ComTower(Faction::Neutral)), '_';
    134 => Property(Property::ComTower(Faction::Player(PlayerFaction::OrangeStar)));
    135 => Property(Property::ComTower(Faction::Player(PlayerFaction::RedFire)));
    136 => Property(Property::ComTower(Faction::Player(PlayerFaction::YellowComet)));
    137 => Property(Property::ComTower(Faction::Player(PlayerFaction::GreySky)));

    // Labs
    138 => Property(Property::Lab(Faction::Player(PlayerFaction::AmberBlossom)));
    139 => Property(Property::Lab(Faction::Player(PlayerFaction::BlackHole)));
    140 => Property(Property::Lab(Faction::Player(PlayerFaction::BlueMoon)));
    141 => Property(Property::Lab(Faction::Player(PlayerFaction::BrownDesert)));
    142 => Property(Property::Lab(Faction::Player(PlayerFaction::GreenEarth)));
    143 => Property(Property::Lab(Faction::Player(PlayerFaction::GreySky)));
    144 => Property(Property::Lab(Faction::Player(PlayerFaction::JadeSun)));
    145 => Property(Property::Lab(Faction::Neutral)), '6';
    146 => Property(Property::Lab(Faction::Player(PlayerFaction::OrangeStar)));
    147 => Property(Property::Lab(Faction::Player(PlayerFaction::RedFire)));
    148 => Property(Property::Lab(Faction::Player(PlayerFaction::YellowComet)));

    // Cobalt Ice properties
    149 => Property(Property::Airport(Faction::Player(PlayerFaction::CobaltIce)));
    150 => Property(Property::Base(Faction::Player(PlayerFaction::CobaltIce)));
    151 => Property(Property::City(Faction::Player(PlayerFaction::CobaltIce)));
    152 => Property(Property::ComTower(Faction::Player(PlayerFaction::CobaltIce)));
    153 => Property(Property::HQ(PlayerFaction::CobaltIce));
    154 => Property(Property::Lab(Faction::Player(PlayerFaction::CobaltIce)));
    155 => Property(Property::Port(Faction::Player(PlayerFaction::CobaltIce)));

    // Pink Cosmos properties
    156 => Property(Property::Airport(Faction::Player(PlayerFaction::PinkCosmos)));
    157 => Property(Property::Base(Faction::Player(PlayerFaction::PinkCosmos)));
    158 => Property(Property::City(Faction::Player(PlayerFaction::PinkCosmos)));
    159 => Property(Property::ComTower(Faction::Player(PlayerFaction::PinkCosmos)));
    160 => Property(Property::HQ(PlayerFaction::PinkCosmos));
    161 => Property(Property::Lab(Faction::Player(PlayerFaction::PinkCosmos)));
    162 => Property(Property::Port(Faction::Player(PlayerFaction::PinkCosmos)));

    // Teal Galaxy properties
    163 => Property(Property::Airport(Faction::Player(PlayerFaction::TealGalaxy)));
    164 => Property(Property::Base(Faction::Player(PlayerFaction::TealGalaxy)));
    165 => Property(Property::City(Faction::Player(PlayerFaction::TealGalaxy)));
    166 => Property(Property::ComTower(Faction::Player(PlayerFaction::TealGalaxy)));
    167 => Property(Property::HQ(PlayerFaction::TealGalaxy));
    168 => Property(Property::Lab(Faction::Player(PlayerFaction::TealGalaxy)));
    169 => Property(Property::Port(Faction::Player(PlayerFaction::TealGalaxy)));

    // Purple Lightning properties
    170 => Property(Property::Airport(Faction::Player(PlayerFaction::PurpleLightning)));
    171 => Property(Property::Base(Faction::Player(PlayerFaction::PurpleLightning)));
    172 => Property(Property::City(Faction::Player(PlayerFaction::PurpleLightning)));
    173 => Property(Property::ComTower(Faction::Player(PlayerFaction::PurpleLightning)));
    174 => Property(Property::HQ(PlayerFaction::PurpleLightning));
    175 => Property(Property::Lab(Faction::Player(PlayerFaction::PurpleLightning)));
    176 => Property(Property::Port(Faction::Player(PlayerFaction::PurpleLightning)));

    // Teleporter
    195 => Teleporter;

    // Acid Rain properties
    181 => Property(Property::Airport(Faction::Player(PlayerFaction::AcidRain)));
    182 => Property(Property::Base(Faction::Player(PlayerFaction::AcidRain)));
    183 => Property(Property::City(Faction::Player(PlayerFaction::AcidRain)));
    184 => Property(Property::ComTower(Faction::Player(PlayerFaction::AcidRain)));
    185 => Property(Property::HQ(PlayerFaction::AcidRain));
    186 => Property(Property::Lab(Faction::Player(PlayerFaction::AcidRain)));
    187 => Property(Property::Port(Faction::Player(PlayerFaction::AcidRain)));

    // White Nova properties
    188 => Property(Property::Airport(Faction::Player(PlayerFaction::WhiteNova)));
    189 => Property(Property::Base(Faction::Player(PlayerFaction::WhiteNova)));
    190 => Property(Property::City(Faction::Player(PlayerFaction::WhiteNova)));
    191 => Property(Property::ComTower(Faction::Player(PlayerFaction::WhiteNova)));
    192 => Property(Property::HQ(PlayerFaction::WhiteNova));
    193 => Property(Property::Lab(Faction::Player(PlayerFaction::WhiteNova)));
    194 => Property(Property::Port(Faction::Player(PlayerFaction::WhiteNova)));

    // Azure Asteroid properties
    196 => Property(Property::Airport(Faction::Player(PlayerFaction::AzureAsteroid)));
    197 => Property(Property::Base(Faction::Player(PlayerFaction::AzureAsteroid)));
    198 => Property(Property::City(Faction::Player(PlayerFaction::AzureAsteroid)));
    199 => Property(Property::ComTower(Faction::Player(PlayerFaction::AzureAsteroid)));
    200 => Property(Property::HQ(PlayerFaction::AzureAsteroid));
    201 => Property(Property::Lab(Faction::Player(PlayerFaction::AzureAsteroid)));
    202 => Property(Property::Port(Faction::Player(PlayerFaction::AzureAsteroid)));

    // Noir Eclipse properties
    203 => Property(Property::Airport(Faction::Player(PlayerFaction::NoirEclipse)));
    204 => Property(Property::Base(Faction::Player(PlayerFaction::NoirEclipse)));
    205 => Property(Property::City(Faction::Player(PlayerFaction::NoirEclipse)));
    206 => Property(Property::ComTower(Faction::Player(PlayerFaction::NoirEclipse)));
    207 => Property(Property::HQ(PlayerFaction::NoirEclipse));
    208 => Property(Property::Lab(Faction::Player(PlayerFaction::NoirEclipse)));
    209 => Property(Property::Port(Faction::Player(PlayerFaction::NoirEclipse)));

    // Silver Claw properties
    210 => Property(Property::Airport(Faction::Player(PlayerFaction::SilverClaw)));
    211 => Property(Property::Base(Faction::Player(PlayerFaction::SilverClaw)));
    212 => Property(Property::City(Faction::Player(PlayerFaction::SilverClaw)));
    213 => Property(Property::ComTower(Faction::Player(PlayerFaction::SilverClaw)));
    214 => Property(Property::HQ(PlayerFaction::SilverClaw));
    215 => Property(Property::Lab(Faction::Player(PlayerFaction::SilverClaw)));
    216 => Property(Property::Port(Faction::Player(PlayerFaction::SilverClaw)));

    // Umber Wilds properties
    217 => Property(Property::Airport(Faction::Player(PlayerFaction::UmberWilds)));
    218 => Property(Property::Base(Faction::Player(PlayerFaction::UmberWilds)));
    219 => Property(Property::City(Faction::Player(PlayerFaction::UmberWilds)));
    220 => Property(Property::ComTower(Faction::Player(PlayerFaction::UmberWilds)));
    221 => Property(Property::HQ(PlayerFaction::UmberWilds));
    222 => Property(Property::Lab(Faction::Player(PlayerFaction::UmberWilds)));
    223 => Property(Property::Port(Faction::Player(PlayerFaction::UmberWilds)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_type_name_drops_the_drawing_and_the_owner() {
        assert_eq!(
            AwbwTerrain::Shoal(ShoalType::HorizontalNorth).name(),
            "HShoalN"
        );
        assert_eq!(
            AwbwTerrain::Shoal(ShoalType::HorizontalNorth).type_name(),
            "Shoal"
        );

        let hq = AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar));
        assert_eq!(hq.name(), "Orange Star HQ");
        assert_eq!(hq.type_name(), "HQ");

        assert_eq!(
            AwbwTerrain::Property(Property::City(Faction::Neutral)).type_name(),
            "City"
        );
        assert_eq!(AwbwTerrain::Road(RoadType::ESW).type_name(), "Road");
        // A silo that has fired is still a silo. The tile it is drawn as is
        // what says it has been used.
        assert_eq!(
            AwbwTerrain::MissileSilo(MissileSiloStatus::Unloaded).type_name(),
            "Silo"
        );
    }

    #[test]
    fn test_missile_silo_status() {
        // Test conversion from TerrainType to Terrain ID
        assert_eq!(
            AwbwTerrainId::from(AwbwTerrain::MissileSilo(MissileSiloStatus::Loaded)).0,
            111
        );
        assert_eq!(
            AwbwTerrainId::from(AwbwTerrain::MissileSilo(MissileSiloStatus::Unloaded)).0,
            112
        );

        // Test names
        assert_eq!(
            AwbwTerrain::MissileSilo(MissileSiloStatus::Loaded).name(),
            "Missile Silo"
        );
        assert_eq!(
            AwbwTerrain::MissileSilo(MissileSiloStatus::Unloaded).name(),
            "Missile Silo Empty"
        );
    }

    #[test]
    fn test_terrain_type_name() {
        // Test basic terrain names
        assert_eq!(AwbwTerrain::Plain.name(), "Plain");
        assert_eq!(AwbwTerrain::Mountain.name(), "Mountain");
        assert_eq!(AwbwTerrain::Wood.name(), "Wood");
        assert_eq!(AwbwTerrain::Sea.name(), "Sea");
        assert_eq!(AwbwTerrain::Reef.name(), "Reef");

        // Test river names
        assert_eq!(AwbwTerrain::River(RiverType::Horizontal).name(), "HRiver");
        assert_eq!(AwbwTerrain::River(RiverType::Vertical).name(), "VRiver");

        // Test road names
        assert_eq!(AwbwTerrain::Road(RoadType::Horizontal).name(), "HRoad");
        assert_eq!(AwbwTerrain::Road(RoadType::Vertical).name(), "VRoad");

        // Test bridge names
        assert_eq!(
            AwbwTerrain::Bridge(BridgeType::Horizontal).name(),
            "HBridge"
        );
        assert_eq!(AwbwTerrain::Bridge(BridgeType::Vertical).name(), "VBridge");

        // Test pipe names
        assert_eq!(AwbwTerrain::Pipe(PipeType::Horizontal).name(), "HPipe");
        assert_eq!(AwbwTerrain::Pipe(PipeType::Vertical).name(), "VPipe");
    }

    #[test]
    fn test_property_type_name() {
        // Test neutral properties
        assert_eq!(Property::City(Faction::Neutral).name(), "Neutral City");
        assert_eq!(Property::Base(Faction::Neutral).name(), "Neutral Base");
        assert_eq!(
            Property::Airport(Faction::Neutral).name(),
            "Neutral Airport"
        );
        assert_eq!(Property::Port(Faction::Neutral).name(), "Neutral Port");

        // Test player faction properties
        assert_eq!(
            Property::City(Faction::Player(PlayerFaction::OrangeStar)).name(),
            "Orange Star City"
        );
        assert_eq!(
            Property::Base(Faction::Player(PlayerFaction::BlueMoon)).name(),
            "Blue Moon Base"
        );
        assert_eq!(
            Property::Airport(Faction::Player(PlayerFaction::GreenEarth)).name(),
            "Green Earth Airport"
        );
        assert_eq!(
            Property::Port(Faction::Player(PlayerFaction::YellowComet)).name(),
            "Yellow Comet Port"
        );
        assert_eq!(
            Property::HQ(PlayerFaction::BlackHole).name(),
            "Black Hole HQ"
        );

        // Test that TerrainType correctly delegates to PropertyType.name()
        assert_eq!(
            AwbwTerrain::Property(Property::City(Faction::Player(PlayerFaction::OrangeStar)))
                .name(),
            "Orange Star City"
        );
        assert_eq!(
            AwbwTerrain::Property(Property::HQ(PlayerFaction::BlueMoon)).name(),
            "Blue Moon HQ"
        );
    }

    #[test]
    fn test_player_faction_name() {
        assert_eq!(PlayerFaction::OrangeStar.name(), "Orange Star");
        assert_eq!(PlayerFaction::BlueMoon.name(), "Blue Moon");
        assert_eq!(PlayerFaction::GreenEarth.name(), "Green Earth");
        assert_eq!(PlayerFaction::YellowComet.name(), "Yellow Comet");
        assert_eq!(PlayerFaction::BlackHole.name(), "Black Hole");
    }

    #[test]
    fn test_terrain_owner() {
        // Non-property terrains should have no owner
        assert_eq!(AwbwTerrain::Plain.owner(), None);
        assert_eq!(AwbwTerrain::Mountain.owner(), None);
        assert_eq!(AwbwTerrain::Sea.owner(), None);

        // Properties should have the correct owner
        assert_eq!(
            AwbwTerrain::Property(Property::City(Faction::Neutral)).owner(),
            Some(Faction::Neutral)
        );

        assert_eq!(
            AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)).owner(),
            Some(Faction::Player(PlayerFaction::OrangeStar))
        );

        assert_eq!(
            AwbwTerrain::Property(Property::Airport(Faction::Player(PlayerFaction::BlueMoon)))
                .owner(),
            Some(Faction::Player(PlayerFaction::BlueMoon))
        );
    }

    #[test]
    fn test_terrain_is_hq() {
        // Only HQ properties should return true
        assert!(AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)).is_hq());

        // Other properties should return false
        assert!(!AwbwTerrain::Property(Property::City(Faction::Neutral)).is_hq());
        assert!(
            !AwbwTerrain::Property(Property::Base(Faction::Player(PlayerFaction::BlueMoon)))
                .is_hq()
        );

        // Non-property terrains should return false
        assert!(!AwbwTerrain::Plain.is_hq());
        assert!(!AwbwTerrain::Mountain.is_hq());
        assert!(!AwbwTerrain::Sea.is_hq());
    }

    #[test]
    fn test_terrain_defense_stars() {
        // Test defense stars values
        assert_eq!(AwbwTerrain::Plain.defense_stars(), 1);
        assert_eq!(AwbwTerrain::Mountain.defense_stars(), 4);
        assert_eq!(AwbwTerrain::Wood.defense_stars(), 2);
        assert_eq!(AwbwTerrain::River(RiverType::Horizontal).defense_stars(), 0);
        assert_eq!(AwbwTerrain::Sea.defense_stars(), 0);

        // Properties should have correct defense values
        assert_eq!(
            AwbwTerrain::Property(Property::City(Faction::Neutral)).defense_stars(),
            3
        );
        assert_eq!(
            AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)).defense_stars(),
            4
        );
    }

    #[test]
    fn test_terrain_is_land() {
        // Land terrains
        assert!(AwbwTerrain::Plain.is_land());
        assert!(AwbwTerrain::Mountain.is_land());
        assert!(AwbwTerrain::Wood.is_land());
        assert!(AwbwTerrain::Property(Property::City(Faction::Neutral)).is_land());

        // Non-land terrains
        assert!(!AwbwTerrain::River(RiverType::Horizontal).is_land());
        assert!(!AwbwTerrain::Sea.is_land());
    }

    #[test]
    fn test_terrain_is_sea() {
        // Sea terrains
        assert!(AwbwTerrain::Sea.is_sea());
        assert!(AwbwTerrain::Property(Property::Port(Faction::Neutral)).is_sea());

        // Non-sea terrains
        assert!(!AwbwTerrain::Plain.is_sea());
        assert!(!AwbwTerrain::Mountain.is_sea());
        assert!(!AwbwTerrain::River(RiverType::Horizontal).is_sea());
        assert!(!AwbwTerrain::Property(Property::City(Faction::Neutral)).is_sea());
    }

    #[test]
    fn test_terrain_is_capturable() {
        // Capturable terrains (properties)
        assert!(AwbwTerrain::Property(Property::City(Faction::Neutral)).is_capturable());
        assert!(
            AwbwTerrain::Property(Property::Base(Faction::Player(PlayerFaction::OrangeStar)))
                .is_capturable()
        );
        assert!(AwbwTerrain::Property(Property::HQ(PlayerFaction::BlueMoon)).is_capturable());

        // Non-capturable terrains
        assert!(!AwbwTerrain::Plain.is_capturable());
        assert!(!AwbwTerrain::Mountain.is_capturable());
        assert!(!AwbwTerrain::Sea.is_capturable());
    }

    #[test]
    fn test_terrain_symbol() {
        // Test symbols for various terrain types
        assert_eq!(AwbwTerrain::Plain.awbw_symbol(), Some('.'));
        assert_eq!(AwbwTerrain::Mountain.awbw_symbol(), Some('^'));
        assert_eq!(AwbwTerrain::Wood.awbw_symbol(), Some('@'));
        assert_eq!(AwbwTerrain::Sea.awbw_symbol(), Some(','));

        // Test symbols for properties
        assert_eq!(
            AwbwTerrain::Property(Property::City(Faction::Neutral)).awbw_symbol(),
            Some('a')
        );
        assert_eq!(
            AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)).awbw_symbol(),
            Some('i')
        );

        // Factions without an AWBW symbol fall through to None.
        assert_eq!(
            AwbwTerrain::Property(Property::City(Faction::Player(PlayerFaction::TealGalaxy)))
                .awbw_symbol(),
            None
        );
    }

    #[test]
    fn lossless_symbol_is_total_and_injective() {
        let mut seen = std::collections::HashMap::new();
        for id in 1..=u8::MAX {
            let Ok(terrain) = AwbwTerrain::try_from(id) else {
                continue;
            };
            let glyph = terrain.symbol();
            assert_ne!(glyph, ' ', "{terrain:?} rendered as a space");

            // Reuses the ASCII symbol when one exists, otherwise a Latin Extended glyph.
            match terrain.awbw_symbol() {
                Some(ascii) => assert_eq!(glyph, ascii),
                None => assert!((glyph as u32) >= LOSSLESS_SYMBOL_BASE),
            }

            if let Some(prev) = seen.insert(glyph, terrain) {
                panic!("{glyph:?} used by both {prev:?} and {terrain:?}");
            }

            // Round-trips back to the same terrain.
            assert_eq!(AwbwTerrain::from_symbol(glyph), Some(terrain));
        }
    }

    #[test]
    fn test_gameplay_terrain_type() {
        // Test that gameplay type correctly abstracts visual differences
        assert_eq!(
            AwbwTerrain::River(RiverType::Horizontal).gameplay_type(),
            AwbwTerrain::River(RiverType::Vertical).gameplay_type()
        );

        assert_eq!(
            AwbwTerrain::Road(RoadType::Horizontal).gameplay_type(),
            AwbwTerrain::Road(RoadType::Cross).gameplay_type()
        );

        // Test that gameplay type preserves property categories
        assert_eq!(
            AwbwTerrain::Property(Property::City(Faction::Neutral)).gameplay_type(),
            GameplayTerrain::Property(Property::City(Faction::Neutral))
        );

        assert_eq!(
            AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)).gameplay_type(),
            GameplayTerrain::Property(Property::HQ(PlayerFaction::OrangeStar))
        );

        // Test that MissileSiloStatus is preserved
        assert_eq!(
            AwbwTerrain::MissileSilo(MissileSiloStatus::Loaded).gameplay_type(),
            GameplayTerrain::MissileSilo(MissileSiloStatus::Loaded)
        );

        assert_eq!(
            AwbwTerrain::MissileSilo(MissileSiloStatus::Unloaded).gameplay_type(),
            GameplayTerrain::MissileSilo(MissileSiloStatus::Unloaded)
        );
    }

    #[test]
    fn test_u8_to_terrain_conversion() {
        // Test conversion from u8 to Terrain directly
        assert_eq!(AwbwTerrain::try_from(1).unwrap(), AwbwTerrain::Plain);
        assert_eq!(AwbwTerrain::try_from(2).unwrap(), AwbwTerrain::Mountain);
        assert_eq!(AwbwTerrain::try_from(3).unwrap(), AwbwTerrain::Wood);

        // Test rivers
        assert_eq!(
            AwbwTerrain::try_from(4).unwrap(),
            AwbwTerrain::River(RiverType::Horizontal)
        );
        assert_eq!(
            AwbwTerrain::try_from(14).unwrap(),
            AwbwTerrain::River(RiverType::NES)
        );

        // Test properties
        assert_eq!(
            AwbwTerrain::try_from(34).unwrap(),
            AwbwTerrain::Property(Property::City(Faction::Neutral))
        );
        assert_eq!(
            AwbwTerrain::try_from(42).unwrap(),
            AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar))
        );

        // Test other terrain types
        assert_eq!(AwbwTerrain::try_from(28).unwrap(), AwbwTerrain::Sea);
        assert_eq!(
            AwbwTerrain::try_from(111).unwrap(),
            AwbwTerrain::MissileSilo(MissileSiloStatus::Loaded)
        );

        // Test invalid IDs - specific error types
        assert_eq!(
            AwbwTerrain::try_from(58).unwrap_err(),
            TryFromTerrainError::InvalidId(58)
        );

        // Test round trip conversion (u8 -> Terrain -> TerrainId -> u8)
        for id in [1, 2, 3, 28, 34, 42, 111, 195] {
            let terrain = AwbwTerrain::try_from(id).unwrap();
            let terrain_id = AwbwTerrainId::from(terrain);
            assert_eq!(terrain_id.0, id);
        }
    }

    #[test]
    fn test_terrain_deserialize() {
        use serde_json::from_str;

        // Test deserializing basic terrains
        assert_eq!(from_str::<AwbwTerrain>("1").unwrap(), AwbwTerrain::Plain);
        assert_eq!(from_str::<AwbwTerrain>("2").unwrap(), AwbwTerrain::Mountain);
        assert_eq!(from_str::<AwbwTerrain>("3").unwrap(), AwbwTerrain::Wood);
        assert_eq!(from_str::<AwbwTerrain>("28").unwrap(), AwbwTerrain::Sea);

        // Test deserializing properties
        assert_eq!(
            from_str::<AwbwTerrain>("34").unwrap(),
            AwbwTerrain::Property(Property::City(Faction::Neutral))
        );
        assert_eq!(
            from_str::<AwbwTerrain>("42").unwrap(),
            AwbwTerrain::Property(Property::HQ(PlayerFaction::OrangeStar))
        );

        // Test deserializing special terrains
        assert_eq!(
            from_str::<AwbwTerrain>("111").unwrap(),
            AwbwTerrain::MissileSilo(MissileSiloStatus::Loaded)
        );
        assert_eq!(
            from_str::<AwbwTerrain>("112").unwrap(),
            AwbwTerrain::MissileSilo(MissileSiloStatus::Unloaded)
        );

        // Test deserializing invalid values
        from_str::<AwbwTerrain>("0").unwrap_err();
        from_str::<AwbwTerrain>("999").unwrap_err();
    }

    #[test]
    fn test_terrain_deserialize_in_structs() {
        use serde::{Deserialize, Serialize};
        use serde_json::from_str;

        #[derive(Debug, Serialize, Deserialize, PartialEq)]
        struct TerrainCell {
            terrain: AwbwTerrain,
            x: i32,
            y: i32,
        }

        // Test as part of a struct
        let json = r#"{"terrain":28,"x":5,"y":10}"#;
        let cell: TerrainCell = from_str(json).unwrap();

        assert_eq!(cell.terrain, AwbwTerrain::Sea);
        assert_eq!(cell.x, 5);
        assert_eq!(cell.y, 10);

        // Test multiple terrains in an array
        let json = r#"[{"terrain":1,"x":0,"y":0},{"terrain":34,"x":1,"y":0}]"#;
        let cells: Vec<TerrainCell> = from_str(json).unwrap();

        assert_eq!(cells.len(), 2);
        assert_eq!(cells[0].terrain, AwbwTerrain::Plain);
        assert_eq!(
            cells[1].terrain,
            AwbwTerrain::Property(Property::City(Faction::Neutral))
        );

        // Test error handling with invalid terrain
        let json = r#"{"terrain":999,"x":5,"y":10}"#;
        let result: Result<TerrainCell, _> = from_str(json);
        result.unwrap_err();
    }
}
