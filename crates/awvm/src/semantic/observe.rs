//! The recipient projection of `spec/model/observation.md`.
//!
//! Two of the crate's three entry points are here — [`observe`] and
//! [`observe_events`], with [`observe_transition`] the one that computes both
//! halves at once — along with every `Observed*` value they return. Nothing in
//! this module is authoritative: it only decides what one recipient is
//! entitled to know about values that live in [`super`].
//!
//! Each takes an [`Audience`]: a seat, or the public, which is somebody who
//! holds no seat: a recipient on no team, who is told only what every team is
//! told.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::combat::{HEALTH_STEP, HpRange};
use crate::commander;
use crate::commander::AreaStrikePolicy;
use crate::event::{AttackTarget, Event, ObservedReason, PublicEventKind};

use super::{
    BoardShapeError, Commander, Concealment, KnownReason, Location, Match, Outcome, PlayerId,
    PlayerIdx, PlayerStatus, Pos, PowerState, RareTileState, Reason, RulesetRef, Settings, Silo,
    State, Team, TeamId, TeleporterId, TerrainId, TileOwner, TileOwnerOf, TraitId, Turn, Unit,
    UnitAction, UnitId, Viewpoint, Visibility, Weather,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
pub struct Observation {
    pub ruleset: RulesetRef,
    /// The player this projection is addressed to, or `None` for the public
    /// projection, which is addressed to nobody in particular.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", tsify(optional))]
    pub recipient: Option<PlayerId>,
    pub settings: Settings,
    #[cfg_attr(feature = "typescript", tsify(type = "ObservedBoardWire"))]
    pub board: ObservedBoard,
    pub teams: Vec<Team>,
    pub players: Vec<ObservedPlayer>,
    pub turn: Turn,
    pub weather: Weather,
    pub units: Vec<ObservedUnit>,
    #[serde(rename = "match")]
    pub match_state: ObservedMatch,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ObservedUnitRef {
    Friendly {
        unit: UnitId,
    },
    Enemy {
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number]"))]
        position: Pos,
    },
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
pub struct ObservedUnit {
    #[serde(rename = "ref")]
    pub reference: ObservedUnitRef,
    pub kind: crate::ruleset::UnitKind,
    pub owner: PlayerId,
    pub hp: ObservedUnitHp,
    pub fuel: u64,
    pub ammo: u64,
    pub action: UnitAction,
    pub concealment: Concealment,
    pub location: Location,
}

/// HP as disclosed to an observation recipient.
///
/// The exact value belongs to a unit's owner and allies. Everybody else gets
/// the bars the board draws, or nothing where the owner's commander hides HP.
/// [`ObservedUnitHp::disclosed`] is the only place that chooses.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(untagged)]
pub enum ObservedUnitHp {
    Exact(u8),
    Displayed(DisplayedUnitHp),
    Hidden(HiddenUnitHp),
}

impl ObservedUnitHp {
    /// What a recipient who is or is not `friendly` to `unit` is told of its
    /// HP in `state`.
    pub fn disclosed(state: &State, unit: &Unit, friendly: bool) -> Self {
        if friendly {
            Self::Exact(unit.hp)
        } else if commander::hides_hp(state, Some(unit.owner)) {
            Self::Hidden(HiddenUnitHp::Hidden)
        } else {
            Self::displayed(unit.hp)
        }
    }

    /// The bars drawn for a unit with this exact HP.
    pub const fn displayed(exact: u8) -> Self {
        Self::Displayed(DisplayedUnitHp {
            displayed: exact.div_ceil(HEALTH_STEP),
        })
    }

    pub const fn exact(self) -> Option<u8> {
        match self {
            Self::Exact(hp) => Some(hp),
            Self::Displayed(_) | Self::Hidden(_) => None,
        }
    }

    /// Every exact HP this disclosure allows.
    pub const fn possible(self) -> HpRange {
        match self {
            Self::Exact(hp) => HpRange::exact(hp),
            Self::Displayed(hp) => HpRange::displayed(hp.displayed),
            Self::Hidden(_) => HpRange::ANY,
        }
    }
}

/// The 1-10 HP the board draws: `ceil(hp / 10)`.
///
/// It names itself on the wire, because a bare 7 would read as 7 exact points.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(deny_unknown_fields)]
pub struct DisplayedUnitHp {
    #[serde(deserialize_with = "deserialize_bars")]
    displayed: u8,
}

impl DisplayedUnitHp {
    pub const fn get(self) -> u8 {
        self.displayed
    }
}

fn deserialize_bars<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u8, D::Error> {
    let bars = u8::deserialize(deserializer)?;
    if (1..=10).contains(&bars) {
        Ok(bars)
    } else {
        Err(serde::de::Error::custom("displayed HP is from 1 to 10"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(rename_all = "kebab-case")]
pub enum HiddenUnitHp {
    Hidden,
}
/// The board as one recipient sees it — flat and row-major, like [`super::Board`].
///
/// The wire form is nested rows, and it stayed a `Vec<Vec<_>>` in memory long
/// after [`super::Board`] stopped being one. That left the projection as the last
/// place a coordinate was turned into a row and a column, and the last shape in
/// which rows could disagree with `width`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObservedBoard {
    width: u8,
    height: u8,
    tiles: Vec<ObservedTile>,
}

impl ObservedBoard {
    /// Build a projected board from row-major tiles, on the same rectangle
    /// contract as [`super::Board::new`].
    pub fn new(width: u8, height: u8, tiles: Vec<ObservedTile>) -> Result<Self, BoardShapeError> {
        let expected = usize::from(width) * usize::from(height);
        if width == 0 || height == 0 || tiles.len() != expected {
            return Err(BoardShapeError {
                width,
                height,
                found: tiles.len(),
            });
        }
        Ok(Self {
            width,
            height,
            tiles,
        })
    }

    pub const fn width(&self) -> u8 {
        self.width
    }

    pub const fn height(&self) -> u8 {
        self.height
    }

    pub const fn contains(&self, position: Pos) -> bool {
        position.x < self.width && position.y < self.height
    }

    fn index(&self, position: Pos) -> Option<usize> {
        self.contains(position)
            .then(|| usize::from(position.y) * usize::from(self.width) + usize::from(position.x))
    }

    /// The projected tile at a coordinate, or `None` when it is off the board.
    pub fn get(&self, position: Pos) -> Option<&ObservedTile> {
        self.index(position).map(|index| &self.tiles[index])
    }

    /// The projected tile at a coordinate that has already been bounds-checked.
    pub fn tile(&self, position: Pos) -> &ObservedTile {
        self.get(position)
            .unwrap_or_else(|| panic!("{position} is off a {}x{} board", self.width, self.height))
    }

    /// Every coordinate on the board, row by row.
    pub fn positions(&self) -> impl Iterator<Item = Pos> + use<> {
        let (width, height) = (self.width, self.height);
        (0..height).flat_map(move |y| (0..width).map(move |x| Pos { x, y }))
    }

    /// Every projected tile with its coordinate, row by row.
    pub fn iter(&self) -> impl Iterator<Item = (Pos, &ObservedTile)> {
        self.positions().zip(self.tiles.iter())
    }

    pub fn tiles(&self) -> impl Iterator<Item = &ObservedTile> {
        self.tiles.iter()
    }

    /// A board with no tiles at all, which is what a lent board holds until
    /// its tiles come back.
    ///
    /// [`ObservedBoard::new`] refuses a zero dimension, because no projection
    /// of a real board has one. This does not, and nothing but
    /// [`ObservedBoard::lend`] builds one: every reader answers the same way
    /// it answers for a coordinate off a real board.
    const fn empty() -> Self {
        Self {
            width: 0,
            height: 0,
            tiles: Vec::new(),
        }
    }

    /// Take the tiles away, leaving an empty board behind.
    ///
    /// The allocation is the point. A caller that projects the same board
    /// after every command lends the vector to the next projection rather
    /// than freeing one board-sized buffer and asking for another.
    fn lend(&mut self) -> Vec<ObservedTile> {
        core::mem::take(&mut self.tiles)
    }

    /// Give the tiles back, on the same rectangle contract as
    /// [`ObservedBoard::new`].
    fn restore(&mut self, width: u8, height: u8, tiles: Vec<ObservedTile>) {
        *self = Self::new(width, height, tiles)
            .expect("the projection keeps the authoritative board's rectangle");
    }
}

/// The wire shape: nested rows, one per `y`.
#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
pub struct ObservedBoardWire {
    width: u8,
    height: u8,
    tiles: Vec<Vec<ObservedTileWire>>,
}

impl Serialize for ObservedBoard {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        ObservedBoardWire {
            width: self.width,
            height: self.height,
            tiles: self
                .tiles
                .chunks(usize::from(self.width))
                .map(|row| row.iter().map(ObservedTileWire::from).collect())
                .collect(),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for ObservedBoard {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let rows = ObservedBoardWire::deserialize(deserializer)?;
        if rows.tiles.len() != usize::from(rows.height)
            || rows
                .tiles
                .iter()
                .any(|row| row.len() != usize::from(rows.width))
        {
            return Err(serde::de::Error::custom(BoardShapeError {
                width: rows.width,
                height: rows.height,
                found: rows.tiles.iter().map(Vec::len).sum(),
            }));
        }
        Self::new(
            rows.width,
            rows.height,
            rows.tiles
                .into_iter()
                .flatten()
                .map(ObservedTile::from)
                .collect(),
        )
        .map_err(serde::de::Error::custom)
    }
}

/// A tile as one recipient sees it.
///
/// Boxes its rare state for the same reason [`super::Tile`] does: an observation holds
/// one of these per square, and one is built per recipient per command. Its
/// `rare` is only ever built by the projection, which leaves it `None` when
/// there is nothing to hold — see `Tile::shrink` for why that matters.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObservedTile {
    pub terrain: TerrainId,
    pub visibility: TileVisibility,
    pub owner: ObservedTileOwner,
    pub capture_points: Option<u8>,
    pub silo: Option<Silo>,
    rare: Option<Box<RareTileState>>,
}

/// Who holds a tile, as a projection spells it.
///
/// [`super::TileOwner`] names a seat on the state's roster, because the state
/// is copied once per command and a name is an allocation. A projection is a
/// message: it is built once per recipient, it travels, and the recipient has
/// no roster to resolve a seat against. So this one carries the name.
pub type ObservedTileOwner = TileOwnerOf<PlayerId>;

impl ObservedTileOwner {
    /// The player holding this tile, if it is held.
    pub const fn player(&self) -> Option<&PlayerId> {
        self.holder()
    }

    pub fn is_owned_by(&self, player: &PlayerId) -> bool {
        self.player().is_some_and(|held| held == player)
    }
}

impl ObservedTile {
    pub fn destructible_hp(&self) -> Option<u64> {
        self.rare.as_ref().and_then(|rare| rare.destructible_hp)
    }

    pub fn teleporter(&self) -> Option<&TeleporterId> {
        self.rare.as_ref().and_then(|rare| rare.teleporter.as_ref())
    }

    pub fn trait_state(&self) -> Option<&BTreeMap<TraitId, serde_json::Value>> {
        self.rare
            .as_ref()
            .and_then(|rare| rare.trait_state.as_ref())
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[cfg_attr(feature = "typescript", tsify(hashmap_as_object))]
pub struct ObservedTileWire {
    terrain: crate::ruleset::Terrain,
    visibility: TileVisibility,
    #[serde(default, deserialize_with = "deserialize_observed_tile_owner")]
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<ObservedTileOwnerWire>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture_points: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    silo: Option<Silo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    destructible_hp: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    teleporter: Option<TeleporterId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", tsify(type = "Record<string, unknown>"))]
    trait_state: Option<BTreeMap<TraitId, serde_json::Value>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[cfg_attr(feature = "typescript", tsify(missing_as_null))]
#[serde(untagged)]
pub enum ObservedTileOwnerWire {
    Neutral(()),
    Owned(PlayerId),
}

fn deserialize_observed_tile_owner<'de, D>(
    deserializer: D,
) -> Result<Option<ObservedTileOwnerWire>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    ObservedTileOwnerWire::deserialize(deserializer).map(Some)
}

impl From<&ObservedTile> for ObservedTileWire {
    fn from(tile: &ObservedTile) -> Self {
        Self {
            terrain: tile.terrain,
            visibility: tile.visibility,
            owner: match &tile.owner {
                ObservedTileOwner::NotOwnable => None,
                ObservedTileOwner::Neutral => Some(ObservedTileOwnerWire::Neutral(())),
                ObservedTileOwner::Owned(player) => {
                    Some(ObservedTileOwnerWire::Owned(player.clone()))
                }
            },
            capture_points: tile.capture_points,
            silo: tile.silo,
            destructible_hp: tile.destructible_hp(),
            teleporter: tile.teleporter().cloned(),
            trait_state: tile.trait_state().cloned(),
        }
    }
}

impl From<ObservedTileWire> for ObservedTile {
    fn from(wire: ObservedTileWire) -> Self {
        let rare = RareTileState {
            destructible_hp: wire.destructible_hp,
            teleporter: wire.teleporter,
            trait_state: wire.trait_state,
        };
        Self {
            terrain: wire.terrain,
            visibility: wire.visibility,
            owner: match wire.owner {
                None => ObservedTileOwner::NotOwnable,
                Some(ObservedTileOwnerWire::Neutral(())) => ObservedTileOwner::Neutral,
                Some(ObservedTileOwnerWire::Owned(player)) => ObservedTileOwner::Owned(player),
            },
            capture_points: wire.capture_points,
            silo: wire.silo,
            rare: (!rare.is_empty()).then(|| Box::new(rare)),
        }
    }
}

impl Serialize for ObservedTile {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        ObservedTileWire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for ObservedTile {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = ObservedTileWire::deserialize(deserializer)?;
        Ok(wire.into())
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(rename_all = "kebab-case")]
pub enum TileVisibility {
    Visible,
    Fogged,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(untagged)]
pub enum ObservedPlayer {
    Private {
        id: PlayerId,
        team: TeamId,
        relation: Relation,
        funds: u64,
        status: PlayerStatus,
        commanders: Vec<Commander>,
        power_state: PowerState,
    },
    Public {
        id: PlayerId,
        team: TeamId,
        relation: Relation,
        /// Present only when fog is off: AWBW shows every player's funds then.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typescript", tsify(optional))]
        funds: Option<u64>,
        status: PlayerStatus,
        commanders: Vec<PublicCommander>,
        power_state: PowerState,
    },
}

impl ObservedPlayer {
    pub fn id(&self) -> &PlayerId {
        match self {
            ObservedPlayer::Private { id, .. } | ObservedPlayer::Public { id, .. } => id,
        }
    }

    /// The player's funds, when the recipient may know them.
    pub fn funds(&self) -> Option<u64> {
        match self {
            ObservedPlayer::Private { funds, .. } => Some(*funds),
            ObservedPlayer::Public { funds, .. } => *funds,
        }
    }
}

/// An opponent's entry and a teammate's can carry the same fields once fog is
/// off, so the variant is read from `relation` rather than guessed from shape.
impl<'de> Deserialize<'de> for ObservedPlayer {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Wire {
            id: PlayerId,
            team: TeamId,
            relation: Relation,
            #[serde(default)]
            funds: Option<u64>,
            status: PlayerStatus,
            commanders: Vec<Commander>,
            power_state: PowerState,
        }
        let wire = Wire::deserialize(deserializer)?;
        Ok(match wire.relation {
            Relation::Self_ | Relation::Ally => ObservedPlayer::Private {
                id: wire.id,
                team: wire.team,
                relation: wire.relation,
                funds: wire
                    .funds
                    .ok_or_else(|| serde::de::Error::missing_field("funds"))?,
                status: wire.status,
                commanders: wire.commanders,
                power_state: wire.power_state,
            },
            Relation::Opponent => ObservedPlayer::Public {
                id: wire.id,
                team: wire.team,
                relation: wire.relation,
                funds: wire.funds,
                status: wire.status,
                commanders: wire
                    .commanders
                    .into_iter()
                    .map(|commander| PublicCommander {
                        id: commander.id,
                        active: commander.active,
                        power_charge: commander.power_charge,
                        power_uses: commander.power_uses,
                    })
                    .collect(),
                power_state: wire.power_state,
            },
        })
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(rename_all = "kebab-case")]
pub enum Relation {
    #[serde(rename = "self")]
    Self_,
    Ally,
    Opponent,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
pub struct PublicCommander {
    pub id: crate::ruleset::CommanderKind,
    pub active: bool,
    pub power_charge: u64,
    pub power_uses: u64,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum ObservedMatch {
    Active { own_team_offers: Vec<PlayerId> },
    Finished { outcome: Outcome },
}

/// One authoritative fact as a single recipient is entitled to see it.
///
/// Every variant is one `oneOf` branch of
/// `spec/schema/observed-event.schema.json`, so a projection the schema does not
/// license cannot be constructed — the same property [`Event`] gives the
/// authoritative side. A consumer translating these into a presentation model
/// matches exhaustively rather than reading a `type` string, and a new branch
/// stops its match compiling.
///
/// This is deliberately *not* [`Event`] with fields removed. A recipient sees
/// enemies by position rather than by id, learns of appearances and
/// disappearances that no authoritative event names, and receives the payload-free
/// [`PublicEventKind`] envelope in place of ten different public facts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ObservedEvent {
    /// `path` holds only the positions along the route the recipient could see
    /// the mover occupy, so a move through fog is reported with gaps.
    UnitMoved {
        unit: ObservedUnitRef,
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number]"))]
        from: Pos,
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number]"))]
        to: Pos,
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number][]"))]
        path: Vec<Pos>,
    },
    /// A unit the recipient could not see before is now visible.
    UnitAppeared {
        unit: ObservedUnit,
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number]"))]
        position: Pos,
    },
    /// A unit the recipient could see is no longer visible, without the
    /// recipient learning why.
    UnitDisappeared {
        unit: ObservedUnitRef,
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number]"))]
        position: Pos,
    },
    /// The mover was interrupted. Reported without naming the blocker, which the
    /// recipient may not see.
    MovementStopped { unit: ObservedUnitRef },
    /// Two visible units entered one combat engagement. Damage and all other
    /// state changes remain on their ordinary projected events.
    ///
    /// `attacker` is the unit that opened the engagement and `defender` the
    /// unit it attacked, whichever of them fired first. `counter_first` says
    /// the defender fired first, as a counter-first commander power makes it.
    /// It is left out of the wire form when false.
    CombatEngaged {
        attacker: ObservedUnitRef,
        defender: ObservedUnitRef,
        #[serde(default, skip_serializing_if = "is_false")]
        #[cfg_attr(feature = "typescript", tsify(optional))]
        counter_first: bool,
    },
    UnitChanged {
        unit: ObservedUnitRef,
        state: ObservedUnit,
        #[cfg_attr(feature = "typescript", tsify(type = "string"))]
        reason: ObservedReason,
    },
    UnitRemoved {
        unit: ObservedUnitRef,
        #[cfg_attr(feature = "typescript", tsify(type = "string"))]
        reason: ObservedReason,
    },
    TileChanged {
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number]"))]
        position: Pos,
        #[cfg_attr(feature = "typescript", tsify(type = "ObservedTileWire"))]
        tile: ObservedTile,
        #[cfg_attr(feature = "typescript", tsify(type = "string"))]
        reason: ObservedReason,
    },
    PlayerChanged {
        player: PlayerId,
        state: ObservedPlayer,
        #[cfg_attr(feature = "typescript", tsify(type = "string"))]
        reason: ObservedReason,
    },
    /// Public in full even when fog hides the units it hits
    /// (`spec/model/observation.md:318`).
    AreaStrikeResolved {
        strike: usize,
        policy: AreaStrikePolicy,
        #[cfg_attr(feature = "typescript", tsify(type = "[number, number]"))]
        center: Pos,
        radius: usize,
        damage: u8,
    },
    /// A public fact changed. Carries no payload by design; the recipient reads
    /// every new value from the post-observation
    /// (`spec/model/observation.md:329`), which is why [`observe_transition`]
    /// hands that back alongside these.
    PublicEvent { kind: PublicEventKind },
}

/// What one command looked like to one recipient.
///
/// The post-observation is part of this contract because `public-event` carries
/// no payload: `spec/model/observation.md:329` makes `post` the authority for
/// every public value those events only signal. Callers that need only event
/// payloads should use [`observe_events`], which avoids constructing the full
/// post-observation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(tsify::Tsify))]
pub struct ObservedTransition {
    pub post: Observation,
    pub events: Vec<ObservedEvent>,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ObserveError {
    #[error("UnknownRecipient({0:?})")]
    UnknownRecipient(PlayerId),
    #[error("UnitOwnerOffTheRoster({:?})", .0.get())]
    UnitOwnerOffTheRoster(PlayerIdx),
    /// A tile names a seat the roster does not hold. The same disagreement a
    /// unit's owner can carry, on the board instead of the army.
    #[error("TileOwnerOffTheRoster({:?})", .0.get())]
    TileOwnerOffTheRoster(PlayerIdx),
    /// An event names a unit that is in neither the prior nor the next state.
    /// The three inputs are supplied independently over the protocol, so they
    /// can disagree; a typed event cannot fail to decode, but it can still
    /// reference a unit the caller did not send.
    #[error("UnknownUnit({0:?})")]
    UnknownUnit(UnitId),
}

/// Who a projection is for.
///
/// A seat sees what its whole team sees. The public audience holds no seat:
/// it is on no team, so the projection is the same whichever seat is asked
/// about. No unit is friendly to it: every unit is referred to by position, a
/// hidden Sub or Stealth is never shown, cargo is never shown, and a
/// commander that hides HP hides it here whoever's it is. Every player entry
/// is public, and the observation names no recipient.
///
/// A `&PlayerId` converts into a seat, so every projection is asked for the
/// same way whoever it is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Audience<'a> {
    /// One player, who sees what their whole team sees.
    Seat(&'a PlayerId),
    /// Somebody who holds no seat.
    Public,
}

impl<'a> From<&'a PlayerId> for Audience<'a> {
    fn from(recipient: &'a PlayerId) -> Self {
        Self::Seat(recipient)
    }
}

/// Project a state as one audience is entitled to see it.
pub fn observe<'a>(
    rules: &impl Visibility,
    state: &State,
    to: impl Into<Audience<'a>>,
) -> Result<Observation, ObserveError> {
    let reader = Reader::of(state, to.into())?;
    project_state(&reader.view(rules, state), state, reader)
}

/// The same projection as [`observe`], written into an observation the caller
/// already holds.
///
/// The result is what [`observe`] returns and nothing else: this is where the
/// board, the roster and the army go, not what they say. An observation of one
/// board holds three board-sized or army-sized vectors, and a caller that
/// observes after every command — a harness driving an agent, most of all —
/// otherwise frees all three and asks for them again for each position it
/// projects.
///
/// On an error the buffer is left empty rather than half written, so a caller
/// that ignores the error reads nothing instead of reading a mixture of two
/// positions.
pub fn observe_into<'a>(
    rules: &impl Visibility,
    state: &State,
    to: impl Into<Audience<'a>>,
    out: &mut Observation,
) -> Result<(), ObserveError> {
    let reader = match Reader::of(state, to.into()) {
        Ok(reader) => reader,
        Err(error) => {
            out.board = ObservedBoard::empty();
            out.players.clear();
            out.units.clear();
            return Err(error);
        }
    };
    let view = reader.view(rules, state);
    let mut tiles = out.board.lend();
    let mut players = core::mem::take(&mut out.players);
    let mut units = core::mem::take(&mut out.units);
    match project_into(&view, state, reader, &mut tiles, &mut players, &mut units) {
        Ok(match_state) => {
            out.ruleset.clone_from(&state.ruleset);
            match (&mut out.recipient, reader.recipient()) {
                (Some(previous), Some(recipient)) => previous.clone_from(recipient),
                (slot, recipient) => *slot = recipient.cloned(),
            }
            out.settings.clone_from(&state.settings);
            out.board
                .restore(state.board.width(), state.board.height(), tiles);
            out.teams.clone_from(&state.teams);
            out.players = players;
            out.turn.clone_from(&state.turn);
            out.weather.clone_from(&state.weather);
            out.units = units;
            out.match_state = match_state;
            Ok(())
        }
        Err(error) => {
            out.board = ObservedBoard::empty();
            out.players.clear();
            out.units.clear();
            Err(error)
        }
    }
}

/// Project one command for one audience: the post-state as that audience sees
/// it, and the events it is entitled to.
///
/// Both halves are needed together. A `public-event` carries no payload, so
/// `spec/model/observation.md:329` makes the post-observation the authority for
/// every value those events merely signal. This function constructs that full
/// observation and reuses its tile and player snapshots while projecting
/// events; [`observe_events`] instead constructs only the snapshots named by
/// events.
pub fn observe_transition<'a>(
    rules: &impl Visibility,
    state: &State,
    next_state: &State,
    events: &[Event],
    to: impl Into<Audience<'a>>,
) -> Result<ObservedTransition, ObserveError> {
    let reader = Reader::of(state, to.into())?;
    let mut projection = transition_projection(rules, state, next_state, reader, true)?;
    projection.project(events)?;
    Ok(ObservedTransition {
        post: projection
            .post
            .expect("a full transition always projects the post-state"),
        events: projection.output,
    })
}

/// Project authoritative transition events for one audience.
///
/// A caller that needs the audience-safe post-state referenced by a
/// `public-event` should use [`observe_transition`]. Event-only callers use
/// this path so tile and player changes project just their snapshots, without
/// allocating an otherwise-unused full board observation.
pub fn observe_events<'a>(
    rules: &impl Visibility,
    state: &State,
    next_state: &State,
    events: &[Event],
    to: impl Into<Audience<'a>>,
) -> Result<Vec<ObservedEvent>, ObserveError> {
    let reader = Reader::of(state, to.into())?;
    let mut projection = transition_projection(rules, state, next_state, reader, false)?;
    projection.project(events)?;
    Ok(projection.output)
}

fn transition_projection<'a, R: Visibility>(
    rules: &'a R,
    state: &'a State,
    next_state: &'a State,
    audience: Reader<'a>,
    include_post: bool,
) -> Result<Projection<'a, R::View<'a>>, ObserveError> {
    // The inputs are supplied independently over the protocol. Validate both
    // stores even on the event-only path so it has the same error contract as
    // a full post-observation.
    for candidate in [state, next_state] {
        for unit in &candidate.units {
            if candidate.players.get(unit.owner.get()).is_none() {
                return Err(ObserveError::UnitOwnerOffTheRoster(unit.owner));
            }
        }
    }
    // The recipient's team is taken from `state` throughout. A recipient who
    // changed teams is not a transition the specification admits; this still
    // rejects one who is absent from `next_state` altogether.
    if let Some(recipient) = audience.recipient() {
        Reader::seat(next_state, recipient)?;
    }

    let pre_view = audience.view(rules, state);
    let post_view = audience.view(rules, next_state);
    let post = include_post
        .then(|| project_state(&post_view, next_state, audience))
        .transpose()?;
    let (teammates, teammate_seats) = match audience.team() {
        Some(team) => (
            state
                .players
                .on_team(team)
                .map(|(_, player)| &player.id)
                .collect(),
            state.players.seats_on_team(team).collect(),
        ),
        None => (Vec::new(), Vec::new()),
    };
    Ok(Projection {
        pre_view,
        post_view,
        state,
        next_state,
        post,
        audience,
        teammates,
        teammate_seats,
        appeared: HashSet::new(),
        disappeared: HashSet::new(),
        engagements: HashSet::new(),
        output: Vec::new(),
    })
}

/// An [`Audience`] resolved against the roster: a seat with its team.
#[derive(Clone, Copy, Debug)]
enum Reader<'a> {
    /// One player, who sees what their whole team sees.
    Seat {
        recipient: &'a PlayerId,
        team: &'a TeamId,
    },
    /// Somebody who holds no seat. They are on no team, so nothing is
    /// friendly to them and nothing only a team may know reaches them.
    Public,
}

impl<'a> Reader<'a> {
    /// Resolve an audience against `state`'s roster.
    fn of(state: &'a State, audience: Audience<'a>) -> Result<Self, ObserveError> {
        match audience {
            Audience::Seat(recipient) => Self::seat(state, recipient),
            Audience::Public => Ok(Self::Public),
        }
    }

    /// The reader of one player's projection, read from `state`'s roster.
    fn seat(state: &'a State, recipient: &'a PlayerId) -> Result<Self, ObserveError> {
        let player = state
            .find_player(recipient)
            .ok_or_else(|| ObserveError::UnknownRecipient(recipient.clone()))?;
        Ok(Self::Seat {
            recipient,
            team: &player.team,
        })
    }

    fn recipient(self) -> Option<&'a PlayerId> {
        match self {
            Self::Seat { recipient, .. } => Some(recipient),
            Self::Public => None,
        }
    }

    fn team(self) -> Option<&'a TeamId> {
        match self {
            Self::Seat { team, .. } => Some(team),
            Self::Public => None,
        }
    }

    /// Whether `team` is the audience's own, which is what makes a unit
    /// friendly and a player private.
    fn includes(self, team: &TeamId) -> bool {
        self.team() == Some(team)
    }

    fn view<R: Visibility>(self, rules: &'a R, state: &'a State) -> R::View<'a> {
        match self.team() {
            Some(team) => rules.view(state, team),
            None => rules.public_view(state),
        }
    }
}

fn project_state(
    view: &impl Viewpoint,
    state: &State,
    audience: Reader<'_>,
) -> Result<Observation, ObserveError> {
    let mut tiles = Vec::new();
    let mut players = Vec::new();
    let mut units = Vec::new();
    let match_state = project_into(view, state, audience, &mut tiles, &mut players, &mut units)?;
    Ok(Observation {
        ruleset: state.ruleset.clone(),
        recipient: audience.recipient().cloned(),
        settings: state.settings.clone(),
        board: ObservedBoard::new(state.board.width(), state.board.height(), tiles)
            .expect("the projection keeps the authoritative board's rectangle"),
        teams: state.teams.clone(),
        players,
        turn: state.turn.clone(),
        weather: state.weather.clone(),
        units,
        match_state,
    })
}

/// Fill one projection's three vectors and answer its match state.
///
/// Keep the tile storage and unchanged owner names. Replace all fields with
/// the current projection before returning the vectors to the caller.
fn project_into(
    view: &impl Viewpoint,
    state: &State,
    audience: Reader<'_>,
    tiles: &mut Vec<ObservedTile>,
    players: &mut Vec<ObservedPlayer>,
    units: &mut Vec<ObservedUnit>,
) -> Result<ObservedMatch, ObserveError> {
    view.prepare_board();
    tiles.resize_with(state.board.dimensions().len(), || ObservedTile {
        terrain: state.board.tile(Pos::new(0, 0)).terrain,
        visibility: TileVisibility::Fogged,
        owner: ObservedTileOwner::NotOwnable,
        capture_points: None,
        silo: None,
        rare: None,
    });
    for ((position, tile), observed) in state.board.iter().zip(tiles.iter_mut()) {
        if observed.rare.is_some() || state.board.rare_state(position).is_some() {
            *observed = projected_tile(view, &state.board, &state.players, position, tile)?;
            continue;
        }
        let visible = view.position(position);
        observed.terrain = tile.terrain;
        observed.visibility = if visible {
            TileVisibility::Visible
        } else {
            TileVisibility::Fogged
        };
        observed.capture_points = visible.then_some(tile.capture_points).flatten();
        observed.silo = visible.then_some(tile.silo).flatten();
        match (visible, tile.owner) {
            (true, TileOwner::Owned(seat)) => {
                let player = state
                    .players
                    .get(seat.get())
                    .ok_or(ObserveError::TileOwnerOffTheRoster(seat))?;
                if observed.owner.player() != Some(player.id()) {
                    observed.owner = ObservedTileOwner::Owned(player.id().clone());
                }
            }
            (true, TileOwner::Neutral) => observed.owner = ObservedTileOwner::Neutral,
            _ => observed.owner = ObservedTileOwner::NotOwnable,
        }
    }

    for (index, player) in state.players.iter().enumerate() {
        if let Some(out) = players.get_mut(index) {
            project_player_into(out, player, audience, state.settings.fog);
        } else {
            players.push(projected_player(player, audience, state.settings.fog));
        }
    }
    players.truncate(state.players.len());

    let mut count = 0;
    for u in &state.units {
        let owner = state
            .players
            .get(u.owner.get())
            .ok_or(ObserveError::UnitOwnerOffTheRoster(u.owner))?;
        // A viewpoint already reports a teammate's unit as visible wherever it
        // is, including inside a transport, and an opponent's cargo as hidden.
        if view.unit(u) {
            let friendly = audience.includes(&owner.team);
            let name = if let Some(previous) = units.get_mut(count) {
                let mut name = core::mem::replace(&mut previous.owner, PlayerId::from(""));
                name.clone_from(&owner.id);
                name
            } else {
                owner.id.clone()
            };
            let snapshot = observed_unit_snapshot_owned(state, u, friendly, name);
            if let Some(previous) = units.get_mut(count) {
                *previous = snapshot;
            } else {
                units.push(snapshot);
            }
            count += 1;
        }
    }
    units.truncate(count);
    units.sort_by_key(|unit| unit.reference);

    Ok(match &state.match_state {
        Match::Active { draw_offers } => {
            let mut offers: Vec<_> = draw_offers
                .iter()
                .filter(|id| {
                    state
                        .find_player(id)
                        .is_some_and(|player| audience.includes(&player.team))
                })
                .cloned()
                .collect();
            offers.sort();
            ObservedMatch::Active {
                own_team_offers: offers,
            }
        }
        Match::Finished { outcome } => ObservedMatch::Finished {
            outcome: outcome.clone(),
        },
    })
}

/// Name the holder a tile records as a seat.
///
/// The state stores a seat because it is copied once per command; a projection
/// stores the name because it travels to a recipient with no roster.
fn observed_owner(
    owner: TileOwner,
    players: &[super::Player],
) -> Result<ObservedTileOwner, ObserveError> {
    match owner {
        TileOwner::NotOwnable => Ok(ObservedTileOwner::NotOwnable),
        TileOwner::Neutral => Ok(ObservedTileOwner::Neutral),
        TileOwner::Owned(seat) => players
            .get(seat.get())
            .map(|player| ObservedTileOwner::Owned(player.id.clone()))
            .ok_or(ObserveError::TileOwnerOffTheRoster(seat)),
    }
}

fn projected_tile(
    view: &impl Viewpoint,
    board: &super::Board,
    players: &[super::Player],
    position: Pos,
    tile: &super::Tile,
) -> Result<ObservedTile, ObserveError> {
    let visible = view.position(position);
    // A teleporter pairing is disclosed even through fog; the rest of a
    // tile's rare state is not.
    //
    // Almost no tile of a board carries rare state at all, and this runs for
    // every tile of every projection, so a tile whose source holds nothing
    // says so without building an empty state to ask whether it is empty.
    let rare = board.rare_state(position).and_then(|source| {
        let rare = RareTileState {
            destructible_hp: visible.then_some(source.destructible_hp).flatten(),
            teleporter: source.teleporter.clone(),
            trait_state: visible.then(|| source.trait_state.clone()).flatten(),
        };
        (!rare.is_empty()).then(|| Box::new(rare))
    });
    Ok(ObservedTile {
        terrain: tile.terrain,
        visibility: if visible {
            TileVisibility::Visible
        } else {
            TileVisibility::Fogged
        },
        owner: if visible {
            observed_owner(tile.owner, players)?
        } else {
            ObservedTileOwner::NotOwnable
        },
        capture_points: visible.then_some(tile.capture_points).flatten(),
        silo: visible.then_some(tile.silo).flatten(),
        rare,
    })
}

fn project_player_into(
    out: &mut ObservedPlayer,
    player: &super::Player,
    audience: Reader<'_>,
    fog: bool,
) {
    match (out, audience.includes(&player.team)) {
        (
            ObservedPlayer::Private {
                id,
                team,
                relation,
                funds,
                status,
                commanders,
                power_state,
            },
            true,
        ) => {
            id.clone_from(&player.id);
            team.clone_from(&player.team);
            *relation = if audience.recipient() == Some(&player.id) {
                Relation::Self_
            } else {
                Relation::Ally
            };
            *funds = player.funds;
            *status = player.status;
            commanders.clone_from(&player.commanders);
            power_state.clone_from(&player.power_state);
        }
        (
            ObservedPlayer::Public {
                id,
                team,
                relation,
                funds,
                status,
                commanders,
                power_state,
            },
            false,
        ) => {
            id.clone_from(&player.id);
            team.clone_from(&player.team);
            *relation = Relation::Opponent;
            *funds = (!fog).then_some(player.funds);
            *status = player.status;
            commanders.clear();
            commanders.extend(player.commanders.iter().map(|co| PublicCommander {
                id: co.id,
                active: co.active,
                power_charge: co.power_charge,
                power_uses: co.power_uses,
            }));
            power_state.clone_from(&player.power_state);
        }
        (out, _) => *out = projected_player(player, audience, fog),
    }
}

fn projected_player(player: &super::Player, audience: Reader<'_>, fog: bool) -> ObservedPlayer {
    if audience.includes(&player.team) {
        ObservedPlayer::Private {
            id: player.id.clone(),
            team: player.team.clone(),
            relation: if audience.recipient() == Some(&player.id) {
                Relation::Self_
            } else {
                Relation::Ally
            },
            funds: player.funds,
            status: player.status,
            commanders: player.commanders.clone(),
            power_state: player.power_state.clone(),
        }
    } else {
        ObservedPlayer::Public {
            id: player.id.clone(),
            team: player.team.clone(),
            relation: Relation::Opponent,
            funds: (!fog).then_some(player.funds),
            status: player.status,
            commanders: player
                .commanders
                .iter()
                .map(|commander| PublicCommander {
                    id: commander.id,
                    active: commander.active,
                    power_charge: commander.power_charge,
                    power_uses: commander.power_uses,
                })
                .collect(),
            power_state: player.power_state.clone(),
        }
    }
}

/// The context every event's projection shares.
///
/// These were eleven parameters threaded through free functions, which is why
/// two of them carried `#[allow(clippy::too_many_arguments)]`. Nothing here is
/// derivable from an event alone: whether a unit was visible before and after is
/// what decides between reporting a change, an appearance, and a disappearance.
struct Projection<'a, V: Viewpoint> {
    pre_view: V,
    post_view: V,
    state: &'a State,
    next_state: &'a State,
    /// The complete post-state when the caller requested an
    /// [`ObservedTransition`]. Event-only projection leaves this absent and
    /// constructs `tile-changed` and `player-changed` snapshots directly.
    post: Option<Observation>,
    audience: Reader<'a>,
    /// The recipient's own team, empty for the public projection. Short
    /// enough that a scan beats hashing.
    teammates: Vec<&'a PlayerId>,
    /// The same team, by seat, for the units that name their owner that way.
    teammate_seats: Vec<PlayerIdx>,
    /// Appearances and disappearances already announced, so that several events
    /// about one unit produce at most one of each.
    appeared: HashSet<UnitId>,
    disappeared: HashSet<UnitId>,
    /// Unit pairs already reported for this transition. A counterattack is
    /// part of the first attack's engagement, not a second engagement.
    engagements: HashSet<(UnitId, UnitId)>,
    output: Vec<ObservedEvent>,
}

impl<V: Viewpoint> Projection<'_, V> {
    fn owns(&self, player: &PlayerId) -> bool {
        self.teammates.contains(&player)
    }

    /// The same question a unit asks, which names its owner by seat.
    fn owns_seat(&self, seat: PlayerIdx) -> bool {
        self.teammate_seats.contains(&seat)
    }

    fn visible_pre(&self, id: UnitId) -> bool {
        self.state
            .units
            .get(id)
            .is_some_and(|unit| self.pre_view.unit(unit))
    }

    fn visible_post(&self, id: UnitId) -> bool {
        self.next_state
            .units
            .get(id)
            .is_some_and(|unit| self.post_view.unit(unit))
    }

    fn project(&mut self, events: &[Event]) -> Result<(), ObserveError> {
        let moved_positions = events
            .iter()
            .filter_map(|event| match event {
                Event::UnitMoved { unit, to, .. } => Some((*unit, *to)),
                _ => None,
            })
            .collect::<HashMap<_, _>>();
        for (index, event) in events.iter().enumerate() {
            let reason = event.reason();
            match event {
                Event::UnitActionChanged { unit, .. }
                | Event::UnitResourced { unit, .. }
                | Event::ConcealmentChanged { unit, .. } => self.unit_fact(*unit, reason),
                Event::UnitDamaged {
                    unit,
                    from_hp,
                    to_hp,
                    reason: cause,
                } => {
                    // A strike damages its target whatever HP it has, and its
                    // cause says which side fired, so it is always reported.
                    if matches!(
                        cause,
                        Reason::Known(KnownReason::Combat | KnownReason::CombatCounter)
                    ) || self.hp_change_shows(*unit, *from_hp, *to_hp)
                    {
                        self.unit_fact(*unit, reason);
                    }
                }
                Event::UnitRepaired {
                    unit,
                    from_hp,
                    to_hp,
                    ..
                } => {
                    if self.hp_change_shows(*unit, *from_hp, *to_hp) {
                        self.unit_fact(*unit, reason);
                    }
                }
                Event::AutomaticRepair {
                    unit, hp_restored, ..
                } => {
                    let to_hp = self.next_state.units.get(*unit).map_or(0, |unit| unit.hp);
                    if self.hp_change_shows(*unit, to_hp.saturating_sub(*hp_restored), to_hp) {
                        self.unit_fact(*unit, reason);
                    }
                }
                Event::AutomaticSupply { units, .. } => {
                    for unit in units {
                        self.unit_fact(*unit, reason.clone());
                    }
                }
                Event::UnitMoved {
                    unit: id,
                    from,
                    to,
                    path,
                    ..
                } => self.movement(*id, *from, *to, path)?,
                Event::MovementTrapped { unit: id, .. } => {
                    let id = *id;
                    if self
                        .state
                        .units
                        .get(id)
                        .is_some_and(|unit| self.owns_seat(unit.owner))
                    {
                        self.output.push(ObservedEvent::MovementStopped {
                            unit: ObservedUnitRef::Friendly { unit: id },
                        });
                    }
                }
                Event::UnitCreated {
                    unit: id, position, ..
                } => {
                    let id = *id;
                    if self.visible_post(id)
                        && let Some(unit) = self.next_state.units.get(id)
                    {
                        let friendly = self.owns_seat(unit.owner);
                        self.push_appeared(unit, *position, friendly);
                    }
                }
                Event::UnitRemoved { unit, .. } => self.removal(*unit, reason)?,
                Event::UnitsJoined { source, target } => {
                    self.removal(*source, reason.clone())?;
                    self.unit_fact(*target, reason);
                }
                Event::UnitLoaded { unit: id, .. } => {
                    let id = *id;
                    let unit = self.state.units.get(id);
                    if unit.is_some_and(|unit| self.owns_seat(unit.owner)) {
                        self.unit_fact(id, reason);
                    } else if self.visible_pre(id)
                        && let Some(position) = unit.and_then(board_position)
                    {
                        self.push_disappeared(id, position);
                    }
                }
                Event::UnitUnloaded {
                    unit: id, position, ..
                } => {
                    let id = *id;
                    let unit = self.next_state.units.get(id);
                    if unit.is_some_and(|unit| self.owns_seat(unit.owner)) {
                        self.unit_fact(id, reason);
                    } else if self.visible_post(id)
                        && let Some(unit) = unit
                    {
                        self.push_appeared(unit, *position, false);
                    }
                }
                Event::TileOwnerChanged { position, .. }
                | Event::TileTerrainChanged { position, .. }
                | Event::CaptureChanged { position, .. }
                | Event::SiloChanged { position, .. }
                | Event::DestructibleDamaged { position, .. } => {
                    let position = *position;
                    if self.pre_view.position(position) || self.post_view.position(position) {
                        let tile = self.post.as_ref().map_or_else(
                            || {
                                projected_tile(
                                    &self.post_view,
                                    &self.next_state.board,
                                    &self.next_state.players,
                                    position,
                                    self.next_state.board.tile(position),
                                )
                            },
                            |post| Ok(post.board.tile(position).clone()),
                        )?;
                        self.output.push(ObservedEvent::TileChanged {
                            position,
                            tile,
                            reason,
                        });
                    }
                }
                // Funds are team-private under fog and public without it; a
                // power charge is always public, so it is projected to everyone.
                Event::FundsChanged { player, .. }
                    if self.next_state.settings.fog && !self.owns(player) => {}
                Event::FundsChanged { player, .. } | Event::PowerChargeChanged { player, .. } => {
                    if let Some(player_state) = self.next_state.find_player(player) {
                        let snapshot = self
                            .post
                            .as_ref()
                            .and_then(|post| {
                                post.players.iter().find(|candidate| match candidate {
                                    ObservedPlayer::Private { id, .. }
                                    | ObservedPlayer::Public { id, .. } => id == player,
                                })
                            })
                            .cloned()
                            .unwrap_or_else(|| {
                                projected_player(
                                    player_state,
                                    self.audience,
                                    self.next_state.settings.fog,
                                )
                            });
                        self.output.push(ObservedEvent::PlayerChanged {
                            player: player.clone(),
                            state: snapshot,
                            reason,
                        });
                    }
                }
                Event::DrawOfferChanged { player, .. } => {
                    if self.owns(player) {
                        self.public(event);
                    }
                }
                Event::PhaseChanged { .. }
                | Event::TurnSelected { .. }
                | Event::DayAdvanced { .. }
                | Event::WeatherChanged { .. }
                | Event::PowerActivated { .. }
                | Event::PowerEnded { .. }
                | Event::CommanderSwapped { .. }
                | Event::PlayerStatusChanged { .. }
                | Event::TeamEliminated { .. }
                | Event::MatchCompleted { .. } => self.public(event),
                Event::AreaStrikeResolved {
                    strike,
                    policy,
                    center,
                    radius,
                    damage,
                } => self.output.push(ObservedEvent::AreaStrikeResolved {
                    strike: *strike,
                    policy: *policy,
                    center: *center,
                    radius: *radius,
                    damage: *damage,
                }),
                Event::AttackResolved {
                    attacker: striker,
                    target: AttackTarget::Unit { unit: target },
                    ..
                } => {
                    let counter = strike_is_counter(&events[index + 1..], *target);
                    self.combat_engaged(*striker, *target, counter, &moved_positions)?;
                }
                Event::AttackResolved {
                    target: AttackTarget::Tile { .. },
                    ..
                }
                | Event::RandomOutcome { .. } => {}
            }
        }
        Ok(())
    }

    /// Report the engagement a strike opens, once per pair of units.
    ///
    /// The first strike between two units is the attacker's, unless it was the
    /// defender's counter fired first: then the striker is the defender and its
    /// target the attacker. The engagement names the attacker either way, and
    /// says which fired first.
    fn combat_engaged(
        &mut self,
        striker: UnitId,
        target: UnitId,
        counter: bool,
        moved_positions: &HashMap<UnitId, Pos>,
    ) -> Result<(), ObserveError> {
        let (attacker, defender) = if counter {
            (target, striker)
        } else {
            (striker, target)
        };
        let pair = if attacker < defender {
            (attacker, defender)
        } else {
            (defender, attacker)
        };
        if !self.engagements.insert(pair) {
            return Ok(());
        }
        let Some(attacker) = self.combat_reference(attacker, moved_positions)? else {
            return Ok(());
        };
        let Some(defender) = self.combat_reference(defender, moved_positions)? else {
            return Ok(());
        };
        self.output.push(ObservedEvent::CombatEngaged {
            attacker,
            defender,
            counter_first: counter,
        });
        Ok(())
    }

    fn combat_reference(
        &self,
        id: UnitId,
        moved_positions: &HashMap<UnitId, Pos>,
    ) -> Result<Option<ObservedUnitRef>, ObserveError> {
        let unit = self
            .next_state
            .units
            .get(id)
            .or_else(|| self.state.units.get(id))
            .ok_or(ObserveError::UnknownUnit(id))?;
        if self.owns_seat(unit.owner) {
            return Ok(Some(ObservedUnitRef::Friendly { unit: id }));
        }
        let position = self
            .next_state
            .units
            .get(id)
            .and_then(board_position)
            .or_else(|| moved_positions.get(&id).copied())
            .or_else(|| self.state.units.get(id).and_then(board_position))
            .ok_or(ObserveError::UnknownUnit(id))?;
        let visible =
            self.pre_view.unit_at(unit, position) || self.post_view.unit_at(unit, position);
        Ok(visible.then(|| enemy_unit_ref(position)))
    }

    /// Emit the payload-free envelope for a public fact.
    ///
    /// [`EventKind::public`] is exhaustive over every kind, so an event that
    /// reaches here without a public spelling is one this match should not have
    /// routed here — and `only_the_documented_kinds_are_public` pins which are
    /// which.
    fn public(&mut self, event: &Event) {
        self.output.extend(
            event
                .kind()
                .public()
                .map(|kind| ObservedEvent::PublicEvent { kind }),
        );
    }

    /// Whether a change from one exact HP to another shows in what the
    /// recipient is told of this unit's HP.
    ///
    /// A repair or a commander's blast leaves some HP unchanged, such as a
    /// whole unit or one at its last point. Reporting the rest to an opponent
    /// whose own reading did not move would tell them the unit was chipped.
    fn hp_change_shows(&self, id: UnitId, from: u8, to: u8) -> bool {
        self.next_state.units.get(id).is_some_and(|unit| {
            let friendly = self.owns_seat(unit.owner);
            let told =
                |hp| ObservedUnitHp::disclosed(self.next_state, &Unit { hp, ..*unit }, friendly);
            told(from) != told(to)
        })
    }

    /// Project an ordinary fact about one unit: a change if the recipient could
    /// see it throughout, otherwise the appearance or disappearance that
    /// crossing the visibility boundary amounts to.
    fn unit_fact(&mut self, id: UnitId, reason: ObservedReason) {
        let Some(unit) = self.next_state.units.get(id) else {
            return;
        };
        match (self.visible_pre(id), self.visible_post(id)) {
            (true, true) => {
                let friendly = self.owns_seat(unit.owner);
                let snapshot = observed_unit_snapshot(self.next_state, unit, friendly);
                self.output.push(ObservedEvent::UnitChanged {
                    unit: snapshot.reference,
                    state: snapshot,
                    reason,
                });
            }
            (false, true) => {
                if let Some(position) = board_position(unit) {
                    let friendly = self.owns_seat(unit.owner);
                    self.push_appeared(unit, position, friendly);
                }
            }
            (true, false) => {
                if let Some(position) = self.state.units.get(id).and_then(board_position) {
                    self.push_disappeared(id, position);
                }
            }
            (false, false) => {}
        }
    }

    /// Project a move. The recipient's own move is reported in full; an
    /// opponent's is reported only along the stretch the recipient could watch.
    fn movement(
        &mut self,
        id: UnitId,
        from: Pos,
        to: Pos,
        path: &[Pos],
    ) -> Result<(), ObserveError> {
        let unit = self
            .state
            .units
            .get(id)
            .ok_or(ObserveError::UnknownUnit(id))?;
        if self.owns_seat(unit.owner) {
            self.output.push(ObservedEvent::UnitMoved {
                unit: ObservedUnitRef::Friendly { unit: id },
                from,
                to,
                path: path.to_vec(),
            });
            return Ok(());
        }
        match (self.visible_pre(id), self.visible_post(id)) {
            (true, false) => self.push_disappeared(id, from),
            (false, true) => {
                if let Some(snapshot) = self.next_state.units.get(id) {
                    self.push_appeared(snapshot, to, false);
                }
            }
            (true, true) => {
                let post_unit = self
                    .next_state
                    .units
                    .get(id)
                    .ok_or(ObserveError::UnknownUnit(id))?;
                let observed_path = path
                    .iter()
                    .copied()
                    .filter(|position| {
                        self.pre_view.unit_at(post_unit, *position)
                            || self.post_view.unit_at(post_unit, *position)
                    })
                    .collect();
                self.output.push(ObservedEvent::UnitMoved {
                    unit: enemy_unit_ref(to),
                    from,
                    to,
                    path: observed_path,
                });
            }
            (false, false) => {}
        }
        Ok(())
    }

    /// Project a removal. An opponent's removal is only disclosed where the
    /// recipient can see the tile it happened on; otherwise the unit merely
    /// disappears.
    fn removal(&mut self, id: UnitId, reason: ObservedReason) -> Result<(), ObserveError> {
        let unit = self
            .state
            .units
            .get(id)
            .ok_or(ObserveError::UnknownUnit(id))?;
        if self.owns_seat(unit.owner) {
            self.output.push(ObservedEvent::UnitRemoved {
                unit: ObservedUnitRef::Friendly { unit: id },
                reason,
            });
        } else if self.visible_pre(id) {
            // A removed enemy that was visible must have been on the board:
            // visibility is only ever computed for board positions.
            let position = board_position(unit).ok_or(ObserveError::UnknownUnit(id))?;
            if self.post_view.position(position) {
                self.output.push(ObservedEvent::UnitRemoved {
                    unit: enemy_unit_ref(position),
                    reason,
                });
            } else {
                self.push_disappeared(id, position);
            }
        }
        Ok(())
    }

    fn push_appeared(&mut self, unit: &Unit, position: Pos, friendly: bool) {
        if self.appeared.insert(unit.id) {
            self.output.push(ObservedEvent::UnitAppeared {
                unit: observed_unit_snapshot(self.next_state, unit, friendly),
                position,
            });
        }
    }

    fn push_disappeared(&mut self, id: UnitId, position: Pos) {
        if self.disappeared.insert(id) {
            self.output.push(ObservedEvent::UnitDisappeared {
                unit: enemy_unit_ref(position),
                position,
            });
        }
    }
}

fn observed_unit_snapshot(state: &State, unit: &Unit, friendly: bool) -> ObservedUnit {
    observed_unit_snapshot_owned(state, unit, friendly, state.player_id(unit.owner).clone())
}

#[inline(always)]
fn observed_unit_snapshot_owned(
    state: &State,
    unit: &Unit,
    friendly: bool,
    owner: PlayerId,
) -> ObservedUnit {
    ObservedUnit {
        reference: if friendly {
            ObservedUnitRef::Friendly { unit: unit.id }
        } else {
            enemy_unit_ref(
                board_position(unit).expect("an observed enemy unit must be on the board"),
            )
        },
        kind: unit.kind,
        owner,
        hp: ObservedUnitHp::disclosed(state, unit, friendly),
        fuel: unit.fuel,
        ammo: unit.ammo,
        action: unit.action,
        concealment: unit.concealment,
        location: unit.location,
    }
}

/// Whether a strike at `target` was a counter, by the cause of the damage it
/// did: every strike reports the damage it did to its target before the next
/// strike resolves, and a counter's is caused by `combat-counter`.
///
/// The striker cannot say it: under a counter-first commander the defender
/// strikes first. The transition's `apply_hit` keeps the order this reads,
/// and `every_strike_on_a_unit_is_followed_by_the_damage_it_did` in
/// `tests/invariants.rs` holds it to that over the corpus.
fn strike_is_counter(after: &[Event], target: UnitId) -> bool {
    after
        .iter()
        .take_while(|event| !matches!(event, Event::AttackResolved { .. }))
        .find_map(|event| match event {
            Event::UnitDamaged { unit, reason, .. } if *unit == target => {
                Some(matches!(reason, Reason::Known(KnownReason::CombatCounter)))
            }
            _ => None,
        })
        .unwrap_or(false)
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn enemy_unit_ref(position: Pos) -> ObservedUnitRef {
    ObservedUnitRef::Enemy { position }
}

fn board_position(unit: &Unit) -> Option<Pos> {
    match unit.location {
        Location::Board { position } => Some(position),
        Location::Cargo { .. } => None,
    }
}
/// What the projection *does* is asserted by `spec/fixtures/fog/**` through the
/// conformance corpus and the goldens, against the real visibility operators.
/// What is left for Rust is the wire shape of the values it returns, which no
/// fixture pins independently of the projection that produced it.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::semantic::UnitKindId;
    use serde_json::json;

    /// Every branch of `spec/schema/observed-event.schema.json`, in the shape
    /// the schema names it. The goldens cover whichever branches the corpus
    /// happens to produce; this covers all eleven.
    #[test]
    fn observed_events_serialize_as_their_schema_branches() {
        let enemy = ObservedUnitRef::Enemy {
            position: Pos::new(1, 2),
        };
        let friendly = ObservedUnitRef::Friendly {
            unit: UnitId::new(7),
        };
        let unit = ObservedUnit {
            reference: friendly,
            kind: UnitKindId::Infantry,
            owner: PlayerId::from("p1"),
            hp: ObservedUnitHp::Exact(100),
            fuel: 99,
            ammo: 0,
            action: UnitAction::Ready,
            concealment: Concealment::Exposed,
            location: Location::Board {
                position: Pos::new(1, 2),
            },
        };
        let cases = [
            (
                ObservedEvent::UnitMoved {
                    unit: enemy,
                    from: Pos::new(0, 0),
                    to: Pos::new(1, 2),
                    path: vec![Pos::new(0, 0), Pos::new(1, 2)],
                },
                json!({"type":"unit-moved","unit":{"type":"enemy","position":[1,2]},
                       "from":[0,0],"to":[1,2],"path":[[0,0],[1,2]]}),
            ),
            (
                ObservedEvent::UnitAppeared {
                    unit: unit.clone(),
                    position: Pos::new(1, 2),
                },
                json!({"type":"unit-appeared","unit":serde_json::to_value(&unit).unwrap(),
                       "position":[1,2]}),
            ),
            (
                ObservedEvent::UnitDisappeared {
                    unit: enemy,
                    position: Pos::new(1, 2),
                },
                json!({"type":"unit-disappeared","unit":{"type":"enemy","position":[1,2]},
                       "position":[1,2]}),
            ),
            (
                ObservedEvent::MovementStopped { unit: friendly },
                json!({"type":"movement-stopped","unit":{"type":"friendly","unit":7}}),
            ),
            (
                ObservedEvent::CombatEngaged {
                    attacker: friendly,
                    defender: enemy,
                    counter_first: false,
                },
                json!({"type":"combat-engaged",
                       "attacker":{"type":"friendly","unit":7},
                       "defender":{"type":"enemy","position":[1,2]}}),
            ),
            (
                ObservedEvent::CombatEngaged {
                    attacker: enemy,
                    defender: friendly,
                    counter_first: true,
                },
                json!({"type":"combat-engaged",
                       "attacker":{"type":"enemy","position":[1,2]},
                       "defender":{"type":"friendly","unit":7},
                       "counter_first":true}),
            ),
            (
                ObservedEvent::UnitChanged {
                    unit: friendly,
                    state: unit.clone(),
                    reason: ObservedReason::Declared(KnownReason::Combat.into()),
                },
                json!({"type":"unit-changed","unit":{"type":"friendly","unit":7},
                       "state":serde_json::to_value(&unit).unwrap(),"reason":"combat"}),
            ),
            (
                ObservedEvent::UnitRemoved {
                    unit: friendly,
                    reason: ObservedReason::Kind(crate::event::EventKind::UnitsJoined),
                },
                json!({"type":"unit-removed","unit":{"type":"friendly","unit":7},
                       "reason":"units-joined"}),
            ),
            (
                ObservedEvent::AreaStrikeResolved {
                    strike: 0,
                    policy: AreaStrikePolicy::UnitValue,
                    center: Pos::new(3, 4),
                    radius: 2,
                    damage: 30,
                },
                json!({"type":"area-strike-resolved","strike":0,"policy":"unit-value",
                       "center":[3,4],"radius":2,"damage":30}),
            ),
            (
                ObservedEvent::PublicEvent {
                    kind: PublicEventKind::DayAdvanced,
                },
                json!({"type":"public-event","kind":"day-advanced"}),
            ),
        ];
        for (event, expected) in cases {
            assert_eq!(serde_json::to_value(&event).unwrap(), expected);
            assert_eq!(
                serde_json::from_value::<ObservedEvent>(expected).unwrap(),
                event
            );
        }

        let tile = ObservedTile {
            terrain: TerrainId::Plain,
            visibility: TileVisibility::Visible,
            owner: ObservedTileOwner::NotOwnable,
            capture_points: None,
            silo: None,
            rare: None,
        };
        assert_eq!(
            serde_json::to_value(ObservedEvent::TileChanged {
                position: Pos::new(1, 2),
                tile,
                reason: ObservedReason::Kind(crate::event::EventKind::CaptureChanged),
            })
            .unwrap(),
            json!({"type":"tile-changed","position":[1,2],
                   "tile":{"terrain":"plain","visibility":"visible"},
                   "reason":"capture-changed"})
        );

        let player = ObservedPlayer::Public {
            id: PlayerId::from("p2"),
            team: TeamId::from("t2"),
            relation: Relation::Opponent,
            funds: None,
            status: PlayerStatus::Active,
            commanders: vec![],
            power_state: PowerState::None,
        };
        assert_eq!(
            serde_json::to_value(ObservedEvent::PlayerChanged {
                player: PlayerId::from("p2"),
                state: player.clone(),
                reason: ObservedReason::Declared(KnownReason::Combat.into()),
            })
            .unwrap(),
            json!({"type":"player-changed","player":"p2",
                   "state":serde_json::to_value(&player).unwrap(),"reason":"combat"})
        );
    }

    #[test]
    fn an_opponent_with_funds_reads_back_as_an_opponent() {
        // Without fog an opponent's entry has a teammate's fields, so only
        // `relation` tells the two apart.
        let opponent = ObservedPlayer::Public {
            id: PlayerId::from("p2"),
            team: TeamId::from("t2"),
            relation: Relation::Opponent,
            funds: Some(4000),
            status: PlayerStatus::Active,
            commanders: vec![],
            power_state: PowerState::None,
        };
        let wire = serde_json::to_value(&opponent).unwrap();
        assert_eq!(wire["funds"], json!(4000));
        assert_eq!(
            serde_json::from_value::<ObservedPlayer>(wire).unwrap(),
            opponent
        );
    }

    #[test]
    fn hidden_hp_has_an_explicit_wire_value() {
        assert_eq!(
            serde_json::to_value(ObservedUnitHp::Hidden(HiddenUnitHp::Hidden)).unwrap(),
            json!("hidden")
        );
        assert_eq!(
            serde_json::from_value::<ObservedUnitHp>(json!("hidden")).unwrap(),
            ObservedUnitHp::Hidden(HiddenUnitHp::Hidden)
        );
    }

    /// A bare 7 is 7 exact points, so displayed bars must say what they are.
    #[test]
    fn displayed_hp_cannot_be_read_as_exact_hp() {
        for (exact, bars) in [
            (1, 1),
            (10, 1),
            (61, 7),
            (70, 7),
            (71, 8),
            (91, 10),
            (100, 10),
        ] {
            let hp = ObservedUnitHp::displayed(exact);
            let wire = serde_json::to_value(hp).unwrap();
            assert_eq!(wire, json!({ "displayed": bars }));
            assert_eq!(serde_json::from_value::<ObservedUnitHp>(wire).unwrap(), hp);
            assert_eq!(hp.exact(), None);
            assert_eq!(hp.possible(), HpRange::displayed(bars));
        }
        for bars in [0, 11] {
            serde_json::from_value::<ObservedUnitHp>(json!({ "displayed": bars })).unwrap_err();
        }
    }

    /// `self` is a Rust keyword and the schema's value for the recipient's own
    /// seat, so the rename is the only thing keeping the two spellings apart.
    #[test]
    fn relation_self_serializes_as_schema_value() {
        assert_eq!(serde_json::to_value(Relation::Self_).unwrap(), "self");
    }

    /// A strike is a counter only if the damage it did to its own target, the
    /// first before the next strike, was caused by a counter.
    #[test]
    fn a_strike_is_a_counter_by_the_damage_it_did_to_its_target() {
        let target = UnitId::new(1);
        let other = UnitId::new(2);
        let damaged = |unit, reason: KnownReason| Event::UnitDamaged {
            unit,
            from_hp: 100,
            to_hp: 50,
            reason: reason.into(),
        };
        let next_strike = Event::AttackResolved {
            attacker: target,
            weapon: crate::combat::Weapon::Ammo,
            target: AttackTarget::Unit { unit: other },
        };
        let cases = [
            (vec![damaged(target, KnownReason::CombatCounter)], true),
            (vec![damaged(target, KnownReason::Combat)], false),
            (
                vec![
                    damaged(other, KnownReason::CombatCounter),
                    damaged(target, KnownReason::Combat),
                ],
                false,
            ),
            (
                vec![next_strike, damaged(target, KnownReason::CombatCounter)],
                false,
            ),
            (Vec::new(), false),
        ];
        for (after, counter) in cases {
            assert_eq!(strike_is_counter(&after, target), counter, "{after:?}");
        }
    }
}
