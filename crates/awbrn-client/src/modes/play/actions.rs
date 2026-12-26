use super::pointer::attack_approach;
use super::visuals::DestinationRefusals;
use super::{
    AttackTargets, CommittedCommand, CommittedKind, CommittedSnapshot, DropTargets,
    EmittedAttackPreview, EmittedUnitActions, MoveRange, OfferedActions, PendingAttackConfirmation,
    PendingCommandRejected, PendingMoveDestination, PendingMoveDestinationSelection,
    PlaySelectionState, PlayUiPhase, PlayUnitSelectionParams, ProposedMovePath, SelectedMoveField,
    SelectedUnit, SelectedUnitSelection, SteppedBack, UnitActionChosen, UnitActionDismissed,
    UnitActionHighlighted, UnitActionParams, UnitCommandSinks, clear_selection_state,
    frame_selection, pick_up, return_to_unit_selected, screen_anchor, selectable_unit_at,
    unit_session,
};
use crate::features::camera::FrameBoardOn;
use crate::features::event_bus::{
    AttackAim, AttackForecast, AttackPreview, AttackPreviewChanged, CargoBadge, DamageBracket,
    DeleteUnitCommandRequested, Dismissal, DropAim, EventSink, ForecastTarget, HealthLeft,
    MoveCommandRequested, PostMoveAction, Reply, UnitActionOption, UnitActionsChanged,
    UnitActionsMenu, UnitBadge, UnitOrder, UnloadCommandRequested,
};
use crate::features::input::{BoardCursor, KeyboardCursor, PointerIsCoarse};
use awbrn_bevy::world::GameMap;
use awbrn_map::{Pos, Tile};
use awbrn_types::UnitExt;
use bevy::prelude::*;

/// The only Unload row on offer, when there is exactly one.
fn lone_unload_row(offered: &[UnitActionOption]) -> Option<usize> {
    let mut rows = (0..offered.len()).filter(|row| unload_tiles(offered, *row).is_some());
    match (rows.next(), rows.next()) {
        (Some(row), None) => Some(row),
        _ => None,
    }
}

/// The tiles an offered row may put its cargo on, when it is an Unload row.
fn unload_tiles(offered: &[UnitActionOption], row: usize) -> Option<&[Tile]> {
    match offered.get(row).map(|option| &option.action) {
        Some(UnitOrder::Unload { tiles, .. }) => Some(tiles),
        _ => None,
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
        .map(|tiles| tiles.iter().copied().map(Pos::from).collect::<Vec<_>>())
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
    mut focus: MessageWriter<FrameBoardOn>,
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

/// What every target of the unit in hand is worth, sent while one is in hand.
///
/// The dimmed board says which targets are in reach; this says what each shot
/// is worth. Without it the only way to read the exchange is to commit the
/// unit to a firing tile first, which is the one step in the decision that
/// cannot be taken back.
#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_attack_preview(
    selected: Res<SelectedUnit>,
    proposed: Res<ProposedMovePath>,
    phase: Res<PlayUiPhase>,
    targets: Res<AttackTargets>,
    field: Res<SelectedMoveField>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    sink: Option<Res<EventSink<AttackPreviewChanged>>>,
    mut emitted: ResMut<EmittedAttackPreview>,
) {
    let Some(sink) = sink.as_deref() else {
        return;
    };
    // Reifying the projection is the expensive half of a forecast, so the
    // targets are only priced when the unit or its route moves.
    if !(proposed.is_changed() || selected.is_changed() || phase.is_changed()) {
        return;
    }
    // A destination chosen for its own sake has its own orders to read.
    let is_choosing = match *phase {
        PlayUiPhase::UnitSelected => true,
        PlayUiPhase::DestinationSelected => proposed.attack_intent.is_some(),
        PlayUiPhase::Idle | PlayUiPhase::AwaitingServer => false,
    };
    let preview = selected.0.filter(|_| is_choosing).and_then(|selected| {
        price_targets(
            selected,
            &proposed,
            &targets,
            field.0.as_ref(),
            &unit_selection,
        )
    });
    if emitted.0 == preview {
        return;
    }
    emitted.0.clone_from(&preview);
    sink.emit(AttackPreviewChanged { preview });
}

/// The exchange each target in reach would open, from the tile a press on it
/// would fire from.
fn price_targets(
    selected: SelectedUnitSelection,
    proposed: &ProposedMovePath,
    targets: &AttackTargets,
    field: Option<&awvm::query::MoveField>,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<AttackPreview> {
    if targets.approaches.is_empty() {
        return None;
    }
    let (session, index) = unit_session(selected.entity, unit_selection)?;
    let dimensions = session.state().board.dimensions();
    let legal = session.legal();
    let mut priced: Vec<_> = targets
        .approaches
        .keys()
        .filter_map(|target| {
            let from = attack_approach(*target, &proposed.path, targets, field)?;
            let from = dimensions.cell_index(from)?;
            let cell = dimensions.cell_index(*target)?;
            let forecast = legal.forecast_as_known(index, from, cell)?;
            Some(AttackAim {
                forecast: describe_forecast(forecast, *target, unit_selection)?,
                target: (*target).into(),
                charge: legal.charge_as_known(index, from, cell),
            })
        })
        .collect();
    if priced.is_empty() {
        return None;
    }
    priced.sort_unstable_by_key(|aim| {
        let is_tile = matches!(aim.forecast.target, ForecastTarget::Tile { .. });
        (is_tile, aim.target.y, aim.target.x)
    });
    let aimed = proposed.attack_intent.and_then(|target| {
        priced
            .iter()
            .position(|aim| Pos::from(aim.target) == target)
    });
    Some(AttackPreview {
        attacker: unit_badge(selected.entity, unit_selection)?,
        targets: priced,
        aimed,
        units: (session.state().units.iter())
            .filter_map(|unit| match unit.location {
                awvm::semantic::Location::Board { position } => Some(position.into()),
                awvm::semantic::Location::Cargo { .. } => None,
            })
            .collect(),
        route: (aimed.iter())
            .flat_map(|_| &proposed.path)
            .map(|tile| (*tile).into())
            .collect(),
    })
}

fn close_unit_actions(sink: Option<&EventSink<UnitActionsChanged>>, stepped_back: bool) {
    if let Some(sink) = sink {
        sink.emit(UnitActionsChanged::closed(stepped_back));
    }
}

/// Ask AWVM what this unit may do where it is going, and offer exactly that.
///
/// Nothing here decides whether an order is legal. The reducer answers against
/// the recipient's own observation, and this only names and orders what came
/// back.
#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_unit_actions(
    pending: Res<PendingMoveDestination>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    mut actions: UnitActionParams<'_>,
    mut confirmation: ResMut<PendingAttackConfirmation>,
    mut chosen: MessageWriter<UnitActionChosen>,
    mut offered: ResMut<OfferedActions>,
    mut drop: ResMut<DropTargets>,
    mut refusals: ResMut<DestinationRefusals>,
    mut stepped_back: MessageReader<SteppedBack>,
) {
    // Read every frame, so a step back is never taken for a later close.
    let stepped_back = stepped_back.read().any(|step| *step == SteppedBack::Orders);
    if !pending.is_changed() {
        return;
    }
    // The answer belongs to the proposal that arrived with it. Taking it here
    // rather than on the way out means a proposal that turns out to have no
    // attack on it cannot fire the next one.
    let confirmed_target = confirmation.0.take();
    drop.forget_menu();
    let was_open = actions.emitted.0.take().is_some();

    let Some(pending) = pending.0.as_ref() else {
        offered.0.clear();
        close_unit_actions(actions.sink.as_deref(), stepped_back && was_open);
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
        close_unit_actions(Some(sink), false);
        return;
    };
    let (Some(observation), Ok(unit_id)) = (
        observations.for_player(player),
        unit_selection.unit_ids.get(pending.unit),
    ) else {
        close_unit_actions(Some(sink), false);
        return;
    };
    let semantic_unit_id = unit_id.0;
    // One session answers the whole menu: what may be done here, what may be
    // put down, whether the unit may go, and what each strike would do.
    let Ok(mut session) = awvm::session::Session::from_observation(observation) else {
        close_unit_actions(Some(sink), false);
        return;
    };
    let destination = pending.destination;
    let dimensions = session.state().board.dimensions();
    let (Some(seat), Some(cell)) = (
        session.index_of(semantic_unit_id),
        dimensions.cell_index(destination),
    ) else {
        close_unit_actions(Some(sink), false);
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
    let delete = (is_in_place && legal.can_delete(seat)).then(|| UnitOrder::Delete {
        last_unit: is_last_unit(session.state(), semantic_unit_id),
    });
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
        .map(|target| (target, legal.forecast_as_known(seat, cell, target)))
        .collect();
    if !is_in_place && carries_cargo {
        // Where cargo may land after a move is asked of the board the move
        // would leave. Nothing is sent: the copy is this menu's alone.
        let moved = session.apply_command(
            awvm::transition::Command::MoveWait {
                player: player.clone(),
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
        delete,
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
                } if Pos::from(at) == *target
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
                } if Pos::from(at) == target
            )
        });
    }
    if options.is_empty() {
        // Nothing can be done from here, so the destination is turned down
        // rather than left proposed behind a menu that never opens.
        offered.0.clear();
        close_unit_actions(Some(sink), false);
        let reason = super::refusal_reason(pending.unit, destination, &unit_selection);
        refusals.0.push((destination, reason));
        return;
    }

    let preselected = attack_intent
        .and_then(|target| {
            options.iter().position(|option| {
                matches!(
                    option.action,
                    UnitOrder::Move {
                        action: PostMoveAction::Attack { target: at }
                    } if Pos::from(at) == target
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
    let menu = UnitActionsMenu {
        destination: pending.destination.into(),
        options,
        preselected,
        attacker: unit_badge(pending.unit, &unit_selection),
        anchor: screen_anchor(&actions.projection, pending.destination),
        opens_with_caret: !drop.returned,
        armed: None,
        aim: None,
    };
    sink.emit(UnitActionsChanged::open(menu.clone()));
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
                tiles.push(tile.into());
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
                    tiles: vec![tile.into()],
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
    delete: Option<UnitOrder>,
    pending: &PendingMoveDestinationSelection,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    attacks: &[(awvm::semantic::CellIdx, Option<awvm::combat::Forecast>)],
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

    let fire = |(position, forecast): (Pos, &Option<awvm::combat::Forecast>)| UnitActionOption {
        name: "Fire".to_string(),
        action: UnitOrder::Move {
            action: PostMoveAction::Attack {
                target: position.into(),
            },
        },
        forecast: forecast
            .clone()
            .and_then(|forecast| describe_forecast(forecast, position, unit_selection)),
        cargo: None,
    };
    // A pipe seam is shot at by choice, and seldom, so it waits behind the
    // capture: the first row is the order a hurried Enter gives.
    let (units, seams): (Vec<_>, Vec<_>) = attacks
        .iter()
        .filter_map(|(target, forecast)| Some((dimensions.position_of(*target)?, forecast)))
        .partition(|(position, _)| {
            !matches!(
                forecast_target(*position, unit_selection),
                Some(ForecastTarget::Tile { .. })
            )
        });
    options.extend(units.into_iter().map(fire));
    if offers(OrderKind::Capture) {
        options.push(UnitActionOption::plain(
            "Capture",
            UnitOrder::Move {
                action: PostMoveAction::Capture,
            },
        ));
    }
    options.extend(seams.into_iter().map(fire));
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
                action: PostMoveAction::Launch {
                    target: (*target).into(),
                },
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
    options.extend(delete.map(|order| UnitActionOption::plain("Delete", order)));

    options
}

/// Whether deleting `unit`, and its cargo with it, leaves its army none.
fn is_last_unit(state: &awvm::semantic::State, unit: awvm::semantic::UnitId) -> bool {
    use awvm::semantic::Location;

    let Some(owner) = state.units.get(unit).map(|unit| unit.owner) else {
        return false;
    };
    !state.units.iter().any(|other| {
        other.owner == owner
            && other.id != unit
            && !matches!(other.location, Location::Cargo { transport, .. } if transport == unit)
    })
}

/// Put a name and a sprite on what the numbers are about.
///
/// The bracket itself is AWVM's; everything added here is identity, read off
/// the board the player is looking at. A target with neither a unit nor a
/// destructible tile standing on it is a target this client cannot name, and an
/// unnamed forecast is worse than none.
fn describe_forecast(
    forecast: awvm::combat::Forecast,
    position: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<AttackForecast> {
    let target = forecast_target(position, unit_selection)?;
    let health_hidden = forecast.target_hp == awvm::combat::HpRange::ANY;
    let (low, high) = forecast.target_bars_left();
    let bracket = |range: awvm::combat::DamageRange| DamageBracket {
        low: range.low,
        high: range.high,
    };
    Some(AttackForecast {
        health_left: (!health_hidden && matches!(target, ForecastTarget::Unit { .. }))
            .then_some(HealthLeft { low, high }),
        target,
        damage: bracket(forecast.attack),
        fate: forecast.target_fate(),
        reply: forecast.counter.map(|range| Reply {
            damage: bracket(range),
            first: forecast.counter_first,
            attacker: forecast.attacker_fate(),
        }),
        health_hidden,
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
        UnitOrder::Delete { .. } => command_sinks.delete_unit_command.as_deref().map(|sink| {
            sink.emit(DeleteUnitCommandRequested { unit_id });
            CommittedKind::Delete
        }),
        UnitOrder::Move { action } => command_sinks.move_command.as_deref().map(|sink| {
            sink.emit(MoveCommandRequested {
                unit_id,
                path: pending.path.iter().copied().map(Tile::from).collect(),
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
                        position: position.into(),
                    });
                    CommittedKind::Unload
                })
            } else {
                // Nothing was sent while the drop was being aimed. The move
                // goes now, and the unload once it has landed.
                command_sinks.move_command.as_deref().map(|sink| {
                    sink.emit(MoveCommandRequested {
                        unit_id,
                        path: pending.path.iter().copied().map(Tile::from).collect(),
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
        range: selection.move_range.clone(),
        attack_targets: selection.attack_targets.approaches.clone(),
        path: pending.path.clone(),
        destination: pending.destination,
        attack_intent: pending.attack_intent,
        kind,
    });

    // The order is on its way. The board stops offering anything until the
    // server has spoken, but the unit stays selected so the ordinary
    // invalidation pass can retire the selection once it actually moves.
    close_unit_actions(actions.sink.as_deref(), false);
    actions.emitted.0 = None;
    *selection.drop = DropTargets::default();
    selection.pending_destination.0 = None;
    *selection.move_range = MoveRange::default();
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
    *selection.move_range = snapshot.range;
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
    mut stepped_back: MessageWriter<SteppedBack>,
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
        // So is a press on the target these orders were opened on: it is the
        // second press that fires.
        Dismissal::PressOutside
            if cursor.tile().is_some_and(|tile| {
                selection
                    .pending_destination
                    .0
                    .as_ref()
                    .is_some_and(|pending| pending.attack_intent == Some(tile))
            }) => {}
        Dismissal::Back | Dismissal::PressOutside if selection.drop.armed.is_some() => {
            selection.drop.disarm();
        }
        // Nor is a press on an enemy in reach of the chosen tile: letting go
        // of the tile here would fire from the cheapest one instead.
        Dismissal::PressOutside
            if (cursor.tile())
                .and_then(|tile| selection.attack_targets.approaches.get(&tile))
                .zip(selection.pending_destination.0.as_ref())
                .is_some_and(|(from, pending)| from.contains(&pending.destination)) => {}
        // The press that dismissed them is answered by the board.
        Dismissal::PressOutside => return_to_unit_selected(&mut selection),
        Dismissal::Back | Dismissal::Close => {
            return_to_unit_selected(&mut selection);
            stepped_back.write(SteppedBack::Orders);
        }
    }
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
    sink.emit(UnitActionsChanged::open(menu.clone()));
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::features::input::{DragOwner, PointerGesture, PointerGestureKind};
    use crate::modes::play::test_support::*;
    use crate::modes::play::visuals::{DestinationGhost, MOVE_RANGE_SPRITE_SIZE};
    use awbrn_bevy::MapPosition;
    use awbrn_bevy::world::UnitId;
    use awbrn_bevy::world::{BoardIndex, CarriedBy, Faction, FriendlyFactions, Unit, UnitActive};
    use awbrn_types::{GraphicalTerrain, PlayerFaction};
    use awvm::semantic::{AwbwVisibility, PlayerId, State, observe};
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// One click on a target never fires. A hover aims by passing, so the
    /// click opens the orders on Fire at it, the same orders a click on a
    /// destination opens, and a second click on the target answers them.
    /// A pipe seam beside a road is a target a player can click meaning to
    /// walk there; the menu is where they find out it is a shot.
    #[test]
    fn a_click_on_a_target_opens_the_orders_and_a_second_click_fires() {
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

        app.insert_resource(Time::<()>::default());
        click_tile(&mut app, origin);
        // The hover a mouse's click always follows.
        {
            let mut hovered = app.world_mut().resource_mut::<ProposedMovePath>();
            hovered.path = vec![origin, Pos::new(1, 1), Pos::new(2, 1)];
            hovered.attack_intent = Some(target);
        };
        app.update();
        click_tile(&mut app, target);
        app.update();

        assert!(
            commands.lock().unwrap().is_empty(),
            "one click sends nothing"
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        let menu = menus
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find_map(|event| event.menu.clone())
            .expect("the click opened the orders");
        assert_eq!(menu.destination, Tile::new(2, 1));
        let preselected = menu.preselected.expect("the orders open on a row");
        assert_eq!(
            menu.options[preselected].action,
            UnitOrder::Move {
                action: PostMoveAction::Attack {
                    target: target.into()
                }
            },
            "the orders open on Fire at the target that was clicked"
        );

        // The page hears the press go down outside the orders and dismisses
        // them, before the board hears the click. A press on the target the
        // orders were opened on is the answer arriving, not a change of mind.
        // The board's cursor stands where the press is: here, the keyboard's
        // stands in for the pointer's.
        app.insert_resource(crate::features::input::KeyboardCursor(Some(target)));
        app.world_mut()
            .write_message(UnitActionDismissed(Dismissal::PressOutside));
        app.update();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected,
            "the orders stay open under the press on their target"
        );
        assert!(
            crate::modes::play::unit_actions_open(app.world()),
            "and the page is told they are kept"
        );

        // A double-click's second press comes too soon to be an answer to
        // orders the player has not yet seen.
        let advance = |app: &mut App, millis: u64| {
            (app.world_mut().resource_mut::<Time>()).advance_by(Duration::from_millis(millis));
        };
        advance(&mut app, 120);
        click_tile(&mut app, target);
        app.update();
        assert!(
            commands.lock().unwrap().is_empty(),
            "a double-click is one click"
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );

        // Frames pass, and a click once the orders have been seen answers
        // them.
        advance(&mut app, 300);
        advance(&mut app, 16);
        click_tile(&mut app, target);
        // The choice is read on the next frame, which is where the order is
        // sent and the board starts waiting on the server.
        app.update();
        let commands = commands.lock().unwrap();
        let command = commands.last().expect("the second click fired");
        assert_eq!(
            command.action,
            PostMoveAction::Attack {
                target: target.into()
            }
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::AwaitingServer
        );
    }

    /// A press on an enemy with orders open fires from the tile they are for,
    /// when it can, and from the cheapest otherwise. The page dismisses the
    /// orders before the board hears the click.
    #[test]
    fn a_click_on_a_target_keeps_the_chosen_tile() {
        let target = Pos::new(3, 1);
        for (chosen, fires_from) in [
            (Pos::new(3, 0), Pos::new(3, 0)),
            (Pos::new(1, 0), Pos::new(2, 1)),
        ] {
            let mut app = friendly_board(5, 3);
            app.insert_resource(Time::<()>::default());
            app.insert_resource(EventSink::<UnitActionsChanged>::new(|_| {}));
            let commands = capture::<MoveCommandRequested>(&mut app);
            for (at, unit, faction) in [
                (
                    Pos::new(0, 1),
                    awbrn_types::Unit::Tank,
                    PlayerFaction::OrangeStar,
                ),
                (target, awbrn_types::Unit::Infantry, PlayerFaction::BlueMoon),
            ] {
                spawn_unit(&mut app, at, unit, faction, true, Some(99));
            }
            click_tile(&mut app, Pos::new(0, 1));
            click_tile(&mut app, chosen);

            let press_target = |app: &mut App| {
                app.insert_resource(crate::features::input::KeyboardCursor(Some(target)));
                app.world_mut()
                    .write_message(UnitActionDismissed(Dismissal::PressOutside));
                app.update();
                click_tile(app, target);
                app.update();
            };
            press_target(&mut app);
            press_target(&mut app);
            assert!(
                commands.lock().unwrap().is_empty(),
                "a double-click is one click"
            );

            for millis in [300, 16] {
                (app.world_mut().resource_mut::<Time>()).advance_by(Duration::from_millis(millis));
            }
            press_target(&mut app);
            let commands = commands.lock().unwrap();
            let command = commands.last().expect("the next click fires");
            assert_eq!(command.path.last(), Some(&fires_from.into()));
            assert_eq!(
                command.action,
                PostMoveAction::Attack {
                    target: target.into()
                }
            );
        }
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
        {
            let told = previews.lock().unwrap();
            let told = told.last().expect("a unit in hand prices its targets");
            assert_eq!(told.aim(), None, "nothing is aimed at yet");
            let preview = told.preview.as_ref().unwrap();
            let targets: Vec<_> = preview.targets.iter().map(|aim| aim.target).collect();
            assert_eq!(targets, [Tile::from(target)])
        };

        // Aim the way a hovering cursor does, without pressing anything.
        {
            let mut proposed = app.world_mut().resource_mut::<ProposedMovePath>();
            proposed.path = vec![origin, Pos::new(1, 1), Pos::new(2, 1)];
            proposed.attack_intent = Some(target);
        };
        app.update();

        let previews = previews.lock().unwrap();
        let aim = previews
            .last()
            .expect("aiming prices the exchange")
            .aim()
            .expect("a tank can answer for what it would do to an infantry");
        let forecast = &aim.forecast;
        // A base of 75 and Nell's luck of 0 to 19, less a plain's tenth, on a
        // health shown as 10: 91 to 100.
        assert_eq!(forecast.damage, DamageBracket { low: 67, high: 84 });
        assert!(!forecast.health_hidden, "its health is in plain view");
        assert!(matches!(&forecast.target, ForecastTarget::Unit { unit, .. }
                if *unit == awvm::ruleset::UnitKind::Infantry));
        assert_eq!(forecast.health_left, Some(HealthLeft { low: 1, high: 4 }));
        let charge = aim.charge.expect("a unit charges both sides");
        assert!(charge.target.low > charge.attacker.low);
        assert_eq!(aim.target, target.into());
        let told = previews.last().unwrap().preview.as_ref().unwrap();
        assert_eq!(told.units, [origin, target].map(Tile::from));
        assert_eq!(told.route.len(), 3);
    }

    /// What a commander hides of its units is not in the forecast either.
    #[test]
    fn a_hidden_targets_forecast_says_nothing_of_its_health() {
        use awbrn_types::{GraphicalHp, Unit};
        let mut app = friendly_board(5, 3);
        let previews = capture::<AttackPreviewChanged>(&mut app);
        let (origin, target) = (Pos::new(0, 1), Pos::new(1, 1));
        spawn_unit(
            &mut app,
            origin,
            Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let enemy = spawn_unit(
            &mut app,
            target,
            Unit::Tank,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );
        click_tile(&mut app, origin);

        let mut seen = serde_json::to_value(
            &app.world()
                .resource::<awbrn_bevy::replay::RecipientObservations>()
                .all()[0],
        )
        .unwrap();
        seen["players"][1]["commanders"][0]["id"] = "sonja".into();
        let unit = seen["units"].as_array_mut().unwrap().iter_mut();
        for unit in unit.filter(|unit| unit["owner"] == "1") {
            unit["hp"] = "hidden".into();
        }
        let seen: awvm::semantic::Observation = serde_json::from_value(seen).unwrap();
        let hp = seen.units.iter().find_map(|unit| match unit.hp {
            hp @ awvm::semantic::ObservedUnitHp::Hidden(_) => Some(GraphicalHp::from(hp)),
            _ => None,
        });
        app.world_mut()
            .entity_mut(enemy)
            .insert(hp.expect("a hidden health"));
        app.world_mut()
            .resource_mut::<awbrn_bevy::replay::RecipientObservations>()
            .set(vec![seen]);
        app.update();

        let previews = previews.lock().unwrap();
        let forecast = &previews.last().unwrap().preview.as_ref().unwrap().targets[0].forecast;
        assert!(forecast.health_hidden);
        assert_eq!(forecast.health_left, None);
        assert!(matches!(
            forecast.target,
            ForecastTarget::Unit { health: None, .. }
        ));
    }

    /// A power used with an aim held raises its forecast, in the open orders
    /// as well, and lengthens the unit's reach. The aim is dropped only once
    /// its target is out of reach.
    #[test]
    fn a_power_used_with_an_aim_held_moves_the_forecast_and_the_reach() {
        let mut app = friendly_board(12, 3);
        let menus = capture::<UnitActionsChanged>(&mut app);
        let previews = capture::<AttackPreviewChanged>(&mut app);
        let (origin, near, far) = (Pos::new(0, 1), Pos::new(2, 2), Pos::new(8, 1));
        for (at, unit, army) in [
            (origin, awbrn_types::Unit::Tank, PlayerFaction::OrangeStar),
            (near, awbrn_types::Unit::Tank, PlayerFaction::BlueMoon),
            (far, awbrn_types::Unit::Tank, PlayerFaction::BlueMoon),
        ] {
            spawn_unit(&mut app, at, unit, army, true, Some(99));
        }
        let use_power = |app: &mut App, power: &str| {
            let observations = app
                .world()
                .resource::<awbrn_bevy::replay::RecipientObservations>()
                .all()
                .iter()
                .map(|seen| {
                    let mut seen = serde_json::to_value(seen).unwrap();
                    seen["players"][0]["commanders"][0]["id"] = "max".into();
                    seen["players"][0]["power_state"] = match power {
                        "none" => serde_json::json!({ "type": "none" }),
                        power => serde_json::json!({ "type": power, "commander_slot": 0 }),
                    };
                    serde_json::from_value(seen).unwrap()
                })
                .collect();
            app.world_mut()
                .resource_mut::<awbrn_bevy::replay::RecipientObservations>()
                .set(observations);
            app.update();
        };
        click_tile(&mut app, origin);
        click_tile(&mut app, near);
        use_power(&mut app, "none");
        use_power(&mut app, "cop");

        let told = previews.lock().unwrap().clone();
        let [.., before, after] = told.as_slice() else {
            panic!("the power is told: {told:?}");
        };
        let (was, is) = (before.aim().unwrap(), after.aim().unwrap());
        assert!(is.forecast.damage.low > was.forecast.damage.high);
        let reach = |told: &AttackPreviewChanged| told.preview.as_ref().unwrap().targets.len();
        assert_eq!(reach(before), 1);
        assert_eq!(reach(after), 2, "a longer drive reaches the next");
        let menu = menus.lock().unwrap().last().unwrap().menu.clone().unwrap();
        let offered = menu.options.iter().find_map(|row| row.forecast.as_ref());
        assert_eq!(offered, Some(&is.forecast));

        {
            let mut proposed = app.world_mut().resource_mut::<ProposedMovePath>();
            proposed.path = (0..=7).map(|x| Pos::new(x, 1)).collect();
            proposed.attack_intent = Some(far);
        };
        let intent = |app: &App| app.world().resource::<ProposedMovePath>().attack_intent;
        app.update();
        assert_eq!(intent(&app), Some(far));
        use_power(&mut app, "none");
        assert_eq!(intent(&app), None);
    }

    /// The forecast names the tile it is aimed at, and moves with the aim
    /// even to a target that prices the same.
    #[test]
    fn a_new_aim_that_prices_the_same_still_moves_the_forecast() {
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
        let targets = [Pos::new(3, 1), Pos::new(2, 2)];
        spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        for target in targets {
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

        for target in targets {
            let mut proposed = app.world_mut().resource_mut::<ProposedMovePath>();
            proposed.path = vec![origin, Pos::new(1, 1), Pos::new(2, 1)];
            proposed.attack_intent = Some(target);
            app.update();
        }

        let previews = previews.lock().unwrap();
        let [.., first, second] = previews.as_slice() else {
            panic!("each aim is told: {previews:?}");
        };
        let (first, second) = (first.aim().unwrap(), second.aim().unwrap());
        assert_eq!(first.forecast, second.forecast);
        assert_eq!([first.target, second.target], targets.map(Tile::from));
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
                .any(|option| matches!(option.action, UnitOrder::Delete { .. }))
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
        let menu = received
            .last()
            .and_then(|event| event.menu.as_ref())
            .expect("unit action menu");
        assert_eq!(menu.destination, Tile::new(0, 0));
        assert!(menu.options.iter().any(|option| option.action
            == UnitOrder::Move {
                action: PostMoveAction::Capture,
            }));
    }

    /// Infantry on a city with an enemy above and a pipe seam beside it: the
    /// enemy is offered first, then the capture, then the seam, so a hurried
    /// Enter beside a seam alone captures rather than wasting the unit on it.
    #[test]
    fn a_pipe_seam_is_offered_after_the_capture() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 3, 3);
        for (at, terrain) in [
            (
                Pos::new(1, 1),
                GraphicalTerrain::Property(awbrn_types::Property::City(
                    awbrn_types::Faction::Neutral,
                )),
            ),
            (
                Pos::new(2, 1),
                GraphicalTerrain::PipeSeam(awbrn_types::PipeSeamType::Vertical),
            ),
        ] {
            app.world_mut()
                .resource_mut::<GameMap>()
                .set_terrain(at, terrain);
        }
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        for (at, faction) in [
            (Pos::new(1, 1), PlayerFaction::OrangeStar),
            (Pos::new(1, 0), PlayerFaction::BlueMoon),
        ] {
            spawn_unit(
                &mut app,
                at,
                awbrn_types::Unit::Infantry,
                faction,
                true,
                Some(99),
            );
        }
        let menus = capture::<UnitActionsChanged>(&mut app);

        click_tile(&mut app, Pos::new(1, 1));
        click_tile(&mut app, Pos::new(1, 1));

        let menus = menus.lock().unwrap();
        let menu = menus.last().and_then(|event| event.menu.as_ref()).unwrap();
        let orders: Vec<_> = (menu.options.iter())
            .filter_map(|option| match &option.action {
                UnitOrder::Move { action } => Some(action.clone()),
                _ => None,
            })
            .take(3)
            .collect();
        assert_eq!(
            orders,
            [
                PostMoveAction::Attack {
                    target: Pos::new(1, 0).into()
                },
                PostMoveAction::Capture,
                PostMoveAction::Attack {
                    target: Pos::new(2, 1).into()
                },
            ]
        );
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
                path: vec![Tile::new(2, 2), Tile::new(2, 1)],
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
                    tiles: vec![Tile::new(1, 0), Tile::new(0, 1)],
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
                position: Tile::new(1, 0),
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
            .position(|option| matches!(option.action, UnitOrder::Delete { .. }))
            .expect("the current-tile menu must offer deletion");
        assert!(menus.lock().unwrap().iter().any(|event| {
            event.menu.as_ref().is_some_and(|menu| {
                menu.options
                    .iter()
                    .any(|option| matches!(option.action, UnitOrder::Delete { .. }))
            })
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

    /// The last unit of an army is told apart from one with company, and a
    /// transport's cargo, which goes with it, is no company.
    #[test]
    fn delete_says_when_it_takes_the_last_unit() {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/transport/unload-infantry-from-apc.json"),
        )
        .unwrap();
        let fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let mut state: State = serde_json::from_value(fixture["initial_state"].clone()).unwrap();
        let (apc, infantry) = (state.units[0].id, state.units[1].id);
        assert!(is_last_unit(&state, apc), "its cargo goes with it");
        assert!(!is_last_unit(&state, infantry), "the transport is left");

        let mut other = state.units[1];
        other.id = awvm::semantic::UnitId::new(9);
        other.location = awvm::semantic::Location::Board {
            position: Pos::new(1, 0),
        };
        state.units.push(other);
        assert!(!is_last_unit(&state, apc));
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
        let menu = received
            .last()
            .and_then(|event| event.menu.as_ref())
            .expect("unload menu");
        assert_eq!(menu.destination, Tile::new(1, 0));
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
                        tiles: vec![Tile::new(0, 0)],
                    },
                )
            }]
        );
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
            let menu = (menus.lock().unwrap().last())
                .and_then(|event| event.menu.clone())
                .expect("orders");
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
        tap_tile(&mut app, Pos::new(2, 1), true);
        assert!(sent.lock().unwrap().is_empty(), "the first tap only aims");
        let menu = (menus.lock().unwrap().last())
            .and_then(|event| event.menu.clone())
            .unwrap();
        assert_eq!(menu.armed, Some(unload_row(&app)));
        assert_eq!(menu.aim.map(|aim| (aim.x, aim.y)), Some((2, 1)));

        tap_tile(&mut app, Pos::new(2, 1), true);
        assert_eq!(
            sent.lock().unwrap().as_slice(),
            &[UnloadCommandRequested {
                transport_id: unit_id_of(&app, apc),
                cargo_id: unit_id_of(&app, cargo),
                position: Tile::new(2, 1),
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
        let tap = gesture(&app, PointerGestureKind::Tap, Some(Pos::new(1, 2)));
        app.world_mut()
            .resource_mut::<Messages<PointerGesture>>()
            .write(tap);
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

    /// Only a step back says it is one. Escape closes the orders, then lets
    /// the unit go, and each report says the player stepped back. An order
    /// chosen closes them and its unit is let go once it has acted, an
    /// Escape pressed while it is out included, and neither report says so:
    /// the order says itself.
    #[test]
    fn only_a_step_back_closes_the_orders_or_lets_the_unit_go_as_one() {
        let mut app = friendly_board(5, 5);
        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let menus = capture::<UnitActionsChanged>(&mut app);
        let readings = capture::<crate::features::event_bus::UnitInspectionChanged>(&mut app);
        capture::<MoveCommandRequested>(&mut app);
        let escape = |app: &mut App| {
            let mut keys = app.world_mut().resource_mut::<ButtonInput<KeyCode>>();
            keys.press(KeyCode::Escape);
            app.update();
            let mut keys = app.world_mut().resource_mut::<ButtonInput<KeyCode>>();
            keys.release(KeyCode::Escape);
            keys.clear();
        };
        let last_close = |menus: &Mutex<Vec<UnitActionsChanged>>| {
            let menus = menus.lock().unwrap();
            let close = menus.last().filter(|event| event.menu.is_none());
            close.expect("the orders closed").stepped_back
        };
        let last_let_go =
            |readings: &Mutex<Vec<crate::features::event_bus::UnitInspectionChanged>>| {
                let readings = readings.lock().unwrap();
                let end = readings.last().filter(|reading| reading.unit.is_none());
                end.expect("the reading ended").stepped_back
            };

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 1));
        escape(&mut app);
        assert!(last_close(&menus), "Escape closed the orders");
        escape(&mut app);
        assert!(last_let_go(&readings), "Escape let the unit go");

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 1));
        app.world_mut()
            .resource_mut::<Messages<UnitActionDismissed>>()
            .write(UnitActionDismissed(Dismissal::Back));
        app.update();
        assert!(last_close(&menus), "Back closed the orders");
        assert!(!crate::modes::play::unit_actions_open(app.world()));

        click_tile(&mut app, Pos::new(2, 1));
        let wait = app
            .world()
            .resource::<OfferedActions>()
            .0
            .iter()
            .position(|option| {
                option.action
                    == UnitOrder::Move {
                        action: PostMoveAction::Wait,
                    }
            })
            .expect("the unit may wait there");
        app.world_mut()
            .resource_mut::<Messages<UnitActionChosen>>()
            .write(UnitActionChosen { index: wait });
        app.update();
        assert!(!last_close(&menus), "an order closed the orders");

        escape(&mut app);
        app.world_mut().entity_mut(unit).remove::<UnitActive>();
        app.update();
        assert!(!last_let_go(&readings), "the order's unit was let go");

        // A unit only read, the enemy's or one of ours that has moved, is let
        // go by Escape as one in hand is.
        for (at, faction, active) in [
            (Pos::new(0, 0), PlayerFaction::BlueMoon, true),
            (Pos::new(4, 4), PlayerFaction::OrangeStar, false),
        ] {
            spawn_unit(
                &mut app,
                at,
                awbrn_types::Unit::Infantry,
                faction,
                active,
                Some(99),
            );
            click_tile(&mut app, at);
            assert!(
                app.world()
                    .resource::<crate::modes::play::inspect::InspectedUnit>()
                    .0
                    .is_some(),
                "{faction:?} is read"
            );
            escape(&mut app);
            assert!(last_let_go(&readings), "Escape let {faction:?}'s unit go");
        }
    }
}
