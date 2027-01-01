use awbrn_client::features::event_bus::player_id_from_js;
use awbrn_client::modes::play::review::{ReviewStep, ask_review};
use awbrn_client::modes::replay::playback::ReplaySpeed;
use awbrn_client::textures::{TextureKey, TextureSource};
use awbrn_client::{
    AreaStrikePreview, AreaStrikesPreviewed, AttackPreviewChanged, AwbrnPlugin, BoardFailed,
    BoardMoment, BoardOpened, BoardView, DeleteUnitCommandRequested, DestinationRefused,
    EditorCommand, EditorStateChanged, EndTurnRequested, EventSink, LessonReport, LessonSetup,
    LiveFeed, LiveMatch, MapAssetPathResolver, MatchMap, MatchPlayers, MoveCommandRequested,
    MovePlannerToLoad, NewDay, PlannerAfterStrikes, PlannerEdit, PlannerLuck,
    PlannerSelectionChanged, PlayerRosterSnapshot, ProductionOptionsChanged, ReplayLoaded,
    ReplayPositionChanged, ReplayViewpointChanged, RequestedBoard, StaticAssetPathResolver,
    TileHoverChanged, TurnReadinessChanged, UnitActionsChanged, UnitInspectionChanged,
    UnloadCommandRequested,
    core::coords::LogicalPx,
    core::view::PointerInput,
    editor_document,
    features::{BoardCover, CameraCommand, ReducedMotion, input::PointerIsCoarse},
    visuals::animation::StillBoard,
};
use awbrn_map::editor::{Brush, PaletteGroup};
use awbrn_map::{AwbwMap, Dimensions, Pos, ValidatedMapDocument};
use awbrn_types::{AwbwTerrain, FactionCode, PlayerFaction};
use bevy::{
    app::PluginsState,
    input::{
        ButtonState,
        keyboard::{Key, KeyboardFocusLost, KeyboardInput, NativeKey},
        mouse::{MouseButtonInput, MouseScrollUnit, MouseWheel},
        touch::TouchPhase,
    },
    prelude::*,
    window::{RawHandleWrapper, WindowResolution, WindowWrapper},
};
use keyboard::BoardKey;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};
use tsify::Ts;
use wasm_bindgen::prelude::*;
use web_sys::OffscreenCanvas;

pub mod calculator;
mod keyboard;
pub mod move_planner;
mod offscreen_window_handle;

const AWBW_API_ASSET_SOURCE: &str = "awbw_api";
/// Where the default asset source reads, from the worker's URL.
const ASSET_ROOT: &str = "../../assets";

#[cfg(target_arch = "wasm32")]
use bevy::asset::io::{AssetSourceBuilder, wasm::HttpWasmAssetReader};

/// Declares every event the page is sent, once: the [`GameEvent`] union and
/// the sink that sends each, so an event cannot be declared and never sent.
macro_rules! game_events {
    ($($variant:ident($payload:ty)),* $(,)?) => {
        /// Discriminated union of all game events sent to JavaScript.
        #[derive(Debug, Serialize, tsify::Tsify)]
        #[serde(tag = "type")]
        pub enum GameEvent {
            $($variant($payload),)*
        }

        /// Sends every event the engine reports to `callback`.
        fn install_event_sinks(app: &mut App, callback: &Arc<WasmCallback>) {
            $({
                let callback = Arc::clone(callback);
                app.insert_resource(EventSink::<$payload>::new(move |payload| {
                    callback.call(GameEvent::$variant(payload));
                }));
            })*
        }
    };
}

game_events! {
    NewDay(NewDay),
    TileHoverChanged(TileHoverChanged),
    ProductionOptionsChanged(ProductionOptionsChanged),
    MoveCommandRequested(MoveCommandRequested),
    UnloadCommandRequested(UnloadCommandRequested),
    DeleteUnitCommandRequested(DeleteUnitCommandRequested),
    UnitActionsChanged(UnitActionsChanged),
    DestinationRefused(DestinationRefused),
    BoardMoment(BoardMoment),
    TurnReadinessChanged(TurnReadinessChanged),
    EndTurnRequested(EndTurnRequested),
    UnitInspectionChanged(UnitInspectionChanged),
    AttackPreviewChanged(AttackPreviewChanged),
    BoardOpened(BoardOpened),
    BoardFailed(BoardFailed),
    BoardView(BoardView),
    ReplayLoaded(ReplayLoaded),
    ReplayPositionChanged(ReplayPositionChanged),
    ReplayViewpointChanged(ReplayViewpointChanged),
    PlayerRosterUpdated(PlayerRosterSnapshot),
    AreaStrikesPreviewed(AreaStrikesPreviewed),
    PlannerSelectionChanged(PlannerSelectionChanged),
    EditorStateChanged(EditorStateChanged),
    LessonReport(LessonReport),
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "(event: GameEvent) => void")]
    pub type GameEventCallback;

    #[wasm_bindgen(typescript_type = "(message: string) => void")]
    pub type PanicCallback;
}

/// One cell of the editor's palette, as a picker draws it.
#[derive(Debug, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase")]
pub struct PaletteCell {
    /// What the cell paints.
    pub brush: Brush,
    pub name: String,
    pub group: PaletteGroup,
    /// Defense stars. Zero where the ground shelters nothing.
    pub defense: u8,
    /// The cell of the terrain sheet to draw, or none for a unit.
    #[tsify(optional)]
    pub sprite_index: Option<u32>,
}

/// Everything the editor can put on a board.
///
/// The names, the order and the defense come from the map crate; the sprite
/// index comes from the same atlas table the board itself draws through. A
/// palette can therefore not offer a brush the editor cannot paint, or draw a
/// tile as something other than what it becomes.
#[derive(Debug, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase")]
pub struct EditorPalette {
    pub terrain: Vec<PaletteCell>,
    pub units: Vec<PaletteCell>,
}

/// The palette, with the buildings and units of one army.
#[wasm_bindgen(js_name = editorPalette)]
pub fn editor_palette(faction_code: Option<String>) -> Result<Ts<EditorPalette>, JsError> {
    let owner = match faction_code {
        Some(code) => Some(
            FactionCode::parse(&code)
                .ok_or_else(|| JsError::new(&format!("Unknown faction code: {code}")))?
                .faction(),
        ),
        None => None,
    };

    let palette = EditorPalette {
        terrain: awbrn_map::editor::terrain_palette(owner)
            .into_iter()
            .map(palette_cell)
            .collect(),
        units: owner
            .map(|faction| {
                awbrn_map::editor::unit_palette(faction)
                    .into_iter()
                    .map(palette_cell)
                    .collect()
            })
            .unwrap_or_default(),
    };

    Ts::from_rust(&palette).map_err(|error| JsError::new(&error.to_string()))
}

fn palette_cell(entry: awbrn_map::editor::PaletteEntry) -> PaletteCell {
    PaletteCell {
        brush: entry.brush,
        name: entry.name.to_owned(),
        group: entry.group,
        defense: entry.defense,
        sprite_index: entry.sample.map(sample_sprite_index),
    }
}

/// The atlas cell a palette cell draws, as the board would draw the terrain.
fn sample_sprite_index(terrain: awbrn_types::AwbwTerrain) -> u32 {
    let drawn = awbrn_map::editor::sample_tile(terrain);
    u32::from(awbrn_content::spritesheet_index(awbrn_types::Weather::Clear, drawn).index())
}

/// Wrapper around a JS callback that is safe to send across threads.
struct WasmCallback(js_sys::Function);
unsafe impl Send for WasmCallback {}
unsafe impl Sync for WasmCallback {}

impl WasmCallback {
    fn call(&self, event: GameEvent) {
        let Ok(js_value) = serde_wasm_bindgen::to_value(&event) else {
            return;
        };
        self.send(&js_value);
    }

    fn send(&self, value: &JsValue) {
        let _ = self.0.call1(&JsValue::NULL, value);
    }
}

/// Tells `callback` what each panic says and where, as it happens: the error
/// JavaScript then catches says only "unreachable", and an engine that has
/// panicked should not be asked. Call it after Bevy sets its own hook, which
/// still writes the panic to the console.
fn report_panics(callback: WasmCallback) {
    let log = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        callback.send(&info.to_string().into());
        log(info);
    }));
}

#[derive(Resource, Copy, Clone, Debug, Deserialize, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase")]
pub struct CanvasDisplay {
    width: f32,
    height: f32,
    scale_factor: f32,
}

#[derive(Resource, Copy, Clone, Debug, Deserialize, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase")]
pub struct CanvasSize {
    width: f32,
    height: f32,
    scale_factor: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase")]
pub struct MouseButtonEvent {
    button: i16,
}

/// What the app does beyond running the game. Every field may be left out.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineOptions {
    /// Stream what to draw for a renderer outside Bevy: see
    /// `drain_draw_list`. Builds without the `draw-list` feature refuse it.
    #[tsify(optional)]
    draw_list: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase")]
pub struct GameAssetConfig {
    static_asset_urls: BTreeMap<TextureKey, String>,
}

struct WasmStaticAssetPathResolver {
    entries: BTreeMap<TextureKey, String>,
}

impl WasmStaticAssetPathResolver {
    fn new(entries: BTreeMap<TextureKey, String>) -> Self {
        Self { entries }
    }
}

impl StaticAssetPathResolver for WasmStaticAssetPathResolver {
    fn resolve_path(&self, key: TextureKey) -> String {
        self.entries
            .get(&key)
            .cloned()
            .unwrap_or_else(|| key.path().to_string())
    }
}

/// Only Bevy's renderer decodes PNGs; without it, blank sheets stand in.
const TEXTURE_SOURCE: TextureSource = if cfg!(feature = "bevy-render") {
    TextureSource::AssetServer
} else {
    TextureSource::Placeholder
};

fn awbrn_plugin(static_asset_urls: BTreeMap<TextureKey, String>) -> AwbrnPlugin {
    let resolver = WasmStaticAssetPathResolver::new(static_asset_urls);
    AwbrnPlugin::new(Arc::new(WasmMapAssetPathResolver))
        .with_static_asset_resolver(Arc::new(resolver))
        .with_texture_source(TEXTURE_SOURCE)
}

struct WasmMapAssetPathResolver;

impl MapAssetPathResolver for WasmMapAssetPathResolver {
    fn resolve_path(&self, map_id: u32) -> String {
        format!("{AWBW_API_ASSET_SOURCE}://api/awbw/map/{map_id}.json")
    }
}

#[cfg(target_arch = "wasm32")]
fn register_awbw_asset_source(app: &mut App) {
    app.register_asset_source(
        AWBW_API_ASSET_SOURCE,
        AssetSourceBuilder::new(|| Box::new(HttpWasmAssetReader::new("/")))
            .with_processed_reader(|| Box::new(HttpWasmAssetReader::new("/"))),
    );
}

#[cfg(not(target_arch = "wasm32"))]
fn register_awbw_asset_source(_app: &mut App) {}

#[wasm_bindgen]
pub struct BevyApp {
    app: App,
    /// The virtual clock's own limit on a step, while frames step by hand.
    real_max_delta: Option<std::time::Duration>,
}

/// The render settings of the board's cameras, and the sharp whole-map view
/// that draws the board through a second one.
#[cfg(feature = "bevy-render")]
fn add_board_rendering(app: &mut App) {
    use awbrn_client::sharp_view::{SharpViewCamera, SharpViewPlugin};
    app.register_required_components_with::<awbrn_client::BoardCamera, Msaa>(|| Msaa::Off)
        .register_required_components_with::<SharpViewCamera, Msaa>(|| Msaa::Off)
        .add_plugins(SharpViewPlugin);
}

impl BevyApp {
    /// Ask the engine for `board`, as the host's request `generation`, which
    /// every event of the board is told apart by (see [`BoardOpened`]).
    fn request_board(&mut self, board: RequestedBoard, generation: u32) {
        awbrn_client::request_board(self.app.world_mut(), board, generation);
    }
}

impl std::fmt::Debug for BevyApp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BevyApp").finish_non_exhaustive()
    }
}

/// A drain of the draw list, with its nodes left in wasm memory.
#[cfg(feature = "draw-list")]
#[derive(Debug, Serialize, tsify::Tsify)]
#[serde(rename_all = "camelCase")]
pub struct DrawListFrame<'a> {
    changes: &'a [awbrn_client::draw_list::DrawChange],
    changed_ptr: usize,
    changed_len: usize,
    nodes_ptr: usize,
    node_count: usize,
}

/// How a draw list node lies in wasm memory.
#[cfg(feature = "draw-list")]
#[derive(Debug, Serialize, tsify::Tsify)]
#[serde(transparent)]
pub struct DrawNodeLayout(awbrn_client::draw_list::NodeLayout);

/// How a draw list node lies in wasm memory: read once, before any drain.
#[cfg(feature = "draw-list")]
#[wasm_bindgen(js_name = drawNodeLayout)]
pub fn draw_node_layout() -> Result<Ts<DrawNodeLayout>, JsError> {
    let layout = DrawNodeLayout(awbrn_client::draw_list::DrawNode::layout());
    Ts::from_rust(&layout).map_err(|error| JsError::new(&error.to_string()))
}

#[cfg(feature = "draw-list")]
#[wasm_bindgen]
impl BevyApp {
    /// What to draw has changed since the last call: apply `changes`, then
    /// the `changedLen` u32 node ids at `changedPtr`, each read from the
    /// nodes at `nodesPtr` as `drawNodeLayout` says. The pointers hold until
    /// the next call into the app; view them through the current
    /// `memory.buffer`, as growth detaches an old one.
    #[wasm_bindgen]
    pub fn drain_draw_list(&mut self) -> Result<Ts<DrawListFrame<'static>>, JsError> {
        let world = self.app.world_mut();
        let Some(mut list) = world.get_resource_mut::<awbrn_client::draw_list::DrawList>() else {
            return Err(JsError::new(
                "No draw list: construct the app with `drawList: true`",
            ));
        };
        let frame = list.drain();
        let view = DrawListFrame {
            changes: frame.changes,
            changed_ptr: frame.changed.as_ptr() as usize,
            changed_len: frame.changed.len(),
            nodes_ptr: frame.nodes.as_ptr() as usize,
            node_count: frame.nodes.len(),
        };
        let js = Ts::from_rust(&view).map_err(|error| JsError::new(&error.to_string()))?;
        // Serializing copied the changes into JS, so nothing borrowed outlives the call.
        Ok(Ts::new_unchecked(js.js_value()))
    }
}

#[wasm_bindgen]
impl BevyApp {
    /// Bevy draws to `canvas` when the build has its renderer, which then
    /// needs one. Without a canvas, a renderer outside Bevy draws the board
    /// from the draw list that `options` asks for.
    #[wasm_bindgen(constructor)]
    pub fn new(
        canvas: Option<web_sys::OffscreenCanvas>,
        display: Ts<CanvasDisplay>,
        asset_config: Ts<GameAssetConfig>,
        options: Ts<EngineOptions>,
        event_callback: Option<GameEventCallback>,
        panic_callback: Option<PanicCallback>,
    ) -> Result<Self, JsError> {
        // JavaScript can hand over anything, so every value it passes is read
        // rather than assumed: a bad one is reported to the caller instead of
        // being thrown out of the argument list, which leaks what it took.
        let display = display.to_rust()?;
        let asset_config = asset_config.to_rust()?;
        let options = options.to_rust()?;
        if cfg!(feature = "bevy-render") && canvas.is_none() {
            return Err(JsError::new(
                "This build draws with Bevy's renderer, which needs a canvas",
            ));
        }
        if options.draw_list && !cfg!(feature = "draw-list") {
            return Err(JsError::new(
                "This build has no draw list: it lacks the draw-list feature",
            ));
        }
        let mut app = App::new();
        register_awbw_asset_source(&mut app);

        let mut resolution = WindowResolution::new(display.width as u32, display.height as u32);
        resolution.set_scale_factor_override(Some(display.scale_factor));

        app.add_plugins(
            DefaultPlugins
                .set(bevy::window::WindowPlugin {
                    primary_window: Some(Window {
                        resolution,
                        ..Default::default()
                    }),
                    exit_condition: bevy::window::ExitCondition::DontExit,
                    ..Default::default()
                })
                .set(ImagePlugin::default_nearest())
                .set(AssetPlugin {
                    file_path: String::from(ASSET_ROOT),
                    meta_check: bevy::asset::AssetMetaCheck::Never,
                    ..AssetPlugin::default()
                })
                // The URLs we reference are on the same origin: the worker's
                // resolveGameAssets makes the manifest's root-relative paths
                // absolute against its own origin.
                .set(bevy::asset::io::web::WebAssetPlugin {
                    silence_startup_warning: true,
                }),
        );
        if let Some(callback) = panic_callback {
            report_panics(WasmCallback(JsValue::from(callback).into()));
        }
        if canvas.is_some() {
            app.add_systems(PreStartup, setup_added_window);
        }
        #[cfg(feature = "bevy-render")]
        add_board_rendering(&mut app);

        app.add_plugins(awbrn_plugin(asset_config.static_asset_urls));
        #[cfg(feature = "draw-list")]
        if options.draw_list {
            app.add_plugins(awbrn_client::draw_list::DrawListPlugin);
        }

        if let Some(callback) = event_callback {
            let js_value: JsValue = callback.into();
            let callback = Arc::new(WasmCallback(js_value.into()));
            install_event_sinks(&mut app, &callback);
        }

        if let Some(canvas) = canvas {
            app.insert_non_send(canvas);
        }

        Ok(BevyApp {
            app,
            real_max_delta: None,
        })
    }

    /// Advance the game clock by `seconds` each update rather than by the
    /// time that passed, so frames step the same on every run. A step may be
    /// longer than the quarter second a frame of the real clock is held to,
    /// up to one second; longer or negative steps are refused. `None` goes back to the real clock from now.
    #[wasm_bindgen]
    pub fn set_frame_time(&mut self, seconds: Option<f64>) -> Result<(), JsError> {
        let step = seconds
            .map(|seconds| frame_step(seconds).map_err(|error| JsError::new(&error)))
            .transpose()?;
        set_frame_step(self.app.world_mut(), step, &mut self.real_max_delta);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn update(&mut self) {
        if self.app.plugins_state() != PluginsState::Cleaned {
            if self.app.plugins_state() == PluginsState::Ready {
                self.app.finish();
                self.app.cleanup();
            }
        } else {
            self.app.update();
        }
    }

    #[wasm_bindgen]
    pub fn resize(&mut self, size: Ts<CanvasSize>) -> Result<(), JsError> {
        let size = size.to_rust()?;
        let world = self.app.world_mut();
        let scale_factor = size.scale_factor;
        let (width, height) = (size.width as u32, size.height as u32);

        if let Some(canvas) = world.get_non_send_mut::<OffscreenCanvas>() {
            canvas.set_width(width);
            canvas.set_height(height);
        }

        // The Bevy adapter derives the client's viewport from this window.
        for mut window in world.query::<&mut Window>().iter_mut(world) {
            window
                .resolution
                .set_scale_factor_override(Some(scale_factor));
            window.resolution.set_physical_resolution(width, height);
        }

        Ok(())
    }

    #[wasm_bindgen]
    pub fn handle_key_down(&mut self, key: Ts<BoardKey>, repeat: bool) -> Result<(), JsError> {
        let key = key.to_rust()?;
        let Ok((window, _)) = self
            .app
            .world_mut()
            .query::<(Entity, &Window)>()
            .single(self.app.world_mut())
        else {
            warn!("No window found for key down event");
            return Ok(());
        };

        let event = KeyboardInput {
            key_code: key.into(),
            logical_key: Key::Unidentified(NativeKey::Unidentified),
            state: ButtonState::Pressed,
            text: None,
            repeat,
            window,
        };

        self.app.world_mut().write_message(event);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn handle_key_up(&mut self, key: Ts<BoardKey>, repeat: bool) -> Result<(), JsError> {
        let key = key.to_rust()?;
        let Ok((window, _)) = self
            .app
            .world_mut()
            .query::<(Entity, &Window)>()
            .single(self.app.world_mut())
        else {
            warn!("No window found for key up event");
            return Ok(());
        };

        let event: KeyboardInput = KeyboardInput {
            key_code: key.into(),
            logical_key: Key::Unidentified(NativeKey::Unidentified),
            state: ButtonState::Released,
            text: None,
            repeat,
            window,
        };

        self.app.world_mut().write_message(event);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn handle_mouse_move(&mut self, x: f32, y: f32) {
        let world = self.app.world_mut();
        // x and y are CSS / logical pixels (offsetX / offsetY from the DOM PointerEvent).
        let position = LogicalPx::new(x, y).to_vec2();
        let _ = world.write_message(PointerInput::Moved(position));
    }

    #[wasm_bindgen]
    pub fn handle_mouse_down(&mut self, event: Ts<MouseButtonEvent>) -> Result<(), JsError> {
        let event = event.to_rust()?;
        let world = self.app.world_mut();
        let Some(window) = primary_window_entity(world) else {
            return Ok(());
        };
        let _ = world.write_message(MouseButtonInput {
            button: mouse_button_from_web(event.button),
            state: ButtonState::Pressed,
            window,
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn handle_mouse_up(&mut self, event: Ts<MouseButtonEvent>) -> Result<(), JsError> {
        let event = event.to_rust()?;
        let world = self.app.world_mut();
        let Some(window) = primary_window_entity(world) else {
            return Ok(());
        };
        let _ = world.write_message(MouseButtonInput {
            button: mouse_button_from_web(event.button),
            state: ButtonState::Released,
            window,
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn handle_mouse_leave(&mut self) {
        let _ = self.app.world_mut().write_message(PointerInput::Left);
    }

    #[wasm_bindgen]
    pub fn handle_touch_start(&mut self, id: u32, x: f32, y: f32) {
        self.write_touch_input(id, TouchPhase::Started, x, y);
    }

    #[wasm_bindgen]
    pub fn handle_touch_move(&mut self, id: u32, x: f32, y: f32) {
        self.write_touch_input(id, TouchPhase::Moved, x, y);
    }

    #[wasm_bindgen]
    pub fn handle_touch_end(&mut self, id: u32, x: f32, y: f32) {
        self.write_touch_input(id, TouchPhase::Ended, x, y);
    }

    #[wasm_bindgen]
    pub fn handle_touch_cancel(&mut self, id: u32, x: f32, y: f32) {
        self.write_touch_input(id, TouchPhase::Canceled, x, y);
    }

    #[wasm_bindgen]
    pub fn handle_mouse_wheel(&mut self, x: f32, y: f32, line_units: bool) {
        let world = self.app.world_mut();
        let Some(window) = primary_window_entity(world) else {
            return;
        };

        let _ = world.write_message(MouseWheel {
            unit: if line_units {
                MouseScrollUnit::Line
            } else {
                MouseScrollUnit::Pixel
            },
            x,
            y,
            window,
            phase: TouchPhase::Moved,
        });
    }

    /// Step `steps` zoom stops in (positive) or out (negative), keeping the
    /// board under the anchor still.
    ///
    /// The stops are the scales that draw each map pixel on a whole number of
    /// device pixels, from the fit scale to the maximum that [`BoardView`]
    /// reports. The anchor is in canvas CSS pixels, and the middle of the
    /// canvas when either coordinate is absent or not a number.
    #[wasm_bindgen]
    pub fn zoom_step(&mut self, steps: i32, anchor_x: Option<f32>, anchor_y: Option<f32>) {
        self.app.world_mut().write_message(CameraCommand::ZoomStep {
            steps,
            anchor: anchor_x
                .zip(anchor_y)
                .filter(|(x, y)| x.is_finite() && y.is_finite())
                .map(|(x, y)| LogicalPx::new(x, y).to_vec2()),
        });
    }

    /// Show the whole map in the middle of the canvas. [`Self::restore_view`]
    /// goes back to the view this left.
    #[wasm_bindgen]
    pub fn fit_board(&mut self) {
        self.app.world_mut().write_message(CameraCommand::FitBoard);
    }

    /// Show the board at `scale`, landing before the next frame. The first
    /// time, as it opens, the view frames what the board opens on (the
    /// player's own army in a match, else the middle of the map); after
    /// that only the scale changes.
    #[wasm_bindgen]
    pub fn open_view(&mut self, scale: f32) {
        self.app
            .world_mut()
            .write_message(CameraCommand::OpenView { scale });
    }

    /// Go back to the view the last [`Self::fit_board`] left.
    #[wasm_bindgen]
    pub fn restore_view(&mut self) {
        self.app
            .world_mut()
            .write_message(CameraCommand::RestoreView);
    }

    /// Move the view to a tile at the same scale, sliding there.
    #[wasm_bindgen]
    pub fn center_on(&mut self, tile_x: u8, tile_y: u8) {
        self.app.world_mut().write_message(CameraCommand::CenterOn {
            tile: Pos::new(tile_x, tile_y),
            ease: true,
        });
    }

    /// Land every camera move at once rather than sliding, for a viewer who
    /// asked for less motion. This covers the board's own framing of a
    /// selection as well as [`Self::center_on`].
    #[wasm_bindgen]
    pub fn set_reduced_motion(&mut self, reduced: bool) {
        self.app.world_mut().insert_resource(ReducedMotion(reduced));
    }

    /// Hold the board still while nothing happens on it, or let its units,
    /// buildings and weather move again.
    #[wasm_bindgen]
    pub fn set_still_board(&mut self, still: bool) {
        self.app.world_mut().insert_resource(StillBoard(still));
    }

    /// Say the page's primary pointer is coarse, a finger, before it is
    /// used, so a board opens at a size a finger can work at and the first
    /// touch acts. A finger the page did not report is seen on its first
    /// touch instead.
    ///
    /// It is one-way: once coarse, the session stays a touch session, and a
    /// fine answer later changes nothing. So an iPad that reports a finger
    /// and then gets a trackpad stays a touch session: the tile cursor and
    /// the hover readout show the tile last tapped or clicked, not the one
    /// under the trackpad's pointer, and neither the route nor a drop's aim
    /// follows hover. A click still answers as a click: one press fires.
    #[wasm_bindgen]
    pub fn set_coarse_pointer(&mut self, coarse: bool) {
        if coarse {
            self.app
                .world_mut()
                .resource_mut::<PointerIsCoarse>()
                .set_if_neq(PointerIsCoarse(true));
        }
    }

    /// Say how much of the canvas's foot the page covers, in logical
    /// pixels, such as a phone's orders risen over the board. While it is
    /// more than nothing, the board frames the destination being ordered,
    /// and what it fires on, in the part left, and may rest that far past
    /// its bottom edge to do it. Nothing covered (0) lets it back.
    #[wasm_bindgen]
    pub fn set_board_cover(&mut self, bottom: f32) {
        let bottom = if bottom.is_finite() {
            bottom.max(0.0)
        } else {
            0.0
        };
        self.app
            .world_mut()
            .resource_mut::<BoardCover>()
            .set_if_neq(BoardCover { bottom });
    }

    fn write_touch_input(&mut self, id: u32, phase: TouchPhase, x: f32, y: f32) {
        let world = self.app.world_mut();
        let Some(window) = primary_window_entity(world) else {
            return;
        };
        // x and y are CSS / logical pixels (offsetX / offsetY from the DOM TouchEvent).
        let _ = world.write_message(TouchInput {
            phase,
            position: LogicalPx::new(x, y).to_vec2(),
            window,
            force: None,
            id: id as u64,
        });
    }

    #[wasm_bindgen]
    pub fn handle_canvas_blur(&mut self) {
        let _ = self.app.world_mut().write_message(KeyboardFocusLost);
    }

    /// Load a replay archive. An archive that cannot be read is refused,
    /// and the board on screen stays.
    #[wasm_bindgen]
    pub fn new_replay(&mut self, data: Vec<u8>, generation: u32) -> Result<(), JsError> {
        let board = RequestedBoard::replay(&data).map_err(|error| JsError::new(&error))?;
        self.request_board(board, generation);

        Ok(())
    }

    /// Open a move planner file as a local game with `setup`. The first
    /// player has the turn, and the board shows where the previewed player's
    /// super power would strike.
    #[wasm_bindgen]
    pub fn load_move_planner(
        &mut self,
        data: Vec<u8>,
        setup: Ts<move_planner::MovePlannerSetup>,
        generation: u32,
    ) -> Result<(), JsError> {
        let setup = setup.to_rust()?;
        let planner = move_planner::parse(&data)?;
        let replay = move_planner::planner_replay(&planner, &setup)?;
        let planner = MovePlannerToLoad {
            replay,
            previewed_player: setup.previewed_player_id.map(player_id_from_js),
            power_uses: setup
                .seats
                .iter()
                .map(|seat| (player_id_from_js(seat.player_id), seat.power_uses))
                .collect(),
        };
        self.request_board(RequestedBoard::Planner(planner), generation);

        Ok(())
    }

    /// Preview the super power strikes of `player_id` on the planner board,
    /// or no strikes.
    #[wasm_bindgen]
    pub fn planner_set_previewed_player(&mut self, player_id: Option<u32>) {
        self.app.world_mut().insert_resource(AreaStrikePreview {
            player: player_id.map(player_id_from_js),
        });
    }

    /// Give an order on the planner board for the army whose turn it is, in
    /// the shape of a match command. A refused order gives the board's
    /// selection back.
    #[wasm_bindgen]
    pub fn planner_order(&mut self, command: JsValue) -> Result<(), JsError> {
        let command = serde_wasm_bindgen::from_value::<awbrn_game::GameCommand>(command)
            .map_err(|error| JsError::new(&format!("Invalid planner order: {error}")))?;
        self.app
            .world_mut()
            .write_message(PlannerEdit::Order(command));
        Ok(())
    }

    /// Undo the last edit on the planner board.
    #[wasm_bindgen]
    pub fn planner_undo(&mut self) {
        self.app.world_mut().write_message(PlannerEdit::Undo);
    }

    /// Redo the last undone edit on the planner board.
    #[wasm_bindgen]
    pub fn planner_redo(&mut self) {
        self.app.world_mut().write_message(PlannerEdit::Redo);
    }

    /// Put the planner board back to the loaded file. Undo can reverse this.
    #[wasm_bindgen]
    pub fn planner_reset(&mut self) {
        self.app.world_mut().write_message(PlannerEdit::Reset);
    }

    /// Set the visible HP (1 to 10) of a unit on the planner board.
    #[wasm_bindgen]
    pub fn planner_set_hp(&mut self, unit_id: u32, hp: u8) {
        self.app.world_mut().write_message(PlannerEdit::SetHp {
            unit: awvm::semantic::UnitId::new(unit_id),
            hp,
        });
    }

    /// Remove a unit, and its cargo, from the planner board.
    #[wasm_bindgen]
    pub fn planner_delete_unit(&mut self, unit_id: u32) {
        self.app.world_mut().write_message(PlannerEdit::Delete {
            unit: awvm::semantic::UnitId::new(unit_id),
        });
    }

    /// Show each unit's HP after all planned strikes in place of its current
    /// HP, or show the current HP again.
    #[wasm_bindgen]
    pub fn planner_set_after_strikes(&mut self, on: bool) {
        self.app
            .world_mut()
            .insert_resource(PlannerAfterStrikes(on));
    }

    /// Set where each luck roll of a planner attack lands: "low", "average"
    /// or "high".
    #[wasm_bindgen]
    pub fn planner_set_luck(&mut self, luck: &str) -> Result<(), JsError> {
        let luck = match luck {
            "low" => PlannerLuck::Low,
            "average" => PlannerLuck::Average,
            "high" => PlannerLuck::High,
            _ => return Err(JsError::new(&format!("Unknown planner luck: {luck}"))),
        };
        self.app.world_mut().insert_resource(luck);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn preview_map(&mut self, map_id: u32, generation: u32) -> Result<(), JsError> {
        self.request_board(RequestedBoard::Preview(map_id), generation);

        Ok(())
    }

    /// Put the board away while a page for another match waits for its own:
    /// nothing of the last match is drawn or reported until the next loads.
    #[wasm_bindgen]
    pub fn leave_match_board(&mut self, generation: u32) {
        self.request_board(RequestedBoard::Leave, generation);
    }

    /// Load a match's map with no observation behind it, its holdings drawn
    /// in the armies `players` sat in, as a live board draws them. `unseen`
    /// draws it wholly in fog, as somebody watching a fogged match sees it:
    /// they hold no seat, so no tile is in their sight.
    #[wasm_bindgen]
    pub fn load_match_map(
        &mut self,
        map_data: JsValue,
        #[wasm_bindgen(unchecked_param_type = "MatchPlayers")] players: JsValue,
        unseen: bool,
        generation: u32,
    ) -> Result<(), JsError> {
        let map = serde_wasm_bindgen::from_value::<ValidatedMapDocument>(map_data)
            .map_err(|error| JsError::new(&format!("Invalid awbrn match map: {error}")))?;
        let MatchPlayers(players) = serde_wasm_bindgen::from_value(players)
            .map_err(|error| JsError::new(&format!("Invalid match players: {error}")))?;

        self.request_board(
            RequestedBoard::MatchMap(MatchMap {
                map,
                players,
                unseen,
            }),
            generation,
        );

        Ok(())
    }

    /// Opens a map for editing, from the document the catalog holds.
    ///
    /// This is what forking a map is: the board arrives as it stands, and every
    /// edit from here belongs to whoever is drawing.
    #[wasm_bindgen]
    pub fn open_editor(&mut self, map_data: JsValue, generation: u32) -> Result<(), JsError> {
        let map = serde_wasm_bindgen::from_value::<ValidatedMapDocument>(map_data)
            .map_err(|error| JsError::new(&format!("Invalid awbrn map: {error}")))?;

        self.request_board(RequestedBoard::Editor(map.into_map()), generation);
        Ok(())
    }

    /// Opens a new board of plain ground.
    #[wasm_bindgen]
    pub fn open_blank_editor(
        &mut self,
        width: u8,
        height: u8,
        generation: u32,
    ) -> Result<(), JsError> {
        if width == 0 || height == 0 {
            return Err(JsError::new("a board has at least one tile on each side"));
        }

        let map = AwbwMap::new(Dimensions::new(width, height), AwbwTerrain::Plain);
        self.request_board(RequestedBoard::Editor(map), generation);
        Ok(())
    }

    /// Asks the editor the host numbered `ticket` to do something. The board
    /// reports back what changed. A command for any board but the one asked
    /// for last is refused: that board is not coming, or is being put away.
    #[wasm_bindgen]
    pub fn editor_command(&mut self, command: JsValue, ticket: u32) -> Result<(), JsError> {
        let command = serde_wasm_bindgen::from_value::<EditorCommand>(command)
            .map_err(|error| JsError::new(&format!("Invalid editor command: {error}")))?;

        if !awbrn_client::send_editor_command(self.app.world_mut(), ticket, command) {
            return Err(JsError::new("the editor is not open"));
        }

        Ok(())
    }

    /// The map document as the editor the host numbered `ticket` now stands,
    /// ready to be saved.
    ///
    /// The player count is read off the board rather than asked for, because
    /// the number of armies a map seats is a fact about the map.
    #[wasm_bindgen]
    pub fn editor_document(
        &mut self,
        name: String,
        author: String,
        ticket: u32,
    ) -> Result<JsValue, JsError> {
        let Some(document) = editor_document(self.app.world_mut(), name, author, ticket) else {
            return Err(JsError::new("the editor is not open"));
        };

        serde_wasm_bindgen::to_value(&document)
            .map_err(|error| JsError::new(&format!("Could not read the map: {error}")))
    }

    /// Load a live match from its map, seats and the viewer's observation,
    /// which shows the match after `index` of its actions. The moves sent for
    /// `match_id` and that viewer after `index` are played on it as it opens
    /// (see [`Self::apply_live_transition`]). `keep_view` is for the board
    /// already shown, sent again as after a reconnect: the view stays as the
    /// player left it.
    #[wasm_bindgen]
    #[allow(clippy::too_many_arguments)]
    pub fn load_live_match(
        &mut self,
        map_data: JsValue,
        #[wasm_bindgen(unchecked_param_type = "MatchPlayers")] players: JsValue,
        observation: JsValue,
        match_id: String,
        index: u32,
        keep_view: bool,
        generation: u32,
    ) -> Result<(), JsError> {
        let map = serde_wasm_bindgen::from_value::<ValidatedMapDocument>(map_data)
            .map_err(|error| JsError::new(&format!("Invalid awbrn live match map: {error}")))?;
        let MatchPlayers(players) = serde_wasm_bindgen::from_value(players)
            .map_err(|error| JsError::new(&format!("Invalid match players: {error}")))?;
        let observation =
            serde_wasm_bindgen::from_value::<awvm::semantic::Observation>(observation)
                .map_err(|error| JsError::new(&format!("Invalid live observation: {error}")))?;

        // The moves held up to `index` are in this position already, and go
        // as it is asked for.
        let live = LiveMatch {
            map,
            players,
            observation,
            match_id,
            index,
            keep_view,
        };
        self.request_board(live.into(), generation);

        Ok(())
    }

    /// Hold the action of `match_id` numbered `index`, as the viewer its
    /// board names was shown it, for the live board of that match and viewer.
    /// It is played on that board once the board stands at the action before
    /// it, and on no other board: whenever it was sent, it lands once and in
    /// order (see [`LiveFeed`]).
    #[wasm_bindgen]
    pub fn apply_live_transition(
        &mut self,
        match_id: &str,
        index: u32,
        transition: JsValue,
    ) -> Result<(), JsError> {
        let transition =
            serde_wasm_bindgen::from_value::<awvm::semantic::ObservedTransition>(transition)
                .map_err(|error| JsError::new(&format!("Invalid live transition: {error}")))?;
        self.app
            .world_mut()
            .resource_mut::<LiveFeed>()
            .offer(match_id, index, transition);

        Ok(())
    }

    /// Open a lesson on a position the page writes. A setup that makes no
    /// position is refused, and the board on screen stays.
    #[wasm_bindgen]
    pub fn load_lesson(
        &mut self,
        #[wasm_bindgen(unchecked_param_type = "LessonSetup")] setup: JsValue,
        generation: u32,
    ) -> Result<(), JsError> {
        let setup = serde_wasm_bindgen::from_value::<LessonSetup>(setup)
            .map_err(|error| JsError::new(&format!("Invalid lesson: {error}")))?;
        awbrn_client::open_lesson(self.app.world_mut(), setup, generation)
            .map_err(|error| JsError::new(&format!("Invalid lesson: {error}")))
    }

    /// Put the lesson back as it stood after `position` orders.
    #[wasm_bindgen]
    pub fn return_lesson(&mut self, position: usize, generation: u32) -> Result<(), JsError> {
        awbrn_client::return_lesson(self.app.world_mut(), position, generation)
            .map_err(|error| JsError::new(&error))
    }

    /// Give the player's order on the lesson's board, in the shape of a match
    /// command. A refused order gives the board's selection back.
    #[wasm_bindgen]
    pub fn lesson_order(&mut self, command: JsValue) -> Result<(), JsError> {
        let command = serde_wasm_bindgen::from_value::<awbrn_game::GameCommand>(command)
            .map_err(|error| JsError::new(&format!("Invalid lesson order: {error}")))?;
        awbrn_client::order_lesson(self.app.world_mut(), &command)
            .map_err(|error| JsError::new(&error))
    }

    /// Play an order for the enemy once the board has rested.
    #[wasm_bindgen]
    pub fn lesson_play(&mut self, order: JsValue) -> Result<(), JsError> {
        let order = serde_wasm_bindgen::from_value::<awbrn_game::GameCommand>(order)
            .map_err(|error| JsError::new(&format!("Invalid lesson order: {error}")))?;
        awbrn_client::play_lesson(self.app.world_mut(), order).map_err(|error| JsError::new(&error))
    }

    /// Have the Easy CPU play a turn for the enemy.
    #[wasm_bindgen]
    pub fn lesson_play_cpu(&mut self) -> Result<(), JsError> {
        awbrn_client::play_lesson_cpu(self.app.world_mut()).map_err(|error| JsError::new(&error))
    }

    #[wasm_bindgen]
    pub fn set_player_display_faction(
        &mut self,
        player_id: u32,
        faction_id: Option<u8>,
    ) -> Result<(), JsError> {
        let faction = faction_id
            .map(|id| {
                PlayerFaction::from_id(id)
                    .ok_or_else(|| JsError::new(&format!("Invalid faction id: {id}")))
            })
            .transpose()?;

        self.app.world_mut().write_message(
            awbrn_client::features::player_display::SetPlayerDisplayFaction {
                player_id: player_id_from_js(player_id),
                faction,
            },
        );

        Ok(())
    }

    /// Whether the page was last told the orders are open.
    #[wasm_bindgen]
    pub fn unit_actions_open(&self) -> bool {
        awbrn_client::modes::play::unit_actions_open(self.app.world())
    }

    /// Send the order at this index on the menu the engine last offered.
    #[wasm_bindgen]
    pub fn choose_unit_action(&mut self, index: usize) {
        self.app
            .world_mut()
            .write_message(awbrn_client::modes::play::UnitActionChosen { index });
    }

    /// Hold the aim of the unit in hand on the target on this tile, or fire on
    /// it.
    #[wasm_bindgen]
    pub fn name_target(&mut self, tile_x: u8, tile_y: u8, fires: bool) {
        self.app
            .world_mut()
            .write_message(awbrn_client::modes::play::TargetNamed {
                target: Pos::new(tile_x, tile_y),
                fires,
            });
    }

    /// Let go of the destination menu: a step back, or out of it altogether.
    #[wasm_bindgen]
    pub fn dismiss_unit_action(
        &mut self,
        #[wasm_bindgen(unchecked_param_type = "Dismissal")] how: JsValue,
    ) -> Result<(), JsError> {
        let how = serde_wasm_bindgen::from_value(how)
            .map_err(|error| JsError::new(&format!("Invalid dismissal: {error}")))?;
        self.app
            .world_mut()
            .write_message(awbrn_client::modes::play::UnitActionDismissed(how));
        Ok(())
    }

    /// Say which order the menu's caret is on, or `None` when it is on none.
    /// A caret on an Unload row lights where that cargo may land.
    #[wasm_bindgen]
    pub fn highlight_unit_action(&mut self, index: Option<usize>) {
        self.app
            .world_mut()
            .write_message(awbrn_client::modes::play::UnitActionHighlighted { index });
    }

    /// Put the board back after the server refused the command that was sent.
    #[wasm_bindgen]
    pub fn reject_pending_command(&mut self) {
        self.app
            .world_mut()
            .write_message(awbrn_client::modes::play::PendingCommandRejected);
    }

    /// Read an earlier moment of the live board the host numbered `ticket`
    /// instead of playing on it.
    ///
    /// The board stops taking orders and the live match waits at the edge.
    /// Nothing is shown until a position arrives through
    /// [`Self::review_show`], because only the host can say what an earlier
    /// board looked like to this viewer. The steps of a reading are taken in
    /// the order sent, and a step for any board but the one asked for last is
    /// refused, so the host knows nothing of it is coming.
    #[wasm_bindgen]
    pub fn review_enter(&mut self, ticket: u32) -> Result<(), JsError> {
        review_taken(ask_review(self.app.world_mut(), ticket, ReviewStep::Enter))
    }

    /// Show a position the host answered a review request with, on the board
    /// the host numbered `ticket`, while it is being read.
    ///
    /// Only the newest is shown. A viewer holding a step key down asks faster
    /// than the host answers, and every answer is a whole board. `x` and `y`
    /// are the tile the camera goes to, for a line picked in the log.
    #[wasm_bindgen]
    pub fn review_show(
        &mut self,
        ticket: u32,
        transition: JsValue,
        x: Option<u8>,
        y: Option<u8>,
    ) -> Result<(), JsError> {
        let transition =
            serde_wasm_bindgen::from_value::<awvm::semantic::ObservedTransition>(transition)
                .map_err(|error| JsError::new(&format!("Invalid review state: {error}")))?;
        review_taken(ask_review(
            self.app.world_mut(),
            ticket,
            ReviewStep::Show(
                Box::new(transition),
                x.zip(y).map(|(x, y)| awbrn_map::Pos::new(x, y)),
            ),
        ))
    }

    /// Come back to the match as it stands on the board the host numbered
    /// `ticket`: the moves made while it was read are on it at once.
    #[wasm_bindgen]
    pub fn review_exit(&mut self, ticket: u32) -> Result<(), JsError> {
        review_taken(ask_review(self.app.world_mut(), ticket, ReviewStep::Exit))
    }

    /// [`ReviewStep::Land`] on the board the host numbered `ticket`.
    #[wasm_bindgen]
    pub fn review_land(&mut self, ticket: u32, transition: JsValue) -> Result<(), JsError> {
        let transition =
            serde_wasm_bindgen::from_value::<awvm::semantic::ObservedTransition>(transition)
                .map_err(|error| JsError::new(&format!("Invalid review state: {error}")))?;
        review_taken(ask_review(
            self.app.world_mut(),
            ticket,
            ReviewStep::Land(Box::new(transition)),
        ))
    }

    /// Where the live board stands, for a tool that drives the page: being
    /// read or not, the action the live board in play stands at, and the
    /// moves held for each match and viewer.
    #[wasm_bindgen(unchecked_return_type = "LiveFeedReport")]
    pub fn live_feed_report(&mut self) -> Result<JsValue, JsError> {
        serde_wasm_bindgen::to_value(&awbrn_client::LiveFeedReport::read(self.app.world()))
            .map_err(|error| JsError::new(&format!("Could not read the live feed: {error}")))
    }

    /// Step through the loaded archive by actions.
    #[wasm_bindgen]
    pub fn replay_step(&mut self, delta: i32) {
        self.navigate_replay(awbrn_client::modes::replay::timeline::ReplayTarget::Action(
            delta,
        ));
    }

    /// Step through the loaded archive by whole turns.
    #[wasm_bindgen]
    pub fn replay_step_turn(&mut self, delta: i32) {
        self.navigate_replay(awbrn_client::modes::replay::timeline::ReplayTarget::Turn(
            delta,
        ));
    }

    /// Start or stop the loaded archive playing itself.
    #[wasm_bindgen]
    pub fn replay_set_playing(&mut self, playing: bool) {
        awbrn_client::modes::replay::playback::set_replay_playing(self.app.world_mut(), playing);
    }

    /// Set how fast the archive's moves go: 1, 2 or 4 times a unit's own
    /// pace. Any other number is refused.
    #[wasm_bindgen]
    pub fn replay_set_speed(
        &mut self,
        #[wasm_bindgen(unchecked_param_type = "ReplaySpeed")] speed: JsValue,
    ) -> Result<(), JsError> {
        let speed: ReplaySpeed = serde_wasm_bindgen::from_value(speed)
            .map_err(|error| JsError::new(&format!("Invalid replay speed: {error}")))?;
        awbrn_client::modes::replay::playback::set_replay_speed(self.app.world_mut(), speed);
        Ok(())
    }

    /// Watch the archive through one seat's eyes, or through none.
    ///
    /// `player_id` is the seat, and `follows_active_player` puts the view on
    /// whoever holds the turn instead of holding it to a seat. A finished match
    /// is the one time every seat can be looked through, which is what makes a
    /// fogged game worth reading again.
    #[wasm_bindgen]
    pub fn set_replay_viewpoint(&mut self, player_id: Option<u32>, follows_active_player: bool) {
        awbrn_client::modes::replay::controls::set_replay_viewpoint(
            self.app.world_mut(),
            player_id.map(player_id_from_js),
            follows_active_player,
        );
    }

    /// Stand at one boundary of the loaded archive.
    #[wasm_bindgen]
    pub fn replay_seek(&mut self, index: u32) {
        self.navigate_replay(awbrn_client::modes::replay::timeline::ReplayTarget::Boundary(index));
    }

    /// Stand at one boundary of the loaded archive without watching the
    /// action that reaches it, which is how a dragged scrubber moves.
    ///
    /// The jump waits for the next frame rather than running one of its own.
    /// A drag sends many between two frames, and the frame shows the newest.
    #[wasm_bindgen]
    pub fn replay_jump(&mut self, index: u32) {
        self.app
            .world_mut()
            .write_message(awbrn_client::modes::replay::timeline::ReplayNavigate {
                target: awbrn_client::modes::replay::timeline::ReplayTarget::Jump(index),
            });
    }

    /// Stand at the end of the loaded archive.
    #[wasm_bindgen]
    pub fn replay_seek_end(&mut self) {
        self.navigate_replay(awbrn_client::modes::replay::timeline::ReplayTarget::End);
    }

    fn navigate_replay(&mut self, target: awbrn_client::modes::replay::timeline::ReplayTarget) {
        self.app
            .world_mut()
            .write_message(awbrn_client::modes::replay::timeline::ReplayNavigate { target });
        self.app.update();
    }
}

/// A review step taken, or the error that tells the host it was refused: it
/// was for a board other than the one asked for last, and will not be shown.
fn review_taken(taken: bool) -> Result<(), JsError> {
    if taken {
        Ok(())
    } else {
        Err(JsError::new(
            "The review step was for a board no longer asked for",
        ))
    }
}

fn primary_window_entity(world: &mut World) -> Option<Entity> {
    let mut query = world.query_filtered::<Entity, With<Window>>();
    let Ok(window) = query.single(world) else {
        warn!("No window found for input event");
        return None;
    };

    Some(window)
}

fn mouse_button_from_web(button: i16) -> MouseButton {
    match button {
        0 => MouseButton::Left,
        1 => MouseButton::Middle,
        2 => MouseButton::Right,
        3 => MouseButton::Back,
        4 => MouseButton::Forward,
        value if value >= 0 => MouseButton::Other(value as u16),
        value => {
            warn!("Ignoring unexpected negative mouse button value {value}, mapping to Left");
            MouseButton::Left
        }
    }
}

#[wasm_bindgen]
extern "C" {
    // Use `js_namespace` here to bind `console.log(..)` instead of just
    // `log(..)`
    #[wasm_bindgen(js_namespace = console)]
    pub(crate) fn log(s: &str);
}

/// The longest step [`BevyApp::set_frame_time`] takes. Each update runs the
/// fixed schedule once per fixed timestep in the step, so a long one would
/// stall the frame, and a vast one would overflow the clock.
const MAX_FRAME_STEP: std::time::Duration = std::time::Duration::from_secs(1);

/// Reads a frame step in seconds, from zero to [`MAX_FRAME_STEP`].
fn frame_step(seconds: f64) -> Result<std::time::Duration, String> {
    let step = std::time::Duration::try_from_secs_f64(seconds)
        .map_err(|error| format!("Bad frame time {seconds}: {error}"))?;
    if step > MAX_FRAME_STEP {
        return Err(format!(
            "Frame time {seconds} is over the {} second limit",
            MAX_FRAME_STEP.as_secs_f64()
        ));
    }
    Ok(step)
}

/// Steps the clock by `step` each update, or by the real clock for `None`.
/// `real_max_delta` keeps the virtual clock's limit on a step while it is
/// raised to let a long step through.
fn set_frame_step(
    world: &mut World,
    step: Option<std::time::Duration>,
    real_max_delta: &mut Option<std::time::Duration>,
) {
    let strategy = match step {
        Some(step) => {
            if let Some(mut virtual_time) = world.get_resource_mut::<Time<Virtual>>() {
                let limit = *real_max_delta.get_or_insert(virtual_time.max_delta());
                virtual_time.set_max_delta(limit.max(step));
            }
            bevy::time::TimeUpdateStrategy::ManualDuration(step)
        }
        None => {
            if let Some(limit) = real_max_delta.take()
                && let Some(mut virtual_time) = world.get_resource_mut::<Time<Virtual>>()
            {
                virtual_time.set_max_delta(limit);
            }
            // Manual steps move the real clock along their own timeline,
            // which can run ahead of the wall clock. Restart it from now, or
            // every frame until the wall clock catches up is zero long.
            if let Some(mut real_time) = world.get_resource_mut::<Time<Real>>() {
                real_time.update_with_instant(bevy::platform::time::Instant::now());
            }
            bevy::time::TimeUpdateStrategy::Automatic
        }
    };
    world.insert_resource(strategy);
}

fn setup_added_window(
    mut commands: Commands,
    canvas: NonSendMut<OffscreenCanvas>,
    mut new_windows: Query<Entity, Added<Window>>,
) {
    // This system should only be called once at startup and there should only
    // be one window that's been added.
    let Some(entity) = new_windows.iter_mut().next() else {
        return;
    };

    let handle = offscreen_window_handle::OffscreenWindowHandle::new(&canvas);

    let handle = RawHandleWrapper::new(&WindowWrapper::new(handle))
        .expect("to create offscreen raw handle wrapper. If this fails, multiple threads are trying to access the same canvas!");

    commands.entity(entity).insert(handle);
}

#[cfg(all(test, feature = "draw-list", not(feature = "bevy-render")))]
mod renderless_tests {
    use super::*;
    use awbrn_client::core::AppState;
    use awbrn_client::draw_list::{DrawChange, DrawFlags, DrawList, DrawListPlugin, TextureFilter};
    use awbrn_types::{Unit, VisualHp};

    #[test]
    fn a_renderless_board_loads_and_draws_every_sheet_by_key() {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            ImagePlugin::default(),
            bevy::image::TextureAtlasPlugin,
            bevy::state::app::StatesPlugin,
            bevy::input::InputPlugin,
            bevy::window::WindowPlugin {
                primary_window: None,
                exit_condition: bevy::window::ExitCondition::DontExit,
                ..default()
            },
            TransformPlugin,
            bevy::camera::visibility::VisibilityPlugin,
            bevy::mesh::MeshPlugin,
            awbrn_plugin(BTreeMap::new()),
            DrawListPlugin,
        ));
        app.finish();
        app.cleanup();
        awbrn_client::request_board(
            app.world_mut(),
            RequestedBoard::Editor(AwbwMap::new(Dimensions::new(3, 3), AwbwTerrain::Plain)),
            1,
        );
        let in_game =
            |app: &App| *app.world().resource::<State<AppState>>().get() == AppState::InGame;
        for _ in 0..10 {
            app.update();
        }
        assert!(in_game(&app));

        let mut queue = app
            .world_mut()
            .resource_mut::<awbrn_client::EditorCommandQueue>();
        queue.push(EditorCommand::SetBrush {
            brush: Brush::Unit {
                unit: Unit::Tank,
                faction: FactionCode::new(PlayerFaction::OrangeStar),
                // Damaged, so a health digit shows from the UI sheet.
                hp: VisualHp::new(5),
            },
        });
        queue.push(EditorCommand::Paint {
            position: awbrn_map::Tile::new(1, 1),
        });
        // A frame to apply the edit, one to draw what it spawned.
        for _ in 0..2 {
            app.update();
        }

        let mut list = app.world_mut().resource_mut::<DrawList>();
        let frame = list.drain();
        let mut keys: Vec<_> = (frame.changes.iter())
            .filter_map(|change| match change {
                DrawChange::TextureKey { id, key, filter } => {
                    let shown = frame.upserts().any(|(_, node)| {
                        node.texture == *id && node.flags.contains(DrawFlags::VISIBLE)
                    });
                    Some((*key, *filter, shown))
                }
                _ => None,
            })
            .collect();
        keys.sort_by_key(|&(key, ..)| key);
        assert_eq!(
            keys,
            [
                (TextureKey::Tiles, TextureFilter::Nearest, true),
                (TextureKey::Units, TextureFilter::Nearest, true),
                (TextureKey::Ui, TextureFilter::Nearest, true),
            ]
        );
    }
}

#[cfg(test)]
mod frame_step_tests {
    use super::*;
    use std::time::Duration;

    fn app() -> App {
        let mut app = App::new();
        app.add_plugins(bevy::time::TimePlugin);
        app.update();
        app
    }

    fn virtual_delta(app: &App) -> Duration {
        app.world().resource::<Time<Virtual>>().delta()
    }

    #[test]
    fn a_long_step_is_not_cut_to_the_real_limit() {
        let mut app = app();
        let mut limit = None;
        set_frame_step(app.world_mut(), Some(Duration::from_secs(1)), &mut limit);
        app.update();
        assert_eq!(virtual_delta(&app), Duration::from_secs(1));

        set_frame_step(app.world_mut(), None, &mut limit);
        let max_delta = app.world().resource::<Time<Virtual>>().max_delta();
        assert_eq!(max_delta, Duration::from_millis(250));
    }

    #[test]
    fn a_frame_step_is_from_zero_to_a_second() {
        assert_eq!(frame_step(0.0), Ok(Duration::ZERO));
        assert_eq!(frame_step(1.0), Ok(MAX_FRAME_STEP));
        for bad in [1.001, 3600.0, 1e19, -0.5, f64::NAN, f64::INFINITY] {
            assert!(frame_step(bad).is_err(), "{bad} was taken");
        }
    }

    #[test]
    fn the_real_clock_resumes_from_now() {
        let mut app = app();
        let mut limit = None;
        // A few seconds ahead of the wall clock.
        set_frame_step(app.world_mut(), Some(MAX_FRAME_STEP), &mut limit);
        for _ in 0..3 {
            app.update();
        }
        set_frame_step(app.world_mut(), None, &mut limit);
        std::thread::sleep(Duration::from_millis(5));
        app.update();
        assert!(virtual_delta(&app) > Duration::ZERO);
    }
}
