use crate::core::board_scope::{BoardEnter, BoardExit, BoardScopeExt};
use crate::core::coords::tile_center_world_position;
use crate::core::frame::{FrameSet, ModeSystems};
use crate::core::{AppState, GameMode, SpriteUpdate, run_sprite_update};
use crate::features::camera::{CameraSystems, FrameBoardOn, KeepClearOfCover};
use crate::features::event_bus::{
    AttackPreview, AttackPreviewChanged, DeleteUnitCommandRequested, Dismissal, EventSink,
    IdleUnit, MoveCommandRequested, ProductionOptionsChanged, RefusalReason, ScreenPoint,
    TurnReadinessChanged, UnitActionOption, UnitActionsChanged, UnitActionsMenu,
    UnloadCommandRequested,
};
use crate::features::input::{BoardProjection, DragOwner, PointerSet, ReturnToTouchFloor};
use crate::modes::replay::presentation::ReplayAdvanceLock;
use awbrn_bevy::MapPosition;
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{
    BoardIndex, CarriedBy, Faction, FriendlyFactions, Fuel, GameMap, GraphicalHp, HasCargo, Unit,
    UnitActive,
};
use awbrn_map::Pos;
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;
use std::collections::{HashMap, HashSet};

/// The systems that play a board: its selection, orders, keys and marks.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
struct PlayOrders;

mod actions;
pub mod feed;
pub mod inspect;
mod keyboard;
pub mod lesson;
mod live;
mod pointer;
mod production;
pub mod review;
#[cfg(test)]
mod test_support;
mod turn_view;
mod visuals;

use actions::{
    emit_attack_preview, emit_drop_state, emit_unit_actions, frame_drop_targets,
    handle_pending_command_rejected, handle_unit_action_chosen, handle_unit_action_dismissed,
    handle_unit_action_highlighted, relight_drop_targets,
};
use live::{apply_pending_live_transition, return_to_transport, send_chained_unload};
use pointer::{aim_drop_at_cursor, claim_unit_drag, pick_up_on_rest, update_proposed_move_path};
use production::{close_production_options, refresh_buildable_sites};
use visuals::{
    CommittedWalk, DestinationRefusals, SelectionMarks, animate_attack_target_reticle,
    animate_refusal_marks, fade_the_unit_left_behind, follow_committed_walk, hide_the_walked_route,
    show_refused_destinations, sync_attack_target_reticle, sync_buildable_site_highlight,
    sync_destination_ghost, sync_drop_aim_ghost, sync_move_range_highlights,
    sync_proposed_path_arrows,
};

pub(crate) use live::{
    initialize_live_semantic_world, seed_live_presentation, settle_committed_unload,
};
pub(crate) use pointer::handle_play_pointer_gestures;
pub use production::BuildableSites;
pub use visuals::{
    AttackTargetReticle, BuildableSiteHighlight, DestinationGhost, DropAimGhost,
    MoveRangeHighlight, ProposedPathArrow, RefusalMark,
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
    /// Tiles of `tiles` the unit can cross but not stop on, and why: a unit
    /// of its side stands there that it can neither join nor board.
    pub pass_through: HashMap<Pos, RefusalReason>,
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
/// Aiming and firing are two separate answers with any pointer: a finger's
/// second tap on the target it aimed at, or a mouse's second click on the
/// target whose orders its first click opened. Both end here: the destination
/// is proposed the ordinary way, and the menu that would ask which order to
/// give commits the attack instead of drawing itself.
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

/// The menu last sent, so a change of aim can be sent without asking the
/// rules again.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct EmittedUnitActions(Option<UnitActionsMenu>);

/// Whether the page was last told the orders are open.
pub fn unit_actions_open(world: &World) -> bool {
    world
        .get_resource::<EmittedUnitActions>()
        .is_some_and(|emitted| emitted.0.is_some())
}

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

/// The exchanges presentation was last told about, so unchanged ones are not
/// re-sent every frame.
#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct EmittedAttackPreview(Option<AttackPreview>);

/// Take back an exchange the page was told of as the board is left, telling
/// it so.
fn withdraw_attack_preview(
    mut preview: ResMut<EmittedAttackPreview>,
    sink: Option<Res<EventSink<AttackPreviewChanged>>>,
) {
    if preview.0.take().is_some()
        && let Some(sink) = sink
    {
        sink.emit(AttackPreviewChanged::default());
    }
}

/// The readiness the page was last told about, so an unchanged turn is not
/// re-sent every frame.
#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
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
    let mut idle: Vec<IdleUnit> = unit_selection
        .units
        .iter()
        .filter(|(_, faction, _, _, is_active, is_carried, _)| {
            *is_active && !*is_carried && unit_selection.friendly_factions.0.contains(&faction.0)
        })
        .map(|(unit, _, map_position, _, _, _, _)| {
            let position = map_position.position();
            IdleUnit {
                unit: unit.0,
                x: position.x,
                y: position.y,
            }
        })
        .collect();
    idle.sort_unstable_by_key(|unit| (unit.y, unit.x));
    TurnReadinessChanged {
        idle,
        free_sites: sites.tiles.len() as u32,
        action: None,
    }
}

/// Tell the page what is still in hand, when it changes, and which action of
/// a live match it is true after.
///
/// An action is drawn once its walk and its beats are over. Until then the
/// page keeps the last action drawn, however the counts change.
pub(crate) fn emit_turn_readiness(
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    sites: Res<BuildableSites>,
    feed: Option<Res<feed::LiveFeed>>,
    lock: Res<ReplayAdvanceLock>,
    mut emitted: ResMut<EmittedTurnReadiness>,
    sink: Option<Res<EventSink<TurnReadinessChanged>>>,
) {
    let Some(sink) = sink.as_deref() else {
        return;
    };
    let action = feed
        .as_deref()
        .filter(|feed| feed.is_live())
        .and_then(|feed| {
            feed.stands_at()
                .filter(|_| !lock.is_active())
                .or_else(|| emitted.0.as_ref().and_then(|told| told.action))
        });
    let readiness = TurnReadinessChanged {
        action,
        ..turn_readiness(&unit_selection, &sites)
    };
    if emitted.0.as_ref() == Some(&readiness) {
        return;
    }
    emitted.0 = Some(readiness.clone());
    sink.emit(readiness);
}

/// A board being read is no longer one the page may end a turn on, nor is it
/// on coming back until the match is drawn on it again.
pub(crate) fn withdraw_turn_readiness(
    mut emitted: ResMut<EmittedTurnReadiness>,
    sink: Option<Res<EventSink<TurnReadinessChanged>>>,
) {
    if let Some(told) = emitted.0.as_mut()
        && told.action.take().is_some()
        && let Some(sink) = sink
    {
        sink.emit(told.clone());
    }
}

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
    refusals: ResMut<'w, DestinationRefusals>,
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
    frame: ResMut<'w, pointer::FrameWhenHandFree>,
    time: Option<Res<'w, Time>>,
    opened: ResMut<'w, pointer::ClickOpenedOrders>,
}

/// Bring the selected unit and everywhere it can go into view.
///
/// A selection whose consequences are off screen is a selection the player
/// cannot act on, and on a phone at a workable zoom that is most of them. The
/// whole range, rather than the unit, is what needs to be in view: the unit is
/// at the edge of its own reach as often as not. A range already in view
/// leaves the board where it is, so the unit stays under the finger.
fn frame_selection(
    origin: Pos,
    range: impl IntoIterator<Item = Pos>,
    game_map: &GameMap,
    focus: &mut MessageWriter<FrameBoardOn>,
) {
    let (mut min, mut max) = (origin, origin);
    for tile in range {
        min = Pos::new(min.x.min(tile.x), min.y.min(tile.y));
        max = Pos::new(max.x.max(tile.x), max.y.max(tile.y));
    }

    let at = |tile| tile_center_world_position(tile, game_map).to_vec2();
    focus.write(FrameBoardOn {
        low: at(min),
        high: at(max),
        unit: at(origin),
    });
}

/// Name the tiles a phone's orders are about, which the camera keeps clear
/// of the orders while they cover the board's foot: the destination they are
/// for, with the enemy aimed at from it, or, while a finger has only aimed,
/// the target and the tile the unit would fire from.
fn name_tiles_kept_clear_of_orders(
    pending: Res<PendingMoveDestination>,
    proposed: Res<ProposedMovePath>,
    game_map: Res<GameMap>,
    mut clear: ResMut<KeepClearOfCover>,
) {
    let tiles = match pending.0.as_ref() {
        Some(pending) => Some((
            pending.destination,
            proposed.attack_intent.or(pending.attack_intent),
        )),
        None => proposed
            .attack_intent
            .and_then(|target| Some((*proposed.path.last()?, Some(target)))),
    };
    let frame = tiles.map(|(unit, target)| {
        let target = target.unwrap_or(unit);
        let at = |tile| tile_center_world_position(tile, &game_map).to_vec2();
        let (min, max) = (
            Pos::new(unit.x.min(target.x), unit.y.min(target.y)),
            Pos::new(unit.x.max(target.x), unit.y.max(target.y)),
        );
        FrameBoardOn {
            low: at(min),
            high: at(max),
            unit: at(unit),
        }
    });
    clear.set_if_neq(KeepClearOfCover(frame));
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
    entity: Entity,
    field: &awvm::query::MoveField,
    session: &awvm::session::Session,
    index: awvm::session::UnitIdx,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> MoveRange {
    let tiles: HashMap<Pos, u8> = field
        .reach()
        .filter(|(position, _)| *position != field.origin())
        .filter(|(position, _)| {
            field.can_stop_at(*position) || friendly_unit_at(*position, unit_selection)
        })
        .filter_map(|(position, cost)| Some((position, u8::try_from(cost).ok()?)))
        .collect();
    let pass_through = pass_through_tiles(field, session, index, tiles.keys().copied())
        .into_iter()
        .map(|tile| (tile, refusal_reason(entity, tile, unit_selection)))
        .collect();
    MoveRange {
        tiles,
        pass_through,
    }
}

/// The tiles of a reach the unit can only cross: it cannot stop there, and
/// no order would end its move there, so the menu a press would open is
/// empty.
///
/// Asked once a selection, of the few tiles in reach that a unit of the same
/// army stands on, through the session the selection already opened.
fn pass_through_tiles(
    field: &awvm::query::MoveField,
    session: &awvm::session::Session,
    index: awvm::session::UnitIdx,
    tiles: impl Iterator<Item = Pos>,
) -> HashSet<Pos> {
    let legal = session.legal();
    let dimensions = session.state().board.dimensions();
    let mut orders = Vec::new();
    tiles
        .filter(|tile| !field.can_stop_at(*tile))
        .filter(|tile| {
            // Off the board: no tile there to hatch.
            let Some(cell) = dimensions.cell_index(*tile) else {
                return false;
            };
            orders.clear();
            legal.orders_at(index, cell, &mut orders);
            orders.is_empty()
        })
        .collect()
}

/// Why `mover` cannot end its move on `tile`, from the unit standing there.
///
/// The occupant is friendly, or the tile would not be passable. A unit of the
/// mover's kind is one it could join (the rules join across a team), so it
/// cannot join this one. A transport that carries the mover's kind is one it
/// could board only if it is the mover's own player's, so only then is it full.
/// Anything else, a teammate's transport included, is simply in the way.
fn refusal_reason(
    mover: Entity,
    tile: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> RefusalReason {
    let unit = |entity| {
        unit_selection
            .units
            .get(entity)
            .ok()
            .map(|(unit, faction, ..)| (unit.0, faction.0))
    };
    let occupant = unit_selection
        .board_index
        .unit_entity(tile)
        .ok()
        .flatten()
        .filter(|occupant| *occupant != mover);
    let (Some((mover, owner)), Some((occupant, occupant_owner))) =
        (unit(mover), occupant.and_then(unit))
    else {
        return RefusalReason::NoOrders;
    };
    if occupant == mover {
        RefusalReason::CannotJoin
    } else if occupant_owner == owner
        && awvm::ruleset::profile(occupant)
            .transport
            .is_some_and(|transport| transport.cargo.contains(mover))
    {
        RefusalReason::CannotLoad
    } else {
        RefusalReason::OccupiedByAlly
    }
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
    *selection.move_range = MoveRange::default();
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
        .map(|field| move_range(entity, field, &session, index, unit_selection))
        .unwrap_or_default();
    let attack_targets = unit_attack_targets(&session, index, field.as_ref());
    selection.selected.0 = Some(SelectedUnitSelection { entity, origin });
    *selection.move_range = range;
    selection.move_field.0 = field;
    selection.attack_targets.approaches = attack_targets;
    selection.pending_destination.0 = None;
    *selection.proposed_path = ProposedMovePath::default();
    *selection.phase = PlayUiPhase::UnitSelected;
}

/// Read the unit in hand again when the board's rules or units have changed
/// under it: a power, a fall in funds or another unit's attack moves both its
/// reach and its forecasts. The route and aim stay while the unit still has them.
pub(crate) fn refresh_selection(
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    offered: Res<OfferedActions>,
    mut selection: PlaySelectionState<'_>,
) {
    if !unit_selection
        .observations
        .as_ref()
        .is_some_and(DetectChanges::is_changed)
        || *selection.phase == PlayUiPhase::AwaitingServer
    {
        return;
    }
    let Some(selected) = selection.selected.0 else {
        return;
    };
    let Some((session, index)) = unit_session(selected.entity, &unit_selection) else {
        return;
    };
    let field = unit_move_field(&session, index);
    let targets = unit_attack_targets(&session, index, field.as_ref());
    let is_held = (selection.proposed_path.attack_intent)
        .is_none_or(|target| targets.contains_key(&target))
        && selection.pending_destination.0.as_ref().is_none_or(|to| {
            to.destination == to.origin
                || (field.as_ref()).is_some_and(|field| field.route_cost(&to.path).is_some())
        });
    *selection.move_range = (field.as_ref())
        .map(|field| move_range(selected.entity, field, &session, index, &unit_selection))
        .unwrap_or_default();
    selection.move_field.0 = field;
    selection.attack_targets.approaches = targets;
    if !is_held {
        return_to_unit_selected(&mut selection);
    }
    // The forecasts are priced again on these, and open orders that offer one.
    selection.selected.set_changed();
    if offered.0.iter().any(|option| option.forecast.is_some()) {
        selection.pending_destination.set_changed();
    }
}

fn confirm_selected_destination(
    destination: Pos,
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
        // instead of moving to a menu that would come up empty, and say so, as
        // for any tile it can only pass.
        if !can_act_in_place(
            selected_unit.entity,
            selected_unit.origin,
            selection.move_field.0.as_ref(),
            unit_selection,
        ) {
            refuse_destination(destination, selection);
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
    // A tile the unit can only pass has no orders to offer. The press was
    // heard, so it is answered, and the unit stays in hand. The range was
    // read when the unit was picked up; a blocker that has left since (a move
    // from another session) leaves the orders to judge the tile.
    if selection.move_range.pass_through.contains_key(&destination)
        && friendly_unit_at(destination, unit_selection)
    {
        refuse_destination(destination, selection);
        return;
    }
    let proposed_path = &selection.proposed_path.path;
    let path = if proposed_path.first() == Some(&selected_unit.origin)
        && proposed_path.last() == Some(&destination)
    {
        field
            .route_cost(proposed_path)
            .map(|_| proposed_path.clone())
    } else {
        None
    }
    .or_else(|| field.path_to(destination));
    let Some(path) = path else {
        clear_selection_state(selection);
        return;
    };

    // A press that proposes a destination answers for itself: a refusal an
    // earlier press left this frame is not this proposal's.
    selection.refusals.0.clear();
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
    selection.refusals.0.clear();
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

/// Whether a press on `position` picks up a unit there. It is cheap enough to
/// ask of every frame, which [`selectable_unit_at`] is not.
fn has_selectable_unit(position: Pos, unit_selection: &PlayUnitSelectionParams<'_, '_>) -> bool {
    (unit_selection
        .board_index
        .unit_entity(position)
        .ok()
        .flatten())
    .and_then(|entity| unit_selection.units.get(entity).ok())
    .is_some_and(|(_, faction, _, _, is_active, is_carried, has_cargo)| {
        unit_is_selectable(
            *faction,
            is_active,
            is_carried,
            has_cargo,
            &unit_selection.friendly_factions,
        )
    })
}

/// The unit a press on this tile would pick up, with the range it would show.
fn selectable_unit_at(
    position: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<SelectableUnit> {
    let Ok(Some(entity)) = unit_selection.board_index.unit_entity(position) else {
        return None;
    };
    if !has_selectable_unit(position, unit_selection) {
        return None;
    }
    let (_, _, map_position, _, is_active, ..) = unit_selection.units.get(entity).ok()?;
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

/// Turn a destination down: the unit stays in hand with its range, and the
/// board marks the tile.
fn refuse_destination(destination: Pos, selection: &mut PlaySelectionState<'_>) {
    let reason = selection
        .move_range
        .pass_through
        .get(&destination)
        .copied()
        .unwrap_or(RefusalReason::NoOrders);
    return_to_unit_selected(selection);
    selection.refusals.0.push((destination, reason));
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

/// Escape steps back one stage rather than dropping everything.
///
/// With a destination proposed it returns to the unit, which is what Cancel on
/// the menu and a press outside it also do. Only pressing it again lets the
/// unit go, so the keyboard and the two pointers all cancel the same way.
pub(crate) fn clear_selection_on_escape(
    keys: Res<ButtonInput<KeyCode>>,
    production_sink: Option<Res<EventSink<ProductionOptionsChanged>>>,
    mut selection: PlaySelectionState<'_>,
    mut stepped_back: MessageWriter<SteppedBack>,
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
        stepped_back.write(SteppedBack::Orders);
    } else {
        // A unit only being read is let go as one in hand is.
        if selection.selected.0.is_some() || selection.inspected.0.is_some() {
            stepped_back.write(SteppedBack::Unit);
        }
        clear_selection_state(&mut selection);
        if selection.inspected.0.is_some() {
            selection.inspected.0 = None;
        }
    }
    close_production_options(production_sink.as_deref());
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

pub(crate) fn cleanup_play_selection(
    mut commands: Commands,
    mut selection: PlaySelectionState<'_>,
    mut committed: ResMut<CommittedCommand>,
    mut returning: ResMut<ReturningTransport>,
    mut walk: ResMut<CommittedWalk>,
    marks: Query<Entity, SelectionMarks>,
    droppable: Query<Entity, With<CanUnload>>,
) {
    clear_selection_state(&mut selection);
    // An order on its way, the transport it is to pick up again and the walk
    // it set out on name units of the board being left, or of the moment
    // before the one now being read.
    *committed = default();
    *returning = default();
    *walk = default();
    // A refusal not yet shown belongs to the board being left.
    selection.refusals.0.clear();
    for entity in &marks {
        commands.entity(entity).try_despawn();
    }
    // A board being read shows that moment, not what may be dropped now.
    for entity in &droppable {
        commands.entity(entity).remove::<CanUnload>();
    }
}

/// The player picked an order off the destination menu.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitActionChosen {
    pub index: usize,
}

/// A target named off the board, on the list of those in reach: aimed at, or
/// fired on.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct TargetNamed {
    pub target: Pos,
    pub fires: bool,
}

/// The destination menu was dismissed, and how.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitActionDismissed(pub Dismissal);

/// The server refused the command that was sent.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct PendingCommandRejected;

/// The player stepped back a stage with Escape, Back or the close key, and
/// what that put away.
///
/// The reports that close the orders and end a reading carry it, so a page
/// that names what a step back put away never names what an order, a
/// refusal or the board took instead.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SteppedBack {
    /// The orders, back to the unit.
    Orders,
    /// The unit, let go.
    Unit,
}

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
    pub range: MoveRange,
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

/// The menu's caret moved onto an order, or off every order.
#[derive(Message, Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnitActionHighlighted {
    pub index: Option<usize>,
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
        // What the page was last told of the board is forgotten with it, and
        // told again: were the engine still to hold it, a board telling the
        // same, such as a turn with every unit moved in both matches, would
        // tell the page nothing, and End Turn waits on the readiness. An
        // exchange the page was told of is ended by telling it so, as "none"
        // is a message of its own: a board loaded again for the same match
        // keeps the page's, and would show the last seat's aim.
        run_sprite_update(app)
            .init_board_resource::<EmittedUnitActions>()
            .init_board_resource::<EmittedTurnReadiness>()
            .init_resource::<EmittedAttackPreview>()
            .add_systems(
                OnExit(AppState::InGame),
                withdraw_attack_preview.in_set(BoardExit::Forget),
            )
            .init_resource::<SelectedUnit>()
            .init_resource::<MoveRange>()
            .init_resource::<SelectedMoveField>()
            .init_resource::<AttackTargets>()
            .init_resource::<PendingMoveDestination>()
            .init_resource::<PendingAttackConfirmation>()
            .init_resource::<ProposedMovePath>()
            .init_resource::<pointer::PickedUpByRest>()
            .init_resource::<pointer::FrameWhenHandFree>()
            .init_resource::<pointer::ClickOpenedOrders>()
            .init_resource::<PlayUiPhase>()
            .init_resource::<BuildableSites>()
            .init_resource::<OfferedActions>()
            .init_resource::<DropTargets>()
            .init_resource::<KeepClearOfCover>()
            .init_resource::<ReturningTransport>()
            .init_resource::<CommittedCommand>()
            .init_resource::<CommittedWalk>()
            .init_resource::<DestinationRefusals>()
            .init_resource::<ReplayAdvanceLock>()
            // A reading left open, and the position it was still to show, are
            // of the board read: shown on the next, even the same match's
            // loaded again, they would put a moment the page has let go of on
            // it. The steps sent for a board wait for it, and go with it.
            .init_board_resource::<review::BoardReview>()
            .init_board_resource::<review::PendingReviewTransition>()
            .init_resource::<review::ReviewSteps>()
            .add_message::<UnitActionChosen>()
            .add_message::<TargetNamed>()
            .add_message::<crate::features::input::InspectTile>()
            .add_message::<UnitActionDismissed>()
            .add_message::<UnitActionHighlighted>()
            .add_message::<PendingCommandRejected>()
            .add_message::<SteppedBack>()
            // Whether the board is being read or played is settled before
            // anything reads the board, so no frame is half of each. The
            // selection goes on the frame the reading starts, cleared by the
            // play systems' own cleanup before those systems stop running: a
            // unit left lit up would be lit up on a board it is no longer on.
            // A skimmed move is not gone to in the frame the reading starts.
            .add_systems(
                Update,
                (
                    // After the pointer's gestures are read, which read the
                    // board before the steps land, and after a press is
                    // recalled on the board this frame.
                    review::take_review_steps,
                    (cleanup_play_selection, withdraw_turn_readiness)
                        .run_if(review::board_review_started),
                )
                    .chain()
                    .in_set(FrameSet::Step)
                    .in_set(ModeSystems::Play),
            )
            .add_systems(
                Update,
                review::apply_pending_review_transition
                    .in_set(PointerSet::Consume)
                    .in_set(ModeSystems::Play)
                    // Before a walk reads whether the board may step on.
                    .before(crate::modes::replay::navigation::animate_unit_paths)
                    .run_if(review::board_is_under_review),
            )
            // A unit read before the reading began is let go of by Escape,
            // before the readout is told who is being read. The play systems
            // that answer Escape never run in the same frame (a board under
            // review, a board in play), but it is ordered before them anyway,
            // and before the beats.
            .add_systems(
                Update,
                review::let_go_on_escape
                    .in_set(PointerSet::Consume)
                    .in_set(ModeSystems::Play)
                    .before(inspect::follow_selection)
                    .before(PlayOrders)
                    .before(crate::modes::replay::beats::run_action_beats)
                    .run_if(review::board_is_under_review),
            )
            // A drag is claimed before anything can act on it, so the camera
            // never pans a unit and a unit never rides a pan.
            .add_systems(
                Update,
                // A press resting on a unit picks it up before a drag from it
                // is claimed, so the drag carries what the rest picked up.
                (pick_up_on_rest, claim_unit_drag)
                    .chain()
                    .in_set(PointerSet::Claim)
                    .in_set(ModeSystems::Play)
                    // A tap the whole map jumps from is not on the board.
                    .after(crate::features::whole_map::jump_from_the_whole_map)
                    .run_if(not(review::board_is_under_review)),
            )
            // A press reaching for a unit where the board stood before it
            // slid is read on that board, from its first gesture on.
            .add_systems(
                Update,
                pointer::recall_the_board_under_a_press
                    .in_set(PointerSet::Recognize)
                    .in_set(ModeSystems::Play)
                    .before(crate::features::input::recognize_pointer_gestures)
                    .run_if(
                        not(review::board_is_under_review).and_then(pointer::a_slide_is_remembered),
                    ),
            )
            .add_systems(
                Update,
                (
                    // A dismissal heard with a highlight is the last word on
                    // the drop aim. It reads the press on the view the frame
                    // before left, as the camera has not moved yet.
                    (
                        refresh_selection,
                        handle_unit_action_highlighted,
                        handle_unit_action_dismissed.before(CameraSystems::Limits),
                    )
                        .chain(),
                    // What can still be built is settled before a key can walk
                    // to it and before the board can light it.
                    (refresh_buildable_sites, mark_droppable_transports),
                    // The cursor moves before the route follows it, so a key
                    // press draws its step in the frame it was pressed in. Both
                    // read the view after this frame's direct camera input.
                    keyboard::handle_play_keyboard.after(CameraSystems::Input),
                    keyboard::follow_keyboard_cursor
                        .run_if(crate::core::view::viewport_has_area)
                        .before(CameraSystems::Focus),
                    (update_proposed_move_path, aim_drop_at_cursor),
                    // After the camera pans with the drag this releases, and
                    // before it takes focus requests, so one lands in the
                    // frame it is made.
                    (
                        handle_play_pointer_gestures,
                        pointer::answer_named_target,
                        pointer::frame_when_hand_free,
                    )
                        .chain()
                        .after(CameraSystems::Input)
                        .before(CameraSystems::Focus),
                    // An order is placed on the view the camera settled on.
                    handle_unit_action_chosen.after(CameraSystems::Settle),
                    handle_pending_command_rejected,
                    // Before Escape steps back, so it reads what was in hand.
                    // A press lets go of the board before a walk reads
                    // whether it may step on. What the frame's beats commit
                    // is on the board before the selection is checked
                    // against it.
                    (
                        live::stop_follow_on_press
                            .before(crate::modes::replay::navigation::animate_unit_paths),
                        clear_selection_on_escape
                            .after(crate::modes::replay::beats::run_action_beats),
                    )
                        .chain(),
                    // A move carrying an unload is finished before the pass
                    // that retires a moved unit's selection reads it.
                    send_chained_unload,
                    clear_invalid_selection,
                    return_to_transport,
                    // Orders that come back empty turn the destination down.
                    (
                        emit_unit_actions.after(CameraSystems::Settle),
                        show_refused_destinations,
                    )
                        .chain(),
                    (relight_drop_targets, (emit_drop_state, frame_drop_targets)).chain(),
                    (emit_attack_preview, name_tiles_kept_clear_of_orders),
                    (sync_move_range_highlights, sync_buildable_site_highlight),
                    (
                        follow_committed_walk,
                        (
                            sync_destination_ghost,
                            sync_drop_aim_ghost
                                .run_if(resource_exists::<crate::visuals::UiAtlasResource>),
                        ),
                    )
                        .chain(),
                    sync_proposed_path_arrows,
                    (
                        sync_attack_target_reticle
                            .run_if(resource_exists::<crate::visuals::UiAtlasResource>),
                        (animate_attack_target_reticle, animate_refusal_marks)
                            .run_if(resource_exists::<Time>),
                    )
                        .chain(),
                    // A backlog found forgets a skimmed move, and the camera
                    // knows whose turn it watches, before a skimmed step
                    // asks it to follow (see `FrameSet::Apply`).
                    (
                        emit_turn_readiness,
                        live::notice_backlog,
                        apply_pending_live_transition,
                        live::watch_while_others_play,
                    )
                        .chain(),
                )
                    .chain()
                    .in_set(PointerSet::Consume)
                    .in_set(PlayOrders)
                    .in_set(ModeSystems::Play)
                    // A board under review is a board the match has moved on
                    // from. Nothing may be selected on it, and the live match
                    // waits at the edge rather than landing on top of it.
                    .run_if(not(review::board_is_under_review)),
            )
            // After the frame's walks have laid their courses down and its
            // poses have been set, which draw a unit solid.
            .add_systems(
                SpriteUpdate,
                (hide_the_walked_route, fade_the_unit_left_behind).run_if(in_state(GameMode::Game)),
            )
            .add_systems(OnExit(GameMode::Game), cleanup_play_selection)
            // The player's army is framed as the board opens and as their
            // turn begins, before the camera reads this frame's requests. A
            // planner board is everybody's, so it opens as it is.
            .init_board_resource::<turn_view::TurnView>()
            .init_board_resource::<live::LiveFollow>()
            .init_board_resource::<crate::features::camera::CameraTaken>()
            .add_systems(
                Update,
                turn_view::frame_army_on_turn
                    .in_set(PointerSet::Consume)
                    .in_set(ModeSystems::Play)
                    .after(CameraSystems::Limits)
                    .before(CameraSystems::Input)
                    .run_if(
                        crate::core::view::viewport_has_area
                            .and_then(not(review::board_is_under_review))
                            .and_then(not(resource_exists::<crate::modes::planner::PlannerBoard>)),
                    ),
            )
            .add_systems(
                Update,
                lesson::run_lesson
                    .after(review::take_review_steps)
                    .in_set(FrameSet::Step)
                    .in_set(ModeSystems::Play)
                    .run_if(resource_exists::<lesson::Lesson>),
            )
            // The same match sent again takes up the turn and the follow the
            // board before it left.
            .add_systems(
                OnExit(AppState::InGame),
                (turn_view::carry_turn, live::carry_follow).in_set(BoardExit::Carry),
            )
            .add_systems(
                OnEnter(AppState::InGame),
                (turn_view::take_over_turn, live::restore_follow).in_set(BoardEnter::Restore),
            );
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modes::play::feed::LiveFeed;
    use crate::modes::play::test_support::*;
    use awbrn_types::{GraphicalTerrain, PlayerFaction};
    use awvm::semantic::PlayerId;
    use std::sync::{Arc, Mutex};

    /// A live board of match "a" standing at action 4 with one unit yet to
    /// act, and what it tells the page.
    fn live_readiness_board() -> (App, Arc<Mutex<Vec<TurnReadinessChanged>>>) {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        idle_infantry(&mut app, Pos::new(1, 1));
        sync_test_observation(&mut app);
        let post = observed(&app);
        let mut feed = LiveFeed::default();
        feed.play(feed::LiveKey::of("a", &post), 4, post);
        app.insert_resource(feed);
        let told = capture::<TurnReadinessChanged>(&mut app);
        (app, told)
    }

    fn idle_infantry(app: &mut App, at: Pos) {
        spawn_unit(
            app,
            at,
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
    }

    fn observed(app: &App) -> awvm::semantic::Observation {
        app.world()
            .resource::<awbrn_bevy::replay::RecipientObservations>()
            .for_player(&PlayerId::from("0"))
            .unwrap()
            .clone()
    }

    fn offer(app: &mut App, index: u32) {
        let post = observed(app);
        app.world_mut().resource_mut::<LiveFeed>().offer(
            "a",
            index,
            awvm::semantic::ObservedTransition {
                post,
                events: Vec::new(),
            },
        );
    }

    /// What is in hand, and the action it is told as true after.
    fn latest(told: &Mutex<Vec<TurnReadinessChanged>>) -> (usize, Option<u32>) {
        let told = told.lock().unwrap();
        let last = told.last().expect("the page was told");
        (last.idle.len(), last.action)
    }

    /// The page is told of an action before the board draws it. While one
    /// draws the counts go on being told, but as of the last action drawn, so
    /// a turn cannot be ended on the board the opponent's moves have yet to
    /// reach.
    #[test]
    fn readiness_names_the_last_action_drawn_while_others_wait() {
        let (mut app, told) = live_readiness_board();
        app.update();
        assert_eq!(latest(&told), (1, Some(4)));

        // Action 5 is on the board and its walk is still going; 6 waits.
        let walk = app.world_mut().spawn_empty().id();
        offer(&mut app, 5);
        app.world_mut().resource_mut::<LiveFeed>().next().unwrap();
        offer(&mut app, 6);
        app.world_mut()
            .resource_mut::<ReplayAdvanceLock>()
            .hold_for_test(walk);
        idle_infantry(&mut app, Pos::new(3, 3));
        for _ in 0..3 {
            app.update();
            assert_eq!(latest(&told), (2, Some(4)));
        }

        app.world_mut()
            .resource_mut::<ReplayAdvanceLock>()
            .release_for(walk);
        for _ in 0..3 {
            app.update();
        }
        assert_eq!(latest(&told), (2, Some(6)));
    }

    /// The page draws what is left to move, so it is told each unit's kind and
    /// tile, from the top of the map down.
    #[test]
    fn readiness_lists_the_units_yet_to_act_in_reading_order() {
        let (mut app, told) = live_readiness_board();
        idle_infantry(&mut app, Pos::new(3, 0));
        app.update();
        let idle = |x, y| IdleUnit {
            unit: awvm::ruleset::UnitKind::Infantry,
            x,
            y,
        };
        assert_eq!(
            told.lock().unwrap().last().unwrap().idle,
            [idle(3, 0), idle(1, 1)]
        );
    }

    /// A number the host skipped is passed: the board stands at the next one,
    /// and says so, rather than leaving the page waiting for the one lost.
    #[test]
    fn readiness_passes_a_skipped_action() {
        let (mut app, told) = live_readiness_board();
        app.update();
        offer(&mut app, 7);
        app.update();
        app.update();
        assert_eq!(latest(&told), (1, Some(7)));
    }

    /// A reconnect lays the match again further on: nothing is told as drawn
    /// between the board asked for and the board laid.
    #[test]
    fn readiness_waits_for_the_board_a_reconnect_lays() {
        let (mut app, told) = live_readiness_board();
        app.update();
        app.world_mut().resource_mut::<LiveFeed>().stop();
        app.update();
        assert_eq!(latest(&told), (1, None));

        let post = observed(&app);
        app.world_mut().resource_mut::<LiveFeed>().play(
            feed::LiveKey::of("a", &post),
            9,
            post.clone(),
        );
        app.update();
        assert_eq!(latest(&told), (1, Some(9)));
    }

    /// A board being read is no board to end a turn on, and is not one again
    /// until the match stands on it, moves made meanwhile and all. A landing
    /// plays its moment first.
    #[test]
    fn readiness_is_withdrawn_while_the_board_is_read() {
        use review::{ReviewStep, ask_review};

        let (mut app, told) = live_readiness_board();
        app.update();
        ask_review(app.world_mut(), 0, ReviewStep::Enter);
        app.update();
        assert_eq!(latest(&told), (1, None));
        offer(&mut app, 5);
        app.update();
        assert_eq!(latest(&told), (1, None));

        let walk = app.world_mut().spawn_empty().id();
        app.world_mut()
            .resource_mut::<ReplayAdvanceLock>()
            .hold_for_test(walk);
        ask_review(app.world_mut(), 0, ReviewStep::Exit);
        for _ in 0..3 {
            app.update();
            assert_eq!(latest(&told), (1, None), "the moment read still plays");
        }
        app.world_mut()
            .resource_mut::<ReplayAdvanceLock>()
            .release_for(walk);
        for _ in 0..3 {
            app.update();
        }
        assert_eq!(latest(&told), (1, Some(5)));
    }

    /// A board of no live match, as the planner's, has no action to name.
    #[test]
    fn readiness_off_a_live_match_names_no_action() {
        let (mut app, told) = live_readiness_board();
        app.world_mut().remove_resource::<LiveFeed>();
        app.update();
        assert_eq!(latest(&told), (1, None));
    }

    /// A board sent again to keep its view, in the very frame a reload
    /// would open: the request is taken as the frame begins, so the game is
    /// left before the reload can open, and it hands on what it was handed,
    /// whole. The board after it opens with what the player had: their turn
    /// framed, or, for a watcher, the camera they took.
    #[test]
    fn a_board_sent_again_as_a_reload_opens_keeps_its_view() {
        use crate::core::board_scope::HandedTurn;
        use crate::features::camera::{CameraCommand, CameraTaken};
        use crate::loading::BoardLoading;
        use crate::modes::replay::presentation::ReplayAdvanceLock;
        use awbrn_bevy::replay::{ReplayPlayerRegistry, ReplayState, ReplayViewpoint};

        let sent_again_as_it_opens = |watching: bool| {
            let mut app = play_test_app();
            app.add_message::<CameraCommand>();
            app.init_resource::<crate::features::camera::BoardHome>();
            app.init_resource::<crate::features::camera::CameraMotion>();
            app.init_resource::<ReplayAdvanceLock>();
            app.init_resource::<BoardLoading>();
            set_plain_map(&mut app, 5, 5);
            spawn_unit(
                &mut app,
                Pos::new(1, 1),
                awbrn_types::Unit::Infantry,
                PlayerFaction::OrangeStar,
                true,
                Some(1),
            );
            let me = PlayerId::from("me");
            let mut registry = ReplayPlayerRegistry::default();
            registry.add_player(me.clone(), PlayerFaction::OrangeStar, 0);
            let viewpoint = if watching {
                ReplayViewpoint::Spectator
            } else {
                ReplayViewpoint::Player(me.clone())
            };
            let state = ReplayState {
                active_player_id: Some(me.clone()),
                ..ReplayState::default()
            };
            let day = u64::from(state.day);
            app.insert_resource(registry)
                .insert_resource(viewpoint)
                .insert_resource(state)
                .insert_resource(crate::core::view::Viewport::from_physical(320, 240, 1.0));
            // The reload about to open was handed the other seat's turn with
            // the camera taken as the player's came, so that it would frame
            // nothing; or, for a watcher, this same turn with the camera
            // taken, which stays theirs.
            let handed = if watching {
                HandedTurn {
                    turn_before: Some(me.clone()),
                    day_before: Some(day),
                    camera_taken: true,
                    ..HandedTurn::default()
                }
            } else {
                HandedTurn {
                    turn_before: Some(PlayerId::from("rival")),
                    camera_taken: true,
                    taken_as_turn_came: true,
                    ..HandedTurn::default()
                }
            };
            app.world_mut().resource_mut::<turn_view::TurnView>().handed = Some(handed.clone());
            // The board sent again is taken as the frame begins.
            app.world_mut()
                .resource_mut::<NextState<AppState>>()
                .set(AppState::Loading);
            app.update();
            assert_eq!(
                app.world().resource::<HandedTurn>().clone(),
                handed,
                "watching: {watching}: the reload, never opened, hands on what it was handed"
            );

            // The board sent again is entered, and opens.
            app.world_mut()
                .resource_mut::<BoardLoading>()
                .begin(0, true, true);
            app.world_mut().resource_mut::<BoardLoading>().finish();
            app.world_mut()
                .resource_mut::<NextState<AppState>>()
                .set(AppState::InGame);
            app.update();
            app.update();
            app
        };

        // The player's turn came while the camera was taken: left alone.
        let mut app = sent_again_as_it_opens(false);
        let framed = app
            .world_mut()
            .resource_mut::<Messages<CameraCommand>>()
            .drain()
            .filter(|command| matches!(command, CameraCommand::Frame { .. }))
            .count();
        assert_eq!(framed, 0);
        assert!(app.world().resource::<turn_view::TurnView>().has_opened());

        // A watcher keeps the camera they took for the rest of the turn.
        let app = sent_again_as_it_opens(true);
        assert!(app.world().resource::<CameraTaken>().is_taken());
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

        press_key(&mut app, KeyCode::KeyE);
        assert_eq!(
            app.world()
                .resource::<crate::features::input::KeyboardCursor>()
                .0,
            Some(Pos::new(1, 1)),
            "the walk stops on a transport that can still drop"
        );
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
        let range = app.world().resource::<MoveRange>().clone();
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
        let range = app.world().resource::<MoveRange>().clone();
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
        let mut feed = LiveFeed::default();
        feed.push_next(awvm::semantic::ObservedTransition {
            post: observation,
            events: Vec::new(),
        });
        app.world_mut().insert_resource(feed);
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
}
