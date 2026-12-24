use super::production::{close_production_options, emit_production_options};
use super::{
    AttackTargets, BoardAnswers, DropTargets, HoverState, MoveRange, PendingAttackConfirmation,
    PlaySelectionState, PlayUiPhase, PlayUnitSelectionParams, PointerPolicy,
    ProductionOptionsParams, ProposedMovePath, SelectableUnit, SelectedUnit, TargetNamed,
    UnitActionChosen, can_act_in_place, clear_selection_state, confirm_selected_destination,
    field_path, field_route_cost, frame_selection, orthogonal_neighbors, pick_up,
    return_to_unit_selected, select_unit, selectable_unit_at,
};
use crate::core::coords::{TILE_SIZE, tile_center_world_position};
use crate::core::view::ViewTransform;
use crate::features::camera::{CameraCut, FrameBoardOn};
use crate::features::event_bus::RefusalReason;
use crate::features::input::{
    BoardCursor, BoardPoint, BoardProjection, DragOwner, KeyboardCursor, PointerGesture,
    PointerGestureKind, PointerIsCoarse, PointerState, ReturnToTouchFloor,
};
use crate::features::whole_map::WholeMap;
use awbrn_bevy::world::GameMap;
use awbrn_map::Pos;
use bevy::prelude::*;
use std::time::Duration;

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
            let center = tile_center_world_position(candidate, game_map).to_vec2();
            let distance = world.distance(center);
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

/// How long a press must rest on a unit before a drag from it carries the
/// unit rather than the board.
pub(crate) const LONG_PRESS_TO_GRAB: Duration = Duration::from_millis(250);

/// Whether a drag carries a unit rather than panning the board.
///
/// A drag pans, because a board is dragged far more often than a unit is, and
/// on a phone nearly every press lands on some unit. It carries the unit only
/// when it starts on the unit already in hand, or when the press rested on a
/// unit for [`LONG_PRESS_TO_GRAB`] before it moved. Mouse and finger share the
/// rule. This is the one place the rule is made.
fn drag_grabs_unit(starts_on_selected: bool, held: Duration) -> bool {
    starts_on_selected || held >= LONG_PRESS_TO_GRAB
}

/// A press resting on a unit, and what came of it.
#[derive(Resource, Debug, Default)]
pub(crate) struct PickedUpByRest {
    /// The press has rested long enough, and been answered; it is not asked
    /// again while it lasts.
    answered: bool,
    /// It picked a unit up, so its release is not a second tap on the unit
    /// in hand.
    swallow_release: bool,
    /// It picked a unit up with a finger, whose range is brought into view
    /// once the finger lifts: never under it, where the board sliding would
    /// carry the unit away from the finger about to drag it.
    frame_on_release: bool,
}

/// How long the hand stays off the board, after a finger picks a unit up,
/// before the board slides to bring its range into view.
///
/// Long enough for most tap-then-drags a finger moves a unit with: a board
/// that slid at the lift would carry the unit out from under the finger
/// coming back down for it. What of the range is in view lights at once, so
/// the wait costs little. A thumb slower than this is caught by
/// [`recall_the_board_under_a_press`].
pub(crate) const FRAME_WHEN_HAND_FREE: Duration = Duration::from_millis(450);

/// How long after the board has slid to frame a range a press may still
/// reach for the unit where it stood before.
pub(crate) const RECALL_AFTER_SLIDE: Duration = Duration::from_millis(250);

/// How soon after a click opens the orders on a target a second click on it
/// is the same click bounced, as a double-click is: the second click that
/// fires is a second answer, after the orders have been seen.
pub(crate) const BOUNCED_CLICK: Duration = Duration::from_millis(300);

/// The target a mouse's click last opened the orders on, and the board clock
/// when it did; see [`BOUNCED_CLICK`]. Without a clock there is nothing to
/// time, and nothing is held.
#[derive(Resource, Debug, Default)]
pub(crate) struct ClickOpenedOrders(Option<(Pos, Duration)>);

/// The unit a finger picked up, whose range is framed once the hand is free:
/// [`FRAME_WHEN_HAND_FREE`] with no press on the board.
///
/// The next press decides instead: a drag from the unit carries it as the
/// board stands, a tap answers it, a pan is the player moving the board
/// themselves. None of them wants the board to slide after.
///
/// Once the board has slid, it remembers where it stood for a while, so a
/// press aimed at the unit where it was is still taken as on the unit.
#[derive(Resource, Debug, Default)]
pub(crate) struct FrameWhenHandFree {
    waiting: Option<HandFreeFrame>,
    slid: Option<SlidFrame>,
}

#[derive(Debug, Clone, Copy)]
struct HandFreeFrame {
    unit: Pos,
    /// The board clock when the hand was first seen free.
    since: Option<Duration>,
}

/// A frame the board has slid to, and the board it slid from.
#[derive(Debug, Clone, Copy)]
struct SlidFrame {
    unit: Pos,
    /// The view before the slide.
    before: ViewTransform,
    /// The camera has been seen to head away from `before`: until then the
    /// frame may have asked for no move at all.
    moved: bool,
    /// The board clock past which a press no longer reaches back: set once
    /// the slide has stopped.
    until: Option<Duration>,
}

impl FrameWhenHandFree {
    /// Frame the range of the unit at `unit` once the hand is free.
    pub(super) fn ask(&mut self, unit: Pos) {
        self.waiting = Some(HandFreeFrame { unit, since: None });
        self.slid = None;
    }
}

/// Whether `unit` is in hand with nowhere chosen yet.
fn in_hand(unit: Pos, phase: &PlayUiPhase, selected: &SelectedUnit) -> bool {
    *phase == PlayUiPhase::UnitSelected && selected.0.is_some_and(|s| s.origin == unit)
}

/// Frame the range of the unit a finger picked up, once the hand has been
/// free long enough; see [`FrameWhenHandFree`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn frame_when_hand_free(
    mut frame: ResMut<FrameWhenHandFree>,
    pointer: Option<Res<PointerState>>,
    time: Option<Res<Time>>,
    phase: Res<PlayUiPhase>,
    selected: Res<SelectedUnit>,
    move_range: Res<MoveRange>,
    whole_map: Option<Res<WholeMap>>,
    camera: CameraCut<'_>,
    game_map: Res<GameMap>,
    mut focus: MessageWriter<FrameBoardOn>,
) {
    let Some(waiting) = frame.waiting.as_mut() else {
        return;
    };
    // Only a unit still in hand with nowhere chosen is framed; and a new
    // press is the player's next word, which the frame would talk over, as
    // the whole map is a view the player asked for since.
    if !in_hand(waiting.unit, &phase, &selected)
        || pointer.is_some_and(|pointer| pointer.pressing())
        || whole_map.is_some_and(|whole_map| whole_map.is_open())
    {
        frame.waiting = None;
        return;
    }
    let now = time.map_or(Duration::ZERO, |time| time.elapsed());
    if now.saturating_sub(*waiting.since.get_or_insert(now)) < FRAME_WHEN_HAND_FREE {
        return;
    }
    let unit = waiting.unit;
    frame.waiting = None;
    // A board already on its way somewhere has no one place to go back to.
    frame.slid = (!camera.is_flying()).then(|| SlidFrame {
        unit,
        before: camera.view(),
        moved: false,
        until: None,
    });
    frame_selection(
        unit,
        move_range.tiles.keys().copied(),
        &game_map,
        &mut focus,
    );
}

/// Whether the board has slid to frame a range and still remembers where it
/// stood: the only time [`recall_the_board_under_a_press`] has work.
pub(crate) fn a_slide_is_remembered(frame: Option<Res<FrameWhenHandFree>>) -> bool {
    frame.is_some_and(|frame| frame.slid.is_some())
}

/// Put the board back under a press that reaches for the unit where it was
/// before the board slid to frame its range.
///
/// A thumb coming back for the unit it just picked up can land as the board
/// starts to slide, or just after. A press that starts while the board
/// slides, or within [`RECALL_AFTER_SLIDE`] of its stopping, is read against
/// the board as it stood: on the unit's tile there, the slide is undone at
/// once, so the press starts on the unit, a drag carries it, and the route
/// follows the finger. Anywhere else, the press is on the board it sees.
///
/// It runs before the press is recognized, so every gesture of the press
/// is read on the board put back.
#[allow(clippy::too_many_arguments)]
pub(crate) fn recall_the_board_under_a_press(
    mut frame: ResMut<FrameWhenHandFree>,
    mut buttons: MessageReader<bevy::input::mouse::MouseButtonInput>,
    mut touches: MessageReader<TouchInput>,
    pointer_at: Res<crate::core::view::PointerPosition>,
    pointer: Option<Res<PointerState>>,
    time: Option<Res<Time>>,
    hand: (Res<PlayUiPhase>, Res<SelectedUnit>),
    whole_map: Option<Res<WholeMap>>,
    board: (Res<crate::core::view::Viewport>, Res<GameMap>),
    mut camera: CameraCut<'_>,
) {
    let pressed_at = buttons
        .read()
        .filter(|press| {
            press.button == MouseButton::Left && press.state == bevy::input::ButtonState::Pressed
        })
        .find_map(|_| pointer_at.0);
    let mut started = touches
        .read()
        .filter(|touch| touch.phase == bevy::input::touch::TouchPhase::Started);
    let touched_at = started.next().map(|touch| touch.position);
    // Two fingers down at once are a pinch, not a reach for the unit.
    let pinching = started.next().is_some();
    let Some(slid) = frame.slid.as_mut() else {
        return;
    };
    let now = time.map_or(Duration::ZERO, |time| time.elapsed());
    let (phase, selected) = (&hand.0, &hand.1);
    // The whole map has a tap of its own, and its view is not the slide's.
    if !in_hand(slid.unit, phase, selected)
        || slid.until.is_some_and(|until| now > until)
        || whole_map.is_some_and(|whole_map| whole_map.is_open())
        || pinching
    {
        frame.slid = None;
        return;
    }
    // A frame that asked for no move leaves nothing to put back.
    if !slid.moved {
        if camera.destination() == slid.before {
            frame.slid = None;
            return;
        }
        slid.moved = true;
    }
    // The slide keeps the scale: a zoom since is a view the player asked
    // for, which a press does not undo.
    if camera.destination().scale != slid.before.scale {
        frame.slid = None;
        return;
    }
    // A second finger is a pinch, not a reach for the unit.
    let press = touched_at
        .or(pressed_at)
        .filter(|_| !pointer.is_some_and(|pointer| pointer.pressing()));
    let Some(press) = press else {
        if slid.until.is_none() && !camera.is_flying() {
            slid.until = Some(now + RECALL_AFTER_SLIDE);
        }
        return;
    };
    let (viewport, game_map) = (&board.0, &board.1);
    let before = slid.before;
    let on_unit = crate::core::coords::LogicalPx::from_window_position(press)
        .to_world(viewport, &before)
        .and_then(|world| world.to_map_position(game_map))
        .is_some_and(|tile| tile.position() == slid.unit);
    frame.slid = None;
    if on_unit {
        camera.cut_to(before);
    }
}

/// Pick up the unit a press rests on, where a tap would pick it up.
///
/// A press that rests for [`LONG_PRESS_TO_GRAB`] where a tap would pick a unit
/// up picks it up there and then, so the range lights up at the moment a drag
/// from it stops panning and starts carrying: the board answers before the
/// finger moves. It does so only where the tap would, so a slow tap and a
/// quick one never differ; see [`tap_would_pick_up`]. It runs before
/// [`claim_unit_drag`], so a drag that starts from the unit just picked up
/// carries it. The board holds still while the press lasts, and a finger's
/// pick-up is framed when it lifts.
pub(crate) fn pick_up_on_rest(
    mut gestures: MessageReader<PointerGesture>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut selection: PlaySelectionState<'_>,
    production_options: ProductionOptionsParams<'_>,
    pointer: Option<Res<PointerState>>,
    mut rest: ResMut<PickedUpByRest>,
    jump: crate::features::whole_map::WholeMapJump,
) {
    let pointer = pointer.as_deref();
    match pointer.and_then(PointerState::resting) {
        Some(press) if press.rested >= LONG_PRESS_TO_GRAB => {
            // A finger on the whole map jumps where it lifts, whatever it
            // rested on.
            if !std::mem::replace(&mut rest.answered, true)
                && !jump.takes(press.coarse)
                && let Some(point) = press.point
                && selection
                    .selected
                    .0
                    .is_none_or(|selected| selected.origin != point.tile())
                && let Some(selectable) = tap_would_pick_up(point, &unit_selection, &selection)
                && selectable.field.is_some()
            {
                close_production_options(production_options.sink.as_deref());
                pick_up(selectable, &unit_selection, &mut selection);
                rest.swallow_release = true;
                rest.frame_on_release = press.coarse;
            }
        }
        // A press that has not rested long yet is a new one.
        Some(_) => *rest = PickedUpByRest::default(),
        None => rest.answered = false,
    }

    let (mut tapped, mut dropped) = (false, false);
    for gesture in gestures.read() {
        match gesture.kind {
            PointerGestureKind::Tap => tapped = true,
            // A drag from the unit picked up carries it; its release is a drop.
            PointerGestureKind::DragStart => rest.swallow_release = false,
            PointerGestureKind::DragEnd => dropped = true,
            PointerGestureKind::DragCancel => rest.frame_on_release = false,
            _ => {}
        }
    }
    // The press that picked a unit up ended without a tap for its release to
    // be read as: it dragged, or a second finger or a cancel took it away.
    if !tapped && !pointer.is_some_and(PointerState::pressing) {
        rest.swallow_release = false;
        // Nor a drop: a second finger took it away, to pinch.
        if !dropped {
            rest.frame_on_release = false;
        }
    }
}

/// Decide what the drag beginning under this pointer is for.
///
/// The question is settled when the drag starts, from the tile the press
/// landed on and how long it rested there; see [`drag_grabs_unit`].
pub(crate) fn claim_unit_drag(
    mut gestures: MessageReader<PointerGesture>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut owner: ResMut<DragOwner>,
    mut selection: PlaySelectionState<'_>,
    pointer: Option<Res<PointerState>>,
) {
    for gesture in gestures.read() {
        // Only the beginning of a drag decides anything. Releasing the claim
        // belongs to the system that handles the release, or the route would be
        // handed back to the hover preview before the drag had been read.
        if gesture.kind == PointerGestureKind::DragStart {
            let tile = gesture.tile();
            let starts_on_selected = tile.is_some()
                && selection
                    .selected
                    .0
                    .is_some_and(|selected| Some(selected.origin) == tile);
            let rested = pointer
                .as_deref()
                .map(PointerState::drag_rest)
                .unwrap_or_default();
            // A finger that stopped a glide pans if it drags; see
            // [`PointerState::caught_a_glide`].
            let caught = pointer.as_deref().is_some_and(PointerState::caught_a_glide);
            let claimed = *selection.phase != PlayUiPhase::AwaitingServer
                && !caught
                && drag_grabs_unit(starts_on_selected, rested)
                && tile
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

/// The unit a tap at `point` would pick up, when picking one up is what a tap
/// there would do. It asks the questions [`handle_tap`] asks first: a tile
/// that answers the unit in hand (a destination, a load, a join, a target, a
/// drop) is that answer, not a unit to pick up.
fn tap_would_pick_up(
    point: BoardPoint,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &PlaySelectionState<'_>,
) -> Option<SelectableUnit> {
    let tapped = point.tile();
    if *selection.phase == PlayUiPhase::AwaitingServer {
        return None;
    }
    if *selection.phase == PlayUiPhase::DestinationSelected
        && selection.drop.row.is_some()
        && (selection.drop.tiles.contains(&tapped) || selection.drop.armed.is_some())
    {
        return None;
    }
    if let Some(selected) = selection.selected.0 {
        if attack_approach(
            tapped,
            &selection.proposed_path.path,
            &selection.attack_targets,
            selection.move_field.0.as_ref(),
        )
        .is_some()
        {
            return None;
        }
        let destination = resolve_tap_target(
            tapped,
            Some(point.world()),
            &selection.move_range,
            &unit_selection.game_map,
            Some(selected.origin),
        );
        let in_the_way = selectable_in_the_way(tapped, unit_selection, selection);
        if in_the_way.is_some() || tap_reaches(destination, selected, unit_selection, selection) {
            return in_the_way;
        }
    }
    selectable_unit_at(tapped, unit_selection)
}

/// The ready unit on `tapped` that the unit in hand can only pass. No order
/// ends there, so a press on it can only mean picking it up.
fn selectable_in_the_way(
    tapped: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &PlaySelectionState<'_>,
) -> Option<SelectableUnit> {
    (selection.move_range.pass_through.contains_key(&tapped))
        .then(|| selectable_unit_at(tapped, unit_selection))
        .flatten()
}

/// Whether a tap on `destination` answers the unit in hand with it.
fn tap_reaches(
    destination: Pos,
    selected: super::SelectedUnitSelection,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &PlaySelectionState<'_>,
) -> bool {
    if destination == selected.origin {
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
    }
}

/// Pick a unit up from a press on it, and on a coarse pointer bring its range
/// into view once the hand is free. The press has lifted: a tap.
fn pick_up_and_frame(
    selectable: SelectableUnit,
    coarse: bool,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    selection: &mut PlaySelectionState<'_>,
    frame: &mut FrameWhenHandFree,
) {
    let origin = selectable.origin;
    pick_up(selectable, unit_selection, selection);
    if coarse {
        frame.ask(origin);
    }
}

/// Bring the range of the unit in hand into view once the hand is free.
fn frame_in_hand(selection: &PlaySelectionState<'_>, frame: &mut FrameWhenHandFree) {
    if let Some(selected) = selection.selected.0 {
        frame.ask(selected.origin);
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_play_pointer_gestures(
    mut gestures: MessageReader<PointerGesture>,
    projection: BoardProjection<'_>,
    mut policy: PointerPolicy<'_>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    production_options: ProductionOptionsParams<'_>,
    mut answers: BoardAnswers<'_>,
    mut selection: PlaySelectionState<'_>,
    mut picked: ResMut<PickedUpByRest>,
) {
    for gesture in gestures.read() {
        match gesture.kind {
            PointerGestureKind::Tap => {
                // The press that picked a unit up by resting on it has done
                // what it came to do, and the finger is off the board now.
                if std::mem::take(&mut picked.swallow_release) {
                    if std::mem::take(&mut picked.frame_on_release) {
                        frame_in_hand(&selection, &mut policy.frame);
                    }
                    continue;
                }
                let Some(point) = gesture.board else {
                    continue;
                };
                handle_tap(
                    TileAnswer {
                        tile: point.tile(),
                        world: Some(point.world()),
                        coarse: gesture.coarse,
                        lets_go: true,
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
                extend_drag_route(gesture.tile(), &mut selection);
            }
            PointerGestureKind::DragEnd => {
                if *policy.owner == DragOwner::Unit {
                    finish_drag(gesture.tile(), &unit_selection, &mut selection);
                }
                *policy.owner = DragOwner::Camera;
                // A unit a finger picked up and put back where it was is
                // still in hand: framed once the hand is free.
                if std::mem::take(&mut picked.frame_on_release) {
                    frame_in_hand(&selection, &mut policy.frame);
                }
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
    /// Whether an answer on open ground past the unit's reach lets go of it.
    /// A press does, as clicking off a unit's range does on AWBW: a mouse has
    /// no other way to. The keyboard has Escape for that, so its confirm on
    /// a tile out of reach is a cursor that went a step too far, and the
    /// unit stays in hand while the board says why it will not go there.
    pub(crate) lets_go: bool,
}

/// Answer a tile the player named, however they named it.
///
/// A tap, and the keyboard's confirm, are the same answer about the same tile,
/// so they are the same code. `world` is where the press actually landed, which
/// only a pointer can miss with; the keyboard names a tile exactly and passes
/// none.
pub(super) fn handle_tap(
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
        lets_go,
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
            // No single press fires: the first holds the aim on a target, and a
            // second on the same target fires. The keyboard's cursor aims as it
            // moves, so its one confirm fires.
            let was_aimed = selection.proposed_path.attack_intent == Some(tapped);
            let orders_open_on_it = *selection.phase == PlayUiPhase::DestinationSelected
                && selection
                    .pending_destination
                    .0
                    .as_ref()
                    .is_some_and(|pending| pending.attack_intent == Some(tapped));
            // A mouse's double-click on a target is one click to the eye: the
            // second press lands before the orders are seen.
            // The board reads a press a frame after it comes, so the press
            // may have come as early as the last frame began.
            let clicked = !coarse && world.is_some();
            let now = policy.time.as_ref().map(|time| time.elapsed());
            let earliest =
                (policy.time.as_ref()).map(|time| time.elapsed().saturating_sub(time.delta()));
            if clicked
                && orders_open_on_it
                && let (Some(earliest), Some((at, opened))) = (earliest, policy.opened.0)
                && at == tapped
                && earliest.saturating_sub(opened) < BOUNCED_CLICK
            {
                return;
            }
            policy.opened.0 = now
                .filter(|_| clicked && !orders_open_on_it)
                .map(|now| (tapped, now));
            let fires = if clicked {
                orders_open_on_it
            } else {
                was_aimed
            };
            aim_from(tapped, approach, selection);
            if coarse && !was_aimed {
                return;
            }
            if fires {
                answers.confirmation.0 = Some(tapped);
            }
            confirm_selected_destination(approach, unit_selection, selection);
            return;
        }

        let destination = resolve_tap_target(
            tapped,
            world,
            &selection.move_range,
            &unit_selection.game_map,
            Some(selected.origin),
        );

        let in_the_way = selectable_in_the_way(tapped, unit_selection, selection);
        if in_the_way.is_none() && tap_reaches(destination, selected, unit_selection, selection) {
            // A tile too small to hit is a tile too small to commit to. The
            // selection survives and the board comes back up to a size the
            // finger can work at.
            if coarse && policy.view.is_below_touch_floor() {
                policy.floor.write(ReturnToTouchFloor { tile: tapped });
                return;
            }

            // A tile to go to answers in place of a target aimed at before.
            selection.proposed_path.attack_intent = None;
            confirm_selected_destination(destination, unit_selection, selection);
            return;
        }

        // Picking up a different unit is a change of subject, not a mistake.
        if let Some(selectable) = in_the_way.or_else(|| selectable_unit_at(tapped, unit_selection))
        {
            pick_up_and_frame(
                selectable,
                coarse,
                unit_selection,
                selection,
                &mut policy.frame,
            );
            return;
        }

        // A tap on the open board with a destination already proposed steps
        // back to the unit rather than dropping it. Only a tap made with
        // nothing proposed lets go.
        if *selection.phase == PlayUiPhase::DestinationSelected {
            return_to_unit_selected(selection);
        } else if lets_go {
            clear_selection_state(selection);
        } else {
            selection
                .refusals
                .0
                .push((tapped, RefusalReason::OutOfRange));
        }
        return;
    }

    if let Some(selectable) = selectable_unit_at(tapped, unit_selection) {
        close_production_options(production_options.sink.as_deref());
        pick_up_and_frame(
            selectable,
            coarse,
            unit_selection,
            selection,
            &mut policy.frame,
        );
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

/// Aim the unit in hand at `target`, keeping a route that already ends at the
/// tile it would fire from.
fn aim_from(target: Pos, approach: Pos, selection: &mut PlaySelectionState<'_>) {
    selection.proposed_path.attack_intent = Some(target);
    if selection.proposed_path.path.last() != Some(&approach) {
        selection.proposed_path.path = selection
            .move_field
            .0
            .as_ref()
            .and_then(|field| field_path(field, approach))
            .unwrap_or_default();
    }
}

/// Hold the aim on a target named on the list of those in reach, or fire on
/// it: what a press on it, and a second, do on the board.
pub(crate) fn answer_named_target(
    mut named: MessageReader<TargetNamed>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut confirmation: ResMut<PendingAttackConfirmation>,
    mut cursor: ResMut<KeyboardCursor>,
    mut selection: PlaySelectionState<'_>,
) {
    let Some(TargetNamed { target, fires }) = named.read().last().copied() else {
        return;
    };
    if *selection.phase == PlayUiPhase::AwaitingServer || selection.selected.0.is_none() {
        return;
    }
    let Some(approach) = attack_approach(
        target,
        &selection.proposed_path.path,
        &selection.attack_targets,
        selection.move_field.0.as_ref(),
    ) else {
        return;
    };
    aim_from(target, approach, &mut selection);
    // Enter answers the aim until the arrows go elsewhere.
    cursor.set_if_neq(KeyboardCursor(None));
    if fires {
        confirmation.0 = Some(target);
    }
    confirm_selected_destination(approach, &unit_selection, &mut selection);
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
pub(super) fn attack_approach(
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

    confirm_selected_destination(destination, unit_selection, selection);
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

        // Crossing the drawn route again closes a loop; the route is cut back
        // to the earlier visit, as AW does. A route over one tile twice would
        // also lay two pieces of arrow on it at one depth.
        let candidate = without_loops(candidate);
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

/// `route` with every loop taken out: a tile met again cuts the route back to
/// where it was first met.
fn without_loops(route: Vec<Pos>) -> Vec<Pos> {
    let mut kept: Vec<Pos> = Vec::with_capacity(route.len());
    for tile in route {
        match kept.iter().position(|seen| *seen == tile) {
            Some(first) => kept.truncate(first + 1),
            None => kept.push(tile),
        }
    }
    kept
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
    let extended = field_path(field, destination).and_then(|route| {
        let endpoint = *prefix.last().unwrap_or(&origin);
        let endpoint_index = route.iter().position(|position| *position == endpoint)?;
        // The way on can come back over the drawn part; that loop is cut, as
        // it is while drawing.
        let candidate = without_loops(
            prefix
                .iter()
                .copied()
                .chain(route.into_iter().skip(endpoint_index + 1))
                .collect(),
        );
        field_route_cost(field, &candidate).map(|_| candidate)
    });
    if let Some(route) = extended {
        // A cut into the drawn part shortens it too, so drawing again goes
        // on from the route shown.
        let kept = route[1..]
            .iter()
            .zip(&proposed.drawn_path)
            .take_while(|(shown, drawn)| shown == drawn)
            .count();
        proposed.drawn_path.truncate(kept);
        proposed.path = route;
    } else {
        proposed.path = field_path(field, destination).unwrap_or_default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::event_bus::{EventSink, PostMoveAction, UnitActionsChanged, UnitOrder};
    use crate::modes::play::test_support::*;
    use crate::modes::play::{
        PendingMoveDestination, PendingMoveDestinationSelection, SelectedMoveField,
    };
    use awbrn_bevy::world::FriendlyFactions;
    use awbrn_map::Dimensions;
    use awbrn_map::Tile;
    use awbrn_types::{GraphicalTerrain, PlayerFaction};
    use std::sync::{Arc, Mutex};

    #[test]
    fn a_loop_is_cut_back_to_the_first_visit() {
        let at = |x, y| Pos::new(x, y);
        assert_eq!(
            without_loops(vec![
                at(2, 2),
                at(3, 2),
                at(4, 2),
                at(4, 3),
                at(3, 3),
                at(3, 2)
            ]),
            [at(2, 2), at(3, 2)]
        );
        assert_eq!(
            without_loops(vec![
                at(2, 2),
                at(3, 2),
                at(3, 3),
                at(2, 3),
                at(2, 2),
                at(1, 2)
            ]),
            [at(2, 2), at(1, 2)],
            "through the start too"
        );
        assert_eq!(
            without_loops(vec![at(0, 0), at(1, 0)]),
            [at(0, 0), at(1, 0)]
        );
    }

    /// Going on from a drawn route without Shift can come back over it too;
    /// that loop is cut, and the drawn part with it.
    #[test]
    fn a_route_on_from_the_drawn_part_drops_the_loop() {
        let mut app = keyboard_board(8, 8);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        press_key(&mut app, KeyCode::KeyE);
        press_key(&mut app, KeyCode::Enter);
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::ShiftLeft);
        for key in [KeyCode::ArrowRight, KeyCode::ArrowDown, KeyCode::ArrowLeft] {
            press_key(&mut app, key);
            app.world_mut()
                .resource_mut::<ButtonInput<KeyCode>>()
                .clear_just_pressed(KeyCode::ShiftLeft);
        }
        assert_eq!(
            app.world().resource::<ProposedMovePath>().path,
            [
                Pos::new(2, 2),
                Pos::new(3, 2),
                Pos::new(3, 3),
                Pos::new(2, 3)
            ]
        );
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .release(KeyCode::ShiftLeft);

        press_key(&mut app, KeyCode::ArrowRight);
        let proposed = app.world().resource::<ProposedMovePath>();
        assert_eq!(
            proposed.path,
            [Pos::new(2, 2), Pos::new(3, 2), Pos::new(3, 3)]
        );
        assert_eq!(proposed.drawn_path, [Pos::new(3, 2), Pos::new(3, 3)]);
    }

    /// A drawn route that crosses itself is cut back to the earlier visit,
    /// so no tile of it holds two pieces of arrow.
    #[test]
    fn a_drawn_route_crossing_itself_drops_the_loop() {
        let mut app = keyboard_board(8, 8);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        press_key(&mut app, KeyCode::KeyE);
        press_key(&mut app, KeyCode::Enter);
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::ShiftLeft);
        for key in [
            KeyCode::ArrowRight,
            KeyCode::ArrowRight,
            KeyCode::ArrowDown,
            KeyCode::ArrowLeft,
        ] {
            press_key(&mut app, key);
            app.world_mut()
                .resource_mut::<ButtonInput<KeyCode>>()
                .clear_just_pressed(KeyCode::ShiftLeft);
        }
        assert_eq!(
            app.world().resource::<ProposedMovePath>().path,
            [
                Pos::new(2, 2),
                Pos::new(3, 2),
                Pos::new(4, 2),
                Pos::new(4, 3),
                Pos::new(3, 3)
            ],
            "drawn by hand, not the shortest way"
        );

        press_key(&mut app, KeyCode::ArrowUp);
        let proposed = app.world().resource::<ProposedMovePath>();
        assert_eq!(proposed.path, [Pos::new(2, 2), Pos::new(3, 2)]);
        assert_eq!(proposed.drawn_path, [Pos::new(3, 2)]);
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
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        // An APC the infantry can board, so the tile has an order on it.
        spawn_unit(
            &mut app,
            Pos::new(1, 0),
            awbrn_types::Unit::Apc,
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

    /// Press on the middle of tile (10, 10) of a camera board, rest there for
    /// `rest` in 50 ms frames, then drag a tile and a half down.
    fn press_and_drag(app: &mut App, rest: Duration) {
        press_and_drag_in(app, rest, Duration::from_millis(50));
    }

    /// [`press_and_drag`], resting in frames of `frame`.
    fn press_and_drag_in(app: &mut App, rest: Duration, frame: Duration) {
        use bevy::input::ButtonState;
        use bevy::input::mouse::MouseButtonInput;

        sync_test_observation(app);
        let at = Vec2::new(200.0, 150.0);
        app.insert_resource(crate::core::view::PointerPosition(Some(at)));
        app.world_mut().write_message(MouseButtonInput {
            button: MouseButton::Left,
            state: ButtonState::Pressed,
            window: Entity::PLACEHOLDER,
        });
        app.update();
        for _ in 0..rest.as_millis() / frame.as_millis() {
            app.world_mut().resource_mut::<Time>().advance_by(frame);
            app.update();
        }
        app.world_mut()
            .write_message(crate::core::view::PointerMoved {
                position: at + Vec2::new(0.0, 48.0),
            });
        app.update();
    }

    /// A drag from a unit not in hand pans the board: on a phone nearly every
    /// press lands on a unit, and the board is dragged far more than one is.
    #[test]
    fn a_quick_drag_from_a_unit_not_in_hand_pans() {
        let mut app = camera_board();
        spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_and_drag(&mut app, Duration::from_millis(100));

        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Camera);
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
    }

    /// Resting on a unit first picks it up, so it can be dragged without a tap.
    #[test]
    fn a_press_that_rests_on_a_unit_drags_it() {
        let mut app = camera_board();
        let unit = spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_and_drag(&mut app, LONG_PRESS_TO_GRAB);

        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Unit);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(unit)
        );
    }

    /// The unit in hand is dragged at once.
    #[test]
    fn a_drag_from_the_unit_in_hand_carries_it() {
        let mut app = camera_board();
        spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(10, 10));

        press_and_drag(&mut app, Duration::ZERO);

        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Unit);
    }

    /// One long frame between the press and the drag is not a rest: the
    /// first touch on a phone can stall a frame while the page lays out.
    #[test]
    fn a_stalled_frame_is_not_a_rest() {
        let mut app = camera_board();
        spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_and_drag_in(
            &mut app,
            Duration::from_millis(400),
            Duration::from_millis(400),
        );

        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Camera);
    }

    /// A finger at `at`, on the canvas, in `phase`.
    fn finger(app: &mut App, phase: bevy::input::touch::TouchPhase, at: Vec2) {
        app.world_mut().write_message(TouchInput {
            phase,
            position: at,
            window: Entity::PLACEHOLDER,
            force: None,
            id: 1,
        });
    }

    /// Where the view stands and where it is heading.
    fn view_center(app: &App) -> Vec2 {
        app.world()
            .resource::<crate::core::view::ViewTransform>()
            .center
    }

    /// A camera board a finger works, at 3x, above the touch floor, so the
    /// board opens where it stands: tile (10, 10) in the middle of the
    /// canvas, 48 px a tile.
    fn coarse_camera_board() -> App {
        let mut app = camera_board();
        app.insert_resource(crate::core::view::ViewTransform {
            center: Vec2::new(8.0, -16.0),
            scale: 3.0,
        });
        app.insert_resource(PointerIsCoarse(true));
        app
    }

    /// Send the board on a second's glide from where it stands.
    fn glide(app: &mut App) {
        let view = *app.world().resource::<crate::core::view::ViewTransform>();
        app.insert_resource(crate::features::camera::CameraMotion::gliding_from(view));
    }

    /// A tap in a glide's last crawl, on a board that looks still, stops
    /// it and picks the unit up, as on a board at rest.
    #[test]
    fn a_tap_as_a_glide_all_but_stops_picks_the_unit_up() {
        use bevy::input::touch::TouchPhase;
        let mut app = coarse_camera_board();
        let unit = spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        sync_test_observation(&mut app);
        let view = *app.world().resource::<crate::core::view::ViewTransform>();
        let crawl = crate::features::camera::CameraMotion::gliding_from(view).at(0.97);
        assert!(crawl.is_gliding() && !crawl.is_catchable());
        app.insert_resource(crawl);
        let on_unit = Vec2::new(200.0, 150.0);
        finger(&mut app, TouchPhase::Started, on_unit);
        app.update();
        finger(&mut app, TouchPhase::Ended, on_unit);
        app.update();
        let selected = app.world().resource::<SelectedUnit>().0.map(|s| s.entity);
        assert_eq!(selected, Some(unit));
    }

    /// A finger put down to stop the board gliding stops it and does
    /// nothing else: a tap there picks no unit up, nor does a rest, and a
    /// drag from the unit in hand pans rather than carrying it.
    #[test]
    fn a_finger_that_stops_a_glide_picks_nothing_up_and_carries_nothing() {
        use bevy::input::touch::TouchPhase;
        let mut app = coarse_camera_board();
        let unit = spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        sync_test_observation(&mut app);
        let on_unit = Vec2::new(200.0, 150.0);
        let selected = |app: &App| app.world().resource::<SelectedUnit>().0.map(|s| s.entity);

        glide(&mut app);
        finger(&mut app, TouchPhase::Started, on_unit);
        app.update();
        finger(&mut app, TouchPhase::Ended, on_unit);
        app.update();
        assert_eq!(selected(&app), None, "a tap");

        glide(&mut app);
        finger(&mut app, TouchPhase::Started, on_unit);
        app.update();
        for _ in 0..12 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        finger(&mut app, TouchPhase::Ended, on_unit);
        app.update();
        assert_eq!(selected(&app), None, "a rest");

        // On a board at rest, the same tap picks the unit up.
        finger(&mut app, TouchPhase::Started, on_unit);
        app.update();
        finger(&mut app, TouchPhase::Ended, on_unit);
        app.update();
        assert_eq!(selected(&app), Some(unit));

        glide(&mut app);
        finger(&mut app, TouchPhase::Started, on_unit);
        app.update();
        finger(&mut app, TouchPhase::Moved, on_unit + Vec2::new(0.0, -48.0));
        app.update();
        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Camera);
        finger(&mut app, TouchPhase::Ended, on_unit + Vec2::new(0.0, -48.0));
        app.update();
        assert_eq!(selected(&app), Some(unit), "still in hand, not moved");
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );
    }

    /// A finger resting on a unit whose range runs off the foot of the view:
    /// on tile (10, 13), 294 px down a 300 px canvas.
    fn finger_rests_on_a_unit_by_the_edge(app: &mut App) -> (Entity, Vec2) {
        use bevy::input::touch::TouchPhase;
        let unit = spawn_unit(
            app,
            Pos::new(10, 13),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        sync_test_observation(app);
        let at = Vec2::new(200.0, 294.0);
        finger(app, TouchPhase::Started, at);
        app.update();
        for _ in 0..6 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        (unit, at)
    }

    /// A finger that rests on a unit picks it up with the board held still
    /// under it, so a small move draws no route the player did not aim. The
    /// range comes into view once the finger lifts.
    #[test]
    fn a_resting_finger_holds_the_board_still_and_frames_on_release() {
        use bevy::input::touch::TouchPhase;
        let mut app = coarse_camera_board();
        let before = view_center(&app);
        let (unit, at) = finger_rests_on_a_unit_by_the_edge(&mut app);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(unit)
        );
        assert_eq!(view_center(&app), before, "still while the finger rests");

        // A nudge past the drag threshold stays on the unit's own tile.
        finger(&mut app, TouchPhase::Moved, at + Vec2::new(0.0, -12.0));
        app.update();
        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Unit);
        assert_eq!(view_center(&app), before, "still under a drag");

        finger(&mut app, TouchPhase::Ended, at + Vec2::new(0.0, -12.0));
        app.update();
        app.update();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected,
            "put back where it was, it is still in hand"
        );
        assert_eq!(view_center(&app), before, "still just after the lift");
        hand_free(&mut app);
        let after = view_center(&app);
        assert!(
            after.y < before.y,
            "framed down once the hand is free: {after}"
        );
    }

    /// A finger that rests on a unit and then drags takes it to the tile it
    /// is lifted on, as the board stood when it was pressed.
    #[test]
    fn a_resting_finger_then_a_drag_carries_the_unit_where_aimed() {
        use bevy::input::touch::TouchPhase;
        let mut app = coarse_camera_board();
        let before = view_center(&app);
        let (_, at) = finger_rests_on_a_unit_by_the_edge(&mut app);
        for step in 1..=4 {
            finger(
                &mut app,
                TouchPhase::Moved,
                at + Vec2::new(0.0, -12.0 * step as f32),
            );
            app.update();
        }
        assert_eq!(view_center(&app), before);
        finger(&mut app, TouchPhase::Ended, at + Vec2::new(0.0, -48.0));
        app.update();
        assert_eq!(
            app.world()
                .resource::<PendingMoveDestination>()
                .0
                .as_ref()
                .map(|pending| pending.destination),
            Some(Pos::new(10, 12))
        );
        app.update();
        assert_eq!(view_center(&app), before, "a move chosen is not framed");
    }

    /// A finger that taps a unit whose range is in view leaves the board
    /// where it is, so the unit stays under it and a drag from it carries it.
    #[test]
    fn a_tap_then_a_drag_carries_the_unit_on_a_coarse_pointer() {
        use bevy::input::touch::TouchPhase;
        let mut app = coarse_camera_board();
        // Fuel for a tile each way: its range fits the view.
        let unit = spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(1),
        );
        sync_test_observation(&mut app);
        let before = view_center(&app);
        let at = Vec2::new(200.0, 150.0);
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        app.update();
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(unit)
        );
        assert_eq!(view_center(&app), before, "its range is already in view");

        finger(&mut app, TouchPhase::Started, at);
        app.update();
        for step in 1..=4 {
            finger(
                &mut app,
                TouchPhase::Moved,
                at + Vec2::new(12.0 * step as f32, 0.0),
            );
            app.update();
        }
        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Unit);
        finger(&mut app, TouchPhase::Ended, at + Vec2::new(48.0, 0.0));
        app.update();
        assert_eq!(
            app.world()
                .resource::<PendingMoveDestination>()
                .0
                .as_ref()
                .map(|pending| pending.destination),
            Some(Pos::new(11, 10))
        );
    }

    /// A unit tapped with its range running out of view slides in only as
    /// far as the range needs.
    #[test]
    fn a_tap_frames_only_as_far_as_the_range_needs() {
        let mut app = coarse_camera_board();
        spawn_unit(
            &mut app,
            Pos::new(10, 13),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(1),
        );
        sync_test_observation(&mut app);
        let before = view_center(&app);
        tap_tile(&mut app, Pos::new(10, 13), true);
        app.update();
        assert_eq!(view_center(&app), before, "not while the hand may return");
        hand_free(&mut app);
        // Fuel for a tile each way: the range's foot is row 14, whose
        // bottom is 152 - 15 * 16 = -88; the view keeps a tile under it: its
        // bottom at -104, its center 50 above that. Across, it was in view.
        assert_eq!(view_center(&app), Vec2::new(before.x, -104.0 + 50.0));
    }

    /// Let the hand stay off the board until a finger's pick-up is framed.
    fn hand_free(app: &mut App) {
        for _ in 0..=FRAME_WHEN_HAND_FREE.as_millis() / 50 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
    }

    /// A phone `width` px across at a pixel ratio of 3, at its touch floor,
    /// 8 device pixels a texel, with infantry (3 moves) on tile (9, 14), its
    /// tile against the left of the view and its range, 7 tiles across, off
    /// the left. Returns where on the canvas the unit is.
    fn phone_with_infantry_by_the_edge(width: u32) -> (App, Vec2) {
        let mut app = coarse_camera_board();
        let scale = 8.0 / 3.0;
        app.insert_resource(crate::core::view::Viewport::from_physical(
            width * 3,
            1800,
            3.0,
        ))
        .insert_resource(crate::core::view::ViewTransform {
            center: Vec2::new(40.0, -48.0),
            scale,
        });
        spawn_unit(
            &mut app,
            Pos::new(9, 14),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        sync_test_observation(&mut app);
        app.update();
        // Its tile is centered at (-8, -80), 48 left and 32 under the view's.
        let unit = Vec2::new(width as f32 / 2.0, 300.0) + Vec2::new(-48.0, 32.0) * scale;
        assert!(unit.x - 8.0 * scale >= 0.0, "its whole tile is in view");
        (app, unit)
    }

    /// Drag a finger from `from` a tile to the right, and lift it.
    fn drag_a_tile_right(app: &mut App, from: Vec2, tile_px: f32) {
        use bevy::input::touch::TouchPhase;
        finger(app, TouchPhase::Started, from);
        app.update();
        for step in 1..=4 {
            finger(
                app,
                TouchPhase::Moved,
                from + Vec2::new(tile_px * step as f32 / 4.0, 0.0),
            );
            app.update();
        }
        finger(app, TouchPhase::Ended, from + Vec2::new(tile_px, 0.0));
        app.update();
    }

    fn destination(app: &App) -> Option<Pos> {
        app.world()
            .resource::<PendingMoveDestination>()
            .0
            .as_ref()
            .map(|pending| pending.destination)
    }

    /// On a phone, a tap then a quick drag carries the unit: the board does
    /// not slide out from under the finger coming back for it, however wide
    /// its range.
    #[test]
    fn a_tap_then_a_quick_drag_carries_a_unit_by_the_edge_of_a_phone() {
        use bevy::input::touch::TouchPhase;
        let (mut app, at) = phone_with_infantry_by_the_edge(390);
        let before = view_center(&app);
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );

        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_millis(100));
        drag_a_tile_right(&mut app, at, TILE_SIZE * 8.0 / 3.0);
        assert_eq!(destination(&app), Some(Pos::new(10, 14)));
        hand_free(&mut app);
        assert_eq!(view_center(&app), before, "a move chosen is not framed");
    }

    /// On a phone, a unit tapped and left slides its range in once the hand
    /// is free, and a drag from where it is then carries it.
    #[test]
    fn a_tap_then_a_wait_frames_a_unit_by_the_edge_of_a_phone() {
        use bevy::input::touch::TouchPhase;
        let (mut app, at) = phone_with_infantry_by_the_edge(390);
        let before = view_center(&app);
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        hand_free(&mut app);
        // The 7 tiles fit the 9.1 across, a tile inside the left edge.
        let after = view_center(&app);
        assert_eq!(after, Vec2::new(-64.0 - 16.0 + 195.0 * 3.0 / 8.0, before.y));

        let scale = 8.0 / 3.0;
        drag_a_tile_right(
            &mut app,
            at + (before - after) * Vec2::X * scale,
            TILE_SIZE * scale,
        );
        assert_eq!(destination(&app), Some(Pos::new(10, 14)));
    }

    /// A finger that taps a unit and then pans the board before the hand is
    /// free leaves the board where it panned it: the press is the player's
    /// next word, which the frame would talk over.
    #[test]
    fn a_pan_after_a_tap_is_not_undone_by_the_frame() {
        use bevy::input::touch::TouchPhase;
        let (mut app, at) = phone_with_infantry_by_the_edge(390);
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_millis(100));

        let before = view_center(&app);
        drag_a_tile_right(&mut app, at - Vec2::new(0.0, 200.0), TILE_SIZE * 8.0 / 3.0);
        let panned = view_center(&app);
        assert_ne!(panned, before, "the board was panned");
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );
        hand_free(&mut app);
        assert_eq!(view_center(&app), panned);
    }

    /// On a phone too narrow for a unit's range, framing it moves the board
    /// only as far as keeping the unit's own tile a tile inside the edge
    /// takes, rather than centering the range, which would slide the unit
    /// three tiles out from under the finger.
    #[test]
    fn a_range_wider_than_a_phone_frames_around_the_unit() {
        use bevy::input::touch::TouchPhase;
        let (mut app, at) = phone_with_infantry_by_the_edge(360);
        let before = view_center(&app);
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        hand_free(&mut app);
        // 7 tiles do not fit 8.4 less a tile each side. The unit's tile, its
        // left at -16, goes a tile inside the left edge, 67.5 from the middle.
        let after = view_center(&app);
        assert_eq!(after, Vec2::new(-16.0 - 16.0 + 67.5, before.y));

        let scale = 8.0 / 3.0;
        drag_a_tile_right(
            &mut app,
            at + (before - after) * Vec2::X * scale,
            TILE_SIZE * scale,
        );
        assert_eq!(destination(&app), Some(Pos::new(10, 14)));
    }

    /// The phone of [`phone_with_infantry_by_the_edge`] with the board
    /// sliding as it does unless motion is reduced. A finger taps the
    /// unit and stays off the board for `wait` in 50 ms frames. Returns where
    /// the unit was on the canvas and the view before the tap.
    fn tap_on_a_sliding_phone_and_wait(wait: Duration) -> (App, Vec2, ViewTransform) {
        use bevy::input::touch::TouchPhase;
        let (mut app, at) = phone_with_infantry_by_the_edge(390);
        app.insert_resource(crate::features::ReducedMotion(false));
        let before = *app.world().resource::<ViewTransform>();
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        for _ in 0..wait.as_millis() / 50 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        (app, at, before)
    }

    /// Where the range of the phone's unit is framed: 7 tiles in the 9.1
    /// across, a tile inside the left edge.
    const PHONE_FRAMED_X: f32 = -64.0 - 16.0 + 195.0 * 3.0 / 8.0;

    /// A thumb that comes back for the unit as the board slides to frame
    /// its range finds the board put back under it, and carries the unit.
    #[test]
    fn a_press_mid_slide_on_the_unit_puts_the_board_back_and_carries_it() {
        let (mut app, at, before) = tap_on_a_sliding_phone_and_wait(Duration::from_millis(550));
        let sliding = view_center(&app);
        assert!(
            sliding.x < before.center.x && sliding.x > PHONE_FRAMED_X,
            "mid-slide: {sliding}"
        );

        drag_a_tile_right(&mut app, at, TILE_SIZE * 8.0 / 3.0);
        assert_eq!(destination(&app), Some(Pos::new(10, 14)));
        assert_eq!(*app.world().resource::<ViewTransform>(), before);
    }

    /// Just after the slide stops, a press where the unit stood is still
    /// read there.
    #[test]
    fn a_press_just_after_the_slide_where_the_unit_stood_carries_it() {
        let (mut app, at, before) = tap_on_a_sliding_phone_and_wait(Duration::from_millis(900));
        assert_eq!(view_center(&app).x, PHONE_FRAMED_X, "the slide has stopped");

        drag_a_tile_right(&mut app, at, TILE_SIZE * 8.0 / 3.0);
        assert_eq!(destination(&app), Some(Pos::new(10, 14)));
        assert_eq!(*app.world().resource::<ViewTransform>(), before);
    }

    /// Under reduced motion the board cuts to the frame, and a press just
    /// after, where the unit stood, cuts it back.
    #[test]
    fn a_press_just_after_a_cut_to_the_frame_where_the_unit_stood_carries_it() {
        use bevy::input::touch::TouchPhase;
        let (mut app, at) = phone_with_infantry_by_the_edge(390);
        let before = *app.world().resource::<ViewTransform>();
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        hand_free(&mut app);
        assert_eq!(view_center(&app).x, PHONE_FRAMED_X);

        drag_a_tile_right(&mut app, at, TILE_SIZE * 8.0 / 3.0);
        assert_eq!(destination(&app), Some(Pos::new(10, 14)));
        assert_eq!(*app.world().resource::<ViewTransform>(), before);
    }

    /// During the slide, a press away from where the unit stood is on the
    /// board it sees: the slide goes on.
    #[test]
    fn a_press_mid_slide_off_the_unit_leaves_the_slide_alone() {
        use bevy::input::touch::TouchPhase;
        let (mut app, at, before) = tap_on_a_sliding_phone_and_wait(Duration::from_millis(550));
        let sliding = view_center(&app);
        assert_ne!(sliding, before.center);

        // Two tiles right of where the unit stood: another tile, either way.
        let elsewhere = at + Vec2::new(2.0 * TILE_SIZE * 8.0 / 3.0, 0.0);
        finger(&mut app, TouchPhase::Started, elsewhere);
        app.update();
        let after = view_center(&app);
        assert_ne!(after, before.center, "not put back");
        assert!(after.x <= sliding.x, "still sliding on: {after}");
        finger(&mut app, TouchPhase::Ended, elsewhere);
        app.update();
    }

    /// Two fingers coming down at once mid-slide are a pinch, even with one
    /// of them where the unit stood.
    #[test]
    fn two_fingers_down_mid_slide_do_not_put_the_board_back() {
        use bevy::input::touch::TouchPhase;
        let (mut app, at, before) = tap_on_a_sliding_phone_and_wait(Duration::from_millis(550));
        for (id, position) in [(1, at), (2, at + Vec2::new(60.0, 60.0))] {
            app.world_mut().write_message(TouchInput {
                phase: TouchPhase::Started,
                position,
                window: Entity::PLACEHOLDER,
                force: None,
                id,
            });
        }
        app.update();
        assert_ne!(view_center(&app), before.center);
        assert_eq!(destination(&app), None);
    }

    /// A zoom mid-slide is the player's own view: a press where the unit
    /// stood does not take the board back to the scale it left.
    #[test]
    fn a_zoom_mid_slide_is_not_undone_by_a_press_where_the_unit_stood() {
        use crate::features::CameraCommand;
        use bevy::input::touch::TouchPhase;
        let (mut app, at, before) = tap_on_a_sliding_phone_and_wait(Duration::from_millis(550));
        app.world_mut().write_message(CameraCommand::ZoomStep {
            steps: 1,
            anchor: None,
        });
        app.update();

        finger(&mut app, TouchPhase::Started, at);
        app.update();
        assert_ne!(*app.world().resource::<ViewTransform>(), before);
        assert!(app.world().resource::<FrameWhenHandFree>().slid.is_none());
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
    }

    /// A tap, then Whole map before the frame: the frame gives way to the
    /// view the player asked for, and a finger on the whole map is the whole
    /// map's to answer, not a reach for the board as it stood.
    #[test]
    fn whole_map_before_the_frame_leaves_nothing_to_put_back() {
        use crate::features::CameraCommand;
        use crate::features::whole_map::WholeMap;
        use bevy::input::touch::TouchPhase;
        let (mut app, at, before) = tap_on_a_sliding_phone_and_wait(Duration::from_millis(200));
        app.world_mut().write_message(CameraCommand::FitBoard);
        app.update();
        for _ in 0..12 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        assert!(
            app.world().resource::<WholeMap>().is_open(),
            "not framed away"
        );
        let frame = app.world().resource::<FrameWhenHandFree>();
        assert!(frame.waiting.is_none() && frame.slid.is_none());

        finger(&mut app, TouchPhase::Started, at);
        app.update();
        assert_ne!(*app.world().resource::<ViewTransform>(), before);
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        assert_ne!(*app.world().resource::<ViewTransform>(), before);
    }

    /// Well after the slide, a press is on the board as it stands: where
    /// the unit stood is another tile now, and a drag from it pans.
    #[test]
    fn a_press_well_after_the_slide_is_on_the_board_as_it_stands() {
        let (mut app, at, _) = tap_on_a_sliding_phone_and_wait(Duration::from_millis(1300));
        drag_a_tile_right(&mut app, at, TILE_SIZE * 8.0 / 3.0);
        assert_eq!(destination(&app), None);
        assert_eq!(*app.world().resource::<DragOwner>(), DragOwner::Camera);
        assert!(
            view_center(&app).x < PHONE_FRAMED_X,
            "panned: {}",
            view_center(&app)
        );
    }

    fn mouse(app: &mut App, state: bevy::input::ButtonState) {
        app.world_mut()
            .write_message(bevy::input::mouse::MouseButtonInput {
                button: MouseButton::Left,
                state,
                window: Entity::PLACEHOLDER,
            });
    }

    /// The press that rests long enough to carry the unit picks it up there
    /// and then, so the board answers before the finger moves; lifting it is
    /// not a second tap on the unit in hand.
    #[test]
    fn a_resting_press_picks_the_unit_up_before_it_moves() {
        use bevy::input::ButtonState;

        let mut app = camera_board();
        let unit = spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        sync_test_observation(&mut app);
        app.insert_resource(crate::core::view::PointerPosition(Some(Vec2::new(
            200.0, 150.0,
        ))));
        mouse(&mut app, ButtonState::Pressed);
        app.update();
        for _ in 0..4 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        assert_eq!(app.world().resource::<SelectedUnit>().0, None, "not yet");

        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_millis(50));
        app.update();
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(unit),
            "picked up at {LONG_PRESS_TO_GRAB:?}, still"
        );

        mouse(&mut app, ButtonState::Released);
        app.update();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected,
            "the release opens no orders"
        );
    }

    /// Rest a mouse press on the middle of `tile` (on a camera board, where
    /// tile (10, 10) is at (200, 150) and a tile is 32 pixels) for `rest` in
    /// 50 ms frames, then lift it.
    fn slow_click(app: &mut App, tile: Pos, rest: Duration) {
        use bevy::input::ButtonState;

        let at = Vec2::new(
            200.0 + (f32::from(tile.x) - 10.0) * 32.0,
            150.0 + (f32::from(tile.y) - 10.0) * 32.0,
        );
        app.insert_resource(crate::core::view::PointerPosition(Some(at)));
        mouse(app, ButtonState::Pressed);
        app.update();
        for _ in 0..rest.as_millis() / 50 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        mouse(app, ButtonState::Released);
        app.update();
    }

    /// With a unit in hand, a slow press on a tile that answers it is the
    /// same answer a quick one gives: a transport it boards, a unit it joins,
    /// a spent unit it can only pass. Resting there picks nothing up. A ready
    /// unit it can only pass is picked up instead.
    #[test]
    fn a_slow_tap_answers_the_unit_in_hand_as_a_quick_one_does() {
        for (occupant, hp, ready, answer) in [
            (awbrn_types::Unit::Apc, 100, true, "load"),
            (awbrn_types::Unit::Infantry, 40, true, "join"),
            (awbrn_types::Unit::Infantry, 100, false, "refusal"),
            (awbrn_types::Unit::Infantry, 100, true, "pick up"),
        ] {
            for rest in [Duration::ZERO, Duration::from_millis(400)] {
                let mut app = camera_board();
                let mover = spawn_unit(
                    &mut app,
                    Pos::new(10, 10),
                    awbrn_types::Unit::Infantry,
                    PlayerFaction::OrangeStar,
                    true,
                    Some(99),
                );
                let other = spawn_unit(
                    &mut app,
                    Pos::new(11, 10),
                    occupant,
                    PlayerFaction::OrangeStar,
                    ready,
                    Some(70),
                );
                app.world_mut()
                    .entity_mut(other)
                    .insert(super::super::test_support::TestHp(hp));
                click_tile(&mut app, Pos::new(10, 10));

                slow_click(&mut app, Pos::new(11, 10), rest);

                let case = format!("{answer} after {rest:?}");
                assert_eq!(
                    app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
                    Some(if answer == "pick up" { other } else { mover }),
                    "{case}: the unit in hand"
                );
                let pending = app
                    .world()
                    .resource::<PendingMoveDestination>()
                    .0
                    .as_ref()
                    .map(|pending| pending.destination);
                let has_orders = matches!(answer, "load" | "join");
                assert_eq!(pending, has_orders.then_some(Pos::new(11, 10)), "{case}");
            }
        }
    }

    /// With a unit in hand, resting on one of the player's units it cannot
    /// reach picks that one up, as a tap there would.
    #[test]
    fn a_slow_press_out_of_reach_picks_up_another_unit() {
        let mut app = camera_board();
        spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let far = spawn_unit(
            &mut app,
            Pos::new(15, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(10, 10));

        slow_click(&mut app, Pos::new(15, 10), Duration::from_millis(300));

        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(far)
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );
    }

    /// A press that picked a unit up and was then taken away by a second
    /// finger leaves nothing behind: the next tap is read.
    #[test]
    fn a_pick_up_taken_away_does_not_swallow_the_next_tap() {
        use bevy::input::touch::{TouchInput, TouchPhase};

        let mut app = camera_board();
        let first = spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let second = spawn_unit(
            &mut app,
            Pos::new(14, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        sync_test_observation(&mut app);
        let touch = |app: &mut App, phase, id, position| {
            app.world_mut().write_message(TouchInput {
                phase,
                position,
                window: Entity::PLACEHOLDER,
                force: None,
                id,
            });
        };
        let at = Vec2::new(200.0, 150.0);
        touch(&mut app, TouchPhase::Started, 1, at);
        app.update();
        for _ in 0..6 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(first)
        );
        // A second finger, then both lift.
        touch(&mut app, TouchPhase::Started, 2, at + Vec2::new(64.0, 0.0));
        app.update();
        touch(&mut app, TouchPhase::Ended, 1, at);
        touch(&mut app, TouchPhase::Ended, 2, at + Vec2::new(64.0, 0.0));
        app.update();
        app.update();

        // A tap that comes down and lifts within one frame, where the board
        // now shows the second unit: picking the first up framed it.
        let there = {
            use bevy::ecs::system::RunSystemOnce;
            app.world_mut()
                .run_system_once(|projection: BoardProjection<'_>| {
                    projection.tile_viewport(Pos::new(14, 10))
                })
                .unwrap()
                .expect("the second unit is on screen")
        };
        touch(&mut app, TouchPhase::Started, 3, there);
        touch(&mut app, TouchPhase::Ended, 3, there);
        app.update();

        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(second),
            "the tap was read"
        );
    }

    /// A press that rests, then moves and lifts within one frame, still
    /// carries the unit: the rest is read from the drag, not from a press the
    /// release has already cleared.
    #[test]
    fn a_rest_then_a_drag_within_one_frame_carries_the_unit() {
        use bevy::input::touch::{TouchInput, TouchPhase};

        let mut app = camera_board();
        spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        sync_test_observation(&mut app);
        let touch = |app: &mut App, phase, position| {
            app.world_mut().write_message(TouchInput {
                phase,
                position,
                window: Entity::PLACEHOLDER,
                force: None,
                id: 1,
            });
        };
        let at = Vec2::new(200.0, 150.0);
        touch(&mut app, TouchPhase::Started, at);
        app.update();
        // Four frames of rest, short of the hold, and the fifth reaches it in
        // the frame the finger moves and lifts.
        for _ in 0..4 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_millis(50));
        let to = at + Vec2::new(0.0, 48.0);
        touch(&mut app, TouchPhase::Moved, to);
        touch(&mut app, TouchPhase::Ended, to);
        app.update();

        let pending = app.world().resource::<PendingMoveDestination>().0.clone();
        assert!(
            pending.is_some_and(|pending| pending.origin == Pos::new(10, 10)
                && pending.destination != Pos::new(10, 10)),
            "the unit was carried"
        );
    }

    /// A near miss is judged where the press landed on the board the player
    /// saw, not on the board a zoom in the same frame left.
    #[test]
    fn a_near_miss_holds_through_a_zoom_in_the_same_frame() {
        use bevy::input::ButtonState;
        use bevy::input::mouse::MouseButtonInput;

        let mut app = camera_board();
        spawn_unit(
            &mut app,
            Pos::new(10, 10),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(10, 10));

        // Two units into (10, 14), just past the reach of three, and pulled
        // back onto (10, 13). The zoom out leaves (10, 17) under the pointer.
        app.insert_resource(crate::core::view::PointerPosition(Some(Vec2::new(
            200.0, 266.0,
        ))));
        for state in [ButtonState::Pressed, ButtonState::Released] {
            app.world_mut().write_message(MouseButtonInput {
                button: MouseButton::Left,
                state,
                window: Entity::PLACEHOLDER,
            });
        }
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::Minus);
        app.update();

        assert_eq!(
            app.world()
                .resource::<crate::core::view::ViewTransform>()
                .scale,
            1.0
        );
        assert_eq!(
            app.world()
                .resource::<PendingMoveDestination>()
                .0
                .as_ref()
                .map(|pending| pending.destination),
            Some(Pos::new(10, 13))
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
        let menu = (initial_menus.last())
            .and_then(|event| event.menu.as_ref())
            .expect("the attack menu opens");
        assert_eq!(menu.options.len(), 1);
        assert_eq!(menu.preselected, Some(0));
        assert_eq!(
            menu.options[0].action,
            UnitOrder::Move {
                action: PostMoveAction::Attack {
                    target: Tile::new(3, 1),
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
        let menu = (menus.last())
            .and_then(|event| event.menu.as_ref())
            .expect("the full action menu stays open");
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

        // Tile (2, 1) of the 5x5 board is centered on world (0, 8) and its top
        // border is at y = 16. Just over that border, but still within the
        // slop of the reachable tile.
        let just_outside = Vec2::new(0.0, 18.0);
        assert_eq!(
            resolve_tap_target(Pos::new(2, 0), Some(just_outside), &range, &game_map, None,),
            Pos::new(2, 1),
        );

        // Far enough away that the player meant the tile they hit.
        let clearly_elsewhere = Vec2::new(0.0, 30.0);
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
            "the selected unit's tile must not be pulled onto a neighbor"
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
        let tap = PointerGesture {
            coarse: true,
            ..gesture(&app, PointerGestureKind::Tap, Some(Pos::new(2, 1)))
        };
        app.world_mut()
            .resource_mut::<Messages<PointerGesture>>()
            .write(tap);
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

    /// Tap to jump: a finger's tap on the whole map brings the board up to
    /// the touch floor about the tile tapped, and picks up nothing there,
    /// nor does a finger resting on a unit there past the long press. A
    /// mouse's click on the same tile still picks the unit up.
    #[test]
    fn a_finger_on_the_whole_map_jumps_and_selects_nothing() {
        use crate::core::coords::tile_center_world_position;
        use crate::features::CameraCommand;
        use crate::features::camera::touch_floor_scale;
        use crate::features::whole_map::WholeMap;
        use bevy::input::touch::TouchPhase;
        let mut app = camera_board();
        let unit = spawn_unit(
            &mut app,
            Pos::new(4, 15),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let whole_map = |app: &mut App| {
            app.world_mut().write_message(CameraCommand::FitBoard);
            app.update();
            app.update();
            assert!(app.world().resource::<WholeMap>().is_open());
            assert!(view_scale(app) < touch_floor_scale());
        };
        whole_map(&mut app);

        tap_tile(&mut app, Pos::new(4, 15), true);
        app.update();
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
        assert_eq!(*app.world().resource::<PlayUiPhase>(), PlayUiPhase::Idle);
        assert!(
            view_scale(&app) >= touch_floor_scale(),
            "up to the floor: {}",
            view_scale(&app)
        );
        assert!(!app.world().resource::<WholeMap>().is_open());

        // A finger resting on the unit past the long press picks nothing up
        // either, and jumps where it lifts.
        whole_map(&mut app);
        let at = {
            let world = app.world();
            let center = tile_center_world_position(Pos::new(4, 15), world.resource::<GameMap>());
            world
                .resource::<crate::core::view::ViewTransform>()
                .world_to_viewport(
                    world.resource::<crate::core::view::Viewport>(),
                    center.to_vec2(),
                )
        };
        finger(&mut app, TouchPhase::Started, at);
        app.update();
        for _ in 0..8 {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(50));
            app.update();
        }
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
        finger(&mut app, TouchPhase::Ended, at);
        app.update();
        app.update();
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
        assert_eq!(*app.world().resource::<PlayUiPhase>(), PlayUiPhase::Idle);
        assert!(view_scale(&app) >= touch_floor_scale());
        assert!(!app.world().resource::<WholeMap>().is_open());

        whole_map(&mut app);
        tap_tile(&mut app, Pos::new(4, 15), false);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(unit)
        );
    }

    /// A finger's tap on the band beside the whole map, where there is no
    /// tile, jumps to the nearest tile of the map, as a tap on that tile
    /// would.
    #[test]
    fn a_finger_beside_the_whole_map_jumps_to_its_nearest_tile() {
        use crate::core::coords::tile_center_world_position;
        use crate::core::view::{ViewTransform, Viewport};
        use crate::features::CameraCommand;
        use crate::features::camera::touch_floor_scale;
        use crate::features::whole_map::WholeMap;
        use bevy::input::touch::TouchPhase;
        let mut app = camera_board();
        // A phone, known for one before the tap: the jump is the band's, not
        // the first touch's growing the board to the floor about the finger.
        app.world_mut().resource_mut::<PointerIsCoarse>().0 = true;
        app.update();
        app.world_mut().write_message(CameraCommand::FitBoard);
        app.update();
        app.update();
        assert!(app.world().resource::<WholeMap>().is_open());
        let on_screen = |app: &App, tile: Pos| {
            let world = app.world();
            let center = tile_center_world_position(tile, world.resource::<GameMap>());
            world
                .resource::<ViewTransform>()
                .world_to_viewport(world.resource::<Viewport>(), center.to_vec2())
        };
        let edge_tile = Pos::new(0, 15);
        let before = on_screen(&app, edge_tile);
        assert!(before.x > 20.0, "the map is narrower than the canvas");

        let band = Vec2::new(4.0, before.y);
        finger(&mut app, TouchPhase::Started, band);
        app.update();
        finger(&mut app, TouchPhase::Ended, band);
        app.update();
        app.update();
        assert!(
            view_scale(&app) >= touch_floor_scale(),
            "up to the floor: {}",
            view_scale(&app)
        );
        assert!(!app.world().resource::<WholeMap>().is_open());
        // About that tile, though the view stops at the map's edge rather
        // than holding the tile out over the band, and its row rises only so
        // far that the row below it shows whole: at 3x, a tile and a half
        // above the canvas's foot.
        let after = on_screen(&app, edge_tile);
        assert!(
            after.x > 0.0 && after.x < 100.0 && after.y <= before.y,
            "the edge column by the canvas's edge: {after}"
        );
        assert!(
            (after.y - (300.0 - 1.5 * 16.0 * 3.0)).abs() < 1.0,
            "the row held as near as its ring allows: {before} to {after}"
        );
        // The band has no tile for the cursor to follow the finger to, so it
        // is sent to the tile jumped to, which is the one then read out.
        let named: Vec<Pos> = {
            let messages = app
                .world()
                .resource::<Messages<crate::features::input::InspectTile>>();
            messages
                .get_cursor()
                .read(messages)
                .map(|inspect| inspect.0)
                .collect()
        };
        assert_eq!(named, [edge_tile]);
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
    }

    fn view_scale(app: &App) -> f32 {
        app.world()
            .resource::<crate::core::view::ViewTransform>()
            .scale
    }
}
