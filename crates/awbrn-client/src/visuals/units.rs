use crate::core::VisualFootprint;
use crate::core::coords::TILE_SIZE;
use crate::features::ReducedMotion;
use crate::modes::replay::navigation;
use crate::projection::{ClientProjectionSet, ProjectedUnitOverlayFlags, ProjectedUnitRenderState};
use crate::visuals::animation::{Animation, UnitPathAnimation, restore_unit_visual_state};
use crate::visuals::{SpentUnitAtlasResource, UiAtlas, UnitAtlasResource};
use awbrn_bevy::world::{CarriedBy, Faction, Unit, UnitActive};
use awbrn_content::{UnitOverlay, UnitOverlaySpec, unit_overlay_spec};
use awbrn_content::{get_unit_animation_frames, spent_unit_index};
use bevy::ecs::query::{QueryData, QueryFilter};
use bevy::sprite::Anchor;
use bevy::{log, prelude::*};

/// The HP that a unit's health overlay shows in place of its own HP.
///
/// The move planner uses this to show the HP that a unit keeps after a
/// planned power. The unit's real HP does not change. Remove the component to
/// show the real HP again.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct HealthOverlayOverride(pub awbrn_bevy::world::GraphicalHp);

/// A unit drawn as one that cannot act: from the spent unit sheet, which
/// holds each kind and army in its first idle frame, darkened and half gray.
///
/// The sheet is baked, as neither renderer has a shader to gray a sprite.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DrawnSpent;

/// A unit's HP digit, drawn as a child of the unit.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct HealthDigit;

/// A unit's bottom-left corner, which shows one of its status marks at a time.
///
/// Capture, cargo, dive and the two warnings all claim the same corner, so
/// they take turns on it rather than drawing over one another.
#[derive(Component, Debug, Clone, PartialEq, Eq)]
pub struct StatusCorner {
    /// The unit's marks, in the order the corner steps through them.
    marks: Vec<UnitOverlay>,
}

impl StatusCorner {
    fn from_flags(flags: ProjectedUnitOverlayFlags) -> Self {
        let marks = [
            (flags.capturing, UnitOverlay::Capturing),
            (flags.cargo, UnitOverlay::Cargo),
            (flags.dive, UnitOverlay::Dive),
            (flags.low_fuel, UnitOverlay::LowFuel),
            (flags.low_ammo, UnitOverlay::LowAmmo),
        ];
        Self {
            marks: marks
                .into_iter()
                .filter_map(|(present, mark)| present.then_some(mark))
                .collect(),
        }
    }

    /// The mark shown in board second `second`, or `None` for a blank frame.
    ///
    /// Every corner reads the same second, so the board steps in unison
    /// rather than shimmering.
    fn frame(&self, second: u64, reduced_motion: bool) -> Option<UnitOverlay> {
        match self.marks.as_slice() {
            [] => None,
            // A lone warning flashes against blank. Under reduced motion it
            // holds steady instead, since a blinking mark is the motion.
            [UnitOverlay::LowFuel | UnitOverlay::LowAmmo] if !reduced_motion && second % 2 == 1 => {
                None
            }
            marks => marks.get((second % marks.len() as u64) as usize).copied(),
        }
    }
}

type ProjectedUnitRenderQueryItem<'a> = (
    Entity,
    &'a ProjectedUnitRenderState,
    &'a mut Sprite,
    Option<&'a mut Animation>,
    Option<&'a Children>,
);

type ProjectedUnitRenderFilter = (
    Changed<ProjectedUnitRenderState>,
    Without<HealthDigit>,
    Without<UnitPathAnimation>,
);

type HealthOverlayQuery<'w, 's> =
    Query<'w, 's, (&'static mut Sprite, &'static mut Transform), With<HealthDigit>>;

/// `None` when the overlay has nothing to draw, as full-health and destroyed
/// units do.
fn health_overlay(health: awbrn_bevy::world::GraphicalHp) -> Option<UnitOverlaySpec> {
    unit_overlay_spec(UnitOverlay::Health(health))
}

/// Where a unit's status corner sits over the unit.
const STATUS_CORNER_Z: f32 = 1.0;

/// The health digit sits over the status corner, which it overlaps by half a
/// world unit. At one depth the renderer would draw them in no set order, and
/// the column they share could change color between frames or renderers.
/// Half a row's depth bias, so it stays apart from every other row's.
const HEALTH_DIGIT_Z: f32 = STATUS_CORNER_Z + 0.0005;

fn overlay_translation(spec: &UnitOverlaySpec, z: f32) -> Vec3 {
    Vec3::new(spec.offset.x, -spec.offset.y, z)
}

fn set_overlay_translation(mut transform: Mut<Transform>, spec: &UnitOverlaySpec, z: f32) {
    let translation = overlay_translation(spec, z);
    if transform.translation != translation {
        transform.translation = translation;
    }
}

fn spawn_overlay_entity(
    commands: &mut Commands,
    unit_entity: Entity,
    spec: &UnitOverlaySpec,
    z: f32,
    ui_atlas: &UiAtlas,
    marker: impl Bundle,
) {
    commands.spawn((
        ui_atlas.sprite(spec.frame),
        Transform::from_translation(overlay_translation(spec, z)),
        ChildOf(unit_entity),
        marker,
    ));
}

/// The unit's child that `query` matches, if any.
fn overlay_child<D: QueryData, F: QueryFilter>(
    children: Option<&Children>,
    query: &Query<D, F>,
) -> Option<Entity> {
    children?.iter().find(|&child| query.contains(child))
}

fn reconcile_health_overlay(
    unit_entity: Entity,
    children: Option<&Children>,
    desired: Option<UnitOverlaySpec>,
    commands: &mut Commands,
    ui_atlas: &UiAtlas,
    overlay_query: &mut HealthOverlayQuery,
) {
    let existing = overlay_child(children, overlay_query);
    let Some(spec) = desired else {
        if let Some(overlay_entity) = existing {
            commands.entity(overlay_entity).try_despawn();
        }
        return;
    };

    match existing.and_then(|existing| overlay_query.get_mut(existing).ok()) {
        Some((mut sprite, transform)) => {
            sprite.set_if_neq(ui_atlas.sprite(spec.frame));
            set_overlay_translation(transform, &spec, HEALTH_DIGIT_Z);
        }
        None => spawn_overlay_entity(
            commands,
            unit_entity,
            &spec,
            HEALTH_DIGIT_Z,
            ui_atlas,
            HealthDigit,
        ),
    }
}

/// Keep one corner child while the unit has any mark; [`cycle_status_corners`]
/// picks what it shows.
fn reconcile_status_corner(
    unit_entity: Entity,
    children: Option<&Children>,
    desired: StatusCorner,
    commands: &mut Commands,
    ui_atlas: &UiAtlas,
    corners: &mut Query<&mut StatusCorner>,
) {
    let existing = overlay_child(children, corners);
    let Some(first) = desired.marks.first().copied().and_then(unit_overlay_spec) else {
        if let Some(overlay_entity) = existing {
            commands.entity(overlay_entity).try_despawn();
        }
        return;
    };

    match existing.and_then(|existing| corners.get_mut(existing).ok()) {
        Some(mut corner) => {
            corner.set_if_neq(desired);
        }
        None => spawn_overlay_entity(
            commands,
            unit_entity,
            &first,
            STATUS_CORNER_Z,
            ui_atlas,
            desired,
        ),
    }
}

pub(crate) fn sync_projected_unit_render_state(
    mut commands: Commands,
    ui_atlas: UiAtlas,
    mut units: Query<ProjectedUnitRenderQueryItem<'_>, ProjectedUnitRenderFilter>,
    mut health_overlays: HealthOverlayQuery,
    mut corners: Query<&mut StatusCorner>,
) {
    for (entity, projected, mut sprite, animation, children) in &mut units {
        restore_unit_visual_state(
            &mut commands,
            entity,
            &mut sprite,
            animation,
            projected.unit,
            projected.faction,
            projected.active,
        );

        reconcile_health_overlay(
            entity,
            children,
            projected.overlays.health.and_then(health_overlay),
            &mut commands,
            &ui_atlas,
            &mut health_overlays,
        );
        reconcile_status_corner(
            entity,
            children,
            StatusCorner::from_flags(projected.overlays),
            &mut commands,
            &ui_atlas,
            &mut corners,
        );
    }
}

/// Step every status corner on the board's one-second clock.
///
/// A frame is a cut, never a fade or a scale: under reduced motion the swap
/// stays, because a cut is not motion.
fn cycle_status_corners(
    time: Res<Time>,
    reduced_motion: Res<ReducedMotion>,
    ui_atlas: UiAtlas,
    mut last_clock: Local<Option<(u64, bool)>>,
    mut corners: Query<(
        Ref<StatusCorner>,
        &mut Sprite,
        &mut Transform,
        &mut Visibility,
    )>,
) {
    let clock = (time.elapsed().as_secs(), reduced_motion.0);
    let previous = last_clock.replace(clock);

    for (corner, mut sprite, transform, mut visibility) in &mut corners {
        let shown = corner.frame(clock.0, clock.1);
        let unchanged = previous.map(|(second, reduced)| corner.frame(second, reduced));
        if !corner.is_changed() && unchanged == Some(shown) {
            continue;
        }

        let Some(spec) = shown.and_then(unit_overlay_spec) else {
            visibility.set_if_neq(Visibility::Hidden);
            continue;
        };
        sprite.set_if_neq(ui_atlas.sprite(spec.frame));
        set_overlay_translation(transform, &spec, STATUS_CORNER_Z);
        visibility.set_if_neq(Visibility::Inherited);
    }
}

fn align_unit_sprites(mut query: Query<(&Sprite, &VisualFootprint, &mut Anchor), With<Unit>>) {
    for (sprite, size, mut anchor) in &mut query {
        // Atlas frames align with the right edge of the cell. Move a flipped
        // frame by the extra cell width to keep its tile position constant.
        let x = if sprite.flip_x {
            (TILE_SIZE - size.width) / size.width
        } else {
            0.0
        };
        anchor.set_if_neq(Anchor(Vec2::new(x, 0.0)));
    }
}

/// Observer that handles unit spawning - creates the base sprite bundle.
pub(crate) fn handle_unit_spawn(
    trigger: On<Insert<Unit>>,
    mut commands: Commands,
    unit_atlas: Res<UnitAtlasResource>,
    query: Query<(&Unit, &Faction, Has<UnitActive>), Without<Sprite>>,
) {
    let entity = trigger.entity;
    let Ok((unit, faction, has_active)) = query.get(entity) else {
        return;
    };

    log::debug!(
        "Spawning unit of type {:?} for faction {:?} at entity {:?}",
        unit.0,
        faction.0,
        entity
    );

    let animation_frames =
        get_unit_animation_frames(awbrn_types::GraphicalMovement::Idle, unit.0, faction.0);

    let sprite = Sprite::from_atlas_image(
        unit_atlas.texture.clone(),
        TextureAtlas {
            layout: unit_atlas.layout.clone(),
            index: animation_frames.start_index() as usize,
        },
    );

    let mut unit = commands.entity(entity);
    unit.insert((sprite, Anchor::default(), Visibility::Hidden));
    if !has_active {
        unit.insert(DrawnSpent);
    }
}

/// A unit, the army it is shown in, and its sprite and spent look.
type SheetQueryItem<'w> = (
    &'w Unit,
    &'w Faction,
    Option<&'w ProjectedUnitRenderState>,
    &'w mut Sprite,
    Has<DrawnSpent>,
);

/// Draws each unit from the sheet it is shown with: its kind and shown army's
/// cell of the spent sheet while it is [`DrawnSpent`], the unit sheet
/// otherwise.
///
/// Whatever ends the spent look sets the unit's pose on the unit sheet, so
/// only the sheet changes back here.
fn draw_units_from_their_sheet(
    unit_atlas: Res<UnitAtlasResource>,
    spent_atlas: Res<SpentUnitAtlasResource>,
    mut units: Query<SheetQueryItem<'_>>,
) {
    for (unit, faction, projected, mut sprite, spent) in &mut units {
        let (image, layout, index) = if spent {
            // The army the viewer chose to show, as the ready sprite uses.
            let shown = projected.map_or(faction.0, |projected| projected.faction.0);
            let index = usize::from(spent_unit_index(unit.0, shown));
            (&spent_atlas.texture, &spent_atlas.layout, Some(index))
        } else {
            (&unit_atlas.texture, &unit_atlas.layout, None)
        };
        let Some(atlas) = &sprite.texture_atlas else {
            continue;
        };
        let current = sprite.image == *image
            && atlas.layout == *layout
            && index.is_none_or(|index| atlas.index == index);
        if current {
            continue;
        }
        let sprite = sprite.as_mut();
        sprite.image = image.clone();
        if let Some(atlas) = &mut sprite.texture_atlas {
            atlas.layout = layout.clone();
            if let Some(index) = index {
                atlas.index = index;
            }
        }
    }
}

/// A sprite that an editor landing stands in for, hidden until the landing
/// leaves it.
#[derive(Component, Debug)]
pub(crate) struct UnderLanding;

type VisibilityInputsChanged = Or<(Changed<ProjectedUnitRenderState>, Added<UnderLanding>)>;

/// A unit shows when the viewer can see it and no landing covers it.
fn sync_unit_visibility(
    changed: Query<Entity, VisibilityInputsChanged>,
    mut uncovered: RemovedComponents<UnderLanding>,
    mut units: Query<
        (
            &ProjectedUnitRenderState,
            Has<UnderLanding>,
            &mut Visibility,
        ),
        Without<UnitPathAnimation>,
    >,
) {
    for entity in changed.iter().chain(uncovered.read()) {
        let Ok((projected, covered, mut visibility)) = units.get_mut(entity) else {
            continue;
        };
        visibility.set_if_neq(if projected.visible && !covered {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
    }
}

/// Hide a unit as it boards a transport.
fn on_carried_by_insert(trigger: On<Insert<CarriedBy>>, mut units: Query<&mut Visibility>) {
    if let Ok(mut visibility) = units.get_mut(trigger.entity) {
        visibility.set_if_neq(Visibility::Hidden);
    }
}

/// Keep an unloaded unit hidden until the projection decides whether it is
/// visible.
fn on_carried_by_remove(trigger: On<Remove<CarriedBy>>, mut units: Query<&mut Visibility>) {
    if let Ok(mut visibility) = units.get_mut(trigger.entity) {
        visibility.set_if_neq(Visibility::Hidden);
    }
}

#[derive(Debug)]
pub struct UnitVisualsPlugin;

impl Plugin for UnitVisualsPlugin {
    fn build(&self, app: &mut App) {
        app.add_observer(handle_unit_spawn)
            .add_observer(on_carried_by_insert)
            .add_observer(on_carried_by_remove)
            .add_systems(
                Update,
                (
                    sync_projected_unit_render_state
                        .in_set(ClientProjectionSet::SyncRender)
                        .after(navigation::animate_unit_paths)
                        .before(crate::visuals::animation::animate_units),
                    sync_unit_visibility
                        .in_set(ClientProjectionSet::SyncRender)
                        .after(navigation::animate_unit_paths),
                    cycle_status_corners.after(sync_projected_unit_render_state),
                    align_unit_sprites.after(sync_projected_unit_render_state),
                )
                    .run_if(in_state(crate::core::AppState::InGame)),
            )
            // After every write to a unit's pose, and in Update: Bevy makes
            // each sprite's material early in PostUpdate, and a sprite
            // changed after that draws a frame late.
            .add_systems(
                Update,
                draw_units_from_their_sheet
                    .after(sync_projected_unit_render_state)
                    .run_if(resource_exists::<SpentUnitAtlasResource>),
            );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projection::project_unit_render_state;
    use crate::visuals::UiAtlasResource;
    use awbrn_bevy::world::{
        Ammo, CaptureProgress, FriendlyFactions, Fuel, GraphicalHp, ViewerVisibility,
    };
    use awbrn_types::{GraphicalMovement, PlayerFaction};

    fn unit_render_test_app() -> App {
        let mut app = App::new();
        let mut images = Assets::<Image>::default();
        let mut layouts = Assets::<TextureAtlasLayout>::default();
        app.insert_resource(UnitAtlasResource {
            texture: images.add(Image::default()),
            layout: layouts.add(TextureAtlasLayout::new_empty(UVec2::ONE)),
        });
        app.insert_resource(SpentUnitAtlasResource {
            texture: images.add(Image::default()),
            layout: layouts.add(TextureAtlasLayout::new_empty(UVec2::ONE)),
        });
        app.insert_resource(images);
        let layout = layouts.add(crate::visuals::ui_atlas_layout());
        app.insert_resource(layouts);
        app.insert_resource(UiAtlasResource {
            texture: Handle::default(),
            layout,
        });
        app.init_resource::<ViewerVisibility>();
        app.init_resource::<FriendlyFactions>();
        app.init_resource::<ReducedMotion>();
        app.insert_resource(Time::<()>::default());
        app.add_observer(handle_unit_spawn).add_systems(
            Update,
            (
                project_unit_render_state,
                sync_projected_unit_render_state.before(crate::visuals::animation::animate_units),
                sync_unit_visibility,
                cycle_status_corners,
            )
                .chain(),
        );
        app.add_systems(
            Update,
            draw_units_from_their_sheet.after(sync_projected_unit_render_state),
        );
        app
    }

    /// The sheet the unit is drawn from, as (spent, cell).
    fn drawn_from(app: &App, unit: Entity) -> (bool, usize) {
        let sprite = app.world().entity(unit).get::<Sprite>().unwrap();
        let spent = app.world().resource::<SpentUnitAtlasResource>();
        let atlas = sprite.texture_atlas.as_ref().unwrap();
        let on_spent = sprite.image == spent.texture;
        assert_eq!(on_spent, atlas.layout == spent.layout);
        (on_spent, atlas.index)
    }

    /// Move the board clock to `second` and draw that frame.
    fn update_at_second(app: &mut App, second: u64) {
        let target = std::time::Duration::from_secs(second);
        let elapsed = app.world().resource::<Time>().elapsed();
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(target - elapsed);
        app.update();
    }

    fn overlay<T: Component>(app: &App, unit: Entity) -> Option<Entity> {
        let children = app.world().get::<Children>(unit)?;
        children
            .iter()
            .find(|&child| app.world().entity(child).contains::<T>())
    }

    fn status_corner(app: &App, unit: Entity) -> Option<Entity> {
        overlay::<StatusCorner>(app, unit)
    }

    fn health_digit(app: &App, unit: Entity) -> Option<Entity> {
        overlay::<HealthDigit>(app, unit)
    }

    /// The mark the unit's corner shows now, or `None` for blank.
    fn shown_mark(app: &App, unit: Entity) -> Option<&'static str> {
        let corner = status_corner(app, unit)?;
        if app.world().get::<Visibility>(corner) == Some(&Visibility::Hidden) {
            return None;
        }
        Some(overlay_frame(app, corner))
    }

    fn corner_children(app: &mut App, unit: Entity) -> usize {
        let mut query = app
            .world_mut()
            .query_filtered::<&ChildOf, With<StatusCorner>>();
        query
            .iter(app.world())
            .filter(|parent| parent.parent() == unit)
            .count()
    }

    fn spawn_marked_unit(app: &mut App, unit: awbrn_types::Unit, marks: impl Bundle) -> Entity {
        app.world_mut()
            .spawn((
                Unit(unit),
                Faction(PlayerFaction::OrangeStar),
                UnitActive,
                marks,
            ))
            .id()
    }

    fn spawn_test_unit(app: &mut App, faction: PlayerFaction, active: bool) -> Entity {
        let entity = app
            .world_mut()
            .spawn((Unit(awbrn_types::Unit::Infantry), Faction(faction)))
            .id();

        if active {
            app.world_mut().entity_mut(entity).insert(UnitActive);
        }

        entity
    }

    const fn frame_rect(x: u32, y: u32, width: u32, height: u32) -> URect {
        URect {
            min: UVec2::new(x, y),
            max: UVec2::new(x + width, y + height),
        }
    }

    /// Frames as `ui_atlas.json` places them, written out so the atlas lookup
    /// isn't its own oracle.
    const FRAMES: [(&str, URect); 9] = [
        ("Healthv2/1.png", frame_rect(132, 232, 8, 7)),
        ("Healthv2/5.png", frame_rect(223, 54, 8, 7)),
        ("Healthv2/9.png", frame_rect(135, 54, 8, 7)),
        ("Healthv2/Question.png", frame_rect(145, 54, 8, 7)),
        ("Capturing.png", frame_rect(218, 122, 8, 8)),
        ("HasCargo.png", frame_rect(231, 1, 8, 8)),
        ("Dive.png", frame_rect(228, 122, 8, 8)),
        ("LowFuel.png", frame_rect(233, 54, 7, 8)),
        ("LowAmmo.png", frame_rect(155, 54, 7, 8)),
    ];

    /// The frame an overlay draws, found through the atlas layout.
    fn overlay_frame(app: &App, overlay_entity: Entity) -> &'static str {
        let atlas = app
            .world()
            .get::<Sprite>(overlay_entity)
            .unwrap()
            .texture_atlas
            .as_ref()
            .unwrap();
        let layouts = app.world().resource::<Assets<TextureAtlasLayout>>();
        let rect = layouts.get(&atlas.layout).unwrap().textures[atlas.index];
        FRAMES
            .into_iter()
            .find_map(|(name, frame)| (frame == rect).then_some(name))
            .unwrap_or_else(|| panic!("no expected frame at {rect:?}"))
    }

    #[test]
    fn flipped_movement_and_idle_frames_keep_the_same_tile_alignment() {
        use crate::core::coords::position_to_world_translation;
        use crate::modes::replay::presentation::ReplayAdvanceLock;
        use awbrn_bevy::world::GameMap;
        use awbrn_map::Pos;
        use std::time::Duration;

        for (from, to) in [
            (Pos::new(0, 0), Pos::new(1, 0)),
            (Pos::new(1, 0), Pos::new(0, 0)),
        ] {
            let mut app = App::new();
            let mut map = GameMap::default();
            map.set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(2, 1),
                awbrn_types::GraphicalTerrain::Plain,
            ));
            let size = VisualFootprint {
                width: 23.0,
                height: 24.0,
                z_index: 2,
            };
            let start = position_to_world_translation(&size, from, &map);
            let end = position_to_world_translation(&size, to, &map);
            app.insert_resource(map)
                .insert_resource(Time::<()>::default())
                .init_resource::<ReplayAdvanceLock>()
                .init_resource::<ViewerVisibility>()
                .add_systems(
                    Update,
                    (navigation::animate_unit_paths, align_unit_sprites).chain(),
                );
            let entity = app
                .world_mut()
                .spawn((
                    Unit(awbrn_types::Unit::Infantry),
                    Faction(PlayerFaction::GreenEarth),
                    Sprite::default(),
                    Anchor::default(),
                    size,
                    Transform::from_translation(start),
                    Visibility::Inherited,
                    UnitPathAnimation::new(vec![from, to]).unwrap(),
                ))
                .id();

            let mut walking_frames = 0;
            loop {
                app.world_mut()
                    .resource_mut::<Time>()
                    .advance_by(Duration::from_millis(10));
                app.update();
                let unit = app.world().entity(entity);
                let sprite = unit.get::<Sprite>().unwrap();
                let walking = unit.contains::<UnitPathAnimation>();
                if walking {
                    walking_frames += 1;
                    assert_eq!(sprite.flip_x, to.x < from.x, "frame {walking_frames}");
                } else {
                    assert!(!sprite.flip_x, "the idle pose faces right");
                }
                let anchor = unit.get::<Anchor>().unwrap();
                let translation = unit.get::<Transform>().unwrap().translation;
                // A 16-pixel frame has 7 pixels of padding on its left.
                // The padding moves to the right when the frame is flipped.
                let padding = if sprite.flip_x {
                    0.0
                } else {
                    size.width - TILE_SIZE
                };
                let frame_left = translation.x - size.width / 2.0 - anchor.x * size.width + padding;
                let tile_left = translation.x + (size.width - TILE_SIZE) / 2.0 - TILE_SIZE / 2.0;
                assert!((frame_left - tile_left).abs() < 1e-5);
                assert!(translation.x >= start.x.min(end.x));
                assert!(translation.x <= start.x.max(end.x));
                if !walking {
                    assert_eq!(translation, end);
                    break;
                }
                assert!(walking_frames < 100, "the walk never ends");
            }
            assert!(walking_frames > 1);
        }
    }

    #[test]
    fn active_unit_spawn_inserts_idle_animation() {
        let mut app = unit_render_test_app();
        let entity = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);

        app.update();

        let expected = get_unit_animation_frames(
            GraphicalMovement::Idle,
            awbrn_types::Unit::Infantry,
            PlayerFaction::GreenEarth,
        );
        let sprite = app.world().entity(entity).get::<Sprite>().unwrap();
        let animation = app.world().entity(entity).get::<Animation>().unwrap();

        assert_eq!(sprite.color, Color::WHITE);
        assert_eq!(
            sprite.texture_atlas.as_ref().unwrap().index,
            expected.start_index() as usize
        );
        assert_eq!(animation.start_index, expected.start_index());
        assert_eq!(animation.frame_durations, expected.raw());
        assert_eq!(animation.current_frame, 0);
    }

    /// Transition sync rewrites `Unit` on every action.
    ///
    /// The spawn observer must not treat that as a new unit: it would restart
    /// the idle animation and hide a unit whose projected state has not
    /// changed, which leaves every unit but the ones that acted invisible.
    #[test]
    fn rewriting_unit_keeps_the_sprite_and_the_visibility() {
        let mut app = unit_render_test_app();
        let entity = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);

        app.update();
        let frame = 3;
        app.world_mut()
            .entity_mut(entity)
            .get_mut::<Animation>()
            .unwrap()
            .current_frame = frame;

        app.world_mut()
            .entity_mut(entity)
            .insert(Unit(awbrn_types::Unit::Infantry));
        app.update();

        assert_eq!(
            app.world().entity(entity).get::<Visibility>(),
            Some(&Visibility::Inherited),
            "a rewritten unit stays visible"
        );
        assert_eq!(
            app.world()
                .entity(entity)
                .get::<Animation>()
                .unwrap()
                .current_frame,
            frame,
            "a rewritten unit keeps its idle animation"
        );
    }

    #[test]
    fn inactive_unit_spawn_is_drawn_spent_and_unanimated() {
        let mut app = unit_render_test_app();
        let entity = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, false);

        app.update();

        let expected = spent_unit_index(awbrn_types::Unit::Infantry, PlayerFaction::GreenEarth);
        let sprite = app.world().entity(entity).get::<Sprite>().unwrap();

        assert_eq!(sprite.color, Color::WHITE, "the sheet shades it");
        assert!(app.world().entity(entity).contains::<DrawnSpent>());
        assert_eq!(drawn_from(&app, entity), (true, usize::from(expected)));
        assert!(app.world().entity(entity).get::<Animation>().is_none());
    }

    /// A spent unit is drawn in the army the viewer chose to show its player
    /// in, as it is while it can act.
    #[test]
    fn a_spent_unit_takes_its_display_faction() {
        use crate::features::player_display::PlayerDisplayFactionOverrides;
        use crate::features::player_roster::{PlayerRosterConfig, PlayerRosterPlayer};
        use awvm::semantic::PlayerId;

        let mut app = unit_render_test_app();
        app.insert_resource(PlayerRosterConfig {
            match_id: 1,
            map_id: 1,
            funds_per_property: 1000,
            players: vec![PlayerRosterPlayer {
                player_id: PlayerId::from("1"),
                user_id: None,
                turn_order: 1,
                team: None,
                eliminated: false,
                faction: PlayerFaction::GreenEarth,
                faction_code: "ge".to_string(),
                faction_name: "Green Earth".to_string(),
                co_key: None,
                co_name: None,
                tag_co_key: None,
                tag_co_name: None,
            }],
        });
        let mut overrides = PlayerDisplayFactionOverrides::default();
        overrides.set(PlayerId::from("1"), Some(PlayerFaction::BlueMoon));
        app.insert_resource(overrides);
        let entity = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, false);
        app.update();

        let shown = |faction| usize::from(spent_unit_index(awbrn_types::Unit::Infantry, faction));
        assert_eq!(
            drawn_from(&app, entity),
            (true, shown(PlayerFaction::BlueMoon))
        );

        app.insert_resource(PlayerDisplayFactionOverrides::default());
        app.update();
        assert_eq!(
            drawn_from(&app, entity),
            (true, shown(PlayerFaction::GreenEarth))
        );
    }

    #[test]
    fn a_unit_that_can_act_again_goes_back_to_the_unit_sheet() {
        let mut app = unit_render_test_app();
        let entity = spawn_test_unit(&mut app, PlayerFaction::OrangeStar, false);
        app.update();
        assert!(drawn_from(&app, entity).0);

        app.world_mut().entity_mut(entity).insert(UnitActive);
        app.update();

        let idle = get_unit_animation_frames(
            GraphicalMovement::Idle,
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
        );
        assert!(!app.world().entity(entity).contains::<DrawnSpent>());
        assert_eq!(
            drawn_from(&app, entity),
            (false, usize::from(idle.start_index()))
        );
        assert!(app.world().entity(entity).get::<Animation>().is_some());
    }

    #[test]
    fn reinserting_unit_active_refreshes_idle_animation() {
        let mut app = unit_render_test_app();
        let entity = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);

        app.update();

        {
            let mut entity_mut = app.world_mut().entity_mut(entity);
            let mut animation = entity_mut.get_mut::<Animation>().unwrap();
            animation.start_index = 999;
            animation.current_frame = 3;
        };

        app.world_mut().entity_mut(entity).insert(UnitActive);
        app.update();

        let expected = get_unit_animation_frames(
            GraphicalMovement::Idle,
            awbrn_types::Unit::Infantry,
            PlayerFaction::GreenEarth,
        );
        let animation = app.world().entity(entity).get::<Animation>().unwrap();

        assert_eq!(animation.start_index, expected.start_index());
        assert_eq!(animation.frame_durations, expected.raw());
        assert_eq!(animation.current_frame, 0);
    }

    #[test]
    fn faction_change_updates_active_and_inactive_idle_state() {
        let mut app = unit_render_test_app();
        let active_entity = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);
        let inactive_entity = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, false);

        app.update();

        app.world_mut()
            .entity_mut(active_entity)
            .insert(Faction(PlayerFaction::BlueMoon));
        app.world_mut()
            .entity_mut(inactive_entity)
            .insert(Faction(PlayerFaction::BlueMoon));
        app.update();

        let expected = get_unit_animation_frames(
            GraphicalMovement::Idle,
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
        );

        let active_sprite = app.world().entity(active_entity).get::<Sprite>().unwrap();
        let active_animation = app
            .world()
            .entity(active_entity)
            .get::<Animation>()
            .unwrap();
        assert_eq!(
            active_sprite.texture_atlas.as_ref().unwrap().index,
            expected.start_index() as usize
        );
        assert_eq!(active_animation.start_index, expected.start_index());
        assert_eq!(active_sprite.color, Color::WHITE);

        let spent = spent_unit_index(awbrn_types::Unit::Infantry, PlayerFaction::BlueMoon);
        assert_eq!(
            drawn_from(&app, inactive_entity),
            (true, usize::from(spent))
        );
        assert!(
            app.world()
                .entity(inactive_entity)
                .get::<Animation>()
                .is_none()
        );
    }

    #[test]
    fn health_overlay_updates_in_place_when_hp_changes() {
        let mut app = unit_render_test_app();
        let unit = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);
        app.update();

        app.world_mut()
            .entity_mut(unit)
            .insert(GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(90)));
        app.update();
        let initial_overlay = health_digit(&app, unit).unwrap();
        assert_eq!(overlay_frame(&app, initial_overlay), "Healthv2/9.png");

        app.world_mut()
            .entity_mut(unit)
            .insert(GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(10)));
        app.update();
        let updated_overlay = health_digit(&app, unit).unwrap();

        assert_eq!(initial_overlay, updated_overlay);
        assert_eq!(overlay_frame(&app, updated_overlay), "Healthv2/1.png");
    }

    #[test]
    fn health_overlay_override_replaces_the_shown_hp_until_removed() {
        let mut app = unit_render_test_app();
        let entity = spawn_test_unit(&mut app, PlayerFaction::OrangeStar, true);
        app.world_mut()
            .entity_mut(entity)
            .insert(GraphicalHp::from(awbrn_types::ExactHp::new(100)));
        app.update();
        assert!(health_digit(&app, entity).is_none());

        app.world_mut()
            .entity_mut(entity)
            .insert(HealthOverlayOverride(GraphicalHp::from(
                awbrn_types::ExactHp::new(1),
            )));
        app.update();
        let health = health_digit(&app, entity).unwrap();
        assert_eq!(overlay_frame(&app, health), "Healthv2/1.png");

        app.world_mut()
            .entity_mut(entity)
            .remove::<HealthOverlayOverride>();
        app.update();
        assert!(health_digit(&app, entity).is_none());
    }

    #[test]
    fn a_unit_under_a_landing_stays_hidden_until_uncovered() {
        let mut app = unit_render_test_app();
        let unit = spawn_test_unit(&mut app, PlayerFaction::OrangeStar, true);
        let visibility = |app: &App| *app.world().get::<Visibility>(unit).unwrap();
        app.update();
        assert_eq!(visibility(&app), Visibility::Inherited);

        app.world_mut().entity_mut(unit).insert(UnderLanding);
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);

        // A new projection under the landing does not show it.
        app.world_mut()
            .entity_mut(unit)
            .insert(GraphicalHp::from(awbrn_types::ExactHp::new(50)));
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);

        app.world_mut().entity_mut(unit).remove::<UnderLanding>();
        app.update();
        assert_eq!(visibility(&app), Visibility::Inherited);
    }

    #[test]
    fn health_overlay_is_removed_at_full_health() {
        let mut app = unit_render_test_app();
        let unit = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);
        app.update();

        app.world_mut()
            .entity_mut(unit)
            .insert(GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(90)));
        app.update();
        assert!(health_digit(&app, unit).is_some());

        app.world_mut().entity_mut(unit).insert(GraphicalHp::from(
            awvm::semantic::ObservedUnitHp::Exact(100),
        ));
        app.update();
        assert!(health_digit(&app, unit).is_none());
    }

    #[test]
    fn hidden_hp_uses_the_question_mark_overlay() {
        let mut app = unit_render_test_app();
        let unit = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);
        app.world_mut().entity_mut(unit).insert(GraphicalHp::Hidden);
        app.update();

        let overlay = health_digit(&app, unit).unwrap();
        assert_eq!(overlay_frame(&app, overlay), "Healthv2/Question.png");
    }

    #[test]
    fn health_and_status_corner_overlays_can_coexist() {
        let mut app = unit_render_test_app();
        let unit = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);
        app.update();

        app.world_mut()
            .entity_mut(unit)
            .insert(GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(50)));
        app.world_mut()
            .entity_mut(unit)
            .insert(CaptureProgress::new(10).unwrap());
        app.update();

        let health = health_digit(&app, unit).unwrap();
        let corner = status_corner(&app, unit).unwrap();

        assert_ne!(health, corner);
        assert_eq!(overlay_frame(&app, health), "Healthv2/5.png");
        assert_eq!(shown_mark(&app, unit), Some("Capturing.png"));
    }

    #[test]
    fn health_and_status_corner_overlays_are_tracked_when_spawned_together() {
        let mut app = unit_render_test_app();
        let unit = spawn_marked_unit(
            &mut app,
            awbrn_types::Unit::Infantry,
            (
                GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(50)),
                CaptureProgress::new(10).unwrap(),
            ),
        );

        app.update();

        let health = health_digit(&app, unit).unwrap();
        assert_eq!(overlay_frame(&app, health), "Healthv2/5.png");
        assert_eq!(shown_mark(&app, unit), Some("Capturing.png"));
    }

    /// The digit and the corner overlap by half a world unit, so they need
    /// an order of their own: the digit on top, through every mark the corner
    /// cycles to.
    #[test]
    fn the_health_digit_is_drawn_over_the_status_corner() {
        let mut app = unit_render_test_app();
        let unit = spawn_marked_unit(
            &mut app,
            awbrn_types::Unit::Mech,
            (
                GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(50)),
                CaptureProgress::new(10).unwrap(),
                Fuel(10),
            ),
        );
        for second in 0..3 {
            update_at_second(&mut app, second);
            let z = |entity| app.world().get::<Transform>(entity).unwrap().translation.z;
            let health = health_digit(&app, unit).unwrap();
            let corner = status_corner(&app, unit).unwrap();
            assert!(z(health) > z(corner), "second {second}");
        }
    }

    #[test]
    fn cargo_mark_tracks_has_cargo_relationship() {
        let mut app = unit_render_test_app();
        let transport = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);
        let cargo = spawn_test_unit(&mut app, PlayerFaction::GreenEarth, true);
        app.update();

        app.world_mut()
            .entity_mut(cargo)
            .insert(CarriedBy(transport));
        app.update();
        assert_eq!(shown_mark(&app, transport), Some("HasCargo.png"));

        app.world_mut().entity_mut(cargo).remove::<CarriedBy>();
        app.update();
        assert!(status_corner(&app, transport).is_none());
    }

    #[test]
    fn boarding_and_unloading_hide_the_unit() {
        let mut app = App::new();
        app.add_observer(on_carried_by_insert)
            .add_observer(on_carried_by_remove);
        let transport = app.world_mut().spawn_empty().id();
        let cargo = app
            .world_mut()
            .spawn((CarriedBy(transport), Visibility::Inherited))
            .id();
        assert_eq!(app.world().get(cargo), Some(&Visibility::Hidden));

        let mut unit = app.world_mut().entity_mut(cargo);
        unit.insert(Visibility::Inherited);
        unit.remove::<CarriedBy>();
        assert_eq!(app.world().get(cargo), Some(&Visibility::Hidden));

        // A carried unit can be despawned, which a queued insert would trip on.
        app.world_mut()
            .entity_mut(cargo)
            .insert(CarriedBy(transport));
        app.world_mut().despawn(cargo);
        app.update();
    }

    /// Every mark shares the bottom-left corner, so they take turns in one
    /// child instead of drawing over each other, in the order capturing,
    /// cargo, dive, low fuel, low ammo.
    #[test]
    fn status_corner_steps_through_every_mark_in_one_child() {
        let mut app = unit_render_test_app();
        let mech = spawn_marked_unit(
            &mut app,
            awbrn_types::Unit::Mech,
            (CaptureProgress::new(10).unwrap(), Fuel(10), Ammo(0)),
        );

        let shown: Vec<_> = (0..4)
            .map(|second| {
                update_at_second(&mut app, second);
                shown_mark(&app, mech)
            })
            .collect();
        assert_eq!(
            shown,
            [
                Some("Capturing.png"),
                Some("LowFuel.png"),
                Some("LowAmmo.png"),
                Some("Capturing.png"),
            ]
        );
        assert_eq!(corner_children(&mut app, mech), 1);
    }

    /// The board blinks in unison: a unit marked later joins the clock where
    /// it stands rather than starting its own.
    #[test]
    fn status_corners_share_one_board_clock() {
        let mut app = unit_render_test_app();
        let first = spawn_marked_unit(
            &mut app,
            awbrn_types::Unit::Mech,
            (CaptureProgress::new(10).unwrap(), Fuel(10)),
        );
        update_at_second(&mut app, 0);
        update_at_second(&mut app, 1);

        let second = spawn_marked_unit(
            &mut app,
            awbrn_types::Unit::Infantry,
            (CaptureProgress::new(10).unwrap(), Fuel(10)),
        );
        app.update();
        assert_eq!(shown_mark(&app, first), Some("LowFuel.png"));
        assert_eq!(shown_mark(&app, second), Some("LowFuel.png"));

        update_at_second(&mut app, 2);
        assert_eq!(shown_mark(&app, first), Some("Capturing.png"));
        assert_eq!(shown_mark(&app, second), Some("Capturing.png"));
    }

    #[test]
    fn a_lone_warning_flashes_and_holds_steady_under_reduced_motion() {
        let mut app = unit_render_test_app();
        let unit = spawn_marked_unit(&mut app, awbrn_types::Unit::Infantry, Fuel(10));

        update_at_second(&mut app, 0);
        assert_eq!(shown_mark(&app, unit), Some("LowFuel.png"));
        update_at_second(&mut app, 1);
        let corner = status_corner(&app, unit).unwrap();
        assert_eq!(
            app.world().get::<Visibility>(corner),
            Some(&Visibility::Hidden),
            "a lone warning blinks"
        );
        update_at_second(&mut app, 2);
        assert_eq!(shown_mark(&app, unit), Some("LowFuel.png"));

        app.insert_resource(ReducedMotion(true));
        update_at_second(&mut app, 3);
        assert_eq!(
            shown_mark(&app, unit),
            Some("LowFuel.png"),
            "reduced motion holds a lone warning steady"
        );
    }

    #[test]
    fn a_lone_persistent_mark_holds_still() {
        let mut app = unit_render_test_app();
        let unit = spawn_marked_unit(
            &mut app,
            awbrn_types::Unit::Infantry,
            CaptureProgress::new(10).unwrap(),
        );

        for second in 0..3 {
            update_at_second(&mut app, second);
            assert_eq!(shown_mark(&app, unit), Some("Capturing.png"));
        }
    }

    /// Reduced motion keeps the one-second swap between several marks, since
    /// a cut from one frame to the next is not motion.
    #[test]
    fn reduced_motion_keeps_the_swap_between_marks() {
        let mut app = unit_render_test_app();
        app.insert_resource(ReducedMotion(true));
        let unit = spawn_marked_unit(
            &mut app,
            awbrn_types::Unit::Mech,
            (CaptureProgress::new(10).unwrap(), Ammo(0)),
        );

        update_at_second(&mut app, 0);
        assert_eq!(shown_mark(&app, unit), Some("Capturing.png"));
        update_at_second(&mut app, 1);
        assert_eq!(shown_mark(&app, unit), Some("LowAmmo.png"));
    }
}
