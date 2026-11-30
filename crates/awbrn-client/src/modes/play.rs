use std::collections::HashMap;

use crate::core::coords::{TILE_SIZE, position_to_world_translation};
use crate::core::{AppState, GameMode, SpriteSize};
use crate::features::camera::FocusBoardOn;
use crate::features::event_bus::{
    AttackForecast, AttackPreviewChanged, CargoBadge, DamageBracket, DeleteUnitCommandRequested,
    Dismissal, DropAim, EventSink, ForecastTarget, MoveCommandRequested, PostMoveAction,
    ProductionOption, ProductionOptionsChanged, ProductionSite, ScreenPoint, TurnReadinessChanged,
    UnitActionOption, UnitActionsChanged, UnitBadge, UnitOrder, UnloadCommandRequested,
    player_id_from_js,
};
use crate::features::input::{
    BoardCursor, BoardProjection, DragOwner, KeyboardCursor, PointerGesture, PointerGestureKind,
    PointerIsCoarse, PointerSet, ReturnToTouchFloor, TILE_CORE_SPRITE_SIZE,
};
use crate::render::UiAtlas;
use crate::render::course_arrow::{COURSE_ARROW_SPRITE_SIZE, build_course_arrow_spawns};
use crate::scene::{RenderLayer, Rgba};
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{
    BoardIndex, CarriedBy, Faction, FriendlyFactions, Fuel, GameMap, GraphicalHp, HasCargo, Unit,
    UnitActive,
};
use awbrn_content::{UnitOverlay, unit_overlay_spec};
use awbrn_map::Pos;
use awbrn_types::UnitExt;
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

pub mod inspect;
mod keyboard;
pub mod review;

use crate::loading::{LiveMatchBootstrap, PendingLiveTransitions};
use crate::modes::replay::presentation::{LiveTransitionCommand, ReplayAdvanceLock};

pub(crate) const MOVE_RANGE_GLASS_COLOR: Rgba = Rgba::new(0.18, 0.82, 0.9, 0.28);
pub(crate) const MOVE_RANGE_GLASS_LIGHT_EDGE: Rgba = Rgba::new(0.82, 1.0, 1.0, 0.82);
pub(crate) const MOVE_RANGE_GLASS_DARK_EDGE: Rgba = Rgba::new(0.02, 0.34, 0.42, 0.72);
const MOVE_RANGE_EDGE_WIDTH: f32 = 1.0;
/// Drop tiles wear the range's glass, framed at twice its edge: the cyan fill
/// alone vanishes over sea, shoal and river, where cargo is often put down.
const DROP_TARGET_EDGE_WIDTH: f32 = MOVE_RANGE_EDGE_WIDTH * 2.0;
const PROPOSED_PATH_COLOR: Rgba = Rgba::new(0.88, 1.0, 0.96, 0.96);
/// The base under the cursor has something to build. Gold rather than the
/// range's cyan or a target's red: it is neither a place a unit may go nor one
/// it may fire on, and reading it as either would be worse than not seeing it.
const BUILD_SITE_GLASS_COLOR: Rgba = Rgba::new(1.0, 0.78, 0.16, 0.30);
const BUILD_SITE_GLASS_LIGHT_EDGE: Rgba = Rgba::new(1.0, 0.95, 0.74, 0.86);
const BUILD_SITE_GLASS_DARK_EDGE: Rgba = Rgba::new(0.4, 0.26, 0.0, 0.78);
const ATTACK_TARGET_GLASS_COLOR: Rgba = Rgba::new(0.92, 0.08, 0.12, 0.38);
const ATTACK_TARGET_GLASS_LIGHT_EDGE: Rgba = Rgba::new(1.0, 0.64, 0.66, 0.88);
const ATTACK_TARGET_GLASS_DARK_EDGE: Rgba = Rgba::new(0.42, 0.01, 0.03, 0.82);
const TARGET_RETICLE_ROTATIONS_PER_SECOND: f32 = 0.5;
const TARGET_RETICLE_PULSES_PER_SECOND: f32 = 0.8;
const TARGET_RETICLE_PULSE_SCALE: f32 = 0.1;

const MOVE_RANGE_SPRITE_SIZE: SpriteSize = SpriteSize {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: RenderLayer::MOVE_RANGE_OVERLAY,
};

const ATTACK_TARGET_SPRITE_SIZE: SpriteSize = SpriteSize {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: RenderLayer::UNIT + 1,
};

const TARGET_RETICLE_SPRITE_SIZE: SpriteSize = SpriteSize {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: RenderLayer::COURSE_ARROW + 1,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SelectedUnitSelection {
    pub entity: Entity,
    pub origin: Pos,
}

#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SelectedUnit(pub Option<SelectedUnitSelection>);

#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub struct MoveRange {
    pub tiles: HashMap<Pos, u8>,
}

#[derive(Resource, Debug, Clone, Default)]
struct SelectedMoveField(Option<awvm::query::MoveField>);

/// Legal firing tiles, grouped by the unit or destructible tile they target.
#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub struct AttackTargets {
    pub approaches: HashMap<Pos, Vec<Pos>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingMoveDestinationSelection {
    pub unit: Entity,
    pub origin: Pos,
    pub destination: Pos,
    pub path: Vec<Pos>,
    /// The enemy a drag was aimed at, when the destination was reached by
    /// releasing on one. It decides which order the menu opens on.
    pub attack_intent: Option<Pos>,
}

#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub struct PendingMoveDestination(pub Option<PendingMoveDestinationSelection>);

/// The route currently shown beneath the pointer. `drawn_path` is the exact
/// prefix retained while the pointer moves, allowing a player to deliberately
/// route around a tile instead of being forced onto the cheapest path.
#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub struct ProposedMovePath {
    pub path: Vec<Pos>,
    pub drawn_path: Vec<Pos>,
    hovered: Option<Pos>,
    was_shift_down: bool,
    /// The enemy the route is currently aimed at, when a drag is being held on
    /// one. Carried into the proposal so the menu can open on Fire.
    attack_intent: Option<Pos>,
}

#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PlayUiPhase {
    #[default]
    Idle,
    UnitSelected,
    DestinationSelected,
    /// A command has been sent and the server has not yet answered.
    AwaitingServer,
}

/// A target the player has already answered for, waiting to be fired on.
///
/// Aiming and firing are two separate answers on a touch screen and one answer
/// with a mouse, but both end here: the destination is proposed the ordinary
/// way, and the menu that would ask which order to give commits the attack
/// instead of drawing itself.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PendingAttackConfirmation(pub Option<Pos>);

/// Where cargo may be put down, and where it would land.
///
/// The menu picks what and the board picks where, as Fire does. One set of
/// tiles is lit at a time: the armed row's, else the row under the desktop
/// caret, else a lone cargo's. Two sets would read as one.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub struct DropTargets {
    /// The lit tiles, which are those of `row`.
    pub tiles: Vec<Pos>,
    /// The offered Unload row the lit tiles belong to.
    row: Option<usize>,
    /// The row whose cargo is being put down. A press on its tiles aims.
    armed: Option<usize>,
    /// The row under the menu's caret.
    caret: Option<usize>,
    /// The tile the cargo would land on.
    pub aim: Option<Pos>,
    /// The orders came back after a drop. A transport that can still drive
    /// keeps its reach on show instead of lighting its next cargo unasked.
    returned: bool,
}

impl DropTargets {
    /// Forget the cargo the last menu was about.
    fn forget_menu(&mut self) {
        *self = Self {
            returned: self.returned,
            ..Self::default()
        };
    }

    fn disarm(&mut self) {
        self.armed = None;
        self.aim = None;
    }
}

/// The only Unload row on offer, when there is exactly one.
fn lone_unload_row(offered: &[UnitActionOption]) -> Option<usize> {
    let mut rows = (0..offered.len()).filter(|row| unload_tiles(offered, *row).is_some());
    match (rows.next(), rows.next()) {
        (Some(row), None) => Some(row),
        _ => None,
    }
}

/// The tiles an offered row may put its cargo on, when it is an Unload row.
fn unload_tiles(offered: &[UnitActionOption], row: usize) -> Option<&[Pos]> {
    match offered.get(row).map(|option| &option.action) {
        Some(UnitOrder::Unload { tiles, .. }) => Some(tiles),
        _ => None,
    }
}

/// The menu last sent, so a change of aim can be sent without asking the
/// rules again.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct EmittedUnitActions(Option<UnitActionsChanged>);

/// A transport whose drop was accepted, to be picked up again once the board
/// shows the cargo standing beside it.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ReturningTransport(Option<Entity>);

/// A spent transport that can still put cargo down.
///
/// Color on the board means a unit still has an order to give, so this one is
/// drawn in color until nothing aboard can land.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct CanUnload;

/// The exchange presentation was last told about, so an unchanged aim is not
/// re-sent every frame.
///
/// The firing unit is kept beside the forecast because the two can move apart:
/// a different unit can offer the same exchange, and the readout names the unit.
#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct EmittedAttackPreview {
    forecast: Option<AttackForecast>,
    attacker: Option<UnitBadge>,
}

/// Every property this player could still build from, in reading order.
///
/// Walked once per observation rather than once per question: the answer only
/// changes when the board does, and both the unit cycle and the highlight ask
/// it. A site offering nothing the player can pay for is left out — what it can
/// build is not a thing they can do this turn.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub struct BuildableSites {
    pub tiles: Vec<Pos>,
}

#[derive(SystemParam)]
pub(crate) struct BuildableSitesParams<'w> {
    observations: Option<Res<'w, awbrn_bevy::replay::RecipientObservations>>,
    viewpoint: Option<Res<'w, awbrn_bevy::replay::ReplayViewpoint>>,
    sites: ResMut<'w, BuildableSites>,
}

/// Ask the rules which of this player's properties can still build.
///
/// Everything that disqualifies a site — a tile that is not theirs, an occupied
/// one, the unit limit, the wrong phase — the reducer already refuses, so this
/// asks it rather than restating it. One session answers for the whole board.
pub(crate) fn refresh_buildable_sites(mut params: BuildableSitesParams<'_>) {
    let observations_changed = params
        .observations
        .as_ref()
        .is_some_and(DetectChanges::is_changed);
    let viewpoint_changed = params
        .viewpoint
        .as_ref()
        .is_some_and(DetectChanges::is_changed);
    if !observations_changed && !viewpoint_changed {
        return;
    }

    let tiles = scan_buildable_sites(params.observations.as_deref(), params.viewpoint.as_deref());
    // Written through the comparison so an observation that changed something
    // else does not respawn the highlight.
    if params.sites.tiles != tiles {
        params.sites.tiles = tiles;
    }
}

fn scan_buildable_sites(
    observations: Option<&awbrn_bevy::replay::RecipientObservations>,
    viewpoint: Option<&awbrn_bevy::replay::ReplayViewpoint>,
) -> Vec<Pos> {
    let (Some(observations), Some(viewpoint)) = (observations, viewpoint) else {
        return Vec::new();
    };
    let awbrn_bevy::replay::ReplayViewpoint::Player(player) = viewpoint else {
        return Vec::new();
    };
    let Some(observation) = observations.for_player(player) else {
        return Vec::new();
    };
    // The same gate the build order itself opens behind. Asking after every
    // property out of turn would be work with one answer.
    if observation.turn.active_player != observation.recipient
        || observation.turn.phase != awvm::semantic::Phase::UnitAction
    {
        return Vec::new();
    }
    let Ok(session) = awvm::session::Session::from_observation(observation) else {
        return Vec::new();
    };

    let dimensions = session.state().board.dimensions();
    let legal = session.legal();
    let mut rows = Vec::new();
    // The board walks row by row, so the sites come out in reading order.
    let mut sites = Vec::new();
    for position in dimensions.positions() {
        let Some(tile) = observation.board.get(position) else {
            continue;
        };
        if !tile.owner.is_owned_by(&observation.recipient) {
            continue;
        }
        let Some(cell) = dimensions.cell_index(position) else {
            continue;
        };
        rows.clear();
        legal.production_options(cell, &mut rows);
        if rows.iter().any(|row| row.affordable) {
            sites.push(position);
        }
    }
    sites
}

/// The readiness the page was last told about, so an unchanged turn is not
/// re-sent every frame.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct EmittedTurnReadiness(Option<TurnReadinessChanged>);

/// What the player still has in hand: units that have not acted, and the
/// properties they could still build from.
///
/// The unit half counts units that have not acted. A spent transport that can
/// still drop is left out: carrying cargo forward is a choice, not something
/// left undone.
fn turn_readiness(
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    sites: &BuildableSites,
) -> TurnReadinessChanged {
    let idle_units = unit_selection
        .units
        .iter()
        .filter(|(_, faction, _, _, is_active, is_carried, _)| {
            *is_active && !*is_carried && unit_selection.friendly_factions.0.contains(&faction.0)
        })
        .count();
    TurnReadinessChanged {
        idle_units: idle_units as u32,
        free_sites: sites.tiles.len() as u32,
    }
}

/// Tell the page what is still in hand, when it changes.
pub(crate) fn emit_turn_readiness(
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    sites: Res<BuildableSites>,
    mut emitted: ResMut<EmittedTurnReadiness>,
    sink: Option<Res<EventSink<TurnReadinessChanged>>>,
) {
    let Some(sink) = sink.as_deref() else {
        return;
    };
    let readiness = turn_readiness(&unit_selection, &sites);
    if emitted.0 == Some(readiness) {
        return;
    }
    emitted.0 = Some(readiness);
    sink.emit(readiness);
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuildableSiteHighlight;

/// Light the base under the cursor when there is something to build on it.
///
/// A unit says what it can do by showing its range. A base said nothing at all,
/// so the only way to learn that one was still free was to open its order and
/// find out. This is the same answer given before the question.
pub(crate) fn sync_buildable_site_highlight(
    mut commands: Commands,
    cursor: BoardCursor<'_>,
    sites: Res<BuildableSites>,
    phase: Res<PlayUiPhase>,
    game_map: Res<GameMap>,
    highlights: Query<Entity, With<BuildableSiteHighlight>>,
    mut lit: Local<Option<Pos>>,
) {
    // With a unit in hand the board is answering about where it goes. A base
    // lit under that conversation would be offering a second one.
    let target = (*phase == PlayUiPhase::Idle)
        .then(|| cursor.tile())
        .flatten()
        .filter(|tile| sites.tiles.contains(tile));

    if target == *lit && !sites.is_changed() {
        return;
    }
    *lit = target;

    for entity in &highlights {
        commands.entity(entity).try_despawn();
    }
    let Some(tile) = target else {
        return;
    };

    spawn_tile_glass(
        &mut commands,
        BuildableSiteHighlight,
        &MOVE_RANGE_SPRITE_SIZE,
        position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, tile, &game_map),
        TileGlass {
            fill: BUILD_SITE_GLASS_COLOR,
            light_edge: BUILD_SITE_GLASS_LIGHT_EDGE,
            dark_edge: BUILD_SITE_GLASS_DARK_EDGE,
        },
    );
}

/// The colors and frame of one tile of glass.
#[derive(Debug, Clone, Copy)]
struct TileGlass {
    fill: Rgba,
    light_edge: Rgba,
    dark_edge: Rgba,
}

/// One tile of glass framed on its own, lit from the top left.
fn spawn_tile_glass(
    commands: &mut Commands,
    marker: impl Component + Copy,
    size: &SpriteSize,
    center: Vec3,
    glass: TileGlass,
) {
    commands.spawn((
        marker,
        Sprite::from_color(glass.fill, Vec2::splat(TILE_SIZE)),
        *size,
        Transform::from_translation(center),
    ));
    let half = (TILE_SIZE - MOVE_RANGE_EDGE_WIDTH) * 0.5;
    let horizontal = Vec2::new(TILE_SIZE, MOVE_RANGE_EDGE_WIDTH);
    let vertical = Vec2::new(MOVE_RANGE_EDGE_WIDTH, TILE_SIZE);
    let edges = [
        (horizontal, Vec3::new(0.0, half, 0.01), glass.light_edge),
        (vertical, Vec3::new(-half, 0.0, 0.01), glass.light_edge),
        (horizontal, Vec3::new(0.0, -half, 0.01), glass.dark_edge),
        (vertical, Vec3::new(half, 0.0, 0.01), glass.dark_edge),
    ];
    for (edge_size, offset, color) in edges {
        commands.spawn((
            marker,
            Sprite::from_color(color, edge_size),
            Transform::from_translation(center + offset),
        ));
    }
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct MoveRangeHighlight;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttackTargetHighlight;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttackTargetReticle;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProposedPathArrow;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct DestinationGhost;

/// How solid the unit looks standing on the tile it has not reached yet.
const GHOST_ALPHA: f32 = 0.45;

/// Cargo about to be put down is drawn more solid than a moving unit's ghost,
/// so it holds over dark water.
const DROP_GHOST_ALPHA: f32 = 0.6;

/// The layer the ghost draws on: above the range wash and above the units, so
/// it reads as the unit having already arrived.
const DESTINATION_GHOST_Z: i8 = RenderLayer::UNIT + 1;

#[derive(SystemParam)]
pub(crate) struct PlaySelectionState<'w> {
    selected: ResMut<'w, SelectedUnit>,
    move_range: ResMut<'w, MoveRange>,
    move_field: ResMut<'w, SelectedMoveField>,
    attack_targets: ResMut<'w, AttackTargets>,
    pending_destination: ResMut<'w, PendingMoveDestination>,
    proposed_path: ResMut<'w, ProposedMovePath>,
    phase: ResMut<'w, PlayUiPhase>,
    inspected: ResMut<'w, inspect::InspectedUnit>,
    drop: ResMut<'w, DropTargets>,
}

type UnitSelectionQueryItem<'a> = (
    &'a Unit,
    &'a Faction,
    &'a MapPosition,
    Option<&'a Fuel>,
    Has<UnitActive>,
    Has<CarriedBy>,
    Has<HasCargo>,
);

type SelectionValidityQueryItem<'a> = (
    &'a Faction,
    &'a MapPosition,
    Has<UnitActive>,
    Has<CarriedBy>,
    Has<HasCargo>,
);

#[derive(SystemParam)]
pub(crate) struct PlayUnitSelectionParams<'w, 's> {
    board_index: Res<'w, BoardIndex>,
    game_map: Res<'w, GameMap>,
    friendly_factions: Res<'w, FriendlyFactions>,
    units: Query<'w, 's, UnitSelectionQueryItem<'static>, With<Unit>>,
    unit_ids: Query<'w, 's, &'static UnitId, With<Unit>>,
    graphical_hp: Query<'w, 's, &'static GraphicalHp, With<Unit>>,
    observations: Option<Res<'w, awbrn_bevy::replay::RecipientObservations>>,
    viewpoint: Option<Res<'w, awbrn_bevy::replay::ReplayViewpoint>>,
    /// Which player a viewpoint that follows the turn is currently on.
    replay_state: Option<Res<'w, awbrn_bevy::replay::ReplayState>>,
}

#[derive(SystemParam)]
pub(crate) struct ProductionOptionsParams<'w> {
    observations: Option<Res<'w, awbrn_bevy::replay::RecipientObservations>>,
    viewpoint: Option<Res<'w, awbrn_bevy::replay::ReplayViewpoint>>,
    sink: Option<Res<'w, EventSink<ProductionOptionsChanged>>>,
}

/// What a gesture is allowed to do, and how to ask the board to move.
#[derive(SystemParam)]
pub(crate) struct PointerPolicy<'w> {
    view: Res<'w, crate::core::view::ViewTransform>,
    owner: ResMut<'w, DragOwner>,
    floor: MessageWriter<'w, ReturnToTouchFloor>,
    focus: MessageWriter<'w, FocusBoardOn>,
}

/// Bring the selected unit and everywhere it can go into view.
///
/// A selection whose consequences are off screen is a selection the player
/// cannot act on, and on a phone at a workable zoom that is most of them. The
/// middle of the range, rather than the unit, is what needs to be centered: the
/// unit is at the edge of its own reach as often as not.
fn frame_selection(
    origin: Pos,
    range: impl IntoIterator<Item = Pos>,
    game_map: &GameMap,
    focus: &mut MessageWriter<FocusBoardOn>,
) {
    let (mut min, mut max) = (origin, origin);
    for tile in range {
        min = Pos::new(min.x.min(tile.x), min.y.min(tile.y));
        max = Pos::new(max.x.max(tile.x), max.y.max(tile.y));
    }

    let low = position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, min, game_map).truncate();
    let high = position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, max, game_map).truncate();
    focus.write(FocusBoardOn {
        world: (low + high) * 0.5,
    });
}

/// The read-only view of a selection that the hover preview needs.
#[derive(SystemParam)]
pub(crate) struct HoverState<'w> {
    selected: Res<'w, SelectedUnit>,
    move_range: Res<'w, MoveRange>,
    move_field: Res<'w, SelectedMoveField>,
    attack_targets: Res<'w, AttackTargets>,
    phase: Res<'w, PlayUiPhase>,
    owner: Res<'w, DragOwner>,
}

#[derive(SystemParam)]
pub(crate) struct UnitActionParams<'w> {
    observations: Option<Res<'w, awbrn_bevy::replay::RecipientObservations>>,
    viewpoint: Option<Res<'w, awbrn_bevy::replay::ReplayViewpoint>>,
    sink: Option<Res<'w, EventSink<UnitActionsChanged>>>,
    emitted: ResMut<'w, EmittedUnitActions>,
    projection: BoardProjection<'w>,
}

/// Where an order goes, and what is kept to take the sending back.
#[derive(SystemParam)]
pub(crate) struct UnitCommandSinks<'w> {
    delete_unit_command: Option<Res<'w, EventSink<DeleteUnitCommandRequested>>>,
    move_command: Option<Res<'w, EventSink<MoveCommandRequested>>>,
    unload_command: Option<Res<'w, EventSink<UnloadCommandRequested>>>,
    committed: ResMut<'w, CommittedCommand>,
}

/// The orders a press on the board can answer without the menu: firing on
/// an aimed target, and putting down an aimed cargo.
#[derive(SystemParam)]
pub(crate) struct BoardAnswers<'w> {
    confirmation: ResMut<'w, PendingAttackConfirmation>,
    chosen: MessageWriter<'w, UnitActionChosen>,
}

fn unit_is_selectable(
    faction: Faction,
    is_active: bool,
    is_carried: bool,
    has_cargo: bool,
    friendly_factions: &FriendlyFactions,
) -> bool {
    (is_active || has_cargo) && !is_carried && friendly_factions.0.contains(&faction.0)
}

/// The tiles sharing an edge with this one, in map order.
///
/// Positions are unsigned, so the two neighbors off the top and left edges are
/// dropped rather than clamped. The right and bottom edges need no guard: the
/// callers all test membership of a set that only holds on-board tiles.
fn orthogonal_neighbors(position: Pos) -> impl Iterator<Item = Pos> {
    [
        (position.y > 0).then(|| Pos::new(position.x, position.y - 1)),
        (position.x > 0).then(|| Pos::new(position.x - 1, position.y)),
        Some(Pos::new(position.x, position.y + 1)),
        Some(Pos::new(position.x + 1, position.y)),
    ]
    .into_iter()
    .flatten()
}

fn field_path(field: &awvm::query::MoveField, destination: Pos) -> Option<Vec<Pos>> {
    field.path_to(destination)
}

fn field_route_cost(field: &awvm::query::MoveField, path: &[Pos]) -> Option<u64> {
    field.route_cost(path)
}

fn friendly_unit_at(position: Pos, unit_selection: &PlayUnitSelectionParams<'_, '_>) -> bool {
    let Ok(Some(entity)) = unit_selection.board_index.unit_entity(position) else {
        return false;
    };
    unit_selection
        .units
        .get(entity)
        .is_ok_and(|(_, faction, _, _, _, is_carried, _)| {
            !is_carried && unit_selection.friendly_factions.0.contains(&faction.0)
        })
}

fn move_range(
    field: &awvm::query::MoveField,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> HashMap<Pos, u8> {
    field
        .reach()
        .filter(|(position, _)| *position != field.origin())
        .filter(|(position, _)| {
            field.can_stop_at(*position) || friendly_unit_at(*position, unit_selection)
        })
        .filter_map(|(position, cost)| Some((position, u8::try_from(cost).ok()?)))
        .collect()
}

/// The session a rules question about `entity` is asked through, and the seat
/// the unit holds in it.
///
/// One reification answers everything a selection asks. Each `observed_*`
/// function this replaced reified the projection for itself, so opening one
/// unit's menu paid for four of them.
fn unit_session(
    entity: Entity,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<(awvm::session::Session, awvm::session::UnitIdx)> {
    let (Some(observations), Some(viewpoint), Ok(id)) = (
        unit_selection.observations.as_deref(),
        unit_selection.viewpoint.as_deref(),
        unit_selection.unit_ids.get(entity),
    ) else {
        return None;
    };
    let awbrn_bevy::replay::ReplayViewpoint::Player(player) = viewpoint else {
        return None;
    };
    let observation = observations.for_player(player)?;
    let session = awvm::session::Session::from_observation(observation).ok()?;
    let index = session.index_of(id.0)?;
    Some((session, index))
}

fn unit_move_field(
    session: &awvm::session::Session,
    index: awvm::session::UnitIdx,
) -> Option<awvm::query::MoveField> {
    // Cloned out because the selection outlives the session. The field
    // describes the projection it was taken from, and a new projection
    // replaces it.
    session.legal().field(index, Clone::clone)
}

fn unit_attack_targets(
    session: &awvm::session::Session,
    index: awvm::session::UnitIdx,
    field: Option<&awvm::query::MoveField>,
) -> HashMap<Pos, Vec<Pos>> {
    let Some(field) = field else {
        return HashMap::new();
    };
    let legal = session.legal();
    let dimensions = session.state().board.dimensions();

    let mut targets = HashMap::<Pos, Vec<Pos>>::new();
    let mut firing = Vec::new();
    for (from, _) in field.destinations() {
        let Some(cell) = dimensions.cell_index(from) else {
            continue;
        };
        firing.clear();
        legal.targets(index, cell, awvm::session::TargetKind::Attack, &mut firing);
        for target in firing
            .iter()
            .filter_map(|cell| dimensions.position_of(*cell))
        {
            targets.entry(target).or_default().push(from);
        }
    }
    for approaches in targets.values_mut() {
        approaches.sort_by_key(|approach| {
            (
                field.step(*approach).map_or(u64::MAX, |step| step.cost),
                *approach,
            )
        });
        approaches.dedup();
    }
    targets
}

fn unit_unloads(
    session: &awvm::session::Session,
    index: awvm::session::UnitIdx,
) -> Vec<awvm::session::Unload> {
    let mut unloads = Vec::new();
    session.legal().unloads(index, &mut unloads);
    unloads
}

/// Whether the unit can act on the tile it already holds.
///
/// Most units can stay where they stand, but a teleporter moves whatever enters
/// it, so a unit that starts on one has no order that keeps it there. Such a
/// unit can still unload or delete, because these actions do not move the unit.
fn can_act_in_place(
    entity: Entity,
    origin: Pos,
    field: Option<&awvm::query::MoveField>,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> bool {
    if field.is_some_and(|field| field.can_stop_at(origin)) {
        return true;
    }
    // One session answers both of the remaining questions. Opening one per
    // question reifies the projection once per question.
    let Some((session, index)) = unit_session(entity, unit_selection) else {
        return false;
    };
    !unit_unloads(&session, index).is_empty() || unit_can_delete(&session, index)
}

fn unit_can_delete(session: &awvm::session::Session, index: awvm::session::UnitIdx) -> bool {
    session.legal().can_delete(index)
}

fn clear_selection_state(selection: &mut PlaySelectionState<'_>) {
    selection.selected.0 = None;
    selection.move_range.tiles.clear();
    selection.move_field.0 = None;
    selection.attack_targets.approaches.clear();
    selection.pending_destination.0 = None;
    *selection.proposed_path = ProposedMovePath::default();
    *selection.phase = PlayUiPhase::Idle;
    *selection.drop = DropTargets::default();
}

/// A unit a press would pick up, with the session its answers were read from.
///
/// The session is carried rather than reopened, because opening one reifies
/// the projection, and everything a selection needs is a question about the
/// same position: the range, the attack approaches, whether the unit can
/// unload or be deleted. Four helpers each opening their own reified four
/// times per press.
struct SelectableUnit {
    entity: Entity,
    origin: Pos,
    field: Option<awvm::query::MoveField>,
    session: awvm::session::Session,
    index: awvm::session::UnitIdx,
}

fn select_unit(
    selectable: SelectableUnit,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &mut PlaySelectionState<'_>,
) {
    let SelectableUnit {
        entity,
        origin,
        field,
        session,
        index,
    } = selectable;
    let range = field
        .as_ref()
        .map(|field| move_range(field, unit_selection))
        .unwrap_or_default();
    let attack_targets = unit_attack_targets(&session, index, field.as_ref());
    selection.selected.0 = Some(SelectedUnitSelection { entity, origin });
    selection.move_range.tiles = range;
    selection.move_field.0 = field;
    selection.attack_targets.approaches = attack_targets;
    selection.pending_destination.0 = None;
    *selection.proposed_path = ProposedMovePath::default();
    *selection.phase = PlayUiPhase::UnitSelected;
}

fn confirm_selected_destination(
    destination: Pos,
    proposed_path: &[Pos],
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &mut PlaySelectionState<'_>,
) {
    let Some(selected_unit) = selection.selected.0 else {
        return;
    };
    let Ok((_, faction, map_position, _, is_active, is_carried, has_cargo)) =
        unit_selection.units.get(selected_unit.entity)
    else {
        clear_selection_state(selection);
        return;
    };

    if !unit_is_selectable(
        *faction,
        is_active,
        is_carried,
        has_cargo,
        &unit_selection.friendly_factions,
    ) || map_position.position() != selected_unit.origin
    {
        clear_selection_state(selection);
        return;
    }

    *selection.drop = DropTargets::default();
    if destination == selected_unit.origin {
        // A unit that cannot stay here has no orders to offer. Keep it in hand
        // instead of moving to a menu that would come up empty.
        if !can_act_in_place(
            selected_unit.entity,
            selected_unit.origin,
            selection.move_field.0.as_ref(),
            unit_selection,
        ) {
            return_to_unit_selected(selection);
            return;
        }

        propose_in_place(selected_unit, selection);
        return;
    }

    let Some(field) = selection.move_field.0.as_ref() else {
        clear_selection_state(selection);
        return;
    };
    if field.step(destination).is_none() {
        clear_selection_state(selection);
        return;
    }
    let path = if proposed_path.first() == Some(&selected_unit.origin)
        && proposed_path.last() == Some(&destination)
    {
        field
            .route_cost(proposed_path)
            .map(|_| proposed_path.to_vec())
    } else {
        None
    }
    .or_else(|| field.path_to(destination));
    let Some(path) = path else {
        clear_selection_state(selection);
        return;
    };

    selection.proposed_path.path = path.clone();
    selection.proposed_path.hovered = Some(destination);
    selection.pending_destination.0 = Some(PendingMoveDestinationSelection {
        unit: selected_unit.entity,
        origin: selected_unit.origin,
        destination,
        path,
        attack_intent: selection.proposed_path.attack_intent,
    });
    *selection.phase = PlayUiPhase::DestinationSelected;
}

/// Open the orders the unit can give where it stands.
fn propose_in_place(selected: SelectedUnitSelection, selection: &mut PlaySelectionState<'_>) {
    let path = vec![selected.origin];
    selection.proposed_path.path = path.clone();
    selection.proposed_path.hovered = Some(selected.origin);
    selection.pending_destination.0 = Some(PendingMoveDestinationSelection {
        unit: selected.entity,
        origin: selected.origin,
        destination: selected.origin,
        path,
        attack_intent: selection.proposed_path.attack_intent,
    });
    *selection.phase = PlayUiPhase::DestinationSelected;
}

/// Pick a unit up from a press on it.
///
/// A unit that cannot move has nothing to show but its orders, so a spent
/// transport opens them at once rather than asking for a second press.
fn pick_up(
    selectable: SelectableUnit,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &mut PlaySelectionState<'_>,
) {
    select_unit(selectable, unit_selection, selection);
    if selection.move_field.0.is_none()
        && let Some(selected) = selection.selected.0
    {
        propose_in_place(selected, selection);
    }
}

/// How far from a reachable tile a tap may land and still be pulled onto it.
///
/// The reachable set is already computed, so this costs almost nothing, and it
/// is what lets the touch floor sit below the platform minimums. It resolves
/// toward destinations only: a tap is never pulled onto an attack.
const TAP_SLOP_WORLD: f32 = TILE_SIZE * 0.4;

/// The tile a tap should be read as, given where it actually landed.
///
/// A tap on the selected unit or inside the move range is taken at face value.
/// One just outside the range is pulled to the nearest reachable neighbor,
/// but only when the pointer is genuinely near that tile.
fn resolve_tap_target(
    tapped: Pos,
    world: Option<Vec2>,
    move_range: &MoveRange,
    game_map: &GameMap,
    selected_origin: Option<Pos>,
) -> Pos {
    if selected_origin == Some(tapped) || move_range.tiles.contains_key(&tapped) {
        return tapped;
    }
    let Some(world) = world else {
        return tapped;
    };

    orthogonal_neighbors(tapped)
        .filter(|candidate| move_range.tiles.contains_key(candidate))
        .filter_map(|candidate| {
            let center =
                position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, candidate, game_map);
            let distance = world.distance(center.truncate());
            (distance <= TILE_SIZE * 0.5 + TAP_SLOP_WORLD).then_some((candidate, distance))
        })
        .min_by(|(left_pos, left), (right_pos, right)| {
            left.partial_cmp(right)
                .unwrap_or(std::cmp::Ordering::Equal)
                // Ties resolve in map order so the same near-miss always lands
                // on the same tile.
                .then_with(|| left_pos.cmp(right_pos))
        })
        .map_or(tapped, |(candidate, _)| candidate)
}

/// Decide what the drag beginning under this pointer is for.
///
/// A press on a friendly active unit moves that unit; a press anywhere else
/// moves the camera. The question is settled at press time from the tile the
/// press landed on, so there is no timer and no ambiguity to resolve later.
pub(crate) fn claim_unit_drag(
    mut gestures: MessageReader<PointerGesture>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut owner: ResMut<DragOwner>,
    mut selection: PlaySelectionState<'_>,
) {
    for gesture in gestures.read() {
        // Only the beginning of a drag decides anything. Releasing the claim
        // belongs to the system that handles the release, or the route would be
        // handed back to the hover preview before the drag had been read.
        if gesture.kind == PointerGestureKind::DragStart {
            let claimed = *selection.phase != PlayUiPhase::AwaitingServer
                && gesture
                    .tile
                    .and_then(|tile| selectable_unit_at(tile, &unit_selection))
                    .is_some_and(|selectable| {
                        if selectable.field.is_none() {
                            return false;
                        }
                        // The drag begins by selecting what it grabbed, so the
                        // range is on screen from the first pixel of travel
                        // rather than only after the release.
                        select_unit(selectable, &unit_selection, &mut selection);
                        true
                    });

            *owner = if claimed {
                DragOwner::Unit
            } else {
                DragOwner::Camera
            };
        }
    }
}

/// The unit a press on this tile would pick up, with the range it would show.
fn selectable_unit_at(
    position: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<SelectableUnit> {
    let Ok(Some(entity)) = unit_selection.board_index.unit_entity(position) else {
        return None;
    };
    let Ok((_, faction, map_position, _, is_active, is_carried, has_cargo)) =
        unit_selection.units.get(entity)
    else {
        return None;
    };
    if !unit_is_selectable(
        *faction,
        is_active,
        is_carried,
        has_cargo,
        &unit_selection.friendly_factions,
    ) {
        return None;
    }

    let origin = map_position.position();
    let (session, index) = unit_session(entity, unit_selection)?;
    let field = is_active
        .then(|| unit_move_field(&session, index))
        .flatten();
    let can_unload = !unit_unloads(&session, index).is_empty();
    let can_delete = unit_can_delete(&session, index);
    (field.is_some() || can_unload || can_delete).then_some(SelectableUnit {
        entity,
        origin,
        field,
        session,
        index,
    })
}

pub(crate) fn handle_play_pointer_gestures(
    mut gestures: MessageReader<PointerGesture>,
    projection: BoardProjection<'_>,
    mut policy: PointerPolicy<'_>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    production_options: ProductionOptionsParams<'_>,
    mut answers: BoardAnswers<'_>,
    mut selection: PlaySelectionState<'_>,
) {
    for gesture in gestures.read() {
        match gesture.kind {
            PointerGestureKind::Tap => {
                let Some(tapped) = gesture.tile else {
                    continue;
                };
                handle_tap(
                    TileAnswer {
                        tile: tapped,
                        world: projection.world_at(gesture.viewport),
                        coarse: gesture.coarse,
                    },
                    &projection,
                    &mut answers,
                    &mut policy,
                    &unit_selection,
                    &production_options,
                    &mut selection,
                );
            }
            PointerGestureKind::DragMove if *policy.owner == DragOwner::Unit => {
                extend_drag_route(gesture.tile, &mut selection);
            }
            PointerGestureKind::DragEnd => {
                if *policy.owner == DragOwner::Unit {
                    finish_drag(gesture.tile, &unit_selection, &mut selection);
                }
                *policy.owner = DragOwner::Camera;
            }
            PointerGestureKind::DragCancel => {
                if *policy.owner == DragOwner::Unit {
                    // The route goes, the unit stays picked up. A canceled
                    // drag is a change of mind about where, not about which.
                    return_to_unit_selected(&mut selection);
                }
                *policy.owner = DragOwner::Camera;
            }
            _ => {}
        }
    }
}

/// A tile the player named, and how exactly they named it.
///
/// `world` is where the press actually landed, which is what lets a near miss
/// resolve onto the tile it was reaching for. Only a pointer can miss: the
/// keyboard names a tile exactly and passes none.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct TileAnswer {
    pub(crate) tile: Pos,
    pub(crate) world: Option<Vec2>,
    pub(crate) coarse: bool,
}

/// Answer a tile the player named, however they named it.
///
/// A tap, and the keyboard's confirm, are the same answer about the same tile,
/// so they are the same code. `world` is where the press actually landed, which
/// only a pointer can miss with; the keyboard names a tile exactly and passes
/// none.
fn handle_tap(
    answer: TileAnswer,
    projection: &BoardProjection<'_>,
    answers: &mut BoardAnswers<'_>,
    policy: &mut PointerPolicy<'_>,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    production_options: &ProductionOptionsParams<'_>,
    selection: &mut PlaySelectionState<'_>,
) {
    let TileAnswer {
        tile: tapped,
        world,
        coarse,
    } = answer;

    if *selection.phase == PlayUiPhase::AwaitingServer {
        return;
    }

    if *selection.phase == PlayUiPhase::DestinationSelected
        && let Some(row) = selection.drop.row
    {
        if selection.drop.tiles.contains(&tapped) {
            if coarse && policy.view.is_below_touch_floor() {
                policy.floor.write(ReturnToTouchFloor { tile: tapped });
                return;
            }
            // The same conversation Fire has: a pointer already aimed by
            // hovering, so its press drops; a finger's first tap aims and its
            // second drops.
            let was_aimed = selection.drop.armed == Some(row) && selection.drop.aim == Some(tapped);
            selection.drop.armed = Some(row);
            selection.drop.aim = Some(tapped);
            if !coarse || was_aimed {
                answers.chosen.write(UnitActionChosen { index: row });
            }
            return;
        }
        // Armed, the board answers only where the cargo may land.
        if selection.drop.armed.is_some() {
            return;
        }
    }

    if selection.selected.0.is_some() {
        close_production_options(production_options.sink.as_deref());
        let selected = selection.selected.0.expect("selection was checked above");

        if let Some(approach) = attack_approach(
            tapped,
            &selection.proposed_path.path,
            &selection.attack_targets,
            selection.move_field.0.as_ref(),
        ) {
            if coarse && policy.view.is_below_touch_floor() {
                policy.floor.write(ReturnToTouchFloor { tile: tapped });
                return;
            }
            // A pointer that is already aimed at this target has asked the
            // question and shown what the exchange costs. The press answers it.
            // A finger has no hover to ask with, so its first tap aims and the
            // second one fires: the crosshair and the forecast come up in
            // between, which is the same conversation a mouse has by moving.
            let was_aimed = selection.proposed_path.attack_intent == Some(tapped);
            selection.proposed_path.attack_intent = Some(tapped);
            if selection.proposed_path.path.last() != Some(&approach) {
                selection.proposed_path.path = selection
                    .move_field
                    .0
                    .as_ref()
                    .and_then(|field| field_path(field, approach))
                    .unwrap_or_default();
            }
            if coarse && !was_aimed {
                return;
            }
            answers.confirmation.0 = Some(tapped);
            let proposed_path = selection.proposed_path.path.clone();
            confirm_selected_destination(approach, &proposed_path, unit_selection, selection);
            return;
        }

        let destination = resolve_tap_target(
            tapped,
            world,
            &selection.move_range,
            &unit_selection.game_map,
            Some(selected.origin),
        );

        let destination_is_reachable = if destination == selected.origin {
            can_act_in_place(
                selected.entity,
                selected.origin,
                selection.move_field.0.as_ref(),
                unit_selection,
            )
        } else {
            selection
                .move_field
                .0
                .as_ref()
                .and_then(|field| field.step(destination))
                .is_some()
        };
        if destination_is_reachable {
            // A tile too small to hit is a tile too small to commit to. The
            // selection survives and the board comes back up to a size the
            // finger can work at.
            if coarse && policy.view.is_below_touch_floor() {
                policy.floor.write(ReturnToTouchFloor { tile: tapped });
                return;
            }

            let proposed_path = selection.proposed_path.path.clone();
            confirm_selected_destination(destination, &proposed_path, unit_selection, selection);
            return;
        }

        // Picking up a different unit is a change of subject, not a mistake.
        if let Some(selectable) = selectable_unit_at(tapped, unit_selection) {
            let origin = selectable.origin;
            pick_up(selectable, unit_selection, selection);
            if coarse {
                // The selection already holds the range it just walked, so the
                // frame reads it rather than walking the field a second time.
                frame_selection(
                    origin,
                    selection.move_range.tiles.keys().copied(),
                    &unit_selection.game_map,
                    &mut policy.focus,
                );
            }
            return;
        }

        // A tap on the open board with a destination already proposed steps
        // back to the unit rather than dropping it. Only a tap made with
        // nothing proposed lets go.
        if *selection.phase == PlayUiPhase::DestinationSelected {
            return_to_unit_selected(selection);
        } else {
            clear_selection_state(selection);
        }
        return;
    }

    if let Some(selectable) = selectable_unit_at(tapped, unit_selection) {
        close_production_options(production_options.sink.as_deref());
        let origin = selectable.origin;
        pick_up(selectable, unit_selection, selection);
        if coarse {
            frame_selection(
                origin,
                selection.move_range.tiles.keys().copied(),
                &unit_selection.game_map,
                &mut policy.focus,
            );
        }
        return;
    }

    let Ok(unit_entity) = unit_selection.board_index.unit_entity(tapped) else {
        close_production_options(production_options.sink.as_deref());
        selection.inspected.0 = None;
        return;
    };
    // A unit the player may not move is still a unit they may read. This is
    // the whole of inspection's entry: the tap they already make, on the units
    // that until now answered nothing, and it commits no order on any path.
    if let Some(entity) = unit_entity {
        close_production_options(production_options.sink.as_deref());
        // Reading the same unit twice lets go of it, which is the only way a
        // finger has to dismiss a field it did not want.
        selection.inspected.0 = (selection.inspected.0 != Some(entity)).then_some(entity);
        return;
    }
    selection.inspected.0 = None;

    emit_production_options(
        tapped,
        projection,
        production_options.observations.as_deref(),
        production_options.viewpoint.as_deref(),
        production_options.sink.as_deref(),
    );
}

/// Follow the pointer while a unit is being dragged, holding the route at the
/// last tile it may legally end on.
///
/// The route stops following rather than disappearing, so the preview never
/// shows an illegal state. Overshoot is the most common drag error and
/// cancelling on it punishes the error hardest.
fn extend_drag_route(hovered: Option<Pos>, selection: &mut PlaySelectionState<'_>) {
    if selection.selected.0.is_none() {
        return;
    }
    let Some(hovered) = hovered else {
        return;
    };
    if selection.proposed_path.hovered == Some(hovered) {
        return;
    }

    // A finger over an enemy is aiming at it. The route is held at the best
    // tile to fire from, so the preview already shows the attack it is going to
    // offer on release.
    let approach = attack_approach(
        hovered,
        &selection.proposed_path.path,
        &selection.attack_targets,
        selection.move_field.0.as_ref(),
    );
    selection.proposed_path.attack_intent = approach.map(|_| hovered);
    let target = approach.unwrap_or(hovered);

    if selection
        .move_field
        .0
        .as_ref()
        .and_then(|field| field.step(target))
        .is_none()
    {
        return;
    }

    selection.proposed_path.hovered = Some(hovered);
    let Some(field) = selection.move_field.0.as_ref() else {
        return;
    };
    if let Some(path) = field_path(field, target) {
        selection.proposed_path.path = path;
    }
}

/// The tile to fire on this enemy from, if it is an enemy at all.
///
/// A release on an enemy unit is explicit attack intent rather than a near
/// miss, which is why it may resolve onto a tile the pointer never touched.
/// Slop correction never does this.
fn attack_approach(
    target: Pos,
    preferred_path: &[Pos],
    attack_targets: &AttackTargets,
    field: Option<&awvm::query::MoveField>,
) -> Option<Pos> {
    let approaches = attack_targets.approaches.get(&target)?;
    let field = field?;
    preferred_path
        .last()
        .copied()
        .filter(|approach| approaches.contains(approach))
        .filter(|_| field_route_cost(field, preferred_path).is_some())
        .or_else(|| approaches.first().copied())
}

fn finish_drag(
    released: Option<Pos>,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &mut PlaySelectionState<'_>,
) {
    let Some(selected_unit) = selection.selected.0 else {
        return;
    };

    // A release off the board keeps whatever the clamped route last showed.
    if let Some(released) = released {
        extend_drag_route(Some(released), selection);
    }

    let destination = selection
        .proposed_path
        .path
        .last()
        .copied()
        .unwrap_or(selected_unit.origin);
    if destination == selected_unit.origin {
        // Dropped where it was picked up. Nothing was decided, so the unit
        // stays in hand.
        return_to_unit_selected(selection);
        return;
    }

    let proposed_path = selection.proposed_path.path.clone();
    confirm_selected_destination(destination, &proposed_path, unit_selection, selection);
}

/// Step back to the unit with its range still shown.
///
/// This is what cancelling means everywhere: the menu's Cancel, a press outside
/// it, Escape, an abandoned drag. Dropping to `Idle` here is what used to make
/// a single mis-tap cost the player the whole selection.
fn return_to_unit_selected(selection: &mut PlaySelectionState<'_>) {
    if selection.selected.0.is_none() {
        return;
    }
    selection.pending_destination.0 = None;
    *selection.proposed_path = ProposedMovePath::default();
    *selection.phase = PlayUiPhase::UnitSelected;
    *selection.drop = DropTargets::default();
}

fn close_production_options(sink: Option<&EventSink<ProductionOptionsChanged>>) {
    if let Some(sink) = sink {
        sink.emit(ProductionOptionsChanged {
            site: None,
            options: Vec::new(),
            anchor: None,
        });
    }
}

fn emit_production_options(
    position: Pos,
    projection: &BoardProjection<'_>,
    observations: Option<&awbrn_bevy::replay::RecipientObservations>,
    viewpoint: Option<&awbrn_bevy::replay::ReplayViewpoint>,
    sink: Option<&EventSink<ProductionOptionsChanged>>,
) {
    let Some(sink) = sink else {
        return;
    };
    let (Some(observations), Some(viewpoint)) = (observations, viewpoint) else {
        close_production_options(Some(sink));
        return;
    };
    let awbrn_bevy::replay::ReplayViewpoint::Player(player) = viewpoint else {
        close_production_options(Some(sink));
        return;
    };
    let Some(observation) = observations.for_player(player) else {
        close_production_options(Some(sink));
        return;
    };
    let Some(tile) = observation.board.get(position) else {
        close_production_options(Some(sink));
        return;
    };
    let is_selectable_site = observation.turn.active_player == observation.recipient
        && observation.turn.phase == awvm::semantic::Phase::UnitAction
        && tile.owner.is_owned_by(&observation.recipient);
    if !is_selectable_site {
        close_production_options(Some(sink));
        return;
    }

    let Ok(session) = awvm::session::Session::from_observation(observation) else {
        close_production_options(Some(sink));
        return;
    };
    let Some(cell) = session.state().board.dimensions().cell_index(position) else {
        close_production_options(Some(sink));
        return;
    };
    let mut rows = Vec::new();
    session.legal().production_options(cell, &mut rows);
    let mut options: Vec<_> = rows
        .iter()
        .map(|option| ProductionOption {
            unit: option.kind,
            name: option.kind.name().to_string(),
            cost: option.cost as u32,
            affordable: option.affordable,
            lab_locked: false,
        })
        .collect();
    // The reducer lists only what can be built. For a player who owns no Lab,
    // asking it again with the Lab rule lifted finds what a Lab of their own
    // would add, priced and sited by the same rules.
    let lab_units = &observation.settings.lab_units;
    let owns_lab = observation.board.tiles().any(|tile| {
        tile.terrain == awvm::ruleset::Terrain::Lab
            && tile.owner.is_owned_by(&observation.recipient)
    });
    if !lab_units.is_empty() && !owns_lab {
        let mut unlocked = observation.clone();
        unlocked.settings.lab_units.clear();
        if let Ok(session) = awvm::session::Session::from_observation(&unlocked) {
            let mut all = Vec::new();
            session.legal().production_options(cell, &mut all);
            options.extend(
                all.into_iter()
                    .filter(|option| lab_units.contains(&option.kind))
                    .map(|option| ProductionOption {
                        unit: option.kind,
                        name: option.kind.name().to_string(),
                        cost: option.cost as u32,
                        affordable: option.affordable,
                        lab_locked: true,
                    }),
            );
        }
    }
    if options.is_empty() {
        close_production_options(Some(sink));
        return;
    }
    sink.emit(ProductionOptionsChanged {
        site: Some(ProductionSite {
            x: position.x,
            y: position.y,
            facility: tile.terrain,
        }),
        options,
        anchor: screen_anchor(projection, position),
    });
}

/// Escape steps back one stage rather than dropping everything.
///
/// With a destination proposed it returns to the unit, which is what Cancel on
/// the menu and a press outside it also do. Only pressing it again lets the
/// unit go, so the keyboard and the two pointers all cancel the same way.
pub(crate) fn clear_selection_on_escape(
    keys: Res<ButtonInput<KeyCode>>,
    production_sink: Option<Res<EventSink<ProductionOptionsChanged>>>,
    mut selection: PlaySelectionState<'_>,
) {
    if !keys.just_pressed(KeyCode::Escape) {
        return;
    }
    if *selection.phase == PlayUiPhase::AwaitingServer {
        return;
    }

    if selection.drop.armed.is_some() {
        selection.drop.disarm();
    } else if *selection.phase == PlayUiPhase::DestinationSelected {
        return_to_unit_selected(&mut selection);
    } else {
        clear_selection_state(&mut selection);
    }
    close_production_options(production_sink.as_deref());
}

pub(crate) fn update_proposed_move_path(
    cursor: BoardCursor<'_>,
    keys: Res<ButtonInput<KeyCode>>,
    coarse: Res<PointerIsCoarse>,
    hover: HoverState<'_>,
    mut proposed: ResMut<ProposedMovePath>,
) {
    // A drag draws its own route. Hover would otherwise overwrite it every
    // frame, and on a touch device there is no cursor to overwrite it with.
    if *hover.phase != PlayUiPhase::UnitSelected || *hover.owner == DragOwner::Unit {
        return;
    }
    // A touch session has no cursor. The one the window reports is wherever the
    // last finger left it, and reading it here would wipe the aim a tap just
    // took, one frame after the tap took it. A keyboard cursor is not that: it
    // is exactly where the player put it, whatever pointer the session has seen.
    if coarse.0 && !cursor.keyboard_steers() {
        return;
    }
    let Some(selected_unit) = hover.selected.0 else {
        return;
    };
    let Some(field) = hover.move_field.0.as_ref() else {
        return;
    };

    let shift_down = keys.pressed(KeyCode::ShiftLeft) || keys.pressed(KeyCode::ShiftRight);
    let shift_started = shift_down && !proposed.was_shift_down;
    // Written through the change-detection bypass: this is bookkeeping the
    // preview does not draw, and marking the resource dirty every frame would
    // make the arrow pass respawn the whole route at the frame rate.
    proposed.bypass_change_detection().was_shift_down = shift_down;
    let undo = keys.just_pressed(KeyCode::Backspace);
    if undo {
        proposed.drawn_path.pop();
        proposed.hovered = None;
    } else if shift_started && proposed.drawn_path.is_empty() && proposed.path.len() > 1 {
        // Starting to draw after seeing a shortest-path preview makes that
        // visible route the prefix the player is now editing.
        proposed.drawn_path = proposed.path.iter().copied().skip(1).collect();
    }

    let hovered = cursor.tile();

    if hovered == proposed.hovered && !shift_started && !undo {
        return;
    }
    proposed.hovered = hovered;
    let Some(hovered) = hovered else {
        proposed.attack_intent = None;
        return;
    };
    let approach = attack_approach(hovered, &proposed.path, &hover.attack_targets, Some(field));
    proposed.attack_intent = approach.map(|_| hovered);
    let destination = approach.unwrap_or(hovered);

    let mut prefix = Vec::with_capacity(proposed.drawn_path.len() + 1);
    prefix.push(selected_unit.origin);
    prefix.extend(proposed.drawn_path.iter().copied());

    if undo {
        proposed.path = prefix;
        return;
    }

    if shift_down {
        if destination == selected_unit.origin {
            proposed.drawn_path.clear();
            proposed.path = vec![selected_unit.origin];
            return;
        }

        // Moving back across the last edge erases it, which makes tracing feel
        // like drawing rather than placing a series of abstract waypoints.
        if prefix.len() >= 2 && prefix[prefix.len() - 2] == destination {
            proposed.drawn_path.pop();
            prefix.pop();
            proposed.path = prefix;
            return;
        }

        let endpoint = *prefix.last().unwrap_or(&selected_unit.origin);
        let mut candidate = prefix.clone();
        if endpoint.distance(destination) == 1 {
            candidate.push(destination);
        } else if let Some(route) = field_path(field, destination)
            && let Some(endpoint_index) = route.iter().position(|position| *position == endpoint)
        {
            let suffix = &route[endpoint_index + 1..];
            candidate.extend_from_slice(suffix);
            if field_route_cost(field, &candidate).is_none() {
                candidate = route;
            }
        }

        if candidate.last() == Some(&destination) && field_route_cost(field, &candidate).is_some() {
            proposed.drawn_path = candidate.iter().copied().skip(1).collect();
            proposed.path = candidate;
            return;
        }

        // The hand-drawn edge cannot fit (typically because of terrain cost),
        // so fall back to a valid cheapest route to the tile instead.
        if let Some(recalculated) = field_path(field, destination) {
            proposed.drawn_path = recalculated.iter().copied().skip(1).collect();
            proposed.path = recalculated;
        }
        return;
    }

    update_automatic_move_path(
        selected_unit.origin,
        destination,
        approach.is_some(),
        hover.move_range.tiles.contains_key(&destination),
        field,
        &mut proposed,
    );
}

/// Aim the lit cargo at the tile the cursor is on.
///
/// Hover aims, as it does at an enemy. Only a change of tile or of cargo moves
/// the aim, so a finger's tap is not undone by a cursor that did not move.
pub(crate) fn aim_drop_at_cursor(
    cursor: BoardCursor<'_>,
    coarse: Res<PointerIsCoarse>,
    mut drop: ResMut<DropTargets>,
    mut seen: Local<Option<(Option<Pos>, Option<usize>)>>,
) {
    if coarse.0 && !cursor.keyboard_steers() {
        return;
    }
    let tile = cursor.tile();
    if *seen == Some((tile, drop.row)) {
        return;
    }
    *seen = Some((tile, drop.row));
    if drop.row.is_none() {
        return;
    }
    let aim = tile.filter(|tile| drop.tiles.contains(tile));
    if drop.aim != aim {
        drop.aim = aim;
    }
}

/// Light the tiles of whichever Unload row the board is answering about.
pub(crate) fn relight_drop_targets(
    offered: Res<OfferedActions>,
    move_range: Res<MoveRange>,
    phase: Res<PlayUiPhase>,
    mut drop: ResMut<DropTargets>,
) {
    let is_unload = |row: &usize| unload_tiles(&offered.0, *row).is_some();
    let keeps_reach = drop.returned && !move_range.tiles.is_empty();
    let row = (*phase == PlayUiPhase::DestinationSelected)
        .then(|| {
            drop.armed.or(match drop.caret {
                // A caret on another order, such as Wait, lights nothing.
                Some(caret) => Some(caret).filter(is_unload),
                None => lone_unload_row(&offered.0).filter(|_| !keeps_reach),
            })
        })
        .flatten();
    let tiles = row
        .and_then(|row| unload_tiles(&offered.0, row))
        .map(<[Pos]>::to_vec)
        .unwrap_or_default();
    let aim = drop.aim.filter(|aim| tiles.contains(aim));
    if drop.row != row || drop.tiles != tiles || drop.aim != aim {
        drop.row = row;
        drop.tiles = tiles;
        drop.aim = aim;
    }
}

/// Bring newly lit drop tiles into view with the transport they surround.
///
/// A finger has no caret to preview with, and the order dock stands over the
/// foot of the board, where the transport may be.
pub(crate) fn frame_drop_targets(
    drop: Res<DropTargets>,
    coarse: Res<PointerIsCoarse>,
    pending: Res<PendingMoveDestination>,
    game_map: Res<GameMap>,
    mut focus: MessageWriter<FocusBoardOn>,
    mut framed: Local<Vec<Pos>>,
) {
    if !drop.is_changed() || *framed == drop.tiles {
        return;
    }
    framed.clone_from(&drop.tiles);
    if let Some(pending) = pending.0.as_ref()
        && coarse.0
        && !drop.tiles.is_empty()
    {
        frame_selection(
            pending.destination,
            drop.tiles.iter().copied(),
            &game_map,
            &mut focus,
        );
    }
}

fn update_automatic_move_path(
    origin: Pos,
    destination: Pos,
    is_attack: bool,
    is_in_move_range: bool,
    field: &awvm::query::MoveField,
    proposed: &mut ProposedMovePath,
) {
    if is_attack
        && proposed.path.last() == Some(&destination)
        && field_route_cost(field, &proposed.path).is_some()
    {
        // The current endpoint can fire on the new target. Keep the complete
        // route, including a shortest path that was not copied to drawn_path.
        return;
    }
    if destination != origin && !is_in_move_range {
        // An invalid tile between two targets is only a gap in hover input.
        // Keep the last legal route so the next target can reuse its firing
        // position when possible.
        return;
    }

    let mut prefix = Vec::with_capacity(proposed.drawn_path.len() + 1);
    prefix.push(origin);
    prefix.extend(proposed.drawn_path.iter().copied());
    proposed.path = field_path(field, destination)
        .and_then(|route| {
            let endpoint = *prefix.last().unwrap_or(&origin);
            let endpoint_index = route.iter().position(|position| *position == endpoint)?;
            let candidate: Vec<_> = prefix
                .iter()
                .copied()
                .chain(route.into_iter().skip(endpoint_index + 1))
                .collect();
            field_route_cost(field, &candidate).map(|_| candidate)
        })
        .or_else(|| field_path(field, destination))
        .unwrap_or_default();
}

pub(crate) fn clear_invalid_selection(
    friendly_factions: Res<FriendlyFactions>,
    units: Query<SelectionValidityQueryItem<'_>, With<Unit>>,
    mut committed: ResMut<CommittedCommand>,
    mut selection: PlaySelectionState<'_>,
) {
    let Some(selected_unit) = selection.selected.0 else {
        return;
    };
    let Ok((faction, map_position, is_active, is_carried, has_cargo)) =
        units.get(selected_unit.entity)
    else {
        if *selection.phase == PlayUiPhase::AwaitingServer {
            committed.0 = None;
        }
        clear_selection_state(&mut selection);
        return;
    };

    let accepted_move_finished = *selection.phase == PlayUiPhase::AwaitingServer
        && !is_active
        && committed.0.as_ref().is_some_and(|snapshot| {
            matches!(
                snapshot.kind,
                CommittedKind::Move | CommittedKind::MoveThenUnload { .. }
            )
        });
    if accepted_move_finished
        || !unit_is_selectable(
            *faction,
            is_active,
            is_carried,
            has_cargo,
            &friendly_factions,
        )
        || map_position.position() != selected_unit.origin
    {
        if *selection.phase == PlayUiPhase::AwaitingServer {
            committed.0 = None;
        }
        clear_selection_state(&mut selection);
    }
}

pub(crate) fn sync_move_range_highlights(
    mut commands: Commands,
    game_map: Res<GameMap>,
    move_range: Res<MoveRange>,
    drop: Res<DropTargets>,
    highlights: Query<Entity, With<MoveRangeHighlight>>,
    mut was_hidden: Local<bool>,
) {
    // Drop tiles wear the same glass, so the reach steps aside while they are
    // lit rather than blur into them.
    let hidden = !drop.tiles.is_empty();
    if !move_range.is_changed() && *was_hidden == hidden {
        return;
    }
    *was_hidden = hidden;

    for entity in &highlights {
        commands.entity(entity).try_despawn();
    }
    if hidden {
        return;
    }

    let mut positions: Vec<_> = move_range.tiles.keys().copied().collect();
    positions.sort();

    for position in positions {
        let center = position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, position, &game_map);
        commands.spawn((
            MoveRangeHighlight,
            Sprite::from_color(MOVE_RANGE_GLASS_COLOR, Vec2::splat(TILE_SIZE)),
            MOVE_RANGE_SPRITE_SIZE,
            Transform::from_translation(center),
        ));

        let neighbors = [
            (
                Pos::new(position.x, position.y.saturating_sub(1)),
                position.y > 0,
                true,
            ),
            (
                Pos::new(position.x.saturating_sub(1), position.y),
                position.x > 0,
                true,
            ),
            (Pos::new(position.x, position.y + 1), true, false),
            (Pos::new(position.x + 1, position.y), true, false),
        ];
        for (edge_index, (neighbor, in_bounds, is_light)) in neighbors.into_iter().enumerate() {
            if in_bounds && move_range.tiles.contains_key(&neighbor) {
                continue;
            }
            let horizontal = edge_index == 0 || edge_index == 2;
            let edge_size = if horizontal {
                Vec2::new(TILE_SIZE, MOVE_RANGE_EDGE_WIDTH)
            } else {
                Vec2::new(MOVE_RANGE_EDGE_WIDTH, TILE_SIZE)
            };
            let half = (TILE_SIZE - MOVE_RANGE_EDGE_WIDTH) * 0.5;
            let offset = match edge_index {
                0 => Vec3::new(0.0, half, 0.01),
                1 => Vec3::new(-half, 0.0, 0.01),
                2 => Vec3::new(0.0, -half, 0.01),
                _ => Vec3::new(half, 0.0, 0.01),
            };
            commands.spawn((
                MoveRangeHighlight,
                Sprite::from_color(
                    if is_light {
                        MOVE_RANGE_GLASS_LIGHT_EDGE
                    } else {
                        MOVE_RANGE_GLASS_DARK_EDGE
                    },
                    edge_size,
                ),
                Transform::from_translation(center + offset),
            ));
        }
    }
}

/// Mark the enemies the selected unit can shoot.
///
/// The marks stand for everywhere the unit could have gone until the player
/// proposes a route, and from that moment they are wrong: they name enemies
/// the destination cannot reach, and for an indirect they name every enemy
/// over a move that forfeits the shot outright. So once a destination is held
/// open the marks narrow to it, and an indirect's marks go out entirely,
/// because that is the truth about the move on the table.
///
/// The narrowing happens on the enemies and nowhere else. The tiles a direct
/// would threaten from the ghost are the four beside it, which the player
/// already reads off the ghost, and painting them would answer a question with
/// a copy of itself.
pub(crate) fn sync_attack_target_highlights(
    mut commands: Commands,
    game_map: Res<GameMap>,
    targets: Res<AttackTargets>,
    pending: Res<PendingMoveDestination>,
    highlights: Query<Entity, With<AttackTargetHighlight>>,
) {
    if !targets.is_changed() && !pending.is_changed() {
        return;
    }
    for entity in &highlights {
        commands.entity(entity).try_despawn();
    }

    let destination = pending.0.as_ref().map(|proposal| proposal.destination);
    let mut positions: Vec<_> = targets
        .approaches
        .iter()
        .filter(|(_, approaches)| match destination {
            Some(destination) => approaches.contains(&destination),
            None => true,
        })
        .map(|(target, _)| *target)
        .collect();
    positions.sort();
    for position in positions {
        spawn_tile_glass(
            &mut commands,
            AttackTargetHighlight,
            &ATTACK_TARGET_SPRITE_SIZE,
            position_to_world_translation(&ATTACK_TARGET_SPRITE_SIZE, position, &game_map),
            TileGlass {
                fill: ATTACK_TARGET_GLASS_COLOR,
                light_edge: ATTACK_TARGET_GLASS_LIGHT_EDGE,
                dark_edge: ATTACK_TARGET_GLASS_DARK_EDGE,
            },
        );
    }
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct DropTargetHighlight;

/// Light where the cargo may land, each tile framed on its own.
///
/// The glass is the range's, because these are places a unit may go. Drop
/// tiles are the transport's neighbors, so no two share an edge and each
/// carries a whole frame.
pub(crate) fn sync_drop_target_highlights(
    mut commands: Commands,
    game_map: Res<GameMap>,
    drop: Res<DropTargets>,
    highlights: Query<Entity, With<DropTargetHighlight>>,
    mut lit: Local<Vec<Pos>>,
) {
    if *lit == drop.tiles {
        return;
    }
    lit.clone_from(&drop.tiles);
    for entity in &highlights {
        commands.entity(entity).try_despawn();
    }
    for tile in &drop.tiles {
        let center = position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, *tile, &game_map);
        commands.spawn((
            DropTargetHighlight,
            Sprite::from_color(MOVE_RANGE_GLASS_COLOR, Vec2::splat(TILE_SIZE)),
            MOVE_RANGE_SPRITE_SIZE,
            Transform::from_translation(center),
        ));
        // Light on all four sides carries over sea, shoal and river; the dark
        // bevel inside the bottom and right carries over grass.
        let edge = DROP_TARGET_EDGE_WIDTH;
        let rim = (TILE_SIZE - edge) * 0.5;
        let bevel = (TILE_SIZE - 1.0) * 0.5 - edge;
        let inner = TILE_SIZE - 2.0 * edge;
        let (light, dark) = (MOVE_RANGE_GLASS_LIGHT_EDGE, MOVE_RANGE_GLASS_DARK_EDGE);
        let (across, down) = (Vec2::new(TILE_SIZE, edge), Vec2::new(edge, TILE_SIZE));
        let bars = [
            (across, Vec2::Y * rim, light),
            (across, Vec2::NEG_Y * rim, light),
            (down, Vec2::NEG_X * rim, light),
            (down, Vec2::X * rim, light),
            (Vec2::new(inner, 1.0), Vec2::NEG_Y * bevel, dark),
            (Vec2::new(1.0, inner), Vec2::X * bevel, dark),
        ];
        for (size, offset, color) in bars {
            commands.spawn((
                DropTargetHighlight,
                Sprite::from_color(color, size),
                Transform::from_translation(center + offset.extend(0.01)),
            ));
        }
    }
}

pub(crate) fn sync_proposed_path_arrows(
    mut commands: Commands,
    game_map: Res<GameMap>,
    proposed: Res<ProposedMovePath>,
    drop: Res<DropTargets>,
    ui_atlas: UiAtlas,
    arrows: Query<Entity, With<ProposedPathArrow>>,
    mut was_hidden: Local<bool>,
) {
    // A drop tile can lie on the route, and the ghost already holds the
    // destination.
    let hidden = !drop.tiles.is_empty();
    if !proposed.is_changed() && *was_hidden == hidden {
        return;
    }
    *was_hidden = hidden;
    for entity in &arrows {
        commands.entity(entity).try_despawn();
    }
    if hidden {
        return;
    }
    for spawn in build_course_arrow_spawns(&proposed.path) {
        let mut sprite = ui_atlas.sprite_for(spawn.kind.sprite_name());
        sprite.color = PROPOSED_PATH_COLOR.into();
        let mut transform = Transform::from_translation(position_to_world_translation(
            &COURSE_ARROW_SPRITE_SIZE,
            spawn.position,
            &game_map,
        ));
        transform.rotation = Quat::from_rotation_z(spawn.rotation_degrees.to_radians());
        commands.spawn((ProposedPathArrow, sprite, transform));
    }
}

pub(crate) fn sync_attack_target_reticle(
    mut commands: Commands,
    game_map: Res<GameMap>,
    proposed: Res<ProposedMovePath>,
    ui_atlas: UiAtlas,
    reticles: Query<Entity, With<AttackTargetReticle>>,
) {
    if !proposed.is_changed() {
        return;
    }
    for entity in &reticles {
        commands.entity(entity).try_despawn();
    }
    let Some(target) = proposed.attack_intent else {
        return;
    };

    commands.spawn((
        AttackTargetReticle,
        ui_atlas.sprite_for("Effects/Target.png"),
        Transform::from_translation(position_to_world_translation(
            &TARGET_RETICLE_SPRITE_SIZE,
            target,
            &game_map,
        )),
    ));
}

/// What the crosshair costs, sent while the crosshair is up.
///
/// The reticle says a shot is available and the red glass says where from; this
/// says what the shot is worth. Without it the only way to read the exchange is
/// to commit the unit to a firing tile first, which is the one step in the
/// decision that cannot be taken back.
pub(crate) fn emit_attack_preview(
    selected: Res<SelectedUnit>,
    proposed: Res<ProposedMovePath>,
    phase: Res<PlayUiPhase>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    sink: Option<Res<EventSink<AttackPreviewChanged>>>,
    mut emitted: ResMut<EmittedAttackPreview>,
) {
    let Some(sink) = sink.as_deref() else {
        return;
    };
    // Reifying the projection is the expensive half of a forecast, so the aim
    // is only priced when the aim moves.
    if !(proposed.is_changed() || selected.is_changed() || phase.is_changed()) {
        return;
    }

    let forecast = aimed_forecast(&selected, &proposed, &phase, &unit_selection);
    let attacker = selected
        .0
        .filter(|_| forecast.is_some())
        .and_then(|selected| unit_badge(selected.entity, &unit_selection));
    if emitted.forecast == forecast && emitted.attacker == attacker {
        return;
    }
    emitted.forecast = forecast.clone();
    emitted.attacker = attacker.clone();
    sink.emit(AttackPreviewChanged { forecast, attacker });
}

/// The exchange the current aim would open, if it is aimed at anything.
///
/// The firing tile is the end of the route already on screen, which is the tile
/// the shot would be taken from. Asking from anywhere else would price an
/// attack the player is not being offered.
fn aimed_forecast(
    selected: &SelectedUnit,
    proposed: &ProposedMovePath,
    phase: &PlayUiPhase,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<AttackForecast> {
    if *phase != PlayUiPhase::UnitSelected {
        return None;
    }
    let target = proposed.attack_intent?;
    let selected = selected.0?;
    let approach = proposed.path.last().copied().unwrap_or(selected.origin);
    let (session, index) = unit_session(selected.entity, unit_selection)?;
    let dimensions = session.state().board.dimensions();
    let from = dimensions.cell_index(approach)?;
    let target_cell = dimensions.cell_index(target)?;
    let estimate = session.legal().estimate(index, from, target_cell)?;
    describe_forecast(estimate, target, unit_selection)
}

fn apply_attack_target_reticle_pose(elapsed_seconds: f32, transform: &mut Transform) {
    let rotation = elapsed_seconds * std::f32::consts::TAU * TARGET_RETICLE_ROTATIONS_PER_SECOND;
    let pulse = (elapsed_seconds * std::f32::consts::TAU * TARGET_RETICLE_PULSES_PER_SECOND).sin();
    transform.rotation = Quat::from_rotation_z(rotation);
    transform.scale = Vec3::splat(1.0 + pulse * TARGET_RETICLE_PULSE_SCALE);
}

pub(crate) fn animate_attack_target_reticle(
    time: Res<Time>,
    mut reticles: Query<&mut Transform, With<AttackTargetReticle>>,
) {
    let elapsed = time.elapsed_secs();
    for mut transform in &mut reticles {
        apply_attack_target_reticle_pose(elapsed, &mut transform);
    }
}

/// Everything a selection draws over the board.
type SelectionMarks = Or<(
    With<MoveRangeHighlight>,
    With<AttackTargetHighlight>,
    With<AttackTargetReticle>,
    With<ProposedPathArrow>,
    With<DestinationGhost>,
    With<DropTargetHighlight>,
    With<DropAimGhost>,
)>;

pub(crate) fn cleanup_play_selection(
    mut commands: Commands,
    mut selection: PlaySelectionState<'_>,
    marks: Query<Entity, SelectionMarks>,
    droppable: Query<Entity, With<CanUnload>>,
) {
    clear_selection_state(&mut selection);
    for entity in &marks {
        commands.entity(entity).try_despawn();
    }
    // A board being read shows that moment, not what may be dropped now.
    for entity in &droppable {
        commands.entity(entity).remove::<CanUnload>();
    }
}

pub(crate) fn initialize_live_semantic_world(world: &mut World) {
    awbrn_bevy::world::initialize_terrain_semantic_world(world);
    let Some(bootstrap) = world.remove_resource::<LiveMatchBootstrap>() else {
        return;
    };

    seed_live_presentation(world, &bootstrap.players, &bootstrap.observation);
    let transition = awvm::semantic::ObservedTransition {
        post: bootstrap.observation,
        events: Vec::new(),
    };
    if let Err(error) = awbrn_bevy::replay::apply_observed_transition(world, &transition) {
        error!("Could not initialize live typed presentation state: {error}");
    }
    crate::features::player_roster::emit_player_roster_updated(world);
}

/// Put the roster, the player registry and the viewpoint of a played board in
/// `world`, from the players and the viewer's first observation.
///
/// The board itself comes from the first transition, which the caller applies.
pub(crate) fn seed_live_presentation(
    world: &mut World,
    players: &[crate::loading::LiveMatchPlayer],
    observation: &awvm::semantic::Observation,
) {
    let (config, funds, unit_costs, power_meters) =
        crate::features::player_roster::player_roster_seed_from_live_match(players, observation);
    world.insert_resource(config);
    world.insert_resource(funds);
    world.insert_resource(unit_costs);
    world.insert_resource(power_meters);

    let mut registry = awbrn_bevy::replay::ReplayPlayerRegistry::default();
    for player in players {
        let Some(faction) = awbrn_types::PlayerFaction::from_id(player.faction_id) else {
            warn!(
                "Ignoring invalid faction {} for live player {}",
                player.faction_id, player.player_id
            );
            continue;
        };
        registry.add_player(player_id_from_js(player.player_id), faction, 0);
    }
    let knowledge = awbrn_bevy::replay::ReplayTerrainKnowledge::from_map_and_registry(
        world.resource::<GameMap>(),
        &registry,
    );
    world.insert_resource(registry);
    world.insert_resource(knowledge);
    world.insert_resource(awbrn_bevy::replay::ReplayState::default());
    world.insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(
        observation.recipient.clone(),
    ));
}

pub(crate) fn apply_pending_live_transition(
    mut commands: Commands,
    mut pending: Option<ResMut<PendingLiveTransitions>>,
    lock: Res<ReplayAdvanceLock>,
    mut committed: ResMut<CommittedCommand>,
    mut returning: ResMut<ReturningTransport>,
) {
    if lock.is_active() {
        return;
    }
    let Some(transition) = pending
        .as_deref_mut()
        .and_then(|pending| pending.0.pop_front())
    else {
        return;
    };
    settle_unload(&mut committed, &mut returning);
    commands.queue(LiveTransitionCommand { transition });
}

/// Hand the transport of an accepted unload back to the player.
///
/// A board that runs its own reducer, such as a move planner, calls this when
/// it shows the result of an order.
pub(crate) fn settle_committed_unload(
    mut committed: ResMut<CommittedCommand>,
    mut returning: ResMut<ReturningTransport>,
) {
    settle_unload(&mut committed, &mut returning);
}

fn settle_unload(committed: &mut CommittedCommand, returning: &mut ReturningTransport) {
    if let Some(snapshot) = committed
        .0
        .take_if(|snapshot| snapshot.kind == CommittedKind::Unload)
    {
        returning.0 = Some(snapshot.unit);
    }
}

/// Send the unload a move was carrying, once the move has landed.
///
/// The engine receives the two commands in its own order. A move a hidden unit
/// stopped short leaves the transport somewhere the drop was never aimed from,
/// so nothing more is sent and the invalidation pass lets it go.
pub(crate) fn send_chained_unload(
    units: Query<(&MapPosition, &UnitId, Has<UnitActive>), With<Unit>>,
    sink: Option<Res<EventSink<UnloadCommandRequested>>>,
    mut committed: ResMut<CommittedCommand>,
    mut selected: ResMut<SelectedUnit>,
) {
    let Some(snapshot) = committed.0.as_mut() else {
        return;
    };
    let CommittedKind::MoveThenUnload { cargo_id, position } = snapshot.kind else {
        return;
    };
    let Ok((map_position, transport_id, is_active)) = units.get(snapshot.unit) else {
        return;
    };
    if is_active || map_position.position() != snapshot.destination {
        return;
    }
    let Some(sink) = sink.as_deref() else {
        committed.0 = None;
        return;
    };
    sink.emit(UnloadCommandRequested {
        transport_id: transport_id.0.get(),
        cargo_id,
        position,
    });
    // The move stands whatever the server says about the drop, so a refusal
    // now hands the transport back where it arrived.
    let destination = snapshot.destination;
    *snapshot = CommittedSnapshot {
        unit: snapshot.unit,
        origin: destination,
        range: HashMap::new(),
        attack_targets: HashMap::new(),
        path: vec![destination],
        destination,
        attack_intent: None,
        kind: CommittedKind::Unload,
    };
    if let Some(selected) = selected.0.as_mut() {
        selected.origin = destination;
    }
}

/// Pick the transport up again after a drop, as if just pressed.
///
/// A ready transport keeps its reach with its remaining Unload beside it, so
/// drop, drive, drop is three presses. A spent one gets its orders back with
/// the next cargo's tiles lit, and one with nothing left to give is let go.
pub(crate) fn return_to_transport(
    lock: Res<ReplayAdvanceLock>,
    mut returning: ResMut<ReturningTransport>,
    mut inspect: MessageWriter<crate::features::input::InspectTile>,
    cursor: BoardCursor<'_>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut selection: PlaySelectionState<'_>,
) {
    let Some(transport) = returning.0 else {
        return;
    };
    // Until the board shows the drop, the cargo is still aboard in the
    // observation and its orders would be offered again.
    let shows_drop = unit_selection
        .observations
        .as_ref()
        .is_some_and(DetectChanges::is_changed);
    if lock.is_active() || !shows_drop {
        return;
    }
    returning.0 = None;
    clear_selection_state(&mut selection);
    let Some(selectable) = unit_selection
        .units
        .get(transport)
        .ok()
        .and_then(|(_, _, position, ..)| selectable_unit_at(position.position(), &unit_selection))
        .filter(|selectable| selectable.entity == transport)
    else {
        return;
    };
    let can_unload = !unit_unloads(&selectable.session, selectable.index).is_empty();
    // A finger's readout still holds the drop tile; the transport is what is
    // in hand again.
    inspect.write(crate::features::input::InspectTile(selectable.origin));
    select_unit(selectable, &unit_selection, &mut selection);
    if can_unload && let Some(selected) = selection.selected.0 {
        propose_in_place(selected, &mut selection);
        selection.drop.returned = true;
    } else {
        // The cursor still rests where the cargo landed. The route follows it
        // once it moves, rather than running onto the cargo.
        selection.proposed_path.hovered = cursor.tile();
    }
}

/// The player picked an order off the destination menu.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitActionChosen {
    pub index: usize,
}

/// The destination menu was dismissed, and how.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitActionDismissed(pub Dismissal);

/// The server refused the command that was sent.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct PendingCommandRejected;

/// The orders last put on offer, so a chosen index means something.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub struct OfferedActions(pub Vec<UnitActionOption>);

/// Everything needed to put the board back the way it was before a command was
/// sent.
///
/// The interface commits optimistically, which is what makes it feel immediate,
/// but a refusal used to leave the player with a generic banner and no unit,
/// range, or route — every part of the decision they had just made, gone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedSnapshot {
    pub unit: Entity,
    pub origin: Pos,
    pub range: HashMap<Pos, u8>,
    pub attack_targets: HashMap<Pos, Vec<Pos>>,
    pub path: Vec<Pos>,
    pub destination: Pos,
    pub attack_intent: Option<Pos>,
    pub kind: CommittedKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommittedKind {
    Delete,
    Move,
    Unload,
    /// A move ending in Wait, with an unload to send once it has landed.
    MoveThenUnload {
        cargo_id: u32,
        position: Pos,
    },
}

#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub struct CommittedCommand(pub Option<CommittedSnapshot>);

/// Where a menu about this tile belongs on the canvas.
///
/// Rounded to whole pixels, because that is the resolution a menu is placed at
/// and it keeps the event comparable.
fn screen_anchor(projection: &BoardProjection<'_>, tile: Pos) -> Option<ScreenPoint> {
    projection.tile_viewport(tile).map(|viewport| ScreenPoint {
        x: viewport.x.round() as i32,
        y: viewport.y.round() as i32,
    })
}

fn close_unit_actions(sink: Option<&EventSink<UnitActionsChanged>>) {
    if let Some(sink) = sink {
        sink.emit(UnitActionsChanged {
            destination: None,
            options: Vec::new(),
            preselected: None,
            attacker: None,
            anchor: None,
            opens_with_caret: true,
            armed: None,
            aim: None,
        });
    }
}

/// Ask AWVM what this unit may do where it is going, and offer exactly that.
///
/// Nothing here decides whether an order is legal. The reducer answers against
/// the recipient's own observation, and this only names and orders what came
/// back.
pub(crate) fn emit_unit_actions(
    pending: Res<PendingMoveDestination>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut actions: UnitActionParams<'_>,
    mut confirmation: ResMut<PendingAttackConfirmation>,
    mut chosen: MessageWriter<UnitActionChosen>,
    mut offered: ResMut<OfferedActions>,
    mut drop: ResMut<DropTargets>,
) {
    if !pending.is_changed() {
        return;
    }
    // The answer belongs to the proposal that arrived with it. Taking it here
    // rather than on the way out means a proposal that turns out to have no
    // attack on it cannot fire the next one.
    let confirmed_target = confirmation.0.take();
    drop.forget_menu();
    actions.emitted.0 = None;

    let Some(pending) = pending.0.as_ref() else {
        offered.0.clear();
        close_unit_actions(actions.sink.as_deref());
        return;
    };
    let (Some(observations), Some(viewpoint), Some(sink)) = (
        actions.observations.as_deref(),
        actions.viewpoint.as_deref(),
        actions.sink.as_deref(),
    ) else {
        return;
    };
    let awbrn_bevy::replay::ReplayViewpoint::Player(player) = viewpoint else {
        close_unit_actions(Some(sink));
        return;
    };
    let (Some(observation), Ok(unit_id)) = (
        observations.for_player(player),
        unit_selection.unit_ids.get(pending.unit),
    ) else {
        close_unit_actions(Some(sink));
        return;
    };
    let semantic_unit_id = unit_id.0;
    // One session answers the whole menu: what may be done here, what may be
    // put down, whether the unit may go, and what each strike would do.
    let Ok(mut session) = awvm::session::Session::from_observation(observation) else {
        close_unit_actions(Some(sink));
        return;
    };
    let destination = pending.destination;
    let dimensions = session.state().board.dimensions();
    let (Some(seat), Some(cell)) = (
        session.index_of(semantic_unit_id),
        dimensions.cell_index(destination),
    ) else {
        close_unit_actions(Some(sink));
        return;
    };
    let legal = session.legal();
    let is_in_place = pending.destination == pending.origin;
    let mut unloads = Vec::new();
    if is_in_place {
        legal.unloads(seat, &mut unloads);
    }
    let carries_cargo = unit_selection
        .units
        .get(pending.unit)
        .is_ok_and(|(.., has_cargo)| has_cargo);
    let can_delete = is_in_place && legal.can_delete(seat);
    let mut orders = Vec::new();
    legal.orders_at(seat, cell, &mut orders);
    // One forecast for every attack row. A forecast the session could not
    // compute is left empty rather than guessed at, and the row falls back to
    // naming its target alone.
    let attacks: Vec<_> = orders
        .iter()
        .filter_map(|order| match order.kind() {
            awvm::session::OrderKind::Attack(target) => Some(target),
            _ => None,
        })
        .map(|target| (target, legal.estimate(seat, cell, target)))
        .collect();
    if !is_in_place && carries_cargo {
        // Where cargo may land after a move is asked of the board the move
        // would leave. Nothing is sent: the copy is this menu's alone.
        let moved = session.apply_command(
            awvm::transition::Command::MoveWait {
                player: observation.recipient.clone(),
                unit: semantic_unit_id,
                path: pending.path.clone(),
            },
            &mut awvm::random::RandomTape::new(&[]),
            &mut (),
        );
        if moved.is_ok() {
            session.legal().unloads(seat, &mut unloads);
        }
    }
    let cargo_rows = unload_options(&session, &unloads, pending.unit, &unit_selection);
    let mut options = build_options(
        &orders,
        &dimensions,
        cargo_rows,
        can_delete,
        pending,
        &unit_selection,
        &attacks,
    );
    let attack_intent = pending.attack_intent.filter(|target| {
        options.iter().any(|option| {
            matches!(
                option.action,
                UnitOrder::Move {
                    action: PostMoveAction::Attack { target: at }
                } if at == *target
            )
        })
    });
    if let Some(target) = attack_intent {
        // Selecting a unit on the board is a complete target choice. Other
        // attacks from the same firing tile must not ask the player to choose
        // the target a second time.
        options.retain(|option| {
            matches!(
                option.action,
                UnitOrder::Move {
                    action: PostMoveAction::Attack { target: at }
                } if at == target
            )
        });
    }
    if options.is_empty() {
        offered.0.clear();
        close_unit_actions(Some(sink));
        return;
    }

    let preselected = attack_intent
        .and_then(|target| {
            options.iter().position(|option| {
                matches!(
                    option.action,
                    UnitOrder::Move {
                        action: PostMoveAction::Attack { target: at }
                    } if at == target
                )
            })
        })
        // A lone cargo's tiles are lit as the orders open, so the caret opens
        // on its row: the caret means one thing.
        .or_else(|| lone_unload_row(&options).filter(|_| !drop.returned));

    // A target picked on the board is a whole order: which unit, from where,
    // at what. The menu would have exactly one row on it, already answered, so
    // the order goes instead of the menu. `handle_unit_action_chosen` runs
    // earlier in the frame, so it reads this on the next one, and presentation
    // is never told about a menu it would have to close again.
    if let (Some(target), Some(index)) = (confirmed_target, preselected)
        && attack_intent == Some(target)
    {
        offered.0 = options;
        chosen.write(UnitActionChosen { index });
        return;
    }

    offered.0 = options.clone();
    let menu = UnitActionsChanged {
        destination: Some(pending.destination),
        options,
        preselected,
        attacker: unit_badge(pending.unit, &unit_selection),
        anchor: screen_anchor(&actions.projection, pending.destination),
        opens_with_caret: !drop.returned,
        armed: None,
        aim: None,
    };
    sink.emit(menu.clone());
    actions.emitted.0 = Some(menu);
}

/// One Unload row per cargo, each carrying every tile it may land on.
///
/// Cargo that would draw the same on the board, the same kind with the same
/// health, fuel and ammo, shares a row: which of the two lands is not a choice
/// the player can see, so it is not one they are asked to make.
fn unload_options(
    session: &awvm::session::Session,
    unloads: &[awvm::session::Unload],
    transport: Entity,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Vec<UnitActionOption> {
    let dimensions = session.state().board.dimensions();
    let faction_code = unit_selection
        .units
        .get(transport)
        .map(|(_, faction, ..)| faction.0.country_code().to_string())
        .unwrap_or_default();
    let mut rows: Vec<(awvm::semantic::Unit, UnitActionOption)> = Vec::new();
    for unload in unloads {
        let Some(tile) = dimensions.position_of(unload.destination) else {
            continue;
        };
        let Some(cargo) = session.state().units.get(unload.cargo) else {
            continue;
        };
        let looks_the_same = |seen: &awvm::semantic::Unit| {
            seen.id == cargo.id
                || (seen.kind, seen.hp, seen.fuel, seen.ammo)
                    == (cargo.kind, cargo.hp, cargo.fuel, cargo.ammo)
        };
        if let Some((seen, row)) = rows.iter_mut().find(|(seen, _)| looks_the_same(seen)) {
            if seen.id == cargo.id
                && let UnitOrder::Unload { tiles, .. } = &mut row.action
            {
                tiles.push(tile);
            }
            continue;
        }
        let profile = awvm::ruleset::profile(cargo.kind);
        rows.push((
            *cargo,
            UnitActionOption {
                name: format!("Unload {}", cargo.kind.name()),
                action: UnitOrder::Unload {
                    cargo_id: cargo.id.get(),
                    tiles: vec![tile],
                },
                forecast: None,
                cargo: Some(CargoBadge {
                    unit: cargo.kind,
                    name: cargo.kind.name().to_string(),
                    faction_code: faction_code.clone(),
                    health: Some(awbrn_types::ExactHp::new(cargo.hp).visual().get()),
                    low_fuel: crate::projection::is_low(cargo.fuel, profile.max_fuel),
                    low_ammo: crate::projection::is_low(cargo.ammo, profile.max_ammo),
                }),
            },
        ));
    }
    rows.into_iter().map(|(_, row)| row).collect()
}

/// Name the available orders, in the order the source game lists them.
///
/// An attack carries what it would cost, so a player choosing between two of
/// them is choosing between two brackets rather than two coordinates. The
/// numbers come from AWVM in one call for the whole menu: reifying the
/// observation is the expensive half of the question and asking per row would
/// pay it once a row.
/// The menu rows for one destination, in the order a player reads them.
///
/// The orders arrive as the session names them, by the tile a target stands
/// on, and the menu renames them the way the interface reads. Nothing here
/// decides what is legal. The reducer decided that once.
fn build_options(
    orders: &[awvm::session::Order],
    dimensions: &awvm::semantic::Dimensions,
    unloads: Vec<UnitActionOption>,
    can_delete: bool,
    pending: &PendingMoveDestinationSelection,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    attacks: &[(awvm::semantic::CellIdx, Option<awvm::session::Estimate>)],
) -> Vec<UnitActionOption> {
    use awvm::session::OrderKind;

    let mut options = Vec::new();
    let offers = |wanted: OrderKind| orders.iter().any(|order| order.kind() == wanted);
    let targets = |pick: fn(OrderKind) -> Option<awvm::semantic::CellIdx>| {
        orders
            .iter()
            .filter_map(|order| pick(order.kind()))
            .filter_map(|cell| dimensions.position_of(cell))
            .collect::<Vec<_>>()
    };
    let repairs = targets(|kind| match kind {
        OrderKind::Repair(cell) => Some(cell),
        _ => None,
    });
    let launches = targets(|kind| match kind {
        OrderKind::Launch(cell) => Some(cell),
        _ => None,
    });

    for (target, forecast) in attacks {
        let Some(position) = dimensions.position_of(*target) else {
            continue;
        };
        options.push(UnitActionOption {
            name: "Fire".to_string(),
            action: UnitOrder::Move {
                action: PostMoveAction::Attack { target: position },
            },
            forecast: forecast
                .clone()
                .and_then(|forecast| describe_forecast(forecast, position, unit_selection)),
            cargo: None,
        });
    }
    if offers(OrderKind::Capture) {
        options.push(UnitActionOption::plain(
            "Capture",
            UnitOrder::Move {
                action: PostMoveAction::Capture,
            },
        ));
    }
    if offers(OrderKind::Supply) {
        options.push(UnitActionOption::plain(
            "Supply",
            UnitOrder::Move {
                action: PostMoveAction::Supply,
            },
        ));
    }
    for target in &repairs {
        let target = *target;
        if let Some(target_id) = unit_id_at_position(target, unit_selection) {
            options.push(UnitActionOption::plain(
                "Repair",
                UnitOrder::Move {
                    action: PostMoveAction::Repair {
                        target_id: u64::from(target_id),
                    },
                },
            ));
        }
    }
    // Join and Load name the unit already standing there, which is friendly by
    // definition and therefore has a real id in the projection.
    if let Some(occupant) = unit_id_at_position(pending.destination, unit_selection) {
        if offers(OrderKind::Join) {
            options.push(UnitActionOption::plain(
                "Join",
                UnitOrder::Move {
                    action: PostMoveAction::Join {
                        target_id: u64::from(occupant),
                    },
                },
            ));
        }
        if offers(OrderKind::Load) {
            options.push(UnitActionOption::plain(
                "Load",
                UnitOrder::Move {
                    action: PostMoveAction::Load {
                        transport_id: u64::from(occupant),
                    },
                },
            ));
        }
    }
    if offers(OrderKind::Hide) {
        options.push(UnitActionOption::plain(
            "Dive",
            UnitOrder::Move {
                action: PostMoveAction::Hide,
            },
        ));
    }
    if offers(OrderKind::Reveal) {
        options.push(UnitActionOption::plain(
            "Surface",
            UnitOrder::Move {
                action: PostMoveAction::Unhide,
            },
        ));
    }
    options.extend(unloads);
    for target in &launches {
        options.push(UnitActionOption::plain(
            "Launch",
            UnitOrder::Move {
                action: PostMoveAction::Launch { target: *target },
            },
        ));
    }
    if offers(OrderKind::Explode) {
        options.push(UnitActionOption::plain(
            "Explode",
            UnitOrder::Move {
                action: PostMoveAction::Explode,
            },
        ));
    }
    if offers(OrderKind::Wait) {
        options.push(UnitActionOption::plain(
            "Wait",
            UnitOrder::Move {
                action: PostMoveAction::Wait,
            },
        ));
    }
    if can_delete {
        options.push(UnitActionOption::plain("Delete", UnitOrder::Delete));
    }

    options
}

/// Put a name and a sprite on what the numbers are about.
///
/// The bracket itself is AWVM's; everything added here is identity, read off
/// the board the player is looking at. A target with neither a unit nor a
/// destructible tile standing on it is a target this client cannot name, and an
/// unnamed forecast is worse than none.
fn describe_forecast(
    estimate: awvm::session::Estimate,
    position: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<AttackForecast> {
    let target = forecast_target(position, unit_selection)?;
    let awvm::session::Estimate {
        forecast,
        assumes_full_health,
    } = estimate;
    Some(AttackForecast {
        target,
        damage: DamageBracket {
            low: forecast.attack.low,
            high: forecast.attack.high,
        },
        counter: forecast.counter.map(|range| DamageBracket {
            low: range.low,
            high: range.high,
        }),
        counter_first: forecast.counter_first,
        // Raw damage is compared against the health it would land on, which is
        // the one place the uncapped figure has to be read as a capped one.
        destroys: forecast.attack.low >= u16::from(forecast.target_hp),
        may_destroy: forecast.attack.low < u16::from(forecast.target_hp)
            && forecast.attack.high >= u16::from(forecast.target_hp),
        assumes_full_health,
    })
}

/// How one unit is drawn and named beside a number.
fn unit_badge(
    entity: Entity,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<UnitBadge> {
    let (unit, faction, _, _, _, _, _) = unit_selection.units.get(entity).ok()?;
    Some(UnitBadge {
        unit: unit.0,
        name: unit.0.name().to_string(),
        faction_code: faction.0.country_code().to_string(),
        health: unit_selection
            .graphical_hp
            .get(entity)
            .ok()
            .and_then(|hp| hp.visible())
            .map(awbrn_types::VisualHp::get),
    })
}

/// Who or what is standing on the targeted tile.
fn forecast_target(
    position: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<ForecastTarget> {
    if let Ok(Some(entity)) = unit_selection.board_index.unit_entity(position)
        && let Some(badge) = unit_badge(entity, unit_selection)
    {
        return Some(ForecastTarget::Unit {
            unit: badge.unit,
            name: badge.name,
            faction_code: badge.faction_code,
            health: badge.health,
        });
    }
    let terrain = unit_selection.game_map.terrain_at(position)?;
    Some(ForecastTarget::Tile {
        name: terrain.as_terrain().type_name().to_string(),
    })
}

fn unit_id_at_position(
    position: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<u32> {
    let Ok(Some(entity)) = unit_selection.board_index.unit_entity(position) else {
        return None;
    };
    unit_selection
        .unit_ids
        .get(entity)
        .ok()
        .map(|id| id.0.get())
}

/// Send the chosen order, and remember enough to undo the sending.
pub(crate) fn handle_unit_action_chosen(
    mut chosen: MessageReader<UnitActionChosen>,
    offered: Res<OfferedActions>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut actions: UnitActionParams<'_>,
    mut command_sinks: UnitCommandSinks<'_>,
    mut cursor: ResMut<KeyboardCursor>,
    mut selection: PlaySelectionState<'_>,
) {
    let Some(UnitActionChosen { index }) = chosen.read().last().copied() else {
        return;
    };
    let (Some(option), Some(pending)) = (
        offered.0.get(index),
        selection.pending_destination.0.clone(),
    ) else {
        return;
    };
    let Ok(unit_id) = unit_selection.unit_ids.get(pending.unit) else {
        return;
    };

    // An Unload row names the cargo, and the board names the tile. The first
    // press arms the row, and with nothing aimed a second has nothing to send.
    if matches!(option.action, UnitOrder::Unload { .. })
        && (selection.drop.armed != Some(index) || selection.drop.aim.is_none())
    {
        if selection.drop.armed != Some(index) {
            selection.drop.armed = Some(index);
            selection.drop.aim = None;
            // The keyboard picks the tile up from the transport, whose
            // neighbors are where the cargo may land.
            cursor.set_if_neq(KeyboardCursor(Some(pending.destination)));
        }
        return;
    }

    let unit_id = unit_id.0.get();
    let kind = match &option.action {
        UnitOrder::Delete => command_sinks.delete_unit_command.as_deref().map(|sink| {
            sink.emit(DeleteUnitCommandRequested { unit_id });
            CommittedKind::Delete
        }),
        UnitOrder::Move { action } => command_sinks.move_command.as_deref().map(|sink| {
            sink.emit(MoveCommandRequested {
                unit_id,
                path: pending.path.clone(),
                action: action.clone(),
            });
            CommittedKind::Move
        }),
        UnitOrder::Unload { cargo_id, .. } => {
            let position = selection
                .drop
                .aim
                .expect("an unaimed unload was armed above");
            if pending.destination == pending.origin {
                command_sinks.unload_command.as_deref().map(|sink| {
                    sink.emit(UnloadCommandRequested {
                        transport_id: unit_id,
                        cargo_id: *cargo_id,
                        position,
                    });
                    CommittedKind::Unload
                })
            } else {
                // Nothing was sent while the drop was being aimed. The move
                // goes now, and the unload once it has landed.
                command_sinks.move_command.as_deref().map(|sink| {
                    sink.emit(MoveCommandRequested {
                        unit_id,
                        path: pending.path.clone(),
                        action: PostMoveAction::Wait,
                    });
                    CommittedKind::MoveThenUnload {
                        cargo_id: *cargo_id,
                        position,
                    }
                })
            }
        }
    };
    let Some(kind) = kind else {
        return;
    };
    command_sinks.committed.0 = Some(CommittedSnapshot {
        unit: pending.unit,
        origin: pending.origin,
        range: selection.move_range.tiles.clone(),
        attack_targets: selection.attack_targets.approaches.clone(),
        path: pending.path.clone(),
        destination: pending.destination,
        attack_intent: pending.attack_intent,
        kind,
    });

    // The order is on its way. The board stops offering anything until the
    // server has spoken, but the unit stays selected so the ordinary
    // invalidation pass can retire the selection once it actually moves.
    close_unit_actions(actions.sink.as_deref());
    actions.emitted.0 = None;
    *selection.drop = DropTargets::default();
    selection.pending_destination.0 = None;
    selection.move_range.tiles.clear();
    selection.attack_targets.approaches.clear();
    selection.proposed_path.path.clear();
    selection.proposed_path.drawn_path.clear();
    selection.proposed_path.hovered = None;
    selection.proposed_path.attack_intent = None;
    *selection.phase = PlayUiPhase::AwaitingServer;
}

/// Put the board back after a refusal, at the origin with the route intact.
pub(crate) fn handle_pending_command_rejected(
    mut rejected: MessageReader<PendingCommandRejected>,
    mut committed: ResMut<CommittedCommand>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut selection: PlaySelectionState<'_>,
) {
    if rejected.read().last().is_none() {
        return;
    }
    let Some(snapshot) = committed.0.take() else {
        return;
    };
    if snapshot.kind == CommittedKind::Unload {
        // A drop chained to a move is refused after the move stood, so the
        // transport is picked up again from the board as it now is.
        clear_selection_state(&mut selection);
        if let Some(selectable) = selectable_unit_at(snapshot.origin, &unit_selection)
            .filter(|selectable| selectable.entity == snapshot.unit)
        {
            pick_up(selectable, &unit_selection, &mut selection);
        }
        return;
    }

    selection.selected.0 = Some(SelectedUnitSelection {
        entity: snapshot.unit,
        origin: snapshot.origin,
    });
    selection.move_range.tiles = snapshot.range;
    selection.attack_targets.approaches = snapshot.attack_targets;
    selection.proposed_path.path = snapshot.path;
    selection.proposed_path.drawn_path.clear();
    selection.proposed_path.hovered = None;
    selection.proposed_path.attack_intent = snapshot.attack_intent;
    selection.pending_destination.0 = None;
    *selection.phase = PlayUiPhase::UnitSelected;
}

/// A dismissal steps back one stage, or closes the orders; it never drops the
/// unit.
pub(crate) fn handle_unit_action_dismissed(
    mut dismissed: MessageReader<UnitActionDismissed>,
    cursor: BoardCursor<'_>,
    mut selection: PlaySelectionState<'_>,
) {
    let Some(UnitActionDismissed(how)) = dismissed.read().last().copied() else {
        return;
    };
    match how {
        // A press on a lit drop tile is the aim arriving, not a change of mind.
        Dismissal::PressOutside
            if cursor
                .tile()
                .is_some_and(|tile| selection.drop.tiles.contains(&tile)) => {}
        Dismissal::Back | Dismissal::PressOutside if selection.drop.armed.is_some() => {
            selection.drop.disarm();
        }
        _ => return_to_unit_selected(&mut selection),
    }
}

/// The menu's caret moved onto an order, or off every order.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitActionHighlighted {
    pub index: Option<usize>,
}

/// A caret on an Unload row lights where that cargo may land.
pub(crate) fn handle_unit_action_highlighted(
    mut highlighted: MessageReader<UnitActionHighlighted>,
    mut drop: ResMut<DropTargets>,
) {
    let Some(UnitActionHighlighted { index }) = highlighted.read().last().copied() else {
        return;
    };
    if drop.caret != index {
        drop.caret = index;
    }
}

/// Tell the page when the armed cargo or its aim changes.
///
/// The orders themselves are unchanged, so the menu last sent is sent again
/// with the new aim rather than asking the rules a second time.
pub(crate) fn emit_drop_state(
    drop: Res<DropTargets>,
    game_map: Res<GameMap>,
    sink: Option<Res<EventSink<UnitActionsChanged>>>,
    mut emitted: ResMut<EmittedUnitActions>,
) {
    if !drop.is_changed() {
        return;
    }
    let (Some(sink), Some(menu)) = (sink.as_deref(), emitted.0.as_mut()) else {
        return;
    };
    let aim = drop.aim.and_then(|tile| {
        let terrain = game_map.terrain_at(tile)?;
        Some(DropAim {
            row: drop.row?,
            x: tile.x,
            y: tile.y,
            terrain_name: terrain.as_terrain().type_name().to_string(),
            defense_stars: terrain.defense_stars(),
        })
    });
    if menu.armed == drop.armed && menu.aim == aim {
        return;
    }
    menu.armed = drop.armed;
    menu.aim = aim;
    sink.emit(menu.clone());
}

/// Draw the unit where it would end up, faintly, while the menu is open.
///
/// `DestinationSelected` used to look almost exactly like `UnitSelected`, which
/// is what made an accidental commit so cheap to make and so expensive to
/// discover.
pub(crate) fn sync_destination_ghost(
    mut commands: Commands,
    game_map: Res<GameMap>,
    pending: Res<PendingMoveDestination>,
    sprites: Query<(&Sprite, &SpriteSize)>,
    ghosts: Query<Entity, With<DestinationGhost>>,
) {
    if !pending.is_changed() {
        return;
    }
    for entity in &ghosts {
        commands.entity(entity).try_despawn();
    }
    let Some(pending) = pending.0.as_ref() else {
        return;
    };
    if pending.destination == pending.origin {
        return;
    }
    let Ok((sprite, sprite_size)) = sprites.get(pending.unit) else {
        return;
    };

    // The alignment offset that centers a sprite in its cell depends on the
    // sprite's own dimensions, and a unit is 23x24 rather than a 16x16 tile.
    // Taking the size from the unit being depicted is what keeps the ghost on
    // the grid; a constant here drifts the moment any sprite is not tile-sized.
    let ghost_size = SpriteSize {
        z_index: DESTINATION_GHOST_Z,
        ..*sprite_size
    };
    let mut ghost = sprite.clone();
    ghost.color = ghost.color.with_alpha(GHOST_ALPHA);
    commands.spawn((
        DestinationGhost,
        ghost,
        Transform::from_translation(position_to_world_translation(
            &ghost_size,
            pending.destination,
            &game_map,
        )),
    ));
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct DropAimGhost;

/// Draw the cargo where it would land, with its health and the tile cursor.
///
/// The move preview's ghost, drawn more solid and wearing its digit at full
/// strength, so the aim reads over water.
pub(crate) fn sync_drop_aim_ghost(
    mut commands: Commands,
    game_map: Res<GameMap>,
    drop: Res<DropTargets>,
    offered: Res<OfferedActions>,
    ui_atlas: UiAtlas,
    cargo: Query<(&UnitId, &Sprite, &SpriteSize, Option<&GraphicalHp>), With<CarriedBy>>,
    ghosts: Query<Entity, With<DropAimGhost>>,
) {
    if !drop.is_changed() && !offered.is_changed() {
        return;
    }
    let aimed = drop.aim.zip(drop.row).and_then(|(aim, row)| {
        match offered.0.get(row).map(|option| &option.action) {
            Some(UnitOrder::Unload { cargo_id, .. }) => Some((aim, *cargo_id)),
            _ => None,
        }
    });
    for entity in &ghosts {
        commands.entity(entity).try_despawn();
    }
    let Some((aim, cargo_id)) = aimed else {
        return;
    };
    let Some((_, sprite, sprite_size, hp)) = cargo.iter().find(|(id, ..)| id.0.get() == cargo_id)
    else {
        return;
    };

    let ghost_size = SpriteSize {
        z_index: DESTINATION_GHOST_Z,
        ..*sprite_size
    };
    let mut ghost = sprite.clone();
    ghost.color = Rgba::WHITE.with_alpha(DROP_GHOST_ALPHA).into();
    let mut entity = commands.spawn((
        DropAimGhost,
        ghost,
        Transform::from_translation(position_to_world_translation(&ghost_size, aim, &game_map)),
    ));
    if let Some(digit) = hp
        .copied()
        .and_then(|hp| unit_overlay_spec(UnitOverlay::Health(hp)))
    {
        entity.with_child((
            ui_atlas.sprite_for(&digit.sprite_name),
            Transform::from_translation(Vec3::new(digit.offset.x, -digit.offset.y, 1.0)),
        ));
    }
    commands.spawn((
        DropAimGhost,
        ui_atlas.sprite_for("Effects/TileCursor.png"),
        Transform::from_translation(position_to_world_translation(
            &TILE_CORE_SPRITE_SIZE,
            aim,
            &game_map,
        )),
    ));
}

type DroppableQueryItem<'a> = (
    Entity,
    &'a UnitId,
    Has<HasCargo>,
    Has<UnitActive>,
    Has<CanUnload>,
);

/// Mark the moving army's spent transports whose cargo can still land.
///
/// Asked of AWVM once per observation, so the mark follows every command: a
/// drop, a unit moving onto the last open tile, the turn passing.
pub(crate) fn mark_droppable_transports(
    mut commands: Commands,
    observations: Option<Res<awbrn_bevy::replay::RecipientObservations>>,
    viewpoint: Option<Res<awbrn_bevy::replay::ReplayViewpoint>>,
    units: Query<DroppableQueryItem<'_>, With<Unit>>,
) {
    let observations_changed = observations.as_ref().is_some_and(DetectChanges::is_changed);
    let viewpoint_changed = viewpoint.as_ref().is_some_and(DetectChanges::is_changed);
    if !observations_changed && !viewpoint_changed {
        return;
    }
    let session = match (observations.as_deref(), viewpoint.as_deref()) {
        (Some(observations), Some(awbrn_bevy::replay::ReplayViewpoint::Player(player))) => {
            observations
                .for_player(player)
                .and_then(|observation| awvm::session::Session::from_observation(observation).ok())
        }
        _ => None,
    };
    let mut unloads = Vec::new();
    for (entity, id, has_cargo, is_active, is_marked) in &units {
        let can_unload = has_cargo
            && !is_active
            && session.as_ref().is_some_and(|session| {
                session.index_of(id.0).is_some_and(|index| {
                    unloads.clear();
                    session.legal().unloads(index, &mut unloads);
                    !unloads.is_empty()
                })
            });
        if can_unload && !is_marked {
            commands.entity(entity).insert(CanUnload);
        } else if !can_unload && is_marked {
            commands.entity(entity).remove::<CanUnload>();
        }
    }
}

#[derive(Debug)]
pub struct PlayPlugin;

impl Plugin for PlayPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<SelectedUnit>()
            .init_resource::<MoveRange>()
            .init_resource::<SelectedMoveField>()
            .init_resource::<AttackTargets>()
            .init_resource::<PendingMoveDestination>()
            .init_resource::<PendingAttackConfirmation>()
            .init_resource::<EmittedAttackPreview>()
            .init_resource::<ProposedMovePath>()
            .init_resource::<PlayUiPhase>()
            .init_resource::<BuildableSites>()
            .init_resource::<EmittedTurnReadiness>()
            .init_resource::<OfferedActions>()
            .init_resource::<DropTargets>()
            .init_resource::<EmittedUnitActions>()
            .init_resource::<ReturningTransport>()
            .init_resource::<CommittedCommand>()
            .init_resource::<ReplayAdvanceLock>()
            .init_resource::<review::BoardReview>()
            .init_resource::<review::PendingReviewTransition>()
            .add_message::<review::BoardReviewEntered>()
            .add_message::<review::BoardReviewExited>()
            .add_message::<UnitActionChosen>()
            .add_message::<crate::features::input::InspectTile>()
            .add_message::<UnitActionDismissed>()
            .add_message::<UnitActionHighlighted>()
            .add_message::<PendingCommandRejected>()
            // Whether the board is being read or played is settled before
            // anything reads the board, so no frame is half of each. The
            // selection goes on the frame the reading starts, cleared by the
            // play systems' own cleanup before those systems stop running: a
            // unit left lit up would be lit up on a board it is no longer on.
            .add_systems(
                Update,
                (
                    review::handle_board_review_entered,
                    review::handle_board_review_exited,
                    cleanup_play_selection.run_if(review::board_review_started),
                )
                    .chain()
                    .before(PointerSet::Claim)
                    .run_if(in_state(GameMode::Game).and_then(in_state(AppState::InGame))),
            )
            .add_systems(
                Update,
                review::apply_pending_review_transition
                    .in_set(PointerSet::Consume)
                    .run_if(
                        in_state(GameMode::Game)
                            .and_then(in_state(AppState::InGame))
                            .and_then(review::board_is_under_review),
                    ),
            )
            // A drag is claimed before anything can act on it, so the camera
            // never pans a unit and a unit never rides a pan.
            .add_systems(
                Update,
                claim_unit_drag.in_set(PointerSet::Claim).run_if(
                    in_state(GameMode::Game)
                        .and_then(in_state(AppState::InGame))
                        .and_then(not(review::board_is_under_review)),
                ),
            )
            .add_systems(
                Update,
                (
                    (handle_unit_action_dismissed, handle_unit_action_highlighted),
                    // What can still be built is settled before a key can walk
                    // to it and before the board can light it.
                    (refresh_buildable_sites, mark_droppable_transports),
                    // The cursor moves before the route follows it, so a key
                    // press draws its step in the frame it was pressed in.
                    keyboard::handle_play_keyboard,
                    keyboard::follow_keyboard_cursor.run_if(crate::core::view::viewport_has_area),
                    (update_proposed_move_path, aim_drop_at_cursor),
                    handle_play_pointer_gestures,
                    handle_unit_action_chosen,
                    handle_pending_command_rejected,
                    clear_selection_on_escape,
                    // A move carrying an unload is finished before the pass
                    // that retires a moved unit's selection reads it.
                    send_chained_unload,
                    clear_invalid_selection,
                    return_to_transport,
                    emit_unit_actions.after(crate::features::camera::CameraSet),
                    (relight_drop_targets, (emit_drop_state, frame_drop_targets)).chain(),
                    emit_attack_preview,
                    (
                        sync_move_range_highlights,
                        sync_buildable_site_highlight,
                        sync_attack_target_highlights,
                        sync_drop_target_highlights,
                    ),
                    (
                        sync_destination_ghost,
                        sync_drop_aim_ghost
                            .run_if(resource_exists::<crate::render::UiAtlasResource>),
                    ),
                    sync_proposed_path_arrows
                        .run_if(resource_exists::<crate::render::UiAtlasResource>),
                    (
                        sync_attack_target_reticle
                            .run_if(resource_exists::<crate::render::UiAtlasResource>),
                        animate_attack_target_reticle.run_if(resource_exists::<Time>),
                    )
                        .chain(),
                    (emit_turn_readiness, apply_pending_live_transition).chain(),
                )
                    .chain()
                    .in_set(PointerSet::Consume)
                    // A board under review is a board the match has moved on
                    // from. Nothing may be selected on it, and the live match
                    // waits at the edge rather than landing on top of it.
                    .run_if(
                        in_state(GameMode::Game)
                            .and_then(in_state(AppState::InGame))
                            .and_then(not(review::board_is_under_review)),
                    ),
            )
            .add_systems(OnExit(GameMode::Game), cleanup_play_selection);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::event_bus::EndTurnRequested;
    use crate::loading::LiveMatchPlayer;
    use crate::modes::replay::presentation::{DeferredTransitions, ReplayFollowupCommand};
    use crate::render::animation::UnitPathAnimation;
    use awbrn_bevy::GameWorldPlugin;
    use awbrn_bevy::world::StrongIdMap;
    use awbrn_bevy::world::initialize_terrain_semantic_world;
    use awbrn_map::Dimensions;
    use awbrn_map::{AwbwMap, AwbwMapData};
    use awbrn_types::{GraphicalTerrain, PlayerFaction};
    use awbw_replay::ReplayParser;
    use awvm::semantic::{AwbwVisibility, PlayerId, State, observe};
    use awvm_awbw::RecordedAdapter;
    use bevy::ecs::system::RunSystemOnce;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    #[derive(Resource, Default)]
    struct TestNextUnitId(u32);

    #[derive(Resource)]
    struct TestObservationSync;

    /// Whether the match the test observation describes has fog.
    ///
    /// Off by default, because most of what these tests exercise has nothing
    /// to do with sight. The tests that do read a unit's sight turn it on,
    /// which is also the only condition under which the board paints it.
    #[derive(Resource, Default)]
    struct TestFog(bool);

    fn set_fog(app: &mut App) {
        app.insert_resource(TestFog(true));
    }

    fn play_test_app() -> App {
        test_app(GameMode::Game)
    }

    /// A board being stepped through rather than played.
    ///
    /// The play mode's own systems all stand down here, which is the point:
    /// what is left is the board, the tap, and the reading.
    fn replay_test_app() -> App {
        test_app(GameMode::Replay)
    }

    fn test_app(mode: GameMode) -> App {
        let mut app = App::new();
        app.add_plugins(bevy::state::app::StatesPlugin);
        app.insert_state(AppState::InGame);
        app.insert_state(mode);
        app.add_message::<PointerGesture>();
        app.add_message::<crate::features::input::TileClicked>();
        app.add_message::<crate::features::input::InspectTile>();
        app.add_message::<ReturnToTouchFloor>();
        app.init_resource::<BoardIndex>();
        app.init_resource::<GameMap>();
        app.init_resource::<FriendlyFactions>();
        app.init_resource::<StrongIdMap<UnitId>>();
        app.init_resource::<ButtonInput<KeyCode>>();
        app.init_resource::<crate::features::input::KeyboardCursor>();
        app.add_message::<bevy::input::keyboard::KeyboardInput>();
        app.init_resource::<DragOwner>();
        app.init_resource::<PointerIsCoarse>();
        app.init_resource::<TestNextUnitId>();
        app.init_resource::<TestFog>();
        app.insert_resource(TestObservationSync);
        app.init_resource::<crate::core::view::Viewport>();
        app.init_resource::<crate::core::view::ViewTransform>();
        app.init_resource::<crate::core::view::PointerPosition>();
        app.add_message::<FocusBoardOn>();
        app.add_plugins((PlayPlugin, inspect::InspectionPlugin));
        app
    }

    fn gesture(kind: PointerGestureKind, tile: Option<Pos>) -> PointerGesture {
        PointerGesture {
            kind,
            viewport: Vec2::ZERO,
            delta: Vec2::ZERO,
            tile,
            coarse: false,
        }
    }

    fn send(app: &mut App, kind: PointerGestureKind, tile: Option<Pos>) {
        sync_test_observation(app);
        app.world_mut()
            .resource_mut::<Messages<PointerGesture>>()
            .write(gesture(kind, tile));
        app.update();
    }

    fn sync_test_observation(app: &mut App) {
        if !app.world().contains_resource::<TestObservationSync>() {
            return;
        }
        let game_map = app.world().resource::<GameMap>();
        let (width, height) = (game_map.width(), game_map.height());
        let tiles: Vec<Vec<_>> = (0..height)
            .map(|y| {
                (0..width)
                    .map(|x| {
                        let graphical = game_map
                            .terrain_at(Pos::new(x, y))
                            .unwrap_or(GraphicalTerrain::Plain);
                        let terrain = awvm_awbw::semantic_terrain(graphical.as_terrain());
                        serde_json::json!({ "terrain": terrain })
                    })
                    .collect()
            })
            .collect();
        let mut query = app.world_mut().query::<(
            &MapPosition,
            &Unit,
            &Faction,
            Option<&Fuel>,
            Has<UnitActive>,
            &UnitId,
        )>();
        let unit_json = |unit: &Unit,
                         faction: &Faction,
                         fuel: Option<&Fuel>,
                         active: bool,
                         id: &UnitId,
                         location: serde_json::Value| {
            let owner = if faction.0 == PlayerFaction::OrangeStar {
                "0"
            } else {
                "1"
            };
            serde_json::json!({
                "id": id.0.get(),
                "kind": unit.0,
                "owner": owner,
                "hp": 100,
                "fuel": fuel.map_or_else(|| awvm::ruleset::profile(unit.0).max_fuel, |fuel| u64::from(fuel.value())),
                "ammo": awvm::ruleset::profile(unit.0).max_ammo,
                "action": if active && owner == "0" { "ready" } else { "spent" },
                "concealment": "exposed",
                "location": location
            })
        };
        let mut units: Vec<_> = query
            .iter(app.world())
            .map(|(position, unit, faction, fuel, active, id)| {
                let location = serde_json::json!({
                    "type": "board",
                    "position": [position.position().x, position.position().y]
                });
                unit_json(unit, faction, fuel, active, id, location)
            })
            .collect();
        let mut cargo = app.world_mut().query::<(
            &Unit,
            &Faction,
            Option<&Fuel>,
            Has<UnitActive>,
            &UnitId,
            &CarriedBy,
        )>();
        let mut slots = HashMap::<Entity, u8>::new();
        for (unit, faction, fuel, active, id, carried_by) in cargo.iter(app.world()) {
            let Some(transport) = app.world().get::<UnitId>(carried_by.0) else {
                continue;
            };
            let slot = slots.entry(carried_by.0).or_default();
            let location = serde_json::json!({
                "type": "cargo",
                "transport": transport.0.get(),
                "slot": *slot
            });
            *slot += 1;
            units.push(unit_json(unit, faction, fuel, active, id, location));
        }
        let value = serde_json::json!({
            "ruleset": { "id": "awbw", "revision": "2026-07-10" },
            "settings": {
                "fog": app.world().resource::<TestFog>().0,
                "income_per_property": 1000, "starting_funds": 0,
                "powers": "disabled", "tags": false, "weather": "clear",
                "lab_units": [], "unit_bans": [], "commander_bans": { "lead": [], "backup": [] },
                "capture_limit": null, "day_limit": null, "unit_limit": null
            },
            "board": { "width": width, "height": height, "tiles": tiles },
            "teams": [
                { "id": "red-team", "status": "active" },
                { "id": "blue-team", "status": "active" }
            ],
            "players": [
                { "id": "0", "team": "red-team", "funds": 0, "status": "active", "commanders": [{ "id": "nell", "active": true, "power_charge": 0, "power_uses": 0 }], "power_state": { "type": "none" } },
                { "id": "1", "team": "blue-team", "funds": 0, "status": "active", "commanders": [{ "id": "nell", "active": true, "power_charge": 0, "power_uses": 0 }], "power_state": { "type": "none" } }
            ],
            "turn": { "day": 1, "active_player": "0", "phase": "unit-action", "order": ["0", "1"], "position": 0 },
            "weather": { "kind": "clear", "remaining_turns": 0 },
            "units": units,
            "next_unit_id": null,
            "match": { "status": "active", "draw_offers": [] }
        });
        let state: State =
            serde_json::from_value(value).expect("test ECS should form an AWVM state");
        // One projection per seat, the way an archive holds them. A live match
        // sends only its own, and every test that speaks for a seated player
        // reads only its own, so holding both changes nothing there and is
        // what lets a test take no seat at all.
        let observations: Vec<_> = state
            .players
            .seats()
            .map(|(_, player)| observe(&AwbwVisibility, &state, player.id()).unwrap())
            .collect();
        let mut recipients = awbrn_bevy::replay::RecipientObservations::default();
        recipients.set(observations);
        app.world_mut().insert_resource(recipients);
        // A test that has taken a seat of its own keeps it.
        if !app
            .world()
            .contains_resource::<awbrn_bevy::replay::ReplayViewpoint>()
        {
            app.world_mut()
                .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                    "0",
                )));
        }
    }

    /// Drag a unit from where it stands to a tile, the way a finger would.
    fn drag_unit(app: &mut App, from: Pos, over: &[Pos], release: Pos) {
        send(app, PointerGestureKind::DragStart, Some(from));
        for step in over {
            send(app, PointerGestureKind::DragMove, Some(*step));
        }
        send(app, PointerGestureKind::DragMove, Some(release));
        send(app, PointerGestureKind::DragEnd, Some(release));
    }

    fn set_plain_map(app: &mut App, width: u8, height: u8) {
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::new(
                Dimensions::new(width, height),
                GraphicalTerrain::Plain,
            ));
        initialize_terrain_semantic_world(app.world_mut());
    }

    fn spawn_unit(
        app: &mut App,
        position: Pos,
        unit: awbrn_types::Unit,
        faction: PlayerFaction,
        active: bool,
        fuel: Option<u32>,
    ) -> Entity {
        let id = {
            let mut next = app.world_mut().resource_mut::<TestNextUnitId>();
            let id = next.0;
            next.0 += 1;
            id
        };
        let mut entity = app.world_mut().spawn((
            MapPosition::from(position),
            Unit(unit),
            Faction(faction),
            UnitId(awvm::semantic::UnitId::new(id)),
        ));
        if active {
            entity.insert(UnitActive);
        }
        if let Some(fuel) = fuel {
            entity.insert(Fuel(fuel));
        }
        entity.id()
    }

    fn click_tile(app: &mut App, position: Pos) {
        send(app, PointerGestureKind::Tap, Some(position));
    }

    /// A tap from a pointer that may or may not be a finger.
    fn tap_tile(app: &mut App, position: Pos, coarse: bool) {
        sync_test_observation(app);
        app.world_mut().resource_mut::<PointerIsCoarse>().0 = coarse;
        let mut tap = gesture(PointerGestureKind::Tap, Some(position));
        tap.coarse = coarse;
        app.world_mut()
            .resource_mut::<Messages<PointerGesture>>()
            .write(tap);
        app.update();
    }

    /// The enemy a player taps is the enemy the board reports on.
    ///
    /// This is the whole entry point of inspection: the tap a curious player
    /// already makes, on the units that until now answered nothing.
    #[test]
    fn tapping_an_enemy_unit_reads_it() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        let enemy = spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(4, 4));

        assert_eq!(
            app.world().resource::<inspect::InspectedUnit>().0,
            Some(enemy),
            "tapping an enemy should read it"
        );
        // Reading a unit must never pick it up, because a selection is the one
        // thing on this board that can reach a command.
        assert!(app.world().resource::<SelectedUnit>().0.is_none());
        assert_eq!(*app.world().resource::<PlayUiPhase>(), PlayUiPhase::Idle);
    }

    /// A finger has no second gesture, so the same tap lets go.
    #[test]
    fn tapping_the_same_unit_twice_stops_reading_it() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(4, 4));
        click_tile(&mut app, Pos::new(4, 4));

        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);
    }

    /// An inspected enemy gets all three fields, and the indirect's band is
    /// measured from where it stands rather than from where it could go.
    #[test]
    fn reading_an_indirect_reports_its_band_and_its_sight() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        // An enemy under fog is only there to be read while something of ours
        // is watching it.
        spawn_unit(
            &mut app,
            Pos::new(5, 4),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        let readout = fields.readout.expect("a read unit reports its numbers");
        assert_eq!(readout.range, Some((2, 3)), "artillery fires two to three");

        // The band is a diamond around the origin. A tile one step away is
        // inside the minimum and therefore outside the band.
        assert!(fields.fire.contains(&Pos::new(5, 2)));
        assert!(!fields.fire.contains(&Pos::new(5, 4)));
        assert!(!fields.fire.contains(&Pos::new(5, 1)));

        assert!(
            fields.vision.contains(&Pos::new(5, 5)),
            "a unit sees itself"
        );
        assert!(
            !fields.movement.is_empty(),
            "an enemy still reports a reach"
        );
    }

    /// A direct carries its reach with it, so its band grows out of the tiles
    /// it can stop on rather than out of the one it holds.
    #[test]
    fn reading_a_direct_measures_its_band_from_everywhere_it_could_go() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(fields.readout.expect("numbers").range, Some((1, 1)));
        // Infantry walk three, so a tile four away is reachable by a shot and
        // not by a step.
        assert!(fields.fire.contains(&Pos::new(5, 1)));
        assert!(!fields.movement.contains(&Pos::new(5, 1)));
    }

    /// Commanding a unit is a way of reading it, so the two subjects agree and
    /// the movement glass is drawn once.
    #[test]
    fn selecting_a_unit_reads_it_and_keeps_one_movement_field() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        let friendly = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));

        assert_eq!(
            app.world().resource::<inspect::InspectedUnit>().0,
            Some(friendly)
        );
        assert!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .movement_drawn_by_selection,
            "the selection owns the glass when it holds the same unit"
        );
    }

    /// A route held open moves the question. Sight is answered from the tile
    /// under the ghost, because what a move uncovers is the reason to weigh it.
    #[test]
    fn proposing_a_destination_moves_the_sight_onto_the_ghost() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Artillery,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(fields.origin, Some(Pos::new(2, 2)));
        assert_eq!(fields.vantage, Some(Pos::new(2, 5)));
        assert!(
            fields.vision.contains(&Pos::new(2, 6)),
            "the ring travels with the ghost"
        );
        assert!(
            !fields.vision.contains(&Pos::new(2, 1)),
            "and leaves the tile the unit is standing on"
        );
        assert!(
            fields.fire.is_empty(),
            "a commanded unit leaves the band to the targets the board marks"
        );
    }

    /// Opening a route does not bring the band back. The tiles a direct would
    /// threaten from the ghost are the four beside it, which the player reads
    /// off the ghost; an outline around what is already on screen is a second
    /// copy of the question rather than an answer to it.
    #[test]
    fn a_route_held_open_does_not_bring_a_commanded_bands_outline_back() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 3));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        assert!(fields.fire.is_empty());
        assert_eq!(
            fields.readout.expect("numbers").range,
            Some((1, 1)),
            "the reading still answers how far it fires"
        );
    }

    /// An ally in the way is walked through, not walked around. Cutting its
    /// tile out of the field would draw it as a wall, and the shot the unit
    /// cannot take from there is a separate question from the step it can.
    #[test]
    fn an_ally_in_the_way_stays_inside_the_movement_field() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        // Three steps out, which is the whole walk, so the tiles past it are
        // reachable only by standing on it.
        let ally = Pos::new(2, 5);
        spawn_unit(
            &mut app,
            ally,
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(2, 2));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(
            fields.movement.contains(&ally),
            "the walk goes through an ally rather than stopping at one"
        );
        assert!(
            fields.fire.contains(&ally),
            "and the tile is reachable by a shot from the step before it"
        );
        assert!(
            !fields.fire.contains(&Pos::new(2, 6)),
            "but a shot comes from a standstill, and the unit cannot stand on \
             its ally"
        );
    }

    /// Commanding a unit marks every enemy it can reach, on the enemies
    /// themselves. The envelope would say the same thing again on the ground,
    /// and spend red on a region when red here names who rather than where.
    #[test]
    fn commanding_a_unit_leaves_its_band_to_the_targets_the_board_marks() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        spawn_unit(
            &mut app,
            Pos::new(2, 4),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));

        assert!(
            app.world()
                .resource::<AttackTargets>()
                .approaches
                .contains_key(&Pos::new(2, 4)),
            "the enemy it can reach is marked"
        );
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.fire.is_empty(), "so the ground is left alone");
        assert_eq!(
            fields.readout.expect("numbers").range,
            Some((1, 1)),
            "the reading still answers how far it fires"
        );
    }

    /// Sight is only a fact where something can be hidden. Without fog the
    /// board paints no ring and the readout names no sight, so the legend and
    /// the board go on agreeing.
    #[test]
    fn a_match_without_fog_reads_a_unit_without_its_sight() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        let readout = fields
            .readout
            .expect("a read unit still reports its numbers");
        assert_eq!(readout.sight, None, "nothing is hidden, so nothing is seen");
        assert!(fields.vision.is_empty() && fields.blind.is_empty());
        assert_eq!(
            readout.range,
            Some((2, 3)),
            "the other two answers are untouched"
        );
        assert!(!fields.fire.is_empty() && !fields.movement.is_empty());
    }

    /// A wood a unit is looking straight at is inside its sight, not outside
    /// it. The ring says how far the unit watches; the mark inside says where
    /// watching stops paying.
    #[test]
    fn concealing_terrain_stays_inside_the_ring_it_is_marked_in() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        // Infantry see two tiles, and a wood is only seen into from next to
        // it, so a wood two steps out is inside the reach and still hides.
        let wood = Pos::new(7, 5);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set_terrain(wood, GraphicalTerrain::Wood);
        initialize_terrain_semantic_world(app.world_mut());
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(
            fields.blind.contains(&wood),
            "a wood at the edge of the reach conceals a ground unit"
        );
        assert!(
            !fields.vision.contains(&wood),
            "and is therefore not revealed"
        );
        assert!(
            fields.sight_reach().contains(&wood),
            "but the ring encloses it: cutting it out would say the unit is not \
             looking there at all"
        );
    }

    /// Letting go of a unit stops reporting on it. A field painted under no
    /// unit is a field the player cannot dismiss.
    #[test]
    fn tapping_open_ground_stops_reading() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(4, 4));
        click_tile(&mut app, Pos::new(0, 0));

        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.fire.is_empty() && fields.vision.is_empty());
    }

    /// Following the turn is a seat that changes hands, not a seat given up.
    ///
    /// The board a replay draws on this viewpoint is fogged to whoever is
    /// playing, so a reading that answered past that fog would contradict the
    /// picture around it.
    #[test]
    fn a_replay_following_the_turn_reads_as_the_player_it_follows() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(9, 9),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::ActivePlayer);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayState {
                active_player_id: Some(PlayerId::from("0")),
                ..Default::default()
            });
        app.update();

        click_tile(&mut app, Pos::new(9, 9));

        assert!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .readout
                .is_none(),
            "the fog of the seat being followed still holds"
        );
    }

    /// A viewer with no seat reads a unit out of that unit's own projection.
    ///
    /// Under fog a seated player is told nothing about an enemy their own
    /// units are not watching, and that limit is the fog working. A spectator
    /// is outside the match and nothing is being kept from them, so the answer
    /// comes from the commander who owns the unit — the one view that
    /// describes it fully rather than as a silhouette.
    #[test]
    fn a_spectator_reads_an_enemy_no_seated_player_could_see() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(9, 9),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        // Far from anything of ours, so the seated player's own projection
        // does not carry it at all.
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Spectator);
        app.update();

        click_tile(&mut app, Pos::new(9, 9));

        let fields = app.world().resource::<inspect::InspectionFields>();
        let readout = fields
            .readout
            .expect("a spectator's tap still reports numbers");
        assert_eq!(readout.range, Some((2, 3)));
        assert!(
            fields.vision.contains(&Pos::new(9, 9)),
            "and the unit's own sight, which only its commander knows"
        );
        assert!(!fields.movement.is_empty());
    }

    /// A seat still reads only what its own projection carries.
    ///
    /// The spectator's reach must not become a way for a player to ask what
    /// their opponent knows, so the same board answers nothing from a seat the
    /// fog has kept the unit from.
    #[test]
    fn a_seated_player_reads_nothing_the_fog_keeps_from_them() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(9, 9),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(9, 9));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.readout.is_none());
        assert!(fields.fire.is_empty() && fields.vision.is_empty());
    }

    /// Playback has no orders, so the tap that commands a unit reads it.
    #[test]
    fn a_tap_during_playback_reads_the_unit_under_it() {
        let mut app = replay_test_app();
        set_plain_map(&mut app, 12, 12);
        let artillery = spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        tap_in_playback(&mut app, Pos::new(5, 5));
        assert_eq!(
            app.world().resource::<inspect::InspectedUnit>().0,
            Some(artillery)
        );
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(
            fields.readout.expect("playback reports numbers too").range,
            Some((2, 3))
        );

        // The same tap lets go, exactly as it does in a match.
        tap_in_playback(&mut app, Pos::new(5, 5));
        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);

        // And the play mode never wakes: playback has no selection to make.
        assert!(app.world().resource::<SelectedUnit>().0.is_none());
    }

    /// A rule that moves under a held reading repaints it.
    ///
    /// Every rule change — a commander power lengthening a range, weather
    /// closing an eye, fuel spent down to a shorter reach — arrives as a new
    /// projection, so a changed projection is the one signal that catches all
    /// of them. A stale field is worse than none, because a player trusts a
    /// painted answer.
    #[test]
    fn a_rule_moving_under_a_held_reading_repaints_it() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        let artillery = spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(5, 5));
        assert_eq!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .readout
                .expect("numbers")
                .movement,
            5
        );

        app.world_mut()
            .entity_mut(artillery)
            .insert(awbrn_bevy::world::Fuel(1));
        sync_test_observation(&mut app);
        app.update();

        assert_eq!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .readout
                .expect("numbers")
                .movement,
            1,
            "the reading follows the rules rather than the tap that opened it"
        );
    }

    /// The turn passing puts a reading down.
    ///
    /// Every number in it describes a board that has just been replaced, and a
    /// field that comes back under a new turn is a claim the player never
    /// made.
    #[test]
    fn the_turn_passing_puts_a_reading_down() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayState::default());
        app.update();

        click_tile(&mut app, Pos::new(4, 4));
        assert!(app.world().resource::<inspect::InspectedUnit>().0.is_some());

        app.world_mut()
            .resource_mut::<awbrn_bevy::replay::ReplayState>()
            .day = 2;
        app.update();

        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.fire.is_empty() && fields.movement.is_empty());
    }

    /// A route narrows the marks to what the destination can reach.
    ///
    /// The marks stand for everywhere the unit could have gone. Held over a
    /// proposed route they name enemies it can no longer touch, which is the
    /// board saying a shot is available that is not.
    #[test]
    fn a_route_narrows_the_marks_to_the_destination() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        spawn_unit(
            &mut app,
            Pos::new(0, 1),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let near = Pos::new(2, 1);
        let far = Pos::new(4, 1);
        for position in [near, far] {
            spawn_unit(
                &mut app,
                position,
                awbrn_types::Unit::Infantry,
                PlayerFaction::BlueMoon,
                true,
                Some(99),
            );
        }

        click_tile(&mut app, Pos::new(0, 1));
        assert_eq!(
            marked_targets(&mut app),
            2,
            "both are in reach to begin with"
        );

        // One step, onto a tile beside the near enemy and nowhere near the
        // far one.
        click_tile(&mut app, Pos::new(1, 1));
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        assert_eq!(
            marked_targets(&mut app),
            1,
            "the far one is no longer a shot"
        );
        assert_eq!(
            app.world().resource::<AttackTargets>().approaches.len(),
            2,
            "the narrowing is on the paint; what the unit could reach is unchanged"
        );
    }

    /// An indirect that moves gives up its shot, so its marks go out.
    #[test]
    fn a_route_takes_every_mark_off_an_indirect() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Artillery,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            Pos::new(2, 4),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(2, 2));
        assert_eq!(marked_targets(&mut app), 1);

        click_tile(&mut app, Pos::new(2, 3));
        assert_eq!(
            marked_targets(&mut app),
            0,
            "an indirect fires from a standstill, and this one has moved"
        );
    }

    /// How many enemies the board is marking, counted off the paint itself.
    ///
    /// One target spawns a red fill and its four glass edges.
    fn marked_targets(app: &mut App) -> usize {
        let marks = app
            .world_mut()
            .query_filtered::<Entity, With<AttackTargetHighlight>>()
            .iter(app.world())
            .count();
        assert_eq!(marks % 5, 0, "each mark is a fill and four edges");
        marks / 5
    }

    /// A tap on the board while a replay is being stepped through.
    fn tap_in_playback(app: &mut App, position: Pos) {
        sync_test_observation(app);
        app.world_mut()
            .resource_mut::<Messages<crate::features::input::TileClicked>>()
            .write(crate::features::input::TileClicked { position });
        app.update();
    }

    #[test]
    fn clicking_hachi_scop_city_emits_observed_options() {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/commander/hachi-scop.json"),
        )
        .unwrap();
        let mut fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let state = &mut fixture["initial_state"];
        state["board"]["tiles"][0][0]["owner"] = serde_json::json!("0");
        state["players"][0]["id"] = serde_json::json!("0");
        state["turn"]["active_player"] = serde_json::json!("0");
        state["turn"]["order"][0] = serde_json::json!("0");
        let state: State = serde_json::from_value(state.clone()).unwrap();
        let recipient = state.players[0].id().clone();
        let observation = observe(&AwbwVisibility, &state, &recipient).unwrap();

        let mut app = play_test_app();
        app.world_mut().remove_resource::<TestObservationSync>();
        set_plain_map(&mut app, 1, 1);
        let mut observations = awbrn_bevy::replay::RecipientObservations::default();
        observations.set(vec![observation]);
        app.world_mut().insert_resource(observations);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<ProductionOptionsChanged>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        click_tile(&mut app, Pos::new(0, 0));

        let received = received.lock().unwrap();
        let event = received.last().expect("production event");
        assert_eq!(
            event.site.as_ref().unwrap().facility,
            awvm::ruleset::Terrain::City
        );
        assert!(
            event.options.iter().any(
                |option| option.unit == awvm::ruleset::UnitKind::Infantry && option.cost == 500
            )
        );
    }

    /// The build list at a base beside a Lab, under a match that bans Recon,
    /// makes Infantry a Lab unit, and lists Mech in both.
    fn base_options_with_lab_owner(lab_owner: serde_json::Value) -> Vec<ProductionOption> {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/production/lab-unit-owned-lab.json"),
        )
        .unwrap();
        let mut fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let state = &mut fixture["initial_state"];
        state["board"]["tiles"][0][0]["owner"] = serde_json::json!("0");
        state["board"]["tiles"][0][1]["owner"] = lab_owner;
        state["players"][0]["id"] = serde_json::json!("0");
        state["turn"]["active_player"] = serde_json::json!("0");
        state["turn"]["order"][0] = serde_json::json!("0");
        state["settings"]["unit_bans"] = serde_json::json!(["mech", "recon"]);
        state["settings"]["lab_units"] = serde_json::json!(["infantry", "mech"]);
        let state: State = serde_json::from_value(state.clone()).unwrap();
        let recipient = state.players[0].id().clone();
        let observation = observe(&AwbwVisibility, &state, &recipient).unwrap();

        let mut app = play_test_app();
        app.world_mut().remove_resource::<TestObservationSync>();
        set_plain_map(&mut app, 2, 1);
        let mut observations = awbrn_bevy::replay::RecipientObservations::default();
        observations.set(vec![observation]);
        app.world_mut().insert_resource(observations);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<ProductionOptionsChanged>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        click_tile(&mut app, Pos::new(0, 0));

        let received = received.lock().unwrap();
        received.last().expect("production event").options.clone()
    }

    fn option_for(options: &[ProductionOption], unit: awvm::ruleset::UnitKind) -> Option<bool> {
        options
            .iter()
            .find(|option| option.unit == unit)
            .map(|option| option.lab_locked)
    }

    #[test]
    fn build_list_locks_lab_units_until_the_player_owns_a_lab() {
        use awvm::ruleset::UnitKind::{Infantry, Mech, Recon};

        let without_lab = base_options_with_lab_owner(serde_json::Value::Null);
        assert_eq!(option_for(&without_lab, Infantry), Some(true));
        assert_eq!(option_for(&without_lab, Recon), None);
        assert_eq!(option_for(&without_lab, Mech), None);

        let with_lab = base_options_with_lab_owner(serde_json::json!("0"));
        assert_eq!(option_for(&with_lab, Infantry), Some(false));
        assert_eq!(option_for(&with_lab, Recon), None);
        assert_eq!(option_for(&with_lab, Mech), None);
    }

    #[test]
    fn live_recipient_movement_uses_typed_animation_and_followup() {
        let replay = ReplayParser::new()
            .parse(
                &std::fs::read(
                    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/replays/1362397.zip"),
                )
                .unwrap(),
            )
            .unwrap();
        let map_data: AwbwMapData = serde_json::from_slice(
            &std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/maps/162795.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let mut adapter = RecordedAdapter::new(&replay, &map_data).unwrap();
        let recipient = adapter.state().players[0].id().clone();
        let observation = observe(&AwbwVisibility, adapter.state(), &recipient).unwrap();

        let mut app = App::new();
        app.add_plugins(GameWorldPlugin);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::from_map(
                &AwbwMap::try_from(&map_data).unwrap(),
            ));
        app.world_mut().insert_resource(LiveMatchBootstrap {
            players: replay.games[0]
                .players
                .iter()
                .map(|player| LiveMatchPlayer {
                    player_id: player.id.as_u32(),
                    faction_id: player.faction.id(),
                })
                .collect(),
            observation,
        });
        app.world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        initialize_live_semantic_world(app.world_mut());

        for action in &replay.turns {
            let transition = adapter.advance(action).unwrap();
            let observed = transition.observe(&recipient).unwrap();
            LiveTransitionCommand {
                transition: observed,
            }
            .apply(app.world_mut());
            let Some(entity) = app.world().resource::<ReplayAdvanceLock>().active_entity() else {
                continue;
            };
            let destination = *app
                .world()
                .entity(entity)
                .get::<UnitPathAnimation>()
                .unwrap()
                .path
                .last()
                .unwrap();
            let followup = app
                .world_mut()
                .resource_mut::<ReplayAdvanceLock>()
                .release_for(entity)
                .unwrap();
            assert!(matches!(
                followup.transitions,
                Some(DeferredTransitions::Recipient(_))
            ));
            ReplayFollowupCommand {
                transitions: followup.transitions,
            }
            .apply(app.world_mut());
            assert_eq!(
                app.world()
                    .entity(entity)
                    .get::<MapPosition>()
                    .unwrap()
                    .position(),
                destination
            );
            return;
        }

        panic!("fixture did not produce movement visible to the live recipient");
    }

    #[test]
    fn live_bootstrap_seeds_the_player_roster_and_power_meter() {
        use crate::features::player_roster::{PlayerFunds, PlayerPowerMeters, PlayerRosterConfig};

        let replay = ReplayParser::new()
            .parse(
                &std::fs::read(
                    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/replays/1362397.zip"),
                )
                .unwrap(),
            )
            .unwrap();
        let map_data: AwbwMapData = serde_json::from_slice(
            &std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/maps/162795.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let adapter = RecordedAdapter::new(&replay, &map_data).unwrap();
        let recipient = adapter.state().players[0].id().clone();
        let observation = observe(&AwbwVisibility, adapter.state(), &recipient).unwrap();

        let mut app = App::new();
        app.add_plugins(GameWorldPlugin);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set(awbrn_map::AwbrnMap::from_map(
                &AwbwMap::try_from(&map_data).unwrap(),
            ));
        app.world_mut().insert_resource(LiveMatchBootstrap {
            players: replay.games[0]
                .players
                .iter()
                .map(|player| LiveMatchPlayer {
                    player_id: player.id.as_u32(),
                    faction_id: player.faction.id(),
                })
                .collect(),
            observation,
        });
        app.world_mut()
            .insert_resource(ReplayAdvanceLock::default());
        initialize_live_semantic_world(app.world_mut());

        let config = app.world().resource::<PlayerRosterConfig>();
        assert_eq!(config.players.len(), replay.games[0].players.len());
        assert!(
            config.players.iter().all(|player| player.co_key.is_some()),
            "every live player should resolve a CO portrait from its commander"
        );

        // The recipient's own funds are private and only they observe them.
        assert_eq!(
            app.world().resource::<PlayerFunds>().get(&recipient),
            replay.games[0]
                .players
                .iter()
                .find(|player| awvm_awbw::player_id(player.id) == recipient)
                .unwrap()
                .funds
        );

        // Power charge is public, so it is seeded for every player.
        let meters = app.world().resource::<PlayerPowerMeters>();
        for player in &config.players {
            assert!(
                meters.get(&player.player_id).is_some(),
                "power meter is public and should be seeded for player {}",
                player.player_id
            );
        }
    }

    #[test]
    fn clicking_owned_active_unit_selects_and_spawns_highlights() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(2, 2));

        assert_eq!(
            app.world().resource::<SelectedUnit>().0,
            Some(SelectedUnitSelection {
                entity: unit,
                origin: Pos::new(2, 2),
            })
        );
        assert!(
            app.world()
                .resource::<MoveRange>()
                .tiles
                .contains_key(&Pos::new(2, 1))
        );
        assert!(
            !app.world()
                .resource::<MoveRange>()
                .tiles
                .contains_key(&Pos::new(2, 2))
        );

        let highlight_count = app
            .world_mut()
            .query_filtered::<Entity, With<MoveRangeHighlight>>()
            .iter(app.world())
            .count();
        assert!(highlight_count > 0);
    }

    #[test]
    fn spent_and_enemy_units_are_not_selectable() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            Some(99),
        );
        spawn_unit(
            &mut app,
            Pos::new(3, 3),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(1, 1));
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);

        click_tile(&mut app, Pos::new(3, 3));
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
    }

    #[test]
    fn fuel_limits_move_range() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 7, 7);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(3, 3),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(2),
        );

        click_tile(&mut app, Pos::new(3, 3));

        let range = &app.world().resource::<MoveRange>().tiles;
        assert!(range.contains_key(&Pos::new(5, 3)));
        assert!(!range.contains_key(&Pos::new(6, 3)));
    }

    #[test]
    fn targetable_units_get_red_glass_and_keep_a_traced_attack_path() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let attacker = spawn_unit(
            &mut app,
            Pos::new(0, 1),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let target = Pos::new(3, 1);
        spawn_unit(
            &mut app,
            target,
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(0, 1));

        assert!(
            app.world()
                .resource::<AttackTargets>()
                .approaches
                .contains_key(&target)
        );
        assert_eq!(
            app.world_mut()
                .query_filtered::<Entity, With<AttackTargetHighlight>>()
                .iter(app.world())
                .count(),
            5,
            "one target has a red fill and four glass edges"
        );

        let unit_targets = app.world().resource::<AttackTargets>().clone();
        let tile_target = Pos::new(4, 2);
        app.world_mut().resource_mut::<AttackTargets>().approaches =
            HashMap::from([(tile_target, vec![Pos::new(3, 2)])]);
        app.update();
        assert_eq!(
            app.world_mut()
                .query_filtered::<Entity, With<AttackTargetHighlight>>()
                .iter(app.world())
                .count(),
            5,
            "a legal tile target has the same red glass as a unit target"
        );
        *app.world_mut().resource_mut::<AttackTargets>() = unit_targets;

        let traced = vec![
            Pos::new(0, 1),
            Pos::new(0, 0),
            Pos::new(1, 0),
            Pos::new(2, 0),
            Pos::new(2, 1),
        ];
        {
            let mut proposed = app.world_mut().resource_mut::<ProposedMovePath>();
            proposed.path = traced.clone();
            proposed.drawn_path = traced.iter().copied().skip(1).collect();
        };

        click_tile(&mut app, target);

        assert_eq!(
            app.world().resource::<PendingMoveDestination>().0,
            Some(PendingMoveDestinationSelection {
                unit: attacker,
                origin: Pos::new(0, 1),
                destination: Pos::new(2, 1),
                path: traced.clone(),
                attack_intent: Some(target),
            })
        );
        assert_eq!(app.world().resource::<ProposedMovePath>().path, traced);
    }

    #[test]
    fn shared_attack_position_survives_invalid_hover_between_targets() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let origin = Pos::new(0, 1);
        let first_target = Pos::new(3, 1);
        let second_target = Pos::new(2, 0);
        let firing_position = Pos::new(2, 1);
        spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        for target in [first_target, second_target] {
            spawn_unit(
                &mut app,
                target,
                awbrn_types::Unit::Infantry,
                PlayerFaction::BlueMoon,
                true,
                Some(99),
            );
        }
        click_tile(&mut app, origin);

        let path = vec![origin, Pos::new(1, 1), firing_position];
        let field = app
            .world()
            .resource::<SelectedMoveField>()
            .0
            .clone()
            .expect("the tank has a movement field");
        let targets = app.world().resource::<AttackTargets>().clone();
        app.world_mut().resource_mut::<ProposedMovePath>().path = path.clone();

        update_automatic_move_path(
            origin,
            Pos::new(4, 2),
            false,
            false,
            &field,
            &mut app.world_mut().resource_mut::<ProposedMovePath>(),
        );
        assert_eq!(app.world().resource::<ProposedMovePath>().path, path);

        let approach = attack_approach(second_target, &path, &targets, Some(&field))
            .expect("the existing firing position can target the second unit");
        update_automatic_move_path(
            origin,
            approach,
            true,
            true,
            &field,
            &mut app.world_mut().resource_mut::<ProposedMovePath>(),
        );
        assert_eq!(app.world().resource::<ProposedMovePath>().path, path);
    }

    /// A finger has no hover, so its first tap aims and its second one fires.
    #[test]
    fn a_finger_aims_before_it_fires() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 3);
        // Above the touch floor, where a tap is allowed to commit at all.
        app.world_mut()
            .resource_mut::<crate::core::view::ViewTransform>()
            .set_scale_clamped(3.0, 0.2);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let origin = Pos::new(0, 1);
        let target = Pos::new(3, 1);
        spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            target,
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        tap_tile(&mut app, origin, true);
        tap_tile(&mut app, target, true);

        assert_eq!(
            app.world().resource::<ProposedMovePath>().attack_intent,
            Some(target),
            "the first tap aims, which is what raises the reticle and the forecast"
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected,
            "aiming commits nothing"
        );

        tap_tile(&mut app, target, true);

        assert_eq!(
            app.world().resource::<PendingAttackConfirmation>().0,
            None,
            "the confirmation was consumed by the pass that offers the orders"
        );
        assert_eq!(
            app.world()
                .resource::<PendingMoveDestination>()
                .0
                .as_ref()
                .map(|pending| pending.attack_intent),
            Some(Some(target)),
        );
    }

    /// A press on a target the pointer is already aimed at fires: the crosshair
    /// asked the question and the forecast answered it.
    #[test]
    fn a_confirmed_target_commits_without_a_menu() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let menus = Arc::new(Mutex::new(Vec::new()));
        let menus_by_sink = Arc::clone(&menus);
        app.world_mut()
            .insert_resource(EventSink::<UnitActionsChanged>::new(move |event| {
                menus_by_sink.lock().unwrap().push(event);
            }));
        let commands = Arc::new(Mutex::new(Vec::new()));
        let commands_by_sink = Arc::clone(&commands);
        app.world_mut()
            .insert_resource(EventSink::<MoveCommandRequested>::new(move |event| {
                commands_by_sink.lock().unwrap().push(event);
            }));

        let origin = Pos::new(0, 1);
        let target = Pos::new(3, 1);
        spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            target,
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        click_tile(&mut app, origin);
        click_tile(&mut app, target);

        assert!(
            menus
                .lock()
                .unwrap()
                .iter()
                .all(|menu| menu.destination.is_none()),
            "the order goes instead of a menu the player has already answered"
        );
        let offered = app.world().resource::<OfferedActions>().0.clone();
        assert!(
            offered.iter().all(|option| matches!(
                option.action,
                UnitOrder::Move {
                    action: PostMoveAction::Attack { .. }
                }
            )),
            "the only order on offer is the attack that was aimed"
        );

        // The choice is read on the next frame, which is where the order is
        // sent and the board starts waiting on the server.
        app.update();
        let commands = commands.lock().unwrap();
        let command = commands.last().expect("the aimed attack was sent");
        assert_eq!(
            command.action,
            PostMoveAction::Attack { target },
            "the order fires on the target the crosshair was on"
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::AwaitingServer
        );
    }

    /// The forecast is what the crosshair is worth, and it arrives with it.
    #[test]
    fn aiming_prices_the_exchange() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let previews = Arc::new(Mutex::new(Vec::new()));
        let previews_by_sink = Arc::clone(&previews);
        app.world_mut()
            .insert_resource(EventSink::<AttackPreviewChanged>::new(move |event| {
                previews_by_sink.lock().unwrap().push(event);
            }));

        let origin = Pos::new(0, 1);
        let target = Pos::new(3, 1);
        spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            target,
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        click_tile(&mut app, origin);
        assert!(
            previews.lock().unwrap().is_empty(),
            "a selection with nothing aimed at has nothing to price"
        );

        // Aim the way a hovering cursor does, without pressing anything.
        {
            let mut proposed = app.world_mut().resource_mut::<ProposedMovePath>();
            proposed.path = vec![origin, Pos::new(1, 1), Pos::new(2, 1)];
            proposed.attack_intent = Some(target);
        };
        app.update();

        let previews = previews.lock().unwrap();
        let forecast = previews
            .last()
            .expect("aiming prices the exchange")
            .forecast
            .as_ref()
            .expect("a tank can answer for what it would do to an infantry");
        assert!(forecast.damage.low > 0);
        assert!(!forecast.assumes_full_health, "its health is in plain view");
        assert!(matches!(&forecast.target, ForecastTarget::Unit { unit, .. }
                if *unit == awvm::ruleset::UnitKind::Infantry));
    }

    #[test]
    fn attack_target_reticle_rotates_and_pulses() {
        let mut expanded = Transform::default();
        apply_attack_target_reticle_pose(
            1.0 / (4.0 * TARGET_RETICLE_PULSES_PER_SECOND),
            &mut expanded,
        );
        assert!(expanded.scale.x > 1.0);
        assert_ne!(expanded.rotation, Quat::IDENTITY);

        let mut contracted = Transform::default();
        apply_attack_target_reticle_pose(
            3.0 / (4.0 * TARGET_RETICLE_PULSES_PER_SECOND),
            &mut contracted,
        );
        assert!(contracted.scale.x < 1.0);
        assert_ne!(contracted.rotation, expanded.rotation);
    }

    #[test]
    fn friendly_units_are_in_the_preview_but_enemies_block_routes() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 6, 1);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Recon,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            Pos::new(1, 0),
            awbrn_types::Unit::Recon,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            Pos::new(3, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(0, 0));

        let range = &app.world().resource::<MoveRange>().tiles;
        assert!(range.contains_key(&Pos::new(1, 0)));
        assert!(range.contains_key(&Pos::new(2, 0)));
        assert!(!range.contains_key(&Pos::new(3, 0)));
        assert!(!range.contains_key(&Pos::new(4, 0)));

        click_tile(&mut app, Pos::new(1, 0));
        assert_eq!(
            app.world()
                .resource::<PendingMoveDestination>()
                .0
                .as_ref()
                .map(|pending| pending.destination),
            Some(Pos::new(1, 0)),
            "an occupied friendly tile must reach the action query"
        );
        assert_eq!(
            app.world().resource::<ProposedMovePath>().path,
            vec![Pos::new(0, 0), Pos::new(1, 0)],
            "the arrow must follow the route to an occupied friendly tile"
        );
    }

    #[test]
    fn clicking_reachable_tile_sets_pending_destination() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 1));

        assert_eq!(
            app.world().resource::<PendingMoveDestination>().0,
            Some(PendingMoveDestinationSelection {
                unit,
                origin: Pos::new(2, 2),
                destination: Pos::new(2, 1),
                path: vec![Pos::new(2, 2), Pos::new(2, 1)],
                attack_intent: None,
            })
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
    }

    #[test]
    fn clicking_selected_units_tile_offers_in_place_actions_without_a_ghost() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let origin = Pos::new(2, 2);
        let unit = spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut()
            .entity_mut(unit)
            .insert((Sprite::default(), MOVE_RANGE_SPRITE_SIZE));

        click_tile(&mut app, origin);
        click_tile(&mut app, origin);

        assert_eq!(
            app.world().resource::<PendingMoveDestination>().0,
            Some(PendingMoveDestinationSelection {
                unit,
                origin,
                destination: origin,
                path: vec![origin],
                attack_intent: None,
            })
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        assert_eq!(
            app.world_mut()
                .query_filtered::<Entity, With<DestinationGhost>>()
                .iter(app.world())
                .count(),
            0
        );
    }

    #[test]
    fn clicking_a_teleporter_unit_offers_delete_when_it_cannot_stay() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let origin = Pos::new(2, 2);
        let teleporter = app
            .world()
            .resource::<BoardIndex>()
            .terrain_entity(origin)
            .unwrap();
        app.world_mut()
            .entity_mut(teleporter)
            .insert(awbrn_bevy::world::TerrainTile {
                terrain: GraphicalTerrain::Teleporter,
            });
        app.world_mut()
            .resource_mut::<GameMap>()
            .set_terrain(origin, GraphicalTerrain::Teleporter);

        let unit = spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut()
            .insert_resource(EventSink::<UnitActionsChanged>::new(|_| {}));

        click_tile(&mut app, origin);
        click_tile(&mut app, origin);

        assert_eq!(
            app.world().resource::<PendingMoveDestination>().0,
            Some(PendingMoveDestinationSelection {
                unit,
                origin,
                destination: origin,
                path: vec![origin],
                attack_intent: None,
            })
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        assert!(
            app.world()
                .resource::<OfferedActions>()
                .0
                .iter()
                .any(|option| option.action == UnitOrder::Delete)
        );
    }

    #[test]
    fn clicking_capturing_units_tile_offers_capture_again() {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/capture/capture-city-partial.json"),
        )
        .unwrap();
        let mut fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let state = &mut fixture["initial_state"];
        state["board"]["tiles"][0][0]["capture_points"] = serde_json::json!(10);
        state["players"][0]["id"] = serde_json::json!("0");
        state["units"][0]["owner"] = serde_json::json!("0");
        state["turn"]["active_player"] = serde_json::json!("0");
        state["turn"]["order"][0] = serde_json::json!("0");
        let state: State = serde_json::from_value(state.clone()).unwrap();
        let observation = observe(&AwbwVisibility, &state, state.players[0].id()).unwrap();

        let mut app = play_test_app();
        app.world_mut().remove_resource::<TestObservationSync>();
        set_plain_map(&mut app, 1, 1);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let mut observations = awbrn_bevy::replay::RecipientObservations::default();
        observations.set(vec![observation]);
        app.world_mut().insert_resource(observations);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<UnitActionsChanged>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        click_tile(&mut app, Pos::new(0, 0));
        click_tile(&mut app, Pos::new(0, 0));

        let received = received.lock().unwrap();
        let menu = received.last().expect("unit action menu");
        assert_eq!(menu.destination, Some(Pos::new(0, 0)));
        assert!(menu.options.iter().any(|option| option.action
            == UnitOrder::Move {
                action: PostMoveAction::Capture,
            }));
    }

    #[test]
    fn choosing_an_order_sends_it_and_keeps_a_way_back() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut()
            .entity_mut(unit)
            .insert(UnitId(awvm::semantic::UnitId::new(42)));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<MoveCommandRequested>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 1));

        // A destination on its own commits nothing. That is the whole point of
        // the menu: arriving somewhere is not an order.
        assert!(received.lock().unwrap().is_empty());
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );

        app.world_mut()
            .resource_mut::<OfferedActions>()
            .0
            .push(UnitActionOption::plain(
                "Wait",
                UnitOrder::Move {
                    action: PostMoveAction::Wait,
                },
            ));
        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen { index: 0 });
        app.update();

        assert_eq!(
            received.lock().unwrap().as_slice(),
            &[MoveCommandRequested {
                unit_id: 42,
                path: vec![Pos::new(2, 2), Pos::new(2, 1)],
                action: PostMoveAction::Wait,
            }]
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::AwaitingServer
        );
        assert!(app.world().resource::<MoveRange>().tiles.is_empty());
        assert!(app.world().resource::<CommittedCommand>().0.is_some());
    }

    /// The row names the cargo and the board names the tile, so the first
    /// press only arms the row, and nothing is sent until a tile is aimed.
    #[test]
    fn choosing_unload_arms_it_and_an_aimed_drop_sends_a_standalone_command() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 3, 3);
        let transport = spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Apc,
            PlayerFaction::OrangeStar,
            false,
            Some(99),
        );
        app.world_mut()
            .entity_mut(transport)
            .insert(UnitId(awvm::semantic::UnitId::new(42)));
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.world_mut().spawn((
            Unit(awbrn_types::Unit::Infantry),
            Faction(PlayerFaction::OrangeStar),
            UnitId(awvm::semantic::UnitId::new(7)),
            CarriedBy(transport),
        ));

        app.world_mut().resource_mut::<SelectedUnit>().0 = Some(SelectedUnitSelection {
            entity: transport,
            origin: Pos::new(1, 1),
        });
        app.world_mut().resource_mut::<PendingMoveDestination>().0 =
            Some(PendingMoveDestinationSelection {
                unit: transport,
                origin: Pos::new(1, 1),
                destination: Pos::new(1, 1),
                path: vec![Pos::new(1, 1)],
                attack_intent: None,
            });
        *app.world_mut().resource_mut::<PlayUiPhase>() = PlayUiPhase::DestinationSelected;
        app.world_mut()
            .resource_mut::<OfferedActions>()
            .0
            .push(UnitActionOption::plain(
                "Unload #7",
                UnitOrder::Unload {
                    cargo_id: 7,
                    tiles: vec![Pos::new(1, 0), Pos::new(0, 1)],
                },
            ));

        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<UnloadCommandRequested>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));
        app.update();
        for _ in 0..2 {
            app.world_mut()
                .resource_mut::<Messages<UnitActionChosen>>()
                .write(UnitActionChosen { index: 0 });
            app.update();
        }
        assert!(received.lock().unwrap().is_empty(), "nothing is aimed");
        assert_eq!(
            app.world().resource::<DropTargets>().tiles,
            vec![Pos::new(1, 0), Pos::new(0, 1)]
        );

        app.world_mut().resource_mut::<DropTargets>().aim = Some(Pos::new(1, 0));
        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen { index: 0 });
        app.update();

        assert_eq!(
            received.lock().unwrap().as_slice(),
            &[UnloadCommandRequested {
                transport_id: 42,
                cargo_id: 7,
                position: Pos::new(1, 0),
            }]
        );
    }

    #[test]
    fn ready_unit_offers_delete_and_sends_a_standalone_command() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 3, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        let unit = spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut()
            .entity_mut(unit)
            .insert(UnitId(awvm::semantic::UnitId::new(42)));

        let menus = Arc::new(Mutex::new(Vec::new()));
        let menus_by_sink = std::sync::Arc::clone(&menus);
        app.world_mut()
            .insert_resource(EventSink::<UnitActionsChanged>::new(move |event| {
                menus_by_sink.lock().unwrap().push(event);
            }));
        let commands = Arc::new(Mutex::new(Vec::new()));
        let commands_by_sink = std::sync::Arc::clone(&commands);
        app.world_mut()
            .insert_resource(EventSink::<DeleteUnitCommandRequested>::new(move |event| {
                commands_by_sink.lock().unwrap().push(event);
            }));

        click_tile(&mut app, Pos::new(1, 1));
        click_tile(&mut app, Pos::new(1, 1));

        let delete_index = app
            .world()
            .resource::<OfferedActions>()
            .0
            .iter()
            .position(|option| option.action == UnitOrder::Delete)
            .expect("the current-tile menu must offer deletion");
        assert!(menus.lock().unwrap().iter().any(|menu| {
            menu.options
                .iter()
                .any(|option| option.action == UnitOrder::Delete)
        }));

        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen {
                index: delete_index,
            });
        app.update();

        assert_eq!(
            commands.lock().unwrap().as_slice(),
            &[DeleteUnitCommandRequested { unit_id: 42 }]
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::AwaitingServer
        );
    }

    #[test]
    fn spent_loaded_transport_offers_standalone_unload() {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/transport/unload-infantry-from-apc.json"),
        )
        .unwrap();
        let fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let mut state: State = serde_json::from_value(fixture["initial_state"].clone()).unwrap();
        let mut seated = state.players[0].renamed("0".into());
        seated.commanders[0].id = awvm::semantic::CommanderId::Neutral;
        state.players = awvm::semantic::Roster::new(vec![seated]).unwrap();
        state.turn.active_player = "0".into();
        state.turn.order = vec!["0".into()];
        let seat = state.player_index(&"0".into()).unwrap();
        state.units[0].owner = seat;
        state.units[0].action = awvm::semantic::UnitAction::Spent;
        state.units[1].owner = seat;
        let observation = observe(&AwbwVisibility, &state, state.players[0].id()).unwrap();

        let mut app = play_test_app();
        app.world_mut().remove_resource::<TestObservationSync>();
        set_plain_map(&mut app, 2, 1);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        let transport = spawn_unit(
            &mut app,
            Pos::new(1, 0),
            awbrn_types::Unit::Apc,
            PlayerFaction::OrangeStar,
            false,
            Some(70),
        );
        app.world_mut().spawn((
            Unit(awbrn_types::Unit::Infantry),
            Faction(PlayerFaction::OrangeStar),
            UnitId(awvm::semantic::UnitId::new(1)),
            CarriedBy(transport),
        ));
        let mut observations = awbrn_bevy::replay::RecipientObservations::default();
        observations.set(vec![observation]);
        app.world_mut().insert_resource(observations);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<UnitActionsChanged>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        send(
            &mut app,
            PointerGestureKind::DragStart,
            Some(Pos::new(1, 0)),
        );
        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Camera);
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);

        // A unit that cannot move has only its orders to show, so one press
        // opens them, with the lone cargo's tile already lit.
        click_tile(&mut app, Pos::new(1, 0));
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        assert_eq!(
            app.world().resource::<DropTargets>().tiles,
            vec![Pos::new(0, 0)]
        );

        let received = received.lock().unwrap();
        let menu = received.last().expect("unload menu");
        assert_eq!(menu.destination, Some(Pos::new(1, 0)));
        assert_eq!(
            menu.options,
            vec![UnitActionOption {
                cargo: Some(CargoBadge {
                    unit: awbrn_types::Unit::Infantry,
                    name: "Infantry".to_string(),
                    faction_code: PlayerFaction::OrangeStar.country_code().to_string(),
                    health: Some(10),
                    low_fuel: false,
                    low_ammo: false,
                }),
                ..UnitActionOption::plain(
                    "Unload Infantry",
                    UnitOrder::Unload {
                        cargo_id: 1,
                        tiles: vec![Pos::new(0, 0)],
                    },
                )
            }]
        );
    }

    fn capture<T: Send + Sync + 'static>(app: &mut App) -> Arc<Mutex<Vec<T>>> {
        let received = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<T>::new(move |event| {
                sink.lock().unwrap().push(event);
            }));
        received
    }

    fn friendly_board(width: u8, height: u8) -> App {
        let mut app = play_test_app();
        set_plain_map(&mut app, width, height);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app
    }

    /// Put a unit of ours aboard `transport`.
    fn load(app: &mut App, transport: Entity, unit: awbrn_types::Unit, fuel: u32) -> Entity {
        let cargo = spawn_unit(
            app,
            Pos::new(0, 0),
            unit,
            PlayerFaction::OrangeStar,
            false,
            Some(fuel),
        );
        app.world_mut()
            .entity_mut(cargo)
            .remove::<MapPosition>()
            .insert(CarriedBy(transport));
        cargo
    }

    /// A ready Lander standing on a port among plains, so its cargo has
    /// somewhere to land on every side.
    fn lander_on_a_port(app: &mut App, at: Pos) -> Entity {
        app.world_mut().resource_mut::<GameMap>().set_terrain(
            at,
            GraphicalTerrain::Property(awbrn_types::Property::Port(awbrn_types::Faction::Neutral)),
        );
        initialize_terrain_semantic_world(app.world_mut());
        spawn_unit(
            app,
            at,
            awbrn_types::Unit::Lander,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        )
    }

    /// The Unload rows offered, by cargo, with the tiles each may land on.
    fn offered_unloads(app: &App) -> Vec<(u32, Vec<Pos>)> {
        app.world()
            .resource::<OfferedActions>()
            .0
            .iter()
            .filter_map(|option| match &option.action {
                UnitOrder::Unload { cargo_id, tiles } => {
                    let mut tiles = tiles.clone();
                    tiles.sort();
                    Some((*cargo_id, tiles))
                }
                _ => None,
            })
            .collect()
    }

    /// Where the first Unload row stands on the offered orders.
    fn unload_row(app: &App) -> usize {
        app.world()
            .resource::<OfferedActions>()
            .0
            .iter()
            .position(|option| matches!(option.action, UnitOrder::Unload { .. }))
            .expect("an Unload row")
    }

    fn unit_id_of(app: &App, entity: Entity) -> u32 {
        app.world().get::<UnitId>(entity).unwrap().0.get()
    }

    fn neighbors_of(position: Pos) -> Vec<Pos> {
        let mut tiles: Vec<_> = orthogonal_neighbors(position).collect();
        tiles.sort();
        tiles
    }

    /// One row per cargo, each holding every tile it may land on. Cargo that
    /// would draw the same shares a row, and cargo that would not does not.
    #[test]
    fn each_cargo_is_one_unload_row_carrying_its_tiles() {
        for (second, second_fuel, rows) in [
            (awbrn_types::Unit::Mech, 70, 2),
            (awbrn_types::Unit::Infantry, 99, 1),
            (awbrn_types::Unit::Infantry, 20, 2),
        ] {
            let mut app = friendly_board(5, 5);
            let lander = lander_on_a_port(&mut app, Pos::new(2, 2));
            let first = load(&mut app, lander, awbrn_types::Unit::Infantry, 99);
            load(&mut app, lander, second, second_fuel);
            let menus = capture::<UnitActionsChanged>(&mut app);

            click_tile(&mut app, Pos::new(2, 2));
            click_tile(&mut app, Pos::new(2, 2));

            let unloads = offered_unloads(&app);
            assert_eq!(unloads.len(), rows, "{second:?} with {second_fuel} fuel");
            assert_eq!(
                unloads[0],
                (unit_id_of(&app, first), neighbors_of(Pos::new(2, 2)))
            );
            let menu = menus.lock().unwrap().last().cloned().expect("orders");
            let badge = menu.options[0]
                .cargo
                .clone()
                .expect("a cargo row draws its cargo");
            assert_eq!(badge.unit, awbrn_types::Unit::Infantry);
            assert_eq!(badge.health, Some(10));
            if rows == 2 && second == awbrn_types::Unit::Infantry {
                let low = menu.options[1].cargo.as_ref().unwrap();
                assert!(low.low_fuel, "20 of 99 fuel is under the quarter mark");
            }
        }
    }

    /// With one cargo the orders open lighting its tiles in place of the
    /// reach. A finger's first tap on one aims, its second drops, and nothing
    /// is sent in between.
    #[test]
    fn a_lone_cargo_lights_its_tiles_and_a_second_tap_drops_it() {
        let mut app = friendly_board(5, 5);
        // Above the touch floor, where a tap is allowed to commit at all.
        app.world_mut()
            .resource_mut::<crate::core::view::ViewTransform>()
            .set_scale_clamped(3.0, 0.2);
        let apc = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Apc,
            PlayerFaction::OrangeStar,
            true,
            Some(70),
        );
        let cargo = load(&mut app, apc, awbrn_types::Unit::Infantry, 99);
        let sent = capture::<UnloadCommandRequested>(&mut app);
        let menus = capture::<UnitActionsChanged>(&mut app);

        tap_tile(&mut app, Pos::new(2, 2), true);
        assert!(!app.world().resource::<MoveRange>().tiles.is_empty());
        tap_tile(&mut app, Pos::new(2, 2), true);

        let mut lit = app.world().resource::<DropTargets>().tiles.clone();
        lit.sort();
        assert_eq!(lit, neighbors_of(Pos::new(2, 2)));
        let world = app.world_mut();
        assert_eq!(
            world
                .query_filtered::<(), With<MoveRangeHighlight>>()
                .iter(world)
                .count(),
            0,
            "the reach steps aside for the drop tiles"
        );
        assert_eq!(
            world
                .query_filtered::<(), With<DropTargetHighlight>>()
                .iter(world)
                .count(),
            4 * 7,
            "each drop tile is framed on its own"
        );

        tap_tile(&mut app, Pos::new(2, 1), true);
        assert!(sent.lock().unwrap().is_empty(), "the first tap only aims");
        let menu = menus.lock().unwrap().last().cloned().unwrap();
        assert_eq!(menu.armed, Some(unload_row(&app)));
        assert_eq!(menu.aim.map(|aim| (aim.x, aim.y)), Some((2, 1)));

        tap_tile(&mut app, Pos::new(2, 1), true);
        assert_eq!(
            sent.lock().unwrap().as_slice(),
            &[UnloadCommandRequested {
                transport_id: unit_id_of(&app, apc),
                cargo_id: unit_id_of(&app, cargo),
                position: Pos::new(2, 1),
            }]
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::AwaitingServer
        );
    }

    /// Escape steps back one stage at a time: from the armed cargo to the
    /// orders, and from the orders to the unit.
    #[test]
    fn escape_disarms_the_cargo_before_it_closes_the_orders() {
        let mut app = friendly_board(5, 5);
        let apc = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Apc,
            PlayerFaction::OrangeStar,
            true,
            Some(70),
        );
        load(&mut app, apc, awbrn_types::Unit::Infantry, 99);
        capture::<UnitActionsChanged>(&mut app);
        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 2));
        let row = unload_row(&app);
        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen { index: row });
        app.update();
        assert_eq!(app.world().resource::<DropTargets>().armed, Some(row));

        for (phase, armed) in [
            (PlayUiPhase::DestinationSelected, None),
            (PlayUiPhase::UnitSelected, None),
        ] {
            app.world_mut()
                .resource_mut::<ButtonInput<KeyCode>>()
                .press(KeyCode::Escape);
            app.update();
            app.world_mut()
                .resource_mut::<ButtonInput<KeyCode>>()
                .release(KeyCode::Escape);
            app.world_mut()
                .resource_mut::<ButtonInput<KeyCode>>()
                .clear();
            assert_eq!(*app.world().resource::<PlayUiPhase>(), phase);
            assert_eq!(app.world().resource::<DropTargets>().armed, armed);
        }
    }

    /// After a drop the transport is picked up again, its remaining cargo
    /// first on its orders, and the menu opens without a caret.
    #[test]
    fn a_transport_with_cargo_left_stays_in_hand_after_a_drop() {
        let mut app = friendly_board(5, 5);
        let lander = lander_on_a_port(&mut app, Pos::new(2, 2));
        let first = load(&mut app, lander, awbrn_types::Unit::Infantry, 99);
        let second = load(&mut app, lander, awbrn_types::Unit::Mech, 70);
        let sent = capture::<UnloadCommandRequested>(&mut app);
        let menus = capture::<UnitActionsChanged>(&mut app);

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 2));
        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen { index: 0 });
        app.update();
        click_tile(&mut app, Pos::new(1, 2));
        assert_eq!(sent.lock().unwrap().len(), 1);

        // The server accepts: the infantry stands spent beside the Lander.
        app.world_mut()
            .entity_mut(first)
            .remove::<CarriedBy>()
            .insert(MapPosition::from(Pos::new(1, 2)));
        app.world_mut()
            .run_system_once(settle_committed_unload)
            .unwrap();
        sync_test_observation(&mut app);
        app.update();

        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(lander)
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        let unloads = offered_unloads(&app);
        assert_eq!(unloads.len(), 1);
        assert_eq!(unloads[0].0, unit_id_of(&app, second));
        assert!(
            !unloads[0].1.contains(&Pos::new(1, 2)),
            "the infantry stands there now"
        );
        let menu = menus.lock().unwrap().last().cloned().unwrap();
        assert!(matches!(menu.options[0].action, UnitOrder::Unload { .. }));
        assert!(!menu.opens_with_caret);
        let inspected = app
            .world()
            .resource::<Messages<crate::features::input::InspectTile>>()
            .iter_current_update_messages()
            .last()
            .copied();
        assert_eq!(
            inspected,
            Some(crate::features::input::InspectTile(Pos::new(2, 2))),
            "a finger's readout follows the transport back into hand"
        );
    }

    /// The menu after a move asks where cargo could land from the
    /// destination. The move is sent alone, and the unload only once the
    /// transport stands where the drop was aimed from.
    #[test]
    fn an_unload_after_a_move_waits_for_the_move_to_land() {
        for lands_at in [Pos::new(3, 1), Pos::new(2, 1)] {
            let mut app = friendly_board(6, 4);
            let apc = spawn_unit(
                &mut app,
                Pos::new(1, 1),
                awbrn_types::Unit::Apc,
                PlayerFaction::OrangeStar,
                true,
                Some(70),
            );
            let cargo = load(&mut app, apc, awbrn_types::Unit::Infantry, 99);
            let moves = capture::<MoveCommandRequested>(&mut app);
            let unloads = capture::<UnloadCommandRequested>(&mut app);
            capture::<UnitActionsChanged>(&mut app);

            click_tile(&mut app, Pos::new(1, 1));
            click_tile(&mut app, Pos::new(3, 1));
            assert_eq!(
                offered_unloads(&app),
                vec![(unit_id_of(&app, cargo), neighbors_of(Pos::new(3, 1)))]
            );

            click_tile(&mut app, Pos::new(4, 1));
            let sent_moves = moves.lock().unwrap().clone();
            assert_eq!(sent_moves.len(), 1);
            assert_eq!(sent_moves[0].action, PostMoveAction::Wait);
            assert_eq!(sent_moves[0].path.last(), Some(&Pos::new(3, 1)));
            assert!(
                unloads.lock().unwrap().is_empty(),
                "nothing waits on a move unsent"
            );

            // The move resolves, where it was aimed or stopped short by a unit
            // the fog was hiding.
            app.world_mut()
                .entity_mut(apc)
                .remove::<UnitActive>()
                .insert(MapPosition::from(lands_at));
            app.update();

            if lands_at == Pos::new(3, 1) {
                assert_eq!(
                    unloads.lock().unwrap().as_slice(),
                    &[UnloadCommandRequested {
                        transport_id: unit_id_of(&app, apc),
                        cargo_id: unit_id_of(&app, cargo),
                        position: Pos::new(4, 1),
                    }]
                );
                assert_eq!(
                    app.world()
                        .resource::<CommittedCommand>()
                        .0
                        .as_ref()
                        .map(|s| s.kind),
                    Some(CommittedKind::Unload)
                );
            } else {
                assert!(unloads.lock().unwrap().is_empty());
                assert_eq!(app.world().resource::<SelectedUnit>().0, None);
            }
        }
    }

    /// A drop refused after its move stood picks the transport up again
    /// where it now stands, not with the reach it had before the move.
    #[test]
    fn a_refused_drop_after_a_move_picks_the_transport_up_where_it_stands() {
        let mut app = friendly_board(6, 4);
        let apc = spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Apc,
            PlayerFaction::OrangeStar,
            true,
            Some(70),
        );
        load(&mut app, apc, awbrn_types::Unit::Infantry, 99);
        capture::<MoveCommandRequested>(&mut app);
        let unloads = capture::<UnloadCommandRequested>(&mut app);
        capture::<UnitActionsChanged>(&mut app);

        click_tile(&mut app, Pos::new(1, 1));
        click_tile(&mut app, Pos::new(3, 1));
        click_tile(&mut app, Pos::new(4, 1));
        app.world_mut()
            .entity_mut(apc)
            .remove::<UnitActive>()
            .insert(MapPosition::from(Pos::new(3, 1)));
        sync_test_observation(&mut app);
        app.update();
        assert_eq!(unloads.lock().unwrap().len(), 1);

        app.world_mut()
            .resource_mut::<Messages<PendingCommandRejected>>()
            .write(PendingCommandRejected);
        app.update();

        assert_eq!(
            app.world().resource::<SelectedUnit>().0,
            Some(SelectedUnitSelection {
                entity: apc,
                origin: Pos::new(3, 1),
            })
        );
        assert!(
            app.world()
                .resource::<SelectedMoveField>()
                .0
                .as_ref()
                .is_none_or(|field| field.origin() == Pos::new(3, 1)),
            "no reach from before the move"
        );
        assert!(app.world().resource::<MoveRange>().tiles.is_empty());
        assert_eq!(
            offered_unloads(&app),
            vec![(
                unit_id_of(&app, load_of(&app, apc)),
                neighbors_of(Pos::new(3, 1))
            )],
            "its orders come back with the drop still on offer"
        );
    }

    fn load_of(app: &App, transport: Entity) -> Entity {
        let world = app.world();
        world
            .iter_entities()
            .find(|entity| {
                entity
                    .get::<CarriedBy>()
                    .is_some_and(|by| by.0 == transport)
            })
            .map(|entity| entity.id())
            .expect("cargo aboard")
    }

    /// A spent transport is drawn in color while its cargo can still land,
    /// a press opens its orders, and the walk stops on it. Hemmed in, it is
    /// as done as any spent unit.
    #[test]
    fn a_spent_transport_keeps_its_color_while_its_cargo_can_land() {
        let mut app = friendly_board(3, 3);
        let apc = spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Apc,
            PlayerFaction::OrangeStar,
            false,
            Some(70),
        );
        load(&mut app, apc, awbrn_types::Unit::Infantry, 99);

        sync_test_observation(&mut app);
        app.update();
        assert!(app.world().get::<CanUnload>(apc).is_some());

        press_key(&mut app, KeyCode::Tab);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(apc),
            "the walk stops on a transport that can still drop"
        );
        press_key(&mut app, KeyCode::Escape);
        click_tile(&mut app, Pos::new(1, 1));
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected,
            "one press opens its orders"
        );

        for tile in neighbors_of(Pos::new(1, 1)) {
            spawn_unit(
                &mut app,
                tile,
                awbrn_types::Unit::Infantry,
                PlayerFaction::BlueMoon,
                false,
                Some(99),
            );
        }
        sync_test_observation(&mut app);
        app.update();
        assert!(app.world().get::<CanUnload>(apc).is_none());
    }

    /// A refusal used to cost the player the unit, the range, and the route.
    #[test]
    fn a_refused_command_restores_the_selection_at_the_origin() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut()
            .entity_mut(unit)
            .insert(UnitId(awvm::semantic::UnitId::new(42)));
        app.world_mut()
            .insert_resource(EventSink::<MoveCommandRequested>::new(|_| {}));

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 1));
        let target = Pos::new(3, 1);
        app.world_mut()
            .resource_mut::<PendingMoveDestination>()
            .0
            .as_mut()
            .unwrap()
            .attack_intent = Some(target);
        app.world_mut()
            .resource_mut::<ProposedMovePath>()
            .attack_intent = Some(target);
        app.world_mut()
            .resource_mut::<OfferedActions>()
            .0
            .push(UnitActionOption::plain(
                "Wait",
                UnitOrder::Move {
                    action: PostMoveAction::Wait,
                },
            ));
        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen { index: 0 });
        app.update();
        assert_eq!(
            app.world().resource::<ProposedMovePath>().attack_intent,
            None
        );

        app.world_mut()
            .resource_mut::<Messages<PendingCommandRejected>>()
            .write(PendingCommandRejected);
        app.update();

        assert_eq!(
            app.world().resource::<SelectedUnit>().0,
            Some(SelectedUnitSelection {
                entity: unit,
                origin: Pos::new(2, 2),
            })
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );
        assert!(
            app.world()
                .resource::<MoveRange>()
                .tiles
                .contains_key(&Pos::new(2, 1)),
            "the range the player was working with comes back"
        );
        assert_eq!(
            app.world().resource::<ProposedMovePath>().path,
            vec![Pos::new(2, 2), Pos::new(2, 1)],
            "and so does the route, so a retry is one tap"
        );
        assert_eq!(
            app.world().resource::<ProposedMovePath>().attack_intent,
            Some(target)
        );
    }

    /// Dismissing steps back to the unit; it never drops it. A mis-tap that
    /// used to cost the whole selection now costs the destination only.
    #[test]
    fn dismissing_and_escape_step_back_to_the_unit() {
        for dismiss_with_escape in [false, true] {
            let mut app = play_test_app();
            set_plain_map(&mut app, 5, 5);
            app.world_mut()
                .resource_mut::<FriendlyFactions>()
                .0
                .insert(PlayerFaction::OrangeStar);

            let unit = spawn_unit(
                &mut app,
                Pos::new(2, 2),
                awbrn_types::Unit::Infantry,
                PlayerFaction::OrangeStar,
                true,
                Some(99),
            );

            click_tile(&mut app, Pos::new(2, 2));
            click_tile(&mut app, Pos::new(2, 1));

            if dismiss_with_escape {
                app.world_mut()
                    .resource_mut::<ButtonInput<KeyCode>>()
                    .press(KeyCode::Escape);
            } else {
                app.world_mut()
                    .resource_mut::<Messages<UnitActionDismissed>>()
                    .write(UnitActionDismissed(Dismissal::Back));
            }
            app.update();

            assert_eq!(
                app.world().resource::<SelectedUnit>().0,
                Some(SelectedUnitSelection {
                    entity: unit,
                    origin: Pos::new(2, 2),
                }),
                "escape: {dismiss_with_escape}"
            );
            assert_eq!(
                *app.world().resource::<PlayUiPhase>(),
                PlayUiPhase::UnitSelected
            );
            assert_eq!(app.world().resource::<PendingMoveDestination>().0, None);
        }
    }

    #[test]
    fn same_frame_dismissal_does_not_discard_a_new_destination() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 1));

        app.world_mut()
            .resource_mut::<Messages<UnitActionDismissed>>()
            .write(UnitActionDismissed(Dismissal::PressOutside));
        app.world_mut()
            .resource_mut::<Messages<PointerGesture>>()
            .write(gesture(PointerGestureKind::Tap, Some(Pos::new(1, 2))));
        app.update();

        assert_eq!(
            app.world()
                .resource::<PendingMoveDestination>()
                .0
                .as_ref()
                .map(|pending| pending.destination),
            Some(Pos::new(1, 2))
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
    }

    /// Dragging is the other way in, and it must reach the same place a pair of
    /// taps reaches.
    #[test]
    fn dragging_a_unit_proposes_the_tile_it_was_released_on() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        drag_unit(&mut app, Pos::new(2, 2), &[Pos::new(2, 1)], Pos::new(2, 0));

        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Camera);
        assert_eq!(
            app.world().resource::<PendingMoveDestination>().0,
            Some(PendingMoveDestinationSelection {
                unit,
                origin: Pos::new(2, 2),
                destination: Pos::new(2, 0),
                path: vec![Pos::new(2, 2), Pos::new(2, 1), Pos::new(2, 0)],
                attack_intent: None,
            })
        );
    }

    /// A drag that leaves the range holds at the last tile it may end on. It
    /// does not cancel, because overshoot is the commonest drag error and
    /// cancelling punishes it hardest.
    #[test]
    fn a_drag_past_the_range_holds_at_the_last_reachable_tile() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 9, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(0, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        // Infantry reach three tiles, so tile 8 is far outside the range.
        drag_unit(&mut app, Pos::new(0, 1), &[Pos::new(3, 1)], Pos::new(8, 1));

        let pending = app
            .world()
            .resource::<PendingMoveDestination>()
            .0
            .clone()
            .expect("the drag still proposes something");
        assert_eq!(
            pending.destination,
            Pos::new(3, 1),
            "the route holds where it was still legal"
        );
    }

    /// Releasing on an enemy is explicit attack intent, so it resolves onto a
    /// tile the pointer never touched and says which enemy it meant.
    #[test]
    fn releasing_on_an_enemy_approaches_it_and_records_the_aim() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 6, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            Pos::new(3, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );
        spawn_unit(
            &mut app,
            Pos::new(2, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );
        let menus = Arc::new(Mutex::new(Vec::new()));
        let menus_by_sink = std::sync::Arc::clone(&menus);
        app.world_mut()
            .insert_resource(EventSink::<UnitActionsChanged>::new(move |event| {
                menus_by_sink.lock().unwrap().push(event);
            }));

        drag_unit(&mut app, Pos::new(1, 1), &[Pos::new(2, 1)], Pos::new(3, 1));

        let pending = app
            .world()
            .resource::<PendingMoveDestination>()
            .0
            .clone()
            .expect("an approach was proposed");
        assert_eq!(
            pending.destination,
            Pos::new(2, 1),
            "it stops on the cheapest tile it can fire from"
        );
        assert_eq!(
            pending.attack_intent,
            Some(Pos::new(3, 1)),
            "and remembers which enemy, so the menu can open on Fire"
        );
        let initial_menus = menus.lock().unwrap();
        let menu = initial_menus.last().expect("the attack menu opens");
        assert_eq!(menu.options.len(), 1);
        assert_eq!(menu.preselected, Some(0));
        assert_eq!(
            menu.options[0].action,
            UnitOrder::Move {
                action: PostMoveAction::Attack {
                    target: Pos::new(3, 1),
                },
            }
        );
        drop(initial_menus);

        app.world_mut()
            .resource_mut::<PendingMoveDestination>()
            .0
            .as_mut()
            .expect("the destination remains pending")
            .attack_intent = Some(Pos::new(5, 2));
        app.update();

        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        let menus = menus.lock().unwrap();
        let menu = menus.last().expect("the full action menu stays open");
        assert_eq!(menu.options.len(), 3);
        assert_eq!(menu.preselected, None);
    }

    /// A press that lands on nothing in particular belongs to the camera, and a
    /// drag from there must not disturb the board.
    #[test]
    fn a_drag_from_empty_ground_is_left_to_the_camera() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        send(
            &mut app,
            PointerGestureKind::DragStart,
            Some(Pos::new(0, 0)),
        );
        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Camera);

        send(&mut app, PointerGestureKind::DragMove, Some(Pos::new(1, 0)));
        send(&mut app, PointerGestureKind::DragEnd, Some(Pos::new(2, 2)));

        assert_eq!(
            app.world().resource::<SelectedUnit>().0,
            None,
            "panning across a unit must never pick it up"
        );
        assert_eq!(app.world().resource::<PendingMoveDestination>().0, None);
    }

    /// The reachable set is already computed, so a near miss can be pulled onto
    /// it. This is what lets the touch floor sit below the platform minimums.
    #[test]
    fn a_near_miss_resolves_onto_the_nearest_reachable_tile() {
        let mut range = MoveRange::default();
        range.tiles.insert(Pos::new(2, 1), 1);
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            Dimensions::new(5, 5),
            GraphicalTerrain::Plain,
        ));

        let center =
            position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, Pos::new(2, 1), &game_map)
                .truncate();

        // Just over the border into the tile above, but still within the slop
        // of the reachable tile below it.
        let just_outside = center + Vec2::new(0.0, TILE_SIZE * 0.6);
        assert_eq!(
            resolve_tap_target(Pos::new(2, 0), Some(just_outside), &range, &game_map, None,),
            Pos::new(2, 1),
        );

        // Far enough away that the player meant the tile they hit.
        let clearly_elsewhere = center + Vec2::new(0.0, TILE_SIZE * 1.4);
        assert_eq!(
            resolve_tap_target(
                Pos::new(2, 0),
                Some(clearly_elsewhere),
                &range,
                &game_map,
                None,
            ),
            Pos::new(2, 0),
        );

        assert_eq!(
            resolve_tap_target(
                Pos::new(2, 0),
                Some(just_outside),
                &range,
                &game_map,
                Some(Pos::new(2, 0)),
            ),
            Pos::new(2, 0),
            "the selected unit's tile must not be pulled onto a neighbour"
        );
    }

    /// Below the floor a tap may select but not commit, and the board comes
    /// back up to a size the finger can work at.
    #[test]
    fn a_tap_below_the_touch_floor_asks_for_the_camera_instead_of_committing() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut()
            .resource_mut::<crate::core::view::ViewTransform>()
            .set_scale_clamped(0.5, 0.2);

        click_tile(&mut app, Pos::new(2, 2));
        app.world_mut()
            .resource_mut::<Messages<PointerGesture>>()
            .write(PointerGesture {
                kind: PointerGestureKind::Tap,
                viewport: Vec2::ZERO,
                delta: Vec2::ZERO,
                tile: Some(Pos::new(2, 1)),
                coarse: true,
            });
        app.update();

        assert_eq!(
            app.world().resource::<PendingMoveDestination>().0,
            None,
            "nothing is committed at a size the finger cannot hit"
        );
        assert!(
            app.world().resource::<SelectedUnit>().0.is_some(),
            "but the selection survives"
        );
        let floor_requests = app
            .world_mut()
            .resource_mut::<Messages<ReturnToTouchFloor>>()
            .drain()
            .collect::<Vec<_>>();
        assert_eq!(
            floor_requests,
            vec![ReturnToTouchFloor {
                tile: Pos::new(2, 1)
            }],
            "and the board is asked to come back up around the tapped tile"
        );
    }

    #[test]
    fn destination_confirmation_uses_the_field_cached_at_selection() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 7, 7);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(3, 3),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(2),
        );

        click_tile(&mut app, Pos::new(3, 3));
        assert!(
            app.world()
                .resource::<MoveRange>()
                .tiles
                .contains_key(&Pos::new(5, 3))
        );

        app.world_mut().entity_mut(unit).insert(Fuel(1));
        click_tile(&mut app, Pos::new(5, 3));

        assert!(app.world().resource::<PendingMoveDestination>().0.is_some());
        assert!(app.world().resource::<SelectedUnit>().0.is_some());
    }

    #[test]
    fn a_new_blocker_does_not_leak_into_an_existing_advisory_field() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(2, 2));
        assert!(
            app.world()
                .resource::<MoveRange>()
                .tiles
                .contains_key(&Pos::new(2, 1))
        );

        spawn_unit(
            &mut app,
            Pos::new(2, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(2, 1));

        assert!(app.world().resource::<PendingMoveDestination>().0.is_some());
        assert!(app.world().resource::<SelectedUnit>().0.is_some());
    }

    #[test]
    fn moving_selected_unit_clears_selection_and_range() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(2, 2));
        assert!(app.world().resource::<SelectedUnit>().0.is_some());
        assert!(!app.world().resource::<MoveRange>().tiles.is_empty());

        app.world_mut()
            .entity_mut(unit)
            .insert(MapPosition::from(Pos::new(2, 1)));
        app.update();

        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
        assert_eq!(app.world().resource::<PendingMoveDestination>().0, None);
        assert!(app.world().resource::<MoveRange>().tiles.is_empty());
    }

    #[test]
    fn accepted_command_discards_its_rejection_snapshot() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(2, 2));
        *app.world_mut().resource_mut::<PlayUiPhase>() = PlayUiPhase::AwaitingServer;
        let range = app.world().resource::<MoveRange>().tiles.clone();
        app.world_mut().resource_mut::<CommittedCommand>().0 = Some(CommittedSnapshot {
            unit,
            origin: Pos::new(2, 2),
            range,
            attack_targets: HashMap::new(),
            path: vec![Pos::new(2, 2), Pos::new(2, 1)],
            destination: Pos::new(2, 1),
            attack_intent: None,
            kind: CommittedKind::Move,
        });

        app.world_mut()
            .entity_mut(unit)
            .insert(MapPosition::from(Pos::new(2, 1)));
        app.update();

        assert!(app.world().resource::<CommittedCommand>().0.is_none());
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
    }

    #[test]
    fn unrelated_transition_preserves_move_rejection_snapshot() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(2, 2));
        *app.world_mut().resource_mut::<PlayUiPhase>() = PlayUiPhase::AwaitingServer;
        let range = app.world().resource::<MoveRange>().tiles.clone();
        let snapshot = CommittedSnapshot {
            unit,
            origin: Pos::new(2, 2),
            range,
            attack_targets: HashMap::new(),
            path: vec![Pos::new(2, 2), Pos::new(2, 1)],
            destination: Pos::new(2, 1),
            attack_intent: None,
            kind: CommittedKind::Move,
        };
        app.world_mut().resource_mut::<CommittedCommand>().0 = Some(snapshot.clone());

        let observation = app
            .world()
            .resource::<awbrn_bevy::replay::RecipientObservations>()
            .for_player(&PlayerId::from("0"))
            .unwrap()
            .clone();
        app.world_mut()
            .insert_resource(PendingLiveTransitions(std::collections::VecDeque::from([
                awvm::semantic::ObservedTransition {
                    post: observation,
                    events: Vec::new(),
                },
            ])));
        app.update();

        assert_eq!(app.world().resource::<CommittedCommand>().0, Some(snapshot));
    }

    #[test]
    fn clicking_unreachable_tile_or_escape_clears_selection() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(4, 4));

        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
        assert!(app.world().resource::<MoveRange>().tiles.is_empty());

        click_tile(&mut app, Pos::new(2, 2));
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::Escape);
        app.update();

        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
        assert!(app.world().resource::<MoveRange>().tiles.is_empty());
    }

    #[test]
    fn terrain_costs_are_respected() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);

        let mountain_entity = app
            .world()
            .resource::<BoardIndex>()
            .terrain_entity(Pos::new(2, 1))
            .unwrap();
        app.world_mut()
            .entity_mut(mountain_entity)
            .insert(awbrn_bevy::world::TerrainTile {
                terrain: GraphicalTerrain::Mountain,
            });
        app.world_mut()
            .resource_mut::<GameMap>()
            .set_terrain(Pos::new(2, 1), GraphicalTerrain::Mountain);

        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        click_tile(&mut app, Pos::new(2, 2));

        assert_eq!(
            app.world()
                .resource::<MoveRange>()
                .tiles
                .get(&Pos::new(2, 1)),
            Some(&2)
        );
    }

    /// Steer the board with a key, the way the page forwards one.
    fn press_key(app: &mut App, key_code: KeyCode) {
        press_key_repeat(app, key_code, false);
    }

    fn press_key_repeat(app: &mut App, key_code: KeyCode, repeat: bool) {
        use bevy::input::keyboard::{Key, KeyboardInput, NativeKey};

        sync_test_observation(app);
        app.world_mut().write_message(KeyboardInput {
            key_code,
            logical_key: Key::Unidentified(NativeKey::Unidentified),
            state: bevy::input::ButtonState::Pressed,
            text: None,
            repeat,
            window: Entity::PLACEHOLDER,
        });
        app.update();
    }

    fn keyboard_cursor(app: &App) -> Option<Pos> {
        app.world()
            .resource::<crate::features::input::KeyboardCursor>()
            .0
    }

    fn keyboard_board(width: u8, height: u8) -> App {
        let mut app = play_test_app();
        set_plain_map(&mut app, width, height);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app
    }

    /// The arrows walk the cursor, and the board holds it at its own edge.
    #[test]
    fn arrow_keys_walk_the_cursor_within_the_board() {
        let mut app = keyboard_board(5, 5);
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        // Nothing has been pointed at yet, so the cursor starts in the middle.
        press_key(&mut app, KeyCode::ArrowRight);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(3, 2)));

        press_key(&mut app, KeyCode::KeyW);
        press_key(&mut app, KeyCode::ArrowUp);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(3, 0)));

        // The top edge is an edge, not a wrap.
        press_key(&mut app, KeyCode::ArrowUp);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(3, 0)));
    }

    /// Tab picks up the next unit that can still act, and wraps.
    #[test]
    fn tab_cycles_the_units_that_can_still_act() {
        let mut app = keyboard_board(6, 6);
        let first = spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let second = spawn_unit(
            &mut app,
            Pos::new(4, 3),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        // Neither of these may be given an order, so neither is offered.
        spawn_unit(
            &mut app,
            Pos::new(2, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            Some(99),
        );
        spawn_unit(
            &mut app,
            Pos::new(0, 3),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );

        press_key(&mut app, KeyCode::Tab);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(first)
        );
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(1, 1)));
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );

        press_key(&mut app, KeyCode::Tab);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(second)
        );

        press_key(&mut app, KeyCode::Tab);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(first),
            "the cycle wraps"
        );

        press_key(&mut app, KeyCode::KeyQ);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(second),
            "and walks backwards"
        );
    }

    /// The walk stops on a base that can still build, and Enter opens it.
    ///
    /// A turn is spent on production as much as on movement, so a cycle that
    /// only knew about units would walk the player past half of what they have
    /// left to do.
    #[test]
    fn tab_stops_on_a_base_that_can_still_build() {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/commander/hachi-scop.json"),
        )
        .unwrap();
        let mut fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let state = &mut fixture["initial_state"];
        state["board"]["tiles"][0][0]["owner"] = serde_json::json!("0");
        state["players"][0]["id"] = serde_json::json!("0");
        state["turn"]["active_player"] = serde_json::json!("0");
        state["turn"]["order"][0] = serde_json::json!("0");
        let state: State = serde_json::from_value(state.clone()).unwrap();
        let recipient = state.players[0].id().clone();
        let observation = observe(&AwbwVisibility, &state, &recipient).unwrap();

        let mut app = play_test_app();
        app.world_mut().remove_resource::<TestObservationSync>();
        set_plain_map(&mut app, 1, 1);
        let mut observations = awbrn_bevy::replay::RecipientObservations::default();
        observations.set(vec![observation]);
        app.world_mut().insert_resource(observations);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<ProductionOptionsChanged>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        press_key(&mut app, KeyCode::Tab);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(0, 0)));
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::Idle,
            "a base takes the cursor without taking a unit in hand"
        );
        assert!(
            received
                .lock()
                .unwrap()
                .iter()
                .all(|event| event.site.is_none()),
            "walking past a base does not open the order that would take the keyboard"
        );

        press_key(&mut app, KeyCode::Enter);
        let received = received.lock().unwrap();
        let event = received.last().expect("production event");
        assert_eq!(
            event.site.as_ref().unwrap().facility,
            awvm::ruleset::Terrain::City
        );
    }

    /// The board says a base is free before the player has to ask it.
    #[test]
    fn a_base_that_can_build_lights_under_the_cursor() {
        let mut app = keyboard_board(4, 4);
        app.world_mut().resource_mut::<BuildableSites>().tiles = vec![Pos::new(2, 1)];

        app.world_mut()
            .resource_mut::<crate::features::input::KeyboardCursor>()
            .0 = Some(Pos::new(2, 1));
        app.update();
        assert!(
            app.world_mut()
                .query_filtered::<Entity, With<BuildableSiteHighlight>>()
                .iter(app.world())
                .count()
                > 0,
            "a free base under the cursor is lit"
        );

        app.world_mut()
            .resource_mut::<crate::features::input::KeyboardCursor>()
            .0 = Some(Pos::new(0, 3));
        app.update();
        assert_eq!(
            app.world_mut()
                .query_filtered::<Entity, With<BuildableSiteHighlight>>()
                .iter(app.world())
                .count(),
            0,
            "and open ground is not"
        );
    }

    /// The chord asks; it never ends the turn itself.
    #[test]
    fn ctrl_enter_asks_the_page_to_end_the_turn() {
        let mut app = keyboard_board(5, 5);
        spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<EndTurnRequested>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        // Enter on its own answers the tile under the cursor, as it always does.
        press_key(&mut app, KeyCode::Enter);
        assert!(received.lock().unwrap().is_empty());

        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::ControlLeft);
        press_key(&mut app, KeyCode::Enter);

        let received = received.lock().unwrap();
        assert_eq!(
            received.as_slice(),
            [EndTurnRequested {
                idle_units: 1,
                free_sites: 0,
            }],
            "the ask carries what the turn still has in hand"
        );
    }

    /// Shift+Tab is the page's, not the board's.
    #[test]
    fn shift_tab_leaves_the_board_alone() {
        let mut app = keyboard_board(5, 5);
        spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::ShiftLeft);
        press_key(&mut app, KeyCode::Tab);

        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
    }

    /// Walking to a tile and confirming proposes exactly that destination.
    #[test]
    fn arrows_route_the_selected_unit_and_enter_confirms_it() {
        let mut app = keyboard_board(6, 6);
        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_key(&mut app, KeyCode::Tab);
        press_key(&mut app, KeyCode::ArrowRight);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(3, 2)));
        assert_eq!(
            app.world().resource::<ProposedMovePath>().path,
            vec![Pos::new(2, 2), Pos::new(3, 2)]
        );

        press_key(&mut app, KeyCode::Enter);
        let pending = app
            .world()
            .resource::<PendingMoveDestination>()
            .0
            .clone()
            .expect("a destination was proposed");
        assert_eq!(pending.unit, unit);
        assert_eq!(pending.destination, Pos::new(3, 2));
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );

        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::Escape);
        app.update();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected,
            "escape steps back one stage, as it does for a pointer"
        );
    }

    /// Armed, the arrows aim the cargo and send nothing; Enter drops it.
    /// Back and Escape still step back with the cursor on a drop tile, where
    /// only a press outside the menu is read as the aim arriving.
    #[test]
    fn arrows_aim_an_armed_cargo_and_enter_drops_it() {
        let mut app = keyboard_board(5, 5);
        let apc = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Apc,
            PlayerFaction::OrangeStar,
            true,
            Some(70),
        );
        let cargo = load(&mut app, apc, awbrn_types::Unit::Infantry, 99);
        let sent = capture::<UnloadCommandRequested>(&mut app);
        let menus = capture::<UnitActionsChanged>(&mut app);

        press_key(&mut app, KeyCode::Tab);
        press_key(&mut app, KeyCode::Enter);
        let row = unload_row(&app);
        let menu = menus.lock().unwrap().last().cloned().unwrap();
        assert_eq!(
            menu.preselected,
            Some(row),
            "the caret opens on the lit cargo"
        );
        let arm = |app: &mut App| {
            app.world_mut()
                .resource_mut::<Messages<UnitActionChosen>>()
                .write(UnitActionChosen { index: row });
            app.update();
        };
        arm(&mut app);
        press_key(&mut app, KeyCode::ArrowUp);
        assert_eq!(
            app.world().resource::<DropTargets>().aim,
            Some(Pos::new(2, 1))
        );
        let menu = menus.lock().unwrap().last().cloned().unwrap();
        assert_eq!(menu.aim.map(|aim| aim.row), Some(row));

        for (how, armed) in [
            (Dismissal::PressOutside, Some(row)),
            (Dismissal::Back, None),
        ] {
            app.world_mut()
                .resource_mut::<Messages<UnitActionDismissed>>()
                .write(UnitActionDismissed(how));
            app.update();
            assert_eq!(
                app.world().resource::<DropTargets>().armed,
                armed,
                "{how:?}"
            );
        }
        arm(&mut app);
        press_key(&mut app, KeyCode::ArrowUp);
        assert!(sent.lock().unwrap().is_empty(), "arrows only aim");

        press_key(&mut app, KeyCode::Enter);
        assert_eq!(
            sent.lock().unwrap().as_slice(),
            &[UnloadCommandRequested {
                transport_id: unit_id_of(&app, apc),
                cargo_id: unit_id_of(&app, cargo),
                position: Pos::new(2, 1),
            }]
        );
    }

    /// A held key walks the cursor; it never gives the order twice.
    #[test]
    fn a_held_confirm_commits_once() {
        let mut app = keyboard_board(6, 6);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_key(&mut app, KeyCode::Tab);
        press_key(&mut app, KeyCode::ArrowRight);
        press_key_repeat(&mut app, KeyCode::ArrowRight, true);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(4, 2)));

        press_key(&mut app, KeyCode::Enter);
        press_key_repeat(&mut app, KeyCode::Enter, true);
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected,
            "the repeat did not answer the menu's tile as well"
        );
    }
}
