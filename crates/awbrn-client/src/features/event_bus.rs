use crate::core::view::ViewTransform;
use crate::features::camera::compute_map_dimensions;
use crate::modes::replay::playback::ReplaySpeed;
use awbrn_bevy::world::GameMap;
use awbrn_map::Tile;
pub use awbrn_protocol::PostMoveAction;
use awvm::semantic::PlayerId;
use bevy::prelude::*;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// A resource that receives events of type T.
///
/// Its presence in the world signals that someone is listening for T events.
/// Systems dedicated solely to emitting T can use
/// `run_if(resource_exists::<EventSink<T>>)` to skip work when no listener
/// is registered.
#[derive(Resource)]
pub struct EventSink<T: Send + Sync + 'static>(Arc<dyn Fn(T) + Send + Sync + 'static>);

impl<T: Send + Sync + 'static> std::fmt::Debug for EventSink<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EventSink").finish_non_exhaustive()
    }
}

impl<T: Send + Sync + 'static> EventSink<T> {
    pub fn new(f: impl Fn(T) + Send + Sync + 'static) -> Self {
        Self(Arc::new(f))
    }

    pub fn emit(&self, payload: T) {
        (self.0)(payload);
    }
}

/// The number JavaScript knows a player by.
///
/// The engine names players with strings, and every one this client meets is
/// a decimal number: an AWBW game player id in an archive or on the planner,
/// and a seat index in a live match.
pub fn js_player_id(player: &PlayerId) -> u32 {
    player.parse().expect("player ids are decimal numbers")
}

/// The engine's name for the player JavaScript calls `id`.
pub fn player_id_from_js(id: u32) -> PlayerId {
    PlayerId::from(id.to_string())
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct NewDay {
    pub day: u32,
}

/// What a board moment marks: a turn beginning, or a commander's power.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub enum BoardMomentKind {
    Turn,
    Power,
    SuperPower,
}

/// A moment the board marks as it is shown: a turn beginning, or a power
/// going up. The board rings the army's units for a power; the page crosses
/// the screen in the army's color, and lets a press put it away.
///
/// Sent as the action is shown, never for a jump or a seek past it.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct BoardMoment {
    pub kind: BoardMomentKind,
    pub day: u32,
    /// The seat whose turn begins, or whose commander's power goes up.
    pub player_id: u32,
    /// Whether the turn is the first of its day.
    pub new_day: bool,
    /// How long, in ms, the page shows it: as long as the moment holds a
    /// playing archive. Longer with less motion, when words that stand still
    /// are the whole of it.
    pub lasts_ms: u32,
}

/// Where the viewer is standing in an archive, and what is beside them.
///
/// Everything the controls need to draw themselves: which steps are still
/// available, and what the moment being read is called.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ReplayPositionChanged {
    /// How many actions have been played, so `0` opens the archive.
    pub index: u32,
    pub total: u32,
    pub day: u32,
    /// The seat holding the turn, absent once the game is over.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub active_player_id: Option<u32>,
    /// Where a step back by a whole turn lands, absent in the first turn.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub previous_turn_index: Option<u32>,
    /// Where a step on by a whole turn lands, absent in the last turn.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub next_turn_index: Option<u32>,
    /// Whether the archive is playing itself.
    pub playing: bool,
    /// How fast its moves go: 1, 2 or 4 times a unit's own pace.
    pub speed: ReplaySpeed,
}

/// Whose eyes the archive is being watched through.
///
/// The two fields are one state between them. A viewer who follows the turn
/// has a seat at every moment but is not held to one, so the seat is reported
/// with the following rather than instead of it: the controls need the seat to
/// say who is being watched, and the flag to say which control is pressed.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ReplayViewpointChanged {
    /// The seat the board is drawn for, absent while watching every seat at
    /// once and while the followed turn belongs to nobody.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub player_id: Option<u32>,
    /// Whether the seat moves with the turn instead of staying where it was put.
    pub follows_active_player: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct TileSelected {
    pub x: u8,
    pub y: u8,
    pub terrain_type: String,
}

/// A unit carried by the unit on the hovered tile.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct HoveredCargoUnit {
    pub unit: awvm::ruleset::UnitKind,
    pub name: String,
    pub faction_code: String,
    pub health: Option<u8>,
    pub ammo: Option<u32>,
    pub max_ammo: u32,
    pub fuel: Option<u32>,
    pub max_fuel: u32,
}

/// How the ammunition of a unit reads on the tile readout.
///
/// The three cases say different things and must not collapse into one number:
/// a transport carries no weapon, an infantry rifle never runs out, and every
/// other weapon spends rounds that can run out.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub enum AmmoDisplay {
    /// The unit has no weapon, so the readout shows no ammunition at all.
    None,
    /// Every weapon of this unit fires without ammunition.
    Unlimited,
    /// The unit spends ammunition: `ammo` and `max_ammo` apply.
    Counted,
}

impl AmmoDisplay {
    /// What the ruleset says about the weapons of one unit kind.
    pub fn for_unit(unit: awvm::ruleset::UnitKind) -> Self {
        match awvm::ruleset::profile(unit).weapon_policy {
            awvm::ruleset::WeaponPolicy::None => Self::None,
            awvm::ruleset::WeaponPolicy::Unlimited => Self::Unlimited,
            awvm::ruleset::WeaponPolicy::Ammo | awvm::ruleset::WeaponPolicy::AmmoWithUnlimited => {
                Self::Counted
            }
        }
    }
}

/// The visible unit on the hovered tile.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct HoveredUnit {
    pub unit: awvm::ruleset::UnitKind,
    pub name: String,
    pub faction_code: String,
    pub health: Option<u8>,
    /// `None` when the unit carries the resource but its amount is unknown.
    pub ammo: Option<u32>,
    pub max_ammo: u32,
    pub ammo_display: AmmoDisplay,
    pub fuel: Option<u32>,
    pub max_fuel: u32,
    /// Fuel at or under the quarter mark the board's status corner warns at.
    pub low_fuel: bool,
    /// Ammunition at or under the same quarter mark.
    pub low_ammo: bool,
    pub loaded_units: Vec<HoveredCargoUnit>,
}

/// Information the presentation can show for one hovered board tile.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct HoveredTile {
    pub x: u8,
    pub y: u8,
    /// The kind of terrain alone: `Shoal`, `HQ`. The tile art carries the shape
    /// it is drawn in and the color of the army that holds it.
    pub terrain_name: String,
    /// The army holding this tile, for tiles an army can hold. The readout
    /// shows the owner in the sprite rather than in the name, so this is what
    /// its accessible description says instead.
    pub terrain_owner: Option<String>,
    /// Capture points this property still owes before it changes hands, when a
    /// visible unit is taking it. `None` when nothing is being captured here.
    pub capture_remaining: Option<u8>,
    pub terrain_sprite_index: u16,
    pub defense_stars: u8,
    pub unit: Option<HoveredUnit>,
}

/// What the board is reporting about a unit the player is reading.
///
/// `unit: None` clears the readout's three lines. The numbers arrive with the
/// paint they describe, so the legend on screen cannot name a value the board
/// is not drawing.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct UnitInspectionChanged {
    pub unit: Option<InspectedUnitReadout>,
    /// Whether the reading ended because the player let the unit go with
    /// Escape. A unit that acted is let go once its walk ends, and the turn
    /// passing or the unit leaving the board end a reading too: each of
    /// those says itself, so only this one is the page's to say.
    pub stepped_back: bool,
}

/// The three answers a unit gives about itself.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct InspectedUnitReadout {
    /// The kind of unit, so the block can lead with the same art the board is
    /// drawing it in. The window names its subject in every block, and this
    /// block's subject is the only one the pointer is not already resting on.
    pub unit: awvm::ruleset::UnitKind,
    pub name: String,
    pub faction_code: String,
    /// Where the unit stands, which is not always the tile the pointer is on.
    pub position: Tile,
    /// Movement points, after fuel and the commander.
    pub movement: u32,
    /// Whether the unit has moved or acted this turn. Its movement is then
    /// spent, even for a transport that stays in color to unload.
    pub moved: bool,
    /// The lowest tile of the firing band, absent for a unit with no weapon.
    pub range_minimum: Option<u32>,
    /// The highest tile of the firing band, absent for a unit with no weapon.
    pub range_maximum: Option<u32>,
    /// What the unit sees, absent in a match without fog.
    ///
    /// Sight decides nothing on a map where nothing is hidden, so the board
    /// does not paint it there and the readout does not name it. The line and
    /// the field arrive and leave together, which is what lets the line be
    /// read as the field's legend rather than as a second opinion.
    pub sight: Option<InspectedSight>,
    /// Whether the unit is in hand, picked up to be given orders now, rather
    /// than only read: another army's, or one of the player's own that cannot
    /// act, as off their turn or once it has moved.
    pub commanded: bool,
    /// The seat the unit belongs to, absent where the board has no roster.
    /// Its army's colors are not enough to say whose it is, since a player can
    /// show any army in any colors.
    pub player_id: Option<u32>,
}

/// How far a unit sees, against how far its kind sees before anything moves it.
///
/// The base travels with the effective value rather than being reduced to a
/// flag, because rain cutting a Recon's sight and a mountain raising it are
/// opposite facts. The readout marks the difference rather than explaining it,
/// so a player watching the weather turn sees what it cost without reading a
/// sentence.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct InspectedSight {
    /// Effective sight, after the commander, the terrain and the weather.
    pub tiles: u32,
    /// What this kind of unit sees before any of that.
    pub base: u32,
}

/// The current hovered tile. `tile: None` clears the presentation readout.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct TileHoverChanged {
    pub tile: Option<HoveredTile>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ProductionSite {
    pub x: u8,
    pub y: u8,
    pub facility: awvm::ruleset::Terrain,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ProductionOption {
    pub unit: awvm::ruleset::UnitKind,
    pub name: String,
    pub cost: u32,
    /// Whether the player's funds reach `cost`. An unaffordable unit is still
    /// listed, priced, and struck through, the way the source game lists it.
    pub affordable: bool,
    /// A Lab unit the player cannot build until they own a Lab. The menu
    /// lists it after what they can build, so the reward of a capture is in
    /// view where it is spent.
    pub lab_locked: bool,
}

/// What the player still has in hand this turn.
///
/// Ending a turn is the one move that cannot be taken back, so the page asks
/// before spending it. This is what makes the question worth asking rather than
/// a habit to click through: it names what is being left behind.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq, Default)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct TurnReadinessChanged {
    /// Units of the viewer's that have not acted yet, in reading order.
    pub idle: Vec<IdleUnit>,
    /// Properties the viewer could still build from.
    pub free_sites: u32,
    /// The action of a live match the counts are true after: the last one the
    /// board has finished drawing. Absent off a live match, and from when the
    /// board is read until it is the match's again. The page is told of an
    /// action before the board draws it, so counts from before the action
    /// that began the turn are not of that turn, whatever they say.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub action: Option<u32>,
}

/// A unit that has not acted yet, and where it stands.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct IdleUnit {
    pub unit: awvm::ruleset::UnitKind,
    pub x: u8,
    pub y: u8,
}

/// The board turned down a destination the player picked.
///
/// No order can end the move on that tile: the unit can cross it but not stop
/// there, most often because another unit stands on it that it can neither
/// join nor board. The unit stays in hand and the board marks the tile; this
/// is for the page to say so in words, to a screen reader as much as anyone.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct DestinationRefused {
    pub x: u8,
    pub y: u8,
    pub reason: RefusalReason,
}

/// Why no order could end the move on a tile.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub enum RefusalReason {
    /// A unit of the player's side stands there, of a kind the mover can
    /// neither join nor board.
    OccupiedByAlly,
    /// A unit of the mover's own kind stands there, but joining it is not
    /// allowed: it is at full health, or one of the two carries cargo.
    CannotJoin,
    /// A transport that could carry the mover stands there, but has no room
    /// for it.
    CannotLoad,
    /// Nothing the rules offer ends a move there, for any other reason: a
    /// unit that cannot stay on its own tile, or a menu that came back empty.
    NoOrders,
    /// The tile is past where the unit can go this turn.
    OutOfRange,
}

/// The player asked, from the board, to end the turn.
///
/// The board never ends one itself. It reports the key and what was still in
/// hand when it was pressed; the page asks the question and sends the command.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct EndTurnRequested {
    pub idle_units: u32,
    pub free_sites: u32,
}

/// Where a menu belongs on the canvas, in the logical pixels a pointer event
/// reports.
///
/// A menu belongs beside the tile it is about, not beside whatever opened it.
/// With a pointer the two are the same place; from the keyboard there is no
/// press at all, and the last one may be a whole turn old.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ScreenPoint {
    pub x: i32,
    pub y: i32,
}

/// The production menu implied by the current board selection.
/// `site: None` tells presentation clients to close any open menu.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ProductionOptionsChanged {
    pub site: Option<ProductionSite>,
    pub options: Vec<ProductionOption>,
    /// Where the site is on the canvas, when the board can say.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub anchor: Option<ScreenPoint>,
}

/// One order on the destination menu.
///
/// Every entry here was accepted by the AWVM reducer against the recipient's
/// own observation. The interface never decides what a unit may do.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct UnitActionOption {
    /// The label the source game uses for this order.
    pub name: String,
    pub action: UnitOrder,
    /// What firing this order would cost both sides. Present only on attacks,
    /// and absent even there when AWVM could not answer — a row with no number
    /// is the honest fallback, and a wrong number is not.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub forecast: Option<AttackForecast>,
    /// The unit an unload puts down. Present only on unloads.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub cargo: Option<CargoBadge>,
}

impl UnitActionOption {
    /// An order with nothing to forecast, which is every order but an attack.
    pub fn plain(name: impl Into<String>, action: UnitOrder) -> Self {
        Self {
            name: name.into(),
            action,
            forecast: None,
            cargo: None,
        }
    }
}

/// A carried unit as its Unload row draws it: the board's marks on its sprite.
///
/// The row names no tile. Where the cargo lands is picked on the board, so
/// what tells two rows apart is what the board would draw on each unit.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct CargoBadge {
    pub unit: awvm::ruleset::UnitKind,
    pub name: String,
    pub faction_code: String,
    /// Health as the game shows it.
    pub health: Option<u8>,
    pub low_fuel: bool,
    pub low_ammo: bool,
}

/// The tile a cargo would land on, as a sentence names it.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct DropAim {
    /// The Unload row whose cargo would land there. A pointer aims a lone
    /// cargo before its row is armed, and that row is then the chosen one.
    pub row: usize,
    pub x: u8,
    pub y: u8,
    pub terrain_name: String,
    pub defense_stars: u8,
}

/// The damage one strike lands, from its unluckiest roll to its luckiest, in
/// percentage points of a unit at full health.
///
/// Percentages rather than HP because that is the number AWVM's combat
/// arithmetic works in and the vocabulary AWBW's own calculator uses. The
/// figure is not limited by what the target still has, for the same reason
/// AWBW does not limit it: 101 and 160 against the same unit are a bare kill
/// and an overkill, and a player picks a different attacker for each. `low`
/// equals `high` whenever no commander in the exchange grants luck.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct DamageBracket {
    pub low: u16,
    pub high: u16,
}

/// What one attack would cost both sides, before any dice.
///
/// The two brackets are not independent: a counter is scored from what the
/// strike left standing, so `damage.high` pairs with `counter.low` and
/// `damage.low` pairs with `counter.high`. Presentation must read them that
/// way rather than as two separate rolls.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct AttackForecast {
    pub target: ForecastTarget,
    pub damage: DamageBracket,
    /// What comes back, when anything can. `None` is not a counter of zero:
    /// no reply and a reply that happens to do nothing are different facts and
    /// a player acts differently on each.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub counter: Option<DamageBracket>,
    /// Whether the defender's commander answers before the shot that provoked
    /// it, which is what makes this attacker's own damage depend on the reply.
    pub counter_first: bool,
    /// Whether even the weakest roll finishes the target, whatever exact health
    /// the bars it is shown in allow.
    pub destroys: bool,
    /// Whether some roll finishes it at some health its bars allow, when that
    /// is not certain. It covers the luck and the unseen chip damage alike.
    pub may_destroy: bool,
    /// Whether even the weakest reply finishes the attacker.
    pub counter_destroys: bool,
    /// Whether the strongest reply finishes the attacker, when the weakest
    /// does not.
    pub counter_may_destroy: bool,
    /// Whether the target's commander hides its health. The ranges then cover
    /// every health from 1 to 100, which is worth saying only at the ends that
    /// bound the player: the least the strike does and the most the reply
    /// takes.
    pub health_hidden: bool,
    /// The health the target may be left with, as the board shows health, or
    /// `None` when its health is hidden or it is a tile.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub health_left: Option<HealthLeft>,
    /// The least damage that destroys the target whatever exact health it has,
    /// when some rolls deal that much and some do not.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub destroyed_from: Option<u16>,
}

/// The health a unit may be left with, as the board shows health.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct HealthLeft {
    pub low: u8,
    pub high: u8,
}

/// What the unit in hand would do to everything it can fire on.
///
/// It is the same arithmetic the destination menu prints, shown one step
/// earlier: a player choosing a target is choosing between exchanges, and the
/// choice is made before the unit has been committed to a firing tile.
#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct AttackPreviewChanged {
    /// The unit that would fire, so the readout can name the exchange from the
    /// seat the player is sitting in.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub attacker: Option<UnitBadge>,
    /// Every target in reach, units before tiles, in map order.
    pub targets: Vec<AttackAim>,
    /// The one of `targets` that is aimed at.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub aimed: Option<usize>,
}

impl AttackPreviewChanged {
    /// The exchange aimed at.
    pub fn aim(&self) -> Option<&AttackAim> {
        self.targets.get(self.aimed?)
    }
}

/// One exchange on offer: its forecast, where it stands, and what it charges.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct AttackAim {
    pub forecast: AttackForecast,
    /// The tile aimed at, which the forecast stands beside. It is not the
    /// readout's tile: a finger panning the board moves that, and leaves the
    /// aim where it was.
    pub target: Tile,
    /// The power charge the exchange gives both sides. A tile charges nobody.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub charge: Option<ExchangeCharge>,
}

/// The power charge an exchange gives both sides, in the unit the players'
/// own charge is told in.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ExchangeCharge {
    pub attacker: ChargeGain,
    pub target: ChargeGain,
}

/// The charge one side gains: no less than `low` and no more than `high`,
/// whatever the rolls and whatever health is out of view.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ChargeGain {
    pub low: u64,
    pub high: u64,
}

/// A unit as the menu draws and names it.
///
/// Enough to put a sprite, an army and a health beside a number, and no more:
/// this is identity for a readout, not the tile inspector.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct UnitBadge {
    pub unit: awvm::ruleset::UnitKind,
    pub name: String,
    pub faction_code: String,
    /// Health as the game shows it, or `None` when it is hidden.
    pub health: Option<u8>,
}

/// What an attack is aimed at, as the order names it.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ForecastTarget {
    Unit {
        unit: awvm::ruleset::UnitKind,
        name: String,
        faction_code: String,
        /// Health as the game shows it, or `None` when it is hidden.
        health: Option<u8>,
    },
    /// A destructible tile: a pipe seam. It has no army and does not answer.
    Tile { name: String },
}

/// The command represented by one entry in the unit order menu.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UnitOrder {
    Move {
        action: PostMoveAction,
    },
    /// Put one cargo down. The tile is picked on the board from `tiles`, so
    /// one row stands for every tile it may land on.
    Unload {
        cargo_id: u32,
        tiles: Vec<Tile>,
    },
    Delete {
        /// The army has no other unit, counting out what this one carries: an
        /// army with none left is routed.
        last_unit: bool,
    },
}

/// The destination menu implied by the current proposal, or its closing.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct UnitActionsChanged {
    /// The orders on offer, or `None` once they close.
    pub menu: Option<UnitActionsMenu>,
    /// Whether these orders closed because the player stepped back from them
    /// with Escape, Back or the close key. An order chosen, a refusal put
    /// back and a board that moved on close them too: each of those says
    /// itself, so only this one is the page's to say.
    pub stepped_back: bool,
}

impl UnitActionsChanged {
    /// The orders closed, stepped back from or not.
    pub fn closed(stepped_back: bool) -> Self {
        Self {
            menu: None,
            stepped_back,
        }
    }

    /// The orders open, or changed in place.
    pub fn open(menu: UnitActionsMenu) -> Self {
        Self {
            menu: Some(menu),
            stepped_back: false,
        }
    }
}

/// The orders a unit may be given where it is going.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct UnitActionsMenu {
    pub destination: Tile,
    pub options: Vec<UnitActionOption>,
    /// Which order to highlight first. A drag released on an enemy is explicit
    /// attack intent, and the menu opens saying so.
    pub preselected: Option<usize>,
    /// The unit being commanded. It is the same for every order, so a menu that
    /// forecasts names it once at the head rather than on each row.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub attacker: Option<UnitBadge>,
    /// Where the destination is on the canvas, when the board can say.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub anchor: Option<ScreenPoint>,
    /// Whether a desktop menu opens with its caret on an order. The orders
    /// that come back after a drop open without one, so a ready transport's
    /// reach stays on show until the player points at an Unload row.
    pub opens_with_caret: bool,
    /// The Unload row whose cargo is being put down. Its tiles answer a press
    /// on the board, and the menu asks only for the commit or the way back.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub armed: Option<usize>,
    /// Where a cargo would land, once a tile is aimed at.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub aim: Option<DropAim>,
}

/// How the page let go of the orders.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub enum Dismissal {
    /// Back or Escape: one stage back, from an armed cargo to the orders and
    /// from the orders to the unit.
    Back,
    /// A press outside the menu. The board answers a press on itself too.
    PressOutside,
    /// The phone dock's close key: out of the orders from any stage.
    Close,
}

/// An atomic move-and-act intent chosen on the live board. The browser forwards
/// this as the server's `moveUnit` command; the outcome remains entirely
/// authoritative on the server.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct MoveCommandRequested {
    pub unit_id: u32,
    pub path: Vec<Tile>,
    pub action: PostMoveAction,
}

/// A standalone free-unload intent chosen on the live board.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct UnloadCommandRequested {
    pub transport_id: u32,
    pub cargo_id: u32,
    pub position: Tile,
}

/// A voluntary unit-removal intent chosen on the live board.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct DeleteUnitCommandRequested {
    pub unit_id: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct MapDimensions {
    pub width: f32,
    pub height: f32,
}

/// A board is on screen: the first word of it, before anything it says.
///
/// `generation` is the host's own number for the request the board was
/// loaded for, said back: every event after this one, until the next board
/// opens, is this board's. A host that has asked for a board since can drop
/// them, as they are of a board it no longer shows. `keep_view` is set for
/// the same match sent again, as after a reconnect, which keeps the view the
/// board before it had.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct BoardOpened {
    pub generation: u32,
    pub keep_view: bool,
}

/// The board the host asked for, numbered `generation`, could not be loaded,
/// after it was taken: its map did not load, or the archive's game could not
/// be read from it. The engine holds no board, and the host says why.
///
/// A live match fails after it opens, too, should its position not be set up
/// on its map as the board is built: this then follows the [`BoardOpened`] of
/// the same number, and takes it back.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct BoardFailed {
    pub generation: u32,
    pub reason: String,
}

/// What the camera shows of the board, and how far it may zoom.
///
/// Emitted at most once a frame, and only when one of these values moved, so
/// the page can draw the scale readout, the zoom limits, the edge fades and
/// the locator from it without polling.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct BoardView {
    /// Logical pixels per map pixel: a tile is `16 * scale` CSS pixels wide.
    pub scale: f32,
    /// The scale that shows the whole map in the canvas, which is also the
    /// smallest the board zooms out to.
    pub fit_scale: f32,
    pub max_scale: f32,
    /// The scale below which a tap is too small to commit an order.
    pub touch_floor_scale: f32,
    /// Whether the player has the whole map open: the view Back returns to is
    /// outlined on it, and any zoom away from it closes it.
    pub whole_map: bool,
    /// The canvas, in tiles from the top-left corner of tile (0, 0), y down.
    ///
    /// It is not bounded by the map. The row of terrain overhang above the
    /// first tile row reads as `y` in `[-1, 0)`.
    pub view: TileRect,
    /// The map, in tiles.
    pub map: TileSize,
    /// How the view moves, while anything moves it; absent at rest.
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub motion: Option<ViewMotion>,
    /// Who chose the scale the view shows or is heading for, so a zoom of
    /// the viewer's can be said once it rests and the board's own are not.
    pub scaled_by: ViewMover,
}

/// How the board's view is moving. Who moves it stays with the board.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ViewMotion {
    /// Whether the scale changes as it moves, as a zoom, the whole map or
    /// Back does; a pan, a fling or a slide keeps it.
    pub zooming: bool,
}

/// Who moved the board's view.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub enum ViewMover {
    /// The viewer: a drag or a fling, the wheel, a pinch, the zoom keys,
    /// the whole map, Back, the locator, or the cursor and a unit they
    /// picked up taking the view along.
    Viewer,
    /// The board, bringing another seat's move or a replay's step into
    /// view.
    Follow,
    /// The board on its own: opening, framing a turn, keeping clear of the
    /// orders, or fitting itself to a new canvas.
    #[default]
    Board,
}

/// A rectangle on the tile grid, in fractional tiles.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct TileRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// A size on the tile grid, in whole tiles.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct TileSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ReplayLoadedPlayer {
    pub player_id: u32,
    pub user_id: u32,
    pub order: u32,
    pub team: Option<String>,
    pub eliminated: bool,
    pub faction_code: String,
    pub faction_name: String,
    pub co_key: Option<String>,
    pub co_name: Option<String>,
    pub tag_co_key: Option<String>,
    pub tag_co_name: Option<String>,
}

/// A new archive is on the board, and whether it was played in fog.
///
/// A native AWBRN archive has no AWBW game or map id, and its roster comes
/// with the board: it sends zero ids and no players.
#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct ReplayLoaded {
    pub game_id: u32,
    pub map_id: u32,
    pub day: u32,
    pub fog: bool,
    pub team_game: bool,
    pub players: Vec<ReplayLoadedPlayer>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct PlayerRosterStats {
    pub funds: Option<u32>,
    pub unit_count: Option<u32>,
    pub unit_value: Option<u32>,
    pub income: Option<u32>,
    /// Every capturable tile the army holds, com towers included. It is the
    /// figure `income` is derived from, reported alongside it because a
    /// commander who reads the property count reads this and not the money.
    pub properties: Option<u32>,
    /// How many of those properties are com towers, which is the one property
    /// kind that changes what a unit deals and takes.
    pub com_towers: Option<u32>,
    /// How many of those properties are Labs, which is what lets the army
    /// build the match's Lab units.
    pub labs: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct PlayerRosterEntry {
    pub player_id: u32,
    pub user_id: u32,
    pub turn_order: u32,
    pub team: Option<String>,
    pub eliminated: bool,
    pub actual_faction_code: String,
    pub actual_faction_name: String,
    pub display_faction_code: String,
    pub display_faction_name: String,
    pub faction_code: String,
    pub faction_name: String,
    pub co_key: Option<String>,
    pub co_name: Option<String>,
    pub tag_co_key: Option<String>,
    pub tag_co_name: Option<String>,
    /// Public CO power charge. `None` when no observation has reported one.
    pub power_charge: Option<u32>,
    /// Current charge required to activate this CO's normal power.
    pub cop_cost: Option<u32>,
    /// Current charge required to activate this CO's super power.
    pub scop_cost: Option<u32>,
    /// Charge one power star is worth, so a meter can be drawn in segments.
    pub power_star_charge: Option<u32>,
    /// The power that this player has active.
    pub active_power: Option<awvm::commander::PowerLevel>,
    pub stats: PlayerRosterStats,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct PlayerRosterSnapshot {
    pub match_id: u32,
    pub map_id: u32,
    pub day: u32,
    pub active_player_id: Option<u32>,
    pub players: Vec<PlayerRosterEntry>,
}

pub(crate) fn emit_map_dimensions(
    game_map: Res<GameMap>,
    view: Res<ViewTransform>,
    sink: Res<EventSink<MapDimensions>>,
) {
    sink.emit(compute_map_dimensions(&game_map, view.scale));
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_map::Pos;
    use serde_json::json;

    fn badge() -> UnitBadge {
        UnitBadge {
            unit: awvm::ruleset::UnitKind::Tank,
            name: "Tank".to_string(),
            faction_code: "os".to_string(),
            health: Some(10),
        }
    }

    /// Every tile the page is sent arrives as the `{x, y}` its declarations
    /// promise, not as the `[x, y]` pair the rules' own coordinate is
    /// written as. Each is built from the rules' coordinate, as the board
    /// builds it.
    #[test]
    fn tiles_go_to_the_page_as_points() {
        let aim = AttackPreviewChanged {
            attacker: Some(badge()),
            aimed: Some(0),
            targets: vec![AttackAim {
                forecast: AttackForecast {
                    target: ForecastTarget::Tile {
                        name: "Pipe Seam".to_string(),
                    },
                    damage: DamageBracket { low: 10, high: 10 },
                    counter: None,
                    counter_first: false,
                    destroys: false,
                    may_destroy: false,
                    counter_destroys: false,
                    counter_may_destroy: false,
                    health_hidden: false,
                    health_left: None,
                    destroyed_from: None,
                },
                target: Pos::new(4, 1).into(),
                charge: None,
            }],
        };
        assert_eq!(
            serde_json::to_value(&aim).unwrap()["targets"][0]["target"],
            json!({ "x": 4, "y": 1 })
        );

        let menu = UnitActionsChanged::open(UnitActionsMenu {
            destination: Pos::new(2, 5).into(),
            options: vec![
                UnitActionOption::plain(
                    "Unload",
                    UnitOrder::Unload {
                        cargo_id: 7,
                        tiles: vec![Pos::new(1, 5).into(), Pos::new(2, 6).into()],
                    },
                ),
                UnitActionOption::plain(
                    "Fire",
                    UnitOrder::Move {
                        action: PostMoveAction::Attack {
                            target: Pos::new(3, 5).into(),
                        },
                    },
                ),
            ],
            preselected: None,
            attacker: Some(badge()),
            anchor: None,
            opens_with_caret: true,
            armed: None,
            aim: None,
        });
        let sent = serde_json::to_value(&menu).unwrap();
        assert_eq!(sent["menu"]["destination"], json!({ "x": 2, "y": 5 }));
        assert_eq!(
            sent["menu"]["options"][0]["action"]["tiles"],
            json!([{ "x": 1, "y": 5 }, { "x": 2, "y": 6 }])
        );
        assert_eq!(
            sent["menu"]["options"][1]["action"]["action"]["target"],
            json!({ "x": 3, "y": 5 })
        );

        let order = MoveCommandRequested {
            unit_id: 3,
            path: vec![Pos::new(0, 1).into(), Pos::new(1, 1).into()],
            action: PostMoveAction::Capture,
        };
        assert_eq!(
            serde_json::to_value(&order).unwrap()["path"],
            json!([{ "x": 0, "y": 1 }, { "x": 1, "y": 1 }])
        );
        let unload = UnloadCommandRequested {
            transport_id: 4,
            cargo_id: 7,
            position: Pos::new(3, 2).into(),
        };
        assert_eq!(
            serde_json::to_value(&unload).unwrap()["position"],
            json!({ "x": 3, "y": 2 })
        );
    }

    /// Orders that close, and an aim taken away, carry nothing else: the
    /// page reads the one field for whether there is anything at all.
    #[test]
    fn a_closed_menu_and_a_lost_aim_send_nothing_but_saying_so() {
        assert_eq!(
            serde_json::to_value(UnitActionsChanged::closed(true)).unwrap(),
            json!({ "menu": null, "steppedBack": true })
        );
        // Orders that open are no step back.
        let opened = UnitActionsChanged::open(UnitActionsMenu {
            destination: Tile::new(2, 5),
            options: Vec::new(),
            preselected: None,
            attacker: None,
            anchor: None,
            opens_with_caret: false,
            armed: None,
            aim: None,
        });
        assert_eq!(
            serde_json::to_value(opened).unwrap()["steppedBack"],
            json!(false)
        );
        assert_eq!(
            serde_json::to_value(AttackPreviewChanged::default()).unwrap(),
            json!({ "attacker": null, "targets": [], "aimed": null })
        );
    }
}
