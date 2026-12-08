use crate::core::VisualFootprint;
use crate::core::coords::position_to_world_translation;
use crate::core::view::{Prescale, ViewTransform, Viewport, device_pixel_offset};
use crate::visuals::UiAtlas;
use crate::visuals::animation::{
    Animation, UnitPathAnimation, UnitVisualState, flip_x_for_movement, restore_unit_visual_state,
    set_unit_animation_state,
};
use crate::visuals::course_arrow::{
    COURSE_ARROW_SPRITE_SIZE, CourseArrowDepth, CourseArrowSpawn, course_arrow_piece,
    course_arrow_tip,
};
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{Faction, GameMap, Unit, UnitActive};
use awbrn_map::Pos;
use awbrn_types::GraphicalMovement;
use awbw_replay::turn_models::{MoveAction, TargetedPlayer};
use bevy::prelude::*;
use std::time::Duration;

use crate::features::ReducedMotion;
use crate::modes::replay::presentation::{ReplayAdvanceLock, ReplayFollowupCommand};

/// Multiplier for replay path-related animation timing.
pub const REPLAY_PATH_ANIMATION_SPEED_FACTOR: f32 = 3.0;
/// Time for one tile at full speed.
pub const UNIT_PATH_CRUISE_TILE_MS: u64 = 140;
/// Time to go from stop to full speed.
pub const UNIT_PATH_ACCEL_MS: u64 = 300;
/// Time to go from full speed to stop. It is longer than the acceleration
/// so that the unit settles softly on the destination tile.
pub const UNIT_PATH_DECEL_MS: u64 = 540;
/// With less motion, how long a move's route shows with the unit still at
/// its start, before the unit stands at the end of it: on an archive, at 2×,
/// and as much longer or shorter as its speed is slower or faster.
pub const STILL_ROUTE_SHOWN: Duration = Duration::from_millis(200);
/// With less motion, how long the route then takes to fade: at 2×, and as
/// much longer or shorter as the archive plays slower or faster, so the fade
/// is never longer than the route was shown.
pub const STILL_ROUTE_FADE: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReplayPathTile {
    pub position: Pos,
    pub unit_visible: bool,
}

/// Draw the arrows for a unit's move, replacing any it still shows.
///
/// The arrow stays for the whole walk and is taken up a piece at a time as the
/// unit reaches each tile, so it always shows the rest of the way. The unit
/// must already be walking the same path.
#[derive(EntityEvent, Debug, Clone)]
pub struct ShowCourse {
    pub entity: Entity,
    pub path: Vec<ReplayPathTile>,
}

pub fn scaled_animation_duration(base_ms: u64) -> Duration {
    let speed = REPLAY_PATH_ANIMATION_SPEED_FACTOR.max(f32::EPSILON);
    if (speed - 1.0).abs() < f32::EPSILON {
        return Duration::from_millis(base_ms);
    }

    let nanos = ((base_ms as f64 * 1_000_000.0) / speed as f64).round() as u64;
    Duration::from_nanos(nanos)
}

pub fn action_requires_path_animation(action: &awbw_replay::turn_models::Action) -> bool {
    action
        .move_action()
        .and_then(|move_action| {
            let (targeted_player, _) = replay_move_view(move_action)?;
            replay_path_tiles(move_action, targeted_player)
        })
        .is_some_and(|path| path.len() >= 2)
}

/// Returns the first visible unit projection carried by an archived move.
pub(crate) fn replay_move_view(
    move_action: &MoveAction,
) -> Option<(TargetedPlayer, &awbw_replay::turn_models::UnitProperty)> {
    move_action
        .unit
        .get(&TargetedPlayer::Global)
        .and_then(awbw_replay::Hidden::get_value)
        .map(|unit| (TargetedPlayer::Global, unit))
        .or_else(|| {
            move_action.unit.iter().find_map(|(targeted_player, unit)| {
                unit.get_value().map(|unit| (*targeted_player, unit))
            })
        })
}

pub fn movement_direction(from: Pos, to: Pos) -> GraphicalMovement {
    if from.y > to.y {
        GraphicalMovement::Up
    } else if from.y < to.y {
        GraphicalMovement::Down
    } else {
        GraphicalMovement::Lateral
    }
}

/// Speed profile for a unit that moves along a path of tiles.
///
/// The unit starts from a stop, increases speed to a cruise speed, and
/// decreases speed to a stop on the last tile. The speed changes follow a
/// half cosine, thus the speed and the acceleration have no sudden changes.
/// The unit does not go past the destination tile.
///
/// A path that is too short for the full ramps uses shorter ramps and a lower
/// peak speed. The ramp ratio stays the same.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UnitPathMotion {
    distance: f32,
    peak_speed: f32,
    accel_secs: f32,
    cruise_secs: f32,
    decel_secs: f32,
}

impl UnitPathMotion {
    pub fn new(segment_count: usize) -> Option<Self> {
        Self::with_speed(segment_count, REPLAY_PATH_ANIMATION_SPEED_FACTOR)
    }

    /// The motion of a walk `speed` times as fast as a unit's own pace.
    pub fn with_speed(segment_count: usize, speed: f32) -> Option<Self> {
        if segment_count == 0 {
            return None;
        }

        let scaled = |base_ms: u64| {
            Duration::from_secs_f64(base_ms as f64 / 1000.0 / f64::from(speed.max(f32::EPSILON)))
        };
        let distance = segment_count as f32;
        let cruise_speed = 1.0
            / scaled(UNIT_PATH_CRUISE_TILE_MS)
                .as_secs_f32()
                .max(f32::EPSILON);
        let accel_secs = scaled(UNIT_PATH_ACCEL_MS).as_secs_f32();
        let decel_secs = scaled(UNIT_PATH_DECEL_MS).as_secs_f32();

        // A half cosine ramp covers half the distance of the same time at
        // the peak speed.
        let ramp_distance = cruise_speed * (accel_secs + decel_secs) / 2.0;
        if distance >= ramp_distance {
            return Some(Self {
                distance,
                peak_speed: cruise_speed,
                accel_secs,
                cruise_secs: (distance - ramp_distance) / cruise_speed,
                decel_secs,
            });
        }

        // Make the ramps and the peak speed smaller by the same scale. The
        // ramp distance then decreases by the square of the scale.
        let scale = (distance / ramp_distance).sqrt();
        Some(Self {
            distance,
            peak_speed: cruise_speed * scale,
            accel_secs: accel_secs * scale,
            cruise_secs: 0.0,
            decel_secs: decel_secs * scale,
        })
    }

    pub fn duration(&self) -> Duration {
        Duration::from_secs_f32(self.accel_secs + self.cruise_secs + self.decel_secs)
    }

    /// Distance in tiles from the start of the path at the given time.
    pub fn distance_at(&self, elapsed: Duration) -> f32 {
        use std::f32::consts::PI;

        let t = elapsed.as_secs_f32();
        let v = self.peak_speed;
        let accel_distance = v * self.accel_secs / 2.0;

        let distance = if t < self.accel_secs {
            let phase = PI * t / self.accel_secs;
            v / 2.0 * (t - self.accel_secs / PI * phase.sin())
        } else if t < self.accel_secs + self.cruise_secs {
            accel_distance + v * (t - self.accel_secs)
        } else {
            let u = (t - self.accel_secs - self.cruise_secs).min(self.decel_secs);
            let phase = PI * u / self.decel_secs.max(f32::EPSILON);
            accel_distance
                + v * self.cruise_secs
                + v / 2.0 * (u + self.decel_secs / PI * phase.sin())
        };

        distance.clamp(0.0, self.distance)
    }
}

pub(crate) fn replay_path_tiles(
    move_action: &MoveAction,
    targeted_player: TargetedPlayer,
) -> Option<Vec<ReplayPathTile>> {
    move_action
        .paths
        .get(&TargetedPlayer::Global)
        .or_else(|| move_action.paths.get(&targeted_player))
        .map(|path| path_tiles(path))
}

/// An archived path, tile by tile.
pub(crate) fn path_tiles(path: &[awbw_replay::turn_models::PathTile]) -> Vec<ReplayPathTile> {
    path.iter()
        .map(|tile| ReplayPathTile {
            position: Pos::new(tile.x as u8, tile.y as u8),
            unit_visible: tile.unit_visible,
        })
        .collect()
}

/// Not linked: a piece is taken up by its walk, which also ends when the unit
/// leaves the board.
#[derive(Component, Debug)]
#[relationship(relationship_target = CourseArrows)]
pub(crate) struct CourseArrowOf(pub(crate) Entity);

#[derive(Component, Debug, Default)]
#[relationship_target(relationship = CourseArrowOf)]
pub(crate) struct CourseArrows(Vec<Entity>);

/// One sprite of a walked course: a piece's fill or one copy of its casing.
#[derive(Component, Debug, Clone, Copy)]
pub struct CourseArrowPiece {
    /// The index in the walked path of the tile the piece lies on. The piece
    /// goes when the walker stands on that tile.
    pub(crate) path_index: usize,
}

fn build_course_arrow_spawns(path: &[ReplayPathTile]) -> Vec<CourseArrowSpawn> {
    let positions: Vec<_> = path.iter().map(|tile| tile.position).collect();
    crate::visuals::course_arrow::build_course_arrow_spawns(&positions)
        .into_iter()
        .filter(|spawn| path[spawn.path_index].unit_visible)
        .map(|mut spawn| {
            if path
                .get(spawn.path_index + 1)
                .is_some_and(|tile| !tile.unit_visible)
            {
                spawn = course_arrow_tip(
                    path[spawn.path_index - 1].position,
                    spawn.position,
                    spawn.path_index,
                );
            }
            spawn
        })
        .collect()
}

fn current_segment_and_progress(path_animation: &UnitPathAnimation) -> (usize, f32) {
    let last_segment = path_animation.path.len().saturating_sub(2);
    if path_animation.elapsed >= path_animation.total_duration {
        return (last_segment, 1.0);
    }

    let distance = path_animation.motion.distance_at(path_animation.elapsed);
    let segment_index = (distance.floor() as usize).min(last_segment);
    (segment_index, distance - segment_index as f32)
}

pub(crate) fn spawn_course_arrows(
    course: On<ShowCourse>,
    mut commands: Commands,
    ui_atlas: UiAtlas,
    game_map: Res<GameMap>,
) {
    let owner = course.entity;
    // Whole at once, at full size: a piece that grew in would be drawn at a
    // fraction of its texels, and the arrow is the route, there before the
    // first step.
    let pieces: Vec<_> = build_course_arrow_spawns(&course.path)
        .into_iter()
        .flat_map(|spawn| {
            let center = position_to_world_translation(
                &COURSE_ARROW_SPRITE_SIZE,
                spawn.position,
                game_map.as_ref(),
            );
            course_arrow_piece(&spawn, center, CourseArrowDepth::WALKED, &ui_atlas).map(
                |(sprite, transform)| {
                    (
                        sprite,
                        transform,
                        CourseArrowOf(owner),
                        CourseArrowPiece {
                            path_index: spawn.path_index,
                        },
                    )
                },
            )
        })
        .collect();

    // One command, checked when it runs: the owner can be gone by then.
    commands.queue(move |world: &mut World| {
        let Ok(mut owner) = world.get_entity_mut(owner) else {
            return;
        };
        owner.despawn_related::<CourseArrows>();
        world.spawn_batch(pieces);
    });
}

/// Take up each piece of a walked course as its walker reaches the piece's
/// tile, and the whole course once the walk is over.
///
/// The walk is read after it has stepped, so a piece goes in the frame the
/// walker stands on its tile. A walk cut short (`ReplayAdvanceLock` finishing
/// a presentation at a press) and a walker gone from the board both end it.
/// How far short of a tile the walker takes up its piece of the course, in
/// tiles. The walker covers the tile by then, all but the arrowhead's
/// shoulders, which would otherwise show beside it through the last of its
/// slowing down.
const COURSE_PIECE_LEAD: f32 = 0.25;

pub(crate) fn consume_course_arrows(
    mut commands: Commands,
    pieces: Query<(Entity, &CourseArrowPiece, Option<&CourseArrowOf>), Without<CourseFade>>,
    walks: Query<&UnitPathAnimation>,
    reduced_motion: Option<Res<ReducedMotion>>,
) {
    let fade = reduced_motion.is_some_and(|reduced| reduced.0);
    for (entity, piece, owner) in &pieces {
        // A walker gone from the board takes the relationship with it.
        let walked = owner
            .and_then(|owner| walks.get(owner.0).ok())
            .filter(|walk| walk.path.len() >= 2 && walk.elapsed < walk.total_duration)
            .map(|walk| walk.motion.distance_at(walk.elapsed));
        if walked.is_none_or(|walked| walked + COURSE_PIECE_LEAD >= piece.path_index as f32) {
            // With less motion the walker does not cover the route as it
            // goes, so the route fades instead of vanishing.
            if fade {
                commands.entity(entity).insert(CourseFade::default());
            } else {
                commands.entity(entity).despawn();
            }
        }
    }
}

/// A piece of a walked course on its way out: how long it has faded, and the
/// opacity it was drawn with, read in its first frame of fading.
#[derive(Component, Debug, Default)]
pub(crate) struct CourseFade {
    faded: Duration,
    drawn: Option<f32>,
}

/// Fade each fading piece of a course over [`STILL_ROUTE_FADE`], at the
/// archive's pace, then take it up.
pub(crate) fn fade_course_arrows(
    mut commands: Commands,
    time: Res<Time>,
    mut pieces: Query<(Entity, &mut CourseFade, &mut Sprite)>,
    pace: (
        Option<Res<State<crate::core::GameMode>>>,
        Option<Res<crate::modes::replay::playback::ReplayPlayback>>,
    ),
) {
    let (mode, playback) = pace;
    let replay = mode.is_some_and(|mode| *mode.get() == crate::core::GameMode::Replay);
    let length = crate::modes::replay::beats::paced_speed_of(replay, playback.as_deref())
        .map_or(STILL_ROUTE_FADE, |speed| speed.scaled(STILL_ROUTE_FADE));
    for (entity, mut fade, mut sprite) in &mut pieces {
        let drawn = *fade.drawn.get_or_insert(sprite.color.alpha());
        fade.faded += time.delta();
        if fade.faded >= length {
            commands.entity(entity).despawn();
            continue;
        }
        let left = 1.0 - fade.faded.as_secs_f32() / length.as_secs_f32();
        sprite.color.set_alpha(drawn * left);
    }
}

/// How far a walking unit sits over the units it passes. Units of one row
/// share a depth, and standing they never overlap: no idle frame reaches past
/// its tile. A walking frame can, by up to seven columns behind the unit, and
/// so can a walker between two tiles; at one depth the renderer would draw it
/// and its neighbor in no set order. Between two rows, the walker takes the
/// depth of the lower, so it goes over the units of both rows it spans and
/// stays under those of the rows below, as a standing unit does.
///
/// Its overlays go with it. Under the half-row steps that keep a health digit
/// over its status corner, so the walker's corner stays under a standing
/// neighbor's digit, and its digit under the corners of the row below.
pub(crate) const WALKING_UNIT_Z: f32 = 0.0002;

/// What a walker's travel is rounded to whole pixels of: the view, the
/// canvas, and the prescale the board may be drawn at.
type PixelGrid<'w> = (
    Option<Res<'w, ViewTransform>>,
    Option<Res<'w, Viewport>>,
    Option<Res<'w, Prescale>>,
);

type UnitPathAnimationQuery<'w, 's> = Query<
    'w,
    's,
    (
        Entity,
        &'static mut Transform,
        &'static VisualFootprint,
        &'static mut UnitPathAnimation,
        &'static mut Sprite,
        &'static Unit,
        &'static Faction,
        Option<&'static UnitId>,
        Option<&'static mut Animation>,
        Has<UnitActive>,
        &'static mut Visibility,
    ),
>;

#[allow(clippy::too_many_arguments)]
pub(crate) fn animate_unit_paths(
    mut commands: Commands,
    time: Res<Time>,
    game_map: Res<GameMap>,
    mut replay_lock: ResMut<ReplayAdvanceLock>,
    viewer: Res<crate::features::visibility::ViewerVisibility>,
    mut query: UnitPathAnimationQuery,
    (view, viewport, prescale): PixelGrid,
    camera: crate::features::camera::CameraFollowing,
) {
    let following = camera.is_following();
    for (
        entity,
        mut transform,
        sprite_size,
        mut path_animation,
        mut sprite,
        unit,
        faction,
        unit_id,
        animation,
        has_active,
        mut visibility,
    ) in &mut query
    {
        if path_animation.path.len() < 2 {
            commands.entity(entity).remove::<UnitPathAnimation>();
            restore_unit_visual_state(
                &mut commands,
                entity,
                &mut sprite,
                animation,
                *unit,
                *faction,
                has_active,
            );
            continue;
        }

        // A walk waiting on the camera stays at its start, already a walker,
        // so it draws over its neighbors as it will once it sets out: until
        // the camera has shown the step, and as long as it is told to wait.
        let mut delta = time.delta();
        if following && path_animation.elapsed.is_zero() {
            delta = Duration::ZERO;
        }
        if !path_animation.wait.is_zero() {
            let waited = path_animation.wait.min(delta);
            path_animation.wait -= waited;
            delta -= waited;
        }
        // A cut walk is over in the step after its wait.
        if path_animation.cut && path_animation.wait.is_zero() {
            delta = path_animation.total_duration;
        }
        let previous_elapsed = path_animation.elapsed;
        path_animation.elapsed =
            (path_animation.elapsed + delta).min(path_animation.total_duration);
        let (segment_index, segment_t) = current_segment_and_progress(&path_animation);

        let moving_right = if segment_index + 1 < path_animation.path.len() {
            path_animation.path[segment_index + 1].x > path_animation.path[segment_index].x
        } else {
            false
        };
        let movement = if segment_index + 1 < path_animation.path.len() {
            movement_direction(
                path_animation.path[segment_index],
                path_animation.path[segment_index + 1],
            )
        } else {
            path_animation.current_movement
        };
        let flip_x = flip_x_for_movement(movement, moving_right);
        let moving_visual_state = UnitVisualState {
            unit: *unit,
            faction: *faction,
            flip_x,
        };
        // Restart the walk cycle only when the pose changes. A restart on
        // each tile keeps the unit on the first frame, because the unit
        // crosses a tile faster than one frame.
        if previous_elapsed.is_zero() || movement != path_animation.current_movement {
            path_animation.current_movement = movement;
            set_unit_animation_state(
                &mut commands,
                entity,
                &mut sprite,
                animation,
                moving_visual_state,
                movement,
            );
        } else if sprite.flip_x != flip_x {
            sprite.flip_x = flip_x;
        }

        // The animated path is the one the selected projection reported, so
        // every tile on it is a tile the viewer could watch. What remains to
        // ask is whether the mover itself is disclosed.
        let disclosed = unit_id.is_none_or(|unit_id| viewer.unit_visible(unit_id.0));
        let target = if disclosed {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        };
        visibility.set_if_neq(target);

        let start_world = position_to_world_translation(
            sprite_size,
            path_animation.path[segment_index],
            game_map.as_ref(),
        );
        let end_world = position_to_world_translation(
            sprite_size,
            path_animation.path[segment_index + 1],
            game_map.as_ref(),
        );
        // Whole device pixels from the tile it set out from, as a unit at
        // rest is drawn, so no renderer has to round its edges.
        let walked = device_pixel_offset(
            (end_world - start_world).truncate() * segment_t,
            view.as_deref(),
            viewport.as_deref(),
            prescale.as_deref(),
        );
        let mut translation = start_world + walked.extend(0.0);
        translation.z = start_world.z.max(end_world.z) + WALKING_UNIT_Z;
        transform.translation = translation;

        if path_animation.elapsed >= path_animation.total_duration {
            transform.translation = position_to_world_translation(
                sprite_size,
                *path_animation.path.last().unwrap(),
                game_map.as_ref(),
            );
            commands.entity(entity).remove::<UnitPathAnimation>();
            restore_unit_visual_state(
                &mut commands,
                entity,
                &mut sprite,
                None,
                *unit,
                *faction,
                has_active,
            );

            if let Some(followup) = replay_lock.release_for(entity) {
                commands.queue(ReplayFollowupCommand {
                    transitions: followup.transitions,
                });
            }
        }
    }
}

#[derive(Debug)]
pub struct NavigationPlugin;

impl Plugin for NavigationPlugin {
    fn build(&self, app: &mut App) {
        app.add_observer(spawn_course_arrows).add_systems(
            Update,
            (
                // A walk sets out the frame the camera has shown it, not
                // the next.
                animate_unit_paths.after(crate::features::camera::CameraSystems::Settle),
                // After the beats, which set walks out.
                consume_course_arrows
                    .after(animate_unit_paths)
                    .after(super::beats::run_action_beats),
                fade_course_arrows.after(consume_course_arrows),
            )
                .in_set(crate::features::input::PointerSet::Consume)
                .run_if(in_state(crate::core::AppState::InGame)),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::visuals::course_arrow::CourseArrowSpriteKind;

    fn course_app() -> App {
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(4, 4),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        let mut app = App::new();
        app.insert_resource(game_map)
            .insert_resource(crate::visuals::UiAtlasResource {
                texture: Handle::default(),
                layout: Handle::default(),
            })
            .insert_resource(Time::<()>::default())
            .add_observer(spawn_course_arrows)
            .add_systems(Update, consume_course_arrows);
        app
    }

    /// A unit walking `tiles`, `walked` tiles of the way along.
    fn walker(app: &mut App, tiles: &[(u8, u8)], walked: f32) -> Entity {
        let path = tiles.iter().map(|&(x, y)| Pos::new(x, y)).collect();
        let mut walk = UnitPathAnimation::new(path).unwrap();
        walk.elapsed = time_at(&walk, walked);
        app.world_mut().spawn(walk).id()
    }

    /// When a walk has come `walked` tiles.
    fn time_at(walk: &UnitPathAnimation, walked: f32) -> Duration {
        let steps = 2000;
        (0..=steps)
            .map(|step| walk.total_duration.mul_f32(step as f32 / steps as f32))
            .find(|at| walk.motion.distance_at(*at) >= walked)
            .unwrap()
    }

    fn walk_to(app: &mut App, unit: Entity, walked: f32) {
        let mut walk = app.world_mut().get_mut::<UnitPathAnimation>(unit).unwrap();
        walk.elapsed = time_at(&walk, walked);
        app.update();
    }

    /// The path indices of the pieces still drawn, one per piece.
    fn indices(app: &mut App) -> Vec<usize> {
        let mut indices: Vec<_> = app
            .world_mut()
            .query::<&CourseArrowPiece>()
            .iter(app.world())
            .map(|piece| piece.path_index)
            .collect();
        indices.sort();
        indices.dedup();
        indices
    }

    fn course(entity: Entity, tiles: &[(u8, u8)]) -> ShowCourse {
        ShowCourse {
            entity,
            path: tiles
                .iter()
                .map(|&(x, y)| ReplayPathTile {
                    position: Pos::new(x, y),
                    unit_visible: true,
                })
                .collect(),
        }
    }

    fn pieces(app: &mut App) -> Vec<Entity> {
        app.world_mut()
            .query_filtered::<Entity, With<CourseArrowPiece>>()
            .iter(app.world())
            .collect()
    }

    #[test]
    fn a_new_course_replaces_the_last() {
        let mut app = course_app();
        let tiles = [(0, 0), (1, 0), (2, 0)];
        let unit = walker(&mut app, &tiles, 0.0);

        app.world_mut().trigger(course(unit, &tiles));
        app.world_mut().flush();
        let first = pieces(&mut app);
        assert_eq!(
            first.len(),
            2 * 5,
            "two pieces, each a fill and four casings"
        );

        app.world_mut().trigger(course(unit, &[(0, 0), (1, 0)]));
        app.world_mut().flush();
        let second = pieces(&mut app);
        assert_eq!(second.len(), 5);
        assert!(first.iter().all(|piece| !second.contains(piece)));
    }

    /// The course stays for the walk, a piece going as the walker reaches its
    /// tile, so the arrow always shows the rest of the way and never the way
    /// behind.
    #[test]
    fn a_walk_takes_up_its_course_tile_by_tile() {
        let mut app = course_app();
        let tiles = [(0, 0), (1, 0), (2, 0), (2, 1)];
        let unit = walker(&mut app, &tiles, 0.0);
        app.world_mut().trigger(course(unit, &tiles));
        app.update();
        assert_eq!(indices(&mut app), [1, 2, 3]);

        walk_to(&mut app, unit, 0.7);
        assert_eq!(indices(&mut app), [1, 2, 3], "not there yet");
        walk_to(&mut app, unit, 0.8);
        assert_eq!(indices(&mut app), [2, 3]);
        walk_to(&mut app, unit, 2.5);
        assert_eq!(indices(&mut app), [3], "the tip waits for the arrival");
        walk_to(&mut app, unit, 2.8);
        assert_eq!(indices(&mut app), [] as [usize; 0], "covered by the walker");

        // Over: the walk system has put the unit down and taken the walk off.
        app.world_mut()
            .entity_mut(unit)
            .remove::<UnitPathAnimation>();
        app.update();
        assert!(pieces(&mut app).is_empty());
    }

    /// The walked course lies under the units, the walker included, and
    /// over the range's glass and edges, casing and all.
    #[test]
    fn the_walked_course_lies_between_the_range_and_the_units() {
        let mut app = course_app();
        let tiles = [(0, 3), (0, 2), (1, 2), (1, 1), (1, 0)];
        let unit = walker(&mut app, &tiles, 0.0);
        app.world_mut().trigger(course(unit, &tiles));
        app.update();
        let depths: Vec<f32> = app
            .world_mut()
            .query_filtered::<&Transform, With<CourseArrowPiece>>()
            .iter(app.world())
            .map(|transform| transform.translation.z)
            .collect();
        let lowest = depths.iter().copied().fold(f32::MAX, f32::min);
        let highest = depths.iter().copied().fold(f32::MIN, f32::max);
        assert!(
            highest < f32::from(crate::core::DrawLayer::UNIT),
            "{highest}"
        );
        // Over the range's top edge on its lowest row, with room for the row
        // bias of a tall map.
        assert!(
            lowest > f32::from(crate::core::DrawLayer::MOVE_RANGE_OVERLAY) + 0.2,
            "{lowest}"
        );
    }

    #[test]
    fn a_course_goes_with_its_walker() {
        let mut app = course_app();
        let tiles = [(0, 0), (1, 0), (2, 0)];
        let unit = walker(&mut app, &tiles, 0.0);
        app.world_mut().trigger(course(unit, &tiles));
        app.update();
        assert!(!pieces(&mut app).is_empty());

        app.world_mut().despawn(unit);
        app.update();
        assert!(pieces(&mut app).is_empty());
    }

    /// A board that closes takes its route with it, fading or not: the next
    /// board's tiles are not this one's.
    #[test]
    fn a_closing_board_takes_up_its_course() {
        for fading in [false, true] {
            let mut app = course_app();
            app.insert_resource(ReducedMotion(true));
            let tiles = [(0, 0), (1, 0), (2, 0)];
            let unit = walker(&mut app, &tiles, 0.0);
            app.world_mut().trigger(course(unit, &tiles));
            app.update();
            if fading {
                // With less motion a route its walker has left fades out.
                app.world_mut().despawn(unit);
                app.update();
            }
            assert!(!pieces(&mut app).is_empty());

            crate::modes::replay::beats::drop_presentation(app.world_mut());
            assert!(pieces(&mut app).is_empty(), "fading: {fading}");
        }
    }

    #[test]
    fn a_course_for_a_unit_gone_before_it_draws_is_dropped() {
        let mut app = course_app();
        let unit = app.world_mut().spawn_empty().id();
        app.add_systems(Update, move |mut commands: Commands| {
            commands.entity(unit).despawn();
            commands.trigger(course(unit, &[(0, 0), (1, 0)]));
        });

        app.update();

        assert!(pieces(&mut app).is_empty());
    }

    #[test]
    fn course_arrow_generation_matches_expected_rotations() {
        let straight = build_course_arrow_spawns(&[
            ReplayPathTile {
                position: Pos::new(1, 1),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(2, 1),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(3, 1),
                unit_visible: true,
            },
        ]);
        assert_eq!(straight.len(), 2);
        assert_eq!(straight[0].kind, CourseArrowSpriteKind::Body);
        assert_eq!(straight[0].rotation_degrees, 90.0);
        assert_eq!(straight[1].kind, CourseArrowSpriteKind::Tip);
        assert_eq!(straight[1].rotation_degrees, 90.0);

        let curved = build_course_arrow_spawns(&[
            ReplayPathTile {
                position: Pos::new(3, 3),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(2, 3),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(2, 2),
                unit_visible: true,
            },
        ]);
        assert_eq!(curved.len(), 2);
        assert_eq!(curved[0].kind, CourseArrowSpriteKind::Curved);
        assert_eq!(curved[0].rotation_degrees, -90.0);
        assert_eq!(curved[1].kind, CourseArrowSpriteKind::Tip);
        assert_eq!(curved[1].rotation_degrees, 180.0);
    }

    #[test]
    fn course_arrow_generation_skips_hidden_tiles() {
        let spawns = build_course_arrow_spawns(&[
            ReplayPathTile {
                position: Pos::new(1, 1),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(2, 1),
                unit_visible: false,
            },
            ReplayPathTile {
                position: Pos::new(3, 1),
                unit_visible: true,
            },
        ]);

        assert_eq!(spawns.len(), 1);
        assert_eq!(spawns[0].kind, CourseArrowSpriteKind::Tip);
        assert_eq!(spawns[0].position, Pos::new(3, 1));
    }

    /// A piece keeps the index of its tile in the walked path, hidden tiles
    /// and all, so it goes when the walker stands on that tile.
    #[test]
    fn pieces_keep_their_place_on_the_path_across_hidden_tiles() {
        let spawns = build_course_arrow_spawns(&[
            ReplayPathTile {
                position: Pos::new(0, 0),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(1, 0),
                unit_visible: false,
            },
            ReplayPathTile {
                position: Pos::new(2, 0),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(3, 0),
                unit_visible: true,
            },
        ]);

        assert_eq!(spawns.len(), 2);
        assert_eq!(spawns[0].path_index, 2);
        assert_eq!(spawns[1].path_index, 3);
    }

    #[test]
    fn hidden_tail_promotes_last_visible_middle_tile_to_tip() {
        let spawns = build_course_arrow_spawns(&[
            ReplayPathTile {
                position: Pos::new(1, 1),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(2, 1),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(3, 1),
                unit_visible: false,
            },
        ]);

        assert_eq!(spawns.len(), 1);
        assert_eq!(spawns[0].kind, CourseArrowSpriteKind::Tip);
        assert_eq!(spawns[0].position, Pos::new(2, 1));
        assert_eq!(spawns[0].path_index, 1);
        assert_eq!(spawns[0].rotation_degrees, 90.0);
    }

    #[test]
    fn s_curve_generates_complementary_curve_rotations() {
        let spawns = build_course_arrow_spawns(&[
            ReplayPathTile {
                position: Pos::new(0, 0),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(1, 0),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(1, 1),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(2, 1),
                unit_visible: true,
            },
        ]);

        assert_eq!(spawns.len(), 3);
        assert_eq!(spawns[0].kind, CourseArrowSpriteKind::Curved);
        assert_eq!(spawns[0].rotation_degrees, 90.0);
        assert_eq!(spawns[1].kind, CourseArrowSpriteKind::Curved);
        assert_eq!(spawns[1].rotation_degrees, -90.0);
        assert_eq!(spawns[2].kind, CourseArrowSpriteKind::Tip);
        assert_eq!(spawns[2].rotation_degrees, 90.0);
    }

    #[test]
    fn leftward_tip_points_left() {
        let spawns = build_course_arrow_spawns(&[
            ReplayPathTile {
                position: Pos::new(3, 1),
                unit_visible: true,
            },
            ReplayPathTile {
                position: Pos::new(2, 1),
                unit_visible: true,
            },
        ]);

        assert_eq!(spawns.len(), 1);
        assert_eq!(spawns[0].kind, CourseArrowSpriteKind::Tip);
        assert_eq!(spawns[0].rotation_degrees, -90.0);
    }

    fn sample_motion(motion: &UnitPathMotion, steps: u32) -> Vec<f32> {
        let duration = motion.duration();
        (0..=steps)
            .map(|step| motion.distance_at(duration.mul_f32(step as f32 / steps as f32)))
            .collect()
    }

    #[test]
    fn unit_path_motion_starts_and_ends_on_tiles() {
        for segments in [1, 2, 3, 5, 12] {
            let motion = UnitPathMotion::new(segments).unwrap();
            assert_eq!(motion.distance_at(Duration::ZERO), 0.0);
            assert!((motion.distance_at(motion.duration()) - segments as f32).abs() < 1e-4);
            assert_eq!(
                motion.distance_at(motion.duration() * 2),
                segments as f32,
                "distance stays on the destination after the end"
            );
        }
        assert!(UnitPathMotion::new(0).is_none());
    }

    #[test]
    fn unit_path_motion_never_moves_backward_or_past_the_destination() {
        for segments in [1, 2, 3, 5, 12] {
            let motion = UnitPathMotion::new(segments).unwrap();
            let samples = sample_motion(&motion, 500);
            for pair in samples.windows(2) {
                assert!(pair[1] >= pair[0] - 1e-5, "motion reversed: {pair:?}");
                assert!(pair[1] <= segments as f32);
            }
        }
    }

    #[test]
    fn unit_path_motion_eases_in_and_out() {
        let motion = UnitPathMotion::new(6).unwrap();
        let samples = sample_motion(&motion, 600);
        let steps: Vec<f32> = samples.windows(2).map(|pair| pair[1] - pair[0]).collect();
        let peak = steps.iter().copied().fold(0.0, f32::max);

        // The first and the last steps are much shorter than the peak step.
        assert!(steps[0] < peak * 0.05);
        assert!(steps[steps.len() - 1] < peak * 0.05);

        // The slow down takes more time than the speed up.
        let slow_start = steps.iter().position(|step| *step >= peak * 0.5).unwrap();
        let slow_end = steps.len() - steps.iter().rposition(|step| *step >= peak * 0.5).unwrap();
        assert!(slow_end > slow_start);
    }

    #[test]
    fn unit_path_motion_duration_grows_with_path_length() {
        let durations: Vec<_> = (1..=10)
            .map(|segments| UnitPathMotion::new(segments).unwrap().duration())
            .collect();
        assert!(durations.windows(2).all(|pair| pair[1] > pair[0]));

        // A long path adds one cruise tile of time for each extra tile.
        let cruise_tile = scaled_animation_duration(UNIT_PATH_CRUISE_TILE_MS).as_secs_f32();
        let extra = durations[9].as_secs_f32() - durations[8].as_secs_f32();
        assert!((extra - cruise_tile).abs() < 1e-3);
    }

    /// A unit walking past a standing neighbor, any way, draws over it the
    /// whole way, in its row by less than the half-row steps, and is back at
    /// its row's depth once it stands.
    #[test]
    fn a_walker_passes_over_its_neighbor() {
        use crate::modes::replay::presentation::ReplayAdvanceLock;
        use awbrn_bevy::world::{Faction, ViewerVisibility};
        use awbrn_types::PlayerFaction;

        let footprint = VisualFootprint {
            width: 23.0,
            height: 24.0,
            z_index: crate::core::DrawLayer::UNIT,
        };
        for (from, to) in [
            (Pos::new(0, 1), Pos::new(2, 1)),
            (Pos::new(2, 1), Pos::new(0, 1)),
            (Pos::new(1, 0), Pos::new(1, 2)),
            (Pos::new(1, 2), Pos::new(1, 0)),
        ] {
            let across = from.y == to.y;
            let mut map = GameMap::default();
            map.set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(3, 3),
                awbrn_types::GraphicalTerrain::Plain,
            ));
            let neighbor = position_to_world_translation(&footprint, Pos::new(1, 1), &map).z;
            let stands = position_to_world_translation(&footprint, to, &map).z;
            let mut app = App::new();
            app.insert_resource(map)
                .insert_resource(Time::<()>::default())
                .init_resource::<ReplayAdvanceLock>()
                .init_resource::<ViewerVisibility>()
                .add_systems(Update, animate_unit_paths);
            let start = position_to_world_translation(&footprint, from, app.world().resource());
            let walker = app
                .world_mut()
                .spawn((
                    Unit(awbrn_types::Unit::Infantry),
                    Faction(PlayerFaction::GreenEarth),
                    Sprite::default(),
                    footprint,
                    Transform::from_translation(start),
                    Visibility::Inherited,
                    UnitPathAnimation::new(vec![from, Pos::new(1, 1), to]).unwrap(),
                ))
                .id();

            let mut walked = 0;
            while app.world().entity(walker).contains::<UnitPathAnimation>() {
                app.world_mut()
                    .resource_mut::<Time>()
                    .advance_by(Duration::from_millis(10));
                app.update();
                let z = app.world().get::<Transform>(walker).unwrap().translation.z;
                if app.world().entity(walker).contains::<UnitPathAnimation>() {
                    walked += 1;
                    assert!(
                        z > neighbor,
                        "{from:?} to {to:?}, frame {walked}: {z} over {neighbor}"
                    );
                    if across {
                        assert!(z - neighbor < 0.0005, "{from:?} to {to:?}: {z} in its row");
                    }
                } else {
                    assert_eq!(z, stands, "{from:?} to {to:?}: back at its row's depth");
                }
                assert!(walked < 200, "the walk never ends");
            }
            assert!(walked > 1);
        }
    }

    /// A walk waits at its start while the camera is still to show it, for
    /// as long as that takes and no longer.
    #[test]
    fn a_walk_sets_out_once_the_camera_has_shown_it() {
        use crate::features::camera::FollowAsked;
        use crate::modes::replay::presentation::ReplayAdvanceLock;
        use awbrn_bevy::world::{Faction, ViewerVisibility};
        use awbrn_types::PlayerFaction;

        let mut map = GameMap::default();
        map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(3, 3),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        let mut app = App::new();
        app.insert_resource(map)
            .insert_resource(Time::<()>::default())
            .insert_resource(FollowAsked::asking(Some((Vec2::new(32.0, 0.0), 0.25))))
            .init_resource::<ReplayAdvanceLock>()
            .init_resource::<ViewerVisibility>()
            .add_systems(Update, animate_unit_paths);
        let walker = app
            .world_mut()
            .spawn((
                Unit(awbrn_types::Unit::Infantry),
                Faction(PlayerFaction::GreenEarth),
                Sprite::default(),
                VisualFootprint {
                    width: 23.0,
                    height: 24.0,
                    z_index: crate::core::DrawLayer::UNIT,
                },
                Transform::default(),
                Visibility::Inherited,
                UnitPathAnimation::new(vec![Pos::new(0, 1), Pos::new(1, 1), Pos::new(2, 1)])
                    .unwrap(),
            ))
            .id();
        let step = |app: &mut App| {
            app.world_mut()
                .resource_mut::<Time>()
                .advance_by(Duration::from_millis(16));
            app.update();
            app.world()
                .get::<UnitPathAnimation>(walker)
                .unwrap()
                .elapsed
        };
        for _ in 0..5 {
            assert_eq!(step(&mut app), Duration::ZERO, "the camera is on its way");
        }
        app.insert_resource(FollowAsked::default());
        assert_eq!(step(&mut app), Duration::from_millis(16), "it sets out");
    }
}
