use std::collections::BTreeMap;
use std::num::NonZeroU8;

use awbrn_map::{
    AwbrnMap, AwbrnMapDocument, AwbrnMapMetadata, AwbrnMapUnit, AwbwMapData, Pos, PredeployedUnit,
    ValidatedMapDocument,
};
use awbrn_types::{AwbwTerrain, FactionCode, PlayerFaction, Unit, VisualHp};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tsify::{Ts, Tsify};
use wasm_bindgen::prelude::*;

use crate::subscriber::LoggingConfig;
use crate::{GameServer, GameSetup, MatchSeed, PlayerSetup, StoredActionEvent};
use awbrn_ai::{AiProfile, AiTier};
use awbrn_types::{Co, CoExt};
use awbw_types::AwbwCoId;
use awvm::semantic::ObservedTransition;

#[derive(Debug, Clone, Copy, Tsify, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Error,
    Warn,
    Info,
    Debug,
    Trace,
}

impl From<LogLevel> for tracing::Level {
    fn from(level: LogLevel) -> Self {
        match level {
            LogLevel::Error => Self::ERROR,
            LogLevel::Warn => Self::WARN,
            LogLevel::Info => Self::INFO,
            LogLevel::Debug => Self::DEBUG,
            LogLevel::Trace => Self::TRACE,
        }
    }
}

#[derive(Debug, Clone, Copy, Tsify, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoggingOptions {
    pub level: LogLevel,

    /// Writes how long each span was entered. Keep this off in a cloudflare
    /// worker, where the clock does not move between I/O operations.
    #[tsify(optional)]
    #[serde(default)]
    pub span_durations: bool,
}

#[wasm_bindgen(start)]
fn start() {
    crate::console_writer::install_panic_hook();
}

#[wasm_bindgen(js_name = initLogging)]
pub fn init_logging(options: Ts<LoggingOptions>) -> Result<(), JsError> {
    let options = read_input("options", options)?;
    crate::console_writer::init_logging(LoggingConfig {
        max_level: options.level.into(),
        span_durations: options.span_durations,
    });
    Ok(())
}

/// Normalize and hash an upstream AWBW payload using the canonical Rust map implementation.
#[wasm_bindgen(js_name = importAwbwMapDocument)]
pub fn import_awbw_map_document(
    map_data: Ts<AwbwMapDataWire>,
) -> Result<Ts<ImportedMapDocument>, JsError> {
    let map_data = read_input("mapData", map_data)?;
    let source = AwbwMapData::from(map_data);
    let document = ValidatedMapDocument::try_from(&source)
        .map_err(|error| invalid_input("map", error.to_string()))?;
    let digests = document.digests();

    Ok(ImportedMapDocument {
        document: document.into(),
        content_hash: digests.content_hash.to_string(),
        property_signature: digests.property_signature.to_string(),
        unit_signature: digests.unit_signature.to_string(),
    }
    .into_ts()?)
}

/// How hard an opponent is, as a player reads it.
#[derive(Debug, Clone, Copy, Tsify, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AiTierWire {
    Easy,
    Medium,
    Hard,
}

impl From<AiTier> for AiTierWire {
    fn from(tier: AiTier) -> Self {
        match tier {
            AiTier::Easy => Self::Easy,
            AiTier::Medium => Self::Medium,
            AiTier::Hard => Self::Hard,
        }
    }
}

/// One opponent a match may seat.
#[derive(Debug, Tsify, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProfileWire {
    /// What a match stores. A screen shows the label instead.
    pub id: String,
    pub tier: AiTierWire,
    pub label: String,
    pub blurb: String,
}

/// The roster, as one value the boundary can carry.
#[derive(Debug, Tsify, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProfileRoster {
    pub profiles: Vec<AiProfileWire>,
}

/// One turn the server played, as the host has to write it down and send it.
#[derive(Debug, Tsify, Serialize)]
#[tsify(hashmap_as_object, missing_as_null)]
#[serde(rename_all = "camelCase")]
pub struct WasmAiTurnResponse {
    /// Every accepted command, in the order it was accepted.
    pub actions: Vec<WasmActionResponse>,
}

/// Every opponent a match may seat, easiest first.
///
/// The roster is the engine's, so a screen that offers an opponent and a match
/// that records one cannot drift apart.
#[wasm_bindgen(js_name = aiProfiles)]
pub fn ai_profiles() -> Result<Ts<AiProfileRoster>, JsError> {
    let profiles = awbrn_ai::AI_CURRENT_PROFILES
        .iter()
        .map(|profile| AiProfileWire {
            id: profile.id.to_owned(),
            tier: profile.tier.into(),
            label: profile.label.to_owned(),
            blurb: profile.blurb.to_owned(),
        })
        .collect::<Vec<_>>();
    AiProfileRoster { profiles }.into_ts().map_err(write_error)
}

/// The opponent seated in each slot, or a rejection naming the one that is not
/// an opponent this build knows.
fn seated_opponents(setup: &MatchSetupInput) -> Result<Vec<Option<&'static AiProfile>>, JsError> {
    setup
        .players
        .iter()
        .map(|player| match player.ai_profile_id.as_deref() {
            None => Ok(None),
            Some(id) => awbrn_ai::profile(id)
                .map(Some)
                .ok_or_else(|| invalid_input("setup", format!("unknown AI profile {id}"))),
        })
        .collect()
}

/// Draws map screenshots, holding the decoded sprite atlases.
///
/// The atlases are the expensive part — about 22 ms to decode — so the host
/// builds one of these and keeps it for as long as it wants the atlases in
/// memory. Nothing here is global: an isolate that never draws a map never
/// decodes an atlas.
#[wasm_bindgen]
#[derive(Debug)]
pub struct MapRenderer {
    tilesets: awbrn_image::Tilesets,
}

#[wasm_bindgen]
impl MapRenderer {
    /// Decode the atlases. The host reads the same files the client loads.
    #[wasm_bindgen(constructor)]
    pub fn new(tiles: &[u8], units: &[u8], ui: &[u8], ui_atlas: &[u8]) -> Result<Self, JsError> {
        Ok(Self {
            tilesets: crate::map_image::load_atlases(tiles, units, ui, ui_atlas)
                .map_err(render_error)?,
        })
    }

    /// Draw a map at its starting position and return the PNG bytes.
    #[wasm_bindgen(js_name = renderFull)]
    pub fn render_full(&self, document: Ts<AwbrnMapDocumentWire>) -> Result<Vec<u8>, JsError> {
        let document = read_input("document", document)?;
        crate::map_image::full_screenshot(&self.tilesets, &validated_map(document)?)
            .map_err(render_error)
    }
}

/// Check a map written here, and hash it the way an imported map is hashed.
///
/// A map from the editor arrives as a document rather than as an AWBW payload,
/// so it needs no normalizing. It still needs the same three digests: the
/// content hash names its pictures and its stored document, and the two
/// signatures are what a replay is matched against later.
///
/// The player count is read off the board, not taken from the request. A draft
/// that seats no army yet is kept with a count of zero.
#[wasm_bindgen(js_name = canonicalizeMapDocument)]
pub fn canonicalize_map_document(
    document: Ts<AwbrnMapDocumentWire>,
) -> Result<Ts<ImportedMapDocument>, JsError> {
    let document = read_input("document", document)?;
    let document = validated_map(document)?;
    let digests = document.digests();
    let player_count = u32::try_from(document.map().factions().len())
        .expect("an AWBW map has fewer than u32 player factions");

    let mut wire = AwbrnMapDocumentWire::from(document);
    wire.metadata.player_count = player_count;

    Ok(ImportedMapDocument {
        document: wire,
        content_hash: digests.content_hash.to_string(),
        property_signature: digests.property_signature.to_string(),
        unit_signature: digests.unit_signature.to_string(),
    }
    .into_ts()?)
}

/// Draw a map as a smallmap and return the PNG bytes.
///
/// Four pixels for each tile, terrain only, from a fixed palette. No atlas is
/// read, which is why this is a free function and not a [`MapRenderer`] method.
#[wasm_bindgen(js_name = renderSmallMapScreenshot)]
pub fn render_small_map_screenshot(document: Ts<AwbrnMapDocumentWire>) -> Result<Vec<u8>, JsError> {
    let document = read_input("document", document)?;
    crate::map_image::small_screenshot(&validated_map(document)?).map_err(render_error)
}

/// The faction each of a map's seats starts with, as faction codes.
///
/// A seat's faction decides which of the map's properties it owns, so the seats
/// take the factions the map itself names, in the order the game lists
/// factions. A map that names fewer factions than it has seats takes the
/// remainder from the factions it leaves free. What a player chooses to look
/// like is a depiction and does not change these.
///
/// The seat count is the one the document names, so the answer is as long as
/// the match that map opens.
#[wasm_bindgen(js_name = mapSlotFactions)]
pub fn map_slot_factions(document: Ts<AwbrnMapDocumentWire>) -> Result<Vec<String>, JsError> {
    let document = read_input("document", document)?;
    Ok(validated_map(document)?
        .slot_factions()
        .into_iter()
        .map(|faction| FactionCode::from(faction).as_str().to_owned())
        .collect())
}

/// The factions on a map that could never be defeated, as faction codes.
#[wasm_bindgen(js_name = mapUndefeatableFactions)]
pub fn map_undefeatable_factions(
    document: Ts<AwbrnMapDocumentWire>,
) -> Result<Vec<String>, JsError> {
    let document = read_input("document", document)?;
    Ok(validated_map(document)?
        .map()
        .undefeatable_factions()
        .into_iter()
        .map(|faction| FactionCode::from(faction).as_str().to_owned())
        .collect())
}

fn validated_map(document: AwbrnMapDocumentWire) -> Result<ValidatedMapDocument, JsError> {
    ValidatedMapDocument::try_from(document).map_err(|error| invalid_input("map", error))
}

#[derive(Debug, Tsify, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedMapDocument {
    pub document: AwbrnMapDocumentWire,
    pub content_hash: String,
    pub property_signature: String,
    pub unit_signature: String,
}

#[derive(Debug, Tsify, Serialize, Deserialize)]
pub struct AwbwMapDataWire {
    #[serde(rename = "Name")]
    pub name: String,
    #[serde(rename = "Author")]
    pub author: String,
    #[serde(rename = "Player Count")]
    pub player_count: u32,
    #[serde(rename = "Published Date")]
    pub published_date: String,
    #[serde(rename = "Size X")]
    pub size_x: u32,
    #[serde(rename = "Size Y")]
    pub size_y: u32,
    #[serde(rename = "Terrain Map")]
    #[tsify(type = "number[][]")]
    pub terrain_map: Vec<Vec<AwbwTerrain>>,
    #[serde(rename = "Predeployed Units")]
    pub predeployed_units: Vec<PredeployedUnitWire>,
}

#[derive(Debug, Tsify, Serialize, Deserialize)]
pub struct PredeployedUnitWire {
    #[serde(rename = "Unit ID")]
    pub unit_id: u32,
    #[serde(rename = "Unit X")]
    pub unit_x: u32,
    #[serde(rename = "Unit Y")]
    pub unit_y: u32,
    #[serde(rename = "Unit HP")]
    pub unit_hp: u32,
    #[serde(rename = "Country Code")]
    pub country_code: String,
}

#[derive(Debug, Tsify, Serialize, Deserialize)]
pub struct AwbrnMapDocumentWire {
    pub map_format: u32,
    pub width: u32,
    pub height: u32,
    pub terrain: Vec<u8>,
    pub units: Vec<AwbrnMapUnitWire>,
    pub metadata: AwbrnMapMetadataWire,
}

#[derive(Debug, Tsify, Serialize, Deserialize)]
pub struct AwbrnMapUnitWire {
    pub position: [u8; 2],
    pub unit: String,
    pub faction: String,
    pub hp: u32,
}

#[derive(Debug, Tsify, Serialize, Deserialize)]
pub struct AwbrnMapMetadataWire {
    pub name: String,
    pub author: String,
    pub player_count: u32,
}

impl From<PredeployedUnitWire> for PredeployedUnit {
    fn from(unit: PredeployedUnitWire) -> Self {
        Self {
            unit_id: unit.unit_id,
            unit_x: unit.unit_x,
            unit_y: unit.unit_y,
            unit_hp: unit.unit_hp,
            country_code: unit.country_code,
        }
    }
}

impl From<AwbwMapDataWire> for AwbwMapData {
    fn from(map: AwbwMapDataWire) -> Self {
        Self {
            name: map.name,
            author: map.author,
            player_count: map.player_count,
            published_date: map.published_date,
            size_x: map.size_x,
            size_y: map.size_y,
            terrain_map: map.terrain_map,
            predeployed_units: map
                .predeployed_units
                .into_iter()
                .map(PredeployedUnit::from)
                .collect(),
        }
    }
}

impl From<ValidatedMapDocument> for AwbrnMapDocumentWire {
    fn from(document: ValidatedMapDocument) -> Self {
        document.to_document().into()
    }
}

impl From<AwbrnMapDocument> for AwbrnMapDocumentWire {
    fn from(document: AwbrnMapDocument) -> Self {
        Self {
            map_format: document.map_format,
            width: document.width,
            height: document.height,
            terrain: document
                .terrain
                .into_iter()
                .map(|terrain| terrain.id().get())
                .collect(),
            units: document
                .units
                .into_iter()
                .map(AwbrnMapUnitWire::from)
                .collect(),
            metadata: AwbrnMapMetadataWire {
                name: document.metadata.name,
                author: document.metadata.author,
                player_count: document.metadata.player_count,
            },
        }
    }
}

impl From<AwbrnMapUnit> for AwbrnMapUnitWire {
    fn from(unit: AwbrnMapUnit) -> Self {
        Self {
            position: [unit.position.x, unit.position.y],
            unit: unit.unit.as_str().to_owned(),
            faction: unit.faction.as_str().to_owned(),
            hp: u32::from(unit.hp.get()),
        }
    }
}

impl TryFrom<AwbrnMapDocumentWire> for ValidatedMapDocument {
    type Error = String;

    fn try_from(document: AwbrnMapDocumentWire) -> Result<Self, Self::Error> {
        AwbrnMapDocument::try_from(document)?
            .validate()
            .map_err(|error| error.to_string())
    }
}

impl TryFrom<AwbrnMapDocumentWire> for AwbrnMapDocument {
    type Error = String;

    fn try_from(document: AwbrnMapDocumentWire) -> Result<Self, Self::Error> {
        Ok(Self {
            map_format: document.map_format,
            width: document.width,
            height: document.height,
            terrain: document
                .terrain
                .into_iter()
                .map(|id| AwbwTerrain::try_from(id).map_err(|error| error.to_string()))
                .collect::<Result<_, _>>()?,
            units: document
                .units
                .into_iter()
                .map(AwbrnMapUnit::try_from)
                .collect::<Result<_, _>>()?,
            metadata: AwbrnMapMetadata {
                name: document.metadata.name,
                author: document.metadata.author,
                player_count: document.metadata.player_count,
            },
        })
    }
}

impl TryFrom<AwbrnMapUnitWire> for AwbrnMapUnit {
    type Error = String;

    fn try_from(unit: AwbrnMapUnitWire) -> Result<Self, Self::Error> {
        let kind = Unit::from_id(&unit.unit)
            .ok_or_else(|| format!("unknown unit kind '{}'", unit.unit))?;
        let faction = FactionCode::parse(&unit.faction)
            .ok_or_else(|| format!("unknown faction code '{}'", unit.faction))?;
        let hp = u8::try_from(unit.hp).map_err(|_| format!("unit HP {} is too large", unit.hp))?;

        Ok(Self {
            position: Pos::new(unit.position[0], unit.position[1]),
            unit: kind,
            faction,
            hp: VisualHp::new(hp),
        })
    }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct WasmMatch {
    server: GameServer,
    /// The opponent seated in each slot, by slot index. `None` is a person.
    seats: Vec<Option<&'static AiProfile>>,
    /// Where a seat's own seed comes from: the half of the match's secret no
    /// roll of luck uses. Holding it here is what lets a seat play the same way
    /// after the match is rebuilt from its log.
    ai_seed: u64,
}

/// A seat the match plays submits through the same `apply` a person's command
/// goes through, and its turn is the one every host plays.
impl crate::ai::SeatHost for WasmMatch {
    type Accepted = WasmActionResponse;

    fn server(&self) -> &GameServer {
        &self.server
    }

    fn submit(
        &mut self,
        player: crate::PlayerId,
        command: crate::GameCommand,
    ) -> Result<WasmActionResponse, crate::CommandError> {
        self.apply(player, command)
    }
}

#[wasm_bindgen]
impl WasmMatch {
    #[wasm_bindgen(constructor)]
    pub fn new(setup: Ts<MatchSetupInput>) -> Result<Self, JsError> {
        let setup = read_input("setup", setup)?;
        let seats = seated_opponents(&setup)?;
        let setup: GameSetup = setup
            .try_into()
            .map_err(|reason| invalid_input("setup", reason))?;
        let ai_seed = setup.rng_seed.ai_seed();
        let server = GameServer::new(setup).map_err(setup_error)?;
        Ok(Self {
            server,
            seats,
            ai_seed,
        })
    }

    #[wasm_bindgen(js_name = reconstructFromEvents)]
    pub fn reconstruct_from_events(
        setup: Ts<MatchSetupInput>,
        events: Vec<Ts<StoredActionEvent>>,
    ) -> Result<Self, JsError> {
        let setup = read_input("setup", setup)?;
        let seats = seated_opponents(&setup)?;
        let setup: GameSetup = setup
            .try_into()
            .map_err(|reason| invalid_input("setup", reason))?;
        let ai_seed = setup.rng_seed.ai_seed();
        let events = events
            .into_iter()
            .map(|event| read_input("events", event))
            .collect::<Result<Vec<crate::StoredActionEvent>, _>>()?;
        let server = crate::reconstruct_from_events(setup, &events).map_err(replay_error)?;
        Ok(Self {
            server,
            seats,
            ai_seed,
        })
    }

    /// Apply a game action submitted by a player.
    /// Returns route-ready websocket messages and replay event data.
    ///
    /// The command is what a seat wrote, so it is held to the spelling the log
    /// records and may not be the host's own `timeout`; see
    /// [`crate::read_seat_command`]. The host times a seat out with
    /// [`Self::time_out`], so `timeout` is not in the parameter's type.
    ///
    /// The command is read as the wire JSON it was parsed from. A property
    /// set to `undefined`, which `JSON.parse` never makes, reads as `null` and
    /// is refused: leave an absent value out rather than setting it to
    /// `undefined`.
    pub fn process_action(
        &mut self,
        player_slot: u8,
        #[wasm_bindgen(unchecked_param_type = "Exclude<GameCommand, { type: \"timeout\" }>")]
        command: JsValue,
    ) -> Result<Ts<WasmActionResponse>, JsError> {
        // Every command is an object. Anything else is refused before it is
        // read into Rust, which would walk all of it, an array's path too.
        if !command.is_object() || js_sys::Array::is_array(&command) {
            return Err(invalid_input(
                "command",
                crate::SeatCommandError::NotCanonical.to_string(),
            ));
        }
        // Reading the command into Rust walks every step of its path, so a
        // path is bounded while it is still JavaScript's.
        if let Ok(path) = js_sys::Reflect::get(&command, &JsValue::from_str("path"))
            && let Some(path) = path.dyn_ref::<js_sys::Array>()
        {
            crate::seat_command::check_path_length(&self.server, path.length() as usize)
                .map_err(|error| invalid_input("command", error.to_string()))?;
        }
        let command = serde_wasm_bindgen::from_value::<Value>(command)
            .map_err(|error| invalid_input("command", error.to_string()))?;
        let command = crate::read_seat_command(&self.server, &command)
            .map_err(|error| invalid_input("command", error.to_string()))?;
        let player = crate::PlayerId(player_slot);
        if !self.server.has_player(player) {
            return Err(invalid_input(
                "player_slot",
                format!("unknown player slot {player_slot}"),
            ));
        }

        let response = self.apply(player, command).map_err(command_error)?;
        Ok(response.into_ts()?)
    }

    /// Remove the seat in `player_slot` because its clock ran out.
    ///
    /// The one command no seat may send, so it has its own way in rather
    /// than going through [`Self::process_action`].
    #[wasm_bindgen(js_name = timeOut)]
    pub fn time_out(&mut self, player_slot: u8) -> Result<Ts<WasmActionResponse>, JsError> {
        let player = crate::PlayerId(player_slot);
        if !self.server.has_player(player) {
            return Err(invalid_input(
                "player_slot",
                format!("unknown player slot {player_slot}"),
            ));
        }

        let response = self
            .apply(player, crate::GameCommand::Timeout)
            .map_err(command_error)?;
        Ok(response.into_ts()?)
    }

    /// The seat the server owes a turn, or `None` when it owes none.
    ///
    /// A match owes a turn when it is still running and the seat whose turn is
    /// open is one the server plays. The host asks after every accepted
    /// command, so this answers the whole question rather than handing back a
    /// slot and a phase to be read together.
    #[wasm_bindgen(js_name = pendingAiSlot)]
    pub fn pending_ai_slot(&self) -> Option<u8> {
        let player = self.server.active_player()?;
        self.profile_for(player).map(|_| player.0)
    }

    /// Play one whole turn for a seat the server holds.
    ///
    /// Every command the seat gets accepted is returned in the order it was
    /// accepted, each carrying the same websocket messages and replay event a
    /// person's command carries. The host writes them down and sends them on
    /// exactly as it does its own, which is what keeps a match with an
    /// opponent in it a match like any other.
    ///
    /// The turn is [`crate::play_ai_turn`], so a refused command is not
    /// returned: the seat is told and decides again.
    #[wasm_bindgen(js_name = runAiTurn)]
    pub fn run_ai_turn(&mut self, player_slot: u8) -> Result<Ts<WasmAiTurnResponse>, JsError> {
        self.play_turn(player_slot, None)
    }

    /// `runAiTurn` with the easiest profile, for a turn the seat's own profile
    /// could not finish in one wake. The seat keeps its profile.
    #[wasm_bindgen(js_name = runEasyAiTurn)]
    pub fn run_easy_ai_turn(&mut self, player_slot: u8) -> Result<Ts<WasmAiTurnResponse>, JsError> {
        self.play_turn(player_slot, Some(awbrn_ai::profile_for_tier(AiTier::Easy)))
    }

    fn play_turn(
        &mut self,
        player_slot: u8,
        stand_in: Option<&'static AiProfile>,
    ) -> Result<Ts<WasmAiTurnResponse>, JsError> {
        let player = crate::PlayerId(player_slot);
        if !self.server.has_player(player) {
            return Err(invalid_input(
                "player_slot",
                format!("unknown player slot {player_slot}"),
            ));
        }
        let Some(seated) = self.profile_for(player) else {
            return Err(invalid_input(
                "player_slot",
                format!("slot {player_slot} is not played by the server"),
            ));
        };
        if self.server.active_player() != Some(player) {
            return Err(invalid_input(
                "player_slot",
                format!("slot {player_slot} is not the seat whose turn is open"),
            ));
        }

        let profile = stand_in.unwrap_or(seated);
        let seed = profile.turn_seed(
            self.ai_seed,
            usize::from(player_slot),
            self.server.state().turn.day,
        );
        let actions = crate::ai::play_ai_turn(self, player, profile, seed);

        Ok(WasmAiTurnResponse { actions }.into_ts()?)
    }

    /// The opponent seated in one slot.
    fn profile_for(&self, player: crate::PlayerId) -> Option<&'static AiProfile> {
        self.seats.get(usize::from(player.0)).copied().flatten()
    }

    /// Submit one command and build everything the host sends on because of it.
    ///
    /// The one place a command reaches the authority, so a seat the server
    /// plays and a seat a person plays leave the same record and produce the
    /// same messages.
    fn apply(
        &mut self,
        player: crate::PlayerId,
        command: crate::GameCommand,
    ) -> Result<WasmActionResponse, crate::CommandError> {
        let stored_command = command.clone();
        let step = self.server.submit_command(player, command)?;
        let header = TurnHeader::of(self.server.state());
        // Where the action sits in the log, which every audience shown it is
        // told: a seat reads the outline anyway, and a match that shows
        // watchers nothing sends them no action, and so no index either.
        let index = self.server.action_count();
        let boundary = MatchReviewBoundary::from(self.server.boundary());

        // A watcher is sent the public projection, whose post-state is the
        // public board, so the board goes once. A match that shows watchers
        // nothing has neither, and sends a watcher nothing: they were told so
        // once, as they connected, and a notice for each action would tell
        // them how many actions each seat takes, and when.
        let spectator_message = step
            .public
            .map(|transition| SpectatorMessage::SpectatorState {
                index,
                boundary,
                active_player_slot: header.active_player_slot,
                phase: header.phase.clone(),
                players: public_player_states(&transition.post),
                transition: Box::new(transition),
            });

        let player_messages_by_slot = step
            .seats
            .into_iter()
            .map(|(seat, transition)| {
                // Each seat is told the funds its own board shows it: its
                // own always, and another seat's only where fog is off.
                let message = PlayerUpdateMessage {
                    message_type: "playerUpdate",
                    index,
                    boundary,
                    active_player_slot: header.active_player_slot,
                    phase: header.phase.clone(),
                    players: public_player_states(&transition.post),
                    transition,
                };
                (seat.0.to_string(), message)
            })
            .collect();

        Ok(WasmActionResponse {
            player_messages_by_slot,
            stored_action_event: StoredActionEvent {
                player,
                command: stored_command,
                random: self.server.last_random().to_vec(),
            },
            spectator_message,
        })
    }

    /// Return results for a finished non-cancelled match.
    #[wasm_bindgen(js_name = matchResults)]
    pub fn match_results(&self) -> Result<Option<Ts<crate::MatchResults>>, JsError> {
        self.server
            .results()
            .map(|results| results.into_ts())
            .transpose()
            .map_err(write_error)
    }

    #[wasm_bindgen(js_name = playerGameState)]
    pub fn player_game_state(&mut self, player_slot: u8) -> Result<Ts<MatchGameState>, JsError> {
        let player = crate::PlayerId(player_slot);
        if !self.server.has_player(player) {
            return Err(invalid_input(
                "player_slot",
                format!("unknown player slot {player_slot}"),
            ));
        }

        let observation = self.server.player_observation(player).ok_or_else(|| {
            invalid_input("player_slot", format!("unknown player slot {player_slot}"))
        })?;
        match_game_state(&self.server, Some(player_slot), observation)
            .into_ts()
            .map_err(write_error)
    }

    /// Whether somebody who holds no seat sees this match's board. A match
    /// that does not show them its board answers every question a watcher
    /// asks with nothing, so a host may answer one without asking the engine.
    #[wasm_bindgen(js_name = showsWatchers)]
    pub fn shows_watchers(&self) -> bool {
        self.server.shows_watchers()
    }

    #[wasm_bindgen(js_name = spectatorGameState)]
    pub fn spectator_game_state(&mut self) -> Result<Ts<SpectatorGameStateResponse>, JsError> {
        let game_state = self
            .server
            .spectator_observation()
            .map(|observation| match_game_state(&self.server, None, observation));
        SpectatorGameStateResponse { game_state }
            .into_ts()
            .map_err(write_error)
    }
}

/// Where a match stood at one boundary, as a viewer's controls read it.
#[derive(Debug, Clone, Copy, Tsify, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchReviewBoundary {
    pub day: u32,
    /// The seat that took the action reaching this boundary. Absent at the
    /// opening, where no action has been taken.
    #[tsify(type = "number | null")]
    pub acting_slot: Option<u8>,
    /// The seat holding the turn here, absent once the match is over.
    #[tsify(type = "number | null")]
    pub active_slot: Option<u8>,
}

impl From<crate::Boundary> for MatchReviewBoundary {
    fn from(boundary: crate::Boundary) -> Self {
        Self {
            day: u32::try_from(boundary.day).unwrap_or(u32::MAX),
            acting_slot: boundary.acting_slot,
            active_slot: boundary.active_slot,
        }
    }
}

/// Every boundary a match can be read at, opening included.
///
/// This is what turn-by-turn navigation is spelled against, so it carries no
/// board: a whole match's outline stays smaller than one board would be.
///
/// An absent seat is sent as `null`, as its boundaries' types say, and not
/// left out: the outline goes on to the page as JSON, which drops the
/// `undefined` a missing value would otherwise be.
#[derive(Debug, Tsify, Serialize)]
#[tsify(missing_as_null)]
#[serde(rename_all = "camelCase")]
pub struct MatchReviewOutline {
    pub boundaries: Vec<MatchReviewBoundary>,
}

/// The board at one boundary, as one viewer is entitled to see it.
///
/// What is absent is sent as `null`, as the fields' types say.
#[derive(Debug, Tsify, Serialize)]
#[tsify(hashmap_as_object, missing_as_null)]
#[serde(rename_all = "camelCase")]
pub struct MatchReviewState {
    pub index: usize,
    /// The end of the log, so a viewer knows how far the match has gone on
    /// while they were reading an earlier part of it.
    pub latest_index: usize,
    /// How the viewer reached this boundary, which carries the board there
    /// once. `null` when the match shows this viewer nothing, which is what a
    /// fogged match shows somebody who holds no seat in it.
    #[tsify(type = "MatchReviewArrival | null")]
    pub arrival: Option<MatchReviewArrival>,
}

/// How a viewer reached the boundary a seek answers, with the board there
/// sent once: a step's board is its action's post-state, and is not sent
/// beside it again.
#[derive(Debug, Tsify, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MatchReviewArrival {
    /// A single step forward from where the viewer stood: the action that
    /// reached the boundary, which is what lets the step be watched rather
    /// than merely arrived at. The board is `transition.post`.
    Step {
        #[tsify(type = "ObservedTransition")]
        transition: ObservedTransition,
    },
    /// Any other move: the board at the boundary, and no action.
    Jump {
        #[tsify(type = "Observation")]
        observation: awvm::semantic::Observation,
    },
}

impl From<crate::Arrival> for MatchReviewArrival {
    fn from(arrival: crate::Arrival) -> Self {
        match arrival {
            crate::Arrival::Step(transition) => Self::Step { transition },
            crate::Arrival::Jump(observation) => Self::Jump { observation },
        }
    }
}

/// One step of a seat's run, as the host is handed it to say what each action
/// was in that seat's log.
///
/// The run opens on the seat's whole board. After that a step carries the
/// board only as the tiles its action changed, by column and row: the board
/// is nearly all of an observation, and an action changes little of it.
#[derive(Debug, Tsify, Serialize)]
#[tsify(hashmap_as_object, missing_as_null)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MatchReviewSeatStep {
    /// The seat's board just before the run.
    Before {
        observation: Box<awvm::semantic::Observation>,
    },
    /// The action reaching boundary `index`, as the seat was shown it.
    #[serde(rename_all = "camelCase")]
    Action {
        index: usize,
        #[tsify(type = "ObservedEvent[]")]
        events: Vec<awvm::semantic::ObservedEvent>,
        /// The seat's board after it, all but its tiles.
        #[serde(serialize_with = "serialize_boardless")]
        #[tsify(type = "Omit<Observation, \"board\">")]
        post: Box<awvm::semantic::Observation>,
        /// The tiles that differ from the board the seat was last shown.
        changed_tiles: Vec<MatchReviewTileChange>,
    },
}

/// One tile an action changed, as the seat now sees it.
#[derive(Debug, Tsify, Serialize)]
pub struct MatchReviewTileChange {
    pub x: u8,
    pub y: u8,
    #[tsify(type = "ObservedTileWire")]
    pub tile: awvm::semantic::ObservedTile,
}

fn serialize_boardless<S: serde::Serializer>(
    observation: &awvm::semantic::Observation,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    crate::review::BoardlessObservation(observation).serialize(serializer)
}

/// A match a viewer may move around inside.
///
/// Held apart from the match being played. The board a viewer reads at an
/// earlier boundary is built by replaying the log to that point and projecting
/// it for them, so nothing a viewer is not entitled to see is ever sent, and
/// the match itself is never moved off the position it is being played at.
#[wasm_bindgen]
#[derive(Debug)]
pub struct WasmMatchReview {
    review: crate::MatchReview,
}

#[wasm_bindgen]
impl WasmMatchReview {
    #[wasm_bindgen(constructor)]
    pub fn new(
        setup: Ts<MatchSetupInput>,
        events: Vec<Ts<StoredActionEvent>>,
    ) -> Result<Self, JsError> {
        let setup = read_input("setup", setup)?;
        let setup: GameSetup = setup
            .try_into()
            .map_err(|reason| invalid_input("setup", reason))?;
        let events = events
            .into_iter()
            .map(|event| read_input("events", event))
            .collect::<Result<Vec<crate::StoredActionEvent>, _>>()?;
        Ok(Self {
            review: crate::MatchReview::new(setup, events).map_err(replay_error)?,
        })
    }

    /// Record an action the match has just accepted, leaving the cursor where
    /// the viewer left it.
    pub fn append(&mut self, event: Ts<StoredActionEvent>) -> Result<(), JsError> {
        let event = read_input("event", event)?;
        self.review.append(event).map_err(replay_error)
    }

    /// Whether `viewer_slot` may read this match's past at all: a seat the
    /// match has, or somebody holding no seat (`viewer_slot` absent) in a
    /// match that shows watchers its board.
    #[wasm_bindgen(js_name = mayRead)]
    pub fn may_read(&self, viewer_slot: Option<u8>) -> bool {
        self.review.may_read(crate::Viewer::from(viewer_slot))
    }

    /// The end of the log.
    #[wasm_bindgen(js_name = latestIndex)]
    pub fn latest_index(&self) -> usize {
        self.review.latest_index()
    }

    /// Every boundary, opening included, as `viewer_slot` may read it:
    /// nothing (`undefined`) for a seat the match does not have, and for somebody holding no seat
    /// (`viewer_slot` absent) in a match that shows watchers nothing, as the
    /// outline says who acted when.
    pub fn outline(
        &self,
        viewer_slot: Option<u8>,
    ) -> Result<Option<Ts<MatchReviewOutline>>, JsError> {
        let Some(outline) = self.review.outline(crate::Viewer::from(viewer_slot)) else {
            return Ok(None);
        };
        MatchReviewOutline {
            boundaries: outline
                .iter()
                .copied()
                .map(MatchReviewBoundary::from)
                .collect(),
        }
        .into_ts()
        .map(Some)
        .map_err(write_error)
    }

    /// Move a viewer standing at boundary `from` to boundary `index`, and
    /// report the board there.
    ///
    /// `from` is where this viewer last stood, not where the last viewer left
    /// the review: the action comes with the answer when the move is a single
    /// step on from it. `viewer_slot` is the seat asking. A viewer who holds
    /// no seat is shown the public board. A seat the match does not have, and
    /// a watcher of a match that shows watchers nothing, are answered
    /// `undefined`, without moving, and so without saying how long its log
    /// is.
    pub fn seek(
        &mut self,
        from: usize,
        index: usize,
        viewer_slot: Option<u8>,
    ) -> Result<Option<Ts<MatchReviewState>>, JsError> {
        let viewer = crate::Viewer::from(viewer_slot);
        let arrival = match self.review.seek(from, index, viewer) {
            Ok(arrival) => arrival,
            Err(crate::ReviewError::Refused) => return Ok(None),
            Err(crate::ReviewError::Replay(error)) => return Err(replay_error(error)),
        };

        MatchReviewState {
            index: self.review.index(),
            latest_index: self.review.latest_index(),
            arrival: arrival.map(MatchReviewArrival::from),
        }
        .into_ts()
        .map(Some)
        .map_err(write_error)
    }

    /// What one seat was shown of the actions reaching boundaries `first` to
    /// `last`, from its own projection alone, handed to `visit` one step at a
    /// time: the board before the run, then each action. Somebody holding no
    /// seat (`viewer_slot` absent) is answered from the public projection,
    /// which a fogged match does not have. Returns
    /// `false`, having visited nothing, when the run is empty, the seat does
    /// not play in the match, or the match shows a watcher nothing. The cursor
    /// does not move.
    ///
    /// `visit` runs while the review is borrowed for the run: it may read the
    /// review, as `latestIndex` does, but a call that changes it, as `seek` or
    /// `append` does, throws. If `visit` throws, the replay stops at that step
    /// and the error is thrown from here.
    #[wasm_bindgen(js_name = seatSteps)]
    pub fn seat_steps(
        &self,
        viewer_slot: Option<u8>,
        first: usize,
        last: usize,
        #[wasm_bindgen(unchecked_param_type = "(step: MatchReviewSeatStep) => void")]
        visit: js_sys::Function,
    ) -> Result<bool, JsError> {
        let viewer = crate::Viewer::from(viewer_slot);
        let mut board: Option<awvm::semantic::ObservedBoard> = None;
        let mut failure: Option<JsError> = None;
        let mut send = |step: MatchReviewSeatStep| {
            let sent = step.into_ts().map_err(write_error).and_then(|value| {
                visit
                    .call1(&JsValue::NULL, &value.into())
                    .map(|_| ())
                    .map_err(|error| JsError::new(&format!("{error:?}")))
            });
            match sent {
                Ok(()) => std::ops::ControlFlow::Continue(()),
                Err(error) => {
                    failure = Some(error);
                    std::ops::ControlFlow::Break(())
                }
            }
        };
        let visited = self
            .review
            .visit_seat_steps(viewer, first, last, |step| {
                match step {
                    crate::review::SeatStep::Before(observation) => {
                        board = Some(observation.board.clone());
                        send(MatchReviewSeatStep::Before {
                            observation: Box::new(observation),
                        })
                    }
                    crate::review::SeatStep::Action { index, transition } => {
                        let mut post = transition.post;
                        let last_shown = board.as_ref().expect("a run opens on its board");
                        let changed_tiles = crate::review::changed_tiles(last_shown, &post.board)
                            .map(|(position, tile)| MatchReviewTileChange {
                                x: position.x,
                                y: position.y,
                                tile: tile.clone(),
                            })
                            .collect();
                        // The board shown now is the one the next step is
                        // measured against; the one it replaces goes out
                        // with the step, which does not send it.
                        if let Some(shown) = board.as_mut() {
                            std::mem::swap(shown, &mut post.board);
                        }
                        send(MatchReviewSeatStep::Action {
                            index,
                            events: transition.events,
                            post: Box::new(post),
                            changed_tiles,
                        })
                    }
                }
            })
            .map_err(replay_error)?;
        match failure {
            Some(error) => Err(error),
            None => Ok(visited),
        }
    }
}

const WASM_ERROR_PREFIX: &str = "AWBRN_MATCH_ERROR:";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WasmErrorPayload<T>
where
    T: Serialize,
{
    code: &'static str,
    message: String,
    http_status: u16,
    details: T,
}

/// What is absent is sent as `null`, as the fields' types say: the host sends
/// the messages on as JSON, which would drop the `undefined` a missing value
/// is otherwise.
#[derive(Debug, Tsify, Serialize)]
#[tsify(hashmap_as_object, missing_as_null)]
#[serde(rename_all = "camelCase")]
pub struct WasmActionResponse {
    pub player_messages_by_slot: BTreeMap<String, PlayerUpdateMessage>,
    pub stored_action_event: StoredActionEvent,
    /// What somebody holding no seat is sent of the action: the board an open
    /// match shows everyone, and nothing for a fogged match.
    #[tsify(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spectator_message: Option<SpectatorMessage>,
}

/// The board a watcher opens on, or `null` where the match shows them none.
#[derive(Debug, Tsify, Serialize)]
#[tsify(hashmap_as_object, missing_as_null)]
#[serde(rename_all = "camelCase")]
pub struct SpectatorGameStateResponse {
    #[tsify(type = "MatchGameState | null")]
    pub game_state: Option<MatchGameState>,
}

/// A board a connection opens on, with whose turn it is and the funds each
/// seat may be shown. What is absent is sent as `null`, as the fields' types
/// say.
#[derive(Debug, Tsify, Serialize)]
#[tsify(hashmap_as_object, missing_as_null)]
#[serde(rename_all = "camelCase")]
pub struct MatchGameState {
    #[tsify(type = "number | null")]
    pub viewer_slot_index: Option<u8>,
    /// How many actions the board holds: the boundary it stands at, which
    /// the next action's `index` follows. An action at or below it is on the
    /// board already.
    pub latest_index: usize,
    pub day: u32,
    pub active_player_slot: u8,
    #[tsify(type = "unknown")]
    pub phase: Value,
    pub players: Vec<PublicPlayerState>,
    #[tsify(type = "Observation")]
    pub observation: awvm::semantic::Observation,
}

#[derive(Debug, Tsify, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PublicPlayerState {
    pub slot_index: u8,
    #[tsify(type = "number | null")]
    pub funds: Option<u32>,
}

#[derive(Debug, Tsify, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SpectatorMessage {
    SpectatorNotice {
        fog_active: bool,
    },
    /// One action as an open match shows everyone, with whose turn it is
    /// after it and where it sits in the log, as a seat's
    /// [`PlayerUpdateMessage`] spells them. The board is the transition's
    /// post-state, and is sent only there.
    SpectatorState {
        index: usize,
        boundary: MatchReviewBoundary,
        active_player_slot: u8,
        #[tsify(type = "unknown")]
        phase: Value,
        players: Vec<PublicPlayerState>,
        transition: Box<ObservedTransition>,
    },
}

/// One action as one seat was shown it, with whose turn it is after it.
#[derive(Debug, Tsify, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerUpdateMessage {
    #[serde(rename = "type")]
    #[tsify(type = "\"playerUpdate\"")]
    pub message_type: &'static str,
    /// The boundary the action reached: how many actions the match has taken
    /// with it. A page holding the outline appends `boundary` there, and one
    /// sent an index past the end of its outline missed an action.
    pub index: usize,
    /// The outline's entry for that boundary, as a review would read it,
    /// which holds the day too.
    pub boundary: MatchReviewBoundary,
    /// The seat whose turn it is. Unlike `boundary.active_slot`, it still
    /// names a seat once the match is over: the last one to have had a turn.
    pub active_player_slot: u8,
    #[tsify(type = "unknown")]
    pub phase: Value,
    pub players: Vec<PublicPlayerState>,
    pub transition: ObservedTransition,
}

/// A board a connection opens on: a seat's own (`viewer_slot_index`), or the
/// public one for somebody who holds no seat.
fn match_game_state(
    server: &GameServer,
    viewer_slot_index: Option<u8>,
    observation: awvm::semantic::Observation,
) -> MatchGameState {
    let header = TurnHeader::of(server.state());
    MatchGameState {
        viewer_slot_index,
        latest_index: server.action_count(),
        day: header.day,
        active_player_slot: header.active_player_slot,
        phase: header.phase,
        players: public_player_states(&observation),
        observation,
    }
}

/// Whose turn it is and how the match stands, as every message spells it.
struct TurnHeader {
    day: u32,
    active_player_slot: u8,
    phase: Value,
}

impl TurnHeader {
    fn of(state: &awvm::semantic::State) -> Self {
        let phase = if state.turn.phase == awvm::semantic::Phase::Finished {
            crate::state::TurnPhase::GameOver {
                winner: winner(state),
            }
        } else {
            crate::state::TurnPhase::PlayerTurn
        };
        Self {
            day: narrow_u32(state.turn.day),
            active_player_slot: slot_of(&state.turn.active_player),
            phase: serialized_value(&phase),
        }
    }
}

fn winner(state: &awvm::semantic::State) -> Option<crate::PlayerId> {
    let awvm::semantic::Match::Finished {
        outcome: awvm::semantic::Outcome::Victory { winners, .. },
    } = &state.match_state
    else {
        return None;
    };
    state
        .players
        .iter()
        .find(|player| winners.contains(&player.team))
        .map(|player| crate::PlayerId(slot_of(player.id())))
}

/// The funds each seat shows one observation's recipient: `null` for one it
/// may not know, as an opponent's under fog.
fn public_player_states(observation: &awvm::semantic::Observation) -> Vec<PublicPlayerState> {
    observation
        .players
        .iter()
        .map(|player| PublicPlayerState {
            slot_index: slot_of(player.id()),
            funds: player.funds().map(narrow_u32),
        })
        .collect()
}

/// A server player's slot, which is what its AWVM id spells.
fn slot_of(player: &awvm::semantic::PlayerId) -> u8 {
    player
        .as_str()
        .parse()
        .expect("server player ids are numeric slots")
}

fn narrow_u32(value: u64) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn serialized_value<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("wire field should serialize")
}

#[derive(Debug, Tsify, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchSetupInput {
    pub map: AwbrnMapDocumentWire,
    pub players: Vec<PlayerSetupInput>,
    pub fog_enabled: bool,
    pub starting_funds: u32,
    /// The match's secret, as 32 lowercase hexadecimal digits: 16 bytes the
    /// host makes from a cryptographic source as it starts the match. Every
    /// roll of the match's luck comes from the first half, and the play of the
    /// seats the server holds from the second, so it is never sent to a seat
    /// or a watcher.
    #[tsify(type = "string")]
    pub rng_seed: MatchSeed,
    #[serde(default)]
    #[tsify(optional)]
    pub unit_bans: Vec<awvm::ruleset::UnitKind>,
    #[serde(default)]
    #[tsify(optional)]
    pub lab_units: Vec<awvm::ruleset::UnitKind>,
}

#[derive(Debug, Tsify, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSetupInput {
    pub faction_id: u8,
    #[tsify(type = "number | null")]
    pub team: Option<NonZeroU8>,
    pub starting_funds: u32,
    pub co_id: u32,
    /// The opponent the server plays this seat as, or absent for a person.
    ///
    /// A profile identifier and not a difficulty word, so a match records
    /// which opponent it was against rather than a name whose meaning moves.
    #[serde(default)]
    #[tsify(optional, type = "string | null")]
    pub ai_profile_id: Option<String>,
    /// Unit kinds this seat may not build, on top of the match's own bans.
    #[serde(default)]
    #[tsify(optional)]
    pub unit_bans: Vec<awvm::ruleset::UnitKind>,
}

impl PlayerSetupInput {
    fn resolve_faction(&self) -> Result<PlayerFaction, String> {
        PlayerFaction::from_awbw_id(self.faction_id)
            .ok_or_else(|| format!("unknown AWBW factionId {}", self.faction_id))
    }
}

impl TryFrom<MatchSetupInput> for GameSetup {
    type Error = String;

    fn try_from(value: MatchSetupInput) -> Result<Self, Self::Error> {
        let document = ValidatedMapDocument::try_from(value.map)?;
        let players = value
            .players
            .into_iter()
            .map(|player| {
                let co_id = AwbwCoId::new(player.co_id);
                let co = Co::from_awbw_id(co_id)
                    .ok_or_else(|| format!("unknown AWBW coId {}", co_id.as_u32()))?;

                Ok(PlayerSetup {
                    faction: player.resolve_faction()?,
                    team: player.team,
                    starting_funds: player.starting_funds,
                    co,
                    unit_bans: player.unit_bans,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let armies: Vec<_> = players.iter().map(|player| player.faction).collect();

        Ok(Self {
            // The map carries its own starting units.
            map: AwbrnMap::from_map(&document.map().with_seat_armies(&armies)),
            players,
            fog_enabled: value.fog_enabled,
            rng_seed: value.rng_seed,
            unit_bans: value.unit_bans,
            lab_units: value.lab_units,
        })
    }
}

/// Read one argument JavaScript passed, or report what was wrong with it.
///
/// Every value that crosses the boundary comes from a dynamic language, so a
/// caller can hand over anything at all. `Ts` keeps that a plain rejection:
/// `tsify`'s own `from_wasm_abi` conversion throws out of the argument list
/// instead, which leaks the memory it had already taken and leaves a match
/// object borrowed.
fn read_input<T>(field: &'static str, value: Ts<T>) -> Result<T, JsError>
where
    T: Tsify + serde::de::DeserializeOwned,
    <T as Tsify>::JsType: Clone,
{
    value
        .to_rust()
        .map_err(|error| invalid_input(field, error.to_string()))
}

/// Report a value the engine could not put into JavaScript.
///
/// Nothing a caller does causes this: the value is the engine's own, so a
/// failure here is a bug in what it wrote rather than in what it was given.
fn write_error(error: tsify::Error) -> JsError {
    js_error("internal", error.to_string(), 500, json!({}))
}

fn invalid_input(field: &'static str, reason: String) -> JsError {
    js_error(
        "invalidInput",
        format!("invalid {field}: {reason}"),
        400,
        json!({
            "field": field,
            "reason": reason,
        }),
    )
}

/// A screenshot that could not be drawn. The whole chain is reported: the top
/// of it names the step, and the rest says what the atlas or the encoder said.
fn render_error(error: anyhow::Error) -> JsError {
    js_error("renderFailed", format!("{error:#}"), 500, json!(null))
}

fn command_error(error: crate::CommandError) -> JsError {
    let (code, http_status) = match &error {
        crate::CommandError::NotYourTurn => ("notYourTurn", 403),
        crate::CommandError::GameOver => ("gameOver", 409),
        crate::CommandError::InvalidUnit(_)
        | crate::CommandError::UnitAlreadyActed(_)
        | crate::CommandError::InvalidPath { .. }
        | crate::CommandError::InvalidAction { .. }
        | crate::CommandError::InsufficientFunds { .. }
        | crate::CommandError::InsufficientPower { .. }
        | crate::CommandError::InvalidBuildLocation => ("invalidCommand", 400),
    };
    // The whole refusal stays here; the seat is told only its kind.
    tracing::debug!(%error, "a seat had a command refused");
    js_error(code, error.seat_message(), http_status, json!(null))
}

fn setup_error(error: crate::SetupError) -> JsError {
    match error {
        crate::SetupError::InvalidPlayers { reason } => js_error(
            "setupError",
            format!("invalid game setup: {reason}"),
            400,
            json!({
                "type": "invalidPlayers",
                "reason": reason,
            }),
        ),
        crate::SetupError::InvalidMap { reason } => js_error(
            "setupError",
            format!("invalid game map: {reason}"),
            400,
            json!({
                "type": "invalidMap",
                "reason": reason,
            }),
        ),
    }
}

fn replay_error(error: crate::ReplayError) -> JsError {
    match error {
        crate::ReplayError::Setup(error) => setup_error(error),
        crate::ReplayError::Event { index, source } => js_error(
            "replayError",
            format!("failed to replay event {index}: {source}"),
            409,
            json!({
                "eventIndex": index,
                "reason": source.to_string(),
            }),
        ),
    }
}

fn js_error(
    code: &'static str,
    message: String,
    http_status: u16,
    details: impl Serialize,
) -> JsError {
    let payload = serde_json::to_string(&WasmErrorPayload {
        code,
        message,
        http_status,
        details,
    })
    .expect("wasm error payload should serialize");

    JsError::new(&format!("{WASM_ERROR_PREFIX}{payload}"))
}
