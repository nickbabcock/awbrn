//! What Bevy draws, per scene, as text: the net that porting each visual to
//! backend-neutral scene components must leave byte-identical.

#[path = "scene_baseline/extract.rs"]
mod extract;

use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use awbrn_bevy::MapPosition;
use awbrn_bevy::world::{CurrentWeather, GameMap, TerrainTile, Unit, UnitId};
use awbrn_client::core::AppState;
use awbrn_client::core::coords::tile_center_world_position;
use awbrn_client::core::view::{ViewTransform, Viewport};
use awbrn_client::features::ReducedMotion;
use awbrn_client::features::input::{
    KeyboardCursor, PointerGesture, PointerGestureKind, TileCursor,
};
use awbrn_client::modes::editor::EditorTile;
use awbrn_client::modes::planner::{
    AreaStrikeBadge, AreaStrikeHighlight, AreaStrikeOutline, AreaStrikeShade,
};
use awbrn_client::modes::play::inspect::{
    InspectionFireOutline, InspectionMoveGlass, InspectionVisionOutline,
};
use awbrn_client::modes::play::{
    AttackTargetHighlight, AttackTargetReticle, BuildableSiteHighlight, DestinationGhost,
    DropAimGhost, DropTargetHighlight, MoveRangeHighlight, ProposedPathArrow,
};
use awbrn_client::modes::replay::controls::set_replay_viewpoint;
use awbrn_client::modes::replay::timeline::{ReplayNavigate, ReplayTarget};
use awbrn_client::render::fog_overlay::FogOverlayTile;
use awbrn_client::render::map::MapBackdrop;
use awbrn_client::render::units::{OverlayKind, OverlayVisual};
use awbrn_client::{self as ev, EventSink};
use awbrn_client::{
    AwbrnPlugin, EditorCommand, EditorCommandQueue, MapAssetPathResolver, MovePlannerToLoad,
    PendingEditorMap, PlannerAfterStrikes, ReplayToLoad, StaticAssetPathResolver,
};
use awbrn_map::editor::{Brush, ResizeAnchor, Symmetry};
use awbrn_map::{AwbwMap, AwbwMapData, Pos};
use awbrn_render_bevy::BevyRenderPlugin;
use awbrn_types::{AwbwTerrain, FactionCode, PlayerFaction, PropertyKind, VisualHp};
use awbw_replay::AwbwGamePlayerId;
use awbw_replay::game_models::CoPower;
use awbw_replay::move_planner::{MovePlanner, PlannerSeat, PlannerSetup};
use awbw_types::{AwbwCoId, AwbwMapId};
use bevy::asset::RenderAssetUsages;
use bevy::image::ImageSampler;
use bevy::mesh::VertexAttributeValues;
use bevy::prelude::*;
use bevy::render::render_resource::{Extent3d, TextureDimension, TextureFormat};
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

const MISSING_TEXTURES: &str = "scene-baseline-missing/";

/// Points every texture at nothing, so a checkout with generated textures
/// draws the same as one without.
struct NoTextures;

impl StaticAssetPathResolver for NoTextures {
    fn resolve_path(&self, logical_path: &str) -> String {
        format!("{MISSING_TEXTURES}{logical_path}")
    }
}

fn scene_app() -> App {
    scene_app_with(())
}

fn scene_app_with<M>(plugins: impl bevy::app::Plugins<M>) -> App {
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
        AwbrnPlugin::new(Arc::new(FixtureMaps)).with_static_asset_resolver(Arc::new(NoTextures)),
        BevyRenderPlugin,
    ))
    .add_plugins(plugins);
    // The visibility pass bounds meshes, and the backdrop is one.
    app.init_asset::<Mesh>()
        .init_asset::<bevy::mesh::skinning::SkinnedMeshInverseBindposes>()
        .init_asset::<ColorMaterial>();
    // Some board answers are only worked out for a page that listens, so
    // every event the web client hears is heard here too.
    macro_rules! sinks {
        ($($payload:ty),* $(,)?) => {
            $(app.insert_resource(EventSink::<$payload>::new(|_| {}));)*
        };
    }
    sinks!(
        ev::NewDay,
        ev::UnitMoved,
        ev::UnitBuilt,
        ev::TileSelected,
        ev::TileHoverChanged,
        ev::ProductionOptionsChanged,
        ev::MoveCommandRequested,
        ev::UnloadCommandRequested,
        ev::DeleteUnitCommandRequested,
        ev::UnitActionsChanged,
        ev::TurnReadinessChanged,
        ev::EndTurnRequested,
        ev::UnitInspectionChanged,
        ev::AttackPreviewChanged,
        ev::MapDimensions,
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
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO))
        .insert_resource(ReducedMotion(true))
        .insert_resource(Viewport::from_physical(1280, 720, 1.0));
    app
}

/// Loading waits on the map asset, so it is pumped with the clock stopped:
/// however many frames it takes, the board starts at time zero.
fn load(app: &mut App) {
    app.update();
    let texture = app
        .world()
        .resource::<AssetServer>()
        .get_path_id(format!("{MISSING_TEXTURES}textures/tiles.png"))
        .expect("the terrain sheet is requested at startup")
        .typed::<Image>();
    app.world_mut()
        .resource_mut::<Assets<Image>>()
        .insert(texture, terrain_sheet())
        .unwrap();
    for _ in 0..5000 {
        app.update();
        let in_game = app
            .world()
            .get_resource::<State<AppState>>()
            .is_some_and(|state| *state.get() == AppState::InGame);
        if in_game {
            app.update();
            app.insert_resource(TimeUpdateStrategy::ManualDuration(FRAME));
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    panic!("the board never finished loading");
}

/// A terrain sheet whose every texel differs, so the backdrop the board cuts
/// from it is told apart by its pixels.
fn terrain_sheet() -> Image {
    let width = awbrn_content::TILESHEET_COLUMNS * awbrn_content::TERRAIN_SPRITE_WIDTH;
    let height = awbrn_content::TILESHEET_ROWS * awbrn_content::TERRAIN_SPRITE_HEIGHT;
    let data = (0..height)
        .flat_map(|y| {
            (0..width)
                .flat_map(move |x| [x as u8, y as u8, ((x >> 8) | ((y >> 8) << 2)) as u8, 255])
        })
        .collect();
    Image::new(
        Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        data,
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::default(),
    )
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
    let world = app.world();
    let center = tile_center_world_position(tile, world.resource::<GameMap>()).to_vec2();
    let viewport = world
        .resource::<ViewTransform>()
        .world_to_viewport(world.resource::<Viewport>(), center);
    app.world_mut().write_message(PointerGesture {
        kind: PointerGestureKind::Tap,
        viewport,
        delta: Vec2::ZERO,
        tile: Some(tile),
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
    let text = format!("{:.*}", decimals, scaled.round() * step);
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

/// An image by the path it was asked for, or by its pixels and how they are
/// sampled when it was made in memory.
fn image_name(world: &World, image: &Handle<Image>) -> String {
    if *image == Handle::default() {
        return "blank".to_string();
    }
    if let Some(path) = world.resource::<AssetServer>().get_path(image.id()) {
        let path = path.to_string();
        return path
            .strip_prefix(MISSING_TEXTURES)
            .unwrap_or(&path)
            .to_string();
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
        "textures/ui.png" => awbrn_content::UI_ATLAS_FRAMES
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
    if let Some(id) = e.get::<UnitId>() {
        return format!("Unit u{}{tile}", id.0);
    }
    if e.contains::<Unit>() {
        return format!("Unit{tile}");
    }
    if e.contains::<TerrainTile>() {
        return format!("Terrain{tile}");
    }
    if let Some(overlay) = e.get::<OverlayVisual>() {
        let kind = match overlay.kind {
            OverlayKind::Health => "Health",
            OverlayKind::StatusCorner => "StatusCorner",
        };
        return kind.to_string();
    }
    if let Some(shade) = e.get::<AreaStrikeShade>() {
        return format!("AreaStrikeShade hits={}", shade.hits);
    }
    if let Some(badge) = e.get::<AreaStrikeBadge>() {
        return format!("AreaStrikeBadge {}", badge.number);
    }
    let markers: [(bool, &str); 16] = [
        (e.contains::<FogOverlayTile>(), "Fog"),
        (e.contains::<TileCursor>(), "TileCursor"),
        (e.contains::<MapBackdrop>(), "MapBackdrop"),
        (e.contains::<MoveRangeHighlight>(), "MoveRangeHighlight"),
        (
            e.contains::<AttackTargetHighlight>(),
            "AttackTargetHighlight",
        ),
        (e.contains::<AttackTargetReticle>(), "AttackTargetReticle"),
        (e.contains::<ProposedPathArrow>(), "ProposedPathArrow"),
        (e.contains::<DestinationGhost>(), "DestinationGhost"),
        (e.contains::<DropAimGhost>(), "DropAimGhost"),
        (e.contains::<DropTargetHighlight>(), "DropTargetHighlight"),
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
        (e.contains::<InspectionMoveGlass>(), "InspectionMoveGlass"),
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
        let _ = write!(line, " size={}", vec2(size));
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

/// A mesh by the rect its vertices span, and the material it is drawn with.
fn mesh_line(world: &World, entity: Entity) -> String {
    let e = world.entity(entity);
    let mesh = e
        .get::<Mesh2d>()
        .and_then(|mesh| world.resource::<Assets<Mesh>>().get(&mesh.0));
    let positions = mesh.and_then(|mesh| mesh.attribute(Mesh::ATTRIBUTE_POSITION));
    let mut line = match positions {
        Some(VertexAttributeValues::Float32x3(points)) => {
            let (min, max) = points.iter().fold(
                (Vec2::splat(f32::MAX), Vec2::splat(f32::MIN)),
                |(min, max), p| {
                    (
                        min.min(Vec2::new(p[0], p[1])),
                        max.max(Vec2::new(p[0], p[1])),
                    )
                },
            );
            let corner = |p: Vec2| format!("({},{})", round_to(p.x, 1e-3), round_to(p.y, 1e-3));
            format!("mesh {}..{}", corner(min), corner(max))
        }
        _ => "mesh ?".to_string(),
    };
    let material = e
        .get::<MeshMaterial2d<ColorMaterial>>()
        .and_then(|material| world.resource::<Assets<ColorMaterial>>().get(&material.0));
    match material {
        Some(material) => {
            let texture = material
                .texture
                .as_ref()
                .map_or("none".to_string(), |image| image_name(world, image));
            let uv = material.uv_transform;
            let _ = write!(
                line,
                " {} {texture} uv=({},{},{},{})+{} {:?}",
                color(material.color),
                round(uv.matrix2.x_axis.x),
                round(uv.matrix2.x_axis.y),
                round(uv.matrix2.y_axis.x),
                round(uv.matrix2.y_axis.y),
                vec2(uv.translation),
                material.alpha_mode,
            );
        }
        None => line.push_str(" material?"),
    }
    line
}

fn camera_line(world: &mut World) -> String {
    let mut cameras = world.query_filtered::<(&GlobalTransform, &Projection), With<Camera>>();
    let lines: Vec<_> = cameras
        .iter(world)
        .map(|(global, projection)| {
            let scale = match projection {
                Projection::Orthographic(orthographic) => round(orthographic.scale),
                _ => "?".to_string(),
            };
            format!("camera {} scale={scale}", transform(global))
        })
        .collect();
    lines.join("\n")
}

/// Everything drawn, sorted by what it is rather than by entity.
fn render_scene(app: &mut App) -> String {
    let world = app.world_mut();
    let mut drawn = world.query_filtered::<Entity, Or<(With<Sprite>, With<Mesh2d>)>>();
    let entities: Vec<_> = drawn.iter(world).collect();
    let mut rows: Vec<_> = entities
        .into_iter()
        .map(|entity| {
            let global = world
                .get::<GlobalTransform>(entity)
                .copied()
                .unwrap_or_default();
            let body = match world.get::<Sprite>(entity) {
                Some(sprite) => sprite_line(world, entity, sprite),
                None => mesh_line(world, entity),
            };
            let line = format!("{body} {} {}", shown(world, entity), transform(&global));
            (path(world, entity), global.translation(), line)
        })
        .collect();
    // Top to bottom, then left to right, within each kind of sprite.
    rows.sort_by(|a, b| {
        (a.0.cmp(&b.0))
            .then(fixed(b.1.y).total_cmp(&fixed(a.1.y)))
            .then(fixed(a.1.x).total_cmp(&fixed(b.1.x)))
            .then(a.2.cmp(&b.2))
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
    for (key, _, line) in rows {
        let _ = writeln!(out, "{key} | {line}");
    }
    out
}

fn replay_app(file: &str) -> App {
    load_replay(scene_app(), file)
}

fn load_replay(mut app: App, file: &str) -> App {
    let bytes = std::fs::read(assets_root().join("replays").join(file)).unwrap();
    app.insert_resource(ReplayToLoad(bytes));
    load(&mut app);
    app
}

fn navigate(app: &mut App, target: ReplayTarget) {
    app.world_mut().write_message(ReplayNavigate { target });
    app.update();
}

const D_DAY: &str = "replay_1578186_d-day_2026-01-14.zip";
const MISSILE_BOMB: &str = "replay_1699315_missle-bomb_2026-07-28.zip";

#[test]
fn replay_fog_opening() {
    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    frames(&mut app, 10);
    hover(&mut app, Some(Pos::new(3, 4)));
    insta::assert_snapshot!(render_scene(&mut app));
}

/// Status corners, HP digits and spent units, and a tapped unit read out.
/// With full motion, a lone warning is off in odd seconds, as here.
#[test]
fn replay_fog_midgame() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(ReducedMotion(false));
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(340));
    frames(&mut app, 70);
    tap(&mut app, Pos::new(15, 6));
    insta::assert_snapshot!(render_scene(&mut app));
}

/// A walk heading left, flipped, with its straight course arrows revealing.
#[test]
fn replay_walk() {
    let mut app = replay_app(D_DAY);
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(129));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 2);
    insta::assert_snapshot!(render_scene(&mut app));
}

#[test]
fn replay_snow() {
    let mut app = replay_app(MISSILE_BOMB);
    app.world_mut()
        .resource_mut::<CurrentWeather>()
        .set(awbrn_types::Weather::Snow);
    frames(&mut app, 10);
    insta::assert_snapshot!(render_scene(&mut app));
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

/// The cowboy planner board, Blue Moon as Rachel, with `first` to move as Andy
/// unless it is Blue Moon.
fn planner_app(first: PlayerFaction, preview: bool) -> App {
    load_planner(scene_app(), first, preview)
}

fn load_planner(mut app: App, first: PlayerFaction, preview: bool) -> App {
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
    let mut seats = vec![seat(id(PlayerFaction::BlueMoon), AwbwCoId::new(28))];
    if first != PlayerFaction::BlueMoon {
        seats.push(seat(id(first), AwbwCoId::new(1)));
    }
    let replay = planner.to_replay(&PlannerSetup {
        map_id: AwbwMapId::new(186800),
        seats,
        first_player: Some(id(first)),
    });
    app.insert_resource(MovePlannerToLoad {
        replay,
        previewed_player: preview.then(|| awvm_awbw::player_id(id(PlayerFaction::BlueMoon))),
        power_uses: Vec::new(),
    });
    load(&mut app);
    app
}

/// Blue Moon's strikes shown while Amber Blossom plays, and a lit airport.
#[test]
fn planner_strikes() {
    let mut app = planner_app(PlayerFaction::AmberBlossom, true);
    app.insert_resource(PlannerAfterStrikes(true));
    frames(&mut app, 4);
    hover(&mut app, Some(Pos::new(2, 11)));
    insta::assert_snapshot!(render_scene(&mut app));
}

/// A selected unit's reach and attack targets, and a route aimed at one.
#[test]
fn planner_attack_aim() {
    let mut app = planner_app(PlayerFaction::BlueMoon, false);
    frames(&mut app, 2);
    tap(&mut app, Pos::new(15, 13));
    hover(&mut app, Some(Pos::new(13, 15)));
    insta::assert_snapshot!(render_scene(&mut app));
}

/// A T-Copter moved, and its Mech aimed at a landing tile.
#[test]
fn planner_drop_aim() {
    let mut app = planner_app(PlayerFaction::RedFire, false);
    frames(&mut app, 2);
    tap(&mut app, Pos::new(13, 21));
    tap(&mut app, Pos::new(12, 19));
    hover(&mut app, Some(Pos::new(12, 18)));
    insta::assert_snapshot!(render_scene(&mut app));
}

fn editor_app() -> App {
    load_editor(scene_app())
}

fn load_editor(mut app: App) -> App {
    let map: AwbwMapData =
        serde_json::from_slice(&std::fs::read(assets_root().join("maps/187835.json")).unwrap())
            .unwrap();
    app.insert_resource(PendingEditorMap(AwbwMap::try_from(&map).unwrap()));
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
                position: Pos::new(1, 1),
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
