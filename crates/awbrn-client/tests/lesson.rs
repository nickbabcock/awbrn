//! A lesson as a page runs one: a written position on the client's whole
//! app, with the reports the page is told.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use awbrn_client::core::view::Viewport;
use awbrn_client::features::ReducedMotion;
use awbrn_client::textures::TextureSource;
use awbrn_client::{
    AwbrnPlugin, BoardOpened, EventSink, LessonOutcome, LessonReport, LessonSetup,
    MapAssetPathResolver, open_lesson, order_lesson, play_lesson, play_lesson_cpu, return_lesson,
};
use awbrn_game::GameCommand;
use awbrn_map::{AwbrnMapDocument, AwbrnMapMetadata, AwbwMap, Deployment, Pos};
use awbrn_types::{PlayerFaction, Unit, VisualHp};
use bevy::prelude::*;
use bevy::time::TimeUpdateStrategy;
use serde_json::{Value, json};

const FRAME: Duration = Duration::from_millis(16);
/// Longer than any order here takes to play.
const FRAMES: usize = 2_000;

struct NoMaps;

impl MapAssetPathResolver for NoMaps {
    fn resolve_path(&self, map_id: u32) -> String {
        unreachable!("a lesson brings its map, not {map_id}")
    }
}

struct Page {
    app: App,
    reports: Arc<Mutex<Vec<LessonReport>>>,
    opened: Arc<Mutex<Vec<bool>>>,
    boards: u32,
}

impl Page {
    fn new() -> Self {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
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
            bevy::mesh::MeshPlugin,
            AwbrnPlugin::new(Arc::new(NoMaps)).with_texture_source(TextureSource::Placeholder),
        ));
        let reports = Arc::<Mutex<Vec<LessonReport>>>::default();
        let opened = Arc::<Mutex<Vec<bool>>>::default();
        let (told, seen) = (Arc::clone(&reports), Arc::clone(&opened));
        app.insert_resource(EventSink::<LessonReport>::new(move |report| {
            told.lock().unwrap().push(report);
        }))
        .insert_resource(EventSink::<BoardOpened>::new(move |board| {
            seen.lock().unwrap().push(board.keep_view);
        }));
        app.finish();
        app.cleanup();
        app.insert_resource(TimeUpdateStrategy::ManualDuration(FRAME))
            .insert_resource(ReducedMotion(true))
            .insert_resource(Viewport::from_physical(1280, 720, 1.0));
        Self {
            app,
            reports,
            opened,
            boards: 0,
        }
    }

    /// Open the lesson `setup` writes, and wait for its first report.
    fn open(&mut self, setup: Value) -> LessonReport {
        self.try_open(setup).unwrap();
        self.wait().0
    }

    fn try_open(&mut self, setup: Value) -> Result<(), String> {
        let setup: LessonSetup = serde_json::from_value(setup).unwrap();
        self.boards += 1;
        open_lesson(self.app.world_mut(), setup, self.boards)
    }

    fn order(&mut self, order: Value) -> Result<(), String> {
        let order: GameCommand = serde_json::from_value(order).unwrap();
        order_lesson(self.app.world_mut(), &order)
    }

    fn play(&mut self, order: Value) -> Result<(), String> {
        play_lesson(self.app.world_mut(), serde_json::from_value(order).unwrap())
    }

    /// The CPU's whole turn.
    fn play_cpu(&mut self) -> LessonReport {
        play_lesson_cpu(self.app.world_mut()).unwrap();
        loop {
            let report = self.wait().0;
            if !report.is_playing {
                return report;
            }
        }
    }

    /// The next report, and the frames it took.
    fn wait(&mut self) -> (LessonReport, u32) {
        for frame in 0..FRAMES {
            let next = {
                let mut reports = self.reports.lock().unwrap();
                (!reports.is_empty()).then(|| reports.remove(0))
            };
            if let Some(report) = next {
                return (report, frame as u32);
            }
            self.app.update();
        }
        panic!("the board never came to rest");
    }
}

/// Orange Star in the west and Blue Moon in the east, on plains with sea to
/// the south: `units` stand where they say.
fn document(units: &[(PlayerFaction, Unit, u8, u8)]) -> AwbrnMapDocument {
    let plains = ["1"; 10].join(",");
    let sea = ["28"; 12].join(",");
    let mut map = AwbwMap::parse_txt(&format!(
        "42,{plains},47\n39,{plains},1\n1,{plains},1\n{sea}"
    ))
    .unwrap();
    for &(faction, unit, x, y) in units {
        let hp = VisualHp::new(10);
        map.deploy(Pos::new(x, y), Deployment { unit, hp, faction })
            .unwrap();
    }
    let metadata = AwbrnMapMetadata {
        name: "Lesson".to_string(),
        author: "test".to_string(),
        player_count: 2,
    };
    AwbrnMapDocument::from_awbw_map(&map, metadata)
}

const OS: PlayerFaction = PlayerFaction::OrangeStar;
const BM: PlayerFaction = PlayerFaction::BlueMoon;

/// A tank facing a tank, and an infantry out of sight.
fn skirmish() -> Value {
    json!({
        "map": document(&[
            (OS, Unit::Tank, 2, 1),
            (BM, Unit::Tank, 5, 1),
            (BM, Unit::Infantry, 10, 0),
        ]),
        "armies": [
            { "faction": "os", "co": "andy", "funds": 3000, "powerCharge": 9000 },
            { "faction": "bm", "co": "grit", "funds": 0 },
        ],
        "fog": true,
        "units": [
            { "at": { "x": 2, "y": 1 }, "hp": 64, "fuel": 31, "ammo": 2 },
            { "at": { "x": 5, "y": 1 }, "hp": 47 },
        ],
    })
}

fn at(x: u8, y: u8) -> Value {
    json!({ "x": x, "y": y })
}

/// The unit at a tile as the page is told of it.
fn unit_at(report: &LessonReport, x: u8, y: u8) -> Option<Value> {
    let units = serde_json::to_value(&report.observation.units).unwrap();
    (units.as_array().unwrap().iter())
        .find(|unit| unit["location"]["position"] == json!([x, y]))
        .cloned()
}

/// The player's tank drives up to the enemy's and fires.
fn attack() -> Value {
    json!({
        "type": "moveUnit",
        "unit_id": 2,
        "path": [at(2, 1), at(3, 1), at(4, 1)],
        "action": { "type": "attack", "target": at(5, 1) },
    })
}

fn end_turn() -> Value {
    json!({ "type": "endTurn" })
}

#[test]
fn a_lesson_opens_on_the_position_it_is_written_with() {
    let report = Page::new().open(skirmish());

    let tank = unit_at(&report, 2, 1).unwrap();
    assert_eq!(
        (&tank["hp"], &tank["fuel"], &tank["ammo"]),
        (&json!(64), &json!(31), &json!(2))
    );
    // An enemy's exact HP never reaches the page, nor a unit in the fog.
    let enemy = unit_at(&report, 5, 1).unwrap();
    assert_eq!(enemy["hp"], json!({ "displayed": 5 }));
    assert_eq!(unit_at(&report, 10, 0), None);
    // The first turn's income is not paid on top of the funds written.
    let player = serde_json::to_value(&report.observation.players[0]).unwrap();
    assert_eq!(player["funds"], 3000);
    assert_eq!(player["commanders"][0]["power_charge"], 9000);
    assert!(report.is_player_turn && !report.is_playing);
}

#[test]
fn a_setup_that_makes_no_position_says_why() {
    let mut page = Page::new();
    for (field, value, why) in [
        ("units", json!([{ "at": at(3, 1) }]), "no unit at 3, 1"),
        ("units", json!([{ "at": at(2, 1), "hp": 101 }]), "101"),
        ("units", json!([{ "at": at(2, 1), "hidden": true }]), "hide"),
        (
            "armies",
            json!([{ "faction": "os", "co": "andy" }]),
            "Blue Moon",
        ),
    ] {
        let mut setup = skirmish();
        setup[field] = value;
        let refused = page.try_open(setup).unwrap_err();
        assert!(refused.contains(why), "{why:?}: {refused}");
    }
}

/// The player orders their own army on their own turn; each of the enemy's
/// orders waits for the board to rest.
#[test]
fn each_side_takes_its_turn() {
    let mut page = Page::new();
    page.open(skirmish());
    let retreat = json!({
        "type": "moveUnit", "unit_id": 3, "path": [at(5, 1), at(6, 1)],
    });
    page.order(retreat.clone()).unwrap_err();
    page.play(retreat.clone()).unwrap_err();
    page.order(attack()).unwrap();
    let (fought, _) = page.wait();
    let events = serde_json::to_value(&fought.events).unwrap();
    let mut kinds = events.as_array().unwrap().iter();
    assert!(kinds.any(|event| event["type"] == "combat-engaged"));
    assert!(unit_at(&fought, 4, 1).is_some());

    page.order(end_turn()).unwrap();
    assert!(!page.wait().0.is_player_turn);
    page.order(retreat.clone()).unwrap_err();
    for (order, position) in [(retreat, 3), (end_turn(), 4)] {
        page.play(order.clone()).unwrap();
        page.play(order).unwrap_err();
        let (report, frames) = page.wait();
        assert_eq!((report.position, report.is_playing), (position, false));
        assert!(FRAME * frames >= Duration::from_millis(450), "{frames}");
        assert_eq!(report.is_player_turn, position == 4);
    }
}

/// The player's tank stands on the path the script names, and then on the
/// tile it ends on.
#[test]
fn a_scripted_move_goes_round_the_player_or_is_left_out() {
    let mut page = Page::new();
    page.open(skirmish());
    page.order(attack()).unwrap();
    page.wait();
    page.order(end_turn()).unwrap();
    page.wait();
    let to = |x: u8| json!({ "type": "moveUnit", "unit_id": 3, "path": [at(5, 1), at(x, 1)] });
    page.play(to(4)).unwrap();
    let (refused, _) = page.wait();
    assert_eq!((refused.position, refused.events.len()), (2, 0));
    page.play(to(3)).unwrap();
    let (moved, _) = page.wait();
    assert!(unit_at(&moved, 3, 1).is_some());
}

/// The CPU, in fog, orders its two units and ends its turn. Going back stops
/// one on its way, and keeps the view.
#[test]
fn the_cpu_plays_a_turn_and_the_page_goes_back() {
    let mut page = Page::new();
    let opened = page.open(skirmish());
    for _ in 0..2 {
        page.order(end_turn()).unwrap();
        let report = page.play_cpu();
        assert_eq!(report.position, 4);
        assert!(report.is_player_turn);

        page.order(end_turn()).unwrap();
        play_lesson_cpu(page.app.world_mut()).unwrap();
        page.boards += 1;
        return_lesson(page.app.world_mut(), 0, page.boards).unwrap();
        let back = page.wait().0;
        assert_eq!(back.observation, opened.observation);
        assert!(!back.is_playing);
    }
    page.open(skirmish());
    let kept = page.opened.lock().unwrap().clone();
    assert_eq!(kept, [false, true, true, false]);
}

/// Each lesson of the tutorial, played to its end by an army that wins it. A
/// change to the rules or to the Easy CPU can put the units elsewhere, and
/// then an order here is refused.
#[test]
fn every_lesson_can_be_won() {
    let lines: HashMap<String, Value> =
        serde_json::from_str(include_str!("lesson_lines.json")).unwrap();
    std::thread::scope(|scope| {
        for (id, line) in &lines {
            scope.spawn(move || win(id, line));
        }
    });
}

fn win(id: &str, line: &Value) {
    let web = concat!(env!("CARGO_MANIFEST_DIR"), "/../../web/src/learn/lessons");
    let file = std::fs::read_to_string(format!("{web}/{id}.json")).unwrap();
    let lesson: Value = serde_json::from_str(&file).unwrap();
    let mut page = Page::new();
    let mut report = page.open(lesson["setup"].clone());
    for (at, order) in line["orders"].as_array().unwrap().iter().enumerate() {
        page.order(order.clone())
            .unwrap_or_else(|error| panic!("{id}, order {at}: {error}"));
        report = page.wait().0;
        let day = report.observation.turn.day;
        if report.is_player_turn || report.outcome.is_some() {
            continue;
        }
        let script = lesson["firstDay"].as_array().filter(|_| day == 1);
        report = match script {
            Some(script) => {
                for order in script {
                    page.play(order.clone()).unwrap();
                    page.wait();
                }
                page.play(end_turn()).unwrap();
                page.wait().0
            }
            None => page.play_cpu(),
        };
        assert!(
            report.is_player_turn || report.outcome.is_some(),
            "{id}, day {day}"
        );
    }
    assert_eq!(json!(report.observation.turn.day), line["day"], "{id}");
    let goal = &lesson["goals"].as_array().unwrap().last().unwrap()["when"];
    if goal.is_null() {
        assert_eq!(report.outcome, Some(LessonOutcome::Won), "{id}");
        return;
    }
    // Two lessons are won by where the player stands, or by what they own.
    let board = serde_json::to_value(&report.observation.board).unwrap();
    let own = goal["own"].as_array().into_iter().flatten();
    let stands = goal["all"].as_array().into_iter().flatten();
    let stands = stands.filter_map(|part| part["units"]["in"].as_array());
    let coordinate = |value: &Value| value.as_u64().unwrap() as u8;
    let mut wanted = 0;
    for tile in own {
        let (x, y) = (coordinate(&tile[0]), coordinate(&tile[1]));
        assert_eq!(
            board["tiles"][y as usize][x as usize]["owner"], "0",
            "{id} {x},{y}"
        );
        wanted += 1;
    }
    for area in stands {
        let unit = unit_at(&report, coordinate(&area[0]), coordinate(&area[1]));
        assert_eq!(unit.unwrap()["owner"], "0", "{id} {area:?}");
        wanted += 1;
    }
    assert_eq!(wanted, 2, "{id}");
}
