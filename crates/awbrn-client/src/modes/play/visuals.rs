use super::production::BuildableSites;
use super::{
    AttackTargets, CommittedCommand, CommittedKind, CommittedSnapshot, DropTargets, MoveRange,
    OfferedActions, PendingMoveDestination, PlaySelectionState, PlayUiPhase, ProposedMovePath,
    return_to_unit_selected,
};
use crate::core::coords::{TILE_SIZE, position_to_world_translation, tile_center_world_position};
use crate::core::{DrawLayer, GameMode, VisualFootprint};
use crate::features::ReducedMotion;
use crate::features::event_bus::{DestinationRefused, EventSink, RefusalReason, UnitOrder};
use crate::features::input::{BoardCursor, TILE_CORE_SPRITE_SIZE};
use crate::features::whole_map::WholeMapOutline;
use crate::modes::replay::navigation::{CourseArrowOf, CourseArrowPiece, CourseFade};
use crate::visuals::animation::UnitPathAnimation;
use crate::visuals::board_frame::BoardFrame;
use crate::visuals::course_arrow::{
    COURSE_ARROW_SPRITE_SIZE, CourseArrowDepth, CourseArrowSpriteKind, build_course_arrow_spawns,
    course_arrow_piece,
};
use crate::visuals::map::MapBackdrop;
use crate::visuals::{UiAtlas, UnitAtlasResource};
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{CarriedBy, Faction, GameMap, GraphicalHp, Unit};
use awbrn_content::{UiFrame, UnitOverlay, get_unit_animation_frames, unit_overlay_spec};
use awbrn_map::Pos;
use awbrn_types::GraphicalMovement;
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;
use std::time::Duration;

/// The range's glass. Strong enough to tint deep sea and a gray road, which a
/// lighter wash left looking untouched, and still clear enough to read the
/// terrain through.
pub(crate) const MOVE_RANGE_GLASS_COLOR: Color = Color::srgba(0.2, 0.86, 1.0, 0.4);

pub(crate) const MOVE_RANGE_GLASS_LIGHT_EDGE: Color = Color::srgba(0.86, 1.0, 1.0, 0.95);

/// The bevel's shadow is near-black teal: over sea and shoal, where the light
/// edge and the fill are close to the water's own blues, the dark side is the
/// edge that carries.
pub(crate) const MOVE_RANGE_GLASS_DARK_EDGE: Color = Color::srgba(0.0, 0.2, 0.28, 0.88);

/// A tile the unit may cross but not stop on, because a unit of its own army
/// stands there and nothing can be done with it: half the glass, so the
/// range still reads as one region and the tile does not read as a place to
/// go.
const PASS_THROUGH_GLASS_COLOR: Color = Color::srgba(0.2, 0.86, 1.0, 0.14);

/// The pass-through tile's hatching: a line every fourth texel down the tile,
/// in the glass's light edge.
const PASS_THROUGH_HATCH_COLOR: Color = Color::srgba(0.86, 1.0, 1.0, 0.7);
const PASS_THROUGH_HATCH_PITCH: f32 = 4.0;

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

/// The base under the cursor has something to build. Gold rather than the
/// range's cyan or a target's red: it is neither a place a unit may go nor one
/// it may fire on, and reading it as either would be worse than not seeing it.
const BUILD_SITE_GLASS_COLOR: Color = Color::srgba(1.0, 0.78, 0.16, 0.30);

const BUILD_SITE_GLASS_LIGHT_EDGE: Color = Color::srgba(1.0, 0.95, 0.74, 0.86);

const BUILD_SITE_GLASS_DARK_EDGE: Color = Color::srgba(0.4, 0.26, 0.0, 0.78);

/// A target's glass lies under the unit, so it can be strong: the unit's own
/// army colors stay whole over it, where a wash laid over the sprite turned
/// every target the same red.
const ATTACK_TARGET_GLASS_COLOR: Color = Color::srgba(0.95, 0.1, 0.12, 0.55);

const ATTACK_TARGET_GLASS_LIGHT_EDGE: Color = Color::srgba(1.0, 0.68, 0.7, 0.95);

const ATTACK_TARGET_GLASS_DARK_EDGE: Color = Color::srgba(0.36, 0.0, 0.02, 0.9);

/// How often the reticle breathes out and in. It moves in whole texels and
/// two steps, so the art never lands between screen pixels.
const TARGET_RETICLE_BREATHS_PER_SECOND: f32 = 0.8;

/// How far each quarter of the reticle steps out on the out-breath.
const TARGET_RETICLE_BREATH: f32 = 1.0;

/// The reticle's art, 26 texels square, quartered.
const TARGET_RETICLE_SIZE: f32 = 26.0;

pub(super) const MOVE_RANGE_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: DrawLayer::MOVE_RANGE_OVERLAY,
};

/// A target's edges stand over the unit, above its status marks, so the
/// frame closes over the sprite.
const ATTACK_TARGET_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: DrawLayer::UNIT + 1,
};

/// A target's fill lies with the range's glass, under the unit.
const ATTACK_TARGET_FILL_SIZE: VisualFootprint = MOVE_RANGE_SPRITE_SIZE;

const TARGET_RETICLE_SPRITE_SIZE: VisualFootprint = VisualFootprint {
    width: TILE_SIZE,
    height: TILE_SIZE,
    z_index: DrawLayer::STRIKE_MARK,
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

    let center = position_to_world_translation(&MOVE_RANGE_SPRITE_SIZE, tile, &game_map);
    spawn_tile_glass(
        &mut commands,
        BuildableSiteHighlight,
        center,
        center,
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
///
/// The fill and the frame can lie at different depths: `fill` and `frame` are
/// the middle of the same tile at each.
fn spawn_tile_glass(
    commands: &mut Commands,
    marker: impl Component + Copy,
    fill: Vec3,
    center: Vec3,
    glass: TileGlass,
) {
    commands.spawn((
        marker,
        Sprite::from_color(glass.fill, Vec2::splat(TILE_SIZE)),
        Transform::from_translation(fill),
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

/// How solid the unit looks standing on the tile it is going to: nearly
/// solid, so it reads as the unit, moved, as AWBW draws it there with the
/// orders open. The unit left where it stood is the faint one; see
/// [`LEFT_BEHIND_ALPHA`].
///
/// Both renderers blend in linear light, where the ground under a sprite
/// counts for far more than its alpha says wherever the sprite is darker
/// than the ground. A unit's outline is its darkest ink, so at an alpha of
/// four fifths the outline read barely half solid, a mid-tone that let a
/// blue unit run into the sea. Blended in linear light, this alpha reads as
/// four fifths does blended in sRGB at the outline, and the lighter body
/// reads at least as solid.
const GHOST_ALPHA: f32 = 0.95;

/// How solid the unit looks on the tile it is leaving while it stands at
/// its destination: faint, so the board shows the one unit, moved, and the
/// tile it came from. Drawn as solid as its ghost, it read as two units.
const LEFT_BEHIND_ALPHA: f32 = 0.35;

/// How solid the unit looks walking from the tile it left to its ghost:
/// fainter than the ghost, which stays the unit, moved, but solid enough to
/// be followed over a road or a base of its own color, where it was lost
/// at [`LEFT_BEHIND_ALPHA`].
const WALKER_ALPHA: f32 = 0.55;

/// A unit drawn faint on the tile it is leaving, and how it was drawn
/// before.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
pub(crate) struct LeftBehind {
    color: Color,
}

/// Cargo about to be put down is drawn as solid as a moving unit's ghost, so
/// it holds over dark water.
const DROP_GHOST_ALPHA: f32 = GHOST_ALPHA;

/// The layer the ghost draws on: above the range wash and above the units, so
/// it reads as the unit having already arrived.
const DESTINATION_GHOST_Z: i8 = DrawLayer::UNIT + 1;

/// The ghost shares the layer of a target's edges and stands a little over
/// them, and under the reticle a layer up, row bias and all.
const GHOST_OVER_TARGET_EDGES_Z: f32 = 0.6;

/// Where a ghost of a `footprint` sprite stands on `position`.
fn ghost_translation(footprint: &VisualFootprint, position: Pos, map: &GameMap) -> Vec3 {
    let footprint = VisualFootprint {
        z_index: DESTINATION_GHOST_Z,
        ..*footprint
    };
    position_to_world_translation(&footprint, position, map) + Vec3::Z * GHOST_OVER_TARGET_EDGES_Z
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
        let pass_through = move_range.pass_through.contains_key(&position);
        commands.spawn((
            MoveRangeHighlight,
            Sprite::from_color(
                if pass_through {
                    PASS_THROUGH_GLASS_COLOR
                } else {
                    MOVE_RANGE_GLASS_COLOR
                },
                Vec2::splat(TILE_SIZE),
            ),
            Transform::from_translation(center),
        ));
        if pass_through {
            spawn_hatching(&mut commands, center);
        }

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

/// Where a pass-through tile's hatching sits: over its glass and under both
/// of its edges, which it meets at the tile's sides.
const HATCH_Z: f32 = LIGHT_EDGE_Z * 0.5;

/// Rule a pass-through tile across, a line every few texels.
fn spawn_hatching(commands: &mut Commands, center: Vec3) {
    let lines = (TILE_SIZE / PASS_THROUGH_HATCH_PITCH) as usize;
    for line in 1..lines {
        let y = TILE_SIZE * 0.5 - line as f32 * PASS_THROUGH_HATCH_PITCH - 0.5;
        commands.spawn((
            MoveRangeHighlight,
            Sprite::from_color(PASS_THROUGH_HATCH_COLOR, Vec2::new(TILE_SIZE, 1.0)),
            Transform::from_translation(center + Vec3::new(0.0, y, HATCH_Z)),
        ));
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
            position_to_world_translation(&ATTACK_TARGET_FILL_SIZE, position, &game_map),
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

/// The order sent and not yet answered by its walk, when it moves a unit.
fn committed_move<'a>(
    committed: &'a CommittedCommand,
    phase: &PlayUiPhase,
) -> Option<&'a CommittedSnapshot> {
    committed.0.as_ref().filter(|snapshot| {
        *phase == PlayUiPhase::AwaitingServer
            && matches!(
                snapshot.kind,
                CommittedKind::Move | CommittedKind::MoveThenUnload { .. }
            )
    })
}

/// The unit whose ghost stands where it would end up, and that tile: the one
/// chosen while its orders are open, else the one of the move it was sent
/// on. A unit that stays where it is has no ghost.
fn ghosted_destination(
    pending: &PendingMoveDestination,
    committed: Option<&CommittedSnapshot>,
) -> Option<(Entity, Pos)> {
    pending
        .0
        .as_ref()
        .map(|pending| (pending.unit, pending.origin, pending.destination))
        .or_else(|| {
            committed.map(|snapshot| (snapshot.unit, snapshot.origin, snapshot.destination))
        })
        .filter(|(_, origin, destination)| origin != destination)
        .map(|(unit, _, destination)| (unit, destination))
}

/// Whether the unit of the order last sent has set out on its walk.
///
/// The route and the ghost an order was given with stay up while it is on its
/// way, and give way to the walk itself: the walk draws its own course, and
/// the ghost fades as the unit arrives. Once set out, the order is not drawn
/// again, though the board may wait on it a while longer, through the beat
/// the move ends in.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct CommittedWalk {
    unit: Option<Entity>,
    set_out: bool,
}

pub(crate) fn follow_committed_walk(
    committed: Res<CommittedCommand>,
    phase: Res<PlayUiPhase>,
    walkers: Query<(), With<UnitPathAnimation>>,
    mut walk: ResMut<CommittedWalk>,
) {
    let unit = committed_move(&committed, &phase).map(|snapshot| snapshot.unit);
    let set_out = unit
        .is_some_and(|unit| (walk.unit == Some(unit) && walk.set_out) || walkers.contains(unit));
    walk.set_if_neq(CommittedWalk { unit, set_out });
}

/// What decides the route the board shows: the one under the pointer, the
/// one a sent move is walking, or none while cargo is being put down.
#[derive(SystemParam)]
pub(crate) struct ShownRoute<'w> {
    proposed: Res<'w, ProposedMovePath>,
    drop: Res<'w, DropTargets>,
    pending: Res<'w, PendingMoveDestination>,
    committed: Res<'w, CommittedCommand>,
    phase: Res<'w, PlayUiPhase>,
    walk: Res<'w, CommittedWalk>,
    move_range: Res<'w, MoveRange>,
}

/// The refusal flashes on the board, and the clock they flash by.
#[derive(SystemParam)]
pub(crate) struct RefusalFlashes<'w, 's> {
    marks: Query<'w, 's, &'static RefusalMark>,
    time: Option<Res<'w, Time>>,
}

/// Draw the route the unit in hand would take, and keep it up for an order on
/// its way until the unit sets out along it.
///
/// The walk lays down its own course in this one's place, piece for piece the
/// same, and keeps it out of sight unless the walk is cut for less motion
/// (see [`hide_the_walked_route`]): the route goes as the unit sets out.
///
/// While the unit's ghost stands on the last tile, the arrow stops at that
/// tile's edge: the ghost is where the route leads, and the head drawn
/// through a ghost seen through came out a smear of the two, red on red for
/// a red army.
pub(crate) fn sync_proposed_path_arrows(
    mut commands: Commands,
    game_map: Res<GameMap>,
    route: ShownRoute,
    ui_atlas: UiAtlas,
    arrows: Query<Entity, With<ProposedPathArrow>>,
    flashes: RefusalFlashes,
    mut drawn: Local<(Vec<Pos>, bool, bool, Option<Pos>)>,
) {
    let ShownRoute {
        proposed,
        drop,
        pending,
        committed,
        phase,
        walk,
        move_range,
    } = route;
    // A drop tile can lie on the route, and the ghost already holds the
    // destination.
    let committed = committed_move(&committed, &phase);
    let path: &[Pos] = if !drop.tiles.is_empty() {
        &[]
    } else if let Some(snapshot) = committed {
        if walk.set_out { &[] } else { &snapshot.path }
    } else {
        &proposed.path
    };
    // A route to a tile the unit can only pass is not one it can take.
    let refused = committed.is_none()
        && path.len() >= 2
        && path
            .last()
            .is_some_and(|tip| move_range.pass_through.contains_key(tip));
    // A press on the tip flashes its own badge in the same corner, which
    // blinks only if this one steps aside for it. It comes back in the frame
    // the flash ends, before the flash is taken away later in the frame.
    let now = (flashes.time.as_ref())
        .map(|time| time.elapsed())
        .unwrap_or_default();
    let flashing = refused
        && path.last().is_some_and(|tip| {
            (flashes.marks.iter())
                .any(|mark| mark.tile == *tip && now.saturating_sub(mark.born) < REFUSAL_LENGTH)
        });
    let ghosted = ghosted_destination(&pending, committed).map(|(_, tile)| tile);
    let spawns: Vec<_> = build_course_arrow_spawns(path)
        .into_iter()
        .filter(|spawn| spawn.kind != CourseArrowSpriteKind::Tip || Some(spawn.position) != ghosted)
        .collect();
    // The arrows go with the board, so a reloaded board draws them again.
    if drawn.0 == path
        && drawn.1 == refused
        && drawn.2 == flashing
        && drawn.3 == ghosted
        && arrows.is_empty() == spawns.is_empty()
    {
        return;
    }
    drawn.0.clear();
    drawn.0.extend_from_slice(path);
    drawn.1 = refused;
    drawn.2 = flashing;
    drawn.3 = ghosted;
    for entity in &arrows {
        commands.entity(entity).try_despawn();
    }
    for spawn in spawns {
        let center =
            position_to_world_translation(&COURSE_ARROW_SPRITE_SIZE, spawn.position, &game_map);
        let depth = if refused {
            CourseArrowDepth::REFUSED
        } else {
            CourseArrowDepth::PROPOSED
        };
        for (sprite, transform) in course_arrow_piece(&spawn, center, depth, &ui_atlas) {
            commands.spawn((ProposedPathArrow, sprite, transform));
        }
    }
    if let Some(tip) = path.last().filter(|_| refused && !flashing) {
        for (sprite, transform) in refusal_badge(*tip, &game_map, TIP_BADGE, REFUSED_TIP_Z) {
            commands.spawn((ProposedPathArrow, sprite, transform));
        }
    }
}

/// A route's piece, neither the whole map's outline nor the board's frame.
type NotTheMapsOutlineOrFrame = (Without<WholeMapOutline>, Without<BoardFrame>);

/// Keep the course a sent move walks out of sight: the player chose the
/// route and saw it to the press, and the unit walking it shows the way. Left
/// up, it lay under the walker as it set out.
///
/// A cut walk, for less motion, stands a moment at its start with its route
/// shown in place of the walk. That route is the one the player chose, its
/// head still under the ghost as the route left it, and the walker takes the
/// head up as it reaches the tile, with the ghost.
pub(crate) fn hide_the_walked_route(
    committed: Res<CommittedCommand>,
    phase: Res<PlayUiPhase>,
    ghosts: Query<(), With<DestinationGhost>>,
    walkers: Query<&UnitPathAnimation>,
    mut pieces: Query<
        (&CourseArrowPiece, &CourseArrowOf, &mut Visibility),
        NotTheMapsOutlineOrFrame,
    >,
) {
    let ghosted =
        committed_move(&committed, &phase).map(|snapshot| (snapshot.unit, snapshot.destination));
    for (piece, owner, mut visibility) in &mut pieces {
        let under = ghosted.is_some_and(|(unit, destination)| {
            owner.0 == unit
                && walkers.get(unit).is_ok_and(|walk| {
                    !walk.cut
                        || (!ghosts.is_empty()
                            && walk.path.len() == piece.path_index + 1
                            && walk.path.last() == Some(&destination))
                })
        });
        visibility.set_if_neq(if under {
            Visibility::Hidden
        } else {
            Visibility::Inherited
        });
    }
}

/// A route to a tile the unit can only pass lies under the range's glass
/// (see [`CourseArrowDepth::REFUSED`]), and its tip wears the refusal badge
/// over the unit standing there: the route is there to show why the tile
/// cannot be chosen, not to offer it.
///
/// Over the units, and under a refusal's own badge, which flashes over this
/// one's place when the tile is pressed anyway.
const REFUSED_TIP_Z: f32 = DrawLayer::STRIKE_MARK as f32 + 0.3;

/// One quarter of the reticle, and the way it steps out on the out-breath.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
pub(crate) struct ReticleQuarter {
    rest: Vec3,
    outward: Vec2,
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

    // Quartered, so it can breathe in whole texels: each quarter steps out
    // from the middle and back, and the art is never scaled or turned.
    let center = position_to_world_translation(&TARGET_RETICLE_SPRITE_SIZE, target, &game_map);
    let half = TARGET_RETICLE_SIZE * 0.5;
    for outward in [
        Vec2::new(-1.0, 1.0),
        Vec2::new(1.0, 1.0),
        Vec2::new(-1.0, -1.0),
        Vec2::new(1.0, -1.0),
    ] {
        // The quarter's corner of the art, in texels from its top left, y
        // down.
        let min = Vec2::new(
            if outward.x < 0.0 { 0.0 } else { half },
            if outward.y > 0.0 { 0.0 } else { half },
        );
        let mut sprite = ui_atlas.sprite(UiFrame::EffectsTarget);
        sprite.rect = Some(Rect::from_corners(min, min + Vec2::splat(half)));
        let rest = center + (outward * half * 0.5).extend(0.0);
        commands.spawn((
            AttackTargetReticle,
            ReticleQuarter { rest, outward },
            sprite,
            Transform::from_translation(rest),
        ));
    }
}

/// Whether the reticle is on its out-breath `elapsed_seconds` into the board's
/// clock: two steps, out and in, `TARGET_RETICLE_BREATHS_PER_SECOND` times a
/// second.
fn reticle_breathes_out(elapsed_seconds: f32) -> bool {
    (elapsed_seconds * TARGET_RETICLE_BREATHS_PER_SECOND * 2.0) as u64 % 2 == 1
}

pub(crate) fn animate_attack_target_reticle(
    time: Res<Time>,
    reduced_motion: Option<Res<ReducedMotion>>,
    mut quarters: Query<(&ReticleQuarter, &mut Transform)>,
) {
    // Still, a reticle is whole: the at-rest step is the art as drawn.
    let out = !reduced_motion.is_some_and(|reduced| reduced.0)
        && reticle_breathes_out(time.elapsed_secs());
    let step = if out { TARGET_RETICLE_BREATH } else { 0.0 };
    for (quarter, mut transform) in &mut quarters {
        let translation = quarter.rest + (quarter.outward * step).extend(0.0);
        if transform.translation != translation {
            transform.translation = translation;
        }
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
    With<RefusalMark>,
)>;

/// A unit, neither a ghost nor a route's piece fading.
type NotAGhost = (Without<DestinationGhost>, Without<CourseFade>);

/// A ghost, not a route's piece fading.
type AGhost = (With<DestinationGhost>, Without<CourseFade>);

/// A unit, neither its ghost, nor the whole map's outline, the backdrop or
/// the board's frame.
type NotItsGhostOrTheMap = (
    Without<DestinationGhost>,
    Without<WholeMapOutline>,
    Without<MapBackdrop>,
    Without<BoardFrame>,
);

/// Draw the unit where it would end up, faintly, while the menu is open, and
/// while the order it was given is on its way.
///
/// `DestinationSelected` used to look almost exactly like `UnitSelected`, which
/// is what made an accidental commit so cheap to make and so expensive to
/// discover. Once the unit sets out the ghost stays where it is going, and
/// the walker, faint (see [`WALKER_ALPHA`]), walks under it into it; as it
/// arrives the ghost hands the unit over to it, drawn solid. The board shows
/// the one unit near solid all the way rather than two.
///
/// Only the walker is faint where the two overlap: two copies faint over each
/// other blend in steps that each renderer rounds its own way.
#[allow(clippy::too_many_arguments)]
pub(crate) fn sync_destination_ghost(
    mut commands: Commands,
    game_map: Res<GameMap>,
    pending: Res<PendingMoveDestination>,
    committed: Res<CommittedCommand>,
    phase: Res<PlayUiPhase>,
    walk: Res<CommittedWalk>,
    units: Query<(&Sprite, &VisualFootprint, Has<UnitPathAnimation>), NotAGhost>,
    mut ghosts: Query<(Entity, &mut Sprite), AGhost>,
    mut shown: Local<Option<(Entity, Pos)>>,
) {
    let held = ghosted_destination(&pending, committed_move(&committed, &phase));
    let ghost = held.and_then(|(unit, destination)| {
        let (sprite, sprite_size, walking) = units.get(unit).ok()?;
        // Arrived: the unit is standing where the ghost stood.
        let arrived = !walking && walk.set_out && walk.unit == Some(unit);
        let alpha = if arrived { 0.0 } else { GHOST_ALPHA };
        Some((unit, destination, sprite, sprite_size, alpha))
    });
    let Some((unit, destination, sprite, sprite_size, alpha)) =
        ghost.filter(|(.., alpha)| *alpha > 0.0)
    else {
        *shown = None;
        for (entity, _) in &ghosts {
            commands.entity(entity).try_despawn();
        }
        return;
    };

    // The ghost goes with the board, so a reloaded board draws it again.
    if *shown == Some((unit, destination)) && !ghosts.is_empty() {
        for (_, mut ghost) in &mut ghosts {
            if ghost.color.alpha() != alpha {
                ghost.color.set_alpha(alpha);
            }
        }
        return;
    }
    *shown = Some((unit, destination));
    for (entity, _) in &ghosts {
        commands.entity(entity).try_despawn();
    }

    // The alignment offset that centers a sprite in its cell depends on the
    // sprite's own dimensions, and a unit is 23x24 rather than a 16x16 tile.
    // Taking the size from the unit being depicted is what keeps the ghost on
    // the grid; a constant here drifts the moment any sprite is not tile-sized.
    let mut ghost = sprite.clone();
    ghost.color = ghost.color.with_alpha(alpha);
    commands.spawn((
        DestinationGhost,
        ghost,
        Transform::from_translation(ghost_translation(sprite_size, destination, &game_map)),
    ));
}

/// A unit as [`fade_the_unit_left_behind`] draws it: its sprite, how it was
/// drawn before it was faded, and whether it is walking.
type UnitLeftBehind = (
    &'static mut Sprite,
    Option<&'static LeftBehind>,
    Has<UnitPathAnimation>,
);

/// Draw the unit faint where it stands while its ghost stands where it is
/// going: with the orders open, and with the order on its way. As it sets
/// out it walks, a little less faint, into its ghost, and is drawn solid as
/// it arrives and the ghost goes (see [`sync_destination_ghost`]).
///
/// It runs after the frame's poses are set, which draw a unit solid.
pub(crate) fn fade_the_unit_left_behind(
    mut commands: Commands,
    pending: Res<PendingMoveDestination>,
    committed: Res<CommittedCommand>,
    phase: Res<PlayUiPhase>,
    walk: Res<CommittedWalk>,
    mut units: Query<UnitLeftBehind, NotItsGhostOrTheMap>,
    faded: Query<Entity, With<LeftBehind>>,
) {
    // Arrived, the unit stands solid where its ghost stood.
    let left = ghosted_destination(&pending, committed_move(&committed, &phase))
        .map(|(unit, _)| unit)
        .filter(|unit| {
            units
                .get(*unit)
                .is_ok_and(|(_, _, walking)| walking || !(walk.set_out && walk.unit == Some(*unit)))
        });
    for entity in &faded {
        if Some(entity) == left {
            continue;
        }
        if let Ok((mut sprite, Some(was), _)) = units.get_mut(entity) {
            sprite.color = was.color;
        }
        commands.entity(entity).try_remove::<LeftBehind>();
    }
    let Some(unit) = left else {
        return;
    };
    let Ok((mut sprite, was, walking)) = units.get_mut(unit) else {
        return;
    };
    if was.is_none() {
        let color = sprite.color;
        commands.entity(unit).insert(LeftBehind { color });
    }
    let alpha = if walking {
        WALKER_ALPHA
    } else {
        LEFT_BEHIND_ALPHA
    };
    if sprite.color.alpha() != alpha {
        sprite.color = sprite.color.with_alpha(alpha);
    }
}

/// A destination the board turned down, being shown where it was.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
pub struct RefusalMark {
    /// The board clock when the refusal was made.
    born: Duration,
    /// The tile turned down.
    tile: Pos,
}

/// Destinations turned down this frame, to be marked on the board and told to
/// the page.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct DestinationRefusals(pub(crate) Vec<(Pos, RefusalReason)>);

/// How long a refusal shows, and the blink near its start: lit, off for a
/// moment, then held, so the eye is drawn to it and it stays long enough to
/// be read. Reduced motion shows it the whole time, still.
const REFUSAL_LENGTH: Duration = Duration::from_millis(820);
const REFUSAL_GAP: (Duration, Duration) = (Duration::from_millis(110), Duration::from_millis(190));

const REFUSAL_COLOR: Color = Color::srgb(1.0, 0.22, 0.18);
const REFUSAL_INK: Color = Color::srgb(0.06, 0.05, 0.08);
/// A light casing round the badge, so it reads on a red army and on dark
/// ground alike.
const REFUSAL_CASING: Color = Color::srgb(0.97, 0.95, 0.9);

/// Over the units and their marks, where a strike's aim is drawn.
const REFUSAL_Z: f32 = DrawLayer::STRIKE_MARK as f32 + 0.6;

/// The badge's side, casing and all, in texels: odd, so the cross has a
/// middle texel.
const REFUSAL_BADGE_SIDE: i8 = 7;

/// The badge's field and cross: red crossed out in ink on a route's tip, and
/// the two swapped, ink crossed out in red, in the flash a press on the tile
/// sets off. The badge may already be up on the tip when the press lands, and
/// the swap answers the press in the frame it is made, under reduced motion
/// too, where nothing blinks. The flash keeps the badge's size, so it covers
/// no more of the unit than the tip's badge does.
const TIP_BADGE: (Color, Color) = (REFUSAL_COLOR, REFUSAL_INK);
const FLASH_BADGE: (Color, Color) = (REFUSAL_INK, REFUSAL_COLOR);

/// The refusal badge in `tile`'s top left corner: a square `field` crossed
/// out in `cross`, in a light casing, at `z` and the two depths under it.
///
/// It keeps to a corner so the unit it was refused for still shows: its
/// health and status marks keep to the bottom of the tile, below the badge,
/// and the tile cursor stands outside the tile, clear of it.
fn refusal_badge(
    tile: Pos,
    game_map: &GameMap,
    (field, cross): (Color, Color),
    z: f32,
) -> Vec<(Sprite, Transform)> {
    let reach = (REFUSAL_BADGE_SIDE - 2) / 2;
    let side = f32::from(REFUSAL_BADGE_SIDE);
    let corner = tile_center_world_position(tile, game_map).to_vec2()
        + Vec2::new(-TILE_SIZE, TILE_SIZE) * 0.5;
    let middle = corner + Vec2::new(side, -side) * 0.5;
    let mut squares = vec![
        (
            Sprite::from_color(REFUSAL_CASING, Vec2::splat(side)),
            Transform::from_translation(middle.extend(z - 0.2)),
        ),
        (
            Sprite::from_color(field, Vec2::splat(side - 2.0)),
            Transform::from_translation(middle.extend(z - 0.1)),
        ),
    ];
    for step in -reach..=reach {
        // The diagonals cross at the middle: one texel there, not two.
        let diagonals = if step == 0 { 1 } else { 2 };
        let step = f32::from(step);
        for at in [Vec2::new(step, step), Vec2::new(step, -step)]
            .into_iter()
            .take(diagonals)
        {
            squares.push((
                Sprite::from_color(cross, Vec2::ONE),
                Transform::from_translation((middle + at).extend(z)),
            ));
        }
    }
    squares
}

/// Whether a refusal `age` old is lit.
fn refusal_lit(age: Duration, reduced_motion: bool) -> bool {
    age < REFUSAL_LENGTH && (reduced_motion || !(REFUSAL_GAP.0..REFUSAL_GAP.1).contains(&age))
}

/// Mark each destination turned down this frame with the refusal badge, and
/// tell the page.
///
/// A tile in reach that the unit can only pass, under a unit it can neither
/// join nor board, used to close the press without a word: the
/// menu that should have opened simply did not, and the unit stayed in hand
/// as if the press had missed. The press was heard and the answer is no; this
/// says so on the tile, and the page can say it aloud.
///
/// A destination can also be turned down after it was proposed, when the
/// orders asked for it come back empty; the proposal is then taken back here.
pub(crate) fn show_refused_destinations(
    mut commands: Commands,
    mut selection: PlaySelectionState<'_>,
    game_map: Res<GameMap>,
    time: Option<Res<Time>>,
    sink: Option<Res<EventSink<DestinationRefused>>>,
    marks: Query<Entity, With<RefusalMark>>,
) {
    // One press a frame: the last refusal is the one to show.
    let Some((tile, reason)) = selection.refusals.0.pop() else {
        return;
    };
    selection.refusals.0.clear();
    if selection
        .pending_destination
        .0
        .as_ref()
        .is_some_and(|pending| pending.destination == tile)
    {
        return_to_unit_selected(&mut selection);
    }
    for entity in &marks {
        commands.entity(entity).try_despawn();
    }
    if let Some(sink) = sink.as_deref() {
        sink.emit(DestinationRefused {
            x: tile.x,
            y: tile.y,
            reason,
        });
    }

    let born = time.map(|time| time.elapsed()).unwrap_or_default();
    for (sprite, transform) in refusal_badge(tile, &game_map, FLASH_BADGE, REFUSAL_Z) {
        commands.spawn((RefusalMark { born, tile }, sprite, transform));
    }
}

pub(crate) fn animate_refusal_marks(
    mut commands: Commands,
    time: Res<Time>,
    reduced_motion: Option<Res<ReducedMotion>>,
    mut marks: Query<(Entity, &RefusalMark, &mut Visibility)>,
) {
    let reduced = reduced_motion.is_some_and(|reduced| reduced.0);
    for (entity, mark, mut visibility) in &mut marks {
        let age = time.elapsed().saturating_sub(mark.born);
        if age >= REFUSAL_LENGTH {
            commands.entity(entity).try_despawn();
            continue;
        }
        visibility.set_if_neq(if refusal_lit(age, reduced) {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
    }
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnOnExit<GameMode> = DespawnOnExit(GameMode::Game))]
pub struct DropAimGhost;

/// What a carried unit's drop ghost is drawn from.
type CargoLook = (
    &'static UnitId,
    &'static Unit,
    &'static Faction,
    &'static Sprite,
    &'static VisualFootprint,
    Option<&'static GraphicalHp>,
);

/// Draw the cargo where it would land, with its health and the tile cursor.
///
/// The move preview's ghost, drawn more solid and wearing its digit at full
/// strength, so the aim reads over water.
#[allow(clippy::too_many_arguments)]
pub(crate) fn sync_drop_aim_ghost(
    mut commands: Commands,
    game_map: Res<GameMap>,
    drop: Res<DropTargets>,
    offered: Res<OfferedActions>,
    ui_atlas: UiAtlas,
    unit_atlas: Option<Res<UnitAtlasResource>>,
    cargo: Query<CargoLook, (With<CarriedBy>, NotAGhost)>,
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
    let Some((_, unit, faction, sprite, sprite_size, hp)) =
        cargo.iter().find(|(id, ..)| id.0.get() == cargo_id)
    else {
        return;
    };

    // Cargo that boarded this turn is drawn from the spent sheet; the unit
    // it lands as is drawn in its colors, standing.
    let mut ghost = sprite.clone();
    if let Some(unit_atlas) = &unit_atlas {
        let idle = get_unit_animation_frames(GraphicalMovement::Idle, unit.0, faction.0);
        ghost.image = unit_atlas.texture.clone();
        ghost.texture_atlas = Some(TextureAtlas {
            layout: unit_atlas.layout.clone(),
            index: usize::from(idle.start_index()),
        });
        ghost.flip_x = false;
    }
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
    use crate::features::input::KeyboardCursor;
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

    /// The depths of the sprites marked `M`.
    fn depths<M: Component>(app: &mut App) -> Vec<f32> {
        app.world_mut()
            .query_filtered::<&Transform, With<M>>()
            .iter(app.world())
            .map(|transform| transform.translation.z)
            .collect()
    }

    /// The ghost stands where the unit will, over the route that leads there
    /// and the unit a row down whose sprite reaches into its tile, and over a
    /// target's edges beside it, under the reticle.
    #[test]
    fn the_ghost_stands_over_its_neighbors_and_under_the_reticle() {
        let mut app = friendly_board(5, 5);
        app.insert_resource(crate::visuals::UiAtlasResource {
            texture: Handle::default(),
            layout: Handle::default(),
        });
        let footprint = VisualFootprint {
            width: 23.0,
            height: 24.0,
            z_index: DrawLayer::UNIT,
        };
        let unit = spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut().entity_mut(unit).insert((
            Sprite::from_color(Color::WHITE, Vec2::new(23.0, 24.0)),
            footprint,
        ));
        spawn_unit(
            &mut app,
            Pos::new(3, 3),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(1, 1));
        click_tile(&mut app, Pos::new(2, 3));

        let [ghost] = depths::<DestinationGhost>(&mut app)[..] else {
            panic!("one ghost");
        };
        let arrows = depths::<ProposedPathArrow>(&mut app);
        assert!(
            !arrows.is_empty() && arrows.iter().all(|&z| z < ghost),
            "{arrows:?} under {ghost}"
        );
        let target = depths::<AttackTargetHighlight>(&mut app);
        assert_eq!(target.len(), 5, "the enemy beside the ghost is marked");
        assert!(
            target.iter().all(|&z| z < ghost),
            "{target:?} under {ghost}"
        );
        let map = app.world().resource::<GameMap>();
        let below = position_to_world_translation(&footprint, Pos::new(2, 4), map).z;
        assert!(
            below < ghost,
            "a unit a row down at {below}, the ghost at {ghost}"
        );
        assert!(
            ghost < f32::from(DrawLayer::STRIKE_MARK),
            "the reticle stands over the ghost"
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

    /// The reticle's four quarters, as (where, turned, scaled), top left
    /// first.
    fn reticle_quarters(app: &mut App) -> Vec<(Vec2, Quat, Vec3)> {
        let mut quarters: Vec<_> = app
            .world_mut()
            .query_filtered::<&Transform, With<ReticleQuarter>>()
            .iter(app.world())
            .map(|transform| {
                (
                    transform.translation.truncate(),
                    transform.rotation,
                    transform.scale,
                )
            })
            .collect();
        quarters.sort_by(|a, b| (-a.0.y, a.0.x).partial_cmp(&(-b.0.y, b.0.x)).unwrap());
        quarters
    }

    /// The reticle breathes out a texel and back, twice a breath, and is never
    /// turned or scaled: a turned or scaled sprite puts its texels between
    /// screen pixels, and they crawl.
    #[test]
    fn the_reticle_breathes_in_whole_texels_and_never_turns() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 5, 5);
        app.insert_resource(crate::visuals::UiAtlasResource {
            texture: Handle::default(),
            layout: Handle::default(),
        })
        .insert_resource(Time::<()>::default());
        app.world_mut()
            .resource_mut::<ProposedMovePath>()
            .attack_intent = Some(Pos::new(2, 2));
        app.update();

        let rest = reticle_quarters(&mut app);
        assert_eq!(rest.len(), 4);
        for (at, rotation, scale) in &rest {
            assert_eq!(*rotation, Quat::IDENTITY);
            assert_eq!(*scale, Vec3::ONE);
            // Thirteen texels a side, so the middle is half a texel off the
            // grid and the edges are on it.
            assert_eq!((at.x - 0.5).fract(), 0.0, "{at}");
            assert_eq!((at.y - 0.5).fract(), 0.0, "{at}");
        }

        let advance = |app: &mut App, seconds: f32| {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_secs_f32(seconds));
            app.update();
            reticle_quarters(app)
        };
        let out = advance(&mut app, 0.7);
        let outward = [
            Vec2::new(-1.0, 1.0),
            Vec2::new(1.0, 1.0),
            Vec2::new(-1.0, -1.0),
            Vec2::new(1.0, -1.0),
        ];
        for ((rest, out), outward) in rest.iter().zip(&out).zip(outward) {
            assert_eq!(out.0 - rest.0, outward, "a texel out, corner first");
            assert_eq!((out.1, out.2), (Quat::IDENTITY, Vec3::ONE));
        }
        assert_eq!(advance(&mut app, 0.6), rest, "and back in");

        app.insert_resource(ReducedMotion(true));
        assert_eq!(advance(&mut app, 0.6), rest, "still under reduced motion");
    }

    fn count<M: Component>(app: &mut App) -> usize {
        app.world_mut()
            .query_filtered::<Entity, With<M>>()
            .iter(app.world())
            .count()
    }

    fn unit_alpha(app: &App, unit: Entity) -> f32 {
        app.world().get::<Sprite>(unit).unwrap().color.alpha()
    }

    fn ghost_alpha(app: &mut App) -> Option<f32> {
        app.world_mut()
            .query_filtered::<&Sprite, With<DestinationGhost>>()
            .iter(app.world())
            .next()
            .map(|sprite| sprite.color.alpha())
    }

    /// A tile under a unit of the same army that can neither be joined nor
    /// boarded is one the unit can only pass. A press on it is turned down
    /// out loud rather than closing on an empty menu.
    #[test]
    fn a_tile_the_unit_can_only_pass_is_refused_and_marked() {
        let mut app = friendly_board(6, 1);
        app.insert_resource(Time::<()>::default());
        app.insert_resource(crate::visuals::UiAtlasResource {
            texture: Handle::default(),
            layout: Handle::default(),
        });
        let refused = capture::<DestinationRefused>(&mut app);
        let recon = spawn_unit(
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

        click_tile(&mut app, Pos::new(0, 0));
        let range = app.world().resource::<MoveRange>().clone();
        assert!(
            range.tiles.contains_key(&Pos::new(1, 0)),
            "it can be crossed"
        );
        assert!(range.tiles.contains_key(&Pos::new(2, 0)));
        assert_eq!(
            range.pass_through.into_iter().collect::<Vec<_>>(),
            [(Pos::new(1, 0), RefusalReason::CannotJoin)],
            "a full-health unit of its own kind cannot be joined"
        );
        // The pass-through tile is drawn as its own kind of glass.
        let pass_through_glass = app
            .world_mut()
            .query_filtered::<&Sprite, With<MoveRangeHighlight>>()
            .iter(app.world())
            .filter(|sprite| sprite.color == PASS_THROUGH_GLASS_COLOR)
            .count();
        assert_eq!(pass_through_glass, 1);
        // Pointed at, the route to it wears the badge.
        app.world_mut().resource_mut::<KeyboardCursor>().0 = Some(Pos::new(1, 0));
        app.update();
        assert_eq!(tip_badge(&mut app), BADGE_SQUARES);

        // A tile it can stop on does not.
        app.world_mut().resource_mut::<KeyboardCursor>().0 = Some(Pos::new(2, 0));
        app.update();
        assert_eq!(tip_badge(&mut app), 0);
        app.world_mut().resource_mut::<KeyboardCursor>().0 = Some(Pos::new(1, 0));
        app.update();

        click_tile(&mut app, Pos::new(1, 0));
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected,
            "the unit stays in hand"
        );
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.unwrap().entity,
            recon
        );
        assert!(app.world().resource::<PendingMoveDestination>().0.is_none());
        assert_eq!(
            count::<RefusalMark>(&mut app),
            BADGE_SQUARES,
            "the tile is marked"
        );
        let flash: Vec<_> = app
            .world_mut()
            .query_filtered::<(&Transform, &Sprite), With<RefusalMark>>()
            .iter(app.world())
            .map(|(transform, sprite)| {
                let size = sprite.custom_size.unwrap();
                let rect = Rect::from_center_size(transform.translation.truncate(), size);
                (rect, sprite.color)
            })
            .collect();
        // The tip's badge with its field and cross swapped: ink crossed out
        // in red.
        let field = |size: f32| {
            flash
                .iter()
                .filter(|(rect, _)| rect.width() == size)
                .map(|(_, color)| *color)
                .collect::<Vec<_>>()
        };
        assert_eq!(field(7.0), [REFUSAL_CASING]);
        assert_eq!(field(5.0), [REFUSAL_INK]);
        assert_eq!(field(1.0), [REFUSAL_COLOR; 9]);
        let mut squares: Vec<_> = flash.into_iter().map(|(rect, _)| rect).collect();
        // In the tile's top left corner, on whole texels, above the marks
        // along the bottom.
        let tile =
            tile_center_world_position(Pos::new(1, 0), app.world().resource::<GameMap>()).to_vec2();
        let top_left = tile + Vec2::new(-TILE_SIZE, TILE_SIZE) * 0.5;
        let corner = Rect::from_corners(top_left, top_left + Vec2::new(7.0, -7.0));
        for square in &squares {
            assert_eq!(corner.union(*square), corner, "{square:?} in the corner");
            assert_eq!(
                square.min,
                square.min.round(),
                "{square:?} on the texel grid"
            );
            assert_eq!(
                square.max,
                square.max.round(),
                "{square:?} on the texel grid"
            );
        }
        squares.sort_by(|a, b| a.min.to_array().partial_cmp(&b.min.to_array()).unwrap());
        squares.dedup();
        assert_eq!(squares.len(), BADGE_SQUARES, "no square drawn twice");
        assert_eq!(
            *refused.lock().unwrap(),
            [DestinationRefused {
                x: 1,
                y: 0,
                reason: RefusalReason::CannotJoin
            }],
            "and the page is told"
        );
        // The route comes back with the cursor still on the tile, and its
        // badge steps aside while the press's own flashes in its place.
        app.update();
        assert!(count::<ProposedPathArrow>(&mut app) > 0);
        assert_eq!(tip_badge(&mut app), 0);

        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(REFUSAL_LENGTH);
        app.update();
        assert_eq!(count::<RefusalMark>(&mut app), 0, "the mark is brief");
        assert_eq!(
            tip_badge(&mut app),
            BADGE_SQUARES,
            "and the tip's is back in the same frame"
        );
    }

    /// A casing, its field, and the nine texels of the cross.
    const BADGE_SQUARES: usize = 2 + 9;

    /// The squares of the badge on the route's tip.
    fn tip_badge(app: &mut App) -> usize {
        app.world_mut()
            .query_filtered::<&Transform, With<ProposedPathArrow>>()
            .iter(app.world())
            .filter(|transform| transform.translation.z >= REFUSED_TIP_Z - 0.2)
            .count()
    }

    /// Why a tile the unit can only pass is refused, by what stands there: a
    /// full unit of its kind cannot be joined; only the player's own transport
    /// can be boarded, so only that one is full; a teammate's transport, or a
    /// unit of another kind, is in the way.
    #[test]
    fn a_refusal_says_what_stands_in_the_way() {
        use bevy::ecs::system::RunSystemOnce;

        let reason = |occupant: Option<(awbrn_types::Unit, PlayerFaction, bool)>| {
            let mut app = friendly_board(4, 1);
            app.world_mut()
                .resource_mut::<FriendlyFactions>()
                .0
                .insert(PlayerFaction::BlueMoon);
            let mover = spawn_unit(
                &mut app,
                Pos::new(2, 0),
                awbrn_types::Unit::Infantry,
                PlayerFaction::OrangeStar,
                true,
                Some(99),
            );
            if let Some((unit, faction, full)) = occupant {
                let occupant = spawn_unit(&mut app, Pos::new(1, 0), unit, faction, true, Some(99));
                if full {
                    load(&mut app, occupant, awbrn_types::Unit::Mech, 99);
                }
            }
            app.update();
            app.world_mut()
                .run_system_once(
                    move |units: crate::modes::play::PlayUnitSelectionParams<'_, '_>| {
                        super::super::refusal_reason(mover, Pos::new(1, 0), &units)
                    },
                )
                .unwrap()
        };

        use awbrn_types::Unit::{Apc, Infantry, Tank};
        assert_eq!(
            reason(Some((Infantry, PlayerFaction::OrangeStar, false))),
            RefusalReason::CannotJoin
        );
        assert_eq!(
            reason(Some((Infantry, PlayerFaction::BlueMoon, false))),
            RefusalReason::CannotJoin,
            "the rules join across a team"
        );
        assert_eq!(
            reason(Some((Apc, PlayerFaction::OrangeStar, true))),
            RefusalReason::CannotLoad,
            "the player's own full transport"
        );
        assert_eq!(
            reason(Some((Apc, PlayerFaction::BlueMoon, false))),
            RefusalReason::OccupiedByAlly,
            "a teammate's transport cannot be boarded at all"
        );
        assert_eq!(
            reason(Some((Tank, PlayerFaction::OrangeStar, false))),
            RefusalReason::OccupiedByAlly
        );
        assert_eq!(reason(None), RefusalReason::NoOrders);
    }

    /// A damaged unit of the same kind can be joined, so its tile is a
    /// destination like any other, not one the unit can only pass.
    #[test]
    fn a_unit_that_can_be_joined_is_not_passed_over() {
        let mut app = friendly_board(6, 1);
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Recon,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let damaged = spawn_unit(
            &mut app,
            Pos::new(1, 0),
            awbrn_types::Unit::Recon,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut().entity_mut(damaged).insert(TestHp(40));

        click_tile(&mut app, Pos::new(0, 0));
        let range = app.world().resource::<MoveRange>().clone();
        assert!(range.tiles.contains_key(&Pos::new(1, 0)));
        assert!(range.pass_through.is_empty(), "{:?}", range.pass_through);
    }

    /// A tile the unit could only pass when it was picked up is a destination
    /// once the unit in the way has left it: the orders judge it now.
    #[test]
    fn a_tile_left_by_the_unit_in_the_way_is_no_longer_refused() {
        let mut app = friendly_board(6, 1);
        app.insert_resource(Time::<()>::default());
        app.world_mut().insert_resource(
            EventSink::<crate::features::event_bus::UnitActionsChanged>::new(|_| {}),
        );
        let refused = capture::<DestinationRefused>(&mut app);
        let recon = spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Recon,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let blocker = spawn_unit(
            &mut app,
            Pos::new(1, 0),
            awbrn_types::Unit::Recon,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(0, 0));
        assert!(
            app.world()
                .resource::<MoveRange>()
                .pass_through
                .contains_key(&Pos::new(1, 0))
        );

        // Moved by the same player in another session.
        app.world_mut()
            .entity_mut(blocker)
            .insert(awbrn_bevy::MapPosition::from(Pos::new(3, 0)));
        click_tile(&mut app, Pos::new(1, 0));

        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        let pending = app.world().resource::<PendingMoveDestination>().0.clone();
        let pending = pending.unwrap();
        assert_eq!((pending.unit, pending.destination), (recon, Pos::new(1, 0)));
        assert_eq!(count::<RefusalMark>(&mut app), 0);
        assert!(refused.lock().unwrap().is_empty());
    }

    /// A refusal one press leaves is not taken for the answer to a later
    /// press in the same frame, by another unit, on the same tile.
    #[test]
    fn a_refusal_is_not_another_presss_answer() {
        let mut app = friendly_board(6, 1);
        app.insert_resource(Time::<()>::default());
        app.world_mut().insert_resource(
            EventSink::<crate::features::event_bus::UnitActionsChanged>::new(|_| {}),
        );
        let refused = capture::<DestinationRefused>(&mut app);
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let damaged = spawn_unit(
            &mut app,
            Pos::new(1, 0),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        app.world_mut().entity_mut(damaged).insert(TestHp(40));
        let tank = spawn_unit(
            &mut app,
            Pos::new(4, 0),
            awbrn_types::Unit::Tank,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        click_tile(&mut app, Pos::new(0, 0));
        assert!(
            app.world()
                .resource::<MoveRange>()
                .pass_through
                .contains_key(&Pos::new(1, 0)),
            "the infantry can only pass the tank"
        );

        // Three presses in one frame: the infantry's refused one, the other
        // tank picked up, and its join.
        sync_test_observation(&mut app);
        for tile in [Pos::new(1, 0), Pos::new(4, 0), Pos::new(1, 0)] {
            let tap = gesture(
                &app,
                crate::features::input::PointerGestureKind::Tap,
                Some(tile),
            );
            app.world_mut()
                .resource_mut::<Messages<crate::features::input::PointerGesture>>()
                .write(tap);
        }
        app.update();

        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        let pending = app.world().resource::<PendingMoveDestination>().0.clone();
        let pending = pending.unwrap();
        assert_eq!((pending.unit, pending.destination), (tank, Pos::new(1, 0)));
        assert_eq!(count::<RefusalMark>(&mut app), 0);
        assert!(refused.lock().unwrap().is_empty());
    }

    /// A destination proposed, whose orders come back empty, is taken back
    /// and refused as one the field already knew it could only pass.
    #[test]
    fn a_destination_with_no_orders_is_taken_back_and_refused() {
        let mut app = friendly_board(6, 1);
        app.insert_resource(Time::<()>::default());
        app.world_mut().insert_resource(
            EventSink::<crate::features::event_bus::UnitActionsChanged>::new(|_| {}),
        );
        let refused = capture::<DestinationRefused>(&mut app);
        let recon = spawn_unit(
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

        click_tile(&mut app, Pos::new(0, 0));
        // As if the selection had not seen the tile for what it is: the press
        // proposes it, and only the menu finds nothing to offer.
        app.world_mut()
            .resource_mut::<MoveRange>()
            .pass_through
            .clear();
        click_tile(&mut app, Pos::new(1, 0));

        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.unwrap().entity,
            recon
        );
        assert!(app.world().resource::<PendingMoveDestination>().0.is_none());
        assert!(count::<RefusalMark>(&mut app) > 0);
        assert_eq!(
            *refused.lock().unwrap(),
            [DestinationRefused {
                x: 1,
                y: 0,
                reason: RefusalReason::CannotJoin
            }]
        );
    }

    /// Reading the board stops the play systems, the mark's clock among them,
    /// so the mark goes with the rest of the selection rather than stay lit
    /// on the board being read.
    #[test]
    fn a_refusal_and_an_order_on_its_way_go_when_the_board_is_taken_for_reading() {
        let mut app = friendly_board(6, 1);
        app.insert_resource(Time::<()>::default());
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
        click_tile(&mut app, Pos::new(0, 0));
        click_tile(&mut app, Pos::new(1, 0));
        assert!(count::<RefusalMark>(&mut app) > 0);
        // One left to show, as if pressed on the frame the reading starts.
        app.world_mut()
            .resource_mut::<DestinationRefusals>()
            .0
            .push((Pos::new(1, 0), RefusalReason::NoOrders));
        // And an order on its way, with the transport it is to pick up
        // again: both of the board being left.
        let unit = app.world().resource::<SelectedUnit>().0.unwrap().entity;
        app.world_mut().resource_mut::<CommittedCommand>().0 = Some(CommittedSnapshot {
            unit,
            origin: Pos::new(1, 0),
            range: Default::default(),
            attack_targets: Default::default(),
            path: vec![Pos::new(1, 0), Pos::new(2, 0)],
            destination: Pos::new(2, 0),
            attack_intent: None,
            kind: super::super::CommittedKind::Move,
        });
        *app.world_mut()
            .resource_mut::<super::super::ReturningTransport>() =
            super::super::ReturningTransport(Some(unit));

        assert!(crate::modes::play::review::ask_review(
            app.world_mut(),
            0,
            crate::modes::play::review::ReviewStep::Enter
        ));
        app.update();
        app.update();

        assert_eq!(count::<RefusalMark>(&mut app), 0);
        assert!(app.world().resource::<DestinationRefusals>().0.is_empty());
        assert_eq!(app.world().resource::<CommittedCommand>().0, None);
        assert_eq!(
            *app.world().resource::<super::super::ReturningTransport>(),
            super::super::ReturningTransport(None)
        );
    }

    /// The route to a tile the unit can only pass lies under the unit there,
    /// faded, with the refusal badge in its tip's corner over that unit; a
    /// route to a tile it can stop on is drawn whole, and has no badge.
    #[test]
    fn a_route_to_a_dead_end_is_faded_and_crossed_out() {
        let mut app = friendly_board(6, 1);
        app.insert_resource(crate::visuals::UiAtlasResource {
            texture: Handle::default(),
            layout: Handle::default(),
        });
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
        click_tile(&mut app, Pos::new(0, 0));
        let route = |app: &mut App, path: Vec<Pos>| {
            app.world_mut().resource_mut::<ProposedMovePath>().path = path;
            app.update();
            let mut arrow = app
                .world_mut()
                .query_filtered::<(&Sprite, &Transform), With<ProposedPathArrow>>();
            arrow
                .iter(app.world())
                .map(|(sprite, transform)| (sprite.color, transform.translation.z))
                .collect::<Vec<_>>()
        };

        let open = route(
            &mut app,
            vec![Pos::new(0, 0), Pos::new(1, 0), Pos::new(2, 0)],
        );
        assert!(!open.is_empty());
        for (color, z) in &open {
            assert_eq!(color.alpha(), 1.0);
            assert!(*z < f32::from(DrawLayer::UNIT), "under the units: {z}");
        }

        let dead_end = route(&mut app, vec![Pos::new(0, 0), Pos::new(1, 0)]);
        let (pieces, crossed): (Vec<_>, Vec<_>) = dead_end
            .iter()
            .partition(|(_, z)| *z < f32::from(DrawLayer::UNIT));
        assert_eq!(pieces.len(), 5, "the tip, cased");
        for (color, z) in pieces {
            assert_eq!(color.alpha(), 1.0);
            assert!(
                z > f32::from(DrawLayer::TERRAIN) + 0.5
                    && z < f32::from(DrawLayer::MOVE_RANGE_OVERLAY),
                "over the ground and under the range's glass: {z}"
            );
        }
        assert_eq!(crossed.len(), BADGE_SQUARES);
        assert!(
            crossed
                .iter()
                .all(|(_, z)| *z > f32::from(DrawLayer::UNIT) + 1.0 && *z < REFUSAL_Z - 0.2),
            "over the unit and its marks, under a refusal's badge"
        );
    }

    #[test]
    fn a_refusal_flashes_twice_or_holds_still() {
        let at = Duration::from_millis;
        assert!(refusal_lit(at(0), false));
        assert!(!refusal_lit(at(180), false));
        assert!(refusal_lit(at(300), false));
        assert!(!refusal_lit(REFUSAL_LENGTH, false));
        for ms in [0, 180, 300] {
            assert!(refusal_lit(at(ms), true), "{ms} ms, reduced motion");
        }
    }

    /// The route and the ghost a move was ordered with stay up while the order
    /// is on its way, give way to the walk the moment it sets out, and the
    /// ghost fades as the unit arrives into it.
    #[test]
    fn an_ordered_route_hands_over_to_its_walk() {
        let mut app = friendly_board(6, 1);
        app.insert_resource(crate::visuals::UiAtlasResource {
            texture: Handle::default(),
            layout: Handle::default(),
        });
        capture::<crate::features::event_bus::UnitActionsChanged>(&mut app);
        capture::<crate::features::event_bus::MoveCommandRequested>(&mut app);
        let unit = spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        // The ghost is a copy of the unit's own sprite.
        app.world_mut().entity_mut(unit).insert((
            Sprite::from_color(Color::WHITE, Vec2::new(23.0, 24.0)),
            VisualFootprint {
                width: 23.0,
                height: 24.0,
                z_index: DrawLayer::UNIT,
            },
        ));
        click_tile(&mut app, Pos::new(0, 0));
        click_tile(&mut app, Pos::new(2, 0));
        let arrows = |app: &mut App| {
            let mut arrows: Vec<Entity> = app
                .world_mut()
                .query_filtered::<Entity, With<ProposedPathArrow>>()
                .iter(app.world())
                .collect();
            arrows.sort();
            arrows
        };
        let proposed = arrows(&mut app);
        assert_eq!(
            proposed.len(),
            5,
            "two pieces, each cased, the head given over to the ghost"
        );
        assert_eq!(ghost_alpha(&mut app), Some(GHOST_ALPHA));
        assert_eq!(
            unit_alpha(&app, unit),
            LEFT_BEHIND_ALPHA,
            "faint where it stood"
        );

        let wait = app
            .world()
            .resource::<OfferedActions>()
            .0
            .iter()
            .position(|option| option.name == "Wait")
            .expect("Wait is offered");
        app.world_mut()
            .resource_mut::<Messages<crate::modes::play::UnitActionChosen>>()
            .write(crate::modes::play::UnitActionChosen { index: wait });
        app.update();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::AwaitingServer
        );
        assert_eq!(arrows(&mut app), proposed, "the same arrow, untouched");
        assert_eq!(ghost_alpha(&mut app), Some(GHOST_ALPHA));
        assert_eq!(
            unit_alpha(&app, unit),
            LEFT_BEHIND_ALPHA,
            "faint until it sets out"
        );

        // The order lands and the unit sets out.
        let path = vec![Pos::new(0, 0), Pos::new(1, 0), Pos::new(2, 0)];
        app.world_mut()
            .entity_mut(unit)
            .insert(UnitPathAnimation::new(path).unwrap());
        app.update();
        assert!(arrows(&mut app).is_empty(), "the walk draws its own course");
        // The walker carries on from the unit it was, a little less faint so
        // it can be followed, and the ghost waits for it.
        assert_eq!(ghost_alpha(&mut app), Some(GHOST_ALPHA));
        assert_eq!(
            unit_alpha(&app, unit),
            WALKER_ALPHA,
            "it walks less faint than it stood"
        );

        // The walk's course is kept out of sight, the route having gone as
        // the unit set out. A cut walk shows its route a moment instead, the
        // head under the ghost as the route left it.
        let course: Vec<Entity> = [1, 2]
            .map(|path_index| {
                app.world_mut()
                    .spawn((
                        CourseArrowOf(unit),
                        CourseArrowPiece { path_index },
                        Visibility::Inherited,
                    ))
                    .id()
            })
            .into();
        app.update();
        let shown = |app: &App, piece: Entity| {
            *app.world().get::<Visibility>(piece).unwrap() != Visibility::Hidden
        };
        assert!(!shown(&app, course[0]), "the body is out of sight");
        assert!(!shown(&app, course[1]), "the head is out of sight");
        let cut = |app: &mut App, cut: bool| {
            let mut walk = app.world_mut().get_mut::<UnitPathAnimation>(unit).unwrap();
            walk.cut = cut;
        };
        cut(&mut app, true);
        app.update();
        assert!(shown(&app, course[0]), "a cut walk's body shows");
        assert!(!shown(&app, course[1]), "its head is under the ghost");
        cut(&mut app, false);
        for piece in course {
            app.world_mut().entity_mut(piece).despawn();
        }

        // Three quarters of the way, the walker goes under the ghost,
        // which holds until it arrives.
        let mut walk = app.world_mut().get_mut::<UnitPathAnimation>(unit).unwrap();
        let end = walk.total_duration;
        walk.elapsed = (0..=1000)
            .map(|step| end.mul_f32(step as f32 / 1000.0))
            .find(|at| walk.motion.distance_at(*at) >= 1.5)
            .unwrap();
        app.update();
        assert_eq!(ghost_alpha(&mut app), Some(GHOST_ALPHA));
        assert_eq!(unit_alpha(&app, unit), WALKER_ALPHA);

        // Arrived, and still waiting on the beat: nothing of the order shows.
        app.world_mut()
            .entity_mut(unit)
            .remove::<UnitPathAnimation>();
        app.update();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::AwaitingServer
        );
        assert_eq!(ghost_alpha(&mut app), None);
        assert!(arrows(&mut app).is_empty());
        assert_eq!(unit_alpha(&app, unit), 1.0, "solid where it stands");
    }

    /// A target's glass lies under the unit and its frame over it.
    #[test]
    fn a_targets_fill_lies_under_the_unit_and_its_frame_over_it() {
        let mut app = friendly_board(5, 3);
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
        let glass: Vec<(Option<Vec2>, f32)> = app
            .world_mut()
            .query_filtered::<(&Sprite, &Transform), With<AttackTargetHighlight>>()
            .iter(app.world())
            .map(|(sprite, transform)| (sprite.custom_size, transform.translation.z))
            .collect();
        assert_eq!(glass.len(), 5);
        let unit = f32::from(DrawLayer::UNIT);
        for (size, z) in glass {
            if size == Some(Vec2::splat(TILE_SIZE)) {
                assert!(z < unit, "the fill at {z}");
            } else {
                assert!(z > unit + 1.0, "an edge at {z}, over the unit's marks");
            }
        }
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
