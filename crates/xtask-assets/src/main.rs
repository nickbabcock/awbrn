use anyhow::{Context, Result, anyhow};
use awbrn_types::{PlayerFaction, Unit};
use awbw_types::AwbwUnitKind;
use image::{ImageReader, RgbaImage};
use indexmap::IndexMap;
use oxipng::{InFile, Options, OutFile};
use rectangle_pack::{
    GroupedRectsToPlace, PackedLocation, RectToInsert, TargetBin, contains_smallest_box,
    pack_rects, volume_heuristic,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use strum::VariantArray;
use walkdir::WalkDir;

const TILESHEET_COLUMNS: u32 = 64;
const UNITSHEET_COLUMNS: u32 = 64;
const UNIT_SPRITESHEET_BLEED: u32 = 1;
const CO_PORTRAIT_COLUMNS: u32 = 8;
const CO_PORTRAIT_WIDTH: u32 = 32;
const CO_PORTRAIT_HEIGHT: u32 = 32;
const LOGO_COLUMNS: u32 = 10;
const LOGO_WIDTH: u32 = 14;
const LOGO_HEIGHT: u32 = 14;

#[derive(Debug, Clone, Copy)]
struct SpritesheetBuild {
    columns: u32,
    rows: u32,
    cell_width: u32,
    cell_height: u32,
    padding_x: u32,
    padding_y: u32,
    offset_x: u32,
    offset_y: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum WeatherKind {
    Clear,
    Snow,
    Rain,
}

impl WeatherKind {
    const ALL: [WeatherKind; 3] = [WeatherKind::Clear, WeatherKind::Snow, WeatherKind::Rain];

    fn as_rust(&self) -> &'static str {
        match self {
            WeatherKind::Clear => "Clear",
            WeatherKind::Snow => "Snow",
            WeatherKind::Rain => "Rain",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum FactionKey {
    Neutral,
    Player(String),
}

impl FactionKey {
    fn as_rust(&self) -> String {
        match self {
            FactionKey::Neutral => "Faction::Neutral".to_string(),
            FactionKey::Player(name) => format!("Faction::Player(PlayerFaction::{name})"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum PropertyKind {
    Airport,
    Base,
    City,
    ComTower,
    HQ,
    Lab,
    Port,
}

impl PropertyKind {
    fn as_rust(&self) -> &'static str {
        match self {
            PropertyKind::Airport => "Airport",
            PropertyKind::Base => "Base",
            PropertyKind::City => "City",
            PropertyKind::ComTower => "ComTower",
            PropertyKind::HQ => "HQ",
            PropertyKind::Lab => "Lab",
            PropertyKind::Port => "Port",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum TerrainKey {
    StubbyMountain,
    Plain,
    Mountain,
    Wood,
    Reef,
    River(String),
    Road(String),
    Bridge(String),
    Sea(String),
    Shoal(String),
    Property {
        kind: PropertyKind,
        faction: FactionKey,
    },
    Pipe(String),
    PipeSeam(String),
    PipeRubble(String),
    MissileSilo(String),
    Teleporter,
}

impl TerrainKey {
    fn sort_key(&self) -> String {
        match self {
            TerrainKey::StubbyMountain => "0000-stubby".to_string(),
            TerrainKey::Plain => "0001-plain".to_string(),
            TerrainKey::Mountain => "0002-mountain".to_string(),
            TerrainKey::Wood => "0003-wood".to_string(),
            TerrainKey::Reef => "0004-reef".to_string(),
            TerrainKey::River(name) => format!("river-{name}"),
            TerrainKey::Road(name) => format!("road-{name}"),
            TerrainKey::Bridge(name) => format!("bridge-{name}"),
            TerrainKey::Sea(name) => format!("sea-{name}"),
            TerrainKey::Shoal(name) => format!("shoal-{name}"),
            TerrainKey::Property { kind, faction } => format!("property-{:?}-{:?}", kind, faction),
            TerrainKey::Pipe(name) => format!("pipe-{name}"),
            TerrainKey::PipeSeam(name) => format!("pipeseam-{name}"),
            TerrainKey::PipeRubble(name) => format!("piperubble-{name}"),
            TerrainKey::MissileSilo(name) => format!("missilesilo-{name}"),
            TerrainKey::Teleporter => "teleporter".to_string(),
        }
    }

    fn rust_pattern(&self) -> String {
        match self {
            TerrainKey::StubbyMountain => "GraphicalTerrain::StubbyMoutain".to_string(),
            TerrainKey::Plain => "GraphicalTerrain::Plain".to_string(),
            TerrainKey::Mountain => "GraphicalTerrain::Mountain".to_string(),
            TerrainKey::Wood => "GraphicalTerrain::Wood".to_string(),
            TerrainKey::Reef => "GraphicalTerrain::Reef".to_string(),
            TerrainKey::River(name) => format!("GraphicalTerrain::River(RiverType::{name})"),
            TerrainKey::Road(name) => format!("GraphicalTerrain::Road(RoadType::{name})"),
            TerrainKey::Bridge(name) => format!("GraphicalTerrain::Bridge(BridgeType::{name})"),
            TerrainKey::Sea(name) => format!("GraphicalTerrain::Sea(SeaDirection::{name})"),
            TerrainKey::Shoal(name) => format!("GraphicalTerrain::Shoal(ShoalDirection::{name})"),
            TerrainKey::Property { kind, faction } => match kind {
                PropertyKind::HQ => match faction {
                    FactionKey::Player(name) => {
                        format!("GraphicalTerrain::Property(Property::HQ(PlayerFaction::{name}))")
                    }
                    FactionKey::Neutral => {
                        panic!("Neutral HQ is not supported when generating spritesheet")
                    }
                },
                _ => format!(
                    "GraphicalTerrain::Property(Property::{}({}))",
                    kind.as_rust(),
                    faction.as_rust()
                ),
            },
            TerrainKey::Pipe(name) => format!("GraphicalTerrain::Pipe(PipeType::{name})"),
            TerrainKey::PipeSeam(name) => {
                format!("GraphicalTerrain::PipeSeam(PipeSeamType::{name})")
            }
            TerrainKey::PipeRubble(name) => {
                format!("GraphicalTerrain::PipeRubble(PipeRubbleType::{name})")
            }
            TerrainKey::MissileSilo(name) => {
                format!("GraphicalTerrain::MissileSilo(MissileSiloStatus::{name})")
            }
            TerrainKey::Teleporter => "GraphicalTerrain::Teleporter".to_string(),
        }
    }
}

#[derive(Debug, Clone)]
enum TextureSource {
    Classic,
    Aw2,
    Custom(PathBuf),
}

#[derive(Debug, Clone)]
struct WeatherTexture {
    texture_key: String,
    source: TextureSource,
}

#[derive(Debug, Clone)]
struct WeatherTextures {
    clear: WeatherTexture,
    snow: Option<WeatherTexture>,
    rain: Option<WeatherTexture>,
}

#[derive(Debug, Clone)]
struct TileMetadata {
    awbw_id: u16,
    terrain: TerrainKey,
    textures: WeatherTextures,
    frames: u8,
    frame_timings: Vec<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct SpriteIndex {
    start_index: u16,
    frames: u8,
}

#[derive(Debug)]
struct UiSprite {
    name: String,
    image: RgbaImage,
    width: u32,
    height: u32,
}

#[derive(Debug, Serialize)]
struct UiAtlasSize {
    width: u32,
    height: u32,
}

#[derive(Debug, Serialize)]
struct UiAtlasSprite {
    name: String,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

#[derive(Debug, Serialize)]
struct UiAtlasData {
    size: UiAtlasSize,
    sprites: Vec<UiAtlasSprite>,
}

#[derive(Debug, Deserialize)]
struct CountryEntry {
    #[serde(rename = "AWBWID")]
    awbw_id: u8,
    code: String,
    name: String,
    #[serde(rename = "faceDirection")]
    face_direction: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FactionCatalogEntry {
    id: u8,
    code: String,
    display_name: String,
    faces_right: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FactionCatalogData {
    factions: Vec<FactionCatalogEntry>,
}

#[derive(Debug, Clone)]
struct FactionMetadataEntry {
    faction: PlayerFaction,
    awbw_id: u8,
    code: String,
    name: String,
    faces_right: bool,
}

#[derive(Debug, Deserialize)]
struct TextureSet {
    #[serde(rename = "Clear")]
    clear: String,
    #[serde(rename = "Rain")]
    rain: Option<String>,
    #[serde(rename = "Snow")]
    snow: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TileEntry {
    #[serde(rename = "AWBWID")]
    awbw_id: u16,
    #[serde(rename = "TerrainType")]
    _terrain_type: String,
    #[serde(rename = "Textures")]
    textures: TextureSet,
}

#[derive(Debug, Deserialize)]
struct BuildingEntry {
    #[serde(rename = "AWBWID")]
    awbw_id: u16,
    #[serde(rename = "BuildingType")]
    building_type: String,
    #[serde(rename = "CountryID")]
    country_id: Option<u16>,
    #[serde(default, rename = "frames")]
    frames: Vec<u32>,
    #[serde(rename = "Textures")]
    textures: TextureSet,
}

#[derive(Debug, Deserialize, Clone)]
struct UnitAnimationEntry {
    #[serde(rename = "Texture")]
    texture: String,
    #[serde(rename = "Frames")]
    frames: Vec<u16>,
}

#[derive(Debug, Deserialize, Clone)]
struct UnitEntry {
    #[serde(rename = "Name")]
    _name: String,
    #[serde(rename = "IdleAnimation")]
    idle: UnitAnimationEntry,
    #[serde(rename = "MoveUpAnimation")]
    move_up: UnitAnimationEntry,
    #[serde(rename = "MoveDownAnimation")]
    move_down: UnitAnimationEntry,
    #[serde(rename = "MoveSideAnimation")]
    move_side: UnitAnimationEntry,
}

#[derive(Debug, Deserialize)]
struct CombatOfficerEntry {
    #[serde(rename = "Name")]
    name: String,
    #[serde(rename = "AWBWID")]
    awbw_id: u32,
}

#[derive(Debug, Clone)]
struct UnitDefinition {
    unit: Unit,
    idle: UnitAnimationEntry,
    move_up: UnitAnimationEntry,
    move_down: UnitAnimationEntry,
    move_side: UnitAnimationEntry,
}

#[derive(Debug, Clone, Copy)]
struct FactionDefinition {
    faction: PlayerFaction,
    folder: &'static str,
}

#[derive(Debug, Clone)]
struct CoPortraitDefinition {
    awbw_id: u32,
    display_name: String,
    key: String,
    image_path: PathBuf,
}

#[derive(Debug, Serialize)]
struct CoPortraitAtlasEntry {
    index: u32,
    key: String,
    #[serde(rename = "displayName")]
    display_name: String,
    #[serde(rename = "awbwId")]
    awbw_id: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

#[derive(Debug, Serialize)]
struct CoPortraitAtlasData {
    size: UiAtlasSize,
    #[serde(rename = "cellWidth")]
    cell_width: u32,
    #[serde(rename = "cellHeight")]
    cell_height: u32,
    columns: u32,
    rows: u32,
    portraits: Vec<CoPortraitAtlasEntry>,
}

#[derive(Debug, Serialize)]
struct TerrainAtlasManifest {
    sheet: TerrainAtlasSheet,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerrainAtlasSheet {
    columns: u32,
    rows: u32,
    cell_width: u32,
    cell_height: u32,
}

#[derive(Debug, Serialize)]
struct UnitAtlasManifest {
    sheet: UnitAtlasSheet,
    #[serde(rename = "framesPerFaction")]
    frames_per_faction: u16,
    factions: Vec<UnitAtlasFactionEntry>,
    units: Vec<UnitAtlasUnitEntry>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UnitAtlasSheet {
    columns: u32,
    rows: u32,
    cell_width: u32,
    cell_height: u32,
    padding_x: u32,
    padding_y: u32,
    offset_x: u32,
    offset_y: u32,
}

#[derive(Debug, Serialize)]
struct UnitAtlasFactionEntry {
    id: u8,
    index: u16,
}

#[derive(Debug, Serialize)]
struct UnitAtlasUnitEntry {
    key: String,
    #[serde(rename = "baseOffset")]
    base_offset: u16,
}

const UNIT_FACTIONS: [FactionDefinition; 20] = [
    FactionDefinition {
        faction: PlayerFaction::AcidRain,
        folder: "AcidRain",
    },
    FactionDefinition {
        faction: PlayerFaction::AmberBlossom,
        folder: "AmberBlossom",
    },
    FactionDefinition {
        faction: PlayerFaction::AzureAsteroid,
        folder: "AzureAsteroid",
    },
    FactionDefinition {
        faction: PlayerFaction::BlackHole,
        folder: "BlackHole",
    },
    FactionDefinition {
        faction: PlayerFaction::BlueMoon,
        folder: "BlueMoon",
    },
    FactionDefinition {
        faction: PlayerFaction::BrownDesert,
        folder: "BrownDesert",
    },
    FactionDefinition {
        faction: PlayerFaction::CobaltIce,
        folder: "CobaltIce",
    },
    FactionDefinition {
        faction: PlayerFaction::GreenEarth,
        folder: "GreenEarth",
    },
    FactionDefinition {
        faction: PlayerFaction::GreySky,
        folder: "GreySky",
    },
    FactionDefinition {
        faction: PlayerFaction::JadeSun,
        folder: "JadeSun",
    },
    FactionDefinition {
        faction: PlayerFaction::NoirEclipse,
        folder: "NoirEclipse",
    },
    FactionDefinition {
        faction: PlayerFaction::OrangeStar,
        folder: "OrangeStar",
    },
    FactionDefinition {
        faction: PlayerFaction::PinkCosmos,
        folder: "PinkCosmos",
    },
    FactionDefinition {
        faction: PlayerFaction::PurpleLightning,
        folder: "PurpleLightning",
    },
    FactionDefinition {
        faction: PlayerFaction::RedFire,
        folder: "RedFire",
    },
    FactionDefinition {
        faction: PlayerFaction::SilverClaw,
        folder: "SilverClaw",
    },
    FactionDefinition {
        faction: PlayerFaction::TealGalaxy,
        folder: "TealGalaxy",
    },
    FactionDefinition {
        faction: PlayerFaction::UmberWilds,
        folder: "UmberWilds",
    },
    FactionDefinition {
        faction: PlayerFaction::WhiteNova,
        folder: "WhiteNova",
    },
    FactionDefinition {
        faction: PlayerFaction::YellowComet,
        folder: "YellowComet",
    },
];

fn main() -> Result<()> {
    let args: Vec<String> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("tiles") => run_tiles(),
        Some("units") => run_units(),
        Some("ui") => run_ui(),
        Some("logos") => run_logos(),
        Some("factions") => run_factions(),
        Some("co") | Some("co-portraits") => run_co_portraits(),
        _ => {
            eprintln!(
                "Usage: {} [tiles|units|ui|logos|factions|co]",
                args.first().map(String::as_str).unwrap_or("xtask-assets")
            );
            std::process::exit(1);
        }
    }
}

fn run_tiles() -> Result<()> {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let assets_root = repo_root.join("assets/AWBW-Replay-Player/AWBWApp.Resources");
    let tiles_path = assets_root.join("Json/Tiles.json");
    let buildings_path = assets_root.join("Json/Buildings.json");
    let textures_classic = assets_root.join("Textures/Map/Classic");
    let textures_aw2 = assets_root.join("Textures/Map/AW2");
    let stubby_path = repo_root.join("assets/textures/stubby.png");
    let stubby_snow_path = repo_root.join("assets/textures/stubby-snow.png");
    let tilesheet_path = repo_root.join("assets/textures/tiles.png");
    let terrain_manifest_path = repo_root.join("assets/data/terrain_atlas_manifest.json");
    let generated_dir = repo_root.join("crates/awbrn-content/src/generated");

    let tiles_map: BTreeMap<String, TileEntry> = load_json_map(&tiles_path)?;
    let buildings_map: BTreeMap<String, BuildingEntry> = load_json_map(&buildings_path)?;

    let mut tiles = Vec::new();

    for (name, entry) in tiles_map {
        let terrain = terrain_from_tile(&name, &entry)?;
        tiles.push(TileMetadata {
            awbw_id: entry.awbw_id,
            terrain,
            textures: WeatherTextures {
                clear: WeatherTexture {
                    texture_key: entry.textures.clear,
                    source: TextureSource::Classic,
                },
                snow: entry.textures.snow.map(|texture_key| WeatherTexture {
                    texture_key,
                    source: TextureSource::Classic,
                }),
                rain: entry.textures.rain.map(|texture_key| WeatherTexture {
                    texture_key,
                    source: TextureSource::Classic,
                }),
            },
            frames: 1,
            frame_timings: vec![300],
        });
    }

    for (name, entry) in buildings_map {
        let Some(terrain) = terrain_from_building(&name, &entry)? else {
            continue;
        };
        let frames = if entry.frames.is_empty() {
            1
        } else {
            entry
                .frames
                .len()
                .try_into()
                .map_err(|_| anyhow!("Animation frames exceed 255 for {name}"))?
        };

        let frame_timings = if entry.frames.is_empty() {
            vec![300] // Default for non-animated
        } else {
            entry.frames.clone()
        };

        tiles.push(TileMetadata {
            awbw_id: entry.awbw_id,
            terrain,
            textures: WeatherTextures {
                clear: WeatherTexture {
                    texture_key: entry.textures.clear,
                    source: TextureSource::Aw2,
                },
                snow: entry.textures.snow.map(|texture_key| WeatherTexture {
                    texture_key,
                    source: TextureSource::Aw2,
                }),
                rain: entry.textures.rain.map(|texture_key| WeatherTexture {
                    texture_key,
                    source: TextureSource::Aw2,
                }),
            },
            frames,
            frame_timings,
        });
    }

    tiles.push(TileMetadata {
        awbw_id: 0,
        terrain: TerrainKey::StubbyMountain,
        textures: WeatherTextures {
            clear: WeatherTexture {
                texture_key: "stubby".to_string(),
                source: TextureSource::Custom(stubby_path),
            },
            snow: Some(WeatherTexture {
                texture_key: "stubby-snow".to_string(),
                source: TextureSource::Custom(stubby_snow_path),
            }),
            rain: None,
        },
        frames: 1,
        frame_timings: vec![300],
    });

    let mut terrain_map = HashMap::new();
    for tile in tiles {
        let terrain = tile.terrain.clone();
        if terrain_map.insert(terrain.clone(), tile).is_some() {
            return Err(anyhow!("Duplicate terrain mapping for {:?}", terrain));
        }
    }

    add_sea_alias(&mut terrain_map, "E_S", "S_E")?;
    add_sea_alias(&mut terrain_map, "E_W", "W_E")?;

    let mut ordered_tiles: Vec<TileMetadata> = terrain_map.values().cloned().collect();
    ordered_tiles.sort_by(|a, b| {
        a.awbw_id
            .cmp(&b.awbw_id)
            .then_with(|| a.terrain.sort_key().cmp(&b.terrain.sort_key()))
    });

    let mut sprite_indices: HashMap<(TerrainKey, WeatherKind), SpriteIndex> = HashMap::new();
    let mut clear_frames = Vec::new();
    let mut snow_frames = Vec::new();
    let mut rain_frames = Vec::new();

    let mut clear_index: u16 = 0;
    for tile in &ordered_tiles {
        let sprite = SpriteIndex {
            start_index: clear_index,
            frames: tile.frames,
        };
        sprite_indices.insert((tile.terrain.clone(), WeatherKind::Clear), sprite);
        clear_index += tile.frames as u16;
        add_frames(
            &mut clear_frames,
            &textures_classic,
            &textures_aw2,
            tile,
            WeatherKind::Clear,
        )?;
    }

    let mut snow_index = clear_index;
    for tile in &ordered_tiles {
        if tile.textures.snow.is_some() {
            let sprite = SpriteIndex {
                start_index: snow_index,
                frames: tile.frames,
            };
            sprite_indices.insert((tile.terrain.clone(), WeatherKind::Snow), sprite);
            snow_index += tile.frames as u16;
            add_frames(
                &mut snow_frames,
                &textures_classic,
                &textures_aw2,
                tile,
                WeatherKind::Snow,
            )?;
        }
    }

    let mut rain_index = snow_index;
    for tile in &ordered_tiles {
        if tile.textures.rain.is_some() {
            let sprite = SpriteIndex {
                start_index: rain_index,
                frames: tile.frames,
            };
            sprite_indices.insert((tile.terrain.clone(), WeatherKind::Rain), sprite);
            rain_index += tile.frames as u16;
            add_frames(
                &mut rain_frames,
                &textures_classic,
                &textures_aw2,
                tile,
                WeatherKind::Rain,
            )?;
        }
    }

    let mut all_frames = Vec::new();
    all_frames.extend(clear_frames);
    all_frames.extend(snow_frames);
    all_frames.extend(rain_frames);

    // Terrain fills its own frame, so an opaque border is correct here.
    let tilesheet = build_spritesheet(
        &all_frames,
        &tilesheet_path,
        TILESHEET_COLUMNS,
        0,
        SpriteRepair::None,
    )?;
    optimize_png(&tilesheet_path)?;

    let tilesheet_rows = tilesheet.rows;
    write_terrain_atlas_manifest(tilesheet, &terrain_manifest_path)?;

    fs::create_dir_all(&generated_dir).context("Creating generated output directory")?;
    let spritesheet_rs = generated_dir.join("spritesheet_index.rs");
    let spritesheet_contents = render_spritesheet_index(
        &ordered_tiles,
        &sprite_indices,
        TILESHEET_COLUMNS,
        tilesheet_rows,
    );
    write_if_changed(&spritesheet_rs, spritesheet_contents)
        .context("Writing spritesheet_index.rs")?;

    // Generate terrain animation data
    let terrain_anim_rs = generated_dir.join("terrain_animation_data.rs");
    let terrain_anim_contents = render_terrain_animation_data(&ordered_tiles);
    write_if_changed(&terrain_anim_rs, terrain_anim_contents)
        .context("Writing terrain_animation_data.rs")?;

    Ok(())
}

fn run_units() -> Result<()> {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let assets_root = repo_root.join("assets/AWBW-Replay-Player/AWBWApp.Resources");
    let units_path = assets_root.join("Json/Units.json");
    let textures_root = assets_root.join("Textures/Units");
    let unitsheet_path = repo_root.join("assets/textures/units.png");
    let spent_unitsheet_path = repo_root.join("assets/textures/units_spent.png");
    let units_manifest_path = repo_root.join("assets/data/unit_atlas_manifest.json");
    let generated_dir = repo_root.join("crates/awbrn-content/src/generated");

    validate_unit_faction_order()?;

    let units_in_order = load_units_in_order(&units_path)?;
    let unit_definitions = build_unit_definitions(units_in_order)?;

    let unit_frame_paths = collect_unit_frames(&unit_definitions, &textures_root)?;
    let unitsheet = build_spritesheet(
        &unit_frame_paths,
        &unitsheet_path,
        UNITSHEET_COLUMNS,
        UNIT_SPRITESHEET_BLEED,
        SpriteRepair::FlattenedBackground,
    )?;
    optimize_png(&unitsheet_path)?;
    let spent_rows = build_spent_unit_sheet(
        &unitsheet_path,
        unitsheet,
        &unit_definitions,
        &spent_unitsheet_path,
    )?;
    optimize_png(&spent_unitsheet_path)?;

    fs::create_dir_all(&generated_dir).context("Creating generated output directory")?;
    let units_rs = generated_dir.join("unit_animation_data.rs");
    let units_contents = render_unit_animation_data(&unit_definitions, unitsheet, spent_rows);
    write_if_changed(&units_rs, units_contents).context("Writing unit_animation_data.rs")?;
    write_unit_atlas_manifest(&unit_definitions, unitsheet, &units_manifest_path)?;

    Ok(())
}

/// The sheet a unit that cannot act is drawn from: each army's units in
/// their first idle frame, the only pose a spent unit holds, in the unit
/// sheet's cells and order, shaded as `spent_unit_texel` says.
///
/// Baked rather than tinted, as neither renderer has a shader of its own for
/// it. Returns the sheet's rows; its cells are laid out as the unit sheet's.
fn build_spent_unit_sheet(
    unitsheet_path: &Path,
    unitsheet: SpritesheetBuild,
    units: &[UnitDefinition],
    output_path: &Path,
) -> Result<u32> {
    let source = load_rgba_image(unitsheet_path)?;
    let frames_per_faction: u32 = units
        .iter()
        .map(|unit| unit_definition_total_frames(unit) as u32)
        .sum();
    let idle_frames: Vec<u32> = (0..UNIT_FACTIONS.len() as u32)
        .flat_map(|faction| {
            compute_unit_base_offsets(units)
                .into_iter()
                .map(move |(_, offset)| faction * frames_per_faction + u32::from(offset))
        })
        .collect();

    let columns = unitsheet.columns;
    let rows = (idle_frames.len() as u32).div_ceil(columns);
    // A cell with its bleed on every side.
    let block_width = unitsheet.cell_width + unitsheet.padding_x;
    let block_height = unitsheet.cell_height + unitsheet.padding_y;
    let mut sheet = RgbaImage::new(columns * block_width, rows * block_height);
    for (slot, frame) in idle_frames.into_iter().enumerate() {
        let slot = slot as u32;
        let block = image::imageops::crop_imm(
            &source,
            frame % columns * block_width,
            frame / columns * block_height,
            block_width,
            block_height,
        );
        image::imageops::replace(
            &mut sheet,
            &*block,
            i64::from(slot % columns * block_width),
            i64::from(slot / columns * block_height),
        );
    }
    for texel in sheet.pixels_mut() {
        texel.0 = awbrn_content::spent_unit_texel(texel.0);
    }
    sheet
        .save(output_path)
        .with_context(|| format!("Saving spent unit sheet to {}", output_path.display()))?;
    Ok(rows)
}

fn run_ui() -> Result<()> {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let assets_root = repo_root.join("assets/AWBW-Replay-Player/AWBWApp.Resources");
    let ui_root = assets_root.join("Textures/UI");
    let effects_root = assets_root.join("Textures/Effects");
    let atlas_path = repo_root.join("assets/textures/ui.png");
    let data_path = repo_root.join("assets/data/ui_atlas.json");
    let generated_path = repo_root.join("crates/awbrn-content/src/generated/ui_atlas.rs");

    let mut sprites = collect_ui_sprites(&ui_root)?;
    let effect_sprites = collect_ui_effect_sprites(&effects_root)?;
    sprites.extend(effect_sprites);
    sprites.extend(collect_explosion_sprites(&effects_root.join("Explosion"))?);
    sprites.extend(hit_spark_sprites());
    let power_sprites = collect_co_power_sprites(&assets_root.join("Textures/CO"))?;
    sprites.extend(power_sprites);
    sprites.sort_by(|a, b| a.name.cmp(&b.name));
    let (atlas_width, atlas_height, packed) = pack_ui_sprites(&sprites)?;
    let mut placements: HashMap<String, (u32, u32)> = packed
        .into_iter()
        .map(|(name, location)| (name, (location.x(), location.y())))
        .collect();
    // Frames added since the sheet was packed go in rows beneath it, so
    // every frame already on it keeps its place and its index.
    let mut appended = collect_power_select_sprites(&effects_root.join("PowerSelect"))?;
    appended.extend(count_sign_sprites());
    appended.extend(blast_sprites());
    let (atlas_width, atlas_height) =
        append_ui_rows(&appended, atlas_width, atlas_height, &mut placements);
    sprites.extend(appended);

    build_ui_atlas(
        &sprites,
        &placements,
        &atlas_path,
        atlas_width,
        atlas_height,
    )?;
    optimize_png(&atlas_path)?;

    let data = ui_atlas_data(&sprites, &placements, atlas_width, atlas_height)?;
    write_ui_atlas_data(&data, &data_path)?;
    write_if_changed(&generated_path, render_ui_atlas_frames(&data)?)
        .context("Writing ui_atlas.rs")?;

    Ok(())
}

fn run_logos() -> Result<()> {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let countries_path =
        repo_root.join("assets/AWBW-Replay-Player/AWBWApp.Resources/Json/Countries.json");
    let logos_root = repo_root.join("assets/logos");
    let sheet_path = repo_root.join("assets/textures/logos.png");

    let countries = load_countries_in_order(&countries_path)?;

    // Checked-in source logos were downloaded from:
    // https://awbw.amarriner.com/terrain/aw2/{code}logo.gif
    let paths = collect_logo_paths(&countries, &logos_root)?;
    let spritesheet = build_spritesheet(&paths, &sheet_path, LOGO_COLUMNS, 0, SpriteRepair::None)?;
    validate_logo_dimensions(spritesheet)?;
    optimize_png(&sheet_path)?;

    Ok(())
}

fn run_factions() -> Result<()> {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let countries_path =
        repo_root.join("assets/AWBW-Replay-Player/AWBWApp.Resources/Json/Countries.json");
    let json_output_path = repo_root.join("assets/data/factions.json");
    let rust_output_path = repo_root.join("crates/awbw-types/src/generated/factions.rs");

    let countries = load_countries_in_order(&countries_path)?;
    let metadata = build_faction_metadata(&countries)?;

    write_faction_catalog_json(&metadata, &json_output_path)?;
    write_generated_faction_lookup(&metadata, &rust_output_path)?;

    Ok(())
}

fn run_co_portraits() -> Result<()> {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let assets_root = repo_root.join("assets/AWBW-Replay-Player/AWBWApp.Resources");
    let co_json_path = assets_root.join("Json/COs.json");
    let co_textures_root = assets_root.join("Textures/CO");
    let sheet_path = repo_root.join("assets/textures/co_portraits.png");
    let data_path = repo_root.join("assets/data/co_portraits.json");
    let generated_dir = repo_root.join("crates/awbrn-content/src/generated");

    let co_map: BTreeMap<String, CombatOfficerEntry> = load_json_map(&co_json_path)?;
    let portraits = collect_co_portraits(&co_map, &co_textures_root)?;
    let paths = portraits
        .iter()
        .map(|portrait| portrait.image_path.clone())
        .collect::<Vec<_>>();
    let spritesheet = build_spritesheet(
        &paths,
        &sheet_path,
        CO_PORTRAIT_COLUMNS,
        0,
        SpriteRepair::None,
    )?;
    optimize_png(&sheet_path)?;

    write_full_co_art(
        &portraits,
        &co_textures_root,
        &repo_root.join("assets/textures/co_full"),
    )?;

    let co_portrait_data = build_co_portrait_data(&portraits, spritesheet)?;
    write_co_portrait_data(&co_portrait_data, &data_path)?;

    fs::create_dir_all(&generated_dir).context("Creating generated output directory")?;
    let generated_path = generated_dir.join("co_portraits.rs");
    write_if_changed(
        &generated_path,
        render_co_portrait_lookup(&portraits, spritesheet),
    )
    .context("Writing co_portraits.rs")?;

    Ok(())
}

/// Each commander's full-body picture, one file each under its key, so a page
/// loads only the commanders it draws. "No CO" has no picture.
fn write_full_co_art(
    portraits: &[CoPortraitDefinition],
    co_textures_root: &Path,
    out_dir: &Path,
) -> Result<()> {
    fs::create_dir_all(out_dir).context("Creating the full CO art directory")?;
    for portrait in portraits {
        let source = co_textures_root.join(format!("{}-Full.png", portrait.display_name));
        if !source.exists() {
            continue;
        }
        let output = out_dir.join(format!("{}.png", portrait.key));
        fs::copy(&source, &output)
            .with_context(|| format!("Copying full CO art {}", source.display()))?;
        optimize_png(&output)?;
    }
    Ok(())
}

fn collect_ui_sprites(ui_root: &Path) -> Result<Vec<UiSprite>> {
    let mut sprites = Vec::new();

    for entry in WalkDir::new(ui_root).into_iter().filter_map(Result::ok) {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("png") {
            continue;
        }
        let relative = path
            .strip_prefix(ui_root)
            .with_context(|| format!("Resolving relative path for {}", path.display()))?;
        if relative
            .components()
            .next()
            .is_some_and(|component| component.as_os_str() == "Power")
        {
            continue;
        }
        if relative
            .components()
            .next()
            .is_some_and(|component| component.as_os_str() == "Health")
        {
            continue;
        }
        let name = relative.to_string_lossy().replace('\\', "/");

        let rgba = load_rgba_image(path)?;
        let (width, height) = rgba.dimensions();

        sprites.push(UiSprite {
            name,
            image: rgba,
            width,
            height,
        });
    }

    sprites.sort_by(|a, b| a.name.cmp(&b.name));

    if sprites.is_empty() {
        return Err(anyhow!("No UI sprites found in {}", ui_root.display()));
    }

    Ok(sprites)
}

fn collect_ui_effect_sprites(effects_root: &Path) -> Result<Vec<UiSprite>> {
    let effect_files = ["Select.png", "Supplied.png", "Target.png", "TileCursor.png"];
    let mut sprites = Vec::new();

    for file_name in effect_files {
        let path = effects_root.join(file_name);
        let rgba = load_rgba_image(&path)?;
        let (width, height) = rgba.dimensions();

        sprites.push(UiSprite {
            name: format!("Effects/{file_name}"),
            image: rgba,
            width,
            height,
        });
    }

    Ok(sprites)
}

/// The explosion flipbooks the board plays where a unit is destroyed, one per
/// movement domain, as the source tool plays them (`GameMap.playExplosion`).
///
/// Packed as `Effects/Explosion-<Domain>-<frame>.png`, so a domain's frames
/// sort together and in order, and their `UiFrame`s are contiguous.
fn collect_explosion_sprites(explosion_root: &Path) -> Result<Vec<UiSprite>> {
    const DOMAINS: [(&str, u32); 3] = [("Air", 9), ("Land", 10), ("Sea", 7)];
    let mut sprites = Vec::new();

    for (domain, frames) in DOMAINS {
        for frame in 0..frames {
            let file_name = format!("Explosion-{domain}-{frame}.png");
            let rgba = load_rgba_image(&explosion_root.join(&file_name))?;
            let (width, height) = rgba.dimensions();
            sprites.push(UiSprite {
                name: format!("Effects/{file_name}"),
                image: rgba,
                width,
                height,
            });
        }
    }

    Ok(sprites)
}

/// The ring a CO power plays on each of its army's units: a circle, then the
/// eight sparkle frames (`PowerAction.playEffectForUnitChange`).
///
/// Packed as `Effects/PowerSelect-<frame>.png` and
/// `Effects/PowerSelect-Circle.png`, each 64 texels square.
fn collect_power_select_sprites(root: &Path) -> Result<Vec<UiSprite>> {
    let mut sprites = Vec::new();
    let files = (0..8)
        .map(|frame| {
            (
                format!("Select-{frame}.png"),
                format!("PowerSelect-{frame}.png"),
            )
        })
        .chain([(
            "SelectCircle.png".to_string(),
            "PowerSelect-Circle.png".to_string(),
        )]);
    for (source, packed) in files {
        let rgba = load_rgba_image(&root.join(&source))?;
        let (width, height) = rgba.dimensions();
        sprites.push(UiSprite {
            name: format!("Effects/{packed}"),
            image: rgba,
            width,
            height,
        });
    }
    Ok(sprites)
}

/// The impact spark: a white burst that cools to yellow sparks, drawn where a
/// shot lands, a building changes hands or a unit is built.
///
/// The source tool has no such mark (it tints the unit, which a sprite atlas
/// cannot), so it is drawn here, a texel at a time. Each frame is 13 texels
/// square, padded to 14 so that it centers on a tile without a half texel.
const HIT_SPARK_FRAMES: [[&str; 13]; 3] = [
    [
        "......y......",
        "......w......",
        "..y...w...y..",
        "...w.ywy.w...",
        "....wwwww....",
        "...ywwwwwy...",
        "ywwwwwwwwwwwy",
        "...ywwwwwy...",
        "....wwwww....",
        "...w.ywy.w...",
        "..y...w...y..",
        "......w......",
        "......y......",
    ],
    [
        "......o......",
        "......y......",
        ".o.........o.",
        "..y.......y..",
        ".....yyy.....",
        "....y...y....",
        "oy..y.w.y..yo",
        "....y...y....",
        ".....yyy.....",
        "..y.......y..",
        ".o.........o.",
        "......y......",
        "......o......",
    ],
    [
        ".............",
        "......o......",
        ".............",
        "...o.....o...",
        ".............",
        ".............",
        ".o.........o.",
        ".............",
        ".............",
        "...o.....o...",
        ".............",
        "......o......",
        ".............",
    ],
];

fn hit_spark_sprites() -> Vec<UiSprite> {
    const SIZE: u32 = 14;
    HIT_SPARK_FRAMES
        .iter()
        .enumerate()
        .map(|(frame, rows)| {
            let mut image = RgbaImage::new(SIZE, SIZE);
            for (y, row) in rows.iter().enumerate() {
                for (x, texel) in row.bytes().enumerate() {
                    let color = match texel {
                        b'w' => [255, 255, 255, 255],
                        b'y' => [255, 236, 112, 255],
                        b'o' => [248, 160, 48, 255],
                        _ => continue,
                    };
                    image.put_pixel(x as u32, y as u32, image::Rgba(color));
                }
            }
            UiSprite {
                name: format!("Effects/Hit-{frame}.png"),
                image,
                width: SIZE,
                height: SIZE,
            }
        })
        .collect()
}

/// The signs a change of HP is written with, in the inks and on the grid of
/// the HP digits they stand before.
const COUNT_SIGNS: [(&str, [&str; 7]); 2] = [
    (
        "Minus",
        [
            "........", "........", ".kkkkkk.", ".kwwwwk.", ".kkkkkk.", "........", "........",
        ],
    ),
    (
        "Plus",
        [
            "..kkkk..", "..kwwk..", "kkkwwkkk", "kwwwwwwk", "kkkwwkkk", "..kwwk..", "..kkkk..",
        ],
    ),
];

fn count_sign_sprites() -> Vec<UiSprite> {
    COUNT_SIGNS
        .iter()
        .map(|(name, rows)| {
            let (width, height) = (rows[0].len() as u32, rows.len() as u32);
            let mut image = RgbaImage::new(width, height);
            for (y, row) in rows.iter().enumerate() {
                for (x, texel) in row.bytes().enumerate() {
                    let color = match texel {
                        b'w' => [253, 251, 253, 255],
                        b'k' => [3, 2, 4, 255],
                        _ => continue,
                    };
                    image.put_pixel(x as u32, y as u32, image::Rgba(color));
                }
            }
            UiSprite {
                name: format!("Effects/{name}.png"),
                image,
                width,
                height,
            }
        })
        .collect()
}

/// How a tile an area strike reaches burns out, a frame at a time: the share
/// of its texels, in sixteenths, that burn white, yellow and orange. The rest
/// are clear.
const BLAST_FRAMES: [[u32; 3]; 5] = [[12, 4, 0], [3, 10, 3], [0, 5, 8], [0, 1, 7], [0, 0, 3]];

/// The order the texels of each square of four go out in, last to first, so
/// the fire thins evenly and a tile's edge meets the next one's.
const BLAST_ORDER: [[u32; 4]; 4] = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];

/// The fire an area strike leaves on each tile it reaches. The source tool
/// has none, so it is drawn here in the spark's inks.
fn blast_sprites() -> Vec<UiSprite> {
    const SIZE: u32 = 16;
    BLAST_FRAMES
        .iter()
        .enumerate()
        .map(|(frame, &[white, yellow, orange])| UiSprite {
            name: format!("Effects/Blast-{frame}.png"),
            image: RgbaImage::from_fn(SIZE, SIZE, |x, y| {
                let order = BLAST_ORDER[(y % 4) as usize][(x % 4) as usize];
                image::Rgba(if order < white {
                    [255, 255, 255, 255]
                } else if order < white + yellow {
                    [255, 236, 112, 255]
                } else if order < white + yellow + orange {
                    [248, 160, 48, 255]
                } else {
                    [0, 0, 0, 0]
                })
            }),
            width: SIZE,
            height: SIZE,
        })
        .collect()
}

/// The two power stars the CO meter fills with.
///
/// They live under `Textures/CO` rather than `Textures/UI`, but they are
/// interface marks rather than portraits: the source tool draws them beside a
/// commander to say which power is charged. The atlas is where every other
/// interface mark already is, so they join it under their own prefix.
fn collect_co_power_sprites(co_root: &Path) -> Result<Vec<UiSprite>> {
    // Red is the CO power, blue the super. That is the source tool's own
    // pairing and not a choice made here.
    let star_files = [("redstar.gif", "Power"), ("bluestar.gif", "SuperPower")];
    let mut sprites = Vec::new();

    for (file_name, sprite_name) in star_files {
        let path = co_root.join(file_name);
        let rgba = load_rgba_image(&path)?;
        let (width, height) = rgba.dimensions();

        sprites.push(UiSprite {
            name: format!("CO/{sprite_name}.png"),
            image: rgba,
            width,
            height,
        });
    }

    Ok(sprites)
}

fn collect_co_portraits(
    co_map: &BTreeMap<String, CombatOfficerEntry>,
    co_textures_root: &Path,
) -> Result<Vec<CoPortraitDefinition>> {
    let mut portraits = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut seen_keys = HashSet::new();
    let mut expected_files = HashSet::new();

    for entry in co_map.values() {
        if !seen_ids.insert(entry.awbw_id) {
            return Err(anyhow!("Duplicate CO AWBWID {}", entry.awbw_id));
        }

        let key = slugify_name(&entry.name);
        if !seen_keys.insert(key.clone()) {
            return Err(anyhow!("Duplicate CO portrait key {}", key));
        }

        let file_name = format!("{}-Small.png", entry.name);
        let image_path = co_textures_root.join(&file_name);
        if !image_path.exists() {
            return Err(anyhow!(
                "Missing CO portrait {} for {}",
                image_path.display(),
                entry.name
            ));
        }
        expected_files.insert(file_name);

        portraits.push(CoPortraitDefinition {
            awbw_id: entry.awbw_id,
            display_name: entry.name.clone(),
            key,
            image_path,
        });
    }

    for entry in fs::read_dir(co_textures_root)
        .with_context(|| format!("Reading {}", co_textures_root.display()))?
    {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("png") {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if file_name.ends_with("-Small.png") && !expected_files.contains(file_name) {
            return Err(anyhow!(
                "Unexpected CO portrait source file {}",
                path.display()
            ));
        }
    }

    portraits.sort_by(|a, b| {
        a.awbw_id
            .cmp(&b.awbw_id)
            .then_with(|| a.display_name.cmp(&b.display_name))
    });

    Ok(portraits)
}

const UI_ATLAS_PADDING: u32 = 1;

fn pack_ui_sprites(sprites: &[UiSprite]) -> Result<(u32, u32, HashMap<String, PackedLocation>)> {
    let p = UI_ATLAS_PADDING * 2;
    let total_area: u32 = sprites
        .iter()
        .map(|sprite| (sprite.width + p) * (sprite.height + p))
        .sum();
    let max_width = sprites
        .iter()
        .map(|sprite| sprite.width + p)
        .max()
        .unwrap_or(1);
    let max_height = sprites
        .iter()
        .map(|sprite| sprite.height + p)
        .max()
        .unwrap_or(1);
    let mut side = ((total_area as f64).sqrt().ceil() as u32).max(1);
    side = side.max(max_width).max(max_height);

    let mut rects_to_place: GroupedRectsToPlace<String, ()> = GroupedRectsToPlace::new();
    for sprite in sprites {
        rects_to_place.push_rect(
            sprite.name.clone(),
            None,
            RectToInsert::new(sprite.width + p, sprite.height + p, 1),
        );
    }

    loop {
        let mut target_bins = BTreeMap::new();
        target_bins.insert(0u32, TargetBin::new(side, side, 1));

        match pack_rects(
            &rects_to_place,
            &mut target_bins,
            &volume_heuristic,
            &contains_smallest_box,
        ) {
            Ok(result) => {
                let placements = result
                    .packed_locations()
                    .iter()
                    .map(|(name, (_bin_id, location))| (name.clone(), *location))
                    .collect();
                return Ok((side, side, placements));
            }
            Err(_) => {
                side += 1;
            }
        }
    }
}

/// Lay `sprites` out in rows beneath a sheet `width` by `height`, as wide
/// as the sheet allows, and return the sheet's new size.
fn append_ui_rows(
    sprites: &[UiSprite],
    width: u32,
    height: u32,
    placements: &mut HashMap<String, (u32, u32)>,
) -> (u32, u32) {
    let p = UI_ATLAS_PADDING * 2;
    let (mut x, mut y, mut row) = (0, height, 0);
    let mut width = width;
    for sprite in sprites {
        let (w, h) = (sprite.width + p, sprite.height + p);
        if x > 0 && x + w > width {
            x = 0;
            y += row;
            row = 0;
        }
        placements.insert(sprite.name.clone(), (x, y));
        x += w;
        row = row.max(h);
        width = width.max(x);
    }
    (width, y + row)
}

fn build_ui_atlas(
    sprites: &[UiSprite],
    placements: &HashMap<String, (u32, u32)>,
    output_path: &Path,
    width: u32,
    height: u32,
) -> Result<()> {
    let mut atlas = RgbaImage::new(width, height);

    for sprite in sprites {
        let placement = placements
            .get(&sprite.name)
            .with_context(|| format!("Missing placement for {}", sprite.name))?;
        image::imageops::overlay(
            &mut atlas,
            &sprite.image,
            (placement.0 + UI_ATLAS_PADDING).into(),
            (placement.1 + UI_ATLAS_PADDING).into(),
        );
    }

    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating UI atlas output directory")?;
    }

    atlas
        .save(output_path)
        .with_context(|| format!("Saving UI atlas to {}", output_path.display()))?;

    Ok(())
}

fn ui_atlas_data(
    sprites: &[UiSprite],
    placements: &HashMap<String, (u32, u32)>,
    width: u32,
    height: u32,
) -> Result<UiAtlasData> {
    let mut entries = Vec::new();

    for sprite in sprites {
        let placement = placements
            .get(&sprite.name)
            .with_context(|| format!("Missing placement for {}", sprite.name))?;

        entries.push(UiAtlasSprite {
            name: sprite.name.clone(),
            x: placement.0 + UI_ATLAS_PADDING,
            y: placement.1 + UI_ATLAS_PADDING,
            width: sprite.width,
            height: sprite.height,
        });
    }

    // In the order given: sorted by name, then any appended frames, so an
    // appended frame never moves the index of one before it.
    Ok(UiAtlasData {
        size: UiAtlasSize { width, height },
        sprites: entries,
    })
}

fn write_ui_atlas_data(data: &UiAtlasData, output_path: &Path) -> Result<()> {
    let content = serde_json::to_string_pretty(data).context("Serializing UI atlas data")?;
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating UI atlas data directory")?;
    }
    write_if_changed(output_path, content).context("Writing UI atlas data")?;

    Ok(())
}

fn render_ui_atlas_frames(data: &UiAtlasData) -> Result<String> {
    use std::fmt::Write;

    let variants = data
        .sprites
        .iter()
        .map(|sprite| ui_frame_variant(&sprite.name))
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    for (variant, sprite) in variants.iter().zip(&data.sprites) {
        if !variant.starts_with(|c: char| c.is_ascii_uppercase()) || !seen.insert(variant) {
            return Err(anyhow!("No unique UiFrame name for {}", sprite.name));
        }
    }

    let mut out = String::from("// This file is @generated by xtask-assets.\n\n");
    writeln!(out, "pub const UI_ATLAS_WIDTH: u32 = {};", data.size.width)?;
    writeln!(
        out,
        "pub const UI_ATLAS_HEIGHT: u32 = {};\n",
        data.size.height
    )?;
    out.push_str("/// A frame of the UI atlas. The discriminant is its atlas index.\n");
    out.push_str("#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]\n");
    out.push_str("pub enum UiFrame {\n");
    for variant in &variants {
        writeln!(out, "    {variant},")?;
    }
    out.push_str("}\n\nimpl UiFrame {\n");
    writeln!(out, "    pub const ALL: [UiFrame; {}] = [", variants.len())?;
    for variant in &variants {
        writeln!(out, "        UiFrame::{variant},")?;
    }
    out.push_str("    ];\n\n    pub const fn name(self) -> &'static str {\n        match self {\n");
    for (variant, sprite) in variants.iter().zip(&data.sprites) {
        writeln!(out, "            UiFrame::{variant} => {:?},", sprite.name)?;
    }
    out.push_str(
        "        }\n    }\n\n    pub const fn rect(self) -> PixelRect {\n        match self {\n",
    );
    for (variant, sprite) in variants.iter().zip(&data.sprites) {
        writeln!(
            out,
            "            UiFrame::{variant} => PixelRect::new({}, {}, {}, {}),",
            sprite.x, sprite.y, sprite.width, sprite.height
        )?;
    }
    out.push_str("        }\n    }\n}\n");
    Ok(out)
}

/// `Healthv2/9.png` becomes `Health9`, `CO/Power.png` `CoPower`.
fn ui_frame_variant(name: &str) -> String {
    let stem = name.strip_suffix(".png").unwrap_or(name);
    let stem = stem
        .strip_prefix("Healthv2/")
        .map_or(stem.to_owned(), |rest| format!("Health/{rest}"));
    stem.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(|word| {
            let word = if word.chars().any(|c| c.is_ascii_lowercase()) {
                word.to_owned()
            } else {
                word.to_ascii_lowercase()
            };
            let mut chars = word.chars();
            let first = chars.next().map(|c| c.to_ascii_uppercase());
            first.into_iter().chain(chars).collect::<String>()
        })
        .collect()
}

fn load_json_map<T: DeserializeOwned>(path: &Path) -> Result<BTreeMap<String, T>> {
    let content =
        fs::read_to_string(path).with_context(|| format!("Reading {}", path.display()))?;
    let filtered = strip_json_comments(&content);
    serde_json::from_str(&filtered).with_context(|| format!("Parsing {}", path.display()))
}

fn validate_unit_faction_order() -> Result<()> {
    for (index, entry) in UNIT_FACTIONS.iter().enumerate() {
        let expected = index as u8;
        let actual = entry.faction.index();
        if actual != expected {
            return Err(anyhow!(
                "Unit faction order mismatch for {:?}: expected {expected}, got {actual}",
                entry.faction
            ));
        }
    }
    Ok(())
}

fn load_units_in_order(path: &Path) -> Result<Vec<(String, UnitEntry)>> {
    let content =
        fs::read_to_string(path).with_context(|| format!("Reading {}", path.display()))?;
    let filtered = strip_json_comments(&content);
    let entries: IndexMap<String, UnitEntry> =
        serde_json::from_str(&filtered).with_context(|| format!("Parsing {}", path.display()))?;

    Ok(entries.into_iter().collect())
}

fn load_countries_in_order(path: &Path) -> Result<Vec<CountryEntry>> {
    let content =
        fs::read_to_string(path).with_context(|| format!("Reading {}", path.display()))?;
    let filtered = strip_json_comments(&content);
    let entries: IndexMap<String, CountryEntry> =
        serde_json::from_str(&filtered).with_context(|| format!("Parsing {}", path.display()))?;

    Ok(entries.into_values().collect())
}

fn build_faction_metadata(countries: &[CountryEntry]) -> Result<Vec<FactionMetadataEntry>> {
    let mut seen_codes = HashSet::new();
    let mut seen_awbw_ids = HashSet::new();
    let mut seen_factions = HashSet::new();
    let mut metadata = Vec::with_capacity(countries.len());

    for country in countries {
        if !seen_codes.insert(country.code.clone()) {
            return Err(anyhow!(
                "Duplicate country code in Countries.json: {}",
                country.code
            ));
        }

        if !seen_awbw_ids.insert(country.awbw_id) {
            return Err(anyhow!(
                "Duplicate AWBW faction id in Countries.json: {}",
                country.awbw_id
            ));
        }

        let faction = PlayerFaction::from_country_code(&country.code).with_context(|| {
            format!(
                "Unsupported country code in Countries.json: {} ({})",
                country.code, country.name
            )
        })?;

        if !seen_factions.insert(faction) {
            return Err(anyhow!(
                "Duplicate player faction mapping for country code {}",
                country.code
            ));
        }

        if faction.awbw_id().as_u8() != country.awbw_id {
            return Err(anyhow!(
                "AWBW faction id mismatch for {}: PlayerFaction says {}, Countries.json says {}",
                country.name,
                faction.awbw_id().as_u8(),
                country.awbw_id
            ));
        }

        let faces_right = match country.face_direction.as_str() {
            "Right" => true,
            "Left" => false,
            other => {
                return Err(anyhow!(
                    "Unsupported faceDirection {} for {}",
                    other,
                    country.name
                ));
            }
        };

        metadata.push(FactionMetadataEntry {
            faction,
            awbw_id: country.awbw_id,
            code: country.code.clone(),
            name: country.name.clone(),
            faces_right,
        });
    }

    for faction in PlayerFaction::VARIANTS {
        if !seen_factions.contains(faction) {
            return Err(anyhow!(
                "Missing Countries.json entry for PlayerFaction::{:?}",
                faction
            ));
        }
    }

    Ok(metadata)
}

fn write_faction_catalog_json(metadata: &[FactionMetadataEntry], output_path: &Path) -> Result<()> {
    let content = serde_json::to_string_pretty(&FactionCatalogData {
        factions: metadata
            .iter()
            .map(|entry| FactionCatalogEntry {
                id: entry.awbw_id,
                code: entry.code.clone(),
                display_name: entry.name.clone(),
                faces_right: entry.faces_right,
            })
            .collect(),
    })
    .context("Serializing faction catalog data")?;

    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating faction catalog output directory")?;
    }

    write_if_changed(output_path, content).context("Writing faction catalog data")?;
    Ok(())
}

fn write_generated_faction_lookup(
    metadata: &[FactionMetadataEntry],
    output_path: &Path,
) -> Result<()> {
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating generated faction lookup directory")?;
    }

    write_if_changed(output_path, render_faction_lookup(metadata))
        .context("Writing generated faction lookup")?;
    Ok(())
}

fn load_rgba_image(path: &Path) -> Result<RgbaImage> {
    let reader = ImageReader::open(path).with_context(|| format!("Opening {}", path.display()))?;
    let reader = reader
        .with_guessed_format()
        .with_context(|| format!("Guessing image format for {}", path.display()))?;
    let image = reader
        .decode()
        .with_context(|| format!("Decoding {}", path.display()))?;
    Ok(image.to_rgba8())
}

fn build_unit_definitions(units: Vec<(String, UnitEntry)>) -> Result<Vec<UnitDefinition>> {
    let mut seen = HashSet::new();
    let mut definitions = Vec::new();

    for (name, entry) in units {
        let unit = AwbwUnitKind::from_awbw_name(&name)
            .map(awvm_awbw::unit_kind)
            .with_context(|| format!("Unknown unit name in Units.json: {name}"))?;
        if !seen.insert(unit) {
            return Err(anyhow!("Duplicate unit definition for {name}"));
        }

        let total_frames = unit_total_frames(&entry);
        if total_frames > 16 {
            return Err(anyhow!("Unit {name} has {total_frames} frames (max 16)"));
        }

        definitions.push(UnitDefinition {
            unit,
            idle: entry.idle,
            move_up: entry.move_up,
            move_down: entry.move_down,
            move_side: entry.move_side,
        });
    }

    for unit in Unit::ALL {
        if !seen.contains(&unit) {
            return Err(anyhow!("Missing unit definition for {unit:?}"));
        }
    }

    Ok(definitions)
}

fn collect_unit_frames(units: &[UnitDefinition], textures_root: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = Vec::new();

    for faction in UNIT_FACTIONS {
        let faction_root = textures_root.join(faction.folder);
        for unit in units {
            for animation in unit_animations_in_order(unit) {
                for frame in 0..animation.frames.len() {
                    let path = resolve_unit_frame_path(&faction_root, animation, frame);
                    if !path.exists() {
                        return Err(anyhow!("Missing texture file {}", path.display()));
                    }
                    paths.push(path);
                }
            }
        }
    }

    Ok(paths)
}

fn unit_animations_in_order(unit: &UnitDefinition) -> [&UnitAnimationEntry; 4] {
    [&unit.idle, &unit.move_up, &unit.move_down, &unit.move_side]
}

fn resolve_unit_frame_path(
    base_dir: &Path,
    animation: &UnitAnimationEntry,
    frame: usize,
) -> PathBuf {
    if animation.frames.len() == 1 {
        let base_path = base_dir.join(format!("{}.png", animation.texture));
        if base_path.exists() {
            return base_path;
        }
        return base_dir.join(format!("{}-0.png", animation.texture));
    }

    base_dir.join(format!("{}-{}.png", animation.texture, frame))
}

fn unit_total_frames(entry: &UnitEntry) -> usize {
    entry.idle.frames.len()
        + entry.move_up.frames.len()
        + entry.move_down.frames.len()
        + entry.move_side.frames.len()
}

fn unit_definition_total_frames(entry: &UnitDefinition) -> usize {
    entry.idle.frames.len()
        + entry.move_up.frames.len()
        + entry.move_down.frames.len()
        + entry.move_side.frames.len()
}

fn compute_unit_base_offsets(units: &[UnitDefinition]) -> Vec<(Unit, u16)> {
    let mut offsets = Vec::with_capacity(units.len());
    let mut offset: u16 = 0;

    for unit in units {
        offsets.push((unit.unit, offset));
        let total_frames = unit_definition_total_frames(unit);
        offset = offset
            .checked_add(total_frames as u16)
            .unwrap_or_else(|| panic!("Unit animation frame count overflow"));
    }

    offsets
}

fn unit_atlas_key(unit: Unit) -> String {
    match unit {
        // These asset names intentionally differ from the generated AWVM enum
        // variant names. Keep the manifest contract stable across enum changes.
        Unit::Apc => "APC".to_string(),
        Unit::Piperunner => "PipeRunner".to_string(),
        _ => format!("{unit:?}"),
    }
}

fn render_unit_animation_data(
    units: &[UnitDefinition],
    spritesheet: SpritesheetBuild,
    spent_rows: u32,
) -> String {
    let mut output = String::new();
    output.push_str("// This file is @generated by xtask-assets.\n\n");
    output.push_str(&format!(
        "pub const UNIT_SPRITESHEET_COLUMNS: u32 = {};\n",
        spritesheet.columns
    ));
    output.push_str(&format!(
        "pub const UNIT_SPRITESHEET_ROWS: u32 = {};\n",
        spritesheet.rows
    ));
    output.push_str(&format!(
        "pub const UNIT_SPRITE_WIDTH: u32 = {};\n",
        spritesheet.cell_width
    ));
    output.push_str(&format!(
        "pub const UNIT_SPRITE_HEIGHT: u32 = {};\n\n",
        spritesheet.cell_height
    ));
    output.push_str(&format!(
        "pub const UNIT_SPRITESHEET_PADDING_X: u32 = {};\n",
        spritesheet.padding_x
    ));
    output.push_str(&format!(
        "pub const UNIT_SPRITESHEET_PADDING_Y: u32 = {};\n",
        spritesheet.padding_y
    ));
    output.push_str(&format!(
        "pub const UNIT_SPRITESHEET_OFFSET_X: u32 = {};\n",
        spritesheet.offset_x
    ));
    output.push_str(&format!(
        "pub const UNIT_SPRITESHEET_OFFSET_Y: u32 = {};\n\n",
        spritesheet.offset_y
    ));
    output.push_str(&format!(
        "pub const SPENT_UNIT_SPRITESHEET_ROWS: u32 = {spent_rows};\n\n"
    ));
    output.push_str("fn get_animation_data(unit: Unit) -> (u16, UnitAnimationData) {\n");
    output.push_str("    match unit {\n");

    let unit_offsets = compute_unit_base_offsets(units);
    for ((unit_kind, offset), unit) in unit_offsets.iter().zip(units) {
        let idle_frames = format_frame_list(&unit.idle.frames);
        let move_up_frames = format_frame_list(&unit.move_up.frames);
        let move_down_frames = format_frame_list(&unit.move_down.frames);
        let move_side_frames = format_frame_list(&unit.move_side.frames);

        output.push_str(&format!(
            "        Unit::{unit_kind:?} => ({offset}, UnitAnimationData::new(\n"
        ));
        output.push_str(&format!("            &[{idle_frames}],\n"));
        output.push_str(&format!("            &[{move_up_frames}],\n"));
        output.push_str(&format!("            &[{move_down_frames}],\n"));
        output.push_str(&format!("            &[{move_side_frames}],\n"));
        output.push_str("        )),\n");
    }

    output.push_str("    }\n}\n\n");
    output.push_str("fn unit_slot(unit: Unit) -> u16 {\n");
    output.push_str("    match unit {\n");
    for (slot, unit) in units.iter().enumerate() {
        output.push_str(&format!("        Unit::{:?} => {slot},\n", unit.unit));
    }
    output.push_str("    }\n}\n\n");
    output.push_str(&format!("const UNIT_SLOTS: u16 = {};\n\n", units.len()));
    output.push_str("fn faction_index(faction: PlayerFaction) -> u16 {\n");
    output.push_str("    match faction {\n");
    for (index, entry) in UNIT_FACTIONS.iter().enumerate() {
        let faction_name = format!("{:?}", entry.faction);
        output.push_str(&format!(
            "        PlayerFaction::{faction_name} => {index},\n"
        ));
    }
    output.push_str("    }\n}\n\n");

    let total_frames = unit_offsets
        .last()
        .map(|(_, offset)| *offset)
        .unwrap_or(0)
        .checked_add(
            units
                .last()
                .map(|unit| unit_definition_total_frames(unit) as u16)
                .unwrap_or(0),
        )
        .unwrap_or_else(|| panic!("Unit animation frame count overflow"));
    output.push_str("impl UnitAnimationData {\n");
    output.push_str(&format!(
        "    pub const TOTAL_FRAMES: usize = {total_frames};\n"
    ));
    output.push_str("}\n");
    output
}

/// Publish the terrain sheet geometry for the browser to read.
///
/// The sheet grows every time a terrain frame is added, so a copy of these
/// numbers kept by hand in the web code would misalign every terrain sprite
/// with nothing to catch it.
fn write_terrain_atlas_manifest(spritesheet: SpritesheetBuild, output_path: &Path) -> Result<()> {
    let manifest = TerrainAtlasManifest {
        sheet: TerrainAtlasSheet {
            columns: spritesheet.columns,
            rows: spritesheet.rows,
            cell_width: spritesheet.cell_width,
            cell_height: spritesheet.cell_height,
        },
    };

    let content =
        serde_json::to_string_pretty(&manifest).context("Serializing terrain atlas manifest")?;
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating terrain atlas manifest directory")?;
    }
    write_if_changed(output_path, content).context("Writing terrain atlas manifest")?;

    Ok(())
}

fn write_unit_atlas_manifest(
    units: &[UnitDefinition],
    spritesheet: SpritesheetBuild,
    output_path: &Path,
) -> Result<()> {
    let unit_offsets = compute_unit_base_offsets(units);
    let units_manifest = unit_offsets
        .iter()
        .map(|(unit, base_offset)| UnitAtlasUnitEntry {
            key: unit_atlas_key(*unit),
            base_offset: *base_offset,
        })
        .collect::<Vec<_>>();
    let frames_per_faction = unit_offsets
        .last()
        .map(|(_, offset)| *offset)
        .unwrap_or(0)
        .checked_add(
            units
                .last()
                .map(|unit| unit_definition_total_frames(unit) as u16)
                .unwrap_or(0),
        )
        .unwrap_or_else(|| panic!("Unit animation frame count overflow"));

    let manifest = UnitAtlasManifest {
        sheet: UnitAtlasSheet {
            columns: spritesheet.columns,
            rows: spritesheet.rows,
            cell_width: spritesheet.cell_width,
            cell_height: spritesheet.cell_height,
            padding_x: spritesheet.padding_x,
            padding_y: spritesheet.padding_y,
            offset_x: spritesheet.offset_x,
            offset_y: spritesheet.offset_y,
        },
        frames_per_faction,
        factions: UNIT_FACTIONS
            .iter()
            .enumerate()
            .map(|(index, entry)| UnitAtlasFactionEntry {
                id: entry.faction.id(),
                index: index as u16,
            })
            .collect(),
        units: units_manifest,
    };

    let content =
        serde_json::to_string_pretty(&manifest).context("Serializing unit atlas manifest")?;
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating unit atlas manifest directory")?;
    }
    write_if_changed(output_path, content).context("Writing unit atlas manifest")?;

    Ok(())
}

fn format_frame_list(frames: &[u16]) -> String {
    frames
        .iter()
        .map(|value| value.to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn slugify_name(name: &str) -> String {
    let mut slug = String::new();
    let mut last_was_dash = false;

    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_was_dash = false;
        } else if !last_was_dash {
            slug.push('-');
            last_was_dash = true;
        }
    }

    slug.trim_matches('-').to_string()
}

fn add_sea_alias(
    terrain_map: &mut HashMap<TerrainKey, TileMetadata>,
    source: &str,
    alias: &str,
) -> Result<()> {
    let source_key = TerrainKey::Sea(source.to_string());
    let alias_key = TerrainKey::Sea(alias.to_string());

    if terrain_map.contains_key(&alias_key) {
        return Ok(());
    }

    let source_tile = terrain_map
        .get(&source_key)
        .cloned()
        .with_context(|| format!("Missing sea texture for {source}"))?;

    let mut alias_tile = source_tile.clone();
    alias_tile.terrain = alias_key;
    terrain_map.insert(alias_tile.terrain.clone(), alias_tile);
    Ok(())
}

fn strip_json_comments(content: &str) -> String {
    let mut output = String::new();
    let mut in_block = false;

    for line in content.lines() {
        let mut remainder = line;
        loop {
            if in_block {
                if let Some(end) = remainder.find("*/") {
                    remainder = &remainder[end + 2..];
                    in_block = false;
                } else {
                    break;
                }
            } else if let Some(start) = remainder.find("/*") {
                let (before, rest) = remainder.split_at(start);
                let trimmed = if let Some((prefix, _)) = before.split_once("//") {
                    prefix
                } else {
                    before
                };
                output.push_str(trimmed);
                remainder = &rest[2..];
                in_block = true;
            } else {
                let trimmed = if let Some((prefix, _)) = remainder.split_once("//") {
                    prefix
                } else {
                    remainder
                };
                output.push_str(trimmed);
                break;
            }
        }
        output.push('\n');
    }

    output
}

fn terrain_from_tile(name: &str, entry: &TileEntry) -> Result<TerrainKey> {
    let texture = entry.textures.clear.as_str();
    if texture == "Plain" {
        return Ok(TerrainKey::Plain);
    }
    if texture == "Mountain" {
        return Ok(TerrainKey::Mountain);
    }
    if texture == "Wood" {
        return Ok(TerrainKey::Wood);
    }
    if texture == "Reef" {
        return Ok(TerrainKey::Reef);
    }
    if texture == "Teleporter" {
        return Ok(TerrainKey::Teleporter);
    }
    if texture.starts_with("River/") {
        let variant = river_or_road_variant(texture.trim_start_matches("River/"))?;
        return Ok(TerrainKey::River(variant));
    }
    if texture.starts_with("Road/") {
        let suffix = texture.trim_start_matches("Road/");
        if suffix.starts_with('H') && suffix.contains("Bridge") {
            return Ok(TerrainKey::Bridge("Horizontal".to_string()));
        }
        if suffix.starts_with('V') && suffix.contains("Bridge") {
            return Ok(TerrainKey::Bridge("Vertical".to_string()));
        }
        let variant = river_or_road_variant(suffix)?;
        return Ok(TerrainKey::Road(variant));
    }
    if texture.starts_with("Sea/") {
        let variant = texture.trim_start_matches("Sea/").replace('-', "_");
        return Ok(TerrainKey::Sea(variant));
    }
    if texture.starts_with("Shoal/") {
        let variant = texture.trim_start_matches("Shoal/").replace('-', "");
        return Ok(TerrainKey::Shoal(variant));
    }
    if texture.starts_with("Pipe/") {
        let variant = pipe_variant(texture.trim_start_matches("Pipe/"))?;
        return Ok(TerrainKey::Pipe(variant));
    }
    if texture.starts_with("Neutral/HRubble") {
        return Ok(TerrainKey::PipeRubble("Horizontal".to_string()));
    }
    if texture.starts_with("Neutral/VRubble") {
        return Ok(TerrainKey::PipeRubble("Vertical".to_string()));
    }
    if texture.starts_with("Neutral/SiloEmpty") {
        return Ok(TerrainKey::MissileSilo("Unloaded".to_string()));
    }

    Err(anyhow!(
        "Unrecognized tile entry {name} with texture {texture}"
    ))
}

fn terrain_from_building(name: &str, entry: &BuildingEntry) -> Result<Option<TerrainKey>> {
    let building_type = entry.building_type.as_str();
    match building_type {
        "City" | "Base" | "Airport" | "Port" | "HQ" | "ComTower" | "Lab" => {
            let kind = match building_type {
                "City" => PropertyKind::City,
                "Base" => PropertyKind::Base,
                "Airport" => PropertyKind::Airport,
                "Port" => PropertyKind::Port,
                "HQ" => PropertyKind::HQ,
                "ComTower" => PropertyKind::ComTower,
                "Lab" => PropertyKind::Lab,
                _ => return Err(anyhow!("Unknown property type {building_type}")),
            };

            let faction = match entry.country_id {
                Some(id) => match player_faction_from_awbw_id(id) {
                    Some(name) => FactionKey::Player(name.to_string()),
                    None => {
                        eprintln!("Skipping building {name} with unsupported country id {id}");
                        return Ok(None);
                    }
                },
                None => FactionKey::Neutral,
            };

            if matches!(kind, PropertyKind::HQ) && matches!(faction, FactionKey::Neutral) {
                return Err(anyhow!("HQ cannot be neutral for {name}"));
            }

            Ok(Some(TerrainKey::Property { kind, faction }))
        }
        "Missile" => Ok(Some(TerrainKey::MissileSilo("Loaded".to_string()))),
        "PipeSeam" => {
            let suffix = entry.textures.clear.as_str();
            if suffix.contains("HSeam") {
                return Ok(Some(TerrainKey::PipeSeam("Horizontal".to_string())));
            }
            if suffix.contains("VSeam") {
                return Ok(Some(TerrainKey::PipeSeam("Vertical".to_string())));
            }
            Err(anyhow!("Unknown pipe seam texture for {name}"))
        }
        other => Err(anyhow!("Unsupported building type {other} for {name}")),
    }
}

fn river_or_road_variant(suffix: &str) -> Result<String> {
    match suffix {
        "H" => Ok("Horizontal".to_string()),
        "V" => Ok("Vertical".to_string()),
        "C" => Ok("Cross".to_string()),
        "ES" | "SW" | "WN" | "NE" | "ESW" | "SWN" | "WNE" | "NES" => Ok(suffix.to_string()),
        other => Err(anyhow!("Unknown river/road variant {other}")),
    }
}

fn pipe_variant(suffix: &str) -> Result<String> {
    match suffix {
        "V" => Ok("Vertical".to_string()),
        "H" => Ok("Horizontal".to_string()),
        "NE" | "ES" | "SW" | "WN" => Ok(suffix.to_string()),
        "NEnd" => Ok("NorthEnd".to_string()),
        "EEnd" => Ok("EastEnd".to_string()),
        "SEnd" => Ok("SouthEnd".to_string()),
        "WEnd" => Ok("WestEnd".to_string()),
        other => Err(anyhow!("Unknown pipe variant {other}")),
    }
}

fn player_faction_from_awbw_id(id: u16) -> Option<&'static str> {
    match id {
        1 => Some("OrangeStar"),
        2 => Some("BlueMoon"),
        3 => Some("GreenEarth"),
        4 => Some("YellowComet"),
        5 => Some("BlackHole"),
        6 => Some("RedFire"),
        7 => Some("GreySky"),
        8 => Some("BrownDesert"),
        9 => Some("AmberBlossom"),
        10 => Some("JadeSun"),
        16 => Some("CobaltIce"),
        17 => Some("PinkCosmos"),
        19 => Some("TealGalaxy"),
        20 => Some("PurpleLightning"),
        21 => Some("AcidRain"),
        22 => Some("WhiteNova"),
        23 => Some("AzureAsteroid"),
        24 => Some("NoirEclipse"),
        25 => Some("SilverClaw"),
        26 => Some("UmberWilds"),
        _ => None,
    }
}

fn add_frames(
    output: &mut Vec<PathBuf>,
    classic_root: &Path,
    aw2_root: &Path,
    tile: &TileMetadata,
    weather: WeatherKind,
) -> Result<()> {
    let texture = match weather {
        WeatherKind::Clear => &tile.textures.clear,
        WeatherKind::Snow => tile
            .textures
            .snow
            .as_ref()
            .context("Missing snow texture")?,
        WeatherKind::Rain => tile
            .textures
            .rain
            .as_ref()
            .context("Missing rain texture")?,
    };

    for frame in 0..tile.frames {
        let path = resolve_texture_path(texture, classic_root, aw2_root, frame, tile.frames)?;
        if !path.exists() {
            return Err(anyhow!("Missing texture file {}", path.display()));
        }
        output.push(path);
    }

    Ok(())
}

fn resolve_texture_path(
    texture: &WeatherTexture,
    classic_root: &Path,
    aw2_root: &Path,
    frame: u8,
    frames: u8,
) -> Result<PathBuf> {
    match &texture.source {
        TextureSource::Classic => {
            build_frame_path(classic_root, &texture.texture_key, frame, frames)
        }
        TextureSource::Aw2 => build_frame_path(aw2_root, &texture.texture_key, frame, frames),
        TextureSource::Custom(path) => {
            if frames != 1 {
                return Err(anyhow!(
                    "Custom texture {} cannot be animated",
                    path.display()
                ));
            }
            Ok(path.clone())
        }
    }
}

fn build_frame_path(base_dir: &Path, texture_key: &str, frame: u8, frames: u8) -> Result<PathBuf> {
    let has_numeric_suffix = texture_key
        .rsplit_once('-')
        .and_then(|(_, suffix)| suffix.parse::<u32>().ok())
        .is_some();

    if frames == 1 {
        let base_path = base_dir.join(format!("{texture_key}.png"));
        if base_path.exists() {
            return Ok(base_path);
        }
        if !has_numeric_suffix {
            let fallback = base_dir.join(format!("{texture_key}-0.png"));
            if fallback.exists() {
                return Ok(fallback);
            }
        }
        Ok(base_path)
    } else {
        if has_numeric_suffix {
            return Err(anyhow!(
                "Animated texture key already has numeric suffix: {texture_key}"
            ));
        }
        Ok(base_dir.join(format!("{texture_key}-{frame}.png")))
    }
}

fn build_spritesheet(
    paths: &[PathBuf],
    output_path: &Path,
    columns: u32,
    bleed: u32,
    repair: SpriteRepair,
) -> Result<SpritesheetBuild> {
    let mut images = Vec::new();
    let mut max_width = 0;
    let mut max_height = 0;

    for path in paths {
        let mut rgba = load_rgba_image(path)?;
        if repair == SpriteRepair::FlattenedBackground {
            repair_flattened_background(&mut rgba);
        }
        let (width, height) = rgba.dimensions();
        max_width = max_width.max(width);
        max_height = max_height.max(height);
        images.push((path.clone(), rgba));
    }

    if images.is_empty() {
        return Err(anyhow!("No sprites were collected for the spritesheet"));
    }

    let cols = columns.max(1);
    let rows = (images.len() as u32).div_ceil(cols).max(1);
    let gutter = bleed * 2;
    let sheet_width = cols * (max_width + gutter);
    let sheet_height = rows * (max_height + gutter);

    let mut sheet = RgbaImage::new(sheet_width, sheet_height);

    for (index, (_path, image)) in images.into_iter().enumerate() {
        let col = (index as u32) % cols;
        let row = (index as u32) / cols;
        let base_x = col * (max_width + gutter) + bleed;
        let base_y = row * (max_height + gutter) + bleed;
        let x_offset = max_width.saturating_sub(image.width());
        let y_offset = max_height.saturating_sub(image.height());
        let x = base_x + x_offset;
        let y = base_y + y_offset;
        image::imageops::overlay(&mut sheet, &image, x.into(), y.into());
        if bleed > 0 {
            extrude_rect(&mut sheet, base_x, base_y, max_width, max_height, bleed);
        }
    }

    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating spritesheet output directory")?;
    }

    sheet
        .save(output_path)
        .with_context(|| format!("Saving spritesheet to {}", output_path.display()))?;

    Ok(SpritesheetBuild {
        columns: cols,
        rows,
        cell_width: max_width,
        cell_height: max_height,
        padding_x: gutter,
        padding_y: gutter,
        offset_x: bleed,
        offset_y: bleed,
    })
}

fn collect_logo_paths(countries: &[CountryEntry], logos_root: &Path) -> Result<Vec<PathBuf>> {
    let mut seen_codes = HashSet::new();
    let mut paths = Vec::with_capacity(countries.len());

    for country in countries {
        if !seen_codes.insert(country.code.clone()) {
            return Err(anyhow!(
                "Duplicate country code in Countries.json: {}",
                country.code
            ));
        }

        let path = logos_root.join(format!("{}.gif", country.code));
        if !path.exists() {
            return Err(anyhow!(
                "Missing logo source file {} for {}",
                path.display(),
                country.name
            ));
        }

        let rgba = load_rgba_image(&path)?;
        let (width, height) = rgba.dimensions();
        if width != LOGO_WIDTH || height != LOGO_HEIGHT {
            return Err(anyhow!(
                "Logo {} must be {}x{}, got {}x{}",
                path.display(),
                LOGO_WIDTH,
                LOGO_HEIGHT,
                width,
                height
            ));
        }

        paths.push(path);
    }

    for entry in
        fs::read_dir(logos_root).with_context(|| format!("Reading {}", logos_root.display()))?
    {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("gif") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|name| name.to_str()) else {
            continue;
        };
        if !seen_codes.contains(stem) {
            return Err(anyhow!("Unexpected logo source file {}", path.display()));
        }
    }

    Ok(paths)
}

fn validate_logo_dimensions(spritesheet: SpritesheetBuild) -> Result<()> {
    if spritesheet.cell_width != LOGO_WIDTH || spritesheet.cell_height != LOGO_HEIGHT {
        return Err(anyhow!(
            "Logo tilesheet must use {}x{} cells, got {}x{}",
            LOGO_WIDTH,
            LOGO_HEIGHT,
            spritesheet.cell_width,
            spritesheet.cell_height
        ));
    }

    Ok(())
}

/// Whether a source frame is packed as authored or repaired first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SpriteRepair {
    /// Pack the frame exactly as it is.
    None,
    /// Give back the transparency a flattened frame lost.
    FlattenedBackground,
}

/// Remove the background a unit frame was flattened onto.
///
/// Some upstream unit frames arrive with no transparency: the art sits in a
/// solid block of background colour, which draws as a box around the unit. A
/// unit frame never fills its own frame, so a fully opaque border identifies
/// these frames and nothing else. The border is that of the frame's opaque
/// block, which spans the frame one way: a few frames keep a clear row along
/// one edge. As of AWBW-Replay-Player v0.13.1 it selects the 47 damaged Silver
/// Claw frames and both idle Bomber frames of Amber Blossom, Black Hole and
/// Red Fire (the first with a clear top row), leaving the other 5695 frames
/// untouched.
///
/// Only background colour that touches the border is removed. An enclosed
/// pixel of the same colour is part of the art — a cockpit window, a hull
/// highlight — and stays. Terrain does fill its frame, which is why this is a
/// unit-frame repair.
fn repair_flattened_background(image: &mut RgbaImage) -> bool {
    let Some((left, top, width, height)) = opaque_bounds(image) else {
        return false;
    };
    // The block spans the frame one way, cleared at most along its edges.
    if width != image.width() && height != image.height() {
        return false;
    }
    let border = || border_positions(width, height).map(move |(x, y)| (left + x, top + y));
    if !border().all(|(x, y)| image.get_pixel(x, y).0[3] == u8::MAX) {
        return false;
    }

    let background = *image.get_pixel(left, top);
    let mut pending = border()
        .filter(|(x, y)| *image.get_pixel(*x, *y) == background)
        .collect::<Vec<_>>();
    let inside =
        |x: u32, y: u32| (left..left + width).contains(&x) && (top..top + height).contains(&y);

    // Clearing a pixel also marks it as visited: the cleared alpha can no
    // longer equal the opaque background colour.
    while let Some((x, y)) = pending.pop() {
        if *image.get_pixel(x, y) != background {
            continue;
        }
        image.put_pixel(x, y, image::Rgba([0, 0, 0, 0]));

        pending.extend(
            [
                (x.checked_sub(1), Some(y)),
                (Some(x + 1), Some(y)),
                (Some(x), y.checked_sub(1)),
                (Some(x), Some(y + 1)),
            ]
            .into_iter()
            .filter_map(|(x, y)| Some((x?, y?)))
            .filter(|&(x, y)| inside(x, y)),
        );
    }

    true
}

/// The smallest rectangle holding every texel that is not fully clear, as
/// left, top, width and height.
fn opaque_bounds(image: &RgbaImage) -> Option<(u32, u32, u32, u32)> {
    let mut bounds: Option<(u32, u32, u32, u32)> = None;
    for (x, y, texel) in image.enumerate_pixels() {
        if texel.0[3] == 0 {
            continue;
        }
        let (left, top, right, bottom) = bounds.unwrap_or((x, y, x, y));
        bounds = Some((left.min(x), top.min(y), right.max(x), bottom.max(y)));
    }
    bounds.map(|(left, top, right, bottom)| (left, top, right - left + 1, bottom - top + 1))
}

fn border_positions(width: u32, height: u32) -> impl Iterator<Item = (u32, u32)> {
    let rows = (0..width).flat_map(move |x| [(x, 0), (x, height - 1)]);
    let columns = (0..height).flat_map(move |y| [(0, y), (width - 1, y)]);
    rows.chain(columns)
}

fn extrude_rect(sheet: &mut RgbaImage, x: u32, y: u32, width: u32, height: u32, bleed: u32) {
    if bleed == 0 || width == 0 || height == 0 {
        return;
    }

    let left = x;
    let right = x + width - 1;
    let top = y;
    let bottom = y + height - 1;

    for offset in 1..=bleed {
        for row in top..=bottom {
            let left_pixel = *sheet.get_pixel(left, row);
            let right_pixel = *sheet.get_pixel(right, row);
            sheet.put_pixel(left - offset, row, left_pixel);
            sheet.put_pixel(right + offset, row, right_pixel);
        }

        for col in left..=right {
            let top_pixel = *sheet.get_pixel(col, top);
            let bottom_pixel = *sheet.get_pixel(col, bottom);
            sheet.put_pixel(col, top - offset, top_pixel);
            sheet.put_pixel(col, bottom + offset, bottom_pixel);
        }

        let top_left = *sheet.get_pixel(left, top);
        let top_right = *sheet.get_pixel(right, top);
        let bottom_left = *sheet.get_pixel(left, bottom);
        let bottom_right = *sheet.get_pixel(right, bottom);
        for dx in 1..=bleed {
            for dy in 1..=bleed {
                sheet.put_pixel(left - dx, top - dy, top_left);
                sheet.put_pixel(right + dx, top - dy, top_right);
                sheet.put_pixel(left - dx, bottom + dy, bottom_left);
                sheet.put_pixel(right + dx, bottom + dy, bottom_right);
            }
        }
    }
}

/// Write a generated text file, leaving it alone if it already has these
/// contents: Cargo rebuilds what includes a file whose time has changed.
fn write_if_changed(path: &Path, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    let contents = contents.as_ref();
    if fs::read(path).is_ok_and(|current| current == contents) {
        return Ok(());
    }
    fs::write(path, contents)
}

fn optimize_png(path: &Path) -> Result<()> {
    let options = Options::from_preset(3);
    oxipng::optimize(
        &InFile::Path(path.to_path_buf()),
        &OutFile::Path {
            path: Some(path.to_path_buf()),
            preserve_attrs: false,
        },
        &options,
    )
    .map(|_| ())
    .with_context(|| format!("Optimizing png {}", path.display()))
}

fn write_co_portrait_data(data: &CoPortraitAtlasData, output_path: &Path) -> Result<()> {
    let content =
        serde_json::to_string_pretty(data).context("Serializing CO portrait atlas data")?;
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).context("Creating CO portrait atlas data directory")?;
    }
    write_if_changed(output_path, content).context("Writing CO portrait atlas data")?;
    Ok(())
}

fn build_co_portrait_data(
    portraits: &[CoPortraitDefinition],
    spritesheet: SpritesheetBuild,
) -> Result<CoPortraitAtlasData> {
    validate_co_portrait_dimensions(portraits, spritesheet)?;

    let mut entries = Vec::with_capacity(portraits.len());

    for (index, portrait) in portraits.iter().enumerate() {
        let index = index as u32;
        let x = portrait_cell_x(index, spritesheet);
        let y = portrait_cell_y(index, spritesheet);
        entries.push(CoPortraitAtlasEntry {
            index,
            key: portrait.key.clone(),
            display_name: portrait.display_name.clone(),
            awbw_id: portrait.awbw_id,
            x,
            y,
            width: spritesheet.cell_width,
            height: spritesheet.cell_height,
        });
    }

    Ok(CoPortraitAtlasData {
        size: UiAtlasSize {
            width: spritesheet.columns * (spritesheet.cell_width + spritesheet.padding_x),
            height: spritesheet.rows * (spritesheet.cell_height + spritesheet.padding_y),
        },
        cell_width: spritesheet.cell_width,
        cell_height: spritesheet.cell_height,
        columns: spritesheet.columns,
        rows: spritesheet.rows,
        portraits: entries,
    })
}

fn portrait_cell_x(index: u32, spritesheet: SpritesheetBuild) -> u32 {
    let col = index % spritesheet.columns;
    col * (spritesheet.cell_width + spritesheet.padding_x) + spritesheet.offset_x
}

fn portrait_cell_y(index: u32, spritesheet: SpritesheetBuild) -> u32 {
    let row = index / spritesheet.columns;
    row * (spritesheet.cell_height + spritesheet.padding_y) + spritesheet.offset_y
}

fn validate_co_portrait_dimensions(
    portraits: &[CoPortraitDefinition],
    spritesheet: SpritesheetBuild,
) -> Result<()> {
    if spritesheet.cell_width != CO_PORTRAIT_WIDTH || spritesheet.cell_height != CO_PORTRAIT_HEIGHT
    {
        return Err(anyhow!(
            "CO portrait spritesheet must use {}x{} cells, got {}x{}",
            CO_PORTRAIT_WIDTH,
            CO_PORTRAIT_HEIGHT,
            spritesheet.cell_width,
            spritesheet.cell_height
        ));
    }

    for portrait in portraits {
        let image = load_rgba_image(&portrait.image_path)?;
        let (width, height) = image.dimensions();
        if width != CO_PORTRAIT_WIDTH || height != CO_PORTRAIT_HEIGHT {
            return Err(anyhow!(
                "CO portrait {} must be {}x{}, got {}x{}",
                portrait.image_path.display(),
                CO_PORTRAIT_WIDTH,
                CO_PORTRAIT_HEIGHT,
                width,
                height
            ));
        }
    }

    Ok(())
}

fn render_co_portrait_lookup(
    portraits: &[CoPortraitDefinition],
    spritesheet: SpritesheetBuild,
) -> String {
    let mut output = String::new();
    output.push_str("// This file is @generated by xtask-assets.\n\n");
    output.push_str(&format!(
        "pub const CO_PORTRAIT_COLUMNS: u32 = {};\n",
        spritesheet.columns
    ));
    output.push_str(&format!(
        "pub const CO_PORTRAIT_ROWS: u32 = {};\n",
        spritesheet.rows
    ));
    output.push_str(&format!(
        "pub const CO_PORTRAIT_WIDTH: u32 = {};\n",
        spritesheet.cell_width
    ));
    output.push_str(&format!(
        "pub const CO_PORTRAIT_HEIGHT: u32 = {};\n",
        spritesheet.cell_height
    ));
    output.push_str(&format!(
        "pub const CO_PORTRAITS: [CoPortraitMetadata; {}] = [\n",
        portraits.len()
    ));
    for portrait in portraits {
        output.push_str(&format!(
            "    CoPortraitMetadata::new(\"{}\", \"{}\", {}),\n",
            portrait.key, portrait.display_name, portrait.awbw_id
        ));
    }
    output.push_str("];\n\n");
    output.push_str(
        "pub const fn co_portrait_by_awbw_id(awbw_id: AwbwCoId) -> Option<CoPortraitMetadata> {\n",
    );
    output.push_str("    match awbw_id.as_u32() {\n");
    for portrait in portraits {
        output.push_str(&format!(
            "        {} => Some(CoPortraitMetadata::new(\"{}\", \"{}\", {})),\n",
            portrait.awbw_id, portrait.key, portrait.display_name, portrait.awbw_id
        ));
    }
    output.push_str("        _ => None,\n");
    output.push_str("    }\n}\n");
    output
}

fn render_faction_lookup(metadata: &[FactionMetadataEntry]) -> String {
    let mut output = String::new();
    output.push_str("// This file is @generated by xtask-assets.\n\n");
    output.push_str(&format!(
        "pub const PLAYER_FACTION_METADATA: [PlayerFactionMetadata; {}] = [\n",
        metadata.len()
    ));
    for entry in metadata {
        output.push_str(&format!(
            "    PlayerFactionMetadata::new(PlayerFaction::{:?}, AwbwFactionId::new({}), {:?}, {:?}, {}),\n",
            entry.faction, entry.awbw_id, entry.code, entry.name, entry.faces_right
        ));
    }
    output.push_str("];\n\n");
    output.push_str(
        "const fn player_faction_metadata(faction: PlayerFaction) -> PlayerFactionMetadata {\n",
    );
    output.push_str("    match faction {\n");
    for entry in metadata {
        output.push_str(&format!(
            "        PlayerFaction::{:?} => PlayerFactionMetadata::new(PlayerFaction::{:?}, AwbwFactionId::new({}), {:?}, {:?}, {}),\n",
            entry.faction, entry.faction, entry.awbw_id, entry.code, entry.name, entry.faces_right
        ));
    }
    output.push_str("    }\n");
    output.push_str("}\n\n");
    output.push_str("const fn player_faction_name(faction: PlayerFaction) -> &'static str {\n");
    output.push_str("    player_faction_metadata(faction).name()\n");
    output.push_str("}\n\n");
    output.push_str(
        "const fn player_faction_country_code(faction: PlayerFaction) -> &'static str {\n",
    );
    output.push_str("    player_faction_metadata(faction).country_code()\n");
    output.push_str("}\n\n");
    output.push_str("const fn player_faction_awbw_id(faction: PlayerFaction) -> AwbwFactionId {\n");
    output.push_str("    player_faction_metadata(faction).awbw_id()\n");
    output.push_str("}\n\n");
    output.push_str("const fn player_faction_id(faction: PlayerFaction) -> u8 {\n");
    output.push_str("    player_faction_metadata(faction).awbw_id().as_u8()\n");
    output.push_str("}\n\n");
    output.push_str("const fn player_faction_faces_right(faction: PlayerFaction) -> bool {\n");
    output.push_str("    player_faction_metadata(faction).faces_right()\n");
    output.push_str("}\n\n");
    output.push_str("fn player_faction_from_country_code(code: &str) -> Option<PlayerFaction> {\n");
    output.push_str("    match code {\n");
    for entry in metadata {
        output.push_str(&format!(
            "        {:?} => Some(PlayerFaction::{:?}),\n",
            entry.code, entry.faction
        ));
    }
    output.push_str("        _ => None,\n");
    output.push_str("    }\n");
    output.push_str("}\n\n");
    output.push_str("fn player_faction_from_id(id: u8) -> Option<PlayerFaction> {\n");
    output.push_str("    player_faction_from_awbw_id(id)\n");
    output.push_str("}\n\n");
    output.push_str("fn player_faction_from_awbw_id(id: u8) -> Option<PlayerFaction> {\n");
    output.push_str("    match id {\n");
    for entry in metadata {
        output.push_str(&format!(
            "        {} => Some(PlayerFaction::{:?}),\n",
            entry.awbw_id, entry.faction
        ));
    }
    output.push_str("        _ => None,\n");
    output.push_str("    }\n");
    output.push_str("}\n");
    output
}

fn render_spritesheet_index(
    tiles: &[TileMetadata],
    sprite_indices: &HashMap<(TerrainKey, WeatherKind), SpriteIndex>,
    tilesheet_columns: u32,
    tilesheet_rows: u32,
) -> String {
    let mut output = String::new();
    output.push_str("// This file is @generated by xtask-assets.\n\n");
    output.push_str(&format!(
        "pub const TILESHEET_COLUMNS: u32 = {tilesheet_columns};\n",
    ));
    output.push_str(&format!(
        "pub const TILESHEET_ROWS: u32 = {tilesheet_rows};\n\n"
    ));
    output.push_str("#[rustfmt::skip]\n");
    output.push_str(
        "pub const fn spritesheet_index(weather: Weather, terrain: GraphicalTerrain) -> SpritesheetIndex {\n",
    );
    output.push_str("    match terrain {\n");

    for tile in tiles {
        let pattern = tile.terrain.rust_pattern();
        output.push_str(&format!("        {pattern} => match weather {{\n"));
        for weather in WeatherKind::ALL {
            let sprite = sprite_index_for(sprite_indices, &tile.terrain, weather);
            output.push_str(&format!(
                "            Weather::{} => SpritesheetIndex::new({}, {}),\n",
                weather.as_rust(),
                sprite.start_index,
                sprite.frames
            ));
        }
        output.push_str("        },\n");
    }

    output.push_str("    }\n}\n");
    output
}

fn sprite_index_for(
    sprite_indices: &HashMap<(TerrainKey, WeatherKind), SpriteIndex>,
    terrain: &TerrainKey,
    weather: WeatherKind,
) -> SpriteIndex {
    sprite_indices
        .get(&(terrain.clone(), weather))
        .copied()
        .unwrap_or_else(|| {
            sprite_indices
                .get(&(terrain.clone(), WeatherKind::Clear))
                .copied()
                .expect("Missing clear texture")
        })
}

fn render_terrain_animation_data(tiles: &[TileMetadata]) -> String {
    let mut output = String::new();
    output.push_str("// This file is @generated by xtask-assets.\n\n");

    // Generate static arrays for each animated building's frame timings
    let mut const_counter = 0;
    let mut const_names = Vec::new();

    for tile in tiles {
        if tile.frames <= 1 {
            continue; // Skip static (non-animated) tiles
        }

        let const_name = format!("FRAMES_{}", const_counter);
        const_counter += 1;

        // Convert timings to u16 array literal (clamp in u32 domain, then cast)
        let timings: Vec<String> = tile
            .frame_timings
            .iter()
            .map(|t| format!("{}", (*t).min(65535) as u16))
            .collect();

        output.push_str(&format!(
            "const {}: &[u16] = &[{}];\n",
            const_name,
            timings.join(", ")
        ));

        const_names.push((tile.terrain.rust_pattern(), const_name));
    }

    output.push('\n');
    output.push_str(
        "fn get_animation_timing(terrain: GraphicalTerrain) -> Option<TerrainAnimationFrames> {\n",
    );
    output.push_str("    match terrain {\n");

    // Generate match arms referencing the const arrays
    for (pattern, const_name) in const_names {
        output.push_str(&format!(
            "        {} => Some(TerrainAnimationFrames::new({const_name})),\n",
            pattern
        ));
    }

    output.push_str("        _ => None,\n");
    output.push_str("    }\n}\n");
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    const CLEAR: Rgba<u8> = Rgba([0, 0, 0, 0]);
    const WHITE: Rgba<u8> = Rgba([255, 255, 255, 255]);
    const BODY: Rgba<u8> = Rgba([40, 60, 90, 255]);

    /// Every spark frame is drawn on the full grid, in the three inks the
    /// palette names, and is symmetric about its middle texel, so it centers
    /// on the tile it marks.
    #[test]
    fn spark_frames_are_square_symmetric_and_in_palette() {
        for rows in HIT_SPARK_FRAMES {
            for row in rows {
                assert_eq!(row.len(), rows.len());
                assert!(row.bytes().all(|texel| b".wyo".contains(&texel)));
                assert!(row.bytes().eq(row.bytes().rev()), "{row}");
            }
            assert!(rows.iter().eq(rows.iter().rev()));
        }
        let sprites = hit_spark_sprites();
        assert_eq!(
            sprites.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            [
                "Effects/Hit-0.png",
                "Effects/Hit-1.png",
                "Effects/Hit-2.png"
            ]
        );
        assert_eq!(ui_frame_variant(&sprites[0].name), "EffectsHit0");
        assert_eq!(
            ui_frame_variant("Effects/Explosion-Land-9.png"),
            "EffectsExplosionLand9"
        );
    }

    /// The signs stand in a row with the HP digits, so they are cut to the
    /// digits' size, and only in the inks the palette names.
    #[test]
    fn count_signs_are_on_the_digits_grid() {
        for (_, rows) in COUNT_SIGNS {
            for row in rows {
                assert_eq!(row.len(), 8, "{row}");
                assert!(row.bytes().all(|texel| b".wk".contains(&texel)));
            }
        }
        let sprites = count_sign_sprites();
        assert_eq!(ui_frame_variant(&sprites[0].name), "EffectsMinus");
        assert_eq!(ui_frame_variant(&sprites[1].name), "EffectsPlus");
    }

    /// A struck tile starts covered and only ever thins, so the wave reads as
    /// a fire going out and not as a flicker.
    #[test]
    fn a_blast_starts_whole_and_burns_out() {
        let burning: Vec<usize> = blast_sprites()
            .iter()
            .map(|sprite| sprite.image.pixels().filter(|texel| texel[3] > 0).count())
            .collect();
        assert_eq!(burning[0], 16 * 16);
        assert!(burning.is_sorted_by(|a, b| a >= b), "{burning:?}");
        assert!(burning.last().is_some_and(|left| *left < 16 * 16 / 4));
    }

    /// A flattened frame keeps its art and loses only its background.
    #[test]
    fn repairing_a_flattened_frame_spares_an_enclosed_pixel() {
        // A ring of body colour around one white pixel, in a white block. The
        // enclosed white is a highlight; the rest is background.
        let mut image = RgbaImage::from_pixel(5, 5, WHITE);
        for x in 1..4 {
            for y in 1..4 {
                image.put_pixel(x, y, BODY);
            }
        }
        image.put_pixel(2, 2, WHITE);

        assert!(repair_flattened_background(&mut image));

        assert_eq!(*image.get_pixel(0, 0), CLEAR, "the border is background");
        assert_eq!(*image.get_pixel(4, 4), CLEAR, "the border is background");
        assert_eq!(*image.get_pixel(1, 1), BODY, "the art is kept");
        assert_eq!(
            *image.get_pixel(2, 2),
            WHITE,
            "an enclosed background colour is art, not background"
        );
    }

    /// Background colour reaches the border through a gap in the art.
    #[test]
    fn repairing_a_flattened_frame_follows_a_gap_inward() {
        let mut image = RgbaImage::from_pixel(3, 3, WHITE);
        image.put_pixel(0, 1, BODY);
        image.put_pixel(2, 1, BODY);

        assert!(repair_flattened_background(&mut image));

        assert_eq!(*image.get_pixel(1, 1), CLEAR);
        assert_eq!(*image.get_pixel(0, 1), BODY);
    }

    /// A correctly authored frame is identified by its transparent border and
    /// is never touched.
    #[test]
    fn a_frame_with_a_transparent_border_is_left_alone() {
        let mut image = RgbaImage::from_pixel(3, 3, CLEAR);
        image.put_pixel(1, 1, WHITE);

        assert!(!repair_flattened_background(&mut image));
        assert_eq!(*image.get_pixel(1, 1), WHITE, "white art survives");
    }

    /// The background is whatever colour was flattened in, not white.
    #[test]
    fn repairing_a_flattened_frame_reads_the_background_colour_from_the_frame() {
        let grey = Rgba([176, 184, 200, 255]);
        let mut image = RgbaImage::from_pixel(3, 3, grey);
        image.put_pixel(1, 1, WHITE);

        assert!(repair_flattened_background(&mut image));

        assert_eq!(*image.get_pixel(0, 0), CLEAR);
        assert_eq!(*image.get_pixel(1, 1), WHITE);
    }

    /// Every army's every unit is baked into the cell the client draws it
    /// from when spent: the shaded first idle frame of the unit sheet.
    #[test]
    fn each_spent_cell_is_its_units_first_idle_frame_shaded() {
        use awbrn_content::{
            UnitAnimationData, get_unit_animation_frames, spent_unit_index, spent_unit_texel,
        };
        use awbrn_types::GraphicalMovement;

        // The unit definitions the generated data was made from, in sheet
        // order, with as many frames each as the sheet gives it.
        let first = UNIT_FACTIONS[0].faction;
        let mut starts: Vec<(Unit, u16)> = Unit::ALL
            .into_iter()
            .map(|unit| {
                let idle = get_unit_animation_frames(GraphicalMovement::Idle, unit, first);
                (unit, idle.start_index())
            })
            .collect();
        starts.sort_by_key(|&(_, start)| start);
        let total = UnitAnimationData::TOTAL_FRAMES as u16;
        let units: Vec<UnitDefinition> = starts
            .iter()
            .enumerate()
            .map(|(at, &(unit, start))| {
                let end = starts.get(at + 1).map_or(total, |&(_, next)| next);
                let entry = |frames: u16| UnitAnimationEntry {
                    texture: String::new(),
                    frames: vec![1; usize::from(frames)],
                };
                UnitDefinition {
                    unit,
                    idle: entry(end - start),
                    move_up: entry(0),
                    move_down: entry(0),
                    move_side: entry(0),
                }
            })
            .collect();

        // A unit sheet whose every block says which frame it is: in the
        // alpha of its first two texels, which shading keeps.
        let build = SpritesheetBuild {
            columns: UNITSHEET_COLUMNS,
            rows: (u32::from(total) * UNIT_FACTIONS.len() as u32).div_ceil(UNITSHEET_COLUMNS),
            cell_width: 23,
            cell_height: 24,
            padding_x: 2 * UNIT_SPRITESHEET_BLEED,
            padding_y: 2 * UNIT_SPRITESHEET_BLEED,
            offset_x: UNIT_SPRITESHEET_BLEED,
            offset_y: UNIT_SPRITESHEET_BLEED,
        };
        let (block_width, block_height) = (
            build.cell_width + build.padding_x,
            build.cell_height + build.padding_y,
        );
        let sheet = RgbaImage::from_fn(
            build.columns * block_width,
            build.rows * block_height,
            |x, y| {
                let frame = (y / block_height) * build.columns + x / block_width;
                let (u, v) = (x % block_width, y % block_height);
                let alpha = match (u, v) {
                    (0, 0) => frame as u8,
                    (1, 0) => (frame >> 8) as u8,
                    _ => 255,
                };
                Rgba([(u * 10) as u8, (v * 10) as u8, (frame % 251) as u8, alpha])
            },
        );
        let dir = env::temp_dir().join(format!("xtask-assets-spent-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let (source, output) = (dir.join("units.png"), dir.join("units_spent.png"));
        sheet.save(&source).unwrap();
        let rows = build_spent_unit_sheet(&source, build, &units, &output).unwrap();
        let spent = load_rgba_image(&output).unwrap();
        fs::remove_dir_all(&dir).unwrap();

        assert_eq!(rows, awbrn_content::SPENT_UNIT_SPRITESHEET_ROWS);
        let block = |image: &RgbaImage, index: u32| {
            let (x, y) = (
                index % build.columns * block_width,
                index / build.columns * block_height,
            );
            image::imageops::crop_imm(image, x, y, block_width, block_height).to_image()
        };
        for faction in UNIT_FACTIONS.map(|entry| entry.faction) {
            for unit in Unit::ALL {
                let idle = get_unit_animation_frames(GraphicalMovement::Idle, unit, faction);
                let mut expected = block(&sheet, u32::from(idle.start_index()));
                for texel in expected.pixels_mut() {
                    texel.0 = spent_unit_texel(texel.0);
                }
                let actual = block(&spent, u32::from(spent_unit_index(unit, faction)));
                assert!(actual == expected, "{unit:?} of {faction:?}");
            }
        }
    }

    #[test]
    fn a_file_with_the_same_contents_keeps_its_time() {
        let path = env::temp_dir().join(format!("awbrn-write-{}.rs", std::process::id()));
        let past = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000);
        let modified = || fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, "one").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(past)
            .unwrap();

        write_if_changed(&path, "one").unwrap();
        assert_eq!(modified(), past);
        write_if_changed(&path, "two").unwrap();
        assert_ne!(modified(), past);
        assert_eq!(fs::read(&path).unwrap(), b"two");

        fs::remove_file(&path).unwrap();
    }

    /// A block kept off one edge by a clear row is still a flattened frame,
    /// read from the block's own border.
    #[test]
    fn repairing_a_flattened_frame_looks_past_a_clear_edge() {
        let mut image = RgbaImage::from_pixel(4, 4, WHITE);
        for x in 0..4 {
            image.put_pixel(x, 0, CLEAR);
        }
        image.put_pixel(1, 2, BODY);

        assert!(repair_flattened_background(&mut image));

        assert_eq!(*image.get_pixel(0, 1), CLEAR);
        assert_eq!(*image.get_pixel(3, 3), CLEAR);
        assert_eq!(*image.get_pixel(1, 2), BODY);
    }
}
