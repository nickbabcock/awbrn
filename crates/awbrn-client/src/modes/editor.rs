//! The map editor: a board that is drawn on rather than played.
//!
//! The rules of an edit live in [`awbrn_map::editor`]. This mode is what puts
//! them on screen: it holds the open map, turns a pointer into a stroke, and
//! gives the board the tiles an edit changed. Nothing here decides what a road
//! looks like or where a mirror lands.
//!
//! The board is the same board every other mode draws. Terrain tiles, units,
//! the camera and the tile cursor are the ones the client already has, so a map
//! is edited against exactly the picture it will be played on.

mod marks;

use crate::core::coords::tile_center_world_position;
use crate::core::{AppState, GameMode};
use crate::features::CameraCommand;
use crate::features::camera::{FitCeiling, FocusBoardOn};
use crate::features::event_bus::EventSink;
use crate::features::input::{
    DragOwner, PointerGesture, PointerGestureKind, PointerSet, PointerState,
};
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::{
    BoardIndex, BoardOf, Faction, GameMap, GraphicalHp, TerrainTile, Unit, UnitActive, board_root,
    initialize_terrain_semantic_world,
};
use awbrn_map::editor::{ArmyRoster, BoardChanges, Brush, MapEditor, ResizeAnchor, Symmetry};
use awbrn_map::rules::{DEFAULT_INCOME_PER_PROPERTY, pays_income};
use awbrn_map::{AwbrnMapMetadata, AwbwMap, Dimensions, Pos, Tile};
use awbrn_types::{AwbwTerrain, FactionCode, PlayerFaction, Property, VisualHp};
use bevy::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

/// The map that is open, and the brush that is loaded.
#[derive(Debug, Resource)]
pub struct EditorSession {
    /// The host's number for the request the board was opened for, which
    /// every command the host sends for it names.
    ticket: u32,
    editor: MapEditor,
    brush: Brush,
    /// The tiles of the problem the page has in focus, ringed on the board.
    focus: Vec<Pos>,
}

impl EditorSession {
    pub(crate) fn new(map: AwbwMap) -> EditorSession {
        EditorSession {
            ticket: 0,
            editor: MapEditor::open(map),
            brush: Brush::Terrain {
                terrain: AwbwTerrain::Plain,
            },
            focus: Vec::new(),
        }
    }

    /// The map as it now stands, with its player count.
    pub fn document(&self, name: String, author: String) -> awbrn_map::AwbrnMapDocument {
        let player_count = u32::try_from(self.editor.map().factions().len())
            .expect("an AWBW map has fewer than u32 player factions");
        self.editor.document(AwbrnMapMetadata {
            name,
            author,
            player_count,
        })
    }
}

/// What the browser asks the editor to do.
///
/// A stroke is normally made with the pointer over the board, which the mode
/// turns into these same commands. The browser sends them directly for the
/// things a pointer cannot say: which brush is loaded, how the board is
/// folded, and what shape it is.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum EditorCommand {
    /// Load a brush. It stays loaded until another one replaces it.
    SetBrush {
        brush: Brush,
    },
    /// Change how an edit is repeated. A mode the board refuses is not taken.
    SetSymmetry {
        symmetry: Symmetry,
    },
    /// Change which armies the images of an edit are shared out to.
    SetRoster {
        #[cfg_attr(target_family = "wasm", tsify(type = "string[]"))]
        factions: Vec<FactionCode>,
    },
    /// Open a stroke, so that everything painted until it ends is one undo
    /// step. A drag across twenty tiles is one act to whoever drew it.
    BeginStroke,
    /// Close the stroke in flight. A stroke that changed nothing records
    /// nothing.
    EndStroke,
    /// Load the brush that would draw what is already on one tile.
    ///
    /// `groundOnly` asks for the tile under a unit rather than the unit, which
    /// is the only way to reach ground somebody is standing on.
    // The outer rename reaches the variants, not the fields inside one, and
    // this is the only variant here with a field of two words.
    #[serde(rename_all = "camelCase")]
    PickBrush {
        position: Tile,
        #[serde(default)]
        ground_only: bool,
    },
    /// Put the loaded brush on one tile, without the pointer.
    Paint {
        position: Tile,
    },
    Undo,
    Redo,
    /// Cover the whole board with one terrain, and take every unit off it.
    /// The terrain is named by its AWBW terrain id.
    Fill {
        #[cfg_attr(target_family = "wasm", tsify(type = "number"))]
        terrain: AwbwTerrain,
    },
    /// Change the shape of the board.
    Resize {
        width: u8,
        height: u8,
        anchor: ResizeAnchor,
    },
    /// Ring the tiles of one problem, and with `center` bring the first into
    /// view. No tiles clears the ring.
    FocusTiles {
        tiles: Vec<EditorTile>,
        #[serde(default)]
        #[cfg_attr(target_family = "wasm", tsify(optional))]
        center: bool,
    },
}

/// The commands that arrived since the last frame: the board's own, from
/// the pointer and the keys, and the host's, each with the host's number for
/// the board it was sent for.
#[derive(Debug, Resource, Default)]
pub struct EditorCommandQueue(VecDeque<(Option<u32>, EditorCommand)>);

impl EditorCommandQueue {
    /// A command of the board's own, for the board on screen.
    pub fn push(&mut self, command: EditorCommand) {
        self.0.push_back((None, command));
    }

    /// A command the host sent for the board it numbered `ticket`: run on
    /// that board, which may still be coming, and on no other.
    pub fn push_for(&mut self, ticket: u32, command: EditorCommand) {
        self.0.push_back((Some(ticket), command));
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The commands for the board numbered `ticket`, in the order they
    /// came. Those for a board still coming wait for it; those for a board
    /// this one replaced go.
    fn take_for(&mut self, ticket: u32) -> Vec<EditorCommand> {
        let (taken, coming) = std::mem::take(&mut self.0)
            .into_iter()
            .filter(|(sent_for, _)| sent_for.is_none_or(|sent_for| sent_for >= ticket))
            .partition::<VecDeque<_>, _>(|(sent_for, _)| {
                sent_for.is_none_or(|sent_for| sent_for == ticket)
            });
        self.0 = coming;
        taken.into_iter().map(|(_, command)| command).collect()
    }
}

/// Take `command`, which the host sent for the board it numbered `ticket`,
/// if that is the board asked for last: it waits for that board if it is
/// still coming, and is run on it alone. A command for any other board is
/// for one that is not coming, or is being put away, and is refused. Says
/// whether it was taken.
pub fn send_editor_command(world: &mut World, ticket: u32, command: EditorCommand) -> bool {
    if !world
        .get_resource::<crate::loading::BoardLoading>()
        .is_some_and(|loading| loading.is_asked(ticket))
    {
        return false;
    }
    world
        .resource_mut::<EditorCommandQueue>()
        .push_for(ticket, command);
    true
}

/// One army on the board, and what it holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct EditorArmy {
    #[cfg_attr(target_family = "wasm", tsify(type = "string"))]
    pub faction: FactionCode,
    /// Where the army's headquarters stand, in board order. A playable army
    /// holds one.
    pub hq_at: Vec<EditorTile>,
    /// Every building the army holds, headquarters included.
    pub properties: u32,
    /// How many bases, airports and ports the army can build from.
    pub production: u32,
    /// An army that holds a lab needs no headquarters.
    pub labs: u32,
    pub units: u32,
    /// Funds per turn the army's buildings pay.
    pub income: u32,
}

/// One tile, named the way the board names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct EditorTile {
    pub x: u8,
    pub y: u8,
}

impl EditorTile {
    fn pos(self) -> Pos {
        Pos::new(self.x, self.y)
    }
}

impl From<Pos> for EditorTile {
    fn from(position: Pos) -> Self {
        EditorTile {
            x: position.x,
            y: position.y,
        }
    }
}

/// What the board holds, as the editor reads it, after every command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct EditorStateChanged {
    pub width: u8,
    pub height: u8,
    /// The armies that hold anything, in the order the game lists them.
    pub armies: Vec<EditorArmy>,
    pub neutral_properties: u32,
    pub units: u32,
    pub symmetry: Symmetry,
    /// The modes this board can be folded with. A board that is not square
    /// refuses the quarter turn and both diagonals.
    pub available_symmetries: Vec<Symmetry>,
    /// The tiles whose ground does not fold under the mode in use, one group
    /// per set of tiles a stroke reaches together, in board order.
    pub uneven_groups: Vec<Vec<EditorTile>>,
    /// Funds per turn every income-paying building on the board is worth,
    /// whoever holds it.
    pub board_income: u32,
    pub can_undo: bool,
    pub can_redo: bool,
    /// The step of history the board is at: 0 as opened, a new id for each
    /// edit, and the id of the step an undo or redo lands on.
    pub history_id: u32,
    /// Whether the terrain or units differ from the board as opened.
    pub board_changed: bool,
    pub brush: Brush,
    #[cfg_attr(target_family = "wasm", tsify(type = "string[]"))]
    pub roster: Vec<FactionCode>,
}

/// The stroke the pointer is drawing, if a drag opened one.
#[derive(Debug, Resource, Default, PartialEq, Eq)]
pub(crate) enum StrokeInFlight {
    #[default]
    Closed,
    /// A drag is painting. `last` is the tile it last painted, so the next
    /// move paints the tiles between, and not the same tile again.
    Open { last: Option<Pos> },
}

/// Drops what the last edit left behind when the editor closes.
///
/// A stroke that was open when the mode closed would otherwise carry on into
/// the next drag. The session goes too, so that nothing reads or saves the old
/// board while the next one loads. The queue is not cleared here: reopening the
/// editor passes through this, after the new board's first commands arrived,
/// and each command the host sends names the board it is for.
pub(crate) fn cleanup_editor_input(
    mut commands: Commands,
    mut stroke: ResMut<StrokeInFlight>,
    mut ceiling: ResMut<FitCeiling>,
) {
    commands.remove_resource::<EditorSession>();
    *stroke = StrokeInFlight::Closed;
    *ceiling = FitCeiling::Opening;
}

/// The board a map maker draws on opens as large as its canvas allows.
fn let_the_board_fill_its_canvas(mut ceiling: ResMut<FitCeiling>) {
    *ceiling = FitCeiling::Maximum;
}

/// Puts the open map on the board once the assets are ready.
pub(crate) fn initialize_editor_world(world: &mut World) {
    let Some(pending) = world.remove_resource::<crate::loading::LoadedEditorMap>() else {
        return;
    };

    // The board is laid in `GameMap` as the game is entered, before it is
    // built. It is set again here so that this system does not depend on
    // that step.
    let mut session = EditorSession::new(pending.0);
    session.ticket = world
        .get_resource::<crate::loading::BoardLoading>()
        .map_or(0, crate::loading::BoardLoading::ticket);
    world
        .resource_mut::<GameMap>()
        .set(session.editor.drawn().clone());
    world.insert_resource(session);
    // The editor has no fog, and the last board's must not shade this one.
    let dimensions = world.resource::<GameMap>().dimensions();
    world
        .resource_mut::<crate::features::visibility::ViewerVisibility>()
        .reset(false, dimensions);

    rebuild_board(world);
    report_state(world);
    world.write_message(CameraCommand::FitNewBoard);
}

/// Rebuilds every tile and unit from the open map.
///
/// This is what a resize needs, and it is also how the board is first drawn.
/// Everything else changes tiles one at a time.
fn rebuild_board(world: &mut World) {
    let root = initialize_terrain_semantic_world(world);

    let units: Vec<(Pos, awbrn_types::Unit, PlayerFaction, VisualHp)> = {
        let session = world.resource::<EditorSession>();
        session
            .editor
            .map()
            .deployments()
            .iter()
            .map(|(position, deployment)| {
                (position, deployment.unit, deployment.faction, deployment.hp)
            })
            .collect()
    };

    for (position, unit, faction, hp) in units {
        spawn_editor_unit(world, root, position, unit, faction, hp);
    }
}

fn spawn_editor_unit(
    world: &mut World,
    root: Entity,
    position: Pos,
    unit: awbrn_types::Unit,
    faction: PlayerFaction,
    hp: VisualHp,
) {
    world.spawn((
        MapPosition::from(position),
        Unit(unit),
        Faction(faction),
        GraphicalHp::Visible(hp),
        // Nothing on an edited board has spent its turn, so every unit is drawn
        // at full strength rather than grayed out.
        UnitActive,
        BoardOf(root),
    ));
}

/// Runs everything the browser and the pointer asked for this frame.
///
/// It is one exclusive system because an edit can change the shape of the
/// board, and rebuilding the board is not something a queue of deferred
/// commands can be trusted to interleave with a stroke.
pub(crate) fn run_editor_commands(world: &mut World) {
    let ticket = world.resource::<EditorSession>().ticket;
    let commands = world.resource_mut::<EditorCommandQueue>().take_for(ticket);
    if commands.is_empty() {
        return;
    }

    for command in commands {
        let changes = apply_command(world, command);
        if !changes.is_empty() {
            apply_changes(world, &changes);
        }
    }

    // Every command reports, whether or not it moved a tile: loading a brush
    // and setting a fold both change what the panels have to say.
    report_state(world);
}

/// The map document for the board the host numbered `ticket`, once every
/// queued command has landed, or `None` unless that board is the editor on
/// screen and the board asked for last: a save never reads one board as
/// another.
///
/// A save can arrive in the same frame as the last edits, before they run.
pub fn editor_document(
    world: &mut World,
    name: String,
    author: String,
    ticket: u32,
) -> Option<awbrn_map::AwbrnMapDocument> {
    if !world
        .get_resource::<crate::loading::BoardLoading>()
        .is_some_and(|loading| loading.is_asked(ticket))
        || world.get_resource::<EditorSession>()?.ticket != ticket
    {
        return None;
    }
    run_editor_commands(world);
    Some(world.resource::<EditorSession>().document(name, author))
}

fn apply_command(world: &mut World, command: EditorCommand) -> BoardChanges {
    let mut session = world.resource_mut::<EditorSession>();
    match command {
        EditorCommand::SetBrush { brush } => {
            session.brush = brush;
            BoardChanges::default()
        }
        EditorCommand::SetSymmetry { symmetry } => {
            session.editor.set_symmetry(symmetry);
            BoardChanges::default()
        }
        EditorCommand::SetRoster { factions } => {
            session.editor.set_roster(ArmyRoster::new(
                factions.into_iter().map(FactionCode::faction),
            ));
            BoardChanges::default()
        }
        EditorCommand::BeginStroke => {
            session.editor.begin_stroke();
            BoardChanges::default()
        }
        EditorCommand::EndStroke => {
            session.editor.end_stroke();
            BoardChanges::default()
        }
        EditorCommand::PickBrush {
            position,
            ground_only,
        } => {
            // A pick off an empty tile is not an error; it is a pointer that
            // ended up past the edge of the board, and the loaded brush stays.
            if let Some(brush) = session.editor.brush_at(position.into(), ground_only) {
                session.brush = brush;
            }
            BoardChanges::default()
        }
        EditorCommand::Paint { position } => {
            let brush = session.brush;
            session.editor.paint(position.into(), brush)
        }
        EditorCommand::Undo => session.editor.undo(),
        EditorCommand::Redo => session.editor.redo(),
        EditorCommand::Fill { terrain } => session.editor.fill(terrain),
        EditorCommand::Resize {
            width,
            height,
            anchor,
        } => {
            if width == 0 || height == 0 {
                BoardChanges::default()
            } else {
                session
                    .editor
                    .resize(Dimensions::new(width, height), anchor)
            }
        }
        EditorCommand::FocusTiles { tiles, center } => {
            focus_tiles(world, tiles, center);
            BoardChanges::default()
        }
    }
}

fn focus_tiles(world: &mut World, tiles: Vec<EditorTile>, center: bool) {
    let mut session = world.resource_mut::<EditorSession>();
    let dimensions = session.editor.dimensions();
    session.focus = tiles
        .into_iter()
        .map(EditorTile::pos)
        .filter(|tile| dimensions.contains(*tile))
        .collect();
    let Some(lead) = session.focus.first().copied().filter(|_| center) else {
        return;
    };
    let lead = tile_center_world_position(lead, world.resource::<GameMap>()).to_vec2();
    world.write_message(FocusBoardOn { world: lead });
}

/// Gives the board the tiles an edit changed, and nothing else.
fn apply_changes(world: &mut World, changes: &BoardChanges) {
    if changes.dimensions.is_some() {
        let drawn = world.resource::<EditorSession>().editor.drawn().clone();
        world.resource_mut::<GameMap>().set(drawn);
        rebuild_board(world);
        // A board of a new shape opens fitted, as the first one did.
        world.write_message(CameraCommand::FitNewBoard);
        return;
    }

    for change in &changes.terrain {
        world
            .resource_mut::<GameMap>()
            .set_terrain(change.position, change.terrain);
        let Ok(entity) = world
            .resource::<BoardIndex>()
            .terrain_entity(change.position)
        else {
            continue;
        };
        // The component is immutable, so the tile takes a new one rather than
        // being written through.
        world.entity_mut(entity).insert(TerrainTile {
            terrain: change.terrain,
        });
    }

    if changes.units.is_empty() {
        return;
    }

    let Some(root) = board_root(world) else {
        return;
    };
    for change in &changes.units {
        if let Ok(Some(held)) = world.resource::<BoardIndex>().unit_entity(change.position) {
            world.entity_mut(held).despawn();
        }
        let Some(deployment) = change.deployment else {
            continue;
        };
        spawn_editor_unit(
            world,
            root,
            change.position,
            deployment.unit,
            deployment.faction,
            VisualHp::new(deployment.hp),
        );
    }
}

/// Tells the browser what the board now holds, and marks its problems.
fn report_state(world: &mut World) {
    let state = read_state(world.resource::<EditorSession>());
    marks::redraw_problem_marks(world, &state);
    if let Some(sink) = world.get_resource::<EventSink<EditorStateChanged>>() {
        sink.emit(state);
    }
}

/// Reads the board, army by army.
fn read_state(session: &EditorSession) -> EditorStateChanged {
    let editor = &session.editor;
    let map = editor.map();
    let dimensions = map.dimensions();
    let property_income = u32::try_from(DEFAULT_INCOME_PER_PROPERTY).unwrap_or(u32::MAX);

    let mut armies: Vec<EditorArmy> = Vec::new();
    fn army_of(armies: &mut Vec<EditorArmy>, faction: PlayerFaction) -> &mut EditorArmy {
        let faction = FactionCode::from(faction);
        let seat = match armies.iter().position(|held| held.faction == faction) {
            Some(seat) => seat,
            None => {
                armies.push(EditorArmy {
                    faction,
                    hq_at: Vec::new(),
                    properties: 0,
                    production: 0,
                    labs: 0,
                    units: 0,
                    income: 0,
                });
                armies.len() - 1
            }
        };
        &mut armies[seat]
    }

    let mut neutral_properties = 0;
    let mut board_income: u32 = 0;
    for (position, terrain) in map.iter() {
        let AwbwTerrain::Property(property) = terrain else {
            continue;
        };
        // The ruleset says which buildings pay: a com tower and a lab pay
        // nothing.
        let income = if pays_income(terrain) {
            property_income
        } else {
            0
        };
        board_income = board_income.saturating_add(income);
        let awbrn_types::Faction::Player(faction) = property.faction() else {
            neutral_properties += 1;
            continue;
        };
        let army = army_of(&mut armies, faction);
        army.properties += 1;
        army.income = army.income.saturating_add(income);
        if matches!(property, Property::HQ(_)) {
            army.hq_at.push(position.into());
        }
        if matches!(property, Property::Lab(_)) {
            army.labs += 1;
        }
        if matches!(
            property,
            Property::Base(_) | Property::Airport(_) | Property::Port(_)
        ) {
            army.production += 1;
        }
    }

    let mut units = 0;
    for (_, deployment) in map.deployments().iter() {
        units += 1;
        army_of(&mut armies, deployment.faction).units += 1;
    }

    armies.sort_by_key(|held| held.faction.faction());

    EditorStateChanged {
        width: dimensions.width(),
        height: dimensions.height(),
        armies,
        neutral_properties,
        units,
        symmetry: editor.symmetry(),
        available_symmetries: Symmetry::ALL
            .into_iter()
            .filter(|symmetry| symmetry.fits(dimensions))
            .collect(),
        uneven_groups: editor
            .uneven_groups()
            .into_iter()
            .map(|group| group.into_iter().map(EditorTile::from).collect())
            .collect(),
        board_income,
        can_undo: editor.can_undo(),
        can_redo: editor.can_redo(),
        history_id: editor.history_id(),
        board_changed: editor.board_changed(),
        brush: session.brush,
        roster: editor
            .roster()
            .seats()
            .iter()
            .copied()
            .map(FactionCode::from)
            .collect(),
    }
}

/// Claims a drag for the brush, so that the camera does not pan under it.
///
/// Holding space gives the drag back to the camera, which is the gesture every
/// drawing tool uses and the only way to reach a board larger than the window
/// without putting the brush down. A finger that stopped the board gliding
/// pans too, rather than painting where it landed to stop it.
pub(crate) fn claim_drag_for_brush(
    mut gestures: MessageReader<PointerGesture>,
    keys: Res<ButtonInput<KeyCode>>,
    pointer: Option<Res<PointerState>>,
    mut owner: ResMut<DragOwner>,
) {
    let caught = pointer.is_some_and(|pointer| pointer.caught_a_glide());
    for gesture in gestures.read() {
        match gesture.kind {
            PointerGestureKind::DragStart => {
                if !keys.pressed(KeyCode::Space) && !caught && gesture.tile().is_some() {
                    *owner = DragOwner::Brush;
                }
            }
            PointerGestureKind::DragEnd | PointerGestureKind::DragCancel => {
                *owner = DragOwner::Camera;
            }
            _ => {}
        }
    }
}

/// Whether the pointer is picking a brush up rather than putting one down.
///
/// Alt is the eyedropper everywhere a picture is drawn, and it is read here
/// the same way space is read for the pan: off the keyboard rather than off
/// the pointer, because the board is where both gestures are made. Shift with
/// it asks for the ground rather than the unit standing on it.
fn eyedropper(keys: &ButtonInput<KeyCode>) -> Option<bool> {
    if !keys.pressed(KeyCode::AltLeft) && !keys.pressed(KeyCode::AltRight) {
        return None;
    }
    Some(keys.pressed(KeyCode::ShiftLeft) || keys.pressed(KeyCode::ShiftRight))
}

/// Turns a gesture over the board into a stroke.
pub(crate) fn paint_from_pointer(
    mut gestures: MessageReader<PointerGesture>,
    keys: Res<ButtonInput<KeyCode>>,
    owner: Res<DragOwner>,
    mut queue: ResMut<EditorCommandQueue>,
    mut stroke: ResMut<StrokeInFlight>,
) {
    let picking = eyedropper(&keys);

    for gesture in gestures.read() {
        match gesture.kind {
            PointerGestureKind::Tap => {
                let Some(position) = gesture.tile() else {
                    continue;
                };
                queue.push(match picking {
                    Some(ground_only) => EditorCommand::PickBrush {
                        position: position.into(),
                        ground_only,
                    },
                    None => EditorCommand::Paint {
                        position: position.into(),
                    },
                });
            }
            PointerGestureKind::DragStart => {
                if *owner != DragOwner::Brush {
                    continue;
                }
                // A pick is one act on one tile, so a drag that starts with alt
                // held reads the tile it started on and opens no stroke. The
                // drag is still claimed, so the board does not slide under it.
                if let Some(ground_only) = picking {
                    if let Some(position) = gesture.tile() {
                        queue.push(EditorCommand::PickBrush {
                            position: position.into(),
                            ground_only,
                        });
                    }
                    continue;
                }
                queue.push(EditorCommand::BeginStroke);
                if let Some(position) = gesture.tile() {
                    queue.push(EditorCommand::Paint {
                        position: position.into(),
                    });
                }
                *stroke = StrokeInFlight::Open {
                    last: gesture.tile(),
                };
            }
            PointerGestureKind::DragMove => {
                let StrokeInFlight::Open { last } = &mut *stroke else {
                    continue;
                };
                let Some(position) = gesture.tile() else {
                    continue;
                };
                // A fast pointer jumps tiles between two moves. The tiles it
                // jumped are painted too, so a road drawn quickly has no gaps.
                match *last {
                    Some(from) => {
                        for position in tiles_between(from, position) {
                            queue.push(EditorCommand::Paint {
                                position: position.into(),
                            });
                        }
                    }
                    None => queue.push(EditorCommand::Paint {
                        position: position.into(),
                    }),
                }
                *last = Some(position);
            }
            PointerGestureKind::DragEnd | PointerGestureKind::DragCancel => {
                if *stroke != StrokeInFlight::Closed {
                    queue.push(EditorCommand::EndStroke);
                    *stroke = StrokeInFlight::Closed;
                }
            }
        }
    }
}

/// The tiles a stroke crosses from `from` to `to`, without `from`.
///
/// Each step goes to a tile that shares a side with the one before. A road
/// that steps diagonally does not join, so a diagonal stroke paints a stair.
/// The result is empty when the two tiles are the same.
fn tiles_between(from: Pos, to: Pos) -> Vec<Pos> {
    let (mut x, mut y) = (i32::from(from.x), i32::from(from.y));
    let (dx, dy) = (i32::from(to.x) - x, i32::from(to.y) - y);
    let (across, down) = (dx.abs(), dy.abs());
    let (step_x, step_y) = (dx.signum(), dy.signum());

    let mut tiles = Vec::with_capacity(usize::try_from(across + down).unwrap_or(0));
    let (mut moved_x, mut moved_y) = (0, 0);
    while moved_x < across || moved_y < down {
        // Step along the axis whose next tile center is nearer the line.
        if (1 + 2 * moved_x) * down < (1 + 2 * moved_y) * across {
            x += step_x;
            moved_x += 1;
        } else {
            y += step_y;
            moved_y += 1;
        }
        if let (Ok(x), Ok(y)) = (u8::try_from(x), u8::try_from(y)) {
            tiles.push(Pos::new(x, y));
        }
    }
    tiles
}

/// Undo and redo from the keyboard, where a drawing tool puts them.
pub(crate) fn undo_from_keyboard(
    keys: Res<ButtonInput<KeyCode>>,
    mut queue: ResMut<EditorCommandQueue>,
) {
    let held = keys.pressed(KeyCode::ControlLeft)
        || keys.pressed(KeyCode::ControlRight)
        || keys.pressed(KeyCode::SuperLeft)
        || keys.pressed(KeyCode::SuperRight);
    if !held {
        return;
    }

    let shifted = keys.pressed(KeyCode::ShiftLeft) || keys.pressed(KeyCode::ShiftRight);
    if keys.just_pressed(KeyCode::KeyZ) {
        queue.push(if shifted {
            EditorCommand::Redo
        } else {
            EditorCommand::Undo
        });
    } else if keys.just_pressed(KeyCode::KeyY) {
        queue.push(EditorCommand::Redo);
    }
}

#[derive(Debug)]
pub struct EditorPlugin;

impl Plugin for EditorPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<EditorCommandQueue>()
            .init_resource::<StrokeInFlight>()
            .add_systems(
                Update,
                claim_drag_for_brush
                    .in_set(PointerSet::Claim)
                    .run_if(in_state(GameMode::Editor)),
            )
            .add_systems(
                Update,
                paint_from_pointer
                    .in_set(PointerSet::Consume)
                    .run_if(in_state(GameMode::Editor)),
            )
            .add_systems(
                OnEnter(AppState::InGame),
                marks::create_mark_art
                    .in_set(crate::core::board_scope::BoardEnter::Build)
                    .before(initialize_editor_world)
                    .run_if(in_state(GameMode::Editor)),
            )
            .add_systems(
                Update,
                marks::draw_landings
                    .in_set(PointerSet::Present)
                    .before(crate::projection::ClientProjectionSet::SyncRender)
                    .run_if(in_state(AppState::InGame))
                    .run_if(in_state(GameMode::Editor))
                    .run_if(resource_exists::<EditorSession>)
                    .run_if(resource_exists::<marks::MarkArt>),
            )
            .add_systems(
                Update,
                undo_from_keyboard
                    // An undo pressed in the frame of a stroke undoes what was
                    // already on the board, and lands in that frame.
                    .before(paint_from_pointer)
                    .run_if(in_state(AppState::InGame))
                    .run_if(in_state(GameMode::Editor)),
            )
            .add_systems(OnEnter(GameMode::Editor), let_the_board_fill_its_canvas)
            .add_systems(
                OnExit(GameMode::Editor),
                (cleanup_editor_input, marks::uncover_tiles),
            )
            .add_systems(
                Update,
                run_editor_commands
                    .after(PointerSet::Consume)
                    // Before the board is projected and the cursor drawn, so
                    // an edit shows in the frame it is sent.
                    .before(crate::projection::ClientProjectionSet::RebuildKnowledge)
                    .before(PointerSet::Present)
                    .run_if(in_state(GameMode::Editor))
                    .run_if(resource_exists::<EditorSession>),
            );
    }
}

#[cfg(test)]
impl EditorSession {
    /// The session of the board the host numbered `ticket`, as a test lays
    /// one.
    pub(crate) fn ticket_for_test(&mut self, ticket: u32) {
        self.ticket = ticket;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::visuals::units::UnderLanding;
    use awbrn_map::editor::Connection;
    use awbrn_types::{GraphicalTerrain, PropertyKind};

    fn session(width: u8, height: u8) -> EditorSession {
        EditorSession::new(AwbwMap::new(
            Dimensions::new(width, height),
            AwbwTerrain::Plain,
        ))
    }

    /// A world with the board a headless editor needs, and nothing else.
    ///
    /// No renderer, no assets and no window: everything below is the pipeline
    /// from a command to the tiles on the board, which is the part that has to
    /// hold whether or not anything is on screen.
    fn editor_world(width: u8, height: u8) -> App {
        let mut app = App::new();
        app.add_plugins(awbrn_bevy::GameWorldPlugin);
        open_editor(app, width, height)
    }

    fn open_editor(mut app: App, width: u8, height: u8) -> App {
        // The board the host numbered 0, asked for last.
        app.init_resource::<crate::loading::BoardLoading>()
            .init_resource::<EditorCommandQueue>()
            .add_message::<CameraCommand>()
            .add_message::<FocusBoardOn>();
        app.world_mut()
            .insert_resource(crate::loading::LoadedEditorMap(AwbwMap::new(
                Dimensions::new(width, height),
                AwbwTerrain::Plain,
            )));
        initialize_editor_world(app.world_mut());
        app
    }

    #[test]
    fn a_saved_draft_counts_factions_from_properties_and_units() {
        let mut draft = session(5, 5);
        assert_eq!(
            draft
                .document("Draft".into(), "Map maker".into())
                .metadata
                .player_count,
            0
        );

        draft.editor.paint(
            Pos::new(1, 1),
            Brush::Property {
                property: PropertyKind::City,
                faction: Some(FactionCode::new(PlayerFaction::OrangeStar)),
            },
        );
        draft.editor.paint(
            Pos::new(2, 2),
            Brush::Unit {
                unit: awbrn_types::Unit::Infantry,
                faction: FactionCode::new(PlayerFaction::BlueMoon),
                hp: VisualHp::new(10),
            },
        );

        assert_eq!(
            draft
                .document("Draft".into(), "Map maker".into())
                .metadata
                .player_count,
            2
        );
    }

    fn queue(app: &mut App, command: EditorCommand) {
        app.world_mut()
            .resource_mut::<EditorCommandQueue>()
            .push(command);
    }

    fn drawn_at(app: &mut App, position: Pos) -> awbrn_types::GraphicalTerrain {
        let entity = app
            .world()
            .resource::<awbrn_bevy::world::BoardIndex>()
            .terrain_entity(position)
            .expect("the board holds this tile");
        app.world()
            .entity(entity)
            .get::<TerrainTile>()
            .expect("a terrain tile carries its terrain")
            .terrain
    }

    #[test]
    fn reopening_the_editor_keeps_the_commands_sent_to_the_new_board() {
        let mut app = App::new();
        app.add_plugins(bevy::state::app::StatesPlugin);
        app.init_state::<GameMode>()
            .init_resource::<EditorCommandQueue>()
            .init_resource::<StrokeInFlight>()
            .init_resource::<FitCeiling>()
            .add_systems(OnExit(GameMode::Editor), cleanup_editor_input);
        app.world_mut()
            .resource_mut::<NextState<GameMode>>()
            .set(GameMode::Editor);
        app.update();

        queue(&mut app, EditorCommand::Undo);
        app.world_mut()
            .resource_mut::<NextState<GameMode>>()
            .set(GameMode::Editor);
        app.update();

        assert_eq!(app.world().resource::<EditorCommandQueue>().0.len(), 1);
    }

    /// The editor on screen runs the commands sent for it, and the board's
    /// own; one sent for the editor asked for after it waits for that
    /// board, and one sent for a board it replaced is dropped.
    #[test]
    fn the_editor_runs_only_the_commands_sent_for_its_board() {
        let mut app = editor_world(3, 3);
        app.world_mut()
            .resource_mut::<EditorSession>()
            .ticket_for_test(2);
        let fill = |terrain| EditorCommand::Fill { terrain };
        let mut queue = app.world_mut().resource_mut::<EditorCommandQueue>();
        queue.push_for(1, fill(AwbwTerrain::Sea));
        queue.push_for(3, fill(AwbwTerrain::Mountain));
        queue.push_for(2, fill(AwbwTerrain::Wood));
        app.insert_resource(crate::loading::BoardLoading::on_screen(2));
        run_editor_commands(app.world_mut());

        let document = editor_document(app.world_mut(), "a".into(), "b".into(), 2)
            .expect("the editor numbered 2 is on screen, and asked for last");
        assert!(
            document
                .terrain
                .iter()
                .all(|terrain| *terrain == AwbwTerrain::Wood)
        );
        let queue = app.world().resource::<EditorCommandQueue>();
        assert_eq!(queue.0.len(), 1, "the next board's command waits for it");
        assert_eq!(queue.0[0].0, Some(3));

        // The replaced board's fill never ran: undoing the Wood fill finds
        // the blank board beneath it, not Sea.
        app.world_mut()
            .resource_mut::<EditorCommandQueue>()
            .push_for(2, EditorCommand::Undo);
        let document = editor_document(app.world_mut(), "a".into(), "b".into(), 2)
            .expect("the editor numbered 2 is still on screen");
        assert!(
            document
                .terrain
                .iter()
                .all(|terrain| *terrain == AwbwTerrain::Plain)
        );
    }

    #[test]
    fn a_save_reads_the_edits_still_in_the_queue() {
        let mut app = editor_world(3, 3);
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Mountain,
                },
            },
        );
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(1, 1),
            },
        );

        let document = editor_document(app.world_mut(), "Draft".into(), "Map maker".into(), 0)
            .expect("the editor is open");

        assert_eq!(document.terrain[4], AwbwTerrain::Mountain);
    }

    #[test]
    fn opening_the_editor_puts_every_tile_on_the_board() {
        let mut app = editor_world(6, 4);

        for position in Dimensions::new(6, 4).positions() {
            assert_eq!(drawn_at(&mut app, position), GraphicalTerrain::Plain);
        }
        assert_eq!(app.world().resource::<GameMap>().width(), 6);
    }

    #[test]
    fn a_painted_tile_reaches_the_board_it_is_drawn_on() {
        let mut app = editor_world(9, 5);
        queue(
            &mut app,
            EditorCommand::SetSymmetry {
                symmetry: Symmetry::MirrorLeftRight,
            },
        );
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Mountain,
                },
            },
        );
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(1, 2),
            },
        );
        run_editor_commands(app.world_mut());

        // Both the tile and the image of it are on the board, not only in the
        // map the editor holds.
        assert_eq!(
            drawn_at(&mut app, Pos::new(1, 2)),
            GraphicalTerrain::Mountain
        );
        assert_eq!(
            drawn_at(&mut app, Pos::new(7, 2)),
            GraphicalTerrain::Mountain
        );
        assert_eq!(drawn_at(&mut app, Pos::new(4, 2)), GraphicalTerrain::Plain);
    }

    #[test]
    fn a_painted_unit_arrives_on_the_board_and_leaves_again() {
        let mut app = editor_world(8, 4);
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Unit {
                    unit: awbrn_types::Unit::Infantry,
                    faction: FactionCode::new(PlayerFaction::OrangeStar),
                    hp: VisualHp::new(10),
                },
            },
        );
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(2, 1),
            },
        );
        run_editor_commands(app.world_mut());

        let standing = app
            .world()
            .resource::<awbrn_bevy::world::BoardIndex>()
            .unit_entity(Pos::new(2, 1))
            .expect("the tile is on the board");
        assert!(standing.is_some(), "a unit entity stands on the tile");

        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::EraseUnit,
            },
        );
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(2, 1),
            },
        );
        run_editor_commands(app.world_mut());

        let after = app
            .world()
            .resource::<awbrn_bevy::world::BoardIndex>()
            .unit_entity(Pos::new(2, 1))
            .expect("the tile is on the board");
        assert!(after.is_none(), "the unit left the board with the edit");
    }

    #[test]
    fn the_board_opens_with_a_brush_the_rail_can_show_as_loaded() {
        // The rail lights the key whose brush matches the one the board
        // reports. A board that opened with a brush no palette cell carries
        // would leave every key dark and the fill key out of reach, with
        // nothing on the screen saying why.
        let opening = session(5, 5).brush;
        let palette = awbrn_map::editor::terrain_palette(Some(PlayerFaction::OrangeStar));

        assert!(
            palette.iter().any(|entry| entry.brush == opening),
            "the opening brush {opening:?} is not on the rail",
        );
    }

    #[test]
    fn a_pick_loads_the_brush_that_drew_the_tile_under_the_pointer() {
        let mut app = editor_world(7, 7);
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Connecting {
                    connection: Connection::Road,
                },
            },
        );
        for x in 2..5u8 {
            queue(
                &mut app,
                EditorCommand::Paint {
                    position: Tile::new(x, 3),
                },
            );
        }
        // Something else is loaded, so the pick has to put the road back.
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Sea,
                },
            },
        );
        run_editor_commands(app.world_mut());

        queue(
            &mut app,
            EditorCommand::PickBrush {
                position: Tile::new(3, 3),
                ground_only: false,
            },
        );
        run_editor_commands(app.world_mut());

        assert_eq!(
            app.world().resource::<EditorSession>().brush,
            Brush::Connecting {
                connection: Connection::Road
            }
        );
    }

    #[test]
    fn a_pick_past_the_edge_of_the_board_keeps_the_loaded_brush() {
        let mut app = editor_world(4, 4);
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Mountain,
                },
            },
        );
        queue(
            &mut app,
            EditorCommand::PickBrush {
                position: Tile::new(40, 40),
                ground_only: false,
            },
        );
        run_editor_commands(app.world_mut());

        assert_eq!(
            app.world().resource::<EditorSession>().brush,
            Brush::Terrain {
                terrain: AwbwTerrain::Mountain
            }
        );
    }

    /// Points the keyboard cursor at `pointer` and draws the landings there.
    fn draw_landings_at(app: &mut App, pointer: Pos) {
        use crate::visuals::{TerrainAtlasResource, UnitAtlasResource};

        app.init_resource::<Assets<Image>>()
            .init_resource::<ButtonInput<KeyCode>>()
            .insert_resource(crate::features::input::KeyboardCursor(Some(pointer)))
            .init_resource::<crate::core::view::Viewport>()
            .init_resource::<crate::core::view::ViewTransform>()
            .init_resource::<crate::core::view::PointerPosition>()
            .insert_resource(TerrainAtlasResource {
                texture: Handle::default(),
                layout: Handle::default(),
            })
            .insert_resource(UnitAtlasResource {
                texture: Handle::default(),
                layout: Handle::default(),
            })
            .add_systems(Startup, marks::create_mark_art)
            .add_systems(Update, marks::draw_landings);
        app.update();
    }

    fn landing_marks(app: &mut App) -> usize {
        app.world_mut()
            .query_filtered::<(), With<marks::LandingMark>>()
            .iter(app.world())
            .count()
    }

    /// A building is clear in places and a unit around its edges. The board
    /// shows the ground through both, so neither ghost may stand on a plate.
    #[test]
    fn a_building_or_unit_landing_draws_only_its_own_sprite() {
        let mut app = editor_world(5, 5);
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Property {
                    property: PropertyKind::City,
                    faction: None,
                },
            },
        );
        run_editor_commands(app.world_mut());
        draw_landings_at(&mut app, Pos::new(2, 2));

        assert_eq!(landing_marks(&mut app), 1, "the city alone");

        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Unit {
                    unit: awbrn_types::Unit::Tank,
                    faction: FactionCode::new(PlayerFaction::OrangeStar),
                    hp: VisualHp::new(10),
                },
            },
        );
        run_editor_commands(app.world_mut());
        app.update();

        assert_eq!(landing_marks(&mut app), 1, "the tank alone");
        let plain = app
            .world()
            .resource::<BoardIndex>()
            .terrain_entity(Pos::new(2, 2))
            .expect("the board holds this tile");
        assert_ne!(
            app.world().get::<Visibility>(plain),
            Some(&Visibility::Hidden),
            "a unit stands on the ground it lands on"
        );
    }

    #[test]
    fn a_unit_landing_is_drawn_over_the_ground_and_covers_the_unit_it_replaces() {
        let mut app = App::new();
        app.add_plugins((bevy::state::app::StatesPlugin, crate::core::CorePlugin));
        let mut app = open_editor(app, 5, 5);
        let unit = |unit| EditorCommand::SetBrush {
            brush: Brush::Unit {
                unit,
                faction: FactionCode::new(PlayerFaction::OrangeStar),
                hp: VisualHp::new(10),
            },
        };
        queue(&mut app, unit(awbrn_types::Unit::Tank));
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(2, 2),
            },
        );
        queue(&mut app, unit(awbrn_types::Unit::Infantry));
        run_editor_commands(app.world_mut());
        draw_landings_at(&mut app, Pos::new(2, 2));

        let ghost = app
            .world_mut()
            .query_filtered::<Entity, With<marks::LandingMark>>()
            .single(app.world())
            .unwrap();
        let index = app.world().resource::<BoardIndex>();
        let ground = index.terrain_entity(Pos::new(2, 2)).unwrap();
        let tank = index.unit_entity(Pos::new(2, 2)).unwrap().unwrap();
        let z = |entity| app.world().get::<Transform>(entity).unwrap().translation.z;
        let (ghost_z, ground_z) = (z(ghost), z(ground));

        assert!(
            ghost_z > ground_z,
            "{ghost_z} over the ground at {ground_z}"
        );
        let covered = |app: &App| app.world().entity(tank).contains::<UnderLanding>();
        assert!(covered(&app));

        app.insert_resource(crate::features::input::KeyboardCursor(Some(Pos::new(0, 0))));
        app.update();

        assert!(!covered(&app));
    }

    #[test]
    fn an_undo_under_a_unit_landing_covers_the_unit_it_brings_back() {
        let mut app = App::new();
        app.add_plugins((bevy::state::app::StatesPlugin, crate::core::CorePlugin));
        let mut app = open_editor(app, 5, 5);
        let unit = |unit| EditorCommand::SetBrush {
            brush: Brush::Unit {
                unit,
                faction: FactionCode::new(PlayerFaction::OrangeStar),
                hp: VisualHp::new(10),
            },
        };
        let paint = EditorCommand::Paint {
            position: Tile::new(2, 2),
        };
        queue(&mut app, unit(awbrn_types::Unit::Mech));
        queue(&mut app, paint.clone());
        queue(&mut app, unit(awbrn_types::Unit::Tank));
        queue(&mut app, paint);
        queue(&mut app, unit(awbrn_types::Unit::Infantry));
        run_editor_commands(app.world_mut());
        draw_landings_at(&mut app, Pos::new(2, 2));

        queue(&mut app, EditorCommand::Undo);
        run_editor_commands(app.world_mut());
        app.update();

        let mech = app
            .world()
            .resource::<BoardIndex>()
            .unit_entity(Pos::new(2, 2))
            .unwrap()
            .unwrap();
        assert_eq!(
            app.world().get::<Unit>(mech),
            Some(&Unit(awbrn_types::Unit::Mech))
        );
        assert!(app.world().entity(mech).contains::<UnderLanding>());
    }

    #[test]
    fn a_landing_hides_the_tall_tile_it_replaces_until_it_moves_away() {
        let mut app = editor_world(5, 5);
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Mountain,
                },
            },
        );
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(2, 2),
            },
        );
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Plain,
                },
            },
        );
        run_editor_commands(app.world_mut());

        draw_landings_at(&mut app, Pos::new(2, 2));

        let mountain = app
            .world()
            .resource::<BoardIndex>()
            .terrain_entity(Pos::new(2, 2))
            .expect("the board holds this tile");
        assert_eq!(
            drawn_at(&mut app, Pos::new(2, 2)),
            GraphicalTerrain::Mountain
        );
        assert_eq!(
            app.world().get::<Visibility>(mountain),
            Some(&Visibility::Hidden)
        );

        app.insert_resource(crate::features::input::KeyboardCursor(Some(Pos::new(0, 0))));
        app.update();

        assert_eq!(
            app.world().get::<Visibility>(mountain),
            Some(&Visibility::Inherited)
        );
    }

    #[test]
    fn a_pick_changes_nothing_on_the_board_and_costs_no_undo_step() {
        let mut app = editor_world(5, 5);
        queue(
            &mut app,
            EditorCommand::PickBrush {
                position: Tile::new(2, 2),
                ground_only: false,
            },
        );
        run_editor_commands(app.world_mut());

        assert_eq!(drawn_at(&mut app, Pos::new(2, 2)), GraphicalTerrain::Plain);
        assert!(!app.world().resource::<EditorSession>().editor.can_undo());
    }

    #[test]
    fn a_stroke_undoes_as_one_step() {
        let mut app = editor_world(8, 4);
        queue(
            &mut app,
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Mountain,
                },
            },
        );
        queue(&mut app, EditorCommand::BeginStroke);
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(1, 1),
            },
        );
        queue(
            &mut app,
            EditorCommand::Paint {
                position: Tile::new(2, 1),
            },
        );
        queue(&mut app, EditorCommand::EndStroke);
        run_editor_commands(app.world_mut());

        queue(&mut app, EditorCommand::Undo);
        run_editor_commands(app.world_mut());

        assert_eq!(drawn_at(&mut app, Pos::new(1, 1)), GraphicalTerrain::Plain);
        assert_eq!(drawn_at(&mut app, Pos::new(2, 1)), GraphicalTerrain::Plain);
        assert!(!app.world().resource::<EditorSession>().editor.can_undo());
    }

    #[test]
    fn resizing_rebuilds_the_board_at_the_new_shape() {
        let mut app = editor_world(6, 6);
        queue(
            &mut app,
            EditorCommand::Resize {
                width: 10,
                height: 8,
                anchor: ResizeAnchor::TopLeft,
            },
        );
        run_editor_commands(app.world_mut());

        assert_eq!(app.world().resource::<GameMap>().width(), 10);
        assert_eq!(app.world().resource::<GameMap>().height(), 8);
        assert_eq!(drawn_at(&mut app, Pos::new(9, 7)), GraphicalTerrain::Plain);
    }

    #[test]
    fn undoing_a_resize_rebuilds_the_board_at_the_old_shape() {
        let mut app = editor_world(6, 6);
        queue(
            &mut app,
            EditorCommand::Resize {
                width: 10,
                height: 8,
                anchor: ResizeAnchor::TopLeft,
            },
        );
        queue(&mut app, EditorCommand::Undo);
        run_editor_commands(app.world_mut());

        assert_eq!(app.world().resource::<GameMap>().width(), 6);
        assert_eq!(app.world().resource::<GameMap>().height(), 6);
        let index = app.world().resource::<BoardIndex>();
        index
            .terrain_entity(Pos::new(5, 5))
            .expect("the old corner is on the board");
        index
            .terrain_entity(Pos::new(9, 7))
            .expect_err("the corner the resize added is gone");
    }

    #[test]
    fn the_fog_overlay_follows_a_resize_and_its_undo() {
        use crate::visuals::fog_overlay::{
            FogOverlayTile, fog_grid_stale, respawn_fog_overlay_tiles,
        };
        use bevy::ecs::system::RunSystemOnce;

        let fog_tiles = |app: &mut App| {
            app.world_mut()
                .query_filtered::<(), With<FogOverlayTile>>()
                .iter(app.world())
                .count()
        };
        let resize = |width, height| EditorCommand::Resize {
            width,
            height,
            anchor: ResizeAnchor::TopLeft,
        };
        // As the plugin runs it: a rebuild only for a grid of another shape.
        let follow = |app: &mut App| {
            let world = app.world_mut();
            if world.run_system_once(fog_grid_stale).unwrap() {
                world.run_system_once(respawn_fog_overlay_tiles).unwrap();
            }
        };
        let mut app = editor_world(6, 6);
        queue(&mut app, resize(12, 8));
        run_editor_commands(app.world_mut());
        assert_eq!(fog_tiles(&mut app), 0, "an editor without fog draws none");

        queue(&mut app, EditorCommand::Undo);
        run_editor_commands(app.world_mut());
        app.world_mut()
            .run_system_once(respawn_fog_overlay_tiles)
            .unwrap();
        queue(&mut app, resize(12, 8));
        queue(&mut app, resize(10, 10));
        run_editor_commands(app.world_mut());
        follow(&mut app);
        assert_eq!(fog_tiles(&mut app), 100);

        queue(&mut app, EditorCommand::Undo);
        run_editor_commands(app.world_mut());
        follow(&mut app);
        assert_eq!(fog_tiles(&mut app), 96);
    }

    #[test]
    fn a_stroke_paints_every_tile_between_two_pointer_moves() {
        assert_eq!(
            tiles_between(Pos::new(0, 0), Pos::new(3, 0)),
            vec![Pos::new(1, 0), Pos::new(2, 0), Pos::new(3, 0)]
        );
        assert_eq!(
            tiles_between(Pos::new(3, 2), Pos::new(3, 0)),
            vec![Pos::new(3, 1), Pos::new(3, 0)]
        );
        assert!(tiles_between(Pos::new(2, 2), Pos::new(2, 2)).is_empty());
    }

    #[test]
    fn a_diagonal_stroke_steps_through_tiles_that_share_a_side() {
        let tiles = tiles_between(Pos::new(0, 0), Pos::new(3, 2));

        assert_eq!(tiles.len(), 5);
        assert_eq!(tiles.last(), Some(&Pos::new(3, 2)));
        let mut previous = Pos::new(0, 0);
        for tile in tiles {
            let apart = previous.x.abs_diff(tile.x) + previous.y.abs_diff(tile.y);
            assert_eq!(apart, 1, "{previous:?} to {tile:?} is not one side");
            previous = tile;
        }
    }

    #[test]
    fn a_blank_board_holds_no_armies() {
        let state = read_state(&session(10, 6));

        assert!(state.armies.is_empty());
        assert_eq!(state.units, 0);
    }

    #[test]
    fn the_readout_counts_what_each_army_holds() {
        let mut session = session(10, 6);
        session.editor.set_symmetry(Symmetry::MirrorLeftRight);
        session.editor.paint(
            Pos::new(1, 1),
            Brush::Property {
                property: PropertyKind::HQ,
                faction: Some(FactionCode::new(PlayerFaction::OrangeStar)),
            },
        );
        session.editor.paint(
            Pos::new(1, 3),
            Brush::Property {
                property: PropertyKind::Base,
                faction: Some(FactionCode::new(PlayerFaction::OrangeStar)),
            },
        );
        session.editor.paint(
            Pos::new(1, 5),
            Brush::Property {
                property: PropertyKind::Lab,
                faction: Some(FactionCode::new(PlayerFaction::OrangeStar)),
            },
        );

        let state = read_state(&session);

        assert_eq!(state.armies.len(), 2);
        for army in &state.armies {
            assert_eq!(army.properties, 3);
            assert_eq!(army.production, 1);
            assert_eq!(army.labs, 1);
            assert_eq!(army.income, 2_000);
        }
        assert_eq!(state.armies[0].hq_at, vec![EditorTile { x: 1, y: 1 }]);
        assert_eq!(state.armies[1].hq_at, vec![EditorTile { x: 8, y: 1 }]);
        assert!(state.uneven_groups.is_empty());
    }

    /// The board's worth is money rather than a count of buildings: a com
    /// tower and a lab are held like any other building and pay nothing.
    #[test]
    fn the_readout_prices_the_whole_board() {
        let mut session = session(11, 6);
        session.editor.paint(
            Pos::new(1, 1),
            Brush::Property {
                property: PropertyKind::HQ,
                faction: Some(FactionCode::new(PlayerFaction::OrangeStar)),
            },
        );
        session.editor.paint(
            Pos::new(5, 1),
            Brush::Property {
                property: PropertyKind::City,
                faction: None,
            },
        );
        session.editor.paint(
            Pos::new(7, 1),
            Brush::Property {
                property: PropertyKind::ComTower,
                faction: None,
            },
        );

        let state = read_state(&session);

        assert_eq!(state.board_income, 2_000, "the com tower pays nothing");
        assert_eq!(
            state.armies[0].income, 1_000,
            "an army is paid for what it holds"
        );
    }

    #[test]
    fn an_uneven_board_names_each_pair_that_does_not_fold() {
        let mut session = session(10, 6);
        session.editor.set_symmetry(Symmetry::MirrorLeftRight);
        session.editor.paint(
            Pos::new(2, 1),
            Brush::Terrain {
                terrain: AwbwTerrain::Mountain,
            },
        );
        session.editor.set_symmetry(Symmetry::None);
        session.editor.paint(
            Pos::new(7, 1),
            Brush::Terrain {
                terrain: AwbwTerrain::Wood,
            },
        );

        session.editor.set_symmetry(Symmetry::MirrorLeftRight);
        let state = read_state(&session);

        assert_eq!(
            state.uneven_groups,
            vec![vec![EditorTile { x: 2, y: 1 }, EditorTile { x: 7, y: 1 }]]
        );
    }

    #[test]
    fn a_building_one_army_holds_alone_reads_as_uneven() {
        let mut session = session(10, 6);
        session.editor.set_symmetry(Symmetry::MirrorLeftRight);
        session.editor.paint(
            Pos::new(1, 1),
            Brush::Property {
                property: PropertyKind::HQ,
                faction: Some(FactionCode::new(PlayerFaction::OrangeStar)),
            },
        );
        // Painted with the fold off, so it lands on one side only.
        session.editor.set_symmetry(Symmetry::None);
        session.editor.paint(
            Pos::new(2, 1),
            Brush::Property {
                property: PropertyKind::Base,
                faction: Some(FactionCode::new(PlayerFaction::BlueMoon)),
            },
        );
        session.editor.set_symmetry(Symmetry::MirrorLeftRight);

        let state = read_state(&session);

        assert_eq!(
            state.uneven_groups,
            vec![vec![EditorTile { x: 2, y: 1 }, EditorTile { x: 7, y: 1 }]]
        );
    }

    #[test]
    fn ground_that_does_not_fold_still_reads_as_uneven() {
        let mut session = session(10, 6);
        session.editor.set_symmetry(Symmetry::None);
        session.editor.paint(
            Pos::new(2, 2),
            Brush::Terrain {
                terrain: AwbwTerrain::Mountain,
            },
        );
        session.editor.set_symmetry(Symmetry::MirrorLeftRight);

        assert!(!read_state(&session).uneven_groups.is_empty());
    }

    #[test]
    fn a_board_edited_out_of_symmetry_says_so() {
        let mut session = session(10, 6);
        session.editor.set_symmetry(Symmetry::MirrorLeftRight);
        session.editor.paint(
            Pos::new(1, 1),
            Brush::Connecting {
                connection: Connection::Road,
            },
        );
        assert!(read_state(&session).uneven_groups.is_empty());

        session.editor.set_symmetry(Symmetry::None);
        session.editor.paint(
            Pos::new(4, 4),
            Brush::Terrain {
                terrain: AwbwTerrain::Mountain,
            },
        );
        session.editor.set_symmetry(Symmetry::MirrorLeftRight);

        assert!(!read_state(&session).uneven_groups.is_empty());
    }

    #[test]
    fn focusing_a_problem_rings_its_tiles_and_brings_the_first_into_view() {
        let mut app = editor_world(6, 6);
        queue(
            &mut app,
            EditorCommand::FocusTiles {
                tiles: vec![EditorTile { x: 4, y: 2 }, EditorTile { x: 40, y: 2 }],
                center: true,
            },
        );
        run_editor_commands(app.world_mut());

        assert_eq!(
            app.world().resource::<EditorSession>().focus,
            vec![Pos::new(4, 2)],
            "a tile off the board is not ringed",
        );
        let lead =
            tile_center_world_position(Pos::new(4, 2), app.world().resource::<GameMap>()).to_vec2();
        let sent: Vec<FocusBoardOn> = app
            .world_mut()
            .resource_mut::<Messages<FocusBoardOn>>()
            .drain()
            .collect();
        assert_eq!(sent, vec![FocusBoardOn { world: lead }]);
    }

    #[test]
    fn a_ring_alone_leaves_the_view_where_it_is() {
        let mut app = editor_world(6, 6);
        queue(
            &mut app,
            EditorCommand::FocusTiles {
                tiles: vec![EditorTile { x: 4, y: 2 }],
                center: false,
            },
        );
        run_editor_commands(app.world_mut());

        assert_eq!(
            app.world().resource::<EditorSession>().focus,
            vec![Pos::new(4, 2)]
        );
        assert!(app.world().resource::<Messages<FocusBoardOn>>().is_empty());
    }

    #[test]
    fn a_resize_and_its_undo_each_refit_the_board() {
        let mut app = editor_world(6, 6);
        app.world_mut()
            .resource_mut::<Messages<CameraCommand>>()
            .clear();
        queue(
            &mut app,
            EditorCommand::Resize {
                width: 8,
                height: 6,
                anchor: ResizeAnchor::TopLeft,
            },
        );
        queue(&mut app, EditorCommand::Undo);
        run_editor_commands(app.world_mut());

        let fits = app
            .world_mut()
            .resource_mut::<Messages<CameraCommand>>()
            .drain()
            .filter(|command| matches!(command, CameraCommand::FitNewBoard))
            .count();
        assert_eq!(fits, 2);
    }

    #[test]
    fn a_board_that_is_not_square_offers_fewer_modes() {
        let wide = read_state(&session(10, 6));
        assert!(!wide.available_symmetries.contains(&Symmetry::Rotate90));

        let square = read_state(&session(8, 8));
        assert!(square.available_symmetries.contains(&Symmetry::Rotate90));
    }

    /// A finger that stopped the board gliding pans if it drags, rather than
    /// painting the tile it landed on to stop it.
    #[test]
    fn a_drag_from_the_finger_that_stopped_a_glide_paints_nothing() {
        let claim = |caught: bool| {
            let mut game_map = GameMap::default();
            game_map.set(awbrn_map::AwbrnMap::new(
                Dimensions::new(4, 4),
                GraphicalTerrain::Plain,
            ));
            let board = crate::features::input::BoardPoint::tile_center(Pos::new(1, 1), &game_map);
            let mut app = App::new();
            app.init_resource::<ButtonInput<KeyCode>>()
                .init_resource::<DragOwner>()
                .insert_resource(PointerState::after_catching(caught))
                .add_message::<PointerGesture>()
                .add_systems(Update, claim_drag_for_brush);
            app.world_mut().write_message(PointerGesture {
                kind: PointerGestureKind::DragStart,
                delta: Vec2::new(10.0, 0.0),
                board: Some(board),
                coarse: true,
            });
            app.update();
            *app.world().resource::<DragOwner>()
        };
        assert_eq!(claim(false), DragOwner::Brush);
        assert_eq!(claim(true), DragOwner::Camera);
    }
}
