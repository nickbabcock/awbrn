use super::production::BuildableSites;
use super::{
    AttackTargets, DropTargets, MoveRange, OfferedActions, PendingMoveDestination, PlayUiPhase,
    ProposedMovePath,
};
use crate::core::coords::{TILE_SIZE, position_to_world_translation};
use crate::core::{DrawLayer, GameMode, VisualFootprint};
use crate::features::event_bus::UnitOrder;
use crate::features::input::{BoardCursor, TILE_CORE_SPRITE_SIZE};
use crate::visuals::UiAtlas;
use crate::visuals::course_arrow::{COURSE_ARROW_SPRITE_SIZE, build_course_arrow_spawns};
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{CarriedBy, GameMap, GraphicalHp};
use awbrn_content::{UiFrame, UnitOverlay, unit_overlay_spec};
use awbrn_map::Pos;
use bevy::prelude::*;

pub(crate) const MOVE_RANGE_GLASS_COLOR: Color = Color::srgba(0.18, 0.82, 0.9, 0.28);

pub(crate) const MOVE_RANGE_GLASS_LIGHT_EDGE: Color = Color::srgba(0.82, 1.0, 1.0, 0.82);

pub(crate) const MOVE_RANGE_GLASS_DARK_EDGE: Color = Color::srgba(0.02, 0.34, 0.42, 0.72);

const MOVE_RANGE_EDGE_WIDTH: f32 = 1.0;

/// Where a tile's light edges sit over its glass.
pub(crate) const LIGHT_EDGE_Z: f32 = 0.01;

/// The dark edges sit over the light ones, so the two corners where a light
/// edge meets a dark one, top right and bottom left, are dark: the shadow of
/// a bevel lit from the top left runs the whole length of its side. Equal
/// depths would leave those corners to the renderer, which draws sprites of
/// one depth in no set order, and so a corner could change from one frame to
/// the next, or between renderers. Half a row's depth bias, so the edges stay
/// apart from every other row's.
pub(crate) const DARK_EDGE_Z: f32 = LIGHT_EDGE_Z + 0.0005;

/// Drop tiles wear the range's glass, framed at twice its edge: the cyan fill
/// alone vanishes over sea, shoal and river, where cargo is often put down.
const DROP_TARGET_EDGE_WIDTH: f32 = MOVE_RANGE_EDGE_WIDTH * 2.0;

const PROPOSED_PATH_COLOR: Color = Color::srgba(0.88, 1.0, 0.96, 0.96);

/// The base under the cursor has something to build. Gold rather than the
/// range's cyan or a target's red: it is neither a place a unit may go nor one
/// it may fire on, and reading it as either would be worse than not seeing it.
const BUILD_SITE_GLASS_COLOR: Color = Color::srgba(1.0, 0.78, 0.16, 0.30);

const BUILD_SITE_GLASS_LIGHT_EDGE: Color = Color::srgba(1.0, 0.95, 0.74, 0.86);

const BUILD_SITE_GLASS_DARK_EDGE: Color = Color::srgba(0.4, 0.26, 0.0, 0.78);

const ATTACK_TARGET_GLASS_COLOR: Color = Color::srgba(0.92, 0.08, 0.12, 0.38);

const ATTACK_TARGET_GLASS_LIGHT_EDGE: Color = Color::srgba(1.0, 0.64, 0.66, 0.88);

const ATTACK_TARGET_GLASS_DARK_EDGE: Color = Color::srgba(0.42, 0.01, 0.03, 0.82);

const TARGET_RETICLE_ROTATIONS_PER_SECOND: f32 = 0.5;

const TARGET_RETICLE_PULSES_PER_SECOND: f32 = 0.8;

const TARGET_RETICLE_PULSE_SCALE: f32 = 0.1;

pub(super) const MOVE_RANGE_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: DrawLayer::MOVE_RANGE_OVERLAY,
};

const ATTACK_TARGET_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: DrawLayer::UNIT + 1,
};

const TARGET_RETICLE_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: DrawLayer::COURSE_ARROW + 1,
};

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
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

    // The glass goes with the board, so a reloaded board lights it again.
    if target == *lit && !sites.is_changed() && highlights.is_empty() == target.is_none() {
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
    fill: Color,
    light_edge: Color,
    dark_edge: Color,
}

/// One tile of glass framed on its own, lit from the top left.
fn spawn_tile_glass(
    commands: &mut Commands,
    marker: impl Component + Copy,
    center: Vec3,
    glass: TileGlass,
) {
    commands.spawn((
        marker,
        Sprite::from_color(glass.fill, Vec2::splat(TILE_SIZE)),
        Transform::from_translation(center),
    ));
    let half = (TILE_SIZE - MOVE_RANGE_EDGE_WIDTH) * 0.5;
    let horizontal = Vec2::new(TILE_SIZE, MOVE_RANGE_EDGE_WIDTH);
    let vertical = Vec2::new(MOVE_RANGE_EDGE_WIDTH, TILE_SIZE);
    let edges = [
        (
            horizontal,
            Vec3::new(0.0, half, LIGHT_EDGE_Z),
            glass.light_edge,
        ),
        (
            vertical,
            Vec3::new(-half, 0.0, LIGHT_EDGE_Z),
            glass.light_edge,
        ),
        (
            horizontal,
            Vec3::new(0.0, -half, DARK_EDGE_Z),
            glass.dark_edge,
        ),
        (vertical, Vec3::new(half, 0.0, DARK_EDGE_Z), glass.dark_edge),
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
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
pub struct MoveRangeHighlight;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
pub struct AttackTargetHighlight;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
pub struct AttackTargetReticle;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
pub struct ProposedPathArrow;

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
pub struct DestinationGhost;

/// How solid the unit looks standing on the tile it has not reached yet.
const GHOST_ALPHA: f32 = 0.45;

/// Cargo about to be put down is drawn more solid than a moving unit's ghost,
/// so it holds over dark water.
const DROP_GHOST_ALPHA: f32 = 0.6;

/// The layer the ghost draws on: above the range wash and above the units, so
/// it reads as the unit having already arrived.
const DESTINATION_GHOST_Z: i8 = DrawLayer::UNIT + 1;

/// That is the course arrow's layer, and the arrow's tip lies on the ghost's
/// tile, at the same depth: the renderer would draw the two in no set order.
/// The ghost goes over the tip, by half a row's depth bias so it stays apart
/// from every other row's.
const GHOST_OVER_ARROW_Z: f32 = 0.0005;

/// Where a ghost of a `footprint` sprite stands on `position`.
fn ghost_translation(footprint: &VisualFootprint, position: Pos, map: &GameMap) -> Vec3 {
    let footprint = VisualFootprint {
        z_index: DESTINATION_GHOST_Z,
        ..*footprint
    };
    position_to_world_translation(&footprint, position, map) + Vec3::Z * GHOST_OVER_ARROW_Z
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
                0 => Vec3::new(0.0, half, LIGHT_EDGE_Z),
                1 => Vec3::new(-half, 0.0, LIGHT_EDGE_Z),
                2 => Vec3::new(0.0, -half, DARK_EDGE_Z),
                _ => Vec3::new(half, 0.0, DARK_EDGE_Z),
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
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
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
            (across, Vec2::Y * rim, light, LIGHT_EDGE_Z),
            (across, Vec2::NEG_Y * rim, light, LIGHT_EDGE_Z),
            (down, Vec2::NEG_X * rim, light, LIGHT_EDGE_Z),
            (down, Vec2::X * rim, light, LIGHT_EDGE_Z),
            (
                Vec2::new(inner, 1.0),
                Vec2::NEG_Y * bevel,
                dark,
                DARK_EDGE_Z,
            ),
            (Vec2::new(1.0, inner), Vec2::X * bevel, dark, DARK_EDGE_Z),
        ];
        for (size, offset, color, z) in bars {
            commands.spawn((
                DropTargetHighlight,
                Sprite::from_color(color, size),
                Transform::from_translation(center + offset.extend(z)),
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
        let mut sprite = ui_atlas.sprite(spawn.kind.frame());
        sprite.color = PROPOSED_PATH_COLOR;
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
        ui_atlas.sprite(UiFrame::EffectsTarget),
        Transform::from_translation(position_to_world_translation(
            &TARGET_RETICLE_SPRITE_SIZE,
            target,
            &game_map,
        )),
    ));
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
pub(super) type SelectionMarks = Or<(
    With<MoveRangeHighlight>,
    With<AttackTargetHighlight>,
    With<AttackTargetReticle>,
    With<ProposedPathArrow>,
    With<DestinationGhost>,
    With<DropTargetHighlight>,
    With<DropAimGhost>,
)>;

/// Draw the unit where it would end up, faintly, while the menu is open.
///
/// `DestinationSelected` used to look almost exactly like `UnitSelected`, which
/// is what made an accidental commit so cheap to make and so expensive to
/// discover.
pub(crate) fn sync_destination_ghost(
    mut commands: Commands,
    game_map: Res<GameMap>,
    pending: Res<PendingMoveDestination>,
    sprites: Query<(&Sprite, &VisualFootprint)>,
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
    let mut ghost = sprite.clone();
    ghost.color = ghost.color.with_alpha(GHOST_ALPHA);
    commands.spawn((
        DestinationGhost,
        ghost,
        Transform::from_translation(ghost_translation(
            sprite_size,
            pending.destination,
            &game_map,
        )),
    ));
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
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
    cargo: Query<(&UnitId, &Sprite, &VisualFootprint, Option<&GraphicalHp>), With<CarriedBy>>,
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

    let mut ghost = sprite.clone();
    ghost.color = Color::WHITE.with_alpha(DROP_GHOST_ALPHA);
    let mut entity = commands.spawn((
        DropAimGhost,
        ghost,
        Transform::from_translation(ghost_translation(sprite_size, aim, &game_map)),
    ));
    if let Some(digit) = hp
        .copied()
        .and_then(|hp| unit_overlay_spec(UnitOverlay::Health(hp)))
    {
        entity.with_child((
            ui_atlas.sprite(digit.frame),
            Transform::from_translation(Vec3::new(digit.offset.x, -digit.offset.y, 1.0)),
        ));
    }
    commands.spawn((
        DropAimGhost,
        ui_atlas.sprite(UiFrame::EffectsTileCursor),
        Transform::from_translation(position_to_world_translation(
            &TILE_CORE_SPRITE_SIZE,
            aim,
            &game_map,
        )),
    ));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modes::play::test_support::*;
    use crate::modes::play::{
        PendingMoveDestinationSelection, SelectedUnit, SelectedUnitSelection,
    };
    use awbrn_bevy::world::FriendlyFactions;
    use awbrn_types::PlayerFaction;
    use std::collections::HashMap;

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

    /// Panics if two sprites marked `M` of different colors overlap at one
    /// depth. A renderer draws sprites of equal depth in no set order, so
    /// where they overlap the color is chance's.
    fn assert_overlaps_ordered<M: Component>(app: &mut App) -> usize {
        let sprites = app
            .world_mut()
            .query_filtered::<(&Sprite, &Transform), With<M>>()
            .iter(app.world())
            .map(|(sprite, transform)| {
                let size = sprite.custom_size.expect("glass is drawn at a size");
                let min = transform.translation.truncate() - size * 0.5;
                (
                    Rect::from_corners(min, min + size),
                    transform.translation.z,
                    sprite.color,
                )
            })
            .collect::<Vec<_>>();
        for (i, (a, az, ac)) in sprites.iter().enumerate() {
            for (b, bz, bc) in &sprites[i + 1..] {
                let overlap = a.intersect(*b);
                if overlap.width() > 0.0 && overlap.height() > 0.0 && az == bz {
                    assert_eq!(ac, bc, "{a:?} and {b:?} overlap at depth {az}");
                }
            }
        }
        sprites.len()
    }

    #[test]
    fn glass_corners_have_one_order() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 3);
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Tank,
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
        click_tile(&mut app, Pos::new(1, 1));

        assert!(assert_overlaps_ordered::<MoveRangeHighlight>(&mut app) > 0);
        assert_eq!(
            assert_overlaps_ordered::<AttackTargetHighlight>(&mut app),
            5
        );
    }

    /// The arrow's tip lies on the ghost's tile, on the ghost's layer: the
    /// ghost needs a depth of its own to stand over it.
    #[test]
    fn the_ghost_stands_over_the_arrow_tip() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        let map = app.world().resource::<GameMap>();
        let unit = VisualFootprint {
            width: 23.0,
            height: 24.0,
            z_index: DrawLayer::UNIT,
        };
        for position in [Pos::new(0, 0), Pos::new(2, 3), Pos::new(4, 4)] {
            let ghost = ghost_translation(&unit, position, map).z;
            let tip = position_to_world_translation(&COURSE_ARROW_SPRITE_SIZE, position, map).z;
            assert!(ghost > tip, "{position:?}: ghost at {ghost}, tip at {tip}");
        }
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

        let glass = |app: &mut App| {
            app.world_mut()
                .query_filtered::<(Entity, &Sprite, &Transform), With<AttackTargetHighlight>>()
                .iter(app.world())
                .map(|(entity, sprite, transform)| {
                    (entity, sprite.custom_size, transform.translation.truncate())
                })
                .collect::<Vec<_>>()
        };
        let unit_glass = glass(&mut app);
        let unit_targets = app.world().resource::<AttackTargets>().clone();
        let tile_target = Pos::new(4, 2);
        app.world_mut().resource_mut::<AttackTargets>().approaches =
            HashMap::from([(tile_target, vec![Pos::new(3, 2)])]);
        app.update();
        let tile_glass = glass(&mut app);
        assert_eq!(
            tile_glass.len(),
            5,
            "a legal tile target has the same red glass as a unit target"
        );
        assert!(
            unit_glass
                .iter()
                .all(|(entity, ..)| app.world().get_entity(*entity).is_err()),
            "the unit target's glass is gone"
        );
        let fill = tile_glass
            .iter()
            .find(|(_, size, _)| *size == Some(Vec2::splat(TILE_SIZE)))
            .unwrap();
        let center = crate::core::coords::tile_center_world_position(
            tile_target,
            app.world().resource::<GameMap>(),
        );
        assert_eq!(fill.2, center.to_vec2());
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
}
