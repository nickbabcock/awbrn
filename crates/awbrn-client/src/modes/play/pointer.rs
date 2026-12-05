use super::production::{close_production_options, emit_production_options};
use super::{
    AttackTargets, BoardAnswers, DropTargets, HoverState, MoveRange, PlaySelectionState,
    PlayUiPhase, PlayUnitSelectionParams, PointerPolicy, ProductionOptionsParams, ProposedMovePath,
    UnitActionChosen, can_act_in_place, clear_selection_state, confirm_selected_destination,
    field_path, field_route_cost, frame_selection, orthogonal_neighbors, pick_up,
    return_to_unit_selected, select_unit, selectable_unit_at,
};
use crate::core::coords::{TILE_SIZE, tile_center_world_position};
use crate::features::input::{
    BoardCursor, BoardProjection, DragOwner, PointerGesture, PointerGestureKind, PointerIsCoarse,
    ReturnToTouchFloor,
};
use awbrn_bevy::world::GameMap;
use awbrn_map::Pos;
use bevy::prelude::*;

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
                    .tile()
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
                let Some(point) = gesture.board else {
                    continue;
                };
                handle_tap(
                    TileAnswer {
                        tile: point.tile(),
                        world: Some(point.world()),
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
                extend_drag_route(gesture.tile(), &mut selection);
            }
            PointerGestureKind::DragEnd => {
                if *policy.owner == DragOwner::Unit {
                    finish_drag(gesture.tile(), &unit_selection, &mut selection);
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
        PendingAttackConfirmation, PendingMoveDestination, PendingMoveDestinationSelection,
        SelectedMoveField, SelectedUnit,
    };
    use awbrn_bevy::world::FriendlyFactions;
    use awbrn_map::Dimensions;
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
        press_key(&mut app, KeyCode::Tab);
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
        press_key(&mut app, KeyCode::Tab);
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
}
