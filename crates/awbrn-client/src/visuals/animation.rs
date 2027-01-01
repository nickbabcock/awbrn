use crate::modes::replay::navigation;
use crate::visuals::units::DrawnSpent;
use awbrn_bevy::world::{Faction, Unit};
use awbrn_content::get_unit_animation_frames;
use awbrn_types::GraphicalMovement;
use bevy::prelude::*;
use std::time::Duration;

/// Whether the board holds still while nothing happens on it: no loop plays, of
/// units, buildings, weather or blinking marks. What happens on the board, a
/// unit's walk or a battle, still plays, unless
/// [`ReducedMotion`](crate::features::ReducedMotion) cuts it short.
#[derive(Resource, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StillBoard(pub bool);

#[derive(Component)]
pub(crate) struct Animation {
    pub(crate) start_index: u16,
    pub(crate) frame_durations: [u16; 4],
    pub(crate) current_frame: u8,
    pub(crate) frame_timer: Timer,
}

#[derive(Component)]
pub(crate) struct TerrainAnimation {
    pub(crate) start_index: u16,
    pub(crate) frame_count: u8,
    /// The frame held on a still board.
    pub(crate) still_frame: u8,
    pub(crate) current_frame: u8,
    pub(crate) frame_timer: Timer,
    pub(crate) frame_durations: Option<awbrn_content::TerrainAnimationFrames>,
}

/// Component for unit path movement animation
#[derive(Component, Debug, Clone)]
#[component(storage = "SparseSet")]
pub struct UnitPathAnimation {
    pub path: Vec<awbrn_map::Pos>,
    pub motion: navigation::UnitPathMotion,
    pub total_duration: Duration,
    pub elapsed: Duration,
    pub current_movement: GraphicalMovement,
    /// How long the walk waits at its start before it sets out, once no
    /// camera is still on its way to it: as long as a route shown with less
    /// motion stands.
    pub wait: Duration,
    /// Whether the unit goes to the end of its path in one step once the
    /// wait is over, rather than walking it, for a viewer who asked for less
    /// motion.
    pub cut: bool,
}

impl UnitPathAnimation {
    pub fn new(path: Vec<awbrn_map::Pos>) -> Option<Self> {
        if path.len() < 2 {
            return None;
        }

        let motion = navigation::UnitPathMotion::new(path.len() - 1)?;
        let total_duration = motion.duration();

        Some(Self {
            current_movement: navigation::movement_direction(path[0], path[1]),
            path,
            motion,
            total_duration,
            elapsed: Duration::ZERO,
            wait: Duration::ZERO,
            cut: false,
        })
    }
}

pub(crate) fn unit_animation_for(
    unit: Unit,
    faction: Faction,
    movement: GraphicalMovement,
) -> (awbrn_content::UnitAnimationFrames, Animation) {
    let animation_frames = get_unit_animation_frames(movement, unit.0, faction.0);
    let frame_durations = animation_frames.raw();
    let animation = Animation {
        start_index: animation_frames.start_index(),
        frame_durations,
        current_frame: 0,
        frame_timer: Timer::new(
            Duration::from_millis(frame_durations[0] as u64),
            TimerMode::Once,
        ),
    };

    (animation_frames, animation)
}

#[derive(Clone, Copy)]
pub(crate) struct UnitVisualState {
    pub(crate) unit: Unit,
    pub(crate) faction: Faction,
    pub(crate) flip_x: bool,
}

pub(crate) fn flip_x_for_movement(movement: GraphicalMovement, moving_right: bool) -> bool {
    matches!(movement, GraphicalMovement::Lateral) && !moving_right
}

pub(crate) fn set_unit_pose(
    sprite: &mut Sprite,
    visual_state: UnitVisualState,
    movement: GraphicalMovement,
) -> awbrn_content::UnitAnimationFrames {
    let animation_frames =
        get_unit_animation_frames(movement, visual_state.unit.0, visual_state.faction.0);
    sprite.flip_x = visual_state.flip_x;
    if let Some(atlas) = &mut sprite.texture_atlas {
        atlas.index = animation_frames.start_index() as usize;
    }
    animation_frames
}

pub(crate) fn set_unit_animation_state(
    commands: &mut Commands,
    entity: Entity,
    sprite: &mut Sprite,
    animation: Option<Mut<Animation>>,
    visual_state: UnitVisualState,
    movement: GraphicalMovement,
) {
    set_unit_pose(sprite, visual_state, movement);
    let (_, new_animation) = unit_animation_for(visual_state.unit, visual_state.faction, movement);
    sprite.color = Color::WHITE;
    // The pose just set is on the unit sheet.
    commands.entity(entity).remove::<DrawnSpent>();

    if let Some(mut animation) = animation {
        if animation.start_index == new_animation.start_index
            && animation.frame_durations == new_animation.frame_durations
        {
            // The same loop goes on where it was: a step that refreshes the
            // unit without changing its pose must not restart it.
            if let Some(atlas) = &mut sprite.texture_atlas {
                atlas.index = animation.start_index as usize + animation.current_frame as usize;
            }
            return;
        }
        animation.start_index = new_animation.start_index;
        animation.frame_durations = new_animation.frame_durations;
        animation.current_frame = 0;
        animation.frame_timer = new_animation.frame_timer;
    } else {
        commands.entity(entity).insert(new_animation);
    }
}

pub(crate) fn restore_unit_visual_state(
    commands: &mut Commands,
    entity: Entity,
    sprite: &mut Sprite,
    animation: Option<Mut<Animation>>,
    unit: Unit,
    faction: Faction,
    has_active: bool,
) {
    // Idle units always face right.
    let visual_state = UnitVisualState {
        unit,
        faction,
        flip_x: false,
    };
    set_unit_pose(sprite, visual_state, GraphicalMovement::Idle);
    if has_active {
        set_unit_animation_state(
            commands,
            entity,
            sprite,
            animation,
            visual_state,
            GraphicalMovement::Idle,
        );
    } else {
        // The spent sheet shades it.
        sprite.color = Color::WHITE;
        commands
            .entity(entity)
            .remove::<Animation>()
            .insert(DrawnSpent);
    }
}

/// Step every unit's loop. On a still board a unit holds the first frame of
/// its loop, unless it is walking.
pub(crate) fn animate_units(
    time: Res<Time>,
    still_board: Option<Res<StillBoard>>,
    mut query: Query<(&mut Animation, &mut Sprite, Option<&UnitPathAnimation>)>,
) {
    let still = still_board.is_some_and(|still| still.0);
    for (mut animation, mut sprite, path) in query.iter_mut() {
        if still && path.is_none_or(|path| path.cut) {
            let first = animation.start_index as usize;
            if animation.current_frame != 0 || !animation.frame_timer.elapsed().is_zero() {
                animation.current_frame = 0;
                let lasts = u64::from(animation.frame_durations[0]);
                animation.frame_timer = Timer::new(Duration::from_millis(lasts), TimerMode::Once);
            }
            if sprite
                .texture_atlas
                .as_ref()
                .is_some_and(|atlas| atlas.index != first)
                && let Some(atlas) = &mut sprite.texture_atlas
            {
                atlas.index = first;
            }
            continue;
        }
        animation.frame_timer.tick(time.delta());

        if animation.frame_timer.just_finished() {
            let start_frame = animation.current_frame;
            loop {
                animation.current_frame =
                    (animation.current_frame + 1) % animation.frame_durations.len() as u8;

                if animation.current_frame == start_frame {
                    break;
                }

                if animation.frame_durations[animation.current_frame as usize] > 0 {
                    break;
                }
            }

            if let Some(atlas) = &mut sprite.texture_atlas {
                atlas.index = animation.start_index as usize + animation.current_frame as usize;
            }

            let next_duration = animation.frame_durations[animation.current_frame as usize];
            if next_duration > 0 {
                animation.frame_timer =
                    Timer::new(Duration::from_millis(next_duration as u64), TimerMode::Once);
            }
        }
    }
}

/// Step every animated tile: a factory's smoke, a city's windows. On a still
/// board a building holds a frame with its lights on.
pub(crate) fn animate_terrain(
    time: Res<Time>,
    still_board: Option<Res<StillBoard>>,
    mut query: Query<(&mut TerrainAnimation, &mut Sprite)>,
) {
    let still = still_board.is_some_and(|still| still.0);
    for (mut animation, mut sprite) in query.iter_mut() {
        if still {
            let held = usize::from(animation.start_index) + usize::from(animation.still_frame);
            // The loop itself goes back to its start, so every building's
            // lights keep time with the others' once it plays again.
            if animation.current_frame != 0 || !animation.frame_timer.elapsed().is_zero() {
                animation.current_frame = 0;
                let lasts = animation
                    .frame_durations
                    .as_ref()
                    .map_or(300, |frames| frames.get_duration(0));
                animation.frame_timer =
                    Timer::new(Duration::from_millis(u64::from(lasts)), TimerMode::Once);
            }
            if let Some(atlas) = &mut sprite.texture_atlas
                && atlas.index != held
            {
                atlas.index = held;
            }
            continue;
        }
        animation.frame_timer.tick(time.delta());

        if animation.frame_timer.just_finished() {
            animation.current_frame = (animation.current_frame + 1) % animation.frame_count;

            if let Some(atlas) = &mut sprite.texture_atlas {
                atlas.index = animation.start_index as usize + animation.current_frame as usize;
            }

            let next_duration = animation
                .frame_durations
                .as_ref()
                .map(|f| f.get_duration(animation.current_frame))
                .unwrap_or(300);
            animation.frame_timer =
                Timer::new(Duration::from_millis(next_duration as u64), TimerMode::Once);
        }
    }
}

#[derive(Debug)]
pub struct AnimationPlugin;

impl Plugin for AnimationPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<StillBoard>().add_systems(
            Update,
            (
                // A tile painted this frame animates from this frame.
                animate_terrain,
                // A unit's frame steps on the sheet it is drawn from.
                animate_units,
            )
                .chain()
                .in_set(crate::core::frame::AnimateSet::Frames)
                .run_if(in_state(crate::core::AppState::InGame)),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown_frame(app: &App, unit: Entity) -> usize {
        let sprite = app.world().get::<Sprite>(unit).unwrap();
        sprite.texture_atlas.as_ref().unwrap().index
    }

    fn advance(app: &mut App, ms: u64) {
        (app.world_mut().resource_mut::<Time>()).advance_by(Duration::from_millis(ms));
        app.update();
    }

    fn refresh_unit(app: &mut App, movement: Option<GraphicalMovement>) {
        use bevy::ecs::system::RunSystemOnce;
        let unit = Unit(awbrn_types::Unit::Infantry);
        let faction = Faction(awbrn_types::PlayerFaction::OrangeStar);
        app.world_mut()
            .run_system_once(
                move |mut commands: Commands,
                      mut units: Query<(Entity, &mut Sprite, Option<&mut Animation>)>| {
                    for (entity, mut sprite, animation) in &mut units {
                        match movement {
                            None => restore_unit_visual_state(
                                &mut commands,
                                entity,
                                &mut sprite,
                                animation,
                                unit,
                                faction,
                                true,
                            ),
                            Some(movement) => set_unit_animation_state(
                                &mut commands,
                                entity,
                                &mut sprite,
                                animation,
                                UnitVisualState {
                                    unit,
                                    faction,
                                    flip_x: false,
                                },
                                movement,
                            ),
                        }
                    }
                },
            )
            .unwrap();
    }

    #[test]
    fn a_refresh_in_the_same_pose_keeps_the_loop_going() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .add_systems(Update, animate_units);
        let (frames, animation) = unit_animation_for(
            Unit(awbrn_types::Unit::Infantry),
            Faction(awbrn_types::PlayerFaction::OrangeStar),
            GraphicalMovement::Idle,
        );
        let first = frames.start_index() as usize;
        let first_lasts = u64::from(animation.frame_durations[0]);
        let sprite = Sprite {
            texture_atlas: Some(TextureAtlas {
                layout: Handle::default(),
                index: first,
            }),
            ..default()
        };
        let unit = app.world_mut().spawn((animation, sprite)).id();

        advance(&mut app, first_lasts + 1);
        let playing = shown_frame(&app, unit);
        assert_ne!(playing, first, "the loop moved on");

        // A step re-projects the unit, still idle and still ready.
        refresh_unit(&mut app, None);
        assert_eq!(shown_frame(&app, unit), playing, "the loop goes on");
        assert_eq!(
            app.world().get::<Animation>(unit).unwrap().current_frame as usize,
            playing - first
        );

        // A new pose is a new loop, which starts from its first frame.
        refresh_unit(&mut app, Some(GraphicalMovement::Lateral));
        let animation = app.world().get::<Animation>(unit).unwrap();
        assert_eq!(animation.current_frame, 0);
        assert_eq!(shown_frame(&app, unit), animation.start_index as usize);
    }

    #[test]
    fn on_a_still_board_a_unit_holds_the_first_frame_of_its_loop_unless_it_walks() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .insert_resource(StillBoard(false))
            .add_systems(Update, animate_units);
        let animation = Animation {
            start_index: 10,
            frame_durations: [100, 100, 100, 0],
            current_frame: 0,
            frame_timer: Timer::new(Duration::from_millis(100), TimerMode::Once),
        };
        let sprite = Sprite {
            texture_atlas: Some(TextureAtlas {
                layout: Handle::default(),
                index: 10,
            }),
            ..default()
        };
        let unit = app.world_mut().spawn((animation, sprite)).id();

        advance(&mut app, 150);
        assert_eq!(shown_frame(&app, unit), 11, "the loop plays");

        app.insert_resource(StillBoard(true));
        advance(&mut app, 16);
        assert_eq!(shown_frame(&app, unit), 10, "back to the first frame");
        for _ in 0..5 {
            advance(&mut app, 150);
            assert_eq!(shown_frame(&app, unit), 10, "and held there");
        }

        let path = (0..3).map(|x| awbrn_map::Pos::new(x, 0)).collect();
        let mut walk = UnitPathAnimation::new(path).unwrap();
        app.world_mut().entity_mut(unit).insert(walk.clone());
        advance(&mut app, 100);
        assert_eq!(shown_frame(&app, unit), 11, "its legs move as it walks");
        walk.cut = true;
        app.world_mut().entity_mut(unit).insert(walk);
        advance(&mut app, 16);
        assert_eq!(shown_frame(&app, unit), 10, "but not when the walk is cut");
        app.world_mut()
            .entity_mut(unit)
            .remove::<UnitPathAnimation>();

        app.insert_resource(StillBoard(false));
        advance(&mut app, 16);
        advance(&mut app, 100);
        assert_eq!(shown_frame(&app, unit), 11, "the loop plays again");
    }

    #[test]
    fn on_a_still_board_a_tile_holds_its_still_frame_and_its_loop_starts_over() {
        // Stilled within its first frame, and after it.
        for played in [150, 350] {
            let mut app = App::new();
            app.init_resource::<Time>()
                .insert_resource(StillBoard(false))
                .add_systems(Update, animate_terrain);
            let animation = TerrainAnimation {
                start_index: 20,
                frame_count: 3,
                still_frame: 2,
                current_frame: 0,
                frame_timer: Timer::new(Duration::from_millis(300), TimerMode::Once),
                frame_durations: None,
            };
            let sprite = Sprite {
                texture_atlas: Some(TextureAtlas {
                    layout: Handle::default(),
                    index: 20,
                }),
                ..default()
            };
            let tile = app.world_mut().spawn((animation, sprite)).id();
            advance(&mut app, played);

            app.insert_resource(StillBoard(true));
            for _ in 0..5 {
                advance(&mut app, 350);
                assert_eq!(shown_frame(&app, tile), 22, "the frame it holds");
            }

            app.insert_resource(StillBoard(false));
            advance(&mut app, 299);
            assert_ne!(shown_frame(&app, tile), 21, "a whole first frame again");
            advance(&mut app, 1);
            assert_eq!(shown_frame(&app, tile), 21, "the smoke plays again");
        }
    }
}
