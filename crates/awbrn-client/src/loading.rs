use crate::core::{AppState, GameMode, LoadingState};
use crate::features::event_bus::{EventSink, ReplayLoaded, ReplayLoadedPlayer};
use crate::modes::planner::PlannerToOpen;
use crate::textures::{KeyedTextures, TextureKey, TextureSource, placeholder_textures};
use crate::visuals::UiAtlasResource;
use awbrn_bevy::match_scope::ForgetMatch;
use awbrn_bevy::world::{GameMap, ViewerVisibility};
use awbrn_content::co_portrait_by_awbw_id;
use awbrn_map::{AwbrnMap, AwbwMap, AwbwMapData, Pos, ValidatedMapDocument};
use awbw_replay::game_models::AwbwPlayer;
use awbw_replay::{AwbwReplay, game_models::AwbwBuilding};
use awvm::semantic::{Observation, ObservedTransition, PlayerId};
use bevy::asset::LoadState;
use bevy::ecs::system::SystemParam;
use bevy::image::ImageLoaderSettings;
use bevy::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::Arc;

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
    fn to_awbw_map(&self) -> AwbwMap {
        AwbwMap::try_from(&self.0).unwrap()
    }
}

/// Resource containing the raw replay data to parse and load
#[derive(Debug, Resource)]
pub struct ReplayToLoad(pub Vec<u8>);

/// A move planner board to open in play mode.
///
/// The replay has one game entry and no turns. `previewed_player` is the
/// player whose area-strike power the board shows, if there is one.
#[derive(Debug, Resource)]
pub struct MovePlannerToLoad {
    pub replay: AwbwReplay,
    pub previewed_player: Option<PlayerId>,
    /// How many powers each player's CO used before, which raises the cost
    /// of the next one. A player without an entry used none.
    pub power_uses: Vec<(PlayerId, u64)>,
}

/// Resource containing the loaded replay data
#[derive(Debug, Resource)]
pub struct LoadedReplay(pub crate::replay_archive::ReplayArchive);

/// Resource to mark that a new game should be started
#[derive(Debug, Resource)]
pub struct PendingGameStart(pub u32);

/// Resource containing a canonical map document supplied by the match server.
#[derive(Debug, Resource)]
pub struct PendingMatchMap {
    pub map: ValidatedMapDocument,
    /// The match's seats in seat order, whose armies the map's holdings are
    /// drawn in, as on a live board.
    pub players: Vec<LiveMatchPlayer>,
}

/// Set beside a [`PendingMatchMap`]: the board is drawn wholly in fog.
///
/// Somebody watching a fogged match holds no seat, so no tile is in their
/// sight and the host sends them no board but the map. The map's tiles are
/// drawn as fog draws them, and no unit as seen.
#[derive(Debug, Resource)]
pub struct MatchMapUnseen;

/// A map handed to the editor, before the assets it is drawn with are loaded.
#[derive(Debug, Resource)]
pub struct PendingEditorMap(pub awbrn_map::AwbwMap);

/// The same map, once loading has begun. The editor takes it from here.
#[derive(Debug, Resource)]
pub struct LoadedEditorMap(pub awbrn_map::AwbwMap);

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
#[derive(Debug, Resource)]
pub struct PendingLiveMatch {
    pub map: ValidatedMapDocument,
    pub players: Vec<LiveMatchPlayer>,
    pub observation: Observation,
    /// The board is the one already shown, sent again, as after a reconnect:
    /// the view stays where the player left it rather than opening afresh.
    pub keep_view: bool,
}

/// The live board being loaded is the one the player was already looking
/// at, so it keeps their view. Taken by the play mode as that board opens.
#[derive(Resource, Debug, Default, Clone)]
pub(crate) struct ReloadedLiveMatch {
    /// The board the mark is for, counted as [`BoardLoading`] counts them.
    /// Only that board takes it, so a mark made for a board sent again is
    /// never taken by the one opening as it is made.
    pub(crate) for_board: u32,
    /// Whose turn the live match was last seen on before the reload.
    pub(crate) turn_before: Option<PlayerId>,
    /// The day of that turn: the same seat on a later day is a turn of
    /// theirs that came round again while the board was away.
    pub(crate) day_before: Option<u64>,
    /// The board being replaced had the player's turn begun and not yet
    /// framed.
    pub(crate) turn_pending: bool,
    /// The player had taken the camera while another seat played (see
    /// [`crate::features::camera::CameraTaken`]).
    pub(crate) camera_taken: bool,
    /// The player had taken the camera as their turn came, which is then
    /// not framed.
    pub(crate) taken_as_turn_came: bool,
    /// The seat whose moves the player stopped following, for the rest of
    /// its turn.
    pub(crate) follow_stopped: Option<awvm::semantic::PlayerId>,
}

impl ReloadedLiveMatch {
    /// Take what the mark hands over to `board`, if it is that board's. It
    /// goes once nothing has marked another board since: a board sent again
    /// in the same frame, by a system the executor ran later but whose
    /// commands it applies first, keeps the mark it makes.
    pub(crate) fn take_for(
        mark: Option<&Self>,
        board: u32,
        commands: &mut Commands,
    ) -> Option<Self> {
        let mark = mark.filter(|mark| mark.for_board == board)?;
        commands.queue(move |world: &mut World| {
            if world
                .get_resource::<Self>()
                .is_some_and(|mark| mark.for_board == board)
            {
                world.remove_resource::<Self>();
            }
        });
        Some(mark.clone())
    }

    /// Mark the board that follows `board` as a reload of it. What a mark
    /// not yet taken holds goes on, to be added to as the board before is
    /// let go of.
    fn mark_after(world: &mut World, board: u32) {
        world.get_resource_or_init::<Self>().for_board = board.wrapping_add(1);
    }
}

/// Which board is the latest, counted as each starts loading, and whether
/// it is still loading: set as it starts, cleared as the game is entered.
#[derive(Resource, Debug, Default)]
pub(crate) struct BoardLoading {
    loading: bool,
    board: u32,
    /// The board the game was last entered on: the one on screen, while the
    /// latest may still be loading behind it.
    entered: u32,
}

impl BoardLoading {
    /// The latest board.
    pub(crate) fn board(&self) -> u32 {
        self.board
    }

    /// The board the game was last entered on.
    pub(crate) fn entered(&self) -> u32 {
        self.entered
    }

    pub(crate) fn begin(&mut self) {
        self.loading = true;
        self.board = self.board.wrapping_add(1);
    }

    pub(crate) fn finish(&mut self) {
        self.loading = false;
        self.entered = self.board;
    }
}

/// Whether a board is on its way: handed over and waiting to be noticed, or
/// loading.
#[derive(SystemParam)]
pub(crate) struct BoardLoad<'w> {
    loading: Option<Res<'w, BoardLoading>>,
    replay: Option<Res<'w, ReplayToLoad>>,
    planner: Option<Res<'w, MovePlannerToLoad>>,
    game_start: Option<Res<'w, PendingGameStart>>,
    match_map: Option<Res<'w, PendingMatchMap>>,
    live: Option<Res<'w, PendingLiveMatch>>,
    editor: Option<Res<'w, PendingEditorMap>>,
}

impl BoardLoad<'_> {
    pub(crate) fn is_pending(&self) -> bool {
        self.loading.as_ref().is_some_and(|loading| loading.loading) || self.is_handed_over()
    }

    /// A board has been handed over and not yet noticed.
    fn is_handed_over(&self) -> bool {
        self.replay.is_some()
            || self.planner.is_some()
            || self.game_start.is_some()
            || self.match_map.is_some()
            || self.live.is_some()
            || self.editor.is_some()
    }

    /// The board in place, or loading.
    pub(crate) fn board(&self) -> u32 {
        self.loading.as_deref().map_or(0, BoardLoading::board)
    }

    /// The board handed over is the live match still loading, sent again.
    fn is_load_again(&self) -> bool {
        (self.live.as_deref()).is_some_and(|live| is_load_again(live, self.loading.as_deref()))
    }

    /// The board a request made now is for: the one handed over when there
    /// is one, unless it is the latest loaded again, else the latest.
    pub(crate) fn board_asked_for(&self) -> u32 {
        if self.is_handed_over() && !self.is_load_again() {
            self.board().wrapping_add(1)
        } else {
            self.board()
        }
    }
}

/// Whether `live` is the match whose board is still loading, sent again as
/// after a reconnect: then it is that board, and its load starts over as the
/// same one rather than a new one.
fn is_load_again(live: &PendingLiveMatch, loading: Option<&BoardLoading>) -> bool {
    live.keep_view && loading.is_some_and(|loading| loading.loading)
}

fn board_in_place(mut loading: ResMut<BoardLoading>) {
    loading.finish();
}

#[derive(Resource)]
pub(crate) struct LiveMatchBootstrap {
    pub(crate) players: Vec<LiveMatchPlayer>,
    pub(crate) observation: Observation,
}

/// Typed server transitions waiting to enter the presentation command queue.
#[derive(Resource, Debug, Default)]
pub struct PendingLiveTransitions(pub VecDeque<ObservedTransition>);

impl PendingLiveTransitions {
    pub fn push(&mut self, transition: ObservedTransition) {
        self.0.push_back(transition);
    }
}

#[derive(Resource, Clone)]
pub(crate) struct MapPathResolver(pub(crate) Arc<dyn MapAssetPathResolver>);

#[derive(Resource, Clone)]
pub(crate) struct StaticPathResolver(pub(crate) Arc<dyn StaticAssetPathResolver>);

#[derive(Resource)]
pub(crate) struct MapAssetHandle(Handle<AwbwMapAsset>);

impl MapAssetHandle {
    pub(crate) fn id(&self) -> AssetId<AwbwMapAsset> {
        self.0.id()
    }

    #[cfg(test)]
    pub(crate) fn new(handle: Handle<AwbwMapAsset>) -> Self {
        Self(handle)
    }
}

#[derive(Resource)]
pub(crate) struct PendingLoadedMatchMap(AwbrnMap);

#[derive(Resource)]
struct PendingReplayLoadedEvent(ReplayLoaded);

#[derive(SystemParam)]
pub(crate) struct LoadingTransitions<'w> {
    app_state: ResMut<'w, NextState<AppState>>,
    game_mode_state: ResMut<'w, NextState<GameMode>>,
    loading_state: ResMut<'w, NextState<LoadingState>>,
    board_loading: Option<ResMut<'w, BoardLoading>>,
    jump: Option<ResMut<'w, crate::features::camera::JumpToReopen>>,
}

impl LoadingTransitions<'_> {
    /// The latest board, before this one begins.
    fn board(&self) -> u32 {
        self.board_loading.as_deref().map_or(0, BoardLoading::board)
    }

    fn begin_loading(&mut self, game_mode: GameMode) {
        if let Some(loading) = self.board_loading.as_deref_mut() {
            loading.begin();
        }
        // A jump is the board's: only the same match's, loaded again, keeps it.
        self.forget_jump();
        self.load_again(game_mode);
    }

    /// Drop the jump kept for the board being replaced.
    fn forget_jump(&mut self) {
        if let Some(jump) = self.jump.as_deref_mut() {
            *jump = default();
        }
    }

    /// Start the load over as the same board: what was asked for the board
    /// still loading, such as its opening, is this one's.
    fn load_again(&mut self, game_mode: GameMode) {
        self.game_mode_state.set(game_mode);
        self.app_state.set(AppState::Loading);
        self.loading_state.set(LoadingState::LoadingAssets);
    }
}

#[derive(SystemParam)]
pub(crate) struct ClientAssetLoader<'w> {
    map_resolver: Res<'w, MapPathResolver>,
    static_resolver: Res<'w, StaticPathResolver>,
    asset_server: Res<'w, AssetServer>,
}

#[derive(SystemParam)]
pub(crate) struct ReplayAssetInputs<'w> {
    maps: Res<'w, Assets<AwbwMapAsset>>,
    replay: Option<Res<'w, LoadedReplay>>,
    planner: Option<Res<'w, PlannerToOpen>>,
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

pub(crate) fn detect_replay_to_load(
    mut commands: Commands,
    replay_to_load: Res<ReplayToLoad>,
    mut transitions: LoadingTransitions,
    asset_loader: ClientAssetLoader,
) {
    commands.remove_resource::<ReplayToLoad>();

    let replay = match crate::replay_archive::ReplayArchive::parse(&replay_to_load.0) {
        Ok(replay) => replay,
        Err(e) => {
            error!("Failed to parse replay: {:?}", e);
            return;
        }
    };

    // A planner that never finished loading must not open over this board.
    commands.remove_resource::<PlannerToOpen>();
    begin_replay(&mut commands, replay, &mut transitions, &asset_loader);
}

pub(crate) fn detect_move_planner_to_load(
    mut commands: Commands,
    mut planner: ResMut<MovePlannerToLoad>,
    mut transitions: LoadingTransitions,
    asset_loader: ClientAssetLoader,
) {
    commands.remove_resource::<MovePlannerToLoad>();
    // The planner is a local game, not a replay, so a replay that was open
    // before must not give the board its buildings.
    commands.remove_resource::<LoadedReplay>();
    commands.remove_resource::<crate::modes::replay::presentation::ReplayTransitionSource>();
    let map_id = planner
        .replay
        .games
        .first()
        .map_or(162795, |game| game.maps_id.as_u32());
    commands.insert_resource(MapAssetHandle(asset_loader.load_map(map_id)));
    commands.insert_resource(PlannerToOpen {
        replay: AwbwReplay {
            games: std::mem::take(&mut planner.replay.games),
            turns: Vec::new(),
            turn_starts: Vec::new(),
        },
        previewed_player: planner.previewed_player.take(),
        power_uses: std::mem::take(&mut planner.power_uses),
    });
    transitions.begin_loading(GameMode::Game);
    info!("Started loading a move planner board");
}

fn begin_replay(
    commands: &mut Commands,
    replay: crate::replay_archive::ReplayArchive,
    transitions: &mut LoadingTransitions,
    asset_loader: &ClientAssetLoader,
) {
    match &replay {
        crate::replay_archive::ReplayArchive::Awbw(awbw) => {
            if let Some(replay_loaded) = replay_loaded_event(awbw) {
                commands.insert_resource(PendingReplayLoadedEvent(replay_loaded));
            }
            let map_id = awbw
                .games
                .first()
                .map_or(162795, |game| game.maps_id.as_u32());
            commands.insert_resource(MapAssetHandle(asset_loader.load_map(map_id)));
        }
        crate::replay_archive::ReplayArchive::Awbrn(native) => {
            let setup = match native.game_setup() {
                Ok(setup) => setup,
                Err(error) => {
                    error!("Failed to initialize AWBRN replay: {error}");
                    return;
                }
            };
            let authority = match awbrn_game::Authority::new(&setup) {
                Ok(authority) => authority,
                Err(error) => {
                    error!("Failed to initialize AWBRN replay: {error}");
                    return;
                }
            };
            // The page is told of a new archive, and whether it was played in
            // fog, however the archive was written. AWBW's game and map ids
            // and its roster have no native counterpart; the roster comes
            // with the board.
            commands.insert_resource(PendingReplayLoadedEvent(ReplayLoaded {
                game_id: 0,
                map_id: 0,
                day: 1,
                fog: setup.fog_enabled,
                team_game: setup.players.iter().any(|player| player.team.is_some()),
                players: Vec::new(),
            }));
            let map = setup.map.clone();
            commands.insert_resource(
                crate::modes::replay::presentation::ReplayTransitionSource::new(
                    crate::replay_archive::ReplayTimeline::Awbrn {
                        setup,
                        current: Box::new(authority),
                        checkpoints: Default::default(),
                    },
                ),
            );
            commands.insert_resource(PendingLoadedMatchMap(map));
            commands.remove_resource::<MapAssetHandle>();
        }
    }

    commands.insert_resource(LoadedReplay(replay));
    transitions.begin_loading(GameMode::Replay);
    info!("Started loading replay mode");
}

fn emit_pending_replay_loaded_event(
    mut commands: Commands,
    pending_event: Res<PendingReplayLoadedEvent>,
    sink: Option<Res<EventSink<ReplayLoaded>>>,
) {
    if let Some(sink) = sink {
        sink.emit(pending_event.0.clone());
    }
    commands.remove_resource::<PendingReplayLoadedEvent>();
}

pub(crate) fn detect_pending_game_start(
    mut commands: Commands,
    pending_game: Res<PendingGameStart>,
    mut transitions: LoadingTransitions,
    asset_loader: ClientAssetLoader,
) {
    let map_handle = asset_loader.load_map(pending_game.0);
    commands.insert_resource(MapAssetHandle(map_handle));
    commands.remove_resource::<PendingGameStart>();
    commands.remove_resource::<PlannerToOpen>();

    transitions.begin_loading(GameMode::Game);
    info!("Started game mode");
}

/// Set the engine to begin a match afresh, with nothing of the last one.
///
/// The board is built anew for each match, but what is drawn on it is read
/// from resources a board outlives: the owner each seat last saw on a fogged
/// property, the seats and the seat it is drawn for, their funds, its weather,
/// a reading of the past and the position it was waiting to show, the view.
/// Each is the last match's until the next sets its own, and a board that
/// sets none of them, such as the map of a fogged match somebody only
/// watches, would draw the last match's: its captures, its funds, its units
/// and its snow. Each plugin puts back what it owns of a match in
/// [`ForgetMatch`]. What the page was last told of the board is forgotten as
/// the game is left, a board sent again included. A board sent again for the
/// same match keeps the rest, as it keeps its view.
fn forget_previous_match(world: &mut World) {
    world.run_schedule(ForgetMatch);
}

/// Put the board away while the page for another match waits for its own.
///
/// That page's board comes once its connection sends it, and until then the
/// engine would go on drawing, and reporting, the last match: its units and
/// sight on the page's canvas, its funds and day on the page's cards. So the
/// game is left at once, as a load leaves it, and the last match is
/// forgotten; a board still loading for it, or queued to load, is dropped. A
/// connection that never sends a board leaves the engine with none.
pub fn leave_match_board(world: &mut World) {
    world.remove_resource::<PendingMatchMap>();
    world.remove_resource::<MatchMapUnseen>();
    world.remove_resource::<PendingLiveMatch>();
    world.remove_resource::<PendingLoadedMatchMap>();
    world.remove_resource::<LiveMatchBootstrap>();
    world.remove_resource::<PendingLiveTransitions>();
    // A reload hands the turn it showed to the board coming, which here is
    // another match's.
    world.remove_resource::<ReloadedLiveMatch>();
    forget_previous_match(world);
    // A board loaded to the frame before it is entered is set to complete
    // then, which would enter it after all: the step is called off, and it
    // waits where it was, with nothing left to load.
    if let Some(mut next) = world.get_resource_mut::<NextState<LoadingState>>() {
        next.reset();
    }
    let in_game = world
        .get_resource::<State<AppState>>()
        .is_some_and(|state| *state.get() == AppState::InGame);
    if in_game {
        world
            .resource_mut::<NextState<AppState>>()
            .set(AppState::Loading);
        world.run_schedule(StateTransition);
    }
}

pub(crate) fn detect_pending_match_map(
    mut commands: Commands,
    pending_map: Res<PendingMatchMap>,
    mut transitions: LoadingTransitions,
) {
    // The whole map, units too: the handover counts them, as an army the map
    // gives units and no property is still a seat's army. A board with no
    // observation behind it puts none of them on the board.
    let map = seated_map(pending_map.map.map(), seat_armies(&pending_map.players));
    let awbrn_map = AwbrnMap::from_map(&map);

    commands.queue(forget_previous_match);
    commands.insert_resource(PendingLoadedMatchMap(awbrn_map));
    commands.remove_resource::<MapAssetHandle>();
    commands.remove_resource::<PendingMatchMap>();
    commands.remove_resource::<PlannerToOpen>();
    transitions.begin_loading(GameMode::Game);
    info!("Started game mode from match map data");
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

pub(crate) fn detect_pending_live_match(
    mut commands: Commands,
    pending: Res<PendingLiveMatch>,
    viewpoint: Option<Res<awbrn_bevy::replay::ReplayViewpoint>>,
    mut transitions: LoadingTransitions,
) {
    // Draw the map as the engine set it up, with each seat's holdings in the
    // army its player picked, so fogged properties show the right colors.
    let map = seated_map(pending.map.map(), seat_armies(&pending.players));
    commands.insert_resource(PendingLoadedMatchMap(AwbrnMap::from_map(&map)));
    commands.remove_resource::<MapAssetHandle>();
    commands.insert_resource(LiveMatchBootstrap {
        players: pending.players.clone(),
        observation: pending.observation.clone(),
    });
    // The match sent again before its board is in place is that board, still
    // to open as it would have: on the army, at the page's opening. A reload
    // it was itself keeps its view as before.
    let again = is_load_again(&pending, transitions.board_loading.as_deref());
    if !pending.keep_view {
        commands.queue(forget_previous_match);
    }
    // The board keeps its view, and with it the whole map it showed, for the
    // same seat. The next seat of a hotseat takes the view but not the last
    // seat's jump: neither the whole map it opened nor where Back would take
    // it. The seat shown is still the last board's while the next loads.
    let same_seat = matches!(
        viewpoint.as_deref(),
        Some(awbrn_bevy::replay::ReplayViewpoint::Player(seat))
            if pending.observation.recipient.as_ref() == Some(seat)
    );
    if !again {
        if pending.keep_view {
            // What the play mode hands over as it lets go of the board is
            // added to it; a reload not yet opened keeps what it had.
            let board = transitions.board();
            commands.queue(move |world: &mut World| ReloadedLiveMatch::mark_after(world, board));
            if same_seat {
                commands.queue(crate::features::camera::keep_jump_for_reload);
            }
        } else {
            commands.remove_resource::<ReloadedLiveMatch>();
        }
    } else if !same_seat {
        // The board still loading was the same seat's, and kept its jump;
        // sent again for another seat, it opens without it.
        transitions.forget_jump();
    }
    commands.remove_resource::<PendingLiveMatch>();
    commands.remove_resource::<PlannerToOpen>();
    if again {
        transitions.load_again(GameMode::Game);
    } else {
        transitions.begin_loading(GameMode::Game);
    }
    info!("Started loading active match from typed observation");
}

/// Starts the editor on the map the browser handed over.
///
/// There is no map asset to fetch: the board arrived with the command.
pub(crate) fn detect_pending_editor_map(
    mut commands: Commands,
    pending: Res<PendingEditorMap>,
    mut transitions: LoadingTransitions,
) {
    // The previous board must not answer for this one while it loads.
    commands.remove_resource::<crate::modes::editor::EditorSession>();
    commands.remove_resource::<MapAssetHandle>();
    commands.insert_resource(LoadedEditorMap(pending.0.clone()));
    // A map being drawn has no weather: the last board's is not drawn on it.
    commands.insert_resource(crate::features::CurrentWeather::default());
    commands.remove_resource::<PendingEditorMap>();
    commands.remove_resource::<PlannerToOpen>();
    transitions.begin_loading(GameMode::Editor);
    info!("Started the map editor");
}

pub(crate) fn finish_editor_loading(
    loaded: Res<LoadedEditorMap>,
    mut game_map: ResMut<GameMap>,
    mut next_state: ResMut<NextState<LoadingState>>,
) {
    // The board is set here, as the other modes set theirs, so every system
    // that runs as loading completes reads this map.
    game_map.set(AwbrnMap::from_map(&loaded.0));
    next_state.set(LoadingState::Complete);
}

pub(crate) fn check_assets_loaded(
    mut commands: Commands,
    map_handle: Res<MapAssetHandle>,
    assets: ReplayAssetInputs,
    mut game_map: ResMut<GameMap>,
    mut next_state: ResMut<NextState<LoadingState>>,
) {
    let Some(awbw_map_asset) = assets.maps.get(&map_handle.0) else {
        return;
    };

    let mut awbw_map = awbw_map_asset.to_awbw_map();
    if let Some(replay) = assets.replay
        && let Some(awbw_replay) = replay.0.awbw()
        && let Some(first_game) = awbw_replay.games.first()
    {
        match awvm_awbw::RecordedAdapter::new(awbw_replay, &awbw_map_asset.0) {
            Ok(adapter) => {
                commands.insert_resource(
                    crate::modes::replay::presentation::ReplayTransitionSource::new(adapter),
                );
            }
            Err(error) => {
                error!("Failed to initialize typed replay transition source: {error}");
                // The adapter cannot recover on a later frame, and this system
                // reruns while MapAssetHandle exists. Drop the handle so the
                // failure is terminal instead of a per-frame retry and log.
                commands.remove_resource::<MapAssetHandle>();
                return;
            }
        }
        apply_replay_building_overrides(&mut awbw_map, &first_game.buildings);
    }
    if let Some(planner) = assets.planner
        && let Some(game) = planner.replay.games.first()
    {
        apply_replay_building_overrides(&mut awbw_map, &game.buildings);
    }
    let awbrn_map = AwbrnMap::from_map(&awbw_map);

    info!(
        "Map asset processed: {}x{}. Transitioning to Complete state.",
        awbrn_map.width(),
        awbrn_map.height()
    );

    game_map.set(awbrn_map);
    next_state.set(LoadingState::Complete);
}

pub(crate) fn finish_match_map_loading(
    mut commands: Commands,
    pending_map: Res<PendingLoadedMatchMap>,
    unseen: Option<Res<MatchMapUnseen>>,
    visibility: Option<ResMut<ViewerVisibility>>,
    mut game_map: ResMut<GameMap>,
    mut next_state: ResMut<NextState<LoadingState>>,
) {
    info!(
        "Match map data processed: {}x{}. Transitioning to Complete state.",
        pending_map.0.width(),
        pending_map.0.height()
    );

    // A board with no observation behind it is seen whole, unless it is the
    // board of a fogged match somebody watches: then nothing on it is seen.
    if let Some(mut visibility) = visibility {
        if unseen.is_some() {
            visibility.reset(true, pending_map.0.dimensions());
        } else {
            visibility.clear();
        }
    }
    game_map.set(pending_map.0.clone());
    commands.remove_resource::<PendingLoadedMatchMap>();
    commands.remove_resource::<MatchMapUnseen>();
    next_state.set(LoadingState::Complete);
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

pub(crate) fn transition_to_in_game(mut next_app_state: ResMut<NextState<AppState>>) {
    next_app_state.set(AppState::InGame);
}

/// Runs right after [`StateTransition`], to enter the game in the frame its
/// board is built.
#[derive(bevy::ecs::schedule::ScheduleLabel, Debug, Clone, PartialEq, Eq, Hash)]
struct EnterBuiltBoard;

/// The board is built as loading completes, tearing down the one before it,
/// and only the game draws it: left for the next frame, it would show one
/// frame of bare ground. So the game is entered in this frame.
///
/// The run is meant for [`AppState`], which [`transition_to_in_game`] has
/// just sent to [`AppState::InGame`], and for [`LoadingState`], which goes
/// with it. A transition runs every state's, though: any other state that
/// a system entering [`LoadingState::Complete`] set moves now as well, a
/// frame before it otherwise would.
fn enter_built_board(world: &mut World) {
    let built = world
        .get_resource::<State<LoadingState>>()
        .is_some_and(|state| *state.get() == LoadingState::Complete);
    if built {
        world.run_schedule(StateTransition);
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
                .add_systems(Update, report_failed_textures),
            TextureSource::Placeholder => app.add_systems(PreStartup, placeholder_textures),
        };
        app.add_plugins(crate::JsonAssetPlugin::<AwbwMapAsset>::new())
            .insert_resource(MapPathResolver(Arc::clone(&self.map_resolver)))
            .insert_resource(StaticPathResolver(Arc::clone(&self.static_asset_resolver)))
            .add_systems(Startup, setup_ui_atlas)
            .add_systems(
                OnEnter(LoadingState::LoadingAssets),
                retry_failed_ui_texture,
            )
            .add_systems(
                Update,
                (
                    check_assets_loaded.run_if(resource_exists::<MapAssetHandle>),
                    finish_match_map_loading.run_if(resource_exists::<PendingLoadedMatchMap>),
                    finish_editor_loading.run_if(resource_exists::<LoadedEditorMap>),
                )
                    .run_if(in_state(LoadingState::LoadingAssets)),
            )
            .add_systems(
                Update,
                (
                    detect_replay_to_load.run_if(resource_exists::<ReplayToLoad>),
                    detect_move_planner_to_load.run_if(resource_exists::<MovePlannerToLoad>),
                    detect_pending_game_start.run_if(resource_exists::<PendingGameStart>),
                    detect_pending_match_map.run_if(resource_exists::<PendingMatchMap>),
                    detect_pending_live_match.run_if(resource_exists::<PendingLiveMatch>),
                    detect_pending_editor_map.run_if(resource_exists::<PendingEditorMap>),
                    emit_pending_replay_loaded_event
                        .run_if(resource_exists::<PendingReplayLoadedEvent>),
                ),
            )
            .add_systems(OnEnter(LoadingState::Complete), transition_to_in_game)
            .init_resource::<BoardLoading>()
            .add_systems(OnEnter(AppState::InGame), board_in_place)
            .add_systems(EnterBuiltBoard, enter_built_board);
    }

    fn finish(&self, app: &mut App) {
        use bevy::ecs::schedule::ScheduleLabel;
        let mut order = app
            .world_mut()
            .resource_mut::<bevy::app::MainScheduleOrder>();
        // The states are run by the states plugin, which this one needs:
        // without it, a board would load and never be entered.
        let has_transitions = order.labels.contains(&StateTransition.intern());
        debug_assert!(
            has_transitions,
            "the loading plugin needs the states plugin's StateTransition"
        );
        if has_transitions {
            order.insert_after(StateTransition, EnterBuiltBoard);
        }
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
        app.world_mut()
            .resource_mut::<NextState<LoadingState>>()
            .set(LoadingState::LoadingAssets);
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

    fn loading_app() -> App {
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
        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: Vec::new(),
        });

        // Detect: the board is on its way until the game is entered.
        app.update();
        assert!(app.world().resource::<BoardLoading>().loading);
        // Load, complete, enter the game.
        for _ in 0..3 {
            app.update();
        }

        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert!(!app.world().resource::<BoardLoading>().loading);
        assert_eq!(
            hq_owners(&app),
            [hq(PlayerFaction::OrangeStar), hq(PlayerFaction::BlueMoon)]
        );
        assert!(!app.world().contains_resource::<PendingMatchMap>());
        assert!(!app.world().contains_resource::<PendingLoadedMatchMap>());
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
        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: [PlayerFaction::OrangeStar, PlayerFaction::BrownDesert]
                .iter()
                .enumerate()
                .map(|(seat, army)| LiveMatchPlayer {
                    player_id: seat as u32,
                    faction_id: army.id(),
                })
                .collect(),
        });
        app.insert_resource(MatchMapUnseen);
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
        app.insert_resource(PendingMatchMap {
            map: document,
            players,
        });
        app.insert_resource(MatchMapUnseen);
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
        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: Vec::new(),
        });
        app.insert_resource(MatchMapUnseen);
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
        assert!(!app.world().contains_resource::<MatchMapUnseen>());

        // The next match map, an open one, is seen whole again.
        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: Vec::new(),
        });
        for _ in 0..4 {
            app.update();
        }
        assert!(!app.world().resource::<ViewerVisibility>().fog_active());
    }

    /// A live match on [`two_hq_document`], Orange Star and Yellow Comet,
    /// seen by the first seat.
    pub(crate) fn live_match(keep_view: bool) -> PendingLiveMatch {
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
        PendingLiveMatch {
            map: document,
            players,
            observation,
            keep_view,
        }
    }

    fn live_loading_app() -> App {
        let mut app = loading_app();
        app.add_systems(
            OnEnter(LoadingState::Complete),
            crate::modes::play::initialize_live_semantic_world.run_if(in_state(GameMode::Game)),
        );
        app
    }

    #[test]
    fn a_live_board_sent_again_before_it_is_in_place_is_the_same_board() {
        let board = |app: &App| app.world().resource::<BoardLoading>().board;
        let board_asked_for = |app: &mut App| {
            app.world_mut()
                .run_system_cached(|load: BoardLoad| load.board_asked_for())
                .unwrap()
        };
        let mut app = live_loading_app();
        app.insert_resource(live_match(false));
        app.update();
        assert_eq!(board(&app), 1);

        // The connection drops and the page sends the match again, as the
        // board it already asked for, before that board is in place. An
        // opening asked for before the engine notices is that board's.
        app.insert_resource(live_match(true));
        assert_eq!(board_asked_for(&mut app), 1);
        app.update();
        assert_eq!(board(&app), 1);
        assert!(!app.world().contains_resource::<ReloadedLiveMatch>());
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(board(&app), 1);

        // Sent again once it is in place, it is a board of its own, which
        // keeps the view, and an opening asked for now is for it.
        app.insert_resource(live_match(true));
        assert_eq!(board_asked_for(&mut app), 2);
        app.update();
        assert_eq!(board(&app), 2);
        assert!(app.world().contains_resource::<ReloadedLiveMatch>());
    }

    #[test]
    fn a_live_match_draws_each_seats_army() {
        let mut app = live_loading_app();
        app.insert_resource(live_match(false));

        // Detect, load, complete, enter the game.
        for _ in 0..4 {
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
        assert!(!app.world().contains_resource::<PendingLiveMatch>());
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
        world.insert_resource(PendingReviewTransition(Some(ObservedTransition {
            post: observation,
            events: Vec::new(),
        })));
        let mut snow = crate::features::CurrentWeather::default();
        snow.set(awbrn_types::Weather::Snow);
        world.insert_resource(snow);
        assert!(world.contains_resource::<crate::features::player_roster::PlayerRosterConfig>());
    }

    /// A mark taken as the board opens, with a board sent again marked
    /// before the opening's commands are applied, is left to that board.
    #[test]
    fn a_mark_taken_as_the_next_is_made_is_left_to_the_next() {
        let mut world = World::new();
        world.init_resource::<ReloadedLiveMatch>();
        let mut queue = bevy::ecs::world::CommandQueue::default();
        let taken = {
            let mut commands = Commands::new(&mut queue, &world);
            ReloadedLiveMatch::take_for(world.get_resource(), 0, &mut commands)
        };
        assert!(taken.is_some());
        ReloadedLiveMatch::mark_after(&mut world, 0);
        queue.apply(&mut world);
        assert_eq!(
            world
                .get_resource::<ReloadedLiveMatch>()
                .map(|mark| mark.for_board),
            Some(1)
        );
    }

    /// A reload's mark not yet taken, as when the board it was for opened
    /// under review, keeps what the board before it handed over through a
    /// further reload.
    #[test]
    fn a_mark_not_yet_taken_keeps_what_it_holds_through_another_reload() {
        let mut app = live_loading_app();
        app.insert_resource(live_match(false));
        for _ in 0..4 {
            app.update();
        }
        app.insert_resource(live_match(true));
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        // The board let go of handed over the other seat's turn and a camera
        // the player had taken, and the board in place has not taken it.
        let rival = awbrn_game::semantic_player_id(1);
        let mut mark = app.world_mut().resource_mut::<ReloadedLiveMatch>();
        mark.turn_before = Some(rival.clone());
        mark.camera_taken = true;

        app.insert_resource(live_match(true));
        for _ in 0..4 {
            app.update();
        }
        let board = app.world().resource::<BoardLoading>().board;
        let mark = app.world().resource::<ReloadedLiveMatch>();
        assert_eq!(mark.for_board, board, "the mark is the latest board's");
        assert_eq!(mark.turn_before, Some(rival));
        assert!(mark.camera_taken);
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
        app.insert_resource(seat);
        for _ in 0..4 {
            app.update();
        }
        // The seat took the other HQ, saw it taken, and left in the middle of
        // reading an earlier moment.
        remember_a_seats_match(&mut app, observation);

        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: Vec::new(),
        });
        app.insert_resource(MatchMapUnseen);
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
        app.insert_resource(seat);
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        remember_a_seats_match(&mut app, observation);

        // The page for the next match claims the engine before its board comes.
        leave_match_board(app.world_mut());
        assert_eq!(states(&app).0, AppState::Loading, "left in the same call");
        assert_forgotten(app.world());

        // A connection that never sends a board leaves the engine with none.
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app).0, AppState::Loading);

        // The board that does come is entered as any other.
        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: Vec::new(),
        });
        app.insert_resource(MatchMapUnseen);
        for _ in 0..4 {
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
        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: Vec::new(),
        });
        app.insert_resource(MatchMapUnseen);
        app.update();
        app.update();
        let next = app.world().resource::<NextState<LoadingState>>();
        assert!(
            matches!(next, NextState::Pending(LoadingState::Complete)),
            "the board is set to be entered next frame: {next:?}"
        );

        leave_match_board(app.world_mut());
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app).0, AppState::Loading);

        // The board that does come is entered as any other.
        app.insert_resource(live_match(false));
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
    }

    #[test]
    fn another_matchs_board_opens_at_a_first_boards_view_and_a_board_sent_again_keeps_its_own() {
        use crate::core::view::ViewTransform;

        let zoomed_out = ViewTransform {
            center: Vec2::new(40.0, -24.0),
            scale: 0.75,
        };
        let mut app = live_loading_app();
        app.insert_resource(live_match(false));
        for _ in 0..4 {
            app.update();
        }
        *app.world_mut().resource_mut::<ViewTransform>() = zoomed_out;

        // The same match sent again, as after a reconnect, keeps the view.
        app.insert_resource(live_match(true));
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app), (AppState::InGame, GameMode::Game));
        assert_eq!(*app.world().resource::<ViewTransform>(), zoomed_out);

        // Another match's board, here a watched one's map, opens afresh.
        app.insert_resource(PendingMatchMap {
            map: two_hq_document(),
            players: Vec::new(),
        });
        app.insert_resource(MatchMapUnseen);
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
        app.insert_resource(live_match(false));
        for _ in 0..4 {
            app.update();
        }
        // Sent again as a reload, which hands its turn on to the board coming.
        app.insert_resource(live_match(true));
        app.update();
        assert!(app.world().resource::<BoardLoading>().loading);
        assert!(app.world().contains_resource::<ReloadedLiveMatch>());

        leave_match_board(app.world_mut());
        assert!(
            !app.world().contains_resource::<ReloadedLiveMatch>(),
            "the reload's turn is not handed to the next match's board"
        );
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(states(&app).0, AppState::Loading);
        assert!(!app.world().contains_resource::<LiveMatchBootstrap>());
        assert!(!app.world().contains_resource::<PendingLoadedMatchMap>());
    }

    #[test]
    fn a_live_board_sent_again_keeps_what_the_seat_saw() {
        use awbrn_bevy::replay::{ReplayPlayerRegistry, ReplayViewpoint};

        let mut app = live_loading_app();
        app.insert_resource(live_match(false));
        for _ in 0..4 {
            app.update();
        }
        app.insert_resource(live_match(true));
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
        app.insert_resource(PendingEditorMap(AwbwMap::new(
            Dimensions::new(4, 3),
            AwbwTerrain::Plain,
        )));

        for _ in 0..4 {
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
        app.insert_resource(PendingGameStart(7));

        app.update();
        app.update();

        assert_eq!(states(&app), (AppState::Loading, GameMode::Game));
        assert_eq!(
            *app.world().resource::<State<LoadingState>>().get(),
            LoadingState::LoadingAssets
        );
        let handle = app.world().resource::<MapAssetHandle>().id();
        let path = app.world().resource::<AssetServer>().get_path(handle);
        assert_eq!(path.unwrap().to_string(), "maps/7.json");
        assert!(!app.world().contains_resource::<PendingGameStart>());
    }
}
