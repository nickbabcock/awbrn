//! What Bevy draws, per scene, as text, which later refactors must leave
//! byte-identical.
//!
//! Terrain prints a line per map row: its frames on the sheet grid, a tile
//! apart from `at`. Fog prints a row of `#` (shaded) and `.` (clear), a tile
//! down and 0.001 nearer per row from `at`, repeats as `xN`. A tile that
//! breaks its row's pattern prints in full, with `_` in its place.

#[path = "scene_baseline/draw_list.rs"]
mod draw_list;

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use awbrn_bevy::MapPosition;
use awbrn_bevy::replay::ReplayState;
use awbrn_bevy::world::{
    CarriedBy, CurrentWeather, GameMap, TerrainTile, Unit, UnitId, ViewerVisibility,
};
use awbrn_client::core::coords::tile_center_world_position;
use awbrn_client::core::view::{PointerInput, ViewTransform, Viewport};
use awbrn_client::core::{AppState, DrawLayer, GameMode};
use awbrn_client::features::event_bus::Dismissal;
use awbrn_client::features::input::{
    BoardPoint, KeyboardCursor, PointerGesture, PointerGestureKind, PointerIsCoarse, TileCursor,
};
use awbrn_client::features::whole_map::WholeMapOutline;
use awbrn_client::features::{CameraCommand, ReducedMotion};
use awbrn_client::modes::editor::EditorTile;
use awbrn_client::modes::planner::{
    AreaStrikeBadge, AreaStrikeHighlight, AreaStrikeOutline, AreaStrikeShade,
};
use awbrn_client::modes::play::inspect::{
    InspectionFireOutline, InspectionReach, InspectionVisionOutline,
};
use awbrn_client::modes::play::{
    AttackTargetReticle, BuildableSiteHighlight, DestinationGhost, DropAimGhost,
    MoveRangeHighlight, ProposedPathArrow, RefusalMark, UnitActionDismissed,
};
use awbrn_client::modes::replay::controls::set_replay_viewpoint;
use awbrn_client::modes::replay::presentation::{ReplayAdvanceLock, ReplayTransitionFailed};
use awbrn_client::modes::replay::timeline::{ReplayNavigate, ReplayTarget};
use awbrn_client::textures::{KeyedTextures, TextureSource};
use awbrn_client::visuals::animation::StillBoard;
use awbrn_client::visuals::board_frame::BoardFrame;
use awbrn_client::visuals::effects::{BoardEffect, HeldHealth};
use awbrn_client::visuals::fog_overlay::{FOG_TINT, FogOverlayTile};
use awbrn_client::visuals::map::MapBackdrop;
use awbrn_client::visuals::units::{HealthDigit, StatusCorner};
use awbrn_client::{self as ev, EventSink};
use awbrn_client::{
    AwbrnPlugin, BoardRequest, EditorCommand, EditorCommandQueue, LiveMatch, LiveMatchPlayer,
    MapAssetPathResolver, MovePlannerToLoad, PlannerAfterStrikes, PlannerEdit, RequestedBoard,
};
use awbrn_map::editor::{Brush, ResizeAnchor, Symmetry};
use awbrn_map::{AwbrnMapDocument, AwbrnMapMetadata, AwbwMap, AwbwMapData, Pos, Tile};
use awbrn_types::{AwbwTerrain, FactionCode, PlayerFaction, PropertyKind, VisualHp};
use awbw_replay::AwbwGamePlayerId;
use awbw_replay::game_models::CoPower;
use awbw_replay::move_planner::{MovePlanner, PlannerSeat, PlannerSetup};
use awbw_types::{AwbwCoId, AwbwMapId};
use bevy::app::MainScheduleOrder;
use bevy::ecs::change_detection::Tick;
use bevy::ecs::schedule::ScheduleLabel;
use bevy::image::ImageSampler;
use bevy::prelude::*;
use bevy::sprite::Anchor;
use bevy::time::TimeUpdateStrategy;

const FRAME: Duration = Duration::from_millis(16);

fn assets_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets")
}

struct FixtureMaps;

impl MapAssetPathResolver for FixtureMaps {
    fn resolve_path(&self, map_id: u32) -> String {
        format!("maps/{map_id}.json")
    }
}

fn scene_app() -> App {
    let mut app = App::new();
    app.add_plugins((
        MinimalPlugins,
        AssetPlugin {
            file_path: assets_root().to_string_lossy().into_owned(),
            ..default()
        },
        bevy::image::ImagePlugin::default(),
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
        // The visibility pass reads mesh assets, even with no meshes.
        bevy::mesh::MeshPlugin,
        // Blank sheets, so a checkout with generated textures draws the same
        // as one without.
        AwbrnPlugin::new(Arc::new(FixtureMaps)).with_texture_source(TextureSource::Placeholder),
    ));
    draw_list::add_model(&mut app);
    // Some board answers are only worked out for a page that listens, so
    // every event the web client hears is heard here too.
    macro_rules! sinks {
        ($($payload:ty),* $(,)?) => {
            $(app.insert_resource(EventSink::<$payload>::new(|_| {}));)*
        };
    }
    sinks!(
        ev::NewDay,
        ev::TileHoverChanged,
        ev::ProductionOptionsChanged,
        ev::MoveCommandRequested,
        ev::UnloadCommandRequested,
        ev::DeleteUnitCommandRequested,
        ev::UnitActionsChanged,
        ev::DestinationRefused,
        ev::TurnReadinessChanged,
        ev::EndTurnRequested,
        ev::UnitInspectionChanged,
        ev::AttackPreviewChanged,
        ev::BoardView,
        ev::ReplayLoaded,
        ev::ReplayPositionChanged,
        ev::ReplayViewpointChanged,
        ev::PlayerRosterSnapshot,
        ev::AreaStrikesPreviewed,
        ev::PlannerSelectionChanged,
        ev::EditorStateChanged,
    );
    app.finish();
    app.cleanup();
    hold_sprites_after_their_update(&mut app);
    shuffle_schedules(&mut app);
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO))
        .insert_resource(ReducedMotion(true))
        .insert_resource(Viewport::from_physical(1280, 720, 1.0));
    app
}

/// The seed, if any, that every scene's schedules are shuffled by (see
/// [`scenes_draw_the_same_in_any_order_their_edges_allow`]).
const SHUFFLE_SEED: &str = "AWBRN_SCHEDULE_SHUFFLE_SEED";

/// Sort each schedule's systems by `SHUFFLE_SEED`, within the order their
/// edges set, rather than in the one order Bevy settles on.
fn shuffle_schedules(app: &mut App) {
    let Some(seed) = std::env::var_os(SHUFFLE_SEED) else {
        return;
    };
    let seed: u64 = seed
        .to_str()
        .and_then(|seed| seed.parse().ok())
        .unwrap_or_else(|| panic!("{SHUFFLE_SEED} is not a number: {seed:?}"));
    for (_, schedule) in app.world_mut().resource_mut::<Schedules>().iter_mut() {
        let mut settings = schedule.get_build_settings();
        settings.shuffle_seed = Some(seed);
        schedule.set_build_settings(settings);
    }
}

/// Two systems that touch the same data and have no order between them may
/// run either way (see `tests/schedule_ambiguity.rs`), and so may two whose
/// conflict passes through commands, which Bevy cannot see. Every scene
/// here, the draw list's fixture among them, is drawn again with the
/// schedules shuffled by a few seeds, and must come out the same: a scene
/// that changes needs an edge it does not have.
#[test]
fn scenes_draw_the_same_in_any_order_their_edges_allow() {
    // A run that rewrites the baselines would race the shuffled runs
    // reading them, so it leaves them be.
    // Insta writes snapshots in place under each of these.
    let rewriting = std::env::var_os("AWBRN_UPDATE_FIXTURES").is_some()
        || std::env::var_os("INSTA_FORCE_UPDATE").is_some()
        || std::env::var("INSTA_UPDATE")
            .is_ok_and(|update| matches!(update.as_str(), "always" | "1" | "force" | "unseen"));
    if std::env::var_os(SHUFFLE_SEED).is_some() || rewriting {
        return;
    }
    let this = "scenes_draw_the_same_in_any_order_their_edges_allow";
    for seed in [1, 2, 3] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--skip", this])
            .env(SHUFFLE_SEED, seed.to_string())
            // A scene that changes fails here, and writes nothing over its
            // baseline.
            .env("INSTA_UPDATE", "no")
            .env_remove("INSTA_FORCE_PASS")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "the scenes drew differently with {SHUFFLE_SEED}={seed}:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// Runs right after [`SpriteUpdate`], noting when the frame's sprites were
/// settled.
///
/// [`SpriteUpdate`]: awbrn_client::core::SpriteUpdate
#[derive(ScheduleLabel, Debug, Clone, PartialEq, Eq, Hash)]
struct SpritesSettled;

/// When this frame's sprites were settled.
#[derive(Resource, Default)]
struct SettledAt(Option<Tick>);

/// Fail any frame that spawns or changes a sprite, or its anchor, after
/// [`SpriteUpdate`]: Bevy's renderer makes the sprite's material anew from
/// both, and would draw it a frame after the draw list does.
///
/// [`SpriteUpdate`]: awbrn_client::core::SpriteUpdate
fn hold_sprites_after_their_update(app: &mut App) {
    app.init_resource::<SettledAt>()
        .add_systems(SpritesSettled, |world: &mut World| {
            let at = world.change_tick();
            world.resource_mut::<SettledAt>().0 = Some(at);
        })
        .add_systems(Last, |world: &mut World| {
            let Some(at) = world.resource_mut::<SettledAt>().0.take() else {
                return;
            };
            let now = world.change_tick();
            let late: Vec<Entity> = world
                .query::<(Entity, Ref<Sprite>, Option<Ref<Anchor>>)>()
                .iter(world)
                .filter(|(_, sprite, anchor)| {
                    sprite.last_changed().is_newer_than(at, now)
                        || anchor
                            .as_ref()
                            .is_some_and(|anchor| anchor.last_changed().is_newer_than(at, now))
                })
                .map(|(entity, ..)| entity)
                .collect();
            let late: Vec<String> = late.into_iter().map(|e| path(world, e)).collect();
            assert!(
                late.is_empty(),
                "sprites spawned or changed, or their anchors, after SpriteUpdate: {late:?}"
            );
        });
    let mut order = app.world_mut().resource_mut::<MainScheduleOrder>();
    order.insert_before(PostUpdate, SpritesSettled);
}

/// Loading waits on the map asset, so it is pumped with the clock stopped:
/// however many frames it takes, the board starts at time zero.
fn load(app: &mut App) {
    update_until_in_game(app);
    app.update();
    app.insert_resource(TimeUpdateStrategy::ManualDuration(FRAME));
}

/// Updates until the frame that first shows the board.
fn update_until_in_game(app: &mut App) {
    for _ in 0..5000 {
        app.update();
        let in_game = app
            .world()
            .get_resource::<State<AppState>>()
            .is_some_and(|state| *state.get() == AppState::InGame);
        if in_game {
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    panic!("the board never finished loading");
}

fn frames(app: &mut App, count: usize) {
    for _ in 0..count {
        app.update();
    }
}

fn hover(app: &mut App, tile: Option<Pos>) {
    app.world_mut().resource_mut::<KeyboardCursor>().0 = tile;
    app.update();
}

fn tap(app: &mut App, tile: Pos) {
    let board = BoardPoint::tile_center(tile, app.world().resource::<GameMap>());
    app.world_mut().write_message(PointerGesture {
        kind: PointerGestureKind::Tap,
        delta: Vec2::ZERO,
        board: Some(board),
        coarse: false,
    });
    app.update();
}

/// `value` to the nearest `step`, as short text.
///
/// Libm differs by an ulp or two between platforms, so a value that close to
/// halfway between two steps would read differently on another machine. The
/// scene must be moved off it rather than snapshotted.
fn round_to(value: f32, step: f64) -> String {
    let scaled = f64::from(value) / step;
    let ulp = f64::from(f32::from_bits(value.abs().to_bits() + 1) - value.abs());
    let from_halfway = ((scaled - scaled.floor()) - 0.5).abs() * step;
    assert!(
        from_halfway > 4.0 * ulp,
        "{value} sits on a rounding boundary at {step}"
    );
    let decimals = (-step.log10()).round().max(0.0) as usize;
    decimal(scaled.round() * step, decimals)
}

/// `value` to `decimals` places, without trailing zeros.
fn decimal(value: f64, decimals: usize) -> String {
    let text = format!("{value:.decimals$}");
    let text = if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.')
    } else {
        &text
    };
    match text {
        "-0" => "0".to_string(),
        text => text.to_string(),
    }
}

fn round(value: f32) -> String {
    round_to(value, 1e-4)
}

/// A board coordinate as printed, so rows sort by what the snapshot shows.
fn fixed(value: f32) -> f64 {
    round_to(value, 1e-3).parse().unwrap()
}

fn vec2(value: Vec2) -> String {
    format!("({},{})", round(value.x), round(value.y))
}

fn color(value: Color) -> String {
    let c = value.to_srgba();
    let channels = [c.red, c.green, c.blue, c.alpha].map(round);
    if channels == ["1"; 4] {
        return "white".to_string();
    }
    format!("rgba({})", channels.join(","))
}

/// Translation, rotation and scale. Rotation and scale come out of
/// trigonometry, so they are read more coarsely.
fn transform(global: &GlobalTransform) -> String {
    let (scale, rotation, translation) = global.to_scale_rotation_translation();
    // Board coordinates run to hundreds, where an f32 ulp is near 1e-4.
    let mut out = format!(
        "at=({},{},{})",
        round_to(translation.x, 1e-3),
        round_to(translation.y, 1e-3),
        round(translation.z)
    );
    // A half turn reads the same either way round.
    let degrees = |radians: f32| match radians.to_degrees() {
        d if d <= -179.995 => d + 360.0,
        d => d,
    };
    let (z, y, x) = rotation.to_euler(EulerRot::ZYX);
    let rotation = [x, y, z].map(|angle| round_to(degrees(angle), 1e-2));
    if rotation != ["0"; 3] {
        let _ = write!(out, " rot=({})", rotation.join(","));
    }
    let scale = [scale.x, scale.y, scale.z].map(|axis| round_to(axis, 1e-3));
    if scale != ["1"; 3] {
        let _ = write!(out, " scale=({})", scale.join(","));
    }
    out
}

fn shown(world: &World, entity: Entity) -> &'static str {
    match world.get::<InheritedVisibility>(entity) {
        Some(visible) if visible.get() => "shown",
        Some(_) => "hidden",
        None => "visibility?",
    }
}

/// An image by its key's path or the path it was asked for, or by its
/// pixels and how they are sampled when it was made in memory.
fn image_name(world: &World, image: &Handle<Image>) -> String {
    if *image == Handle::default() {
        return "blank".to_string();
    }
    if let Some(key) = world.resource::<KeyedTextures>().key(image.id()) {
        return key.path().to_string();
    }
    if let Some(path) = world.resource::<AssetServer>().get_path(image.id()) {
        return path.to_string();
    }
    let Some(image) = world.resource::<Assets<Image>>().get(image) else {
        return "unknown-image".to_string();
    };
    let sampler = match &image.sampler {
        ImageSampler::Default => "default".to_string(),
        ImageSampler::Descriptor(d) => format!(
            "{:?}/{:?}/{:?}/{:?},{:?}",
            d.mag_filter, d.min_filter, d.mipmap_filter, d.address_mode_u, d.address_mode_v
        ),
    };
    let size = image.size();
    let data = image.data.as_deref().unwrap_or_default();
    format!(
        "texture:{}x{}:{:?}:{sampler}:{:016x}",
        size.x,
        size.y,
        image.texture_descriptor.format,
        fnv1a(data)
    )
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// An atlas frame by its index and the rect the layout gives it.
fn frame_name(world: &World, image: &str, atlas: &TextureAtlas) -> String {
    let index = atlas.index;
    let name = match image {
        "textures/ui.png" => awbrn_content::UiFrame::ALL
            .get(index)
            .map_or(":?".to_string(), |frame| format!(":{}", frame.name())),
        _ => String::new(),
    };
    let layouts = world.resource::<Assets<TextureAtlasLayout>>();
    let rect = match layouts.get(&atlas.layout).map(|l| l.textures.get(index)) {
        Some(Some(r)) => format!("[{},{},{},{}]", r.min.x, r.min.y, r.width(), r.height()),
        Some(None) => "[out of layout]".to_string(),
        None => "[no layout]".to_string(),
    };
    format!("#{index}{name}{rect}")
}

/// What an entity is, by the marker that names it, with its tile and unit.
fn label(world: &World, entity: Entity) -> String {
    let e = world.entity(entity);
    let tile = e
        .get::<MapPosition>()
        .map(|p| format!(" @{},{}", p.position().x, p.position().y))
        .unwrap_or_default();
    if e.contains::<WholeMapOutline>() {
        return "WholeMapOutline".to_string();
    }
    if let Some(id) = e.get::<UnitId>() {
        return format!("Unit u{}{tile}", id.0);
    }
    if e.contains::<Unit>() {
        return format!("Unit{tile}");
    }
    if e.contains::<TerrainTile>() {
        return format!("Terrain{tile}");
    }
    if e.contains::<HealthDigit>() {
        return "Health".to_string();
    }
    if e.contains::<StatusCorner>() {
        return "StatusCorner".to_string();
    }
    if let Some(shade) = e.get::<AreaStrikeShade>() {
        return format!("AreaStrikeShade hits={}", shade.hits);
    }
    if let Some(badge) = e.get::<AreaStrikeBadge>() {
        return format!("AreaStrikeBadge {}", badge.number);
    }
    let markers: [(bool, &str); 17] = [
        (e.contains::<BoardEffect>(), "BoardEffect"),
        (e.contains::<FogOverlayTile>(), "Fog"),
        (e.contains::<TileCursor>(), "TileCursor"),
        (e.contains::<MapBackdrop>(), "MapBackdrop"),
        (e.contains::<BoardFrame>(), "BoardFrame"),
        (e.contains::<MoveRangeHighlight>(), "MoveRangeHighlight"),
        (e.contains::<RefusalMark>(), "RefusalMark"),
        (e.contains::<AttackTargetReticle>(), "AttackTargetReticle"),
        (e.contains::<ProposedPathArrow>(), "ProposedPathArrow"),
        (e.contains::<DestinationGhost>(), "DestinationGhost"),
        (e.contains::<DropAimGhost>(), "DropAimGhost"),
        (
            e.contains::<BuildableSiteHighlight>(),
            "BuildableSiteHighlight",
        ),
        (
            e.contains::<InspectionFireOutline>(),
            "InspectionFireOutline",
        ),
        (
            e.contains::<InspectionVisionOutline>(),
            "InspectionVisionOutline",
        ),
        (e.contains::<InspectionReach>(), "InspectionReach"),
        (e.contains::<AreaStrikeOutline>(), "AreaStrikeOutline"),
        (e.contains::<AreaStrikeHighlight>(), "AreaStrikeHighlight"),
    ];
    let name = markers
        .iter()
        .find_map(|(has, name)| has.then_some(*name))
        .unwrap_or("Sprite");
    format!("{name}{tile}")
}

/// The label of an entity and of every ancestor, outermost first.
fn path(world: &World, entity: Entity) -> String {
    let own = label(world, entity);
    match world.get::<ChildOf>(entity) {
        Some(parent) => format!("{} > {own}", path(world, parent.parent())),
        None => own,
    }
}

fn sprite_line(world: &World, entity: Entity, sprite: &Sprite) -> String {
    let image = image_name(world, &sprite.image);
    let mut line = match &sprite.texture_atlas {
        Some(atlas) => format!("{image}{}", frame_name(world, &image, atlas)),
        None => image,
    };
    let _ = write!(line, " {}", color(sprite.color));
    if sprite.flip_x {
        line.push_str(" flip_x");
    }
    if sprite.flip_y {
        line.push_str(" flip_y");
    }
    if let Some(size) = sprite.custom_size {
        // Read like board coordinates, as the backdrop spans the board.
        let size = [size.x, size.y].map(|axis| round_to(axis, 1e-3));
        let _ = write!(line, " size=({})", size.join(","));
    }
    if let Some(rect) = sprite.rect {
        let _ = write!(line, " rect={}..{}", vec2(rect.min), vec2(rect.max));
    }
    if sprite.image_mode != default() {
        let _ = write!(line, " mode={:?}", sprite.image_mode);
    }
    if sprite.alpha_mode != default() {
        let _ = write!(line, " alpha={:?}", sprite.alpha_mode);
    }
    let anchor = world.get::<Anchor>(entity).copied().unwrap_or_default();
    if anchor != Anchor::default() {
        let _ = write!(line, " anchor={}", vec2(anchor.0));
    }
    line
}

/// The one active camera, which must be the board's.
fn camera_line(world: &mut World) -> String {
    let default_clear = world.resource::<ClearColor>().0;
    let mut cameras = world.query::<(&Camera, Has<Camera2d>, &GlobalTransform, &Projection)>();
    let active: Vec<_> = cameras
        .iter(world)
        .filter(|(camera, ..)| camera.is_active)
        .collect();
    let [(camera, true, global, Projection::Orthographic(projection))] = active[..] else {
        panic!("expected one active orthographic Camera2d");
    };
    let clear = match camera.clear_color {
        ClearColorConfig::Default => default_clear.to_srgba().to_hex(),
        ClearColorConfig::Custom(color) => color.to_srgba().to_hex(),
        ClearColorConfig::None => "none".to_string(),
    };
    format!(
        "camera {} scale={} scaling={:?} clear={clear}",
        transform(global),
        round(projection.scale),
        projection.scaling_mode
    )
}

/// One drawn entity: its labels, where it is and how it prints, with the tile
/// and atlas frame that terrain and fog rows are read from.
struct Row {
    key: String,
    at: Vec3,
    line: String,
    tile: Option<Pos>,
    frame: Option<usize>,
}

impl Row {
    fn full(&self) -> String {
        format!("{} | {}", self.key, self.line)
    }
}

/// A position as `transform` prints it, in thousandths, and ten-thousandths
/// for z.
type Units = [i64; 3];

/// One tile apart, in [`Units`].
const TILE: i64 = 16_000;

fn units(at: Vec3) -> Units {
    [
        (f64::from(at.x) / 1e-3).round() as i64,
        (f64::from(at.y) / 1e-3).round() as i64,
        (f64::from(at.z) / 1e-4).round() as i64,
    ]
}

fn units_text(at: Units) -> String {
    format!(
        "({},{},{})",
        decimal(at[0] as f64 * 1e-3, 3),
        decimal(at[1] as f64 * 1e-3, 3),
        decimal(at[2] as f64 * 1e-4, 4)
    )
}

/// The most common key, the first seen on a tie.
fn most_common<K: PartialEq>(keys: impl IntoIterator<Item = K>) -> Option<K> {
    let mut counts: Vec<(K, usize)> = Vec::new();
    for key in keys {
        match counts.iter_mut().find(|(seen, _)| *seen == key) {
            Some((_, count)) => *count += 1,
            None => counts.push((key, 1)),
        }
    }
    let best = counts.iter().map(|(_, count)| *count).max()?;
    counts
        .into_iter()
        .find_map(|(key, count)| (count == best).then_some(key))
}

/// Rows placed on a grid, by (row, column), from the origin most of them
/// share, and the rows that do not fit it.
struct Fit<'a, V> {
    origin: Option<Units>,
    cells: BTreeMap<(usize, usize), V>,
    misfits: Vec<&'a Row>,
}

/// `cell` places a row on the grid, `offset` is a cell's place from the
/// origin, and `value` is what a row holds when it prints exactly as its
/// template would at its own position.
fn fit<'a, V>(
    rows: &[&'a Row],
    cell: impl Fn(&Row) -> Option<(usize, usize)>,
    offset: impl Fn((usize, usize)) -> Units,
    value: impl Fn(&Row, Units) -> Option<V>,
) -> Fit<'a, V> {
    let fits: Vec<_> = rows
        .iter()
        .map(|row| {
            let cell = cell(row)?;
            let at = units(row.at);
            let value = value(row, at)?;
            let offset = offset(cell);
            Some((cell, value, [0, 1, 2].map(|axis| at[axis] - offset[axis])))
        })
        .collect();
    let origin = most_common(fits.iter().flatten().map(|fit| fit.2));
    let mut cells = BTreeMap::new();
    let mut misfits = Vec::new();
    for (row, fit) in rows.iter().zip(fits) {
        match fit {
            Some((cell, value, own)) if Some(own) == origin && !cells.contains_key(&cell) => {
                cells.insert(cell, value);
            }
            _ => misfits.push(*row),
        }
    }
    Fit {
        origin,
        cells,
        misfits,
    }
}

/// A terrain tile as it prints when it fits its row: its frame on the sheet
/// grid, shown, and untinted or tinted as fog.
fn terrain_line(frame: usize, fogged: bool, at: Units) -> String {
    let columns = awbrn_content::TILESHEET_COLUMNS as usize;
    let width = awbrn_content::TERRAIN_SPRITE_WIDTH as usize;
    let height = awbrn_content::TERRAIN_SPRITE_HEIGHT as usize;
    let tint = if fogged {
        color(FOG_TINT)
    } else {
        "white".to_string()
    };
    format!(
        "textures/tiles.png#{frame}[{},{},{width},{height}] {tint} shown at={}",
        frame % columns * width,
        frame / columns * height,
        units_text(at),
    )
}

fn terrain_rows(rows: &[&Row]) -> Vec<String> {
    let mut by_row = BTreeMap::<usize, Vec<&Row>>::new();
    let mut loose = Vec::new();
    for row in rows {
        match row.tile {
            Some(tile) => by_row.entry(tile.y as usize).or_default().push(*row),
            None => loose.push(*row),
        }
    }
    let fits: Vec<_> = by_row
        .into_iter()
        .map(|(y, tiles)| {
            let fit = fit(
                &tiles,
                |row| Some((0, row.tile?.x as usize)),
                |(_, x)| [TILE * x as i64, 0, 0],
                |row, at| {
                    let frame = row.frame?;
                    [false, true]
                        .into_iter()
                        .find(|&fogged| terrain_line(frame, fogged, at) == row.line)
                        .map(|fogged| (frame, fogged))
                },
            );
            let head = fit
                .origin
                .map(|origin| format!("terrain y={y} at={}", units_text(origin)));
            (head, fit)
        })
        .collect();
    let width = fits
        .iter()
        .filter_map(|(head, _)| head.as_ref().map(String::len))
        .max();
    let mut out = Vec::new();
    for (head, fit) in fits {
        if let Some(head) = head {
            let last = fit.cells.keys().map(|cell| cell.1).max().unwrap_or(0);
            let frames: String = (0..=last)
                // A fogged tile's frame is marked `#`.
                .map(|x| match fit.cells.get(&(0, x)) {
                    Some((frame, false)) => format!(" {frame:>4}"),
                    Some((frame, true)) => format!(" {:>4}", format!("#{frame}")),
                    None => format!(" {:>4}", "_"),
                })
                .collect();
            out.push(format!(
                "{head:<width$}{frames}",
                width = width.unwrap_or(0)
            ));
        }
        out.extend(fit.misfits.iter().map(|row| row.full()));
    }
    out.extend(loose.iter().map(|row| row.full()));
    out
}

/// A fog tile as it prints when it fits the grid: a black square, shaded or
/// clear.
fn fog_line(shade: char, at: Units) -> String {
    let alpha = if shade == '#' { "0.75" } else { "0" };
    format!(
        "blank rgba(0,0,0,{alpha}) size=(16,16) shown at={}",
        units_text(at)
    )
}

fn fog_rows(world: &World, rows: &[&Row]) -> Vec<String> {
    let first = tile_center_world_position(Pos::new(0, 0), world.resource::<GameMap>());
    let first = units(first.to_vec2().extend(0.0));
    let tiles_from_first =
        |distance: i64| usize::try_from((distance as f64 / TILE as f64).round() as i64).ok();
    let fit = fit(
        rows,
        |row| {
            let at = units(row.at);
            Some((
                tiles_from_first(first[1] - at[1])?,
                tiles_from_first(at[0] - first[0])?,
            ))
        },
        // A row down is 0.001 nearer.
        |(y, x)| [TILE * x as i64, -TILE * y as i64, 10 * y as i64],
        |row, at| {
            ['#', '.']
                .into_iter()
                .find(|shade| fog_line(*shade, at) == row.line)
        },
    );
    let (height, width) = fit
        .cells
        .keys()
        .fold((0, 0), |(h, w), &(y, x)| (h.max(y + 1), w.max(x + 1)));
    let lines: Vec<String> = (0..height)
        .map(|y| {
            (0..width)
                .map(|x| fit.cells.get(&(y, x)).copied().unwrap_or('_'))
                .collect()
        })
        .collect();
    let mut out = Vec::new();
    if let Some(origin) = fit.origin {
        out.push(format!("fog at={}", units_text(origin)));
    }
    for run in lines.chunk_by(|a, b| a == b) {
        match run.len() {
            1 => out.push(format!("fog {}", run[0])),
            n => out.push(format!("fog {} x{n}", run[0])),
        }
    }
    out.extend(fit.misfits.iter().map(|row| row.full()));
    out
}

/// Every row as printed, terrain and fog folded into one line per tile row
/// where they fit it.
fn print_rows(world: &World, rows: &[Row]) -> Vec<String> {
    let is_terrain = |row: &Row| row.key.starts_with("Terrain") && !row.key.contains(" > ");
    let is_fog = |row: &Row| row.key == "Fog";
    let terrain: Vec<_> = rows.iter().filter(|row| is_terrain(row)).collect();
    let fog: Vec<_> = rows.iter().filter(|row| is_fog(row)).collect();
    let mut out = Vec::new();
    let (mut terrain_done, mut fog_done) = (false, false);
    for row in rows {
        if is_terrain(row) {
            if !std::mem::replace(&mut terrain_done, true) {
                out.extend(terrain_rows(&terrain));
            }
        } else if is_fog(row) {
            if !std::mem::replace(&mut fog_done, true) {
                out.extend(fog_rows(world, &fog));
            }
        } else {
            out.push(row.full());
        }
    }
    out
}

/// Everything drawn, sorted by what it is rather than by entity.
fn render_scene(app: &mut App) -> String {
    draw_list::check(app);
    let world = app.world_mut();
    let mut drawn = world.query_filtered::<Entity, With<Sprite>>();
    let entities: Vec<_> = drawn.iter(world).collect();
    let mut rows: Vec<Row> = entities
        .into_iter()
        .map(|entity| {
            let global = world
                .get::<GlobalTransform>(entity)
                .copied()
                .unwrap_or_default();
            let sprite = world.get::<Sprite>(entity).unwrap();
            let body = sprite_line(world, entity, sprite);
            let line = format!("{body} {} {}", shown(world, entity), transform(&global));
            let frame = sprite.texture_atlas.as_ref().map(|atlas| atlas.index);
            Row {
                key: path(world, entity),
                at: global.translation(),
                line,
                tile: world.get::<MapPosition>(entity).map(MapPosition::position),
                frame,
            }
        })
        .collect();
    // Top to bottom, then left to right, within each kind of sprite.
    rows.sort_by(|a, b| {
        (a.key.cmp(&b.key))
            .then(fixed(b.at.y).total_cmp(&fixed(a.at.y)))
            .then(fixed(a.at.x).total_cmp(&fixed(b.at.x)))
            .then(a.line.cmp(&b.line))
    });
    let mut out = camera_line(world);
    let mut layouts = world.query::<&Sprite>();
    let mut sizes: Vec<_> = layouts
        .iter(world)
        .filter_map(|sprite| {
            let atlas = sprite.texture_atlas.as_ref()?;
            let layout = world
                .resource::<Assets<TextureAtlasLayout>>()
                .get(&atlas.layout)?;
            Some(format!(
                "layout {} {}x{} frames={}",
                image_name(world, &sprite.image),
                layout.size.x,
                layout.size.y,
                layout.textures.len()
            ))
        })
        .collect();
    sizes.sort();
    sizes.dedup();
    for size in sizes {
        let _ = write!(out, "\n{size}");
    }
    let _ = writeln!(out, "\ndrawn={}", rows.len());
    for line in print_rows(world, &rows) {
        let _ = writeln!(out, "{line}");
    }
    out
}

fn replay(file: &str) -> RequestedBoard {
    RequestedBoard::replay(&std::fs::read(assets_root().join("replays").join(file)).unwrap())
        .unwrap()
}

/// Ask `app` for `board`, as the host does, numbered after every board asked
/// for before it.
fn ask(app: &mut App, board: impl Into<RequestedBoard>) -> u32 {
    static ASKED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let generation = ASKED.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    awbrn_client::request_board(app.world_mut(), board.into(), generation);
    generation
}

/// Ask `app` for no board, as the page leaving for another match does, and
/// let the frame take it.
fn leave_match_board(app: &mut App) {
    ask(app, RequestedBoard::Leave);
    app.update();
}

fn replay_app(file: &str) -> App {
    let mut app = scene_app();
    ask(&mut app, replay(file));
    load(&mut app);
    app
}

fn navigate(app: &mut App, target: ReplayTarget) {
    app.world_mut().write_message(ReplayNavigate { target });
    app.update();
}

const D_DAY: &str = "replay_1578186_d-day_2026-01-14.zip";
const MISSILE_BOMB: &str = "replay_1699315_missle-bomb_2026-07-28.zip";

/// A native archive tells the page it loaded, and whether it was played in
/// fog, as an AWBW one does: the page offers the seats only for one in fog.
#[test]
fn a_native_archive_says_whether_it_was_fogged() {
    let file = std::fs::read(
        assets_root()
            .join("replays")
            .join("awbrn-replay-3zceh5a97b31o.json"),
    )
    .unwrap();
    for fog in [true, false] {
        let mut archive: serde_json::Value = serde_json::from_slice(&file).unwrap();
        archive["setup"]["fogEnabled"] = serde_json::json!(fog);
        let mut app = scene_app();
        let loaded = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Arc::clone(&loaded);
        app.insert_resource(EventSink::<ev::ReplayLoaded>::new(move |event| {
            sink.lock().unwrap().push(event.fog);
        }));
        ask(
            &mut app,
            RequestedBoard::replay(&serde_json::to_vec(&archive).unwrap()).unwrap(),
        );
        load(&mut app);
        assert_eq!(*loaded.lock().unwrap(), [fog]);
    }
}

/// Status corners, HP digits and spent units, and a tapped unit read out.
/// With full motion, a lone warning is off in odd seconds, as here.
#[test]
fn replay_fog_midgame() {
    let mut app = replay_app(D_DAY);
    fog_midgame(&mut app);
    insta::assert_snapshot!(render_scene(&mut app));
}

fn fog_midgame(app: &mut App) {
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(app, ReplayTarget::Jump(340));
    frames(app, 70);
    tap(app, Pos::new(15, 6));
}

/// A walk up, left and down, over its course: heading up with the whole course
/// ahead, then flipped heading left with the pieces it has passed taken up,
/// then unflipped heading down onto the tip.
#[test]
fn replay_walk() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(794));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 4);
    insta::assert_snapshot!("replay_walk_up", render_scene(&mut app));
    frames(&mut app, 3);
    insta::assert_snapshot!("replay_walk_left", render_scene(&mut app));
    frames(&mut app, 6);
    insta::assert_snapshot!("replay_walk_down", render_scene(&mut app));
}

/// What a strike fought over `tiles` draws: every effect on the board, and
/// the units on those tiles with their digits and corners, each marked
/// `held` while it holds back the HP it is shown with. The rest of the board
/// is left out, and so is the frame of a unit's sprite, which only says how
/// far its idle loop has run.
fn strike_scene(app: &mut App, tiles: &[Pos]) -> String {
    let scene = render_scene(app);
    let world = app.world_mut();
    let held: Vec<Pos> = world
        .query_filtered::<&MapPosition, With<HeldHealth>>()
        .iter(world)
        .map(MapPosition::position)
        .collect();
    let mut out = String::new();
    for line in scene.lines() {
        let key = line.split(" | ").next().unwrap_or_default();
        let unit = key.split(" > ").next().unwrap_or_default();
        let tile = tiles.iter().find(|tile| {
            unit.starts_with("Unit ") && unit.ends_with(&format!(" @{},{}", tile.x, tile.y))
        });
        if !key.starts_with("BoardEffect") && tile.is_none() {
            continue;
        }
        let mut line = line.to_string();
        for sheet in ["textures/units.png#", "textures/units_spent.png#"] {
            if let Some(start) = line.find(sheet)
                && let Some(end) = line[start..].find(']')
            {
                line.replace_range(start + sheet.len() - 1..=start + end, "");
            }
        }
        if tile.is_some_and(|tile| held.contains(tile)) && key == unit {
            line.push_str(" held");
        }
        let _ = writeln!(out, "{line}");
    }
    out
}

/// A shot and its counter, from (4,14) at (4,15): the reticle on its way to
/// the defender, then the counter's on its way back with the defender's spark
/// fading and its HP held at what the shot left, while the attacker shows its
/// own until the counter lands.
#[test]
fn replay_strike() {
    const FOUGHT: [Pos; 2] = [Pos::new(4, 14), Pos::new(4, 15)];
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(362));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 9);
    insta::assert_snapshot!("replay_strike_travel", strike_scene(&mut app, &FOUGHT));
    // The shot has just landed: the attacker is thrown at its target, the
    // target reddens as it is thrown back, and what it lost rises over it.
    frames(&mut app, 10);
    insta::assert_snapshot!("replay_strike_impact", strike_scene(&mut app, &FOUGHT));
    frames(&mut app, 8);
    insta::assert_snapshot!("replay_strike_counter", strike_scene(&mut app, &FOUGHT));

    // A press during the beat finishes it and takes its own step.
    navigate(&mut app, ReplayTarget::Action(1));
    assert_eq!(app.world().resource::<ReplayState>().next_action_index, 364);
}

/// A kill, from (8,12) at (8,11): the defender's explosion past its peak, the
/// unit gone under it.
#[test]
fn replay_strike_kill() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(405));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 26);
    let fought = [Pos::new(8, 12), Pos::new(8, 11)];
    insta::assert_snapshot!(strike_scene(&mut app, &fought));
}

/// A missile silo's strike, in the archive with missiles and bombs: one fire,
/// farther gone at its center than at its edge, under the units it reached,
/// with the HP each lost over it. Nothing is held up while it burns out.
#[test]
fn a_silo_strike_burns_from_its_center_out() {
    let mut app = replay_app(MISSILE_BOMB);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    let launch = first_action(&app, |action| {
        matches!(action, awbw_replay::turn_models::Action::Launch { .. })
    });
    navigate(&mut app, ReplayTarget::Jump(launch));
    let before = units_on_board(&mut app);
    navigate(&mut app, ReplayTarget::Action(1));
    let burning = |app: &mut App| -> Vec<(usize, Vec3)> {
        let first = awbrn_content::UiFrame::EffectsBlast0.index();
        let world = app.world_mut();
        world
            .query::<(&BoardEffect, &Transform)>()
            .iter(world)
            .filter(|(effect, _)| effect.frame().name().starts_with("Effects/Blast"))
            .map(|(effect, at)| (effect.frame().index() - first, at.translation))
            .collect()
    };
    // The launcher walks to its silo before the missile lands.
    let mut fire = Vec::new();
    for _ in 0..200 {
        app.update();
        fire = burning(&mut app);
        if fire.iter().any(|(frame, _)| *frame == 3) {
            break;
        }
    }
    assert_eq!(fire.len(), 13, "every tile within two of its center");
    let center = fire.iter().map(|(_, at)| at.truncate()).sum::<Vec2>() / 13.0;
    for (frame, at) in &fire {
        let ring = (at.truncate() - center).abs();
        let ring = ((ring.x + ring.y) / 16.0).round() as usize;
        assert!(
            (3 - ring..=4 - ring).contains(frame),
            "{ring} out: {fire:?}"
        );
        assert!(at.z < f32::from(DrawLayer::UNIT), "under the units");
    }
    let shown = effect_frames(&mut app);
    let bursts = |frame: &awbrn_content::UiFrame| frame.name().contains("Explosion");
    assert_eq!(shown.iter().filter(|frame| bursts(frame)).count(), 1);
    let after = units_on_board(&mut app);
    let hurt = before
        .iter()
        .filter(|(tile, unit)| after.iter().any(|(at, now)| at == tile && now != unit))
        .count();
    let told = shown
        .iter()
        .filter(|frame| **frame == awbrn_content::UiFrame::EffectsMinus)
        .count();
    assert!(hurt > 0);
    assert_eq!(told, hurt, "each unit it hurt says what it lost");
    assert!(!advance_locked(&app), "the fire holds nothing up");
    frames(&mut app, 60);
    assert_eq!(effects_on_board(&mut app), 0);
}

/// A black boat's or an APC's supply is marked on each unit it filled, and
/// holds nothing up.
#[test]
fn a_supply_is_marked_on_the_units_it_fills() {
    for reduced_motion in [false, true] {
        let mut app = replay_app("1403019.zip");
        app.insert_resource(ReducedMotion(reduced_motion));
        set_replay_viewpoint(app.world_mut(), None, true);
        let supply = first_action(&app, |action| {
            matches!(action, awbw_replay::turn_models::Action::Supply { .. })
        });
        navigate(&mut app, ReplayTarget::Jump(supply));
        navigate(&mut app, ReplayTarget::Action(1));
        let marked = (0..200).any(|_| {
            app.update();
            effect_frames(&mut app).contains(&awbrn_content::UiFrame::Fuel)
        });
        assert!(marked, "{reduced_motion}");
        assert!(!advance_locked(&app));
        frames(&mut app, 60);
        assert_eq!(effects_on_board(&mut app), 0);
    }
}

/// A playing archive at 4× marks a supply too, and steps on under the mark
/// after its usual hold.
#[test]
fn a_supply_at_four_times_the_speed_is_marked_without_a_wait() {
    use awbrn_client::modes::replay::playback::{
        ReplaySpeed, set_replay_playing, set_replay_speed,
    };

    let mut app = replay_app("1403019.zip");
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    set_replay_speed(app.world_mut(), ReplaySpeed::Four);
    let supply = first_action(&app, |action| {
        matches!(action, awbw_replay::turn_models::Action::Supply { .. })
    });
    navigate(&mut app, ReplayTarget::Jump(supply));
    set_replay_playing(app.world_mut(), true);
    let marked = (0..200).any(|_| {
        app.update();
        effect_frames(&mut app).contains(&awbrn_content::UiFrame::Fuel)
    });
    assert!(marked);
    let next = |app: &App| app.world().resource::<ReplayState>().next_action_index;
    assert_eq!(next(&app), supply + 1);
    let waited = (1..60).find(|_| {
        app.update();
        next(&app) > supply + 1
    });
    let hold = ReplaySpeed::Four.hold().div_duration_f32(FRAME).ceil() as usize;
    assert!(
        waited.is_some_and(|frames| frames <= hold + 1),
        "{waited:?}"
    );
}

/// Each two shots in a row at one tile in `replay`, by the number of the
/// first.
fn focused_fire(replay: &awbw_replay::AwbwReplay) -> Vec<usize> {
    let target = |action: &awbw_replay::turn_models::Action| {
        let awbw_replay::turn_models::Action::Fire { fire_action, .. } = action else {
            return None;
        };
        fire_action
            .combat_info_vision
            .values()
            .find_map(|vision| vision.combat_info.defender.get_value())
            .map(|unit| (unit.units_x, unit.units_y))
    };
    (replay.turns.windows(2).enumerate())
        .filter(|(_, pair)| target(&pair[0]).is_some_and(|at| target(&pair[1]) == Some(at)))
        .map(|(index, _)| index)
        .collect()
}

/// Runs `app` for `count` frames, checking on each that no two glyphs of the
/// notes on the board overlap. Returns how many notes of HP lost it showed.
fn watch_notes(app: &mut App, count: usize, case: &str) -> usize {
    let mut losses = std::collections::BTreeSet::new();
    for frame in 0..count {
        app.update();
        let world = app.world_mut();
        let glyphs: Vec<(Entity, awbrn_content::UiFrame, Vec2)> = world
            .query::<(Entity, &BoardEffect, &Transform)>()
            .iter(world)
            .map(|(entity, effect, at)| (entity, effect.frame(), at.translation.truncate()))
            .filter(|(_, frame, _)| UNIT_NOTES.iter().any(|note| frame.name().starts_with(note)))
            .collect();
        for (index, (_, one, at)) in glyphs.iter().enumerate() {
            for (_, other, beside) in &glyphs[index + 1..] {
                let apart = (*at - *beside).abs();
                assert!(
                    apart.x >= 4.0 || apart.y >= 7.0,
                    "{case}, frame {frame}: {one:?} and {other:?} at {at}"
                );
            }
        }
        losses.extend(
            glyphs
                .iter()
                .filter(|(_, frame, _)| *frame == awbrn_content::UiFrame::EffectsMinus)
                .map(|(entity, ..)| *entity),
        );
    }
    losses.len()
}

/// Shots at one unit, one after another, on an archive that plays itself:
/// what the second took is written in the place of what the first did.
#[test]
fn a_playing_archive_writes_one_number_on_a_tile_at_a_time() {
    use awbrn_client::modes::replay::playback::{
        ReplaySpeed, set_replay_playing, set_replay_speed,
    };

    for reduced_motion in [false, true] {
        let mut app = replay_app(D_DAY);
        app.insert_resource(ReducedMotion(reduced_motion));
        set_replay_viewpoint(app.world_mut(), None, true);
        set_replay_speed(app.world_mut(), ReplaySpeed::Two);
        let replay = &app
            .world()
            .resource::<awbrn_client::loading::LoadedReplay>()
            .0;
        let pairs = focused_fire(replay.awbw().unwrap());
        assert!(pairs.len() > 10);
        let mut losses = 0;
        for &pair in pairs.iter().take(12) {
            set_replay_playing(app.world_mut(), false);
            navigate(&mut app, ReplayTarget::Jump(pair as u32));
            set_replay_playing(app.world_mut(), true);
            let case = format!("action {pair}, less motion: {reduced_motion}");
            losses += watch_notes(&mut app, 180, &case);
        }
        assert!(losses > 24, "both shots of a pair are told: {losses}");
    }
}

/// The same on a live board, whose moves wait for no more than the beat of
/// the one before.
#[test]
fn a_live_board_writes_one_number_on_a_tile_at_a_time() {
    let bytes = std::fs::read(assets_root().join("replays").join(D_DAY)).unwrap();
    let replay = awbw_replay::ReplayParser::new().parse(&bytes).unwrap();
    let pairs = focused_fire(&replay);
    let mut adapter = awvm_awbw::RecordedAdapter::new(&replay, &map_of(&replay)).unwrap();
    let viewer = adapter.state().players[0].id().clone();
    let mut played = 0;
    let mut losses = 0;
    let shown = pairs.iter().take(6);
    let shots = shown.len() * 2 * 2;
    for &pair in shown {
        while played < pair {
            adapter.advance(&replay.turns[played]).unwrap();
            played += 1;
        }
        let before = adapter.state().clone();
        let mut moves = Vec::new();
        while played < pair + 2 {
            let transition = adapter.advance(&replay.turns[played]).unwrap();
            moves.push(transition.observe(&viewer).unwrap());
            played += 1;
        }
        for reduced_motion in [false, true] {
            let mut app = scene_app();
            ask(&mut app, live_board_at(&replay, &before, "live", 0, false));
            load(&mut app);
            app.insert_resource(ReducedMotion(reduced_motion));
            frames(&mut app, 2);
            for (index, transition) in moves.iter().enumerate() {
                app.world_mut()
                    .resource_mut::<awbrn_client::LiveFeed>()
                    .offer("live", index as u32 + 1, transition.clone());
            }
            let case = format!("live action {pair}, less motion: {reduced_motion}");
            losses += watch_notes(&mut app, 240, &case);
            assert_eq!(effects_on_board(&mut app), 0, "{case}");
        }
    }
    // One too light to change the digit writes nothing.
    assert!(
        losses > shots / 2,
        "both shots of a pair are told: {losses}"
    );
}

/// Snow, with the camera zoomed in off the middle of the board.
#[test]
fn replay_snow() {
    let mut app = replay_app(MISSILE_BOMB);
    app.insert_resource(StillBoard(true));
    app.world_mut()
        .resource_mut::<CurrentWeather>()
        .set(awbrn_types::Weather::Snow);
    frames(&mut app, 10);
    app.world_mut().write_message(CameraCommand::ZoomTo {
        scale: 3.0,
        tile: Some(Pos::new(20, 5)),
    });
    frames(&mut app, 1);
    insta::assert_snapshot!(render_scene(&mut app));
}

/// The whole map, opened from a view near the top left corner: the view left
/// is outlined, cut to the map, on the way out and once there. Zooming away
/// takes the outline with it, and so does Back.
///
/// On the way out each frame of the ease draws all of it, on the map and on
/// whole device pixels, whatever the curve; the rest is a snapshot.
#[test]
fn replay_whole_map_outline() {
    let mut app = replay_app(MISSILE_BOMB);
    app.insert_resource(ReducedMotion(false));
    frames(&mut app, 10);
    app.world_mut().write_message(CameraCommand::ZoomTo {
        scale: 3.0,
        tile: Some(Pos::new(3, 2)),
    });
    frames(&mut app, 1);
    assert_eq!(count::<WholeMapOutline>(&mut app), 0);
    app.world_mut().write_message(CameraCommand::FitBoard);
    for frame in 1..=8 {
        frames(&mut app, 1);
        assert_outline_on_the_map_and_the_device_grid(&mut app, frame);
    }
    frames(&mut app, 20);
    insta::assert_snapshot!("replay_whole_map_outline_rest", render_scene(&mut app));

    app.world_mut().write_message(CameraCommand::ZoomStep {
        steps: 1,
        anchor: None,
    });
    frames(&mut app, 1);
    assert_eq!(count::<WholeMapOutline>(&mut app), 0, "a zoom leaves it");

    app.world_mut().write_message(CameraCommand::FitBoard);
    frames(&mut app, 5);
    assert_eq!(count::<WholeMapOutline>(&mut app), 8);
    app.world_mut().write_message(CameraCommand::RestoreView);
    frames(&mut app, 1);
    assert_eq!(count::<WholeMapOutline>(&mut app), 0, "Back leaves it");
}

/// The outline's eight pieces are all shown, inside the map's tiles, with
/// every edge on a whole device pixel.
fn assert_outline_on_the_map_and_the_device_grid(app: &mut App, frame: usize) {
    let world = app.world_mut();
    let view = *world.resource::<ViewTransform>();
    let viewport = *world.resource::<Viewport>();
    let game_map = world.resource::<GameMap>();
    let first = tile_center_world_position(Pos::new(0, 0), game_map).to_vec2();
    let size = Vec2::new(f32::from(game_map.width()), f32::from(game_map.height())) * 16.0;
    let top_left = first + Vec2::new(-8.0, 8.0);
    let map = Rect::from_corners(top_left, top_left + Vec2::new(size.x, -size.y));
    let device = view.scale * viewport.scale_factor;
    let pieces: Vec<Rect> = world
        .query::<(&WholeMapOutline, &Sprite, &Transform, &Visibility)>()
        .iter(world)
        .filter(|(_, _, _, visibility)| **visibility != Visibility::Hidden)
        .map(|(_, sprite, transform, _)| {
            let size = sprite.custom_size.expect("a piece is sized");
            Rect::from_center_size(transform.translation.truncate(), size)
        })
        .collect();
    assert_eq!(pieces.len(), 8, "frame {frame}: all of it is shown");
    for rect in pieces {
        assert!(rect.width() > 0.0 && rect.height() > 0.0, "frame {frame}");
        let inside = map.intersect(rect);
        assert_eq!(inside, rect, "frame {frame}: {rect:?} is on {map:?}");
        for edge in [rect.min.x, rect.min.y, rect.max.x, rect.max.y] {
            let px = edge * device;
            assert!(
                (px - px.round()).abs() < 1e-2,
                "frame {frame}: {edge} is {px} device px"
            );
        }
    }
}

fn seat(player: AwbwGamePlayerId, co_id: AwbwCoId) -> PlannerSeat {
    PlannerSeat {
        player,
        co_id,
        team: None,
        funds: 50_000,
        co_power: 0,
        co_power_on: CoPower::None,
    }
}

/// The cowboy planner board after `edit`, Blue Moon as Rachel, with `first`
/// to move as Andy unless it is Blue Moon.
fn planner_app(
    first: PlayerFaction,
    preview: bool,
    edit: impl FnOnce(&mut serde_json::Value),
) -> App {
    let mut app = scene_app();
    ask(&mut app, planner(first, preview, edit));
    load(&mut app);
    app
}

fn planner(
    first: PlayerFaction,
    preview: bool,
    edit: impl FnOnce(&mut serde_json::Value),
) -> MovePlannerToLoad {
    let root = assets_root();
    let mut fixture: serde_json::Value =
        serde_json::from_slice(&std::fs::read(root.join("move_planners/cowboy.json")).unwrap())
            .unwrap();
    edit(&mut fixture);
    let planner = MovePlanner::from_slice(&serde_json::to_vec(&fixture).unwrap()).unwrap();
    let players = planner.players();
    let id = |faction| {
        players
            .iter()
            .find(|player| player.faction == faction)
            .unwrap()
            .id
    };
    let mut seats = vec![seat(id(PlayerFaction::BlueMoon), AwbwCoId::new(28))];
    if first != PlayerFaction::BlueMoon {
        seats.push(seat(id(first), AwbwCoId::new(1)));
    }
    let replay = planner.to_replay(&PlannerSetup {
        map_id: AwbwMapId::new(186800),
        seats,
        first_player: Some(id(first)),
    });
    MovePlannerToLoad {
        replay,
        previewed_player: preview.then(|| awvm_awbw::player_id(id(PlayerFaction::BlueMoon))),
        power_uses: Vec::new(),
    }
}

/// Blue Moon's strikes shown while Amber Blossom plays, and a lit airport.
#[test]
fn planner_strikes() {
    let mut app = planner_app(PlayerFaction::AmberBlossom, true, |_| {});
    app.insert_resource(PlannerAfterStrikes(true));
    frames(&mut app, 4);
    hover(&mut app, Some(Pos::new(2, 11)));
    insta::assert_snapshot!(render_scene(&mut app));
}

/// A selected unit's reach, out to the top and left edges, its attack targets,
/// and a route aimed at one.
#[test]
fn planner_attack_aim() {
    let mut app = attack_aim_app();
    insta::assert_snapshot!(render_scene(&mut app));
}

fn attack_aim_app() -> App {
    // Blue Moon's B-Copter, flown to Amber Blossom's corner.
    let mut app = planner_app(PlayerFaction::BlueMoon, false, |planner| {
        let copter = planner
            .pointer_mut("/unitsState/201279162")
            .expect("the B-Copter in cowboy.json");
        copter["units_x"] = 3.into();
        copter["units_y"] = 3.into();
    });
    frames(&mut app, 2);
    tap(&mut app, Pos::new(3, 3));
    hover(&mut app, Some(Pos::new(2, 1)));
    app
}

/// Orange Star's Recon among its own spent Infantry: the badge a press on a
/// tile it can only pass flashes in that tile's corner, and a route to the next
/// such tile, faded, with the badge in its tip's corner. Only the route and the
/// badges are kept: the reach and the board around them are other scenes'.
#[test]
fn planner_dead_end() {
    let mut app = planner_app(PlayerFaction::OrangeStar, false, |planner| {
        // Ready, a press would pick them up.
        for unit in ["199054635", "198860445"] {
            planner["unitsState"][unit]["units_moved"] = 1.into();
        }
    });
    frames(&mut app, 2);
    tap(&mut app, Pos::new(12, 10));
    tap(&mut app, Pos::new(12, 12));
    hover(&mut app, Some(Pos::new(12, 11)));
    let scene = render_scene(&mut app);
    let route_and_badges: Vec<_> = scene
        .lines()
        .filter(|line| line.starts_with("ProposedPathArrow") || line.starts_with("RefusalMark"))
        .collect();
    insta::assert_snapshot!(route_and_badges.join("\n"));
}

/// Undo, redo and reset show another moment of the turn, so a unit in hand
/// goes with the moment left, its reach and its route with it.
#[test]
fn a_step_through_the_planner_history_lets_go_of_the_unit_in_hand() {
    let mut app = planner_app(PlayerFaction::OrangeStar, false, |_| {});
    app.world_mut().write_message(PlannerEdit::SetHp {
        unit: awvm::semantic::UnitId::new(199054634),
        hp: 5,
    });
    let marks = |app: &mut App| {
        render_scene(app)
            .lines()
            .filter(|line| {
                line.starts_with("ProposedPathArrow") || line.starts_with("MoveRangeHighlight")
            })
            .count()
    };
    for edit in [PlannerEdit::Undo, PlannerEdit::Redo, PlannerEdit::Reset] {
        frames(&mut app, 2);
        tap(&mut app, Pos::new(12, 10));
        hover(&mut app, Some(Pos::new(12, 11)));
        assert!(marks(&mut app) > 0);

        app.world_mut().write_message(edit.clone());
        frames(&mut app, 2);
        assert_eq!(marks(&mut app), 0, "{edit:?}");
    }
}

/// A T-Copter moved, and its damaged Mech aimed at a landing tile.
#[test]
fn planner_drop_aim() {
    let mut app = drop_aim_app();
    insta::assert_snapshot!(render_scene(&mut app));
}

/// Cargo that boarded this turn is drawn from the spent sheet while carried;
/// its ghost at the landing tile is drawn in its colors all the same.
#[test]
fn a_spent_cargos_drop_ghost_is_drawn_ready() {
    let ghost = |app: &mut App| {
        render_scene(app)
            .lines()
            .find(|line| line.starts_with("DropAimGhost | textures/units"))
            .map(str::to_owned)
    };
    let ready = ghost(&mut drop_aim_app()).expect("a ghost of the Mech");
    let mut app = drop_aim_app_with(|mech| mech["units_moved"] = 1.into());
    let carried = app
        .world_mut()
        .query_filtered::<(), (
            With<CarriedBy>,
            With<awbrn_client::visuals::units::DrawnSpent>,
        )>()
        .iter(app.world())
        .count();
    assert_eq!(carried, 1, "the Mech is carried spent");
    assert_eq!(ghost(&mut app), Some(ready));
}

/// With its orders open, a moved unit is drawn where it is going over the
/// units, and where it stood: one unit, moved, in the list both renderers
/// draw. The cargo it aims to put down stands over the units as well. Put
/// back, it is drawn solid where it stands. How faint each is,
/// `planner_drop_aim` and the ghost's own tests pin.
#[test]
fn a_unit_with_its_orders_open_is_drawn_moved() {
    let mut app = drop_aim_app();
    let ghost = (app.world_mut())
        .query_filtered::<Entity, With<DestinationGhost>>()
        .single(app.world())
        .expect("a ghost of the T-Copter");
    let copter = (app.world_mut())
        .query_filtered::<(Entity, &MapPosition), With<Unit>>()
        .iter(app.world())
        .find(|(_, at)| at.position() == Pos::new(13, 21))
        .map(|(entity, _)| entity)
        .expect("the T-Copter where it stood");
    let (moved, left) = (draw_list::node(&app, ghost), draw_list::node(&app, copter));
    assert_eq!(
        moved.source, left.source,
        "the same unit, in the same frame"
    );
    let units = (app.world_mut())
        .query_filtered::<Entity, (With<Unit>, Without<ChildOf>)>()
        .iter(app.world())
        .collect::<Vec<_>>();
    // The cargo it is about to put down stands over them too.
    let dropped = (app.world_mut())
        .query_filtered::<Entity, (With<DropAimGhost>, With<Children>)>()
        .single(app.world())
        .expect("a ghost of the cargo");
    let dropped = draw_list::node(&app, dropped);
    for unit in units {
        let z = draw_list::node(&app, unit).z;
        assert!(moved.z > z, "over every unit");
        assert!(dropped.z > z, "the cargo over every unit");
    }

    (app.world_mut()).write_message(UnitActionDismissed(Dismissal::Close));
    frames(&mut app, 2);
    let ghosts = (app.world_mut())
        .query_filtered::<(), With<DestinationGhost>>()
        .iter(app.world())
        .count();
    assert_eq!(ghosts, 0, "the orders are put away");
    let back = draw_list::node(&app, copter).tint;
    assert_eq!(back[..3], left.tint[..3], "its own colors");
    assert_eq!(back[3], 1.0, "solid where it stands");
}

fn drop_aim_app() -> App {
    drop_aim_app_with(|_| {})
}

fn drop_aim_app_with(edit_mech: impl FnOnce(&mut serde_json::Value)) -> App {
    let mut app = planner_app(PlayerFaction::RedFire, false, |planner| {
        let mech = planner
            .pointer_mut("/unitsState/201285613")
            .expect("the T-Copter's Mech in cowboy.json");
        mech["units_hit_points"] = 7.into();
        edit_mech(mech);
    });
    frames(&mut app, 2);
    tap(&mut app, Pos::new(13, 21));
    tap(&mut app, Pos::new(12, 19));
    hover(&mut app, Some(Pos::new(12, 18)));
    app
}

fn editor_map() -> RequestedBoard {
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(assets_root().join("maps/187835.json")).unwrap())
            .unwrap();
    RequestedBoard::Editor(AwbwMap::try_from(&map).unwrap())
}

fn editor_app() -> App {
    let mut app = scene_app();
    ask(&mut app, editor_map());
    load(&mut app);
    app
}

fn edit(app: &mut App, commands: impl IntoIterator<Item = EditorCommand>) {
    let mut queue = app.world_mut().resource_mut::<EditorCommandQueue>();
    for command in commands {
        queue.push(command);
    }
    app.update();
}

/// Problem frames, the focus ring, a stroke's landing tile and its image,
/// and the board resized under them.
#[test]
fn editor_marks() {
    let mut app = editor_app();
    let orange_star = FactionCode::new(PlayerFaction::OrangeStar);
    edit(
        &mut app,
        [
            EditorCommand::SetBrush {
                brush: Brush::Property {
                    property: PropertyKind::HQ,
                    faction: Some(orange_star),
                },
            },
            EditorCommand::Paint {
                position: Tile::new(1, 1),
            },
            EditorCommand::FocusTiles {
                tiles: vec![EditorTile { x: 7, y: 5 }],
                center: false,
            },
            EditorCommand::SetSymmetry {
                symmetry: Symmetry::Rotate180,
            },
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Mountain,
                },
            },
        ],
    );
    hover(&mut app, Some(Pos::new(3, 4)));
    insta::assert_snapshot!("editor_marks_terrain", render_scene(&mut app));

    edit(
        &mut app,
        [EditorCommand::SetBrush {
            brush: Brush::Terrain {
                terrain: AwbwTerrain::Sea,
            },
        }],
    );
    // A new brush reaches the landings a frame after it is loaded.
    frames(&mut app, 1);
    insta::assert_snapshot!("editor_marks_swatch", render_scene(&mut app));

    edit(
        &mut app,
        [EditorCommand::SetBrush {
            brush: Brush::Unit {
                unit: awbrn_types::Unit::Tank,
                faction: orange_star,
                hp: VisualHp::new(10),
            },
        }],
    );
    hover(&mut app, Some(Pos::new(6, 6)));
    insta::assert_snapshot!("editor_marks_unit", render_scene(&mut app));

    edit(
        &mut app,
        [EditorCommand::Resize {
            width: 12,
            height: 8,
            anchor: ResizeAnchor::Center,
        }],
    );
    // The board is redrawn a frame after it changes shape.
    frames(&mut app, 1);
    insta::assert_snapshot!("editor_resized", render_scene(&mut app));
}

/// An undo under a unit's landing brings back a unit that stays hidden while
/// the cursor holds still.
/// Ctrl+Z takes back a stroke in the frame it is pressed in.
#[test]
fn an_undo_from_the_keyboard_lands_in_its_frame() {
    use bevy::input::ButtonState;
    use bevy::input::keyboard::{Key, KeyboardInput};

    let mut app = editor_app();
    let tile = Pos::new(6, 6);
    let units_on = |app: &mut App| {
        let mut units = app.world_mut().query::<(&Unit, &MapPosition)>();
        units
            .iter(app.world())
            .filter(|(_, position)| position.position() == tile)
            .map(|(unit, _)| unit.0)
            .collect::<Vec<_>>()
    };
    let before = units_on(&mut app);
    edit(
        &mut app,
        [
            EditorCommand::SetBrush {
                brush: Brush::Unit {
                    unit: awbrn_types::Unit::Tank,
                    faction: FactionCode::new(PlayerFaction::OrangeStar),
                    hp: VisualHp::new(10),
                },
            },
            EditorCommand::Paint {
                position: tile.into(),
            },
        ],
    );
    assert_eq!(units_on(&mut app), [awbrn_types::Unit::Tank]);

    let window = app
        .world_mut()
        .query_filtered::<Entity, With<Window>>()
        .iter(app.world())
        .next()
        .unwrap_or(Entity::PLACEHOLDER);
    for (key_code, logical_key) in [
        (KeyCode::ControlLeft, Key::Control),
        (KeyCode::KeyZ, Key::Character("z".into())),
    ] {
        app.world_mut().write_message(KeyboardInput {
            key_code,
            logical_key,
            state: ButtonState::Pressed,
            text: None,
            repeat: false,
            window,
        });
    }
    app.update();
    assert_eq!(
        units_on(&mut app),
        before,
        "undone in the frame Ctrl+Z is pressed"
    );
}

#[test]
fn editor_undo_under_a_unit_landing() {
    let mut app = editor_app();
    let tile = Pos::new(6, 6);
    let unit = |unit| EditorCommand::SetBrush {
        brush: Brush::Unit {
            unit,
            faction: FactionCode::new(PlayerFaction::OrangeStar),
            hp: VisualHp::new(10),
        },
    };
    let paint = EditorCommand::Paint {
        position: tile.into(),
    };
    edit(
        &mut app,
        [
            unit(awbrn_types::Unit::Mech),
            paint.clone(),
            unit(awbrn_types::Unit::Tank),
            paint,
            unit(awbrn_types::Unit::Infantry),
        ],
    );
    hover(&mut app, Some(tile));
    edit(&mut app, [EditorCommand::Undo]);

    for frame in 0..5 {
        app.update();
        let mut units = app
            .world_mut()
            .query::<(&Unit, &MapPosition, &Visibility)>();
        let shown: Vec<_> = units
            .iter(app.world())
            .filter(|(_, position, _)| position.position() == tile)
            .map(|(unit, _, visibility)| (unit.0, *visibility))
            .collect();
        assert_eq!(
            shown,
            [(awbrn_types::Unit::Mech, Visibility::Hidden)],
            "frame {frame}"
        );
    }
}

/// Loads a second board into `app`, which is already showing one, with the
/// clock stopped as for the first.
fn load_again(app: &mut App, board: impl Into<RequestedBoard>) {
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
    ask(app, board);
    app.update();
    load(app);
}

fn count<T: Component>(app: &mut App) -> usize {
    let world = app.world_mut();
    world.query_filtered::<(), With<T>>().iter(world).count()
}

fn play_marks(app: &mut App) -> [usize; 6] {
    [
        count::<BuildableSiteHighlight>(app),
        count::<MoveRangeHighlight>(app),
        count::<AttackTargetReticle>(app),
        count::<ProposedPathArrow>(app),
        count::<DestinationGhost>(app),
        count::<DropAimGhost>(app),
    ]
}

fn inspection_marks(app: &mut App) -> [usize; 3] {
    [
        count::<InspectionReach>(app),
        count::<InspectionFireOutline>(app),
        count::<InspectionVisionOutline>(app),
    ]
}

/// Each board below is left for the editor with its marks on screen.
#[test]
fn leaving_a_mode_takes_its_marks() {
    let mut lit = planner_app(PlayerFaction::AmberBlossom, false, |_| {});
    frames(&mut lit, 2);
    hover(&mut lit, Some(Pos::new(2, 11)));
    let mut cases = [
        (lit, [5, 0, 0, 0, 0, 0]),
        (attack_aim_app(), [0, 131, 5, 4, 1, 0]),
        (drop_aim_app(), [0, 52, 0, 0, 1, 2]),
    ];
    for (app, on_screen) in &mut cases {
        assert_eq!(play_marks(app), *on_screen);
        load_again(app, editor_map());
        assert_eq!(play_marks(app), [0; 6]);
    }

    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(340));
    tap(&mut app, Pos::new(15, 6));
    assert_eq!(inspection_marks(&mut app), [68, 64, 120]);
    load_again(&mut app, editor_map());
    assert_eq!(inspection_marks(&mut app), [0; 3]);
}

/// The same board loaded again under a mouse that never moved.
#[test]
fn a_reloaded_board_lights_the_base_under_the_mouse() {
    let mut app = planner_app(PlayerFaction::AmberBlossom, false, |_| {});
    let world = app.world();
    let center = tile_center_world_position(Pos::new(2, 11), world.resource::<GameMap>());
    let at = world
        .resource::<ViewTransform>()
        .world_to_viewport(world.resource::<Viewport>(), center.to_vec2());
    app.world_mut().write_message(PointerInput::Moved(at));
    app.update();
    let lit = |app: &mut App| {
        let world = app.world_mut();
        world
            .query_filtered::<Entity, With<BuildableSiteHighlight>>()
            .iter(world)
            .collect::<Vec<_>>()
    };
    let first = lit(&mut app);
    assert_eq!(first.len(), 5);

    let board = planner(PlayerFaction::AmberBlossom, false, |_| {});
    load_again(&mut app, board);
    assert!(
        first
            .iter()
            .all(|entity| app.world().get_entity(*entity).is_err()),
        "the first board's highlight is gone"
    );
    assert_eq!(lit(&mut app).len(), 5);
}

/// A board of another shape, then the fogged one the snapshot was taken from.
#[test]
fn a_second_board_draws_as_if_it_were_the_first() {
    let mut app = replay_app(MISSILE_BOMB);
    load_again(&mut app, replay(D_DAY));
    fog_midgame(&mut app);
    insta::assert_snapshot!("replay_fog_midgame", render_scene(&mut app));
}

/// D-Day's opening, live and under fog, as its first player sees it.
#[test]
fn a_fogged_live_board_opens_fogged() {
    let mut app = scene_app();
    ask(&mut app, d_day_live(0, false));
    update_until_in_game(&mut app);

    let world = app.world_mut();
    let fogged = world
        .query_filtered::<&Sprite, With<FogOverlayTile>>()
        .iter(world)
        .filter(|sprite| sprite.color.alpha() > 0.0)
        .count();
    assert_eq!(fogged, 352);
}

/// D-Day's opening as a live board, as seat `seat` is shown it.
fn d_day_live(seat: usize, keep_view: bool) -> LiveMatch {
    let bytes = std::fs::read(assets_root().join("replays").join(D_DAY)).unwrap();
    let replay = awbw_replay::ReplayParser::new().parse(&bytes).unwrap();
    live_board(&replay, "D-Day", seat, keep_view)
}

/// The map `replay` is played on.
fn map_of(replay: &awbw_replay::AwbwReplay) -> AwbwMapData {
    let path = format!("maps/{}.json", replay.games[0].maps_id.as_u32());
    serde_json::from_slice(&std::fs::read(assets_root().join(path)).unwrap()).unwrap()
}

/// The opening of `replay` as a live board, as seat `seat` is shown it.
fn live_board(
    replay: &awbw_replay::AwbwReplay,
    name: &str,
    seat: usize,
    keep_view: bool,
) -> LiveMatch {
    let state = awvm_awbw::initial_state(replay, &map_of(replay)).unwrap();
    live_board_at(replay, &state, name, seat, keep_view)
}

/// `replay` as a live board standing at `state`, as seat `seat` is shown it.
fn live_board_at(
    replay: &awbw_replay::AwbwReplay,
    state: &awvm::semantic::State,
    name: &str,
    seat: usize,
    keep_view: bool,
) -> LiveMatch {
    let game = &replay.games[0];
    let map = map_of(replay);
    let viewer = state.players[seat].id();
    let observation =
        awvm::semantic::observe(&awvm::semantic::AwbwVisibility, state, viewer).unwrap();
    let players = game
        .players
        .iter()
        .map(|player| LiveMatchPlayer {
            player_id: player.id.as_u32(),
            faction_id: player.faction.awbw_id().as_u8(),
        })
        .collect();
    let document = AwbrnMapDocument::from_awbw_map(
        &AwbwMap::try_from(&map).unwrap(),
        AwbrnMapMetadata {
            name: name.to_string(),
            author: "test".to_string(),
            player_count: 2,
        },
    )
    .validate()
    .unwrap();
    LiveMatch {
        map: document,
        players,
        observation,
        match_id: name.to_string(),
        index: 0,
        keep_view,
    }
}

/// Loads `board` into `app`, which is showing one, and checks each frame on
/// the way shows the board before or the board after.
fn load_without_bare_ground(
    app: &mut App,
    board: impl Into<RequestedBoard>,
    case: &str,
    changes: bool,
) {
    if !app.world().contains_resource::<GameEntered>() {
        app.init_resource::<GameEntered>();
        app.add_systems(
            OnEnter(AppState::InGame),
            |mut entered: ResMut<GameEntered>| {
                entered.0 += 1;
            },
        );
    }
    frames(app, 3);
    let before = draw_list::shown(app);
    let entered = app.world().resource::<GameEntered>().0;
    ask(app, board);
    let mut on_the_way = Vec::new();
    for _ in 0..6 {
        app.update();
        on_the_way.push(draw_list::shown(app));
    }
    let after = draw_list::shown(app);
    // The board was loaded, and the game entered again, within the frames
    // looked at: none of them was left out.
    assert!(
        app.world().resource::<Messages<BoardRequest>>().is_empty(),
        "{case}: the board was never taken up"
    );
    assert_eq!(
        app.world().resource::<GameEntered>().0,
        entered + 1,
        "{case}: the game was not entered again"
    );
    assert_eq!(
        *app.world().resource::<State<AppState>>().get(),
        AppState::InGame,
        "{case}: the game was left"
    );
    if changes {
        assert_ne!(after, before, "{case}: the board shown did not change");
    }
    for (frame, shown) in on_the_way.iter().enumerate() {
        assert!(
            *shown == before || *shown == after,
            "{case}: frame {frame} shows {} nodes, between {} before and {} after",
            shown.len(),
            before.len(),
            after.len(),
        );
    }
}

/// A hotseat handoff loads the board again as the next seat sees it, a
/// reconnect loads it again as the same seat does, and leaving a review
/// loads it over the replay. None shows a frame of bare ground.
#[test]
fn a_board_loaded_again_never_shows_bare_ground() {
    let mut app = scene_app();
    ask(&mut app, d_day_live(0, false));
    update_until_in_game(&mut app);
    // The seat seeing the board changes on a handoff, and with it the fog;
    // a reconnect shows the same board again.
    load_without_bare_ground(&mut app, d_day_live(1, false), "handoff", true);
    load_without_bare_ground(&mut app, d_day_live(1, true), "reconnect", false);
    load_without_bare_ground(&mut app, d_day_live(0, false), "handoff back", true);

    let mut app = replay_app(D_DAY);
    load_without_bare_ground(&mut app, d_day_live(0, true), "review left", true);
}

/// How many times the game has been entered.
#[derive(Resource, Default)]
struct GameEntered(usize);

/// Load `board` over the one shown, and settle on it.
fn switch_to(app: &mut App, board: impl Into<RequestedBoard>) {
    ask(app, board);
    frames(app, 2);
    update_until_in_game(app);
    frames(app, 3);
}

/// A board switched to tells the page what is still in hand, even when the
/// last board told it the same: the page forgets it as it takes up the next
/// board, and End Turn waits on it. A board sent again tells it again.
#[test]
fn a_board_switched_to_tells_its_readiness_though_the_last_told_the_same() {
    let told = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut app = scene_app();
    let sink = Arc::clone(&told);
    app.insert_resource(EventSink::<ev::TurnReadinessChanged>::new(
        move |readiness| sink.lock().unwrap().push(readiness),
    ));
    // The seat waiting on the other, with every unit spent: nothing in hand.
    let spent = |keep_view| {
        let mut board = d_day_live(1, keep_view);
        for unit in &mut board.observation.units {
            unit.action = awvm::semantic::UnitAction::Spent;
        }
        board
    };
    ask(&mut app, spent(false));
    update_until_in_game(&mut app);
    frames(&mut app, 3);
    let nothing = ev::TurnReadinessChanged {
        idle: Vec::new(),
        free_sites: 0,
        action: Some(0),
    };
    assert_eq!(*told.lock().unwrap(), std::slice::from_ref(&nothing));
    frames(&mut app, 3);
    assert_eq!(told.lock().unwrap().len(), 1, "told only as it changes");

    // Another match, with nothing in hand either.
    switch_to(&mut app, spent(false));
    assert_eq!(*told.lock().unwrap(), vec![nothing.clone(); 2]);
    switch_to(&mut app, spent(true));
    assert_eq!(*told.lock().unwrap(), vec![nothing; 3]);
}

/// The cowboy board of [`attack_aim_app`] as a live match, with Blue Moon's
/// B-Copter in reach of Amber Blossom's corner: seat 0 is Blue Moon, whose
/// turn it is, and seat 1 Amber Blossom.
fn copter_live(seat: usize, keep_view: bool) -> LiveMatch {
    let board = planner(PlayerFaction::BlueMoon, false, |planner| {
        let copter = planner
            .pointer_mut("/unitsState/201279162")
            .expect("the B-Copter in cowboy.json");
        copter["units_x"] = 3.into();
        copter["units_y"] = 3.into();
    });
    let board = live_board(&board.replay, "Cowboy", seat, keep_view);
    let turn = &board.observation.turn;
    assert_eq!(
        board.observation.recipient.as_ref() == Some(&turn.active_player),
        seat == 0,
        "seat 0 is Blue Moon's, whose turn it is"
    );
    board
}

/// What the page was last told of the exchange aimed and the unit read.
type Told = (
    Arc<std::sync::Mutex<Vec<ev::AttackPreviewChanged>>>,
    Arc<std::sync::Mutex<Vec<ev::UnitInspectionChanged>>>,
);

fn listen_for_aim_and_reading(app: &mut App) -> Told {
    let previews = Arc::new(std::sync::Mutex::new(Vec::new()));
    let readings = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = Arc::clone(&previews);
    app.insert_resource(EventSink::<ev::AttackPreviewChanged>::new(move |told| {
        sink.lock().unwrap().push(told)
    }));
    let sink = Arc::clone(&readings);
    app.insert_resource(EventSink::<ev::UnitInspectionChanged>::new(move |told| {
        sink.lock().unwrap().push(told)
    }));
    (previews, readings)
}

/// Whether the page is showing an exchange, and a reading, by what it was
/// told last.
fn shown_aim_and_reading((previews, readings): &Told) -> (bool, Option<String>) {
    let aimed = previews.lock().unwrap().last().is_some_and(|told| {
        told.preview
            .as_ref()
            .is_some_and(|preview| preview.aimed.is_some())
    });
    let read = readings
        .lock()
        .unwrap()
        .last()
        .and_then(|told| told.unit.as_ref().map(|unit| unit.name.clone()));
    (aimed, read)
}

/// A board loaded again for the same match, on a reconnect or as the next
/// seat takes a hotseat, tells the page the exchange aimed and the unit read
/// are gone: the page keeps what it was told of the match through a reload,
/// and would otherwise show the next seat the last one's forecast.
#[test]
fn a_board_loaded_again_takes_back_the_aim_and_the_reading_it_told() {
    let mut app = scene_app();
    let told = listen_for_aim_and_reading(&mut app);
    ask(&mut app, copter_live(0, false));
    update_until_in_game(&mut app);
    frames(&mut app, 3);
    let aim = |app: &mut App| {
        tap(app, Pos::new(3, 3));
        hover(app, Some(Pos::new(2, 1)));
        frames(app, 2);
    };

    for (case, again) in [
        ("reconnect", copter_live(0, true)),
        ("handoff", copter_live(1, true)),
    ] {
        switch_to(&mut app, copter_live(0, true));
        aim(&mut app);
        let (aimed, read) = shown_aim_and_reading(&told);
        assert!(aimed, "{case}: an exchange is aimed");
        assert_eq!(
            read.as_deref(),
            Some("B-Copter"),
            "{case}: the copter is read"
        );
        switch_to(&mut app, again);
        assert_eq!(
            shown_aim_and_reading(&told),
            (false, None),
            "{case}: the aim and the reading are taken back"
        );
    }

    // A unit read alone, the copter as the other seat sees it.
    switch_to(&mut app, copter_live(1, true));
    tap(&mut app, Pos::new(3, 3));
    frames(&mut app, 2);
    assert_eq!(shown_aim_and_reading(&told).1.as_deref(), Some("B-Copter"));
    switch_to(&mut app, copter_live(0, true));
    assert_eq!(shown_aim_and_reading(&told), (false, None));

    // The page leaving for another match is told in the frame that takes
    // the leave, before any board of that match comes.
    aim(&mut app);
    assert_eq!(shown_aim_and_reading(&told).1.as_deref(), Some("B-Copter"));
    leave_match_board(&mut app);
    assert_eq!(
        shown_aim_and_reading(&told),
        (false, None),
        "left for another match: the aim and the reading are taken back"
    );
}

/// What the play mode and the roster know of a match goes with it as the
/// page leaves for another: a reading left open, and the seats.
#[test]
fn a_match_left_for_another_forgets_its_reading_and_its_seats() {
    use awbrn_client::features::player_roster::PlayerRosterConfig;
    use awbrn_client::modes::play::review::{BoardReview, ReviewStep, ask_review};

    let mut app = scene_app();
    let ticket = ask(&mut app, copter_live(0, false));
    update_until_in_game(&mut app);
    assert!(ask_review(app.world_mut(), ticket, ReviewStep::Enter));
    frames(&mut app, 2);
    assert!(app.world().resource::<BoardReview>().is_active());
    assert!(app.world().contains_resource::<PlayerRosterConfig>());

    leave_match_board(&mut app);
    assert!(!app.world().resource::<BoardReview>().is_active());
    assert!(!app.world().contains_resource::<PlayerRosterConfig>());
}

/// What is drawn, by what each sprite Bevy shows is, once each; and how many
/// nodes the draw list shows, which draw the same.
fn drawn(app: &mut App) -> (Vec<String>, usize) {
    let world = app.world_mut();
    let sprites: Vec<_> = world
        .query_filtered::<(Entity, &InheritedVisibility), With<Sprite>>()
        .iter(world)
        .filter(|(_, visible)| visible.get())
        .map(|(entity, _)| entity)
        .collect();
    let mut kinds: Vec<_> = sprites.into_iter().map(|e| path(world, e)).collect();
    kinds.sort();
    kinds.dedup();
    (kinds, draw_list::shown(app).len())
}

/// Nothing drawn.
const NOTHING: (Vec<String>, usize) = (Vec::new(), 0);

/// The failures `app` tells the host of, as they are told.
fn told_failures(app: &mut App) -> Arc<std::sync::Mutex<Vec<ev::BoardFailed>>> {
    let told = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = Arc::clone(&told);
    app.insert_resource(EventSink::<ev::BoardFailed>::new(move |failed| {
        sink.lock().unwrap().push(failed);
    }));
    told
}

/// Each board `app` tells the host opened or failed, by its number, in the
/// order told.
fn told_boards(app: &mut App) -> Arc<std::sync::Mutex<Vec<(&'static str, u32)>>> {
    let told = Arc::new(std::sync::Mutex::new(Vec::new()));
    let opened = Arc::clone(&told);
    app.insert_resource(EventSink::<ev::BoardOpened>::new(move |board| {
        opened.lock().unwrap().push(("opened", board.generation));
    }));
    let failed = Arc::clone(&told);
    app.insert_resource(EventSink::<ev::BoardFailed>::new(move |board| {
        failed.lock().unwrap().push(("failed", board.generation));
    }));
    told
}

/// Updates until the game is left for no board.
fn update_until_in_menu(app: &mut App) {
    for _ in 0..5000 {
        app.update();
        if *app.world().resource::<State<AppState>>().get() == AppState::Menu {
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    panic!("the game was never left");
}

/// The boards a page can put away, each with what it draws on screen: a
/// fogged live match, an archive with a unit read, a planner board lit under
/// the mouse, and a map being drawn.
fn boards_on_screen() -> Vec<(&'static str, App)> {
    let mut live = scene_app();
    ask(&mut live, d_day_live(0, false));
    load(&mut live);

    let mut read = replay_app(D_DAY);
    set_replay_viewpoint(read.world_mut(), None, true);
    navigate(&mut read, ReplayTarget::Jump(340));
    tap(&mut read, Pos::new(15, 6));
    assert_eq!(inspection_marks(&mut read), [68, 64, 120]);

    let mut lit = planner_app(PlayerFaction::AmberBlossom, false, |_| {});
    frames(&mut lit, 2);
    hover(&mut lit, Some(Pos::new(2, 11)));
    assert_eq!(play_marks(&mut lit), [5, 0, 0, 0, 0, 0]);

    vec![
        ("live", live),
        ("replay", read),
        ("planner", lit),
        ("editor", editor_app()),
    ]
}

/// A board put away draws nothing of itself, whether the page left it for
/// another match or a board asked for in its place failed: the engine holds
/// no board, and the desktop shell, with no page over it, would otherwise
/// show the last one as though it were still in play.
#[test]
fn a_board_put_away_draws_nothing() {
    for (board, mut app) in boards_on_screen() {
        assert_ne!(drawn(&mut app), NOTHING, "{board}: the board is drawn");
        leave_match_board(&mut app);
        frames(&mut app, 2);
        assert_eq!(drawn(&mut app), NOTHING, "{board}: left for another match");
    }
    for (board, mut app) in boards_on_screen() {
        // A map that does not load, in place of the board shown.
        ask(&mut app, RequestedBoard::Preview(999_999_999));
        update_until_in_menu(&mut app);
        frames(&mut app, 2);
        assert_eq!(
            drawn(&mut app),
            NOTHING,
            "{board}: replaced by one that did not load"
        );
    }
}

/// A live match whose position cannot be set up on its map fails as it is
/// built, after the page was told it opened: the page is told it failed, by
/// its number, and nothing of it, or of the board before it, is drawn.
#[test]
fn a_live_board_that_cannot_be_set_up_fails() {
    let mut app = scene_app();
    let told = told_failures(&mut app);
    ask(&mut app, d_day_live(0, false));
    load(&mut app);
    assert_ne!(drawn(&mut app), NOTHING, "the board is drawn");

    // A seat in an army the engine does not know is no player it can set
    // the position up for.
    let mut broken = d_day_live(1, false);
    broken.players[0].faction_id = u8::MAX;
    let ticket = ask(&mut app, broken);
    update_until_in_game(&mut app);
    let failed = told.lock().unwrap().clone();
    assert_eq!(failed.len(), 1, "{failed:?}");
    assert_eq!(failed[0].generation, ticket);
    assert!(
        failed[0].reason.contains("could not be set up"),
        "{}",
        failed[0].reason
    );
    app.update();
    assert_eq!(
        *app.world().resource::<State<AppState>>().get(),
        AppState::Menu,
        "the board is left for none"
    );
    assert_eq!(
        *app.world().resource::<State<GameMode>>().get(),
        GameMode::None,
        "in no mode"
    );
    frames(&mut app, 2);
    assert_eq!(drawn(&mut app), NOTHING, "a board that could not be set up");

    // Try again: the match as it stands opens, drawn as a first board is.
    let shown = drawn(&mut app);
    ask(&mut app, d_day_live(1, false));
    load(&mut app);
    assert_ne!(drawn(&mut app), shown, "the match is drawn again");
    assert_eq!(told.lock().unwrap().len(), 1, "and did not fail");
    let mut first = scene_app();
    ask(&mut first, d_day_live(1, false));
    load(&mut first);
    assert_eq!(drawn(&mut app), drawn(&mut first));
}

/// The page is told a board that could not be set up opened, and then that
/// it failed, by the same number: it takes the failure back from the board
/// it was told opened.
#[test]
fn a_live_board_that_cannot_be_set_up_opens_and_then_fails() {
    let mut app = scene_app();
    let told = told_boards(&mut app);
    let mut broken = d_day_live(0, false);
    broken.players[0].faction_id = u8::MAX;
    let ticket = ask(&mut app, broken);
    update_until_in_game(&mut app);
    app.update();
    assert_eq!(
        *told.lock().unwrap(),
        [("opened", ticket), ("failed", ticket)]
    );
}

/// A reading open on a match's board is no part of the same match's board
/// loaded again, as after a reconnect: the reading is the board's, and the
/// page lets go of it before it asks.
#[test]
fn a_match_loaded_again_forgets_the_reading_on_the_board_it_replaces() {
    use awbrn_client::modes::play::review::{BoardReview, ReviewStep, ask_review};

    let mut app = scene_app();
    let ticket = ask(&mut app, copter_live(0, false));
    update_until_in_game(&mut app);
    assert!(ask_review(app.world_mut(), ticket, ReviewStep::Enter));
    frames(&mut app, 2);
    assert!(app.world().resource::<BoardReview>().is_active());

    let again = ask(&mut app, copter_live(0, true));
    // A step sent for the board the page left is refused.
    assert!(!ask_review(app.world_mut(), ticket, ReviewStep::Exit));
    app.update();
    update_until_in_game(&mut app);
    frames(&mut app, 2);
    assert!(!app.world().resource::<BoardReview>().is_active());
    assert!(ask_review(app.world_mut(), again, ReviewStep::Enter));
}

/// A reconnect keeps the whole map the player had open, and Back still
/// leads out of it to the view they left. Another match's board opens
/// without it.
/// Seat 0's D-Day board, zoomed in and then opened to the whole map: the
/// view Back returns to, and the whole map's.
fn open_whole_map(app: &mut App) -> (ViewTransform, ViewTransform) {
    app.insert_resource(ReducedMotion(true));
    ask(app, d_day_live(0, false));
    update_until_in_game(app);
    frames(app, 3);
    app.world_mut().write_message(CameraCommand::ZoomTo {
        scale: 3.0,
        tile: Some(Pos::new(10, 8)),
    });
    frames(app, 3);
    let zoomed = *app.world().resource::<ViewTransform>();
    app.world_mut().write_message(CameraCommand::FitBoard);
    frames(app, 3);
    let whole = *app.world().resource::<ViewTransform>();
    assert_ne!(whole, zoomed);
    assert_eq!(count::<WholeMapOutline>(app), 8);
    (zoomed, whole)
}

#[test]
fn a_board_sent_again_keeps_the_whole_map_open() {
    let mut app = scene_app();
    let (zoomed, whole) = open_whole_map(&mut app);

    switch_to(&mut app, d_day_live(0, true));
    assert_eq!(*app.world().resource::<ViewTransform>(), whole);
    assert_eq!(
        count::<WholeMapOutline>(&mut app),
        8,
        "the whole map is still open"
    );
    app.world_mut().write_message(CameraCommand::RestoreView);
    frames(&mut app, 3);
    assert_eq!(
        *app.world().resource::<ViewTransform>(),
        zoomed,
        "Back leads out"
    );
    assert_eq!(count::<WholeMapOutline>(&mut app), 0);

    // The next seat of a hotseat takes the board at the view it was left,
    // but not the whole map the last seat opened, nor its way Back.
    app.world_mut().write_message(CameraCommand::FitBoard);
    frames(&mut app, 3);
    switch_to(&mut app, d_day_live(1, true));
    assert_eq!(*app.world().resource::<ViewTransform>(), whole);
    assert_eq!(
        count::<WholeMapOutline>(&mut app),
        0,
        "the next seat opens without it"
    );
    app.world_mut().write_message(CameraCommand::RestoreView);
    frames(&mut app, 3);
    assert_eq!(
        *app.world().resource::<ViewTransform>(),
        whole,
        "Back leads nowhere"
    );

    app.world_mut().write_message(CameraCommand::FitBoard);
    frames(&mut app, 3);
    switch_to(&mut app, d_day_live(1, false));
    assert_eq!(
        count::<WholeMapOutline>(&mut app),
        0,
        "another match opens without it"
    );
}

/// A board sent again for the same seat keeps its whole map, but sent again
/// for the next seat of a hotseat before it is in place, it opens without
/// it, as the next seat's board would.
#[test]
fn a_board_still_loading_sent_again_for_the_next_seat_drops_the_whole_map() {
    let mut app = scene_app();
    let (_, whole) = open_whole_map(&mut app);

    // The same seat's board, sent again, has begun loading when the next
    // seat's comes, a frame later.
    ask(&mut app, d_day_live(0, true));
    app.update();
    switch_to(&mut app, d_day_live(1, true));
    assert_eq!(*app.world().resource::<ViewTransform>(), whole);
    assert_eq!(
        count::<WholeMapOutline>(&mut app),
        0,
        "the next seat opens without it"
    );
    app.world_mut().write_message(CameraCommand::RestoreView);
    frames(&mut app, 3);
    assert_eq!(
        *app.world().resource::<ViewTransform>(),
        whole,
        "Back leads nowhere"
    );
}

/// On a phone, the whole map kept through a reconnect is not taken for a
/// board still to be brought up to the touch floor, which would zoom it off
/// its fit and close it.
#[test]
fn a_board_sent_again_to_a_phone_keeps_the_whole_map_open() {
    let mut app = scene_app();
    app.insert_resource(PointerIsCoarse(true));
    ask(&mut app, d_day_live(0, false));
    update_until_in_game(&mut app);
    frames(&mut app, 3);
    let floor = *app.world().resource::<ViewTransform>();
    app.world_mut().write_message(CameraCommand::FitBoard);
    frames(&mut app, 3);
    let whole = *app.world().resource::<ViewTransform>();
    assert!(
        whole.scale < floor.scale,
        "the whole map is under the floor"
    );
    assert_eq!(count::<WholeMapOutline>(&mut app), 8);

    switch_to(&mut app, d_day_live(0, true));
    assert_eq!(*app.world().resource::<ViewTransform>(), whole);
    assert_eq!(
        count::<WholeMapOutline>(&mut app),
        8,
        "the whole map is still open"
    );

    // Another match's board is brought up to the floor as it opens.
    switch_to(&mut app, d_day_live(1, false));
    assert_eq!(count::<WholeMapOutline>(&mut app), 0);
    assert_eq!(app.world().resource::<ViewTransform>().scale, floor.scale);
}

/// An AWBW archive opens in its own weather, not the last board's, though
/// no transition is played to its opening: one that opens in rain after
/// snow, and one that opens clear after the rain.
#[test]
fn an_archive_opened_after_snow_opens_in_its_own_weather() {
    use awbrn_types::Weather;
    // The rout archive, with its opening weather set to rain.
    let rain = std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/scene_baseline/rout_opening_in_rain.zip"),
    )
    .unwrap();
    let mut app = replay_app(D_DAY);
    app.world_mut()
        .resource_mut::<CurrentWeather>()
        .set(Weather::Snow);
    frames(&mut app, 2);
    for (archive, opens) in [
        (RequestedBoard::replay(&rain).unwrap(), Weather::Rain),
        (replay(MISSILE_BOMB), Weather::Clear),
    ] {
        load_again(&mut app, archive);
        assert_eq!(app.world().resource::<CurrentWeather>().weather(), opens);
    }
}

/// An editor opened over a replay of another shape whose last frame fogged
/// every tile, a change the fog overlay has not read yet.
#[test]
fn an_editor_after_a_fogged_replay_opens_on_its_own_clear_grid() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
    ask(&mut app, editor_map());
    app.update();
    let dimensions = app.world().resource::<GameMap>().dimensions();
    app.world_mut()
        .resource_mut::<ViewerVisibility>()
        .reset(true, dimensions);
    update_until_in_game(&mut app);

    let world = app.world_mut();
    let alphas: Vec<_> = world
        .query_filtered::<&Sprite, With<FogOverlayTile>>()
        .iter(world)
        .map(|sprite| sprite.color.alpha())
        .collect();
    // The editor's map is 10×10.
    assert_eq!(alphas.len(), 100);
    assert!(alphas.iter().all(|alpha| *alpha == 0.0));
}

/// On a map bigger than the view, a held key steps through actions far
/// apart. The camera goes to the first and holds still while the steps come
/// faster than it could follow, then goes to the one they stopped on.
#[test]
fn replay_skimming_holds_the_camera_until_the_presses_stop() {
    let mut app = replay_app("1403019.zip");
    app.insert_resource(ReducedMotion(false));
    app.insert_resource(Viewport::from_physical(920, 708, 1.0));
    app.world_mut().write_message(CameraCommand::ZoomTo {
        scale: 2.0,
        tile: None,
    });
    frames(&mut app, 30);
    let center = |app: &App| app.world().resource::<ViewTransform>().center;

    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 30);
    let first = center(&app);
    assert_ne!(first, Vec2::ZERO, "the first step is off screen");

    // A key held at 30 repeats a second, through two days of builds and
    // captures all over the map.
    for _ in 0..22 {
        navigate(&mut app, ReplayTarget::Action(1));
        app.update();
        assert_eq!(center(&app), first);
    }
    frames(&mut app, 40);
    assert_ne!(
        center(&app),
        first,
        "the step the presses stopped on is shown"
    );
}

/// Open the planner's board on `app` and update until it shows: the last
/// board is left, and the planner's is the one that comes up.
fn open_board(app: &mut App, board: impl Into<RequestedBoard>) {
    ask(app, board);
    let mut left = false;
    for _ in 0..100 {
        app.update();
        let in_game = app
            .world()
            .get_resource::<State<AppState>>()
            .is_some_and(|state| *state.get() == AppState::InGame);
        if !in_game {
            left = true;
            break;
        }
    }
    assert!(left, "the last board was never left");
    update_until_in_game(app);
    assert_eq!(
        *app.world().resource::<State<GameMode>>().get(),
        GameMode::Game,
        "the planner's board is the one showing"
    );
}

fn effects_on_board(app: &mut App) -> usize {
    let world = app.world_mut();
    world.query::<&BoardEffect>().iter(world).count()
}

fn held_digits(app: &mut App) -> usize {
    let world = app.world_mut();
    world.query::<&HeldHealth>().iter(world).count()
}

fn advance_locked(app: &App) -> bool {
    app.world().resource::<ReplayAdvanceLock>().is_active()
}

fn units_on_board(app: &mut App) -> Vec<(Pos, String)> {
    let world = app.world_mut();
    let mut units: Vec<_> = world
        .query::<(&MapPosition, &Unit, Option<&awbrn_bevy::world::GraphicalHp>)>()
        .iter(world)
        .map(|(tile, unit, hp)| (tile.position(), format!("{:?} {hp:?}", unit.0)))
        .collect();
    units.sort_by_key(|(tile, _)| (tile.y, tile.x));
    units
}

/// A board opened while the last one was showing an action takes none of it:
/// no effect, no held digit, no lock, and no commit of the old board's
/// action into the new one.
#[test]
fn a_new_board_drops_the_beat_the_last_one_was_showing() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(405));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 3);
    assert!(advance_locked(&app), "the kill's beat is playing");
    assert!(effects_on_board(&mut app) > 0);

    open_board(&mut app, planner(PlayerFaction::OrangeStar, false, |_| {}));
    assert_eq!(effects_on_board(&mut app), 0);
    assert_eq!(held_digits(&mut app), 0);
    assert!(!advance_locked(&app));
    let opened = units_on_board(&mut app);
    frames(&mut app, 60);
    assert_eq!(
        units_on_board(&mut app),
        opened,
        "the planner's board stands"
    );
    assert!(!app.world().contains_resource::<ReplayTransitionFailed>());
}

/// A walk's lock does not outlive its board either, or the next board would
/// wait on it for good.
#[test]
fn a_new_board_drops_the_walk_the_last_one_was_showing() {
    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(794));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 2);
    assert!(advance_locked(&app), "the walk is under way");

    open_board(&mut app, planner(PlayerFaction::OrangeStar, false, |_| {}));
    frames(&mut app, 30);
    assert!(!advance_locked(&app), "the planner can present its orders");
}

/// A jump during a beat finishes it: its effects go, the held digits give
/// way, and the board is free.
#[test]
fn a_jump_during_a_beat_finishes_it() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(362));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 24);
    assert!(advance_locked(&app));
    assert!(held_digits(&mut app) > 0, "the shot has landed");

    navigate(&mut app, ReplayTarget::Jump(100));
    assert_eq!(effects_on_board(&mut app), 0);
    assert_eq!(held_digits(&mut app), 0);
    assert!(!advance_locked(&app));
    assert_eq!(app.world().resource::<ReplayState>().next_action_index, 100);
}

/// A new seat during a beat finishes it: the beat was planned from the last
/// seat's sight, and its effects would show the new one what it cannot see.
#[test]
fn a_new_viewpoint_during_a_beat_finishes_it() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(362));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 9);
    assert!(advance_locked(&app));
    assert!(effects_on_board(&mut app) > 0, "the reticle is on its way");

    let seat = app
        .world()
        .resource::<awbrn_bevy::replay::ReplayPlayerRegistry>()
        .player_id_at_index(1)
        .cloned();
    set_replay_viewpoint(app.world_mut(), seat, false);
    app.update();
    assert_eq!(effects_on_board(&mut app), 0);
    assert_eq!(held_digits(&mut app), 0);
    assert!(!advance_locked(&app));
    assert_eq!(app.world().resource::<ReplayState>().next_action_index, 363);
}

/// The frames of the effects on the board.
fn effect_frames(app: &mut App) -> Vec<awbrn_content::UiFrame> {
    let world = app.world_mut();
    world
        .query::<&BoardEffect>()
        .iter(world)
        .map(BoardEffect::frame)
        .collect()
}

/// Where each effect on the board is drawn.
fn effect_places(app: &mut App) -> Vec<Vec3> {
    let world = app.world_mut();
    world
        .query_filtered::<&Transform, With<BoardEffect>>()
        .iter(world)
        .map(|transform| transform.translation)
        .collect()
}

/// What the frames of a note on a unit are named: its HP lost or got back, or
/// its supplies.
const UNIT_NOTES: [&str; 4] = ["Healthv2/", "Effects/Plus", "Effects/Minus", "Fuel"];

/// A join takes its source off the board into the unit it joined, which is
/// no loss: nothing explodes or is marked where the source stood.
#[test]
fn a_join_shows_no_loss() {
    let archive = awbw_replay::ReplayParser::new()
        .parse(&std::fs::read(assets_root().join("replays").join(D_DAY)).unwrap())
        .unwrap();
    let join = archive
        .turns
        .iter()
        .position(|action| matches!(action, awbw_replay::turn_models::Action::Join { .. }))
        .expect("the archive holds a join") as u32;
    for reduced_motion in [true, false] {
        let mut app = replay_app(D_DAY);
        app.insert_resource(ReducedMotion(reduced_motion));
        set_replay_viewpoint(app.world_mut(), None, true);
        navigate(&mut app, ReplayTarget::Jump(join));
        navigate(&mut app, ReplayTarget::Action(1));
        let mut shown = Vec::new();
        for _ in 0..60 {
            shown.extend(effect_frames(&mut app));
            app.update();
        }
        assert!(
            shown
                .iter()
                .all(|frame| UNIT_NOTES.iter().any(|note| frame.name().starts_with(note))),
            "only the HP the join pooled is noted: {reduced_motion}, {shown:?}"
        );
        assert_eq!(
            app.world().resource::<ReplayState>().next_action_index,
            join + 1
        );
    }
}

/// With less motion a kill applies at once, under a still mark that leaves
/// on its own, and the board is never held.
#[test]
fn reduced_motion_shows_a_kill_at_once_under_a_still_mark() {
    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(405));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 1);
    assert!(!advance_locked(&app));
    assert!(
        !units_on_board(&mut app)
            .iter()
            .any(|(tile, _)| *tile == Pos::new(8, 11)),
        "the defender is gone"
    );
    use awbrn_content::UiFrame;
    let mut marks = effect_frames(&mut app);
    marks.sort_by_key(|frame| frame.index());
    let stood = effect_frames(&mut app).len();
    assert_eq!(
        marks,
        [
            UiFrame::EffectsTarget,
            UiFrame::Health1,
            UiFrame::EffectsMinus
        ],
        "the mark, and the last HP it took"
    );
    let places = effect_places(&mut app);
    frames(&mut app, 10);
    assert_eq!(effects_on_board(&mut app), stood);
    assert_eq!(effect_places(&mut app), places, "none of it moves");
    frames(&mut app, 40);
    assert_eq!(effects_on_board(&mut app), 0);
}

/// An infantry's counter at a Recon can leave its digit as it was, and the
/// counter is shown all the same: two reticles, one each way.
#[test]
fn a_light_counter_is_shown() {
    let mut app = replay_app("1403019.zip");
    app.insert_resource(ReducedMotion(false));
    navigate(&mut app, ReplayTarget::Jump(375));
    navigate(&mut app, ReplayTarget::Action(1));
    let mut reticles = Vec::new();
    for _ in 0..90 {
        app.update();
        let world = app.world_mut();
        for (entity, effect) in world.query::<(Entity, &BoardEffect)>().iter(world) {
            if effect.frame() == awbrn_content::UiFrame::EffectsTarget
                && !reticles.contains(&entity)
            {
                reticles.push(entity);
            }
        }
    }
    assert_eq!(reticles.len(), 2);
}

/// A reticle as it showed: where it set out, left to right as the attacker
/// is left of its target, and how long it showed for.
#[derive(Debug)]
struct ShownReticle {
    from_x: f32,
    lasted: Duration,
}

/// Orange Star's Infantry and Blue Moon's Md.Tank to its right.
const INFANTRY: Pos = Pos::new(12, 11);
const MD_TANK: Pos = Pos::new(13, 11);
/// Orange Star's Tank and Blue Moon's Recon to its right.
const TANK: Pos = Pos::new(14, 12);
const RECON: Pos = Pos::new(15, 12);

/// What showed when Orange Star's unit at `attacker` fired on the Blue Moon
/// unit at `target` to its right, with Blue Moon as `co` under `power`: each
/// reticle in the order they set out, whether the attacker is gone, and how
/// many explosions played.
fn planned_strike(
    attacker: Pos,
    target: Pos,
    co: AwbwCoId,
    power: CoPower,
) -> (Vec<ShownReticle>, bool, usize) {
    let root = assets_root();
    let planner =
        MovePlanner::from_slice(&std::fs::read(root.join("move_planners/cowboy.json")).unwrap())
            .unwrap();
    let players = planner.players();
    let id = |faction| {
        players
            .iter()
            .find(|player| player.faction == faction)
            .unwrap()
            .id
    };
    let replay = planner.to_replay(&PlannerSetup {
        map_id: AwbwMapId::new(186800),
        seats: vec![
            PlannerSeat {
                co_power_on: power,
                ..seat(id(PlayerFaction::BlueMoon), co)
            },
            seat(id(PlayerFaction::OrangeStar), AwbwCoId::new(1)),
        ],
        first_player: Some(id(PlayerFaction::OrangeStar)),
    });
    let mut app = scene_app();
    ask(
        &mut app,
        MovePlannerToLoad {
            replay,
            previewed_player: None,
            power_uses: Vec::new(),
        },
    );
    load(&mut app);
    app.insert_resource(ReducedMotion(false));
    frames(&mut app, 2);
    let unit = {
        let world = app.world_mut();
        world
            .query::<(&MapPosition, &UnitId)>()
            .iter(world)
            .find(|(tile, _)| tile.position() == attacker)
            .map(|(_, id)| id.0)
            .unwrap()
    };
    app.world_mut()
        .write_message(awbrn_client::PlannerEdit::Order(
            awbrn_game::GameCommand::MoveUnit {
                unit_id: awbrn_game::ServerUnitId(u64::from(unit.get())),
                path: vec![attacker.into()],
                action: Some(awbrn_game::PostMoveAction::Attack {
                    target: target.into(),
                }),
            },
        ));

    let mut reticles: Vec<(Entity, ShownReticle)> = Vec::new();
    let mut explosions = Vec::new();
    for _ in 0..90 {
        app.update();
        let world = app.world_mut();
        for (entity, effect, transform) in world
            .query::<(Entity, &BoardEffect, &Transform)>()
            .iter(world)
        {
            let frame = format!("{:?}", effect.frame());
            if effect.frame() == awbrn_content::UiFrame::EffectsTarget {
                match reticles.iter_mut().find(|(seen, _)| *seen == entity) {
                    Some((_, reticle)) => reticle.lasted += FRAME,
                    None => reticles.push((
                        entity,
                        ShownReticle {
                            from_x: transform.translation.x,
                            lasted: FRAME,
                        },
                    )),
                }
            } else if frame.contains("Explosion") && !explosions.contains(&entity) {
                explosions.push(entity);
            }
        }
    }
    let attacker_gone = !units_on_board(&mut app)
        .iter()
        .any(|(tile, _)| *tile == attacker);
    (
        reticles.into_iter().map(|(_, reticle)| reticle).collect(),
        attacker_gone,
        explosions.len(),
    )
}

/// A planned order's transitions say the Md.Tank shot back after the
/// Infantry's shot, and the beat shows it in that order: the shot from the
/// Infantry, then the quicker counter from the tank.
#[test]
fn a_planned_strike_shows_the_counter_it_drew() {
    let (reticles, _, _) = planned_strike(INFANTRY, MD_TANK, AwbwCoId::new(28), CoPower::None);
    let [shot, counter] = reticles.as_slice() else {
        panic!("a shot and a counter: {reticles:?}");
    };
    assert!(shot.from_x < counter.from_x, "{reticles:?}");
    assert!(counter.lasted < shot.lasted, "{reticles:?}");
}

/// Under Sonja's Counter Break the Recon fires on the Tank first. The
/// engagement names the Tank as the attacker and says the Recon fired first:
/// the counter shows first, at a counter's pace, then the Tank's shot.
#[test]
fn a_counter_fired_first_shows_first() {
    let (reticles, tank_gone, _) =
        planned_strike(TANK, RECON, AwbwCoId::new(18), CoPower::SuperPower);
    assert!(!tank_gone);
    let [counter, shot] = reticles.as_slice() else {
        panic!("a counter and a shot: {reticles:?}");
    };
    assert!(
        counter.from_x > shot.from_x,
        "the counter sets out from the Recon"
    );
    assert!(counter.lasted < shot.lasted, "{reticles:?}");
}

/// A counter fired first that destroys the attacker leaves it nothing to fire
/// with: it plays as the tank's one strike on the Infantry.
#[test]
fn an_attacker_destroyed_by_a_counter_fired_first_never_fires() {
    let (reticles, infantry_gone, explosions) =
        planned_strike(INFANTRY, MD_TANK, AwbwCoId::new(18), CoPower::SuperPower);
    assert!(infantry_gone, "the Md.Tank's counter destroys the Infantry");
    let [strike] = reticles.as_slice() else {
        panic!("only the tank's strike: {reticles:?}");
    };
    assert!(strike.from_x > 0.0, "it sets out from the tank");
    assert_eq!(explosions, 1);
}

/// A walk off screen waits where it starts while the camera slides to it,
/// then sets out, so the viewer sees it go.
#[test]
fn a_walk_waits_for_the_camera_that_slides_to_it() {
    let mut app = replay_app("1403019.zip");
    app.insert_resource(ReducedMotion(false));
    app.insert_resource(Viewport::from_physical(920, 708, 1.0));
    app.world_mut().write_message(CameraCommand::ZoomTo {
        scale: 2.0,
        tile: None,
    });
    frames(&mut app, 30);
    let center = |app: &App| app.world().resource::<ViewTransform>().center;
    let walker = |app: &mut App| {
        let world = app.world_mut();
        world
            .query_filtered::<(Entity, &Transform), With<awbrn_client::visuals::animation::UnitPathAnimation>>()
            .iter(world)
            .map(|(entity, transform)| (entity, transform.translation.truncate()))
            .next()
    };

    for _ in 0..80 {
        let before = center(&app);
        navigate(&mut app, ReplayTarget::Action(1));
        let Some((entity, start)) = walker(&mut app) else {
            frames(&mut app, 90);
            continue;
        };
        app.update();
        if center(&app) == before {
            frames(&mut app, 90);
            continue;
        }
        // The camera is on its way: 150 ms in, the walker has not moved.
        frames(&mut app, 8);
        assert_ne!(center(&app), before);
        let position = |app: &App| {
            app.world()
                .get::<Transform>(entity)
                .unwrap()
                .translation
                .truncate()
        };
        assert_eq!(position(&app), start, "the walk waits for the camera");
        frames(&mut app, 20);
        assert_ne!(position(&app), start, "then sets out");
        return;
    }
    panic!("no walk off screen in the first 80 actions");
}

/// A shot at a pipe seam lands as one at a unit does: a reticle from the
/// attacker and a spark on the seam. A seam it breaks goes up, and is a
/// broken seam from the explosion's peak.
#[test]
fn a_shot_at_a_pipe_seam_lands_and_breaks_it() {
    let mut app = replay_app("1403019.zip");
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    let seams: Vec<(usize, Pos, bool)> = {
        let replay = app
            .world()
            .resource::<awbrn_client::loading::LoadedReplay>()
            .0
            .awbw()
            .unwrap();
        replay
            .turns
            .iter()
            .enumerate()
            .filter_map(|(index, action)| match action {
                awbw_replay::turn_models::Action::AttackSeam {
                    attack_seam_action, ..
                } => Some((
                    index,
                    Pos::new(
                        attack_seam_action.seam_x as u8,
                        attack_seam_action.seam_y as u8,
                    ),
                    attack_seam_action.buildings_hit_points <= 0,
                )),
                _ => None,
            })
            .collect()
    };
    let &(index, seam, _) = seams
        .iter()
        .find(|(_, _, broken)| *broken)
        .expect("a seam broken in the archive");

    navigate(&mut app, ReplayTarget::Jump(index as _));
    navigate(&mut app, ReplayTarget::Action(1));
    let terrain = |app: &mut App| {
        let world = app.world_mut();
        world
            .query::<(&MapPosition, &TerrainTile)>()
            .iter(world)
            .find(|(tile, _)| tile.position() == seam)
            .map(|(_, terrain)| format!("{:?}", terrain.terrain))
            .unwrap()
    };
    let before = terrain(&mut app);
    let mut kinds: Vec<String> = Vec::new();
    let mut swapped_with = None;
    for _ in 0..240 {
        app.update();
        let world = app.world_mut();
        // What is on the board this frame: an explosion already over when
        // the seam swaps does not count as the swap's.
        let now: Vec<String> = world
            .query::<&BoardEffect>()
            .iter(world)
            .map(|effect| {
                format!("{:?}", effect.frame())
                    .trim_end_matches(char::is_numeric)
                    .to_string()
            })
            .collect();
        for kind in &now {
            if !kinds.contains(kind) {
                kinds.push(kind.clone());
            }
        }
        if swapped_with.is_none() && terrain(&mut app) != before {
            swapped_with = Some(now);
        }
    }
    let swapped_with = swapped_with.expect("the seam breaks");
    assert!(
        swapped_with.iter().any(|kind| kind.contains("Explosion")),
        "the seam is broken from the explosion's peak: {swapped_with:?}"
    );
    assert!(
        kinds.iter().any(|kind| kind == "EffectsTarget"),
        "{kinds:?}"
    );
    assert!(kinds.iter().any(|kind| kind == "EffectsHit"), "{kinds:?}");
}

/// With less motion a move shows its route a moment with the unit at its
/// start, then the unit stands at the end of it and the route fades.
#[test]
fn reduced_motion_shows_a_route_then_cuts_the_unit_to_its_end() {
    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(794));
    navigate(&mut app, ReplayTarget::Action(1));
    let (walker, start) = {
        let world = app.world_mut();
        world
            .query_filtered::<(Entity, &Transform), With<awbrn_client::visuals::animation::UnitPathAnimation>>()
            .iter(world)
            .map(|(entity, transform)| (entity, transform.translation.truncate()))
            .next()
            .expect("the move")
    };
    let position = |app: &App| {
        app.world()
            .get::<Transform>(walker)
            .unwrap()
            .translation
            .truncate()
    };
    // The route's sprites, by their opacity.
    let route = |app: &mut App| -> Vec<f32> {
        let world = app.world_mut();
        world
            .query_filtered::<&Sprite, With<awbrn_client::modes::replay::navigation::CourseArrowPiece>>()
            .iter(world)
            .map(|sprite| sprite.color.alpha())
            .collect()
    };

    frames(&mut app, 10);
    assert_eq!(position(&app), start, "the unit waits at its start");
    let shown = route(&mut app);
    assert!(!shown.is_empty(), "the route shows");

    frames(&mut app, 4);
    assert_ne!(position(&app), start, "the unit stands at the end");
    let fading = route(&mut app);
    assert!(!fading.is_empty(), "the route is still there");
    let most = |opacities: &[f32]| opacities.iter().copied().fold(0.0, f32::max);
    assert!(most(&fading) < most(&shown), "and fading: {fading:?}");

    frames(&mut app, 14);
    assert!(route(&mut app).is_empty(), "then gone");
}

/// Space plays the archive: it steps on by itself, holding between the
/// actions it shows, and a step the viewer takes stops it where they went.
/// With less motion nothing plays an action out, so a playing archive holds
/// each one that showed something for a still mark's time, and a turn
/// beginning for the page's moment: 400 and 600 ms at 2x, and half as long at 4x,
/// so the speed still sets the pace.
#[test]
fn a_still_archive_plays_each_shown_action_long_enough_to_read() {
    use awbrn_client::modes::replay::playback::{
        ReplaySpeed, set_replay_playing, set_replay_speed,
    };

    let app = replay_app(D_DAY);
    let turns = &app
        .world()
        .resource::<awbrn_client::loading::LoadedReplay>()
        .0
        .awbw()
        .unwrap()
        .turns;
    let end = turns
        .iter()
        .enumerate()
        .skip(700)
        .find(|(_, action)| matches!(action, awbw_replay::turn_models::Action::End { .. }))
        .map(|(index, _)| u32::try_from(index).unwrap())
        .unwrap();
    drop(app);

    let mut paces = Vec::new();
    for speed in [ReplaySpeed::Two, ReplaySpeed::Four] {
        let mut app = replay_app(D_DAY);
        app.insert_resource(ReducedMotion(true));
        set_replay_viewpoint(app.world_mut(), None, true);
        navigate(&mut app, ReplayTarget::Jump(end - 8));
        frames(&mut app, 4);
        let said = moments(&mut app);
        set_replay_speed(app.world_mut(), speed);
        set_replay_playing(app.world_mut(), true);

        // Each step: the frame it was taken on, whether it left marks on
        // the board, and whether it told of a turn.
        let mut steps: Vec<(usize, bool, bool)> = Vec::new();
        let mut at = app.world().resource::<ReplayState>().next_action_index;
        for frame in 0..900 {
            app.update();
            let index = app.world().resource::<ReplayState>().next_action_index;
            if index != at {
                at = index;
                steps.push((frame, false, false));
            }
            let marked = app
                .world_mut()
                .query::<&BoardEffect>()
                .iter(app.world())
                .next()
                .is_some();
            let told = !said.lock().unwrap().is_empty();
            said.lock().unwrap().clear();
            if let Some(step) = steps.last_mut() {
                step.1 |= marked;
                step.2 |= told;
            }
            if index > end + 3 {
                break;
            }
        }
        assert!(at > end + 3, "{speed:?} played on: {steps:?}");
        assert!(steps.iter().any(|step| step.1), "{speed:?}: {steps:?}");
        assert!(steps.iter().any(|step| step.2), "{speed:?}: {steps:?}");
        let mut marks = Vec::new();
        for pair in steps.windows(2) {
            let ((taken, marked, told), (next, ..)) = (pair[0], pair[1]);
            let held = FRAME * u32::try_from(next - taken).unwrap();
            if told {
                assert!(
                    held >= speed.scaled(Duration::from_millis(600)),
                    "{speed:?} turn {held:?}: {steps:?}"
                );
            } else if marked {
                assert!(
                    held >= speed.scaled(Duration::from_millis(400)),
                    "{speed:?} mark {held:?}: {steps:?}"
                );
                marks.push(held);
            }
        }
        paces.push(marks.iter().min().copied().unwrap());
    }
    // A still mark holds a playing archive about half as long at 4x.
    assert!(paces[1] * 3 < paces[0] * 2, "{paces:?}");
}

#[test]
fn space_plays_the_archive_until_the_viewer_steps() {
    use awbrn_client::modes::replay::playback::ReplayPlayback;
    use bevy::input::ButtonState;
    use bevy::input::keyboard::{Key, KeyboardInput};

    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(780));
    let index = |app: &App| app.world().resource::<ReplayState>().next_action_index;
    let window = app
        .world_mut()
        .query_filtered::<Entity, With<Window>>()
        .iter(app.world())
        .next()
        .unwrap_or(Entity::PLACEHOLDER);
    let space = |state| KeyboardInput {
        key_code: KeyCode::Space,
        logical_key: Key::Space,
        state,
        text: None,
        repeat: false,
        window,
    };
    app.world_mut().write_message(space(ButtonState::Pressed));
    app.update();
    app.world_mut().write_message(space(ButtonState::Released));
    assert!(app.world().resource::<ReplayPlayback>().playing);

    let started = index(&app);
    frames(&mut app, 240);
    let played = index(&app);
    assert!(played >= started + 3, "{started} -> {played}");

    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 2);
    assert!(!app.world().resource::<ReplayPlayback>().playing);
    let stopped = index(&app);
    frames(&mut app, 120);
    assert_eq!(
        index(&app),
        stopped,
        "the play stopped where the viewer went"
    );
}

/// The page's play key asks for the opposite of what it shows, which can be
/// Pause after a step stopped the play: the step stops a playing archive in
/// the update that takes it, before the page hears, and a pause asked of a
/// stopped archive leaves it stopped rather than playing it again.
#[test]
fn a_step_stops_the_play_at_once_and_a_pause_never_plays() {
    use awbrn_client::modes::replay::playback::{ReplayPlayback, set_replay_playing};

    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(780));
    let playing = |app: &App| app.world().resource::<ReplayPlayback>().playing;
    set_replay_playing(app.world_mut(), true);
    app.update();
    assert!(playing(&app));

    navigate(&mut app, ReplayTarget::Action(1));
    assert!(!playing(&app), "stopped in the update that took the step");
    let stopped = app.world().resource::<ReplayState>().next_action_index;
    set_replay_playing(app.world_mut(), false);
    frames(&mut app, 30);
    assert!(!playing(&app), "a pause leaves it paused");
    assert_eq!(
        app.world().resource::<ReplayState>().next_action_index,
        stopped
    );
}

/// The first action of `file` that `pick` says is one, by index.
fn first_action(app: &App, pick: impl Fn(&awbw_replay::turn_models::Action) -> bool) -> u32 {
    let replay = app
        .world()
        .resource::<awbrn_client::loading::LoadedReplay>()
        .0
        .awbw()
        .unwrap();
    let index = replay
        .turns
        .iter()
        .position(pick)
        .expect("the archive has one");
    u32::try_from(index).unwrap()
}

type Moments = Arc<std::sync::Mutex<Vec<ev::BoardMoment>>>;

/// The moments the board told the page of, from now on.
fn moments(app: &mut App) -> Moments {
    let said = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = Arc::clone(&said);
    app.insert_resource(EventSink::<ev::BoardMoment>::new(move |moment| {
        sink.lock().unwrap().push(moment);
    }));
    said
}

fn power_rings(app: &mut App) -> usize {
    ring_spots(app).len()
}

/// Where each power ring on the board is, in whole world units.
fn ring_spots(app: &mut App) -> Vec<(i32, i32)> {
    use awbrn_content::UiFrame;
    app.world_mut()
        .query::<&BoardEffect>()
        .iter(app.world())
        .filter(|effect| {
            matches!(
                effect.frame(),
                UiFrame::EffectsPowerSelectCircle
                    | UiFrame::EffectsPowerSelect0
                    | UiFrame::EffectsPowerSelect1
                    | UiFrame::EffectsPowerSelect2
                    | UiFrame::EffectsPowerSelect3
                    | UiFrame::EffectsPowerSelect4
                    | UiFrame::EffectsPowerSelect5
                    | UiFrame::EffectsPowerSelect6
                    | UiFrame::EffectsPowerSelect7
            )
        })
        .map(|effect| {
            let at = effect.position();
            (at.x.round() as i32, at.y.round() as i32)
        })
        .collect()
}

/// D-Day at 320×240, watched from the seat whose turn it is: the board, its
/// first power, and the corners of its map.
fn power_app() -> (App, u32, [Pos; 4]) {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    app.insert_resource(Viewport::from_physical(320, 240, 1.0));
    set_replay_viewpoint(app.world_mut(), None, true);
    let power = first_action(&app, |action| {
        matches!(action, awbw_replay::turn_models::Action::Power(_))
    });
    let (width, height) = {
        let map = app.world().resource::<GameMap>();
        (map.width(), map.height())
    };
    let corners = [
        Pos::new(0, 0),
        Pos::new(width - 1, 0),
        Pos::new(0, height - 1),
        Pos::new(width - 1, height - 1),
    ];
    (app, power, corners)
}

/// Stand before `power`, zoomed in on `corner`.
fn stand_before_power(app: &mut App, power: u32, corner: Pos) {
    navigate(app, ReplayTarget::Jump(power));
    frames(app, 30);
    app.world_mut().write_message(CameraCommand::ZoomTo {
        scale: 3.0,
        tile: Some(corner),
    });
    frames(app, 30);
}

/// A power whose army is all out of view: the camera slides to the army
/// first, the page is told of the power once it is there, and the rings
/// follow over the army the viewer sees.
#[test]
fn a_power_out_of_view_frames_its_army_before_it_is_told_and_rings() {
    let in_view = |app: &App, (x, y): (i32, i32)| {
        let view = app.world().resource::<ViewTransform>();
        let viewport = app.world().resource::<Viewport>();
        let at = view.world_to_viewport(viewport, Vec2::new(x as f32, y as f32));
        at.cmpge(Vec2::ZERO).all() && at.cmple(viewport.size).all()
    };
    let (mut app, power, corners) = power_app();
    let app = &mut app;
    let mut framed = 0;
    for corner in corners {
        stand_before_power(app, power, corner);
        let before = app.world().resource::<ViewTransform>().center;
        let said = moments(app);
        navigate(app, ReplayTarget::Action(1));
        let mut frame = 0;
        while said.lock().unwrap().is_empty() {
            assert_eq!(power_rings(app), 0, "{corner:?}: rung before it is told");
            frames(app, 1);
            frame += 1;
            assert!(frame < 60, "{corner:?}: never told");
        }
        let at_rings = app.world().resource::<ViewTransform>().center;
        while power_rings(app) == 0 {
            frames(app, 1);
            frame += 1;
            assert!(frame < 80, "{corner:?}: no ring");
        }
        assert_eq!(said.lock().unwrap().len(), 1, "{corner:?}: told once");
        let mut seen = 0;
        while power_rings(app) > 0 {
            let spots = ring_spots(app);
            seen += spots.iter().filter(|&&spot| in_view(app, spot)).count();
            frames(app, 1);
        }
        assert!(seen > 0, "{corner:?}: no ring in view");
        assert_eq!(
            app.world().resource::<ViewTransform>().center,
            at_rings,
            "{corner:?}: the camera is still once the power is told"
        );
        if at_rings != before {
            framed += 1;
        }
    }
    assert!(framed > 0, "the army was in view from every corner");
}

/// A power left while the camera slides to its army, by a step back from
/// the page or the arrow key, or by a jump on, is not told of: the viewer
/// never saw it. A step on finishes it, and it is told then, once.
#[test]
fn a_power_left_before_its_rings_is_not_told() {
    use bevy::input::ButtonState;
    use bevy::input::keyboard::{Key, KeyboardInput};

    #[derive(Debug, Clone, Copy)]
    enum Away {
        Back,
        ArrowLeft,
        JumpOn,
        StepOn,
    }
    let (mut app, power, corners) = power_app();
    let app = &mut app;
    let mut left_sliding = 0;
    for (away, told) in [
        (Away::Back, 0),
        (Away::ArrowLeft, 0),
        (Away::JumpOn, 0),
        (Away::StepOn, 1),
    ] {
        for corner in corners {
            stand_before_power(app, power, corner);
            let said = moments(app);
            navigate(app, ReplayTarget::Action(1));
            frames(app, 1);
            if !said.lock().unwrap().is_empty() {
                // The army was in view: the power was told at once.
                continue;
            }
            left_sliding += 1;
            match away {
                Away::Back => navigate(app, ReplayTarget::Action(-1)),
                Away::JumpOn => navigate(app, ReplayTarget::Jump(power + 4)),
                Away::StepOn => navigate(app, ReplayTarget::Action(1)),
                Away::ArrowLeft => {
                    let window = app
                        .world_mut()
                        .query_filtered::<Entity, With<Window>>()
                        .iter(app.world())
                        .next()
                        .unwrap_or(Entity::PLACEHOLDER);
                    app.world_mut().write_message(KeyboardInput {
                        key_code: KeyCode::ArrowLeft,
                        logical_key: Key::ArrowLeft,
                        state: ButtonState::Pressed,
                        text: None,
                        repeat: false,
                        window,
                    });
                    app.update();
                }
            }
            frames(app, 60);
            assert_eq!(
                said.lock().unwrap().len(),
                told,
                "{corner:?}, {away:?}: the moments told"
            );
        }
    }
    assert!(left_sliding >= 4, "the army was in view from every corner");
}

/// Every unit a power at `power` rings, watched from the seat whose turn it
/// is when `follows`, else watching every army.
fn rung(archive: &str, power: u32, follows: bool) -> std::collections::BTreeSet<(i32, i32)> {
    let mut app = replay_app(archive);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, follows);
    navigate(&mut app, ReplayTarget::Jump(power));
    frames(&mut app, 30);
    navigate(&mut app, ReplayTarget::Action(1));
    let mut spots = std::collections::BTreeSet::new();
    for _ in 0..60 {
        frames(&mut app, 1);
        spots.extend(ring_spots(&mut app));
    }
    spots
}

/// A viewer watching every army of a fogged archive sees the whole of the
/// army whose power went up rung, as its own seat does: no more, and none
/// of its units lost to another seat's fog.
#[test]
fn a_power_rings_the_same_army_for_everyone_as_for_its_own_seat() {
    // Fogged, with powers by both seats: the second seat's army is fogged
    // from the first's.
    let archive = "replay_1633458_fog-omitted-hp.zip";
    let app = replay_app(archive);
    let powers: Vec<u32> = app
        .world()
        .resource::<awbrn_client::loading::LoadedReplay>()
        .0
        .awbw()
        .unwrap()
        .turns
        .iter()
        .enumerate()
        .filter(|(_, action)| matches!(action, awbw_replay::turn_models::Action::Power(_)))
        .map(|(index, _)| u32::try_from(index).unwrap())
        .collect();
    drop(app);
    assert!(powers.len() > 1, "{powers:?}");
    for power in powers {
        let own = rung(archive, power, true);
        assert!(own.len() > 1, "{power}: {own:?}");
        assert_eq!(rung(archive, power, false), own, "the power at {power}");
    }
}

/// A power is told to the page and rings its army, the rings crossing it
/// together, and holds the board until they are over. With less motion it is
/// still told, but rings nothing and holds nothing. How long the rings take
/// is the beat's own tests'.
#[test]
fn a_power_is_told_and_rings_its_army_unless_motion_is_reduced() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    let power = first_action(&app, |action| {
        matches!(action, awbw_replay::turn_models::Action::Power(_))
    });
    navigate(&mut app, ReplayTarget::Jump(power));
    frames(&mut app, 30);
    let said = moments(&mut app);

    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 2);
    let moment = said.lock().unwrap().first().copied().expect("a moment");
    assert!(
        matches!(
            moment.kind,
            ev::BoardMomentKind::Power | ev::BoardMomentKind::SuperPower
        ),
        "{moment:?}"
    );
    let mut most = 0;
    let mut frame = 0;
    while app.world().resource::<ReplayAdvanceLock>().is_active() {
        most = most.max(power_rings(&mut app));
        frames(&mut app, 1);
        frame += 1;
        assert!(frame < 60, "the power still holds the board");
    }
    assert!(most > 1, "the rings overlap as they cross the army: {most}");
    assert_eq!(power_rings(&mut app), 0);

    // With less motion the page still names the power; the board rings
    // nothing and holds nothing.
    navigate(&mut app, ReplayTarget::Jump(power));
    frames(&mut app, 30);
    app.insert_resource(ReducedMotion(true));
    said.lock().unwrap().clear();
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 1);
    assert_eq!(said.lock().unwrap().len(), 1);
    assert_eq!(power_rings(&mut app), 0);
    assert!(!app.world().resource::<ReplayAdvanceLock>().is_active());
}

#[test]
fn a_turn_that_begins_is_told_with_its_day_and_seat_but_not_on_a_jump() {
    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    let end = first_action(&app, |action| {
        matches!(action, awbw_replay::turn_models::Action::End { .. })
    });
    let said = moments(&mut app);
    navigate(&mut app, ReplayTarget::Jump(end + 1));
    frames(&mut app, 4);
    assert!(said.lock().unwrap().is_empty(), "a jump is not a moment");

    navigate(&mut app, ReplayTarget::Jump(end));
    frames(&mut app, 4);
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 4);
    let state = app.world().resource::<ReplayState>();
    let player = state.active_player_id.clone().unwrap();
    let day = state.day;
    let said = said.lock().unwrap();
    assert_eq!(
        *said,
        vec![ev::BoardMoment {
            kind: ev::BoardMomentKind::Turn,
            day,
            player_id: awbrn_client::features::event_bus::js_player_id(&player),
            // The first army's turn passes to the second on the same day.
            new_day: false,
            // An archive opens at 2×, where a moment lasts 600 ms.
            lasts_ms: 600,
        }]
    );
}

/// What a step on 1403019 at `index` showed, and the board after it.
struct Walk {
    /// Where its walker stood, frame by frame.
    spots: Vec<Vec2>,
    /// How many frames it held the board.
    held: usize,
    /// The unit that walked, if one did.
    walker: Option<Entity>,
    app: App,
}

/// Take the step on 1403019 at `index` from `seat` (`None` for the seat
/// whose turn it is, when `follows`, else every army).
fn walk_at(index: u32, seat: Option<&str>, follows: bool) -> Walk {
    let mut app = replay_app("1403019.zip");
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(
        app.world_mut(),
        seat.map(awvm::semantic::PlayerId::from),
        follows,
    );
    navigate(&mut app, ReplayTarget::Jump(index));
    frames(&mut app, 30);
    navigate(&mut app, ReplayTarget::Action(1));
    let mut walk = Walk {
        spots: Vec::new(),
        held: 0,
        walker: None,
        app,
    };
    while walk.app.world().resource::<ReplayAdvanceLock>().is_active() {
        let world = walk.app.world_mut();
        let walking = world
            .query_filtered::<(Entity, &Transform), With<awbrn_client::visuals::animation::UnitPathAnimation>>()
            .iter(world)
            .map(|(entity, transform)| (entity, transform.translation.truncate()))
            .next();
        if let Some((entity, spot)) = walking {
            walk.walker = Some(entity);
            if walk.spots.last() != Some(&spot) {
                walk.spots.push(spot);
            }
        }
        walk.held += 1;
        assert!(walk.held < 300, "the step still holds the board");
        walk.app.update();
    }
    walk
}

/// Where the unit with the archive's id `id` stands.
fn unit_spot(app: &mut App, id: u32) -> Vec2 {
    let world = app.world_mut();
    world
        .query::<(&UnitId, &Transform)>()
        .iter(world)
        .find(|(unit, _)| unit.0 == awvm::semantic::UnitId::new(id))
        .map(|(_, transform)| transform.translation.truncate())
        .expect("the unit is on the board")
}

/// A unit boarding a transport walks its archived course to the transport's
/// tile and then goes aboard, for its own seat and for a viewer watching
/// every army; a seat that cannot see it walk sees no course.
#[test]
fn a_unit_walks_aboard_its_transport_and_no_fogged_seat_sees_the_way() {
    const LOAD: u32 = 730;
    for follows in [true, false] {
        let walk = walk_at(LOAD, None, follows);
        assert!(
            walk.spots.len() >= 3,
            "follows {follows}: walked {:?}",
            walk.spots
        );
        assert!(walk.held >= 10, "follows {follows}: held {}", walk.held);
        let walker = walk.walker.expect("a walker");
        assert!(
            walk.app.world().get::<CarriedBy>(walker).is_some(),
            "follows {follows}: it went aboard"
        );
    }
    let walk = walk_at(LOAD, Some("3279740"), false);
    assert!(walk.spots.is_empty(), "a fogged seat saw {:?}", walk.spots);
}

/// A unit unloaded steps off its transport onto its tile, for its own seat
/// and for a viewer watching every army.
#[test]
fn a_unit_unloaded_steps_off_its_transport() {
    const UNLOAD: u32 = 796;
    const TRANSPORT: u32 = 174_953_789;
    const CARGO: u32 = 175_794_546;
    for follows in [true, false] {
        let mut walk = walk_at(UNLOAD, None, follows);
        let (first, last) = (walk.spots.first().copied(), walk.spots.last().copied());
        assert_eq!(
            first,
            Some(unit_spot(&mut walk.app, TRANSPORT)),
            "follows {follows}: it set out from the transport"
        );
        assert_eq!(
            last,
            Some(unit_spot(&mut walk.app, CARGO)),
            "follows {follows}: it ended on its tile"
        );
        assert_ne!(first, last, "follows {follows}: it moved");
    }
}

/// A playing archive holds a step that only changes a unit the viewer
/// sees, though nothing walks or plays: here a repair, which the board
/// shows only in the unit's HP.
#[test]
fn a_repair_holds_a_playing_archive_like_any_step_with_something_to_read() {
    use awbrn_client::modes::replay::playback::{
        ReplaySpeed, set_replay_playing, set_replay_speed,
    };
    const REPAIR: u32 = 507;
    let mut app = replay_app("replay_1633458_fog-omitted-hp.zip");
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(REPAIR));
    frames(&mut app, 30);
    set_replay_speed(app.world_mut(), ReplaySpeed::Four);
    set_replay_playing(app.world_mut(), true);
    let index = |app: &App| app.world().resource::<ReplayState>().next_action_index;
    app.update();
    assert_eq!(index(&app), REPAIR + 1, "the play took the repair");
    let mut stood = 0;
    while index(&app) == REPAIR + 1 {
        app.update();
        stood += 1;
        assert!(stood < 300);
    }
    assert!(
        FRAME * u32::try_from(stood).unwrap() >= ReplaySpeed::Four.hold(),
        "the repair stood {stood} frames"
    );
}

/// A turn can end without an `End` action, as one a player's clock ran out
/// on does: on 1403019 the turns that begin at 540 and 559 follow one. The
/// turn passes as the next army's first action is taken, the page is told
/// whose turn it is, and a viewer following the turn watches that army.
#[test]
fn a_turn_that_ended_on_the_clock_passes_to_the_next_army() {
    const BEGINS: u32 = 540;
    let mut app = replay_app("1403019.zip");
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    let active = |app: &App| {
        app.world()
            .resource::<ReplayState>()
            .active_player_id
            .clone()
    };
    navigate(&mut app, ReplayTarget::Jump(BEGINS));
    frames(&mut app, 30);
    assert_eq!(
        active(&app),
        Some(awvm::semantic::PlayerId::from("3277011"))
    );
    let said = moments(&mut app);

    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 2);
    assert_eq!(
        active(&app),
        Some(awvm::semantic::PlayerId::from("3279740"))
    );
    let told = said
        .lock()
        .unwrap()
        .first()
        .copied()
        .expect("a turn is told");
    assert_eq!(told.kind, ev::BoardMomentKind::Turn);
    assert_eq!(told.day, 8);
    assert_eq!(told.player_id, 3_279_740);

    // The army's moves are watched from its own seat: 544 walks.
    navigate(&mut app, ReplayTarget::Jump(544));
    frames(&mut app, 30);
    navigate(&mut app, ReplayTarget::Action(1));
    assert!(
        app.world().resource::<ReplayAdvanceLock>().is_active(),
        "the move walks"
    );

    // A jump past the next such turn lands with its army holding it.
    navigate(&mut app, ReplayTarget::Jump(561));
    frames(&mut app, 30);
    assert_eq!(
        active(&app),
        Some(awvm::semantic::PlayerId::from("3277095"))
    );
}
