//! Loading a board: the one request the host made last is taken, the board
//! it asks for is loaded, and the game is entered as it is built.

use crate::core::board_scope::BoardEnter;
use crate::core::{AppState, GameMode};
use crate::features::event_bus::{
    BoardFailed, BoardOpened, EventSink, ReplayLoaded, ReplayLoadedPlayer,
};
use crate::modes::planner::PlannerToOpen;
use crate::modes::play::feed::{LiveFeed, LiveKey};
use crate::textures::{KeyedTextures, TextureKey, TextureSource, placeholder_textures};
use crate::visuals::UiAtlasResource;
use awbrn_bevy::match_scope::ForgetMatch;
use awbrn_bevy::world::{GameMap, ViewerVisibility};
use awbrn_content::co_portrait_by_awbw_id;
use awbrn_map::{AwbrnMap, AwbwMap, AwbwMapData, Pos, ValidatedMapDocument};
use awbw_replay::game_models::AwbwPlayer;
use awbw_replay::{AwbwReplay, game_models::AwbwBuilding};
use awvm::semantic::{Observation, PlayerId};
use bevy::asset::LoadState;
use bevy::ecs::system::SystemParam;
use bevy::image::ImageLoaderSettings;
use bevy::prelude::*;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tracing::{error, info, warn};

/// Trait for resolving map asset paths from map IDs
pub trait MapAssetPathResolver: Send + Sync + 'static {
    fn resolve_path(&self, map_id: u32) -> String;
}

/// Default implementation of MapAssetPathResolver
#[derive(Debug)]
pub struct DefaultMapAssetPathResolver;

impl MapAssetPathResolver for DefaultMapAssetPathResolver {
    fn resolve_path(&self, map_id: u32) -> String {
        format!("maps/{}.json", map_id)
    }
}

/// Trait for resolving where each texture sheet loads from.
pub trait StaticAssetPathResolver: Send + Sync + 'static {
    fn resolve_path(&self, key: TextureKey) -> String;
}

/// Default implementation of StaticAssetPathResolver.
#[derive(Debug)]
pub struct DefaultStaticAssetPathResolver;

impl StaticAssetPathResolver for DefaultStaticAssetPathResolver {
    fn resolve_path(&self, key: TextureKey) -> String {
        key.path().to_string()
    }
}

#[derive(Asset, Debug, TypePath, Deserialize)]
#[serde(transparent)]
pub struct AwbwMapAsset(AwbwMapData);

impl AwbwMapAsset {
    /// The map, or why the file that was fetched is not one.
    fn to_awbw_map(&self) -> Result<AwbwMap, String> {
        AwbwMap::try_from(&self.0).map_err(|error| error.to_string())
    }
}

/// A board the host asks the engine for, or to have none.
///
/// Requests arrive between frames, as many as the host sends, and are taken
/// as the next frame begins (see [`take_board_request`]). Only the newest is
/// loaded: one asked for before it in the same breath is already out of
/// date. Sent only with [`request_board`], which keeps the rules of what a
/// request stops as it is asked.
#[derive(Message, Debug)]
pub struct BoardRequest {
    board: RequestedBoard,
    /// The host's own number for this request, said back by
    /// [`BoardOpened`] as the board opens, or [`BoardFailed`] as it fails,
    /// so the host can tell what this board says from what a board it
    /// asked for before says.
    generation: u32,
}

/// What a [`BoardRequest`] asks for.
#[derive(Debug)]
pub enum RequestedBoard {
    /// An archive to read through, read already (see
    /// [`RequestedBoard::replay`]).
    Replay(Box<ReplayBoard>),
    /// A move planner board, played as a local game.
    Planner(MovePlannerToLoad),
    /// A map, by its id, with nothing on it but what the map holds.
    Preview(u32),
    /// A match's map, with no position behind it.
    MatchMap(MatchMap),
    /// A live match, from the viewer's observation of it.
    Live(Box<LiveMatch>),
    /// A map to draw on.
    Editor(AwbwMap),
    /// No board: the one on screen is put away, and a board still loading
    /// is dropped, while the page for another match waits for its own.
    Leave,
}

impl From<MovePlannerToLoad> for RequestedBoard {
    fn from(planner: MovePlannerToLoad) -> Self {
        Self::Planner(planner)
    }
}

impl From<MatchMap> for RequestedBoard {
    fn from(map: MatchMap) -> Self {
        Self::MatchMap(map)
    }
}

impl From<LiveMatch> for RequestedBoard {
    fn from(live: LiveMatch) -> Self {
        Self::Live(Box::new(live))
    }
}

impl RequestedBoard {
    /// An archive to read through, from its bytes. One that cannot be read
    /// or holds no game, or a native one whose game cannot be set up, is
    /// refused here, as it is asked for, so the board on screen stays and the
    /// host is told why. An AWBW archive's game is read against its map, so
    /// one that does not fit its map is known only once the map loads: the
    /// request is taken, and the board fails then (see [`BoardFailed`]).
    pub fn replay(bytes: &[u8]) -> Result<Self, String> {
        crate::replay_archive::ReplayArchive::parse(bytes)
            .and_then(ReplayBoard::new)
            .map(|replay| Self::Replay(Box::new(replay)))
    }
}

/// Ask the engine for a board, or for none.
///
/// `ticket` is the host's number for the request (see [`BoardRequest`]),
/// which only grows. The newest asked for is the board every command for a
/// board is checked against: one for an older ticket is for a board that
/// will not be shown, and is dropped (see [`BoardLoading::is_asked`]). A
/// request numbered before one asked for already is out of date, and is
/// dropped here, as it is asked for, so it changes nothing.
///
/// Nothing of the board on screen stops here, as it is asked for, but the
/// live moves held for it: a new position of a match holds the moves up to
/// its number, and any other board takes none (see [`LiveFeed::ask`]).
/// Everything else the board coming replaces goes as the request is taken,
/// a frame on.
pub fn request_board(world: &mut World, mut board: RequestedBoard, ticket: u32) {
    let mut loading = world.resource_mut::<BoardLoading>();
    if ticket < loading.asked {
        return;
    }
    loading.asked = ticket;
    if let Some(mut feed) = world.get_resource_mut::<LiveFeed>() {
        feed.ask(&mut board);
    }
    world.write_message(BoardRequest {
        board,
        generation: ticket,
    });
}

/// A move planner board to open in play mode.
///
/// The replay has one game entry and no turns. `previewed_player` is the
/// player whose area-strike power the board shows, if there is one.
#[derive(Debug)]
pub struct MovePlannerToLoad {
    pub replay: AwbwReplay,
    pub previewed_player: Option<PlayerId>,
    /// How many powers each player's CO used before, which raises the cost
    /// of the next one. A player without an entry used none.
    pub power_uses: Vec<(PlayerId, u64)>,
}

/// The archive the board on screen shows, laid as its board is entered.
#[derive(Debug, Resource)]
pub struct LoadedReplay(pub crate::replay_archive::ReplayArchive);

/// A canonical map document supplied by the match server.
#[derive(Debug)]
pub struct MatchMap {
    pub map: ValidatedMapDocument,
    /// The match's seats in seat order, whose armies the map's holdings are
    /// drawn in, as on a live board.
    pub players: Vec<LiveMatchPlayer>,
    /// The board is drawn wholly in fog.
    ///
    /// Somebody watching a fogged match holds no seat, so no tile is in
    /// their sight and the host sends them no board but the map. The map's
    /// tiles are drawn as fog draws them, and no unit as seen.
    pub unseen: bool,
}

/// A map handed to the editor, laid as its board is entered. The editor
/// takes it from here.
#[derive(Debug, Resource)]
pub(crate) struct LoadedEditorMap(pub(crate) awbrn_map::AwbwMap);

/// One seat of a match: who sits there, and the army they sat in, as an
/// AWBW faction id.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LiveMatchPlayer {
    pub player_id: u32,
    pub faction_id: u8,
}

/// A match's seats, in seat order, as the page sends them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(transparent)]
pub struct MatchPlayers(pub Vec<LiveMatchPlayer>);

impl MatchPlayers {
    /// Each seat's army, as an AWBW faction id, in seat order.
    pub fn armies(&self) -> impl Iterator<Item = u8> + '_ {
        seat_armies(&self.0)
    }
}

/// Complete typed bootstrap payload for an active live match.
#[derive(Debug)]
pub struct LiveMatch {
    pub map: ValidatedMapDocument,
    pub players: Vec<LiveMatchPlayer>,
    pub observation: Observation,
    /// The host's name for the match, which its moves are held under (see
    /// [`LiveFeed`]).
    pub match_id: String,
    /// How many actions of the match `observation` shows: the moves held
    /// for the board are numbered on from it.
    pub index: u32,
    /// The board is the one already shown, sent again, as after a reconnect:
    /// the view stays where the player left it rather than opening afresh.
    pub keep_view: bool,
}

impl LiveMatch {
    /// Whose moves the board takes: this match, seen as `observation` is.
    pub(crate) fn key(&self) -> LiveKey {
        LiveKey::of(self.match_id.clone(), &self.observation)
    }
}

/// The board asked for last: which it is, whether it is still loading, and
/// what it keeps of the board before it. Decided once, as its load begins
/// (see [`take_board_request`]).
#[derive(Resource, Debug, Default)]
pub(crate) struct BoardLoading {
    loading: bool,
    /// Counted as each board is asked for. A live match sent again before
    /// its board is in place is still that board.
    board: u32,
    /// The host's number for the request the board was last loaded for.
    generation: u32,
    /// The host's number for the newest request asked for, taken or not.
    asked: u32,
    /// The board is the same match sent again: it keeps the view, and takes
    /// what the board before it carried (see [`crate::core::board_scope`]).
    reload: bool,
    /// ...for the same seat, so it keeps that seat's jump too: the whole map
    /// it opened, and where Back would take it. The next seat of a hotseat
    /// takes the view but not the last seat's jump.
    same_seat: bool,
    /// The board asked for last is a match's, so the same match sent again
    /// to keep its view reloads it. After any other board, or none, a match
    /// sent to keep its view has no view to keep, and opens fresh.
    reloadable: bool,
}

impl BoardLoading {
    /// The latest board.
    pub(crate) fn board(&self) -> u32 {
        self.board
    }

    /// The host's number for the board on screen, or the one loading.
    pub(crate) fn ticket(&self) -> u32 {
        self.generation
    }

    /// Whether `ticket` is the host's number for the newest board asked for:
    /// a command for any other is for a board that is not coming.
    pub fn is_asked(&self, ticket: u32) -> bool {
        self.asked == ticket
    }

    /// The latest board is still loading.
    pub(crate) fn is_loading(&self) -> bool {
        self.loading
    }

    /// The latest board is the same match sent again.
    pub(crate) fn is_reload(&self) -> bool {
        self.reload
    }

    /// The latest board is the same match sent again for the same seat.
    pub(crate) fn keeps_jump(&self) -> bool {
        self.reload && self.same_seat
    }

    /// A board other than the one asked for last begins loading.
    pub(crate) fn begin(&mut self, generation: u32, reload: bool, same_seat: bool) {
        *self = Self {
            loading: true,
            board: self.board.wrapping_add(1),
            generation,
            asked: self.asked.max(generation),
            reload,
            same_seat,
            reloadable: false,
        };
    }

    /// Take `board`, numbered `generation`, as the board asked for last,
    /// and say whether it lets go of the match the board before it was of.
    ///
    /// A match sent to keep its view reloads the board it replaces, if that
    /// board is a match's: one on screen is reloaded, and one still loading
    /// is asked for again, opening as it would have, fresh or as the reload
    /// it was. Sent after any other board, or none, it opens fresh. Every
    /// request is taken through here, those a newer one replaces in the
    /// same frame too, so a request decides the same whether the one before
    /// it was taken a frame before or not at all.
    fn ask(&mut self, board: &RequestedBoard, generation: u32, same_seat: bool) -> bool {
        match board {
            RequestedBoard::Live(live) if live.keep_view && self.reloadable => {
                if self.loading {
                    self.generation = generation;
                    self.same_seat &= same_seat;
                } else {
                    self.begin(generation, true, same_seat);
                }
                self.reloadable = true;
                false
            }
            RequestedBoard::Live(_) => {
                self.begin(generation, false, same_seat);
                self.reloadable = true;
                true
            }
            RequestedBoard::MatchMap(_) => {
                self.begin(generation, false, false);
                self.reloadable = true;
                true
            }
            RequestedBoard::Leave => {
                self.begin(generation, false, false);
                self.loading = false;
                true
            }
            RequestedBoard::Replay(_)
            | RequestedBoard::Planner(_)
            | RequestedBoard::Preview(_)
            | RequestedBoard::Editor(_) => {
                self.begin(generation, false, false);
                false
            }
        }
    }

    /// The board asked for last failed to load: there is none.
    fn fail(&mut self) {
        self.loading = false;
        self.reload = false;
        self.reloadable = false;
    }
}

/// Whether the board being entered is the same match sent again.
pub(crate) fn board_is_a_reload(loading: Option<Res<BoardLoading>>) -> bool {
    loading.is_some_and(|loading| loading.is_reload())
}

/// The board is the one on screen: tell the page, before anything else of
/// it, which request it was loaded for.
fn open_board(mut loading: ResMut<BoardLoading>, sink: Option<Res<EventSink<BoardOpened>>>) {
    loading.loading = false;
    if let Some(sink) = sink {
        sink.emit(BoardOpened {
            generation: loading.generation,
            keep_view: loading.reload,
        });
    }
}

#[derive(Resource)]
pub(crate) struct LiveMatchBootstrap {
    pub(crate) players: Vec<LiveMatchPlayer>,
    pub(crate) observation: Observation,
    /// Whose moves the board takes, and how many actions it opens on.
    pub(crate) key: LiveKey,
    pub(crate) index: u32,
}

#[derive(Resource, Clone)]
pub(crate) struct MapPathResolver(pub(crate) Arc<dyn MapAssetPathResolver>);

#[derive(Resource, Clone)]
pub(crate) struct StaticPathResolver(pub(crate) Arc<dyn StaticAssetPathResolver>);

#[derive(Resource)]
pub(crate) struct MapAssetHandle(Handle<AwbwMapAsset>);

/// What the board asked for last needs before it can be entered, from the
/// request until the board is entered. It is one resource, so a new request
/// replaces all of it at once, whatever board it was for, and nothing of it
/// is in the world until the board is entered: then it is laid in place
/// (see [`lay_board`]).
#[derive(Resource)]
pub(crate) enum BoardInFlight {
    /// An AWBW map fetched by its id: an archive's, a planner's or a
    /// preview's.
    Fetched {
        map: Handle<AwbwMapAsset>,
        planner: Option<PlannerToOpen>,
        /// The archive the board shows, read against the map once it comes.
        replay: Option<crate::replay_archive::ReplayArchive>,
        replay_loaded: Option<ReplayLoaded>,
    },
    /// A map handed over whole: a match's, or a native archive's.
    Handed {
        map: AwbrnMap,
        /// The board is drawn wholly in fog (see [`MatchMap::unseen`]).
        unseen: bool,
        live: Option<Box<LiveMatchBootstrap>>,
        source: Option<crate::modes::replay::presentation::ReplayTransitionSource>,
        replay: Option<crate::replay_archive::ReplayArchive>,
        replay_loaded: Option<ReplayLoaded>,
    },
    /// A map to draw on.
    Editor(AwbwMap),
    /// Loaded, and waiting for the game to be entered.
    Ready(Box<ReadyBoard>),
}

/// A board loaded and ready to lay in place as the game is entered.
pub(crate) struct ReadyBoard {
    map: AwbrnMap,
    sight: Sight,
    fetched: Option<Handle<AwbwMapAsset>>,
    planner: Option<PlannerToOpen>,
    live: Option<LiveMatchBootstrap>,
    editor: Option<AwbwMap>,
    source: Option<crate::modes::replay::presentation::ReplayTransitionSource>,
    replay: Option<crate::replay_archive::ReplayArchive>,
    replay_loaded: Option<ReplayLoaded>,
}

/// What the viewer sees of a board as it is laid.
enum Sight {
    /// As the board's own build sets it.
    AsBuilt,
    /// All of it: a board with no observation behind it.
    Whole,
    /// None of it: the map of a fogged match somebody watches.
    Unseen,
}

/// The states a board's load moves the engine through.
#[derive(SystemParam)]
pub(crate) struct BoardStates<'w> {
    app_state: ResMut<'w, NextState<AppState>>,
    game_mode_state: ResMut<'w, NextState<GameMode>>,
}

impl BoardStates<'_> {
    /// Leave the game, if it is on, and load the board for `game_mode`. A
    /// board still loading is loaded over from the start.
    fn load(&mut self, game_mode: GameMode) {
        self.game_mode_state.set(game_mode);
        self.app_state.set(AppState::Loading);
    }

    /// Leave the game, if it is on, for no board at all, and so for no mode:
    /// what the last board's mode drew over it goes with it.
    fn leave(&mut self) {
        self.app_state.set(AppState::Menu);
        self.game_mode_state.set(GameMode::None);
    }
}

#[derive(SystemParam)]
pub(crate) struct ClientAssetLoader<'w> {
    map_resolver: Res<'w, MapPathResolver>,
    static_resolver: Res<'w, StaticPathResolver>,
    asset_server: Res<'w, AssetServer>,
}

/// The AWBW map that the current board loaded, once it is loaded.
pub(crate) fn loaded_awbw_map(world: &World) -> Option<&AwbwMapData> {
    let handle = world.get_resource::<MapAssetHandle>()?;
    world
        .get_resource::<Assets<AwbwMapAsset>>()?
        .get(&handle.0)
        .map(|asset| &asset.0)
}

/// Make `map` the loaded AWBW map of the current board.
#[cfg(test)]
pub(crate) fn insert_loaded_awbw_map(world: &mut World, map: AwbwMapData) {
    world.init_resource::<Assets<AwbwMapAsset>>();
    let handle = world
        .resource_mut::<Assets<AwbwMapAsset>>()
        .add(AwbwMapAsset(map));
    world.insert_resource(MapAssetHandle(handle));
}

impl ClientAssetLoader<'_> {
    pub fn load_map(&self, map_id: u32) -> Handle<AwbwMapAsset> {
        let asset_path = self.map_resolver.0.resolve_path(map_id);
        self.asset_server.load(asset_path)
    }

    pub fn load_texture(&self, key: TextureKey) -> Handle<Image> {
        let sampler = key.sampler();
        self.asset_server
            .load_builder()
            .with_settings(move |settings: &mut ImageLoaderSettings| {
                settings.sampler = sampler.clone();
            })
            .load(self.static_resolver.0.resolve_path(key))
    }
}

/// Take the newest board the host asked for, and begin loading it.
///
/// Runs before the frame's state transition, so the board on screen is let
/// go of in the same frame, before anything else of the frame reads it, and
/// what the frame reads is asked of the board coming. Whether the board is
/// the match on screen sent again, which keeps the view and what the board
/// before it carried, is decided here and nowhere else.
pub(crate) fn take_board_request(
    mut requests: ResMut<Messages<BoardRequest>>,
    mut commands: Commands,
    mut loading: ResMut<BoardLoading>,
    mut states: BoardStates,
    viewpoint: Option<Res<awbrn_bevy::replay::ReplayViewpoint>>,
    asset_loader: ClientAssetLoader,
) {
    // Every request is written by `request_board`, which takes a number
    // only above every one asked for before it: they come in the order they
    // were asked for, the newest last, and the newest is loaded.
    let mut asked: Vec<_> = requests.drain().collect();
    let Some(newest) = asked.pop() else {
        return;
    };
    // The seat shown is still the last board's while the next loads.
    let same_seat = |board: &RequestedBoard| {
        matches!(
            (board, viewpoint.as_deref()),
            (RequestedBoard::Live(live), Some(awbrn_bevy::replay::ReplayViewpoint::Player(seat)))
                if live.observation.recipient.as_ref() == Some(seat)
        )
    };
    // Every one of them is asked, not only until one lets go of the match.
    let mut forgets_match = false;
    for request in asked.iter().chain([&newest]) {
        let same_seat = same_seat(&request.board);
        forgets_match |= loading.ask(&request.board, request.generation, same_seat);
    }
    if forgets_match {
        commands.run_schedule(ForgetMatch);
    }

    // What was handed over for the board still loading is no part of this
    // one, whatever it is: it must not finish loading as this board.
    commands.remove_resource::<BoardInFlight>();
    match newest.board {
        RequestedBoard::Replay(replay) => {
            commands.insert_resource((*replay).begin(&asset_loader));
            states.load(GameMode::Replay);
            info!("Started loading replay mode");
        }
        RequestedBoard::Planner(mut planner) => {
            let map_id = planner
                .replay
                .games
                .first()
                .map_or(162795, |game| game.maps_id.as_u32());
            commands.insert_resource(BoardInFlight::Fetched {
                map: asset_loader.load_map(map_id),
                planner: Some(PlannerToOpen {
                    replay: AwbwReplay {
                        games: std::mem::take(&mut planner.replay.games),
                        turns: Vec::new(),
                        turn_starts: Vec::new(),
                    },
                    previewed_player: planner.previewed_player.take(),
                    power_uses: std::mem::take(&mut planner.power_uses),
                }),
                replay: None,
                replay_loaded: None,
            });
            states.load(GameMode::Game);
            info!("Started loading a move planner board");
        }
        RequestedBoard::Preview(map_id) => {
            commands.insert_resource(BoardInFlight::Fetched {
                map: asset_loader.load_map(map_id),
                planner: None,
                replay: None,
                replay_loaded: None,
            });
            states.load(GameMode::Game);
            info!("Started game mode");
        }
        RequestedBoard::MatchMap(MatchMap {
            map,
            players,
            unseen,
        }) => {
            // The whole map, units too: the handover counts them, as an army
            // the map gives units and no property is still a seat's army. A
            // board with no observation behind it puts none of them on the
            // board.
            let map = seated_map(map.map(), seat_armies(&players));
            commands.insert_resource(BoardInFlight::Handed {
                map: AwbrnMap::from_map(&map),
                unseen,
                live: None,
                source: None,
                replay: None,
                replay_loaded: None,
            });
            states.load(GameMode::Game);
            info!("Started game mode from match map data");
        }
        RequestedBoard::Live(live) => {
            let key = live.key();
            let live = *live;
            // Draw the map as the engine set it up, with each seat's
            // holdings in the army its player picked, so fogged properties
            // show the right colors.
            let map = seated_map(live.map.map(), seat_armies(&live.players));
            commands.insert_resource(BoardInFlight::Handed {
                map: AwbrnMap::from_map(&map),
                unseen: false,
                live: Some(Box::new(LiveMatchBootstrap {
                    players: live.players,
                    observation: live.observation,
                    key,
                    index: live.index,
                })),
                source: None,
                replay: None,
                replay_loaded: None,
            });
            states.load(GameMode::Game);
            info!("Started loading active match from typed observation");
        }
        RequestedBoard::Editor(map) => {
            // The previous board must not answer for this one while it loads.
            commands.remove_resource::<crate::modes::editor::EditorSession>();
            commands.insert_resource(BoardInFlight::Editor(map));
            // A map being drawn has no weather: the last board's is not
            // drawn on it.
            commands.insert_resource(crate::features::CurrentWeather::default());
            states.load(GameMode::Editor);
            info!("Started the map editor");
        }
        RequestedBoard::Leave => {
            // Until the page's own board comes, which may be never, the
            // engine would go on drawing, and reporting, the last match: its
            // units and sight on the page's canvas, its funds and day on the
            // page's cards. So the game is left, the last match forgotten,
            // and the engine holds no board, nor plays moves on one.
            states.leave();
            commands.queue(|world: &mut World| {
                if let Some(mut feed) = world.get_resource_mut::<LiveFeed>() {
                    feed.stop();
                }
            });
            info!("Put the board away");
        }
    }
}

/// An archive, read and checked as it is asked for, before the board it
/// replaces is let go of.
pub struct ReplayBoard {
    replay: crate::replay_archive::ReplayArchive,
    /// A native archive's game, set up and checked: it has no AWBW map to
    /// load, as its board is in its setup.
    native: Option<(awbrn_game::GameSetup, awbrn_game::Authority)>,
}

impl std::fmt::Debug for ReplayBoard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReplayBoard").finish_non_exhaustive()
    }
}

impl ReplayBoard {
    fn new(replay: crate::replay_archive::ReplayArchive) -> Result<Self, String> {
        let native = match &replay {
            // Its first game is the board: an archive with none has no board
            // to open, and nothing to read through.
            crate::replay_archive::ReplayArchive::Awbw(awbw) if awbw.games.is_empty() => {
                return Err("The AWBW replay archive holds no game".to_string());
            }
            crate::replay_archive::ReplayArchive::Awbw(_) => None,
            crate::replay_archive::ReplayArchive::Awbrn(native) => {
                let setup = native
                    .game_setup()
                    .map_err(|error| format!("Failed to initialize AWBRN replay: {error}"))?;
                let authority = awbrn_game::Authority::new(&setup)
                    .map_err(|error| format!("Failed to initialize AWBRN replay: {error}"))?;
                Some((setup, authority))
            }
        };
        Ok(Self { replay, native })
    }

    /// Begin loading the archive: what its board needs in flight, the
    /// archive itself among it, for the board's systems to read once the
    /// board is laid.
    fn begin(self, asset_loader: &ClientAssetLoader) -> BoardInFlight {
        let Self { replay, native } = self;
        match (replay, native) {
            (crate::replay_archive::ReplayArchive::Awbw(awbw), _) => {
                let map_id = awbw
                    .games
                    .first()
                    .map_or(162795, |game| game.maps_id.as_u32());
                BoardInFlight::Fetched {
                    map: asset_loader.load_map(map_id),
                    planner: None,
                    replay_loaded: replay_loaded_event(&awbw),
                    replay: Some(crate::replay_archive::ReplayArchive::Awbw(awbw)),
                }
            }
            (
                archive @ crate::replay_archive::ReplayArchive::Awbrn(_),
                Some((setup, authority)),
            ) => {
                // The page is told of a new archive, and whether it was
                // played in fog, however the archive was written. AWBW's
                // game and map ids and its roster have no native
                // counterpart; the roster comes with the board.
                let replay_loaded = ReplayLoaded {
                    game_id: 0,
                    map_id: 0,
                    day: 1,
                    fog: setup.fog_enabled,
                    team_game: setup.players.iter().any(|player| player.team.is_some()),
                    players: Vec::new(),
                };
                BoardInFlight::Handed {
                    map: setup.map.clone(),
                    unseen: false,
                    live: None,
                    source: Some(
                        crate::modes::replay::presentation::ReplayTransitionSource::new(
                            crate::replay_archive::ReplayTimeline::Awbrn {
                                setup,
                                current: Box::new(authority),
                                checkpoints: Default::default(),
                            },
                        ),
                    ),
                    replay: Some(archive),
                    replay_loaded: Some(replay_loaded),
                }
            }
            (crate::replay_archive::ReplayArchive::Awbrn(_), None) => {
                unreachable!("a native archive is set up as it is read")
            }
        }
    }
}

/// A match's map as its board draws it: each seat's holdings in the army its
/// player sat in, where `armies` gives each seat's army, as an AWBW faction
/// id, in seat order.
///
/// The minimap beside the board is drawn from this same map, so the two never
/// disagree about whose a property is.
///
/// A seat whose army is not one the engine knows keeps the holdings the map
/// gives its place, as though it sat in that army, so the seats after it
/// still take theirs.
pub fn seated_map(map: &AwbwMap, armies: impl IntoIterator<Item = u8>) -> AwbwMap {
    let armies: Vec<_> = armies
        .into_iter()
        .map(awbrn_types::PlayerFaction::from_id)
        .collect();
    let places = map.slot_factions(armies.len());
    let armies: Vec<_> = armies
        .iter()
        .zip(&places)
        .map(|(army, place)| army.unwrap_or(*place))
        .collect();
    map.with_seat_armies(&armies)
}

/// Each seat's army, as an AWBW faction id, in seat order.
fn seat_armies(players: &[LiveMatchPlayer]) -> impl Iterator<Item = u8> + '_ {
    players.iter().map(|player| player.faction_id)
}

/// Make the board asked for ready to enter, once what it is drawn from has
/// loaded, and enter the game. The world is not changed yet: the board is
/// laid in place as the game is entered (see [`lay_board`]). A map that
/// cannot load, or an archive whose game cannot be read from it, fails the
/// board.
fn ready_board(
    mut in_flight: ResMut<BoardInFlight>,
    maps: Res<Assets<AwbwMapAsset>>,
    asset_server: Res<AssetServer>,
    mut next_state: ResMut<NextState<AppState>>,
    mut failed: MessageWriter<BoardFailure>,
) {
    let ready = match &mut *in_flight {
        BoardInFlight::Ready(_) => return,
        BoardInFlight::Editor(map) => ReadyBoard {
            editor: Some(map.clone()),
            ..ReadyBoard::new(AwbrnMap::from_map(map))
        },
        BoardInFlight::Handed {
            map,
            unseen,
            live,
            source,
            replay,
            replay_loaded,
        } => {
            info!(
                "Match map data processed: {}x{}. Entering the game.",
                map.width(),
                map.height()
            );
            ReadyBoard {
                sight: if *unseen { Sight::Unseen } else { Sight::Whole },
                live: live.take().map(|live| *live),
                source: source.take(),
                replay: replay.take(),
                replay_loaded: replay_loaded.take(),
                ..ReadyBoard::new(map.clone())
            }
        }
        BoardInFlight::Fetched {
            map: handle,
            planner,
            replay,
            replay_loaded,
        } => {
            let Some(asset) = maps.get(&*handle) else {
                if asset_server.load_state(handle.id()).is_failed() {
                    failed.write(BoardFailure("the board's map did not load".to_string()));
                }
                return;
            };
            let mut awbw_map = match asset.to_awbw_map() {
                Ok(map) => map,
                Err(error) => {
                    failed.write(BoardFailure(format!(
                        "the board's map could not be read: {error}"
                    )));
                    return;
                }
            };
            let mut source = None;
            if let Some(replay) = replay
                && let Some(awbw_replay) = replay.awbw()
                && let Some(first_game) = awbw_replay.games.first()
            {
                match awvm_awbw::RecordedAdapter::new(awbw_replay, &asset.0) {
                    Ok(adapter) => {
                        source = Some(
                            crate::modes::replay::presentation::ReplayTransitionSource::new(
                                adapter,
                            ),
                        );
                    }
                    Err(error) => {
                        failed.write(BoardFailure(format!(
                            "the archive's game could not be read: {error}"
                        )));
                        return;
                    }
                }
                apply_replay_building_overrides(&mut awbw_map, &first_game.buildings);
            }
            if let Some(planner) = planner
                && let Some(game) = planner.replay.games.first()
            {
                apply_replay_building_overrides(&mut awbw_map, &game.buildings);
            }
            let map = AwbrnMap::from_map(&awbw_map);
            info!(
                "Map asset processed: {}x{}. Entering the game.",
                map.width(),
                map.height()
            );
            ReadyBoard {
                fetched: Some(handle.clone()),
                planner: planner.take(),
                source,
                replay: replay.take(),
                replay_loaded: replay_loaded.take(),
                ..ReadyBoard::new(map)
            }
        }
    };
    *in_flight = BoardInFlight::Ready(Box::new(ready));
    next_state.set(AppState::InGame);
}

impl ReadyBoard {
    fn new(map: AwbrnMap) -> Self {
        Self {
            map,
            sight: Sight::AsBuilt,
            fetched: None,
            planner: None,
            live: None,
            editor: None,
            source: None,
            replay: None,
            replay_loaded: None,
        }
    }
}

/// The systems that make the board asked for ready, or say it failed, while
/// the game is loading. They share nothing with the game's own systems but
/// the states that keep them apart, and run before them all the same, so
/// the schedule says what the states already do.
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct BoardLoad;

/// Why the board asked for last could not load, said as it fails.
#[derive(Message, Debug)]
pub(crate) struct BoardFailure(String);

/// The board asked for last could not load: the engine holds no board, and
/// the host is told, with its number for the request, so it can say why.
fn fail_board(
    mut failures: MessageReader<BoardFailure>,
    mut commands: Commands,
    mut loading: ResMut<BoardLoading>,
    mut states: BoardStates,
    sink: Option<Res<EventSink<BoardFailed>>>,
) {
    let Some(BoardFailure(reason)) = failures.read().last() else {
        return;
    };
    error!("The board could not be loaded: {reason}");
    commands.remove_resource::<BoardInFlight>();
    // No live board is in play since this one was asked for (see
    // `LiveFeed::ask`), so there is none to stop.
    loading.fail();
    states.leave();
    if let Some(sink) = sink {
        sink.emit(BoardFailed {
            generation: loading.generation,
            reason: reason.clone(),
        });
    }
}

/// The board entered could not be built: a live match whose position cannot
/// be set up on its map. It fails as a board that could not load does, after
/// the page was told it opened: the engine leaves it for no board, plays no
/// move on it, and tells the host why, with its number for the request.
pub(crate) fn fail_entered_board(world: &mut World, reason: String) {
    error!("The board could not be built: {reason}");
    if let Some(mut feed) = world.get_resource_mut::<LiveFeed>() {
        feed.stop();
    }
    let mut loading = world.resource_mut::<BoardLoading>();
    loading.fail();
    let generation = loading.generation;
    // As `BoardStates::leave` does.
    world
        .resource_mut::<NextState<AppState>>()
        .set(AppState::Menu);
    world
        .resource_mut::<NextState<GameMode>>()
        .set(GameMode::None);
    if let Some(sink) = world.get_resource::<EventSink<BoardFailed>>() {
        sink.emit(BoardFailed { generation, reason });
    }
}

/// Lay the board made ready in place as the game is entered: its map, what
/// the viewer sees of it, and what the board's own systems build it from.
/// What the board before it was built from goes, so nothing of the last
/// board's load is read as this one's.
pub(crate) fn lay_board(world: &mut World) {
    let Some(BoardInFlight::Ready(ready)) = world.remove_resource::<BoardInFlight>() else {
        return;
    };
    let ReadyBoard {
        map,
        sight,
        fetched,
        planner,
        live,
        editor,
        source,
        replay,
        replay_loaded,
    } = *ready;
    let dimensions = map.dimensions();
    world.resource_mut::<GameMap>().set(map);
    if let Some(mut visibility) = world.get_resource_mut::<ViewerVisibility>() {
        match sight {
            Sight::AsBuilt => {}
            Sight::Whole => visibility.clear(),
            Sight::Unseen => visibility.reset(true, dimensions),
        }
    }
    if let Some(mut feed) = world.get_resource_mut::<LiveFeed>() {
        // The moves a live board takes are those after the number it opens
        // on; any other board takes none.
        match &live {
            Some(live) => feed.play(live.key.clone(), live.index, live.observation.clone()),
            None => feed.stop(),
        }
    }
    lay(world, fetched.map(MapAssetHandle));
    lay(world, planner);
    lay(world, live);
    lay(world, editor.map(LoadedEditorMap));
    lay(world, source);
    lay(world, replay.map(LoadedReplay));
    if let Some(replay_loaded) = replay_loaded
        && let Some(sink) = world.get_resource::<EventSink<ReplayLoaded>>()
    {
        sink.emit(replay_loaded);
    }
}

/// Put `resource` in place for the board being entered, or take away the
/// last board's.
fn lay<R: Resource>(world: &mut World, resource: Option<R>) {
    match resource {
        Some(resource) => world.insert_resource(resource),
        None => {
            world.remove_resource::<R>();
        }
    }
}

pub fn apply_replay_building_overrides(map: &mut AwbwMap, buildings: &[AwbwBuilding]) {
    for building in buildings {
        let position = Pos::new(building.x as u8, building.y as u8);
        let Some(terrain) = map.terrain_at_mut(position) else {
            warn!(
                "Skipping replay building override at out-of-bounds position {:?}",
                position
            );
            continue;
        };

        *terrain = building.terrain_id;
    }
}

fn replay_loaded_event(replay: &AwbwReplay) -> Option<ReplayLoaded> {
    let first_game = replay.games.first()?;
    let mut players = first_game.players.clone();
    players.sort_by_key(|player| player.order);

    Some(ReplayLoaded {
        game_id: first_game.id.as_u32(),
        map_id: first_game.maps_id.as_u32(),
        day: first_game.day,
        fog: first_game.fog,
        team_game: first_game.team,
        players: players
            .iter()
            .map(|player| replay_loaded_player(player, first_game.team))
            .collect(),
    })
}

fn replay_loaded_player(player: &AwbwPlayer, team_game: bool) -> ReplayLoadedPlayer {
    let co = co_portrait_by_awbw_id(player.co_id);
    if co.is_none() {
        warn!(
            "Unknown active CO id {} for replay player {}",
            player.co_id.as_u32(),
            player.id.as_u32()
        );
    }

    let tag_co = player.tags_co_id.and_then(|co_id| {
        let portrait = co_portrait_by_awbw_id(co_id);
        if portrait.is_none() {
            warn!(
                "Unknown tag CO id {} for replay player {}",
                co_id.as_u32(),
                player.id.as_u32()
            );
        }
        portrait
    });

    ReplayLoadedPlayer {
        player_id: player.id.as_u32(),
        user_id: player.users_id.as_u32(),
        order: player.order,
        team: team_game.then(|| player.team.clone()),
        eliminated: player.eliminated,
        faction_code: player.faction.country_code().to_string(),
        faction_name: player.faction.name().to_string(),
        co_key: co.map(|portrait| portrait.key().to_string()),
        co_name: co.map(|portrait| portrait.display_name().to_string()),
        tag_co_key: tag_co.map(|portrait| portrait.key().to_string()),
        tag_co_name: tag_co.map(|portrait| portrait.display_name().to_string()),
    }
}

// Before startup, so every texture is in flight before any board loads.
fn load_textures(mut commands: Commands, asset_loader: ClientAssetLoader) {
    commands.insert_resource(KeyedTextures::from_fn(|key| asset_loader.load_texture(key)));
}

fn setup_ui_atlas(
    mut commands: Commands,
    textures: Res<KeyedTextures>,
    mut texture_atlas_layouts: ResMut<Assets<TextureAtlasLayout>>,
) {
    commands.insert_resource(UiAtlasResource {
        texture: textures.get(TextureKey::Ui).clone(),
        layout: texture_atlas_layouts.add(crate::visuals::ui_atlas_layout()),
    });
}

/// Says, once a sheet fails to load, how it is made: the sheets are built
/// from the AWBW Replay Player's art and not checked in, so a checkout whose
/// assets predate a new sheet draws nothing from it.
fn report_failed_textures(
    asset_server: Res<AssetServer>,
    textures: Res<KeyedTextures>,
    mut told: Local<Vec<TextureKey>>,
) {
    for key in TextureKey::ALL {
        let LoadState::Failed(error) = asset_server.load_state(textures.get(key)) else {
            continue;
        };
        if told.contains(&key) {
            continue;
        }
        told.push(key);
        error!(
            "{} did not load ({error}). In a local checkout the texture sheets are built by \
             `mise run assets`: run it again after pulling changes to crates/xtask-assets.",
            key.path()
        );
    }
}

/// A new board asks again for a UI texture that failed to load, since
/// `AssetServer::load` retries a failed path.
fn retry_failed_ui_texture(
    asset_loader: ClientAssetLoader,
    asset_server: Res<AssetServer>,
    atlas: Res<UiAtlasResource>,
) {
    if asset_server.load_state(&atlas.texture).is_failed() {
        asset_loader.load_texture(TextureKey::Ui);
    }
}

pub struct LoadingPlugin {
    map_resolver: Arc<dyn MapAssetPathResolver>,
    static_asset_resolver: Arc<dyn StaticAssetPathResolver>,
    texture_source: TextureSource,
}

impl std::fmt::Debug for LoadingPlugin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoadingPlugin").finish_non_exhaustive()
    }
}

impl LoadingPlugin {
    pub fn new(
        map_resolver: Arc<dyn MapAssetPathResolver>,
        static_asset_resolver: Arc<dyn StaticAssetPathResolver>,
    ) -> Self {
        Self {
            map_resolver,
            static_asset_resolver,
            texture_source: TextureSource::default(),
        }
    }

    pub fn with_texture_source(mut self, texture_source: TextureSource) -> Self {
        self.texture_source = texture_source;
        self
    }
}

impl Plugin for LoadingPlugin {
    fn build(&self, app: &mut App) {
        match self.texture_source {
            TextureSource::AssetServer => app
                .add_systems(PreStartup, load_textures)
                // Told as the frame takes what arrived since the last, in
                // game or not, ahead of the planner's edits, which take the
                // world.
                .add_systems(
                    Update,
                    report_failed_textures
                        .in_set(crate::core::frame::FrameSet::Ingest)
                        .before(crate::modes::planner::apply_planner_edits),
                ),
            TextureSource::Placeholder => app.add_systems(PreStartup, placeholder_textures),
        };
        app.add_plugins(crate::JsonAssetPlugin::<AwbwMapAsset>::new())
            .insert_resource(MapPathResolver(Arc::clone(&self.map_resolver)))
            .insert_resource(StaticPathResolver(Arc::clone(&self.static_asset_resolver)))
            .init_schedule(ForgetMatch)
            .add_message::<BoardRequest>()
            .add_message::<BoardFailure>()
            .init_resource::<BoardLoading>()
            .init_resource::<LiveFeed>()
            .add_systems(Startup, setup_ui_atlas)
            // Before the states move, so a board asked for between frames
            // is loading by the time anything of the frame reads the board.
            .add_systems(PreUpdate, take_board_request)
            .add_systems(OnEnter(AppState::Loading), retry_failed_ui_texture)
            .add_systems(
                Update,
                (
                    ready_board.run_if(resource_exists::<BoardInFlight>),
                    fail_board,
                )
                    .chain()
                    .in_set(BoardLoad)
                    .in_set(crate::core::frame::FrameSet::Ingest)
                    .run_if(in_state(AppState::Loading)),
            )
            .add_systems(
                OnEnter(AppState::InGame),
                (
                    open_board.in_set(BoardEnter::Open),
                    lay_board.in_set(BoardEnter::Lay),
                ),
            );
    }
}

#[cfg(test)]
impl BoardLoading {
    pub(crate) fn finish(&mut self) {
        self.loading = false;
    }

    /// The board the host numbered `ticket` on screen, and asked for last.
    pub(crate) fn on_screen(ticket: u32) -> Self {
        Self {
            generation: ticket,
            asked: ticket,
            ..Self::default()
        }
    }

    /// The board the host numbers `ticket` asked for, and not yet taken.
    pub(crate) fn ask_for_test(&mut self, ticket: u32) {
        self.asked = ticket;
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use awbrn_bevy::match_scope::MatchScopeExt;
    use awbrn_map::Dimensions;
    use awbrn_types::{
        AwbwTerrain, Faction as TerrainFaction, GraphicalTerrain, PlayerFaction, Property,
    };
    use awbw_replay::AwbwDateTime;
    use awbw_replay::game_models::{AwbwGame, CoPower, MatchType};
    use std::collections::HashMap;

    struct MappingStaticAssetPathResolver {
        entries: HashMap<TextureKey, String>,
    }

    impl StaticAssetPathResolver for MappingStaticAssetPathResolver {
        fn resolve_path(&self, key: TextureKey) -> String {
            self.entries
                .get(&key)
                .cloned()
                .unwrap_or_else(|| key.path().to_string())
        }
    }

    #[test]
    fn a_new_board_retries_a_ui_texture_that_failed_to_load() {
        use std::time::{Duration, Instant};

        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            bevy::state::app::StatesPlugin,
            crate::core::CorePlugin,
            LoadingPlugin::new(
                Arc::new(DefaultMapAssetPathResolver),
                Arc::new(MappingStaticAssetPathResolver {
                    entries: HashMap::from([(
                        TextureKey::Ui,
                        "textures/no-such-ui.png".to_string(),
                    )]),
                }),
            ),
        ))
        .init_asset::<Image>()
        .init_asset::<TextureAtlasLayout>();

        let load_state = |app: &App| {
            let texture = &app.world().resource::<UiAtlasResource>().texture;
            app.world().resource::<AssetServer>().load_state(texture)
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        app.update();
        while !load_state(&app).is_failed() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(2));
            app.update();
        }
        assert!(load_state(&app).is_failed());

        app.world_mut()
            .resource_mut::<NextState<AppState>>()
            .set(AppState::Loading);
        app.update();
        assert!(load_state(&app).is_loading());
    }

    #[test]
    fn default_static_asset_resolver_returns_logical_path() {
        let resolver = DefaultStaticAssetPathResolver;

        assert_eq!(resolver.resolve_path(TextureKey::Ui), "textures/ui.png");
    }

    #[test]
    fn mapping_static_asset_resolver_returns_override_when_present() {
        let resolver = MappingStaticAssetPathResolver {
            entries: HashMap::from([(
                TextureKey::Ui,
                "https://cdn.example.com/ui-123.png".to_string(),
            )]),
        };

        assert_eq!(
            resolver.resolve_path(TextureKey::Ui),
            "https://cdn.example.com/ui-123.png"
        );
    }

    #[test]
    fn mapping_static_asset_resolver_falls_back_to_logical_path_when_missing() {
        let resolver = MappingStaticAssetPathResolver {
            entries: HashMap::new(),
        };

        assert_eq!(resolver.resolve_path(TextureKey::Ui), "textures/ui.png");
    }

    #[test]
    fn test_apply_replay_building_overrides_updates_owned_property_terrain() {
        let mut map = AwbwMap::new(Dimensions::new(3, 3), AwbwTerrain::Plain);
        *map.terrain_at_mut(Pos::new(1, 1)).unwrap() =
            AwbwTerrain::Property(Property::City(TerrainFaction::Neutral));

        apply_replay_building_overrides(
            &mut map,
            &[AwbwBuilding {
                id: 1,
                games_id: 7,
                terrain_id: AwbwTerrain::Property(Property::City(TerrainFaction::Player(
                    PlayerFaction::BlueMoon,
                ))),
                x: 1,
                y: 1,
                capture: 20,
                last_capture: 20,
                last_updated: AwbwDateTime::parse("2026-03-14 00:00:00").unwrap(),
            }],
        );

        assert_eq!(
            map.terrain_at(Pos::new(1, 1)),
            Some(AwbwTerrain::Property(Property::City(
                TerrainFaction::Player(PlayerFaction::BlueMoon)
            )))
        );
    }

    #[test]
    fn test_apply_replay_building_overrides_ignores_out_of_bounds_positions() {
        let mut map = AwbwMap::new(Dimensions::new(2, 2), AwbwTerrain::Plain);

        apply_replay_building_overrides(
            &mut map,
            &[AwbwBuilding {
                id: 1,
                games_id: 7,
                terrain_id: AwbwTerrain::Property(Property::HQ(PlayerFaction::PurpleLightning)),
                x: 99,
                y: 99,
                capture: 20,
                last_capture: 20,
                last_updated: AwbwDateTime::parse("2026-03-14 00:00:00").unwrap(),
            }],
        );

        assert_eq!(map.terrain_at(Pos::new(0, 0)), Some(AwbwTerrain::Plain));
        assert_eq!(map.terrain_at(Pos::new(1, 1)), Some(AwbwTerrain::Plain));
    }

    #[test]
    fn replay_loaded_event_resolves_cos_and_sorts_players() {
        let replay = AwbwReplay {
            games: vec![AwbwGame {
                id: awbw_replay::AwbwGameId::new(7),
                name: "Test Replay".to_string(),
                password: None,
                creator: awbw_replay::AwbwPlayerId::new(99),
                start_date: AwbwDateTime::parse("2026-03-28 00:00:00").unwrap(),
                end_date: None,
                activity_date: AwbwDateTime::parse("2026-03-28 00:00:00").unwrap(),
                maps_id: awbw_types::AwbwMapId::new(162795),
                weather_type: "Clear".to_string(),
                weather_start: None,
                weather_code: "C".to_string(),
                win_condition: None,
                turn: 1,
                day: 4,
                active: true,
                funds: 1000,
                capture_win: 0,
                fog: true,
                comment: None,
                game_type: MatchType::Tag,
                boot_interval: 0,
                starting_funds: 1000,
                official: false,
                min_rating: Some(0),
                max_rating: None,
                league: None,
                team: true,
                aet_interval: 0,
                aet_date: AwbwDateTime::parse("2026-03-28 00:00:00").unwrap(),
                use_powers: true,
                players: vec![
                    test_player(
                        2,
                        2,
                        PlayerFaction::BlueMoon,
                        awbw_types::AwbwCoId::new(30),
                        Some(awbw_types::AwbwCoId::new(31)),
                        "B",
                    ),
                    test_player(
                        1,
                        1,
                        PlayerFaction::OrangeStar,
                        awbw_types::AwbwCoId::new(11),
                        None,
                        "A",
                    ),
                ],
                buildings: Vec::new(),
                units: Vec::new(),
                timers_initial: None,
                timers_increment: 0,
                timers_max_turn: 0,
            }],
            turns: Vec::new(),
            turn_starts: Vec::new(),
        };

        let replay_loaded = replay_loaded_event(&replay).expect("replay should emit roster event");
        assert_eq!(replay_loaded.game_id, 7);
        assert_eq!(replay_loaded.map_id, 162795);
        assert_eq!(replay_loaded.day, 4);
        assert_eq!(replay_loaded.players.len(), 2);
        assert_eq!(replay_loaded.players[0].player_id, 1);
        assert_eq!(replay_loaded.players[0].user_id, 101);
        assert_eq!(replay_loaded.players[0].co_key.as_deref(), Some("adder"));
        assert_eq!(replay_loaded.players[0].co_name.as_deref(), Some("Adder"));
        assert_eq!(replay_loaded.players[0].team.as_deref(), Some("A"));
        assert_eq!(replay_loaded.players[1].co_key.as_deref(), Some("von-bolt"));
        assert_eq!(
            replay_loaded.players[1].tag_co_key.as_deref(),
            Some("no-co")
        );
    }

    #[test]
    fn replay_loaded_event_uses_null_for_unknown_cos() {
        let replay = AwbwReplay {
            games: vec![AwbwGame {
                id: awbw_replay::AwbwGameId::new(9),
                name: "Unknown CO Replay".to_string(),
                password: None,
                creator: awbw_replay::AwbwPlayerId::new(99),
                start_date: AwbwDateTime::parse("2026-03-28 00:00:00").unwrap(),
                end_date: None,
                activity_date: AwbwDateTime::parse("2026-03-28 00:00:00").unwrap(),
                maps_id: awbw_types::AwbwMapId::new(162795),
                weather_type: "Clear".to_string(),
                weather_start: None,
                weather_code: "C".to_string(),
                win_condition: None,
                turn: 1,
                day: 1,
                active: true,
                funds: 1000,
                capture_win: 0,
                fog: false,
                comment: None,
                game_type: MatchType::Normal,
                boot_interval: 0,
                starting_funds: 1000,
                official: false,
                min_rating: Some(0),
                max_rating: None,
                league: None,
                team: false,
                aet_interval: 0,
                aet_date: AwbwDateTime::parse("2026-03-28 00:00:00").unwrap(),
                use_powers: true,
                players: vec![test_player(
                    1,
                    1,
                    PlayerFaction::OrangeStar,
                    awbw_types::AwbwCoId::new(999),
                    Some(awbw_types::AwbwCoId::new(888)),
                    "A",
                )],
                buildings: Vec::new(),
                units: Vec::new(),
                timers_initial: None,
                timers_increment: 0,
                timers_max_turn: 0,
            }],
            turns: Vec::new(),
            turn_starts: Vec::new(),
        };

        let replay_loaded = replay_loaded_event(&replay).expect("replay should emit roster event");
        assert_eq!(replay_loaded.players.len(), 1);
        assert_eq!(replay_loaded.players[0].co_key, None);
        assert_eq!(replay_loaded.players[0].co_name, None);
        assert_eq!(replay_loaded.players[0].tag_co_key, None);
        assert_eq!(replay_loaded.players[0].tag_co_name, None);
        assert_eq!(replay_loaded.players[0].team, None);
    }

    fn test_player(
        player_id: u32,
        order: u32,
        faction: PlayerFaction,
        co_id: awbw_types::AwbwCoId,
        tag_co_id: Option<awbw_types::AwbwCoId>,
        team: &str,
    ) -> AwbwPlayer {
        AwbwPlayer {
            id: awbw_replay::AwbwGamePlayerId::new(player_id),
            users_id: awbw_replay::AwbwPlayerId::new(100 + player_id),
            games_id: awbw_replay::AwbwGameId::new(1),
            faction,
            co_id,
            funds: 0,
            turn: None,
            email: None,
            uniq_id: None,
            eliminated: false,
            last_read: "2026-03-28".to_string(),
            last_read_broadcasts: None,
            emailpress: None,
            signature: None,
            co_power: 0,
            co_power_on: CoPower::None,
            order,
            accept_draw: false,
            co_max_power: 0,
            co_max_spower: 0,
            co_image: None,
            team: team.to_string(),
            aet_count: 0,
            turn_start: "2026-03-28".to_string(),
            turn_clock: 0,
            tags_co_id: tag_co_id,
            tags_co_power: None,
            tags_co_max_power: None,
            tags_co_max_spower: None,
            interface: false,
        }
    }

    pub(crate) fn loading_app() -> App {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            bevy::image::ImagePlugin::default(),
            bevy::image::TextureAtlasPlugin,
            bevy::state::app::StatesPlugin,
            crate::core::CorePlugin,
            LoadingPlugin::new(
                Arc::new(DefaultMapAssetPathResolver),
                Arc::new(DefaultStaticAssetPathResolver),
            ),
            crate::features::player_roster::PlayerRosterScopePlugin,
            crate::features::player_display::PlayerDisplayPlugin,
        ));
        // What the play mode forgets of a match, without the play mode.
        app.init_resource::<ViewerVisibility>()
            .forget_with_match::<crate::modes::play::review::BoardReview>()
            .forget_with_match::<crate::modes::play::review::PendingReviewTransition>();
        app
    }

    /// Ask `app` for `board`, as the host does, numbered after every board
    /// asked for before it.
    /// Ask for `board` as the host does, numbered after every board asked
    /// for before it, and say its number.
    fn ask(app: &mut App, board: impl Into<RequestedBoard>) -> u32 {
        let world = app.world_mut();
        let next = world.resource::<BoardLoading>().asked + 1;
        request_board(world, board.into(), next);
        next
    }

    /// [`two_hq_document`] as a match map, with no seats.
    fn match_map(unseen: bool) -> MatchMap {
        MatchMap {
            map: two_hq_document(),
            players: Vec::new(),
            unseen,
        }
    }

    fn states(app: &App) -> (AppState, GameMode) {
        (
            *app.world().resource::<State<AppState>>().get(),
            *app.world().resource::<State<GameMode>>().get(),
        )
    }

    /// An Orange Star HQ beside a Blue Moon HQ.
    fn two_hq_document() -> ValidatedMapDocument {
        awbrn_map::AwbrnMapDocument::from_awbw_map(
            &AwbwMap::parse_txt("42,47").unwrap(),
            awbrn_map::AwbrnMapMetadata {
                name: "Two HQs".to_string(),
                author: "test".to_string(),
                player_count: 2,
            },
        )
        .validate()
        .unwrap()
    }

    fn hq_owners(app: &App) -> Vec<Option<GraphicalTerrain>> {
        let game_map = app.world().resource::<GameMap>();
        (0..2)
            .map(|x| game_map.terrain_at(Pos::new(x, 0)))
            .collect()
    }

    fn hq(faction: PlayerFaction) -> Option<GraphicalTerrain> {
        Some(GraphicalTerrain::Property(Property::HQ(faction)))
    }

    #[test]
    fn a_match_map_loads_into_the_game() {
        let mut app = loading_app();
        ask(&mut app, match_map(false));

        // Taken and loaded: the board is on its way until the game is
        // entered, in the next frame.
        app.update();
        assert!(app.world().resource::<BoardLoading>().loading);
        app.update();

        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(!app.world().resource::<BoardLoading>().loading);
        assert_eq!(
            hq_owners(&app),
            [hq(PlayerFaction::OrangeStar), hq(PlayerFaction::BlueMoon)]
        );
        assert!(app.world().resource::<Messages<BoardRequest>>().is_empty());
        assert!(!app.world().contains_resource::<BoardInFlight>());
        let visibility = app.world().resource::<ViewerVisibility>();
        assert!(!visibility.fog_active(), "a match map alone is seen whole");
    }

    /// A seat in an army the engine does not know keeps its place: the seat
    /// after it takes the holdings of its own place, not those of the seat
    /// it would move up into.
    #[test]
    fn a_seat_in_an_unknown_army_keeps_its_place() {
        // Orange Star's HQ (42), Blue Moon's (47) and Green Earth's (52).
        let map = AwbwMap::parse_txt("42,47,52").unwrap();
        let owners = |armies: &[u8]| {
            let seated = seated_map(&map, armies.iter().copied());
            (0..3)
                .map(|x| match seated.terrain_at(Pos::new(x, 0)) {
                    Some(AwbwTerrain::Property(property)) => property.faction(),
                    other => panic!("expected a property, got {other:?}"),
                })
                .collect::<Vec<_>>()
        };
        let unknown = u8::MAX;
        assert!(PlayerFaction::from_id(unknown).is_none());
        let seats = [
            PlayerFaction::OrangeStar.id(),
            unknown,
            PlayerFaction::YellowComet.id(),
        ];

        assert_eq!(
            owners(&seats),
            vec![
                TerrainFaction::Player(PlayerFaction::OrangeStar),
                TerrainFaction::Player(PlayerFaction::BlueMoon),
                TerrainFaction::Player(PlayerFaction::YellowComet),
            ]
        );
    }

    #[test]
    fn a_match_map_draws_each_seats_holdings_in_the_army_it_sat_in() {
        // The map draws Orange Star and Blue Moon; the seats sat as Orange
        // Star and Brown Desert, as a live board of the match draws them.
        let mut app = loading_app();
        ask(
            &mut app,
            MatchMap {
                map: two_hq_document(),
                players: [PlayerFaction::OrangeStar, PlayerFaction::BrownDesert]
                    .iter()
                    .enumerate()
                    .map(|(seat, army)| LiveMatchPlayer {
                        player_id: seat as u32,
                        faction_id: army.id(),
                    })
                    .collect(),
                unseen: true,
            },
        );
        for _ in 0..4 {
            app.update();
        }

        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(
            hq_owners(&app),
            vec![
                hq(PlayerFaction::OrangeStar),
                hq(PlayerFaction::BrownDesert)
            ]
        );
    }

    #[test]
    fn a_watched_match_maps_its_seats_on_the_map_with_its_units() {
        // Orange Star's HQ, a Blue Moon infantry and no Blue Moon property,
        // and Green Earth's HQ: Blue Moon is the second seat's army, which a
        // map without its units would make Green Earth.
        let mut map = AwbwMap::parse_txt("42,1,52").unwrap();
        map.deploy(
            Pos::new(1, 0),
            awbrn_map::Deployment {
                unit: awbrn_types::Unit::Infantry,
                hp: awbrn_types::VisualHp::new(10),
                faction: PlayerFaction::BlueMoon,
            },
        )
        .unwrap();
        let document = awbrn_map::AwbrnMapDocument::from_awbw_map(
            &map,
            awbrn_map::AwbrnMapMetadata {
                name: "An army of one infantry".to_string(),
                author: "test".to_string(),
                player_count: 3,
            },
        )
        .validate()
        .unwrap();
        let seats = [
            PlayerFaction::OrangeStar,
            PlayerFaction::YellowComet,
            PlayerFaction::BlackHole,
        ];
        let players: Vec<_> = seats
            .iter()
            .enumerate()
            .map(|(seat, army)| LiveMatchPlayer {
                player_id: seat as u32,
                faction_id: army.id(),
            })
            .collect();

        let mut app = loading_app();
        ask(
            &mut app,
            MatchMap {
                map: document,
                players,
                unseen: true,
            },
        );
        for _ in 0..4 {
            app.update();
        }

        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        // Blue Moon's place went to Yellow Comet, and Green Earth's to Black
        // Hole, as on the seats' own boards.
        assert_eq!(
            app.world().resource::<GameMap>().terrain_at(Pos::new(2, 0)),
            hq(PlayerFaction::BlackHole)
        );
        // The map's infantry only told whose army is whose: a watcher shown
        // no position is shown no unit.
        let units = app
            .world_mut()
            .query::<&awbrn_bevy::world::Unit>()
            .iter(app.world())
            .count();
        assert_eq!(units, 0);
    }

    #[test]
    fn a_match_map_nobody_may_see_into_loads_wholly_fogged() {
        let mut app = loading_app();
        ask(&mut app, match_map(true));
        for _ in 0..4 {
            app.update();
        }

        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        let visibility = app.world().resource::<ViewerVisibility>();
        assert!(visibility.fog_active());
        let map = app.world().resource::<GameMap>();
        for y in 0..map.height() {
            for x in 0..map.width() {
                assert!(visibility.is_fogged(Pos::new(x, y)), "{x}, {y} is in fog");
            }
        }
        assert!(!app.world().contains_resource::<BoardInFlight>());

        // The next match map, an open one, is seen whole again.
        ask(&mut app, match_map(false));
        for _ in 0..4 {
            app.update();
        }
        assert!(!app.world().resource::<ViewerVisibility>().fog_active());
    }

    /// A live match on [`two_hq_document`], Orange Star and Yellow Comet,
    /// seen by the first seat.
    pub(crate) fn live_match(keep_view: bool) -> LiveMatch {
        let document = two_hq_document();
        let armies = [PlayerFaction::OrangeStar, PlayerFaction::YellowComet];
        let seat = |faction| awbrn_game::PlayerSetup {
            faction,
            team: None,
            starting_funds: 1000,
            co: awbrn_types::Co::Andy,
        };
        let state = awbrn_game::state_from_setup(&awbrn_game::GameSetup {
            map: AwbrnMap::from_map(&document.map().with_seat_armies(&armies)),
            players: armies.map(seat).to_vec(),
            fog_enabled: false,
            rng_seed: 1,
            unit_bans: Vec::new(),
            lab_units: Vec::new(),
        })
        .unwrap();
        let viewer = awbrn_game::semantic_player_id(0);
        let observation =
            awvm::semantic::observe(&awvm::semantic::AwbwVisibility, &state, &viewer).unwrap();
        let players = armies
            .iter()
            .enumerate()
            .map(|(seat, army)| LiveMatchPlayer {
                player_id: seat as u32,
                faction_id: army.id(),
            })
            .collect();
        LiveMatch {
            map: document,
            players,
            observation,
            match_id: "two hqs".to_string(),
            index: 0,
            keep_view,
        }
    }

    fn live_loading_app() -> App {
        let mut app = loading_app();
        app.add_systems(
            OnEnter(AppState::InGame),
            crate::modes::play::initialize_live_semantic_world
                .run_if(in_state(GameMode::Game))
                .in_set(BoardEnter::Build),
        );
        app
    }

    #[test]
    fn a_live_board_sent_again_before_it_is_in_place_is_the_same_board() {
        let loading = |app: &App| {
            let loading = app.world().resource::<BoardLoading>();
            (loading.board(), loading.is_loading(), loading.is_reload())
        };
        let mut app = live_loading_app();
        ask(&mut app, live_match(false));
        app.update();
        assert_eq!(loading(&app), (1, true, false));

        // The connection drops and the page sends the match again, as the
        // board it already asked for, before that board is in place: it is
        // still that board, opening afresh.
        ask(&mut app, live_match(true));
        app.update();
        assert_eq!(states(&app).0, AppState::Loading);
        assert_eq!(loading(&app), (1, true, false));
        app.update();
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(loading(&app), (1, false, false));

        // Sent again once it is in place, it is a board of its own, which
        // keeps the view.
        ask(&mut app, live_match(true));
        app.update();
        assert_eq!(loading(&app), (2, true, true));
    }

    #[test]
    fn a_live_match_draws_each_seats_army() {
        let mut app = live_loading_app();
        ask(&mut app, live_match(false));

        // Take and load the board, then enter the game.
        for _ in 0..2 {
            app.update();
        }

        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        // Nobody picked Blue Moon, so its HQ is Yellow Comet's.
        assert_eq!(
            hq_owners(&app),
            [
                hq(PlayerFaction::OrangeStar),
                hq(PlayerFaction::YellowComet)
            ]
        );
        assert!(!app.world().contains_resource::<LiveMatchBootstrap>());
        assert_eq!(
            app.world()
                .get_resource::<awbrn_bevy::replay::ReplayViewpoint>(),
            Some(&awbrn_bevy::replay::ReplayViewpoint::Player(
                awbrn_game::semantic_player_id(0)
            ))
        );
        assert!(app.world().resource::<Messages<BoardRequest>>().is_empty());
    }

    /// What a seat's board holds of its match, beyond what loading it set:
    /// its army, a commander's meter, a unit's price, a recolored army, the
    /// day, the view, a reading left open with a position still to show, and
    /// the weather. [`assert_forgotten`] checks that none of it is kept.
    fn remember_a_seats_match(app: &mut App, observation: awvm::semantic::Observation) {
        use crate::features::player_display::PlayerDisplayFactionOverrides;
        use crate::features::player_roster::{
            PlayerFunds, PlayerPowerMeter, PlayerPowerMeters, PlayerUnitCosts,
        };
        use crate::modes::play::review::{BoardReview, PendingReviewTransition};
        use awbrn_bevy::replay::{ReplayKnowledgeKey, ReplayState, ReplayTerrainKnowledge};

        let me = awbrn_game::semantic_player_id(0);
        let world = app.world_mut();
        world
            .resource_mut::<ReplayTerrainKnowledge>()
            .by_view
            .get_mut(&ReplayKnowledgeKey::Player(me.clone()))
            .unwrap()
            .insert(Pos::new(1, 0), hq(PlayerFaction::OrangeStar).unwrap());
        world.insert_resource(awbrn_bevy::world::FriendlyFactions(
            [PlayerFaction::OrangeStar].into(),
        ));
        let mut funds = PlayerFunds::default();
        funds.set(me.clone(), 1000);
        world.insert_resource(funds);
        let mut meters = PlayerPowerMeters::default();
        meters.set(
            me.clone(),
            PlayerPowerMeter {
                charge: 9000,
                cop_cost: Some(9000),
                scop_cost: None,
                star_charge: None,
                active_power: None,
            },
        );
        world.insert_resource(meters);
        let mut costs = PlayerUnitCosts::default();
        costs.set(
            awbrn_bevy::world::UnitId(awvm::semantic::UnitId::new(1)),
            1000,
        );
        world.insert_resource(costs);
        let mut overrides = PlayerDisplayFactionOverrides::default();
        overrides.set(me.clone(), Some(PlayerFaction::BlackHole));
        world.insert_resource(overrides);
        world.insert_resource(ReplayState {
            next_action_index: 7,
            day: 3,
            active_player_id: Some(me),
        });
        *world.resource_mut::<crate::core::view::ViewTransform>() =
            crate::core::view::ViewTransform {
                center: Vec2::new(40.0, -24.0),
                scale: 0.75,
            };
        world.insert_resource(BoardReview::reading());
        world.insert_resource(PendingReviewTransition(Some(
            awvm::semantic::ObservedTransition {
                post: observation,
                events: Vec::new(),
            },
        )));
        let mut snow = crate::features::CurrentWeather::default();
        snow.set(awbrn_types::Weather::Snow);
        world.insert_resource(snow);
        assert!(world.contains_resource::<crate::features::player_roster::PlayerRosterConfig>());
    }

    /// Nothing of the last match is left on the board.
    fn assert_forgotten(world: &World) {
        use crate::features::player_display::PlayerDisplayFactionOverrides;
        use crate::features::player_roster::{
            PlayerFunds, PlayerPowerMeters, PlayerRosterConfig, PlayerUnitCosts,
        };
        use crate::modes::play::review::{BoardReview, PendingReviewTransition};
        use awbrn_bevy::replay::{
            RecipientObservations, ReplayPlayerRegistry, ReplayState, ReplayTerrainKnowledge,
            ReplayViewpoint,
        };

        assert!(
            world
                .resource::<ReplayTerrainKnowledge>()
                .by_view
                .is_empty()
        );
        assert_eq!(world.resource::<ReplayPlayerRegistry>().player_count(), 0);
        assert!(world.resource::<RecipientObservations>().all().is_empty());
        assert_eq!(
            world.resource::<ReplayViewpoint>(),
            &ReplayViewpoint::Spectator
        );
        assert_eq!(world.resource::<ReplayState>(), &ReplayState::default());
        assert!(
            world
                .resource::<awbrn_bevy::world::FriendlyFactions>()
                .0
                .is_empty(),
            "no army is the viewer's to command"
        );
        assert!(!world.contains_resource::<PlayerRosterConfig>());
        assert!(world.resource::<PlayerFunds>().0.is_empty());
        assert!(world.resource::<PlayerUnitCosts>().0.is_empty());
        assert!(world.resource::<PlayerPowerMeters>().0.is_empty());
        assert!(
            world
                .resource::<PlayerDisplayFactionOverrides>()
                .0
                .is_empty()
        );
        assert!(!world.resource::<BoardReview>().is_active());
        assert!(world.resource::<PendingReviewTransition>().0.is_none());
        assert_eq!(
            *world.resource::<crate::core::view::ViewTransform>(),
            crate::core::view::ViewTransform::default()
        );
        assert_eq!(
            world
                .resource::<crate::features::CurrentWeather>()
                .weather(),
            awbrn_types::Weather::Clear
        );
    }

    #[test]
    fn a_fogged_match_watched_after_a_seat_keeps_nothing_of_the_seat() {
        let mut app = live_loading_app();
        let seat = live_match(false);
        let observation = seat.observation.clone();
        ask(&mut app, seat);
        for _ in 0..4 {
            app.update();
        }
        // The seat took the other HQ, saw it taken, and left in the middle of
        // reading an earlier moment.
        remember_a_seats_match(&mut app, observation);

        ask(&mut app, match_map(true));
        for _ in 0..4 {
            app.update();
        }

        assert_forgotten(app.world());
        // Every tile is fogged, and each is drawn with the published map's
        // owner: Blue Moon's HQ, not the seat's capture nor its Yellow Comet.
        assert!(
            app.world()
                .resource::<ViewerVisibility>()
                .is_fogged(Pos::new(1, 0))
        );
        assert_eq!(
            hq_owners(&app),
            [hq(PlayerFaction::OrangeStar), hq(PlayerFaction::BlueMoon)]
        );
    }

    #[test]
    fn a_board_left_for_another_match_is_put_away_at_once() {
        let mut app = live_loading_app();
        let seat = live_match(false);
        let observation = seat.observation.clone();
        ask(&mut app, seat);
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        remember_a_seats_match(&mut app, observation);

        // The page for the next match claims the engine before its board
        // comes: the next frame holds no board.
        ask(&mut app, RequestedBoard::Leave);
        app.update();
        assert_eq!(states(&app).0, AppState::Menu, "left in the next frame");
        assert_forgotten(app.world());

        // A connection that never sends a board leaves the engine with none.
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app).0, AppState::Menu);

        // The board that does come is entered as any other.
        ask(&mut app, match_map(true));
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(app.world().resource::<ViewerVisibility>().fog_active());
    }

    /// The page leaves for another match in the frame between a board being
    /// loaded and its being entered: it is not entered, and the engine is
    /// left with no board until the next comes.
    #[test]
    fn a_board_left_a_frame_before_it_is_entered_is_not_entered() {
        let mut app = live_loading_app();
        let entered = count_entries(&mut app);
        ask(&mut app, match_map(true));
        app.update();
        // Loaded, to be entered as the next frame begins.
        assert_eq!(states(&app).0, AppState::Loading);
        assert!(matches!(
            app.world().get_resource::<BoardInFlight>(),
            Some(BoardInFlight::Ready(_))
        ));

        ask(&mut app, RequestedBoard::Leave);
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app).0, AppState::Menu);
        assert_eq!(*entered.lock().unwrap(), 0, "the board was never entered");

        // The board that does come is entered as any other.
        ask(&mut app, live_match(false));
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(*entered.lock().unwrap(), 1);
    }

    /// Count each time the game is entered.
    fn count_entries(app: &mut App) -> Arc<std::sync::Mutex<usize>> {
        let entered = Arc::new(std::sync::Mutex::new(0));
        let count = Arc::clone(&entered);
        app.add_systems(OnEnter(AppState::InGame), move || {
            *count.lock().unwrap() += 1;
        });
        entered
    }

    #[test]
    fn another_matchs_board_opens_at_a_first_boards_view_and_a_board_sent_again_keeps_its_own() {
        use crate::core::view::ViewTransform;

        let zoomed_out = ViewTransform {
            center: Vec2::new(40.0, -24.0),
            scale: 0.75,
        };
        let mut app = live_loading_app();
        ask(&mut app, live_match(false));
        for _ in 0..4 {
            app.update();
        }
        *app.world_mut().resource_mut::<ViewTransform>() = zoomed_out;

        // The same match sent again, as after a reconnect, keeps the view.
        ask(&mut app, live_match(true));
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(*app.world().resource::<ViewTransform>(), zoomed_out);

        // Another match's board, here a watched one's map, opens afresh.
        ask(&mut app, match_map(true));
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(
            *app.world().resource::<ViewTransform>(),
            ViewTransform::default()
        );
    }

    #[test]
    fn a_board_still_loading_for_the_match_left_is_never_entered() {
        let mut app = live_loading_app();
        ask(&mut app, live_match(false));
        for _ in 0..2 {
            app.update();
        }
        let entered = count_entries(&mut app);
        // Sent again as a reload, which would hand its turn on to the board
        // coming.
        ask(&mut app, live_match(true));
        app.update();
        assert!(app.world().resource::<BoardLoading>().is_reload());

        ask(&mut app, RequestedBoard::Leave);
        app.update();
        assert!(
            !app.world().resource::<BoardLoading>().is_reload(),
            "the reload's turn is not handed to the next match's board"
        );
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app).0, AppState::Menu);
        assert_eq!(*entered.lock().unwrap(), 0);
        assert!(!app.world().contains_resource::<LiveMatchBootstrap>());
        assert!(!app.world().contains_resource::<BoardInFlight>());
    }

    #[test]
    fn a_live_board_sent_again_keeps_what_the_seat_saw() {
        use awbrn_bevy::replay::{ReplayPlayerRegistry, ReplayViewpoint};

        let mut app = live_loading_app();
        ask(&mut app, live_match(false));
        for _ in 0..4 {
            app.update();
        }
        ask(&mut app, live_match(true));
        app.update();
        // Sent again for the same match, nothing of it is forgotten while the
        // board is rebuilt.
        assert_eq!(
            app.world()
                .resource::<ReplayPlayerRegistry>()
                .player_count(),
            2
        );
        assert_ne!(
            app.world().resource::<ReplayViewpoint>(),
            &ReplayViewpoint::Spectator
        );
    }

    #[test]
    fn an_editor_opened_after_a_fetched_map_takes_the_board() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let fetched: AwbwMapData =
            serde_json::from_slice(&std::fs::read(root.join("assets/maps/162795.json")).unwrap())
                .unwrap();
        let mut app = loading_app();
        insert_loaded_awbw_map(app.world_mut(), fetched);
        // The board left was snowed on.
        let mut snow = crate::features::CurrentWeather::default();
        snow.set(awbrn_types::Weather::Snow);
        app.insert_resource(snow);
        ask(
            &mut app,
            RequestedBoard::Editor(AwbwMap::new(Dimensions::new(4, 3), AwbwTerrain::Plain)),
        );

        for _ in 0..2 {
            app.update();
        }

        assert_eq!(states(&app), (AppState::InGame, GameMode::Editor));
        assert_eq!(
            app.world()
                .resource::<crate::features::CurrentWeather>()
                .weather(),
            awbrn_types::Weather::Clear
        );
        assert_eq!(
            app.world().resource::<GameMap>().dimensions(),
            Dimensions::new(4, 3)
        );
        assert!(!app.world().contains_resource::<MapAssetHandle>());
    }

    #[test]
    fn a_new_game_requests_its_map_by_id() {
        let mut app = loading_app();
        ask(&mut app, RequestedBoard::Preview(7));

        app.update();

        assert_eq!(states(&app), (AppState::Loading, GameMode::Game));
        let Some(BoardInFlight::Fetched { map: handle, .. }) =
            app.world().get_resource::<BoardInFlight>()
        else {
            panic!("the map is fetched");
        };
        let handle = handle.id();
        let path = app.world().resource::<AssetServer>().get_path(handle);
        assert_eq!(path.unwrap().to_string(), "maps/7.json");
    }

    /// Of the boards asked for between two frames, the newest is loaded,
    /// and says back the host's number for it as it opens, before anything
    /// else of it.
    #[test]
    fn the_newest_board_asked_for_is_the_one_loaded_and_opens_first() {
        let mut app = live_loading_app();
        let said = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&said);
        app.insert_resource(EventSink::<BoardOpened>::new(move |opened| {
            sink.lock().unwrap().push(format!("{opened:?}"));
        }));
        let built = Arc::clone(&said);
        app.add_systems(
            OnEnter(AppState::InGame),
            (move || built.lock().unwrap().push("built".to_string())).in_set(BoardEnter::Build),
        );
        for (board, generation) in [
            (RequestedBoard::from(live_match(false)), 1),
            (RequestedBoard::Preview(7), 2),
            (RequestedBoard::from(match_map(false)), 3),
        ] {
            request_board(app.world_mut(), board, generation);
        }
        for _ in 0..2 {
            app.update();
        }

        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(app.world().resource::<BoardLoading>().generation, 3);
        assert!(!app.world().contains_resource::<LiveMatchBootstrap>());
        assert!(!app.world().contains_resource::<MapAssetHandle>());
        assert_eq!(
            *said.lock().unwrap(),
            [
                format!(
                    "{:?}",
                    BoardOpened {
                        generation: 3,
                        keep_view: false
                    }
                ),
                "built".to_string(),
            ]
        );
    }

    /// The match sent again keeps the view only when the board it replaces
    /// is that match's: sent again in the same breath as a fresh board,
    /// which the engine never started on, it is that fresh board.
    #[test]
    fn a_match_sent_again_with_a_fresh_board_it_replaces_opens_fresh() {
        let mut app = live_loading_app();
        ask(&mut app, live_match(false));
        for _ in 0..2 {
            app.update();
        }
        let reloads = Arc::new(std::sync::Mutex::new(0));
        let count = Arc::clone(&reloads);
        app.add_systems(
            OnEnter(AppState::InGame),
            (move || *count.lock().unwrap() += 1).in_set(BoardEnter::Restore),
        );

        ask(&mut app, live_match(false));
        ask(&mut app, live_match(true));
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(!app.world().resource::<BoardLoading>().is_reload());
        assert_eq!(*reloads.lock().unwrap(), 0, "nothing carried is restored");

        // Sent again alone, it keeps the view, and takes what was carried.
        ask(&mut app, live_match(true));
        ask(&mut app, live_match(true));
        for _ in 0..2 {
            app.update();
        }
        assert!(app.world().resource::<BoardLoading>().is_reload());
        assert_eq!(*reloads.lock().unwrap(), 1);
    }

    /// An archive that cannot be read, or that holds no game, is refused as
    /// it is asked for, so the board on screen stays.
    #[test]
    fn an_archive_that_cannot_be_read_is_refused_as_it_is_asked_for() {
        // A zip with no entries: an AWBW archive that reads, with no game.
        let no_game = [b"PK\x05\x06".as_slice(), &[0; 18]].concat();
        for archive in [b"not an archive".as_slice(), &no_game] {
            let mut app = live_loading_app();
            ask(&mut app, live_match(false));
            for _ in 0..2 {
                app.update();
            }
            let entered = count_entries(&mut app);
            let before = app.world().resource::<BoardLoading>().generation;

            // As the host asks: a board only for an archive that was read.
            if let Ok(board) = RequestedBoard::replay(archive) {
                ask(&mut app, board);
            }
            for _ in 0..2 {
                app.update();
            }

            assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
            assert_eq!(*entered.lock().unwrap(), 0);
            assert_eq!(app.world().resource::<BoardLoading>().generation, before);
            assert_eq!(
                hq_owners(&app),
                [
                    hq(PlayerFaction::OrangeStar),
                    hq(PlayerFaction::YellowComet)
                ]
            );
        }
    }

    /// A request the host made before the board loading now, sent late, as
    /// an archive read while another board was asked for, is out of date.
    #[test]
    fn a_board_asked_for_before_the_one_loading_is_out_of_date() {
        let mut app = live_loading_app();
        let asked = |app: &mut App, board: RequestedBoard, generation| {
            request_board(app.world_mut(), board, generation);
            app.update();
        };
        asked(&mut app, RequestedBoard::from(live_match(false)), 2);
        app.update();
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));

        asked(&mut app, RequestedBoard::Preview(7), 1);
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(app.world().resource::<BoardLoading>().board(), 1);

        // Out of order in the same breath, the newest is still the one.
        request_board(app.world_mut(), RequestedBoard::from(match_map(true)), 4);
        asked(&mut app, RequestedBoard::Preview(7), 3);
        app.update();
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(app.world().resource::<ViewerVisibility>().fog_active());
    }

    /// The moves held for a match's board, by number: [`live_match`]'s seat,
    /// one for each number in `numbers`.
    fn hold(world: &mut World, numbers: impl IntoIterator<Item = u32>) {
        let post = live_match(false).observation;
        let mut feed = world.resource_mut::<LiveFeed>();
        for index in numbers {
            feed.offer(
                "two hqs",
                index,
                awvm::semantic::ObservedTransition {
                    post: post.clone(),
                    events: Vec::new(),
                },
            );
        }
    }

    /// How many moves the board in play takes, one after another.
    fn played(world: &mut World) -> usize {
        std::iter::from_fn(|| world.resource_mut::<LiveFeed>().next()).count()
    }

    /// A match's board asked for holds the moves up to its number already,
    /// and another board, or none, takes none: what is held goes as it is
    /// asked for. Moves sent after the board asked for wait for it.
    #[test]
    fn a_board_asked_for_drops_the_moves_it_holds_or_takes_none() {
        let cases = [
            (
                "the same match, sent again",
                RequestedBoard::from(live_match(true)),
                1,
            ),
            ("a match map", RequestedBoard::from(match_map(false)), 0),
            ("no board", RequestedBoard::Leave, 0),
            ("a preview", RequestedBoard::Preview(7), 0),
        ];
        for (case, board, after) in cases {
            let mut app = live_loading_app();
            let mut first = live_match(false);
            first.index = 0;
            ask(&mut app, first);
            app.update();
            app.update();
            hold(app.world_mut(), [3, 4]);
            let mut board = board;
            if let RequestedBoard::Live(live) = &mut board {
                live.index = 3;
            }
            ask(&mut app, board);
            // In play still, until the next frame takes the board asked for.
            assert_eq!(played(app.world_mut()), 0, "{case}: 1 and 2 never came");
            app.update();
            app.update();
            assert_eq!(played(app.world_mut()), after, "{case}");
        }
    }

    /// A request numbered before one asked for already, taken or not, stops
    /// nothing of the board coming: the moves held for it, or the commands
    /// sent for it.
    #[test]
    fn a_board_asked_for_out_of_date_stops_nothing() {
        let mut app = live_loading_app();
        app.init_resource::<crate::modes::editor::EditorCommandQueue>();
        let late_board = |app: &mut App, board: RequestedBoard| {
            hold(app.world_mut(), [1]);
            request_board(app.world_mut(), board, 4);
            !app.world().resource::<LiveFeed>().is_empty_for_test()
        };
        // Asked for, not yet taken.
        request_board(app.world_mut(), RequestedBoard::from(live_match(false)), 5);
        assert!(late_board(&mut app, RequestedBoard::from(live_match(true))));
        assert!(late_board(&mut app, RequestedBoard::Leave));
        // Taken, and on screen.
        app.update();
        app.update();
        assert_eq!(states(&app).0, AppState::InGame);
        assert!(late_board(&mut app, RequestedBoard::from(match_map(false))));
        assert_eq!(played(app.world_mut()), 1);

        // A command sent for the board asked for is still for it.
        assert!(crate::modes::editor::send_editor_command(
            app.world_mut(),
            5,
            crate::modes::editor::EditorCommand::Undo
        ));
        assert!(!crate::modes::editor::send_editor_command(
            app.world_mut(),
            4,
            crate::modes::editor::EditorCommand::Undo
        ));
        app.update();
        assert_eq!(app.world().resource::<BoardLoading>().generation, 5);
    }

    /// A request numbered before one asked for already, sent after it in the
    /// same breath, decides nothing of the board coming either: the match
    /// sent again to keep its view keeps it, as it does when the late
    /// request comes a frame on.
    #[test]
    fn a_board_asked_for_out_of_date_leaves_a_match_sent_again_its_view() {
        for late in [RequestedBoard::Leave, RequestedBoard::Preview(7)] {
            let case = format!("{late:?}");
            let mut app = live_loading_app();
            request_board(app.world_mut(), RequestedBoard::from(live_match(false)), 1);
            for _ in 0..2 {
                app.update();
            }
            assert_eq!(states(&app), (AppState::InGame, GameMode::Game), "{case}");
            let reloads = count_reloads(&mut app);

            request_board(app.world_mut(), RequestedBoard::from(live_match(true)), 3);
            request_board(app.world_mut(), late, 2);
            for _ in 0..2 {
                app.update();
            }
            assert_eq!(states(&app), (AppState::InGame, GameMode::Game), "{case}");
            assert!(app.world().resource::<BoardLoading>().is_reload(), "{case}");
            assert_eq!(*reloads.lock().unwrap(), 1, "{case}");
        }
    }

    /// A command for the editor asked for is taken as soon as it is asked
    /// for, and waits for its board; once another board, or none, is asked
    /// for after it, it is refused (#462 CR 4815551118, 4815952314: an
    /// editor made ready, or on screen, counted as open while a newer board
    /// was asked for; and commands still applied after Leave).
    #[test]
    fn a_command_is_taken_for_the_editor_asked_for_last_and_no_other() {
        use crate::modes::editor::{EditorCommand, EditorCommandQueue, send_editor_command};
        let mut app = loading_app();
        app.init_resource::<EditorCommandQueue>();
        let blank =
            || RequestedBoard::Editor(AwbwMap::new(Dimensions::new(2, 2), AwbwTerrain::Plain));
        let send = |app: &mut App, ticket| {
            send_editor_command(app.world_mut(), ticket, EditorCommand::Undo)
        };
        let first = ask(&mut app, blank());
        assert!(send(&mut app, first));
        let preview = ask(&mut app, RequestedBoard::Preview(7));
        assert!(!send(&mut app, first));
        assert!(
            send(&mut app, preview),
            "a page that asks for a preview commands it"
        );

        let made_ready = ask(&mut app, blank());
        app.update();
        assert!(matches!(
            app.world().get_resource::<BoardInFlight>(),
            Some(BoardInFlight::Ready(_))
        ));
        assert!(send(&mut app, made_ready));
        // Made ready, then another asked for, though the next frame has not
        // yet taken it.
        ask(&mut app, RequestedBoard::Preview(7));
        assert!(!send(&mut app, made_ready));

        let left = ask(&mut app, blank());
        let leave = ask(&mut app, RequestedBoard::Leave);
        app.update();
        assert!(!send(&mut app, left));
        assert!(!send(&mut app, leave + 1), "a number not yet asked for");

        // A request numbered before the newest is out of date, and asks for
        // nothing: the newest stays the board asked for.
        request_board(app.world_mut(), blank(), 20);
        request_board(app.world_mut(), RequestedBoard::Leave, 19);
        assert!(send(&mut app, 20));
        assert!(!send(&mut app, 19));
    }

    /// The editor on screen keeps its board as another is asked for: a
    /// command sent for it before is run on it, one sent after is refused,
    /// and a save reads nothing once another board is asked for, so neither
    /// lands on the board coming nor on the one put away.
    #[test]
    fn the_editor_on_screen_takes_only_what_was_sent_for_it() {
        use crate::modes::editor::{
            EditorCommand, EditorCommandQueue, EditorSession, editor_document, send_editor_command,
        };
        for next in [RequestedBoard::Preview(7), RequestedBoard::Leave] {
            let case = format!("{next:?}");
            let mut app = loading_app();
            app.init_resource::<EditorCommandQueue>();
            let editor = ask(
                &mut app,
                RequestedBoard::Editor(AwbwMap::new(Dimensions::new(2, 2), AwbwTerrain::Plain)),
            );
            app.update();
            app.update();
            assert_eq!(states(&app), (AppState::InGame, GameMode::Editor), "{case}");
            // As the editor lays its board.
            let mut session =
                EditorSession::new(AwbwMap::new(Dimensions::new(2, 2), AwbwTerrain::Plain));
            session.ticket_for_test(editor);
            app.insert_resource(session);
            assert!(send_editor_command(
                app.world_mut(),
                editor,
                EditorCommand::Undo
            ));
            assert!(
                editor_document(app.world_mut(), "a".into(), "b".into(), editor).is_some(),
                "{case}"
            );

            ask(&mut app, next);
            assert!(
                !send_editor_command(app.world_mut(), editor, EditorCommand::Redo),
                "{case}"
            );
            assert!(
                editor_document(app.world_mut(), "a".into(), "b".into(), editor).is_none(),
                "{case}"
            );
            assert!(
                app.world().resource::<EditorCommandQueue>().is_empty(),
                "{case}: what was sent before ran on the board it was sent for"
            );
        }
    }

    /// A drag still painting the editor on screen as another editor board is
    /// asked for paints nothing on the next: the editor's mode is entered
    /// again, so the stroke is closed as the editor closes, before anything
    /// that reads the pointer runs on the frame that takes the request.
    #[test]
    fn a_stroke_open_as_another_editor_is_asked_for_is_closed_before_it_paints() {
        use crate::modes::editor::StrokeInFlight;
        let blank =
            || RequestedBoard::Editor(AwbwMap::new(Dimensions::new(2, 2), AwbwTerrain::Plain));
        let mut app = loading_app();
        app.init_resource::<crate::modes::editor::EditorCommandQueue>()
            .init_resource::<StrokeInFlight>()
            .init_resource::<crate::features::camera::FitCeiling>()
            .add_systems(
                OnExit(GameMode::Editor),
                crate::modes::editor::cleanup_editor_input,
            );
        // What the stroke is as the pointer is read, on each frame.
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = Arc::clone(&seen);
        app.add_systems(
            Update,
            (move |stroke: Res<StrokeInFlight>| {
                record
                    .lock()
                    .unwrap()
                    .push(*stroke == StrokeInFlight::Closed);
            })
            .run_if(in_state(GameMode::Editor)),
        );
        ask(&mut app, blank());
        app.update();
        app.update();
        assert_eq!(states(&app), (AppState::InGame, GameMode::Editor));
        *app.world_mut().resource_mut::<StrokeInFlight>() = StrokeInFlight::Open {
            last: Some(Pos::new(1, 1)),
        };
        seen.lock().unwrap().clear();

        ask(&mut app, blank());
        app.update();
        assert_eq!(*seen.lock().unwrap(), [true]);
    }

    /// Counts the boards entered as the same match sent again: the times
    /// what the board before carried is restored.
    fn count_reloads(app: &mut App) -> Arc<std::sync::Mutex<usize>> {
        let reloads = Arc::new(std::sync::Mutex::new(0));
        let count = Arc::clone(&reloads);
        app.add_systems(
            OnEnter(AppState::InGame),
            (move || *count.lock().unwrap() += 1).in_set(BoardEnter::Restore),
        );
        reloads
    }

    /// A match sent to keep its view after its board was left, or after
    /// another kind of board was asked for, has no view to keep: it opens
    /// fresh, whether the board between was asked for in the same frame,
    /// taken a frame before, or entered.
    #[test]
    fn a_match_sent_to_keep_its_view_after_another_board_opens_fresh() {
        let blank =
            || RequestedBoard::Editor(AwbwMap::new(Dimensions::new(2, 2), AwbwTerrain::Plain));
        for frames_between in [0, 1, 2] {
            for between in [RequestedBoard::Leave, blank()] {
                let case = format!("{between:?}, {frames_between} frames before");
                let mut app = live_loading_app();
                ask(&mut app, live_match(false));
                for _ in 0..2 {
                    app.update();
                }
                assert_eq!(states(&app).0, AppState::InGame, "{case}");
                let reloads = count_reloads(&mut app);

                ask(&mut app, between);
                for _ in 0..frames_between {
                    app.update();
                }
                ask(&mut app, live_match(true));
                for _ in 0..2 {
                    app.update();
                }
                assert_eq!(states(&app), (AppState::InGame, GameMode::Game), "{case}");
                assert!(
                    !app.world().resource::<BoardLoading>().is_reload(),
                    "{case}"
                );
                assert_eq!(*reloads.lock().unwrap(), 0, "{case}");
            }
        }
    }

    /// A board asked for a frame after another kind was made ready takes
    /// nothing of it: not the sight of a match nobody may see into, not the
    /// editor's map, and, left, no board at all.
    #[test]
    fn a_board_asked_for_after_another_kind_was_made_ready_takes_nothing_of_it() {
        let blank =
            || RequestedBoard::Editor(AwbwMap::new(Dimensions::new(3, 3), AwbwTerrain::Plain));
        let made_ready = |app: &mut App, board: RequestedBoard| {
            ask(app, board);
            app.update();
            assert!(matches!(
                app.world().get_resource::<BoardInFlight>(),
                Some(BoardInFlight::Ready(_))
            ));
        };
        let mut app = live_loading_app();

        made_ready(&mut app, RequestedBoard::from(match_map(true)));
        ask(&mut app, live_match(false));
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(!app.world().resource::<ViewerVisibility>().fog_active());

        made_ready(&mut app, blank());
        ask(&mut app, live_match(false));
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(!app.world().contains_resource::<LoadedEditorMap>());
        assert_eq!(
            app.world().resource::<GameMap>().dimensions(),
            Dimensions::new(2, 1)
        );

        let entered = count_entries(&mut app);
        made_ready(&mut app, blank());
        ask(&mut app, RequestedBoard::Leave);
        for _ in 0..3 {
            app.update();
        }
        assert_eq!(states(&app).0, AppState::Menu);
        assert_eq!(*entered.lock().unwrap(), 0);
        assert!(!app.world().contains_resource::<BoardInFlight>());
    }

    /// The board made ready is laid in place only as the game is entered:
    /// until then the board on its way out is the one every system reads.
    #[test]
    fn a_board_is_laid_in_place_as_the_game_is_entered() {
        let mut app = live_loading_app();
        ask(&mut app, match_map(true));
        for _ in 0..2 {
            app.update();
        }
        assert!(app.world().resource::<ViewerVisibility>().fog_active());

        ask(
            &mut app,
            RequestedBoard::Editor(AwbwMap::new(Dimensions::new(4, 3), AwbwTerrain::Plain)),
        );
        app.update();
        assert_eq!(states(&app).0, AppState::Loading);
        assert_eq!(
            app.world().resource::<GameMap>().dimensions(),
            Dimensions::new(2, 1)
        );
        assert_eq!(
            hq_owners(&app),
            [hq(PlayerFaction::OrangeStar), hq(PlayerFaction::BlueMoon)]
        );
        assert!(app.world().resource::<ViewerVisibility>().fog_active());

        app.update();
        assert_eq!(states(&app), (AppState::InGame, GameMode::Editor));
        assert_eq!(
            app.world().resource::<GameMap>().dimensions(),
            Dimensions::new(4, 3)
        );
    }

    /// An AWBW map from the repository's assets.
    fn awbw_map_data(id: u32) -> AwbwMapData {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        serde_json::from_slice(&std::fs::read(root.join(format!("assets/maps/{id}.json"))).unwrap())
            .unwrap()
    }

    /// An AWBW archive, played on map 162795.
    fn archive_board() -> RequestedBoard {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        RequestedBoard::replay(&std::fs::read(root.join("assets/replays/1362397.zip")).unwrap())
            .unwrap()
    }

    /// Ask for `board`, one whose map is fetched, and hand it `map` as though
    /// that came back. Says the request's number.
    fn ask_fetched(app: &mut App, board: RequestedBoard, map: AwbwMapData) -> u32 {
        ask(app, board);
        let generation = app.world().resource::<BoardLoading>().asked;
        app.update();
        let handle = app
            .world_mut()
            .resource_mut::<Assets<AwbwMapAsset>>()
            .add(AwbwMapAsset(map));
        let mut in_flight = app.world_mut().resource_mut::<BoardInFlight>();
        let BoardInFlight::Fetched { map, .. } = &mut *in_flight else {
            panic!("the map is fetched");
        };
        *map = handle;
        generation
    }

    /// Collects the boards the engine says failed.
    fn collect_failures(app: &mut App) -> Arc<std::sync::Mutex<Vec<BoardFailed>>> {
        let failed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&failed);
        app.insert_resource(EventSink::<BoardFailed>::new(move |failure| {
            sink.lock().unwrap().push(failure);
        }));
        failed
    }

    /// A board fetched that then cannot be read fails, as one whose map does
    /// not come does: an archive whose game its map cannot hold, and a map
    /// that is no map.
    #[test]
    fn a_board_fetched_that_cannot_be_read_fails_and_says_so() {
        let mut no_map = awbw_map_data(162795);
        no_map.terrain_map.clear();
        for (board, map, says) in [
            (
                archive_board(),
                awbw_map_data(108806),
                "the archive's game could not be read",
            ),
            (
                RequestedBoard::Preview(162795),
                no_map,
                "the board's map could not be read",
            ),
        ] {
            let mut app = live_loading_app();
            let failed = collect_failures(&mut app);
            ask(&mut app, live_match(false));
            for _ in 0..2 {
                app.update();
            }
            let entered = count_entries(&mut app);

            let generation = ask_fetched(&mut app, board, map);
            for _ in 0..2 {
                app.update();
            }

            assert_eq!(states(&app).0, AppState::Menu, "{says}");
            assert_eq!(*entered.lock().unwrap(), 0, "{says}");
            assert!(!app.world().contains_resource::<BoardInFlight>(), "{says}");
            assert!(!app.world().contains_resource::<LoadedReplay>(), "{says}");
            let failures = failed.lock().unwrap().clone();
            let [failure] = failures.as_slice() else {
                panic!("expected one failure, got {failures:?}");
            };
            assert_eq!(failure.generation, generation, "{says}");
            assert!(failure.reason.starts_with(says), "{}", failure.reason);
        }
    }

    /// A board fetched after an archive is built from nothing of it: not its
    /// game, its buildings, or the archive itself.
    #[test]
    fn a_board_fetched_after_an_archive_takes_nothing_of_it() {
        use crate::modes::replay::presentation::ReplayTransitionSource;

        let mut app = live_loading_app();
        ask_fetched(&mut app, archive_board(), awbw_map_data(162795));
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Replay));
        assert!(app.world().contains_resource::<LoadedReplay>());
        assert!(app.world().contains_resource::<ReplayTransitionSource>());

        ask_fetched(
            &mut app,
            RequestedBoard::Preview(162795),
            awbw_map_data(162795),
        );
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(!app.world().contains_resource::<LoadedReplay>());
        assert!(!app.world().contains_resource::<ReplayTransitionSource>());
    }

    /// A board taken that then cannot load, as a map no one has, fails: the
    /// engine holds no board, and tells the host which request failed. The
    /// match sent after it to keep its view has none to keep.
    #[test]
    fn a_board_that_cannot_load_fails_and_says_so() {
        let mut app = live_loading_app();
        let failed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&failed);
        app.insert_resource(EventSink::<BoardFailed>::new(move |failure| {
            sink.lock().unwrap().push(failure);
        }));
        ask(&mut app, live_match(false));
        for _ in 0..2 {
            app.update();
        }
        let entered = count_entries(&mut app);

        ask(&mut app, RequestedBoard::Preview(u32::MAX));
        let generation = app.world().resource::<BoardLoading>().asked;
        for _ in 0..1000 {
            app.update();
            if states(&app).0 != AppState::Loading {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }

        assert_eq!(states(&app).0, AppState::Menu);
        assert_eq!(*entered.lock().unwrap(), 0);
        assert!(!app.world().contains_resource::<BoardInFlight>());
        assert!(!app.world().resource::<BoardLoading>().is_loading());
        let failures = failed.lock().unwrap().clone();
        let [failure] = failures.as_slice() else {
            panic!("expected one failure, got {failures:?}");
        };
        assert_eq!(failure.generation, generation);

        let reloads = count_reloads(&mut app);
        ask(&mut app, live_match(true));
        for _ in 0..2 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(*reloads.lock().unwrap(), 0);
        assert_eq!(failed.lock().unwrap().len(), 1);
    }
}
