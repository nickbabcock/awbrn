//! Playing a turn without a pointer.
//!
//! The board already answers one question at a time — which unit, which tile,
//! which order — and the keyboard answers the same three. Nothing here decides
//! what is legal or what an order costs: a key names a tile, and the tile goes
//! through the same [`handle_tap`] a press goes through.
//!
//! The scheme:
//!
//! | Key | What it does |
//! | --- | --- |
//! | Arrows, WASD, numpad | Move the cursor one tile |
//! | Shift + the above | Draw the route by hand, tile by tile |
//! | Backspace | Take back the last hand-drawn tile |
//! | `E` / `Q` | Next / previous unit that can still act, then the bases; next / previous drop tile while cargo's are lit |
//! | Enter, Space | Answer the tile under the cursor |
//! | Ctrl + Enter | Ask to end the turn |
//! | Escape | Step back one stage |
//!
//! A base the cycle stops on takes the cursor and nothing else: the build order
//! is a page element that takes the keyboard when it opens, so opening it on the
//! way past would end the walk. Enter opens it, the same key that answers every
//! other tile.
//!
//! Ending a turn is the one move that cannot be taken back, so no key here
//! ends one. The chord asks, and the page puts the question — with what is
//! still in hand named in it — before anything is sent.
//!
//! Escape and Backspace are read where the state they act on lives, in
//! [`super::clear_selection_on_escape`] and
//! [`super::update_proposed_move_path`]. The order
//! menu is a page element and keeps its own keyboard, so a menu that is open
//! holds the cursor and none of this runs.

use super::pointer::{TileAnswer, handle_tap};
use super::production::{BuildableSites, close_production_options};
use super::{
    BoardAnswers, PlaySelectionState, PlayUiPhase, PlayUnitSelectionParams, PointerPolicy,
    ProductionOptionsParams, clear_selection_state, selectable_unit_at, unit_is_selectable,
};
use crate::core::coords::{TILE_SIZE, tile_center_world_position};
use crate::core::view::Viewport;
use crate::features::camera::{CameraHeading, FocusBoardOn};
use crate::features::event_bus::{EndTurnRequested, EventSink};
use crate::features::input::{BoardProjection, KeyboardCursor};
use awbrn_bevy::world::GameMap;
use awbrn_map::Pos;
use bevy::ecs::system::SystemParam;
use bevy::input::{ButtonState, keyboard::KeyboardInput};
use bevy::prelude::*;

/// How close to the edge of the view the cursor may come before the board
/// slides to keep up, in tiles.
///
/// The board follows rather than scrolls: a cursor walked off the edge is a
/// cursor the player cannot see, and a board that re-centers on every step is
/// one they cannot read.
const CURSOR_KEEP_IN_VIEW_TILES: f32 = 2.0;

/// What a key asks the board to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeyIntent {
    /// Move the cursor by this many tiles right and down.
    Step(i16, i16),
    /// The next unit that can still act, or the one before it.
    Cycle(Cycle),
    /// Answer the tile the cursor is on.
    Confirm,
    /// Ask the page whether the turn should end.
    EndTurn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cycle {
    Next,
    Previous,
}

/// Which of the board's keys this is, if it is one of them.
///
/// Shift is a modifier the route drawing already owns, so it changes nothing
/// here. Tab is not the board's: the page keeps Tab and Shift+Tab to move into
/// and out of the board, so `E` and `Q` cycle instead.
///
/// Control is only read on Enter, and it makes the one key that answers a tile
/// into the one that asks about the turn. A chord, rather than a letter beside
/// the movement keys, because it is the only question here worth a two-handed
/// press.
fn key_intent(key: KeyCode, control: bool) -> Option<KeyIntent> {
    Some(match key {
        KeyCode::Enter | KeyCode::NumpadEnter if control => KeyIntent::EndTurn,
        KeyCode::ArrowUp | KeyCode::KeyW | KeyCode::Numpad8 => KeyIntent::Step(0, -1),
        KeyCode::ArrowDown | KeyCode::KeyS | KeyCode::Numpad2 => KeyIntent::Step(0, 1),
        KeyCode::ArrowLeft | KeyCode::KeyA | KeyCode::Numpad4 => KeyIntent::Step(-1, 0),
        KeyCode::ArrowRight | KeyCode::KeyD | KeyCode::Numpad6 => KeyIntent::Step(1, 0),
        KeyCode::KeyE => KeyIntent::Cycle(Cycle::Next),
        KeyCode::KeyQ => KeyIntent::Cycle(Cycle::Previous),
        KeyCode::Enter | KeyCode::NumpadEnter | KeyCode::Space => KeyIntent::Confirm,
        _ => return None,
    })
}

/// Whether the board holds this tile at all.
fn on_board(tile: Pos, game_map: &GameMap) -> bool {
    tile.x < game_map.width() && tile.y < game_map.height()
}

/// Where the cursor is, for a player who has not moved it yet.
///
/// The keyboard takes over from wherever the board was already pointing: the
/// mouse cursor, then the unit in hand, then the middle of the board. Starting
/// at the origin instead would send the first arrow key to a corner.
fn steering_tile(
    cursor: &KeyboardCursor,
    projection: &BoardProjection<'_>,
    selection: &PlaySelectionState<'_>,
    game_map: &GameMap,
) -> Option<Pos> {
    cursor
        .0
        .or_else(|| projection.pointer_tile())
        .or_else(|| selection.selected.0.map(|selected| selected.origin))
        .or_else(|| {
            (game_map.width() > 0 && game_map.height() > 0)
                .then(|| Pos::new(game_map.width() / 2, game_map.height() / 2))
        })
        .filter(|tile| on_board(*tile, game_map))
}

/// The tile a walk is ordered by.
fn reading_order(position: &Pos) -> (u8, u8) {
    (position.y, position.x)
}

/// Everything this player may still act on: every unit first, in reading order,
/// and then every base, in reading order.
///
/// Building is the last thing a turn does — what the funds are best spent on is
/// what the rest of the board turned out to need — so the bases come after the
/// units rather than interleaved with them.
///
/// The number of units is returned with the list: it is the boundary between
/// the two halves, and the walk needs to know which side it landed on.
fn actionable_positions(
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    sites: &[Pos],
) -> (Vec<Pos>, usize) {
    let mut positions: Vec<Pos> = unit_selection
        .units
        .iter()
        .filter(|(_, faction, _, _, is_active, is_carried, has_cargo)| {
            unit_is_selectable(
                **faction,
                *is_active,
                *is_carried,
                *has_cargo,
                &unit_selection.friendly_factions,
            )
        })
        .map(|(_, _, map_position, _, _, _, _)| map_position.position())
        .collect();
    positions.sort_unstable_by_key(reading_order);
    positions.dedup();
    let unit_count = positions.len();
    positions.extend_from_slice(sites);
    (positions, unit_count)
}

/// Walk the units from where the cursor stands, and bring the cursor to the
/// first one that has an order to give.
///
/// A unit that can neither move, unload, nor be deleted is one the cycle would
/// stop on and answer nothing for, which is why the walk asks the rules rather
/// than trusting the cheap test that ordered the list.
fn cycle_units(
    direction: Cycle,
    cursor: &mut KeyboardCursor,
    sites: &BuildableSites,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    production_options: &ProductionOptionsParams<'_>,
    selection: &mut PlaySelectionState<'_>,
    from: Option<Pos>,
) {
    let (positions, unit_count) = actionable_positions(unit_selection, &sites.tiles);
    if positions.is_empty() {
        return;
    }

    let count = positions.len();
    // A walk already under way carries on from the stop it is standing on. A
    // base holds the cursor and nothing else, so the cursor is the only record
    // that the walk was ever there; a cursor resting anywhere else means the
    // walk starts at the end it is walking from.
    let standing_at = from.and_then(|tile| positions.iter().position(|stop| *stop == tile));
    let first = match (standing_at, direction) {
        (Some(index), Cycle::Next) => (index + 1) % count,
        (Some(index), Cycle::Previous) => (index + count - 1) % count,
        (None, Cycle::Next) => 0,
        (None, Cycle::Previous) => count - 1,
    };

    for offset in 0..count {
        let index = match direction {
            Cycle::Next => (first + offset) % count,
            Cycle::Previous => (first + count - offset) % count,
        };
        let position = positions[index];
        if index < unit_count {
            if let Some(selectable) = selectable_unit_at(position, unit_selection) {
                // The walk brings the cursor to the unit and no further, as
                // the next-unit button does in AW: Enter picks it up, as a
                // click does, and Enter on it again opens its orders. A walk
                // that picked units up would leave Enter on the unit nothing
                // to do but open the orders, a stage past what was asked.
                close_production_options(production_options.sink.as_deref());
                clear_selection_state(selection);
                cursor.0 = Some(selectable.origin);
                return;
            }
            continue;
        }
        // The unit in hand goes: with a base under the cursor, Enter must read
        // as opening the build order, not as sending that unit there.
        close_production_options(production_options.sink.as_deref());
        clear_selection_state(selection);
        cursor.0 = Some(position);
        return;
    }
}

/// The modifier keys, as they stood when a key was pressed.
///
/// The keys of a frame arrive together, and the board's held keys show how
/// they stood after the last of them. A quick Ctrl+Enter, released before the
/// frame ran, was read as a plain Enter. Each key is read with the modifiers
/// as they stood at its own press instead, played forward through the frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Modifiers([bool; MODIFIER_KEYS.len()]);

const MODIFIER_KEYS: [KeyCode; 2] = [KeyCode::ControlLeft, KeyCode::ControlRight];

impl Modifiers {
    /// How the modifiers stood before the first of `events`: as held now,
    /// with what the frame did to each undone.
    fn before(events: &[&KeyboardInput], keys: &ButtonInput<KeyCode>) -> Self {
        Self(MODIFIER_KEYS.map(|key| {
            match events.iter().find(|event| event.key_code == key) {
                // A fresh press finds it up, a release or a repeat down.
                Some(first) => first.state == ButtonState::Released || first.repeat,
                None => keys.pressed(key),
            }
        }))
    }

    fn apply(&mut self, event: &KeyboardInput) {
        if let Some(index) = MODIFIER_KEYS.iter().position(|key| *key == event.key_code) {
            self.0[index] = event.state == ButtonState::Pressed;
        }
    }

    fn control(self) -> bool {
        self.0[0] || self.0[1]
    }
}

/// Everything a key needs to name a tile: where the cursors are, and what the
/// units on the board would answer.
#[derive(SystemParam)]
pub(crate) struct KeyboardBoard<'w, 's> {
    projection: BoardProjection<'w>,
    cursor: ResMut<'w, KeyboardCursor>,
    sites: Res<'w, BuildableSites>,
    end_turn: Option<Res<'w, EventSink<EndTurnRequested>>>,
    unit_selection: PlayUnitSelectionParams<'w, 's>,
    production_options: ProductionOptionsParams<'w>,
}

/// Read the board's keys and act on them.
pub(crate) fn handle_play_keyboard(
    mut keyboard: MessageReader<KeyboardInput>,
    keys: Res<ButtonInput<KeyCode>>,
    mut board: KeyboardBoard<'_, '_>,
    mut policy: PointerPolicy<'_>,
    mut answers: BoardAnswers<'_>,
    mut selection: PlaySelectionState<'_>,
) {
    let KeyboardBoard {
        projection,
        cursor,
        sites,
        end_turn,
        unit_selection,
        production_options,
    } = &mut board;
    let events: Vec<&KeyboardInput> = keyboard.read().collect();
    let mut modifiers = Modifiers::before(&events, &keys);

    for event in events {
        modifiers.apply(event);
        if event.state != ButtonState::Pressed {
            continue;
        }
        let Some(intent) = key_intent(event.key_code, modifiers.control()) else {
            continue;
        };
        // A held key walks the cursor, because that is one answer being
        // adjusted. It never gives an order twice.
        if event.repeat && !matches!(intent, KeyIntent::Step(..)) {
            continue;
        }

        let standing_on = steering_tile(cursor, projection, &selection, &unit_selection.game_map);

        match intent {
            KeyIntent::Step(dx, dy) => {
                let Some(standing_on) = standing_on else {
                    continue;
                };
                let next = standing_on
                    .offset(dx, dy)
                    .filter(|tile| on_board(*tile, &unit_selection.game_map))
                    .unwrap_or(standing_on);
                cursor.set_if_neq(KeyboardCursor(Some(next)));
            }
            KeyIntent::Cycle(direction) if !selection.drop.tiles.is_empty() => {
                // While cargo is being put down, the walk is over where it may
                // land, and the aim follows the cursor.
                let tiles = &selection.drop.tiles;
                let count = tiles.len();
                let at = cursor
                    .0
                    .and_then(|tile| tiles.iter().position(|stop| *stop == tile));
                let next = match (at, direction) {
                    (Some(index), Cycle::Next) => (index + 1) % count,
                    (Some(index), Cycle::Previous) => (index + count - 1) % count,
                    (None, Cycle::Next) => 0,
                    (None, Cycle::Previous) => count - 1,
                };
                cursor.set_if_neq(KeyboardCursor(Some(tiles[next])));
            }
            KeyIntent::Cycle(direction) => {
                // The walk continues from the unit in hand, or from the base
                // the last press of this key left the cursor on. A cursor
                // resting anywhere else means the first stop on the board.
                let from = selection
                    .selected
                    .0
                    .map(|selected| selected.origin)
                    .or(cursor.0);
                cycle_units(
                    direction,
                    cursor,
                    sites,
                    unit_selection,
                    production_options,
                    &mut selection,
                    from,
                );
            }
            KeyIntent::EndTurn => {
                if let Some(sink) = end_turn.as_deref() {
                    sink.emit(EndTurnRequested {});
                }
            }
            KeyIntent::Confirm => {
                // An aim held by a press or from the list is what Enter
                // answers, wherever the pointer went since.
                let held = (selection.pending_destination.0.as_ref())
                    .and_then(|pending| pending.attack_intent)
                    .filter(|_| {
                        cursor.0.is_none() && *selection.phase == PlayUiPhase::DestinationSelected
                    });
                let Some(standing_on) = held.or(standing_on) else {
                    continue;
                };
                cursor.0 = Some(standing_on);
                handle_tap(
                    TileAnswer {
                        tile: standing_on,
                        world: None,
                        coarse: false,
                        lets_go: false,
                    },
                    projection,
                    &mut answers,
                    &mut policy,
                    unit_selection,
                    production_options,
                    &mut selection,
                );
            }
        }
    }
}

/// Keep the tile the keyboard is on inside the view.
pub(crate) fn follow_keyboard_cursor(
    cursor: Res<KeyboardCursor>,
    game_map: Res<GameMap>,
    viewport: Res<Viewport>,
    heading: CameraHeading,
    mut focus: MessageWriter<FocusBoardOn>,
) {
    if !cursor.is_changed() {
        return;
    }
    let Some(tile) = cursor.0 else {
        return;
    };

    // Measured from where the camera is heading: a zoom key pressed with the
    // step starts its flight this frame, and the cursor must be in the view
    // that flight lands on.
    let view = heading.destination();
    let target = tile_center_world_position(tile, game_map.as_ref()).to_vec2();
    let half_view = viewport.size * 0.5 * view.world_units_per_pixel().max(f32::EPSILON);
    let margin = Vec2::splat(TILE_SIZE * CURSOR_KEEP_IN_VIEW_TILES);
    let comfortable = (half_view - margin).max(Vec2::ZERO);

    let offset = (target - view.center).abs();
    if offset.x > comfortable.x || offset.y > comfortable.y {
        focus.write(FocusBoardOn { world: target });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::view::ViewTransform;
    use crate::features::event_bus::{
        DestinationRefused, Dismissal, MoveCommandRequested, PostMoveAction,
        ProductionOptionsChanged, RefusalReason, UnitActionsChanged, UnloadCommandRequested,
    };
    use crate::modes::play::test_support::*;
    use crate::modes::play::{
        DropTargets, PendingMoveDestination, ProposedMovePath, SelectedUnit, UnitActionChosen,
        UnitActionDismissed,
    };
    use awbrn_bevy::world::{BoardIndex, FriendlyFactions, UnitActive};
    use awbrn_map::Dimensions;
    use awbrn_map::Tile;
    use awbrn_types::PlayerFaction;
    use awvm::semantic::{AwbwVisibility, PlayerId, State, observe};
    use bevy::ecs::system::RunSystemOnce;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    /// The walk offers every unit before it offers the first base.
    ///
    /// Money is best spent on what the rest of the turn turned out to need, so
    /// a cycle that mixed the two would ask for the purchase halfway through
    /// the information that decides it.
    #[test]
    fn every_unit_comes_before_the_first_base() {
        let mut world = World::new();
        world.insert_resource(BoardIndex::new(Dimensions::new(4, 4)));
        world.init_resource::<GameMap>();
        let mut friendly = FriendlyFactions::default();
        friendly.0.insert(PlayerFaction::OrangeStar);
        world.insert_resource(friendly);
        for position in [Pos::new(3, 3), Pos::new(1, 0)] {
            world.spawn((
                awbrn_bevy::MapPosition::from(position),
                awbrn_bevy::world::Unit(awbrn_types::Unit::Infantry),
                awbrn_bevy::world::Faction(PlayerFaction::OrangeStar),
                UnitActive,
            ));
        }

        let sites = vec![Pos::new(0, 0), Pos::new(2, 1)];
        let (positions, unit_count) = world
            .run_system_once_with(
                |In(sites): In<Vec<Pos>>, unit_selection: PlayUnitSelectionParams<'_, '_>| {
                    actionable_positions(&unit_selection, &sites)
                },
                sites,
            )
            .unwrap();

        assert_eq!(unit_count, 2);
        assert_eq!(
            positions,
            vec![
                Pos::new(1, 0),
                Pos::new(3, 3),
                Pos::new(0, 0),
                Pos::new(2, 1),
            ],
            "units in reading order, then bases in reading order"
        );
    }

    #[test]
    fn the_view_follows_a_keyboard_cursor_only_near_its_edge() {
        let mut app = App::new();
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            Dimensions::new(20, 20),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        // The view reaches 100 by 75 world units from tile (10, 10) at
        // (8, -16), and the cursor keeps 32 of them clear.
        app.insert_resource(game_map)
            .insert_resource(Viewport::from_physical(400, 300, 1.0))
            .insert_resource(ViewTransform {
                center: Vec2::new(8.0, -16.0),
                scale: 2.0,
            })
            .add_message::<FocusBoardOn>()
            .add_systems(Update, follow_keyboard_cursor);
        let mut focus_for = |x, y| -> Vec<Vec2> {
            app.insert_resource(KeyboardCursor(Some(Pos::new(x, y))));
            app.update();
            app.world_mut()
                .resource_mut::<Messages<FocusBoardOn>>()
                .drain()
                .map(|focus| focus.world)
                .collect()
        };

        assert_eq!(focus_for(10, 10), []);
        assert_eq!(focus_for(14, 10), []);
        assert_eq!(focus_for(15, 10), [Vec2::new(88.0, -16.0)]);
        assert_eq!(focus_for(10, 12), []);
        assert_eq!(focus_for(10, 13), [Vec2::new(8.0, -64.0)]);
    }

    /// A key pressed with a zoom steps from the tile the zoom left under the
    /// mouse, and the view follows it in the same frame.
    #[test]
    fn a_key_with_a_zoom_steps_from_the_zoomed_board_and_is_followed() {
        use bevy::input::keyboard::{Key, NativeKey};

        let mut app = camera_board();
        // Over (10, 13) at 3x, and over (10, 14) once zoomed out to 2x.
        app.insert_resource(ViewTransform {
            center: Vec2::new(8.0, -16.0),
            scale: 3.0,
        });
        app.insert_resource(crate::core::view::PointerPosition(Some(Vec2::new(
            200.0, 266.0,
        ))));
        sync_test_observation(&mut app);
        app.world_mut().write_message(KeyboardInput {
            key_code: KeyCode::ArrowRight,
            logical_key: Key::Unidentified(NativeKey::Unidentified),
            state: ButtonState::Pressed,
            text: None,
            repeat: false,
            window: Entity::PLACEHOLDER,
        });
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::Minus);
        app.update();

        assert_eq!(keyboard_cursor(&app), Some(Pos::new(11, 14)));
        // Toward (11, 14) at (24, -80), close enough to the edge to follow.
        let view = *app.world().resource::<ViewTransform>();
        assert_eq!(view.scale, 2.0);
        assert!(
            view.center.abs_diff_eq(Vec2::new(24.0, -80.0), 1e-4),
            "{view:?}"
        );
    }

    /// A key pressed with a zoom that eases in is followed into the view the
    /// zoom lands on, not the one it leaves.
    #[test]
    fn a_key_with_an_eased_zoom_is_followed_into_the_view_it_lands_on() {
        use bevy::input::keyboard::{Key, NativeKey};

        let mut app = camera_board();
        app.insert_resource(crate::features::ReducedMotion(false));
        let view = ViewTransform {
            center: Vec2::new(8.0, -16.0),
            scale: 1.0,
        };
        app.insert_resource(view);
        let viewport = *app.world().resource::<Viewport>();
        let over = |tile| {
            let world = tile_center_world_position(tile, app.world().resource::<GameMap>());
            view.world_to_viewport(&viewport, world.to_vec2())
        };
        let pointer = over(Pos::new(18, 10));
        app.insert_resource(crate::core::view::PointerPosition(Some(pointer)));
        sync_test_observation(&mut app);
        app.world_mut().write_message(KeyboardInput {
            key_code: KeyCode::ArrowRight,
            logical_key: Key::Unidentified(NativeKey::Unidentified),
            state: ButtonState::Pressed,
            text: None,
            repeat: false,
            window: Entity::PLACEHOLDER,
        });
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::Equal);
        app.update();
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .clear();
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_secs(1));
        app.update();

        let tile = Pos::new(19, 10);
        assert_eq!(keyboard_cursor(&app), Some(tile));
        let landed = *app.world().resource::<ViewTransform>();
        assert_eq!(landed.scale, 2.0);
        let target = tile_center_world_position(tile, app.world().resource::<GameMap>()).to_vec2();
        let half_view = viewport.size * 0.5 / landed.scale;
        let offset = (target - landed.center).abs();
        assert!(
            offset.x < half_view.x && offset.y < half_view.y,
            "{landed:?} leaves {target} out"
        );
    }

    fn keyboard_cursor(app: &App) -> Option<Pos> {
        app.world()
            .resource::<crate::features::input::KeyboardCursor>()
            .0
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

    /// `E` brings the cursor to the next unit that can still act, and wraps.
    #[test]
    fn e_cycles_the_units_that_can_still_act() {
        let mut app = keyboard_board(6, 6);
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

        press_key(&mut app, KeyCode::KeyE);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(1, 1)));

        press_key(&mut app, KeyCode::KeyE);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(4, 3)));

        press_key(&mut app, KeyCode::KeyE);
        assert_eq!(
            keyboard_cursor(&app),
            Some(Pos::new(1, 1)),
            "the cycle wraps"
        );

        press_key(&mut app, KeyCode::KeyQ);
        assert_eq!(
            keyboard_cursor(&app),
            Some(Pos::new(4, 3)),
            "and walks backwards"
        );
    }

    /// The keyboard answers a unit as a click does: `E` brings the cursor to
    /// it, Enter picks it up with its range and a route to steer, and Enter
    /// again on its own tile opens its orders. No pointer is needed at any
    /// stage, and none of them is skipped.
    #[test]
    fn enter_picks_a_unit_up_and_enter_on_it_again_opens_its_orders() {
        let mut app = keyboard_board(6, 6);
        let unit = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        let menus = capture::<UnitActionsChanged>(&mut app);

        press_key(&mut app, KeyCode::KeyE);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(2, 2)));
        assert_eq!(
            app.world().resource::<SelectedUnit>().0,
            None,
            "the walk names the unit and picks nothing up"
        );
        assert_eq!(*app.world().resource::<PlayUiPhase>(), PlayUiPhase::Idle);

        press_key(&mut app, KeyCode::Enter);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0.map(|s| s.entity),
            Some(unit)
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected,
            "Enter picks the unit up, as a click does, and opens nothing"
        );
        assert!(
            menus
                .lock()
                .unwrap()
                .iter()
                .all(|event| event.menu.is_none()),
            "no orders yet"
        );

        // In hand, the arrows steer its route straight away.
        press_key(&mut app, KeyCode::ArrowRight);
        assert_eq!(
            app.world().resource::<ProposedMovePath>().path,
            vec![Pos::new(2, 2), Pos::new(3, 2)]
        );
        press_key(&mut app, KeyCode::ArrowLeft);

        press_key(&mut app, KeyCode::Enter);
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        assert_eq!(
            menus
                .lock()
                .unwrap()
                .last()
                .and_then(|event| event.menu.as_ref())
                .map(|menu| menu.destination),
            Some(Tile::new(2, 2)),
            "Enter on its own tile opens the orders where it stands"
        );
    }

    /// The walk is a change of subject: the unit in hand is put down and the
    /// cursor goes on to the next.
    #[test]
    fn e_with_a_unit_in_hand_puts_it_down_and_walks_on() {
        let mut app = keyboard_board(6, 6);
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
            Pos::new(4, 3),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_key(&mut app, KeyCode::KeyE);
        press_key(&mut app, KeyCode::Enter);
        press_key(&mut app, KeyCode::ArrowDown);
        press_key(&mut app, KeyCode::KeyE);

        assert_eq!(keyboard_cursor(&app), Some(Pos::new(4, 3)));
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);
        assert_eq!(*app.world().resource::<PlayUiPhase>(), PlayUiPhase::Idle);
    }

    /// The walk stops on a base that can still build, and Enter opens it.
    ///
    /// A turn is spent on production as much as on movement, so a cycle that
    /// only knew about units would walk the player past half of what they have
    /// left to do.
    #[test]
    fn e_stops_on_a_base_that_can_still_build() {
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

        press_key(&mut app, KeyCode::KeyE);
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
        assert_eq!(received.len(), 1);
    }

    /// A chord let go of before the frame ran is still a chord: Ctrl was down
    /// when Enter went down, though the held keys show it up by then.
    #[test]
    fn a_quick_ctrl_enter_is_still_the_chord() {
        use bevy::input::keyboard::{Key, NativeKey};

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
        sync_test_observation(&mut app);

        let key = |key_code, state| KeyboardInput {
            key_code,
            logical_key: Key::Unidentified(NativeKey::Unidentified),
            state,
            text: None,
            repeat: false,
            window: Entity::PLACEHOLDER,
        };
        for event in [
            key(KeyCode::ControlLeft, ButtonState::Pressed),
            key(KeyCode::Enter, ButtonState::Pressed),
            key(KeyCode::ControlLeft, ButtonState::Released),
            key(KeyCode::Enter, ButtonState::Released),
        ] {
            app.world_mut().write_message(event);
        }
        // How the held keys read once the frame's keys are in: nothing down.
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .release_all();
        app.update();

        assert_eq!(received.lock().unwrap().len(), 1);
        assert_eq!(
            app.world().resource::<SelectedUnit>().0,
            None,
            "not read as a plain Enter on the tile"
        );
    }

    #[test]
    fn modifiers_are_read_as_they_stood_at_each_press() {
        let mut keys = ButtonInput::<KeyCode>::default();
        keys.press(KeyCode::ControlLeft);
        let event = |key_code, state, repeat| KeyboardInput {
            key_code,
            logical_key: bevy::input::keyboard::Key::Unidentified(
                bevy::input::keyboard::NativeKey::Unidentified,
            ),
            state,
            text: None,
            repeat,
            window: Entity::PLACEHOLDER,
        };
        // The left Ctrl was down before the frame and let go in it; the right
        // one came down in it and is down still.
        let released = event(KeyCode::ControlLeft, ButtonState::Released, false);
        let pressed = event(KeyCode::ControlRight, ButtonState::Pressed, false);
        keys.release(KeyCode::ControlLeft);
        keys.press(KeyCode::ControlRight);
        let mut modifiers = Modifiers::before(&[&released, &pressed], &keys);
        assert!(modifiers.control(), "down before the frame");
        modifiers.apply(&released);
        assert!(!modifiers.control(), "let go");
        modifiers.apply(&pressed);
        assert!(modifiers.control(), "down again");
    }

    /// Tab and Shift+Tab are the page's, not the board's.
    #[test]
    fn tab_leaves_the_board_alone() {
        let mut app = keyboard_board(5, 5);
        spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_key(&mut app, KeyCode::Tab);
        assert_eq!(app.world().resource::<SelectedUnit>().0, None);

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

        press_key(&mut app, KeyCode::KeyE);
        press_key(&mut app, KeyCode::Enter);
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

    /// A tank two tiles from an infantry, on a board that takes orders.
    fn tank_and_target() -> (App, Pos, Arc<Mutex<Vec<MoveCommandRequested>>>) {
        let mut app = friendly_board(5, 1);
        app.init_resource::<crate::features::input::KeyboardCursor>();
        capture::<UnitActionsChanged>(&mut app);
        let sent = capture::<MoveCommandRequested>(&mut app);
        let target = Pos::new(3, 0);
        for (at, unit, faction) in [
            (
                Pos::new(1, 0),
                awbrn_types::Unit::Tank,
                PlayerFaction::OrangeStar,
            ),
            (target, awbrn_types::Unit::Infantry, PlayerFaction::BlueMoon),
        ] {
            spawn_unit(&mut app, at, unit, faction, true, Some(99));
        }
        click_tile(&mut app, Pos::new(1, 0));
        (app, target, sent)
    }

    fn fired_on(sent: &Arc<Mutex<Vec<MoveCommandRequested>>>) -> Vec<Pos> {
        let sent = sent.lock().unwrap();
        (sent.iter())
            .map(|order| match order.action {
                PostMoveAction::Attack { target } => Pos::from(target),
                ref other => panic!("an attack, not {other:?}"),
            })
            .collect()
    }

    /// The arrows aim, and Enter on the target they aimed at fires.
    #[test]
    fn enter_fires_on_the_target_the_arrows_aimed_at() {
        let (mut app, target, sent) = tank_and_target();
        app.world_mut().resource_mut::<KeyboardCursor>().0 = Some(Pos::new(2, 0));
        app.update();
        press_key(&mut app, KeyCode::ArrowRight);
        assert!(fired_on(&sent).is_empty(), "aiming fires nothing");
        press_key(&mut app, KeyCode::Enter);
        app.update();
        assert_eq!(fired_on(&sent), [target]);
    }

    /// A target named on the list is aimed at and held, and fired on when it
    /// is named to be.
    #[test]
    fn a_target_named_off_the_board_is_held_then_fired_on() {
        let (mut app, target, sent) = tank_and_target();
        let name = |app: &mut App, target, fires| {
            app.world_mut()
                .write_message(crate::modes::play::TargetNamed { target, fires });
            app.update();
            app.update();
        };
        name(&mut app, Pos::new(4, 0), true);
        assert!(fired_on(&sent).is_empty(), "no target stands there");
        name(&mut app, target, false);
        let pending = app.world().resource::<PendingMoveDestination>().0.clone();
        assert_eq!(pending.unwrap().attack_intent, Some(target));
        assert!(fired_on(&sent).is_empty());
        name(&mut app, target, true);
        assert_eq!(fired_on(&sent), [target]);
    }

    /// With the cursor left on the unit, Enter still answers the aim held.
    #[test]
    fn enter_fires_on_a_target_named_off_the_board() {
        let (mut app, target, sent) = tank_and_target();
        app.world_mut().resource_mut::<KeyboardCursor>().0 = Some(Pos::new(1, 0));
        app.world_mut()
            .write_message(crate::modes::play::TargetNamed {
                target,
                fires: false,
            });
        app.update();
        press_key(&mut app, KeyCode::Enter);
        app.update();
        assert_eq!(fired_on(&sent), [target]);
    }

    /// A tile pressed after a target is gone to, with its own orders and no
    /// attack left over.
    #[test]
    fn a_tile_pressed_after_a_target_lets_go_of_the_aim() {
        let (mut app, target, sent) = tank_and_target();
        let menus = capture::<UnitActionsChanged>(&mut app);
        app.world_mut()
            .write_message(crate::modes::play::TargetNamed {
                target,
                fires: false,
            });
        app.update();
        // Beside the target, where an aim left over would hide Wait.
        click_tile(&mut app, Pos::new(2, 0));
        app.update();
        let pending = app.world().resource::<PendingMoveDestination>().0.clone();
        let pending = pending.expect("a destination");
        assert_eq!(
            (pending.destination, pending.attack_intent),
            (Pos::new(2, 0), None)
        );
        let menus = menus.lock().unwrap();
        assert_eq!(
            menus.last().unwrap().menu.as_ref().unwrap().options.len(),
            2
        );
        assert!(fired_on(&sent).is_empty());
    }

    /// Enter past the unit's reach keeps it in hand and says why it will not
    /// go there: the keyboard lets go with Escape, and a cursor a step too
    /// far is no reason to drop the unit and walk back to it.
    #[test]
    fn enter_out_of_reach_keeps_the_unit_and_refuses_the_tile() {
        let mut app = keyboard_board(7, 7);
        let refused = capture::<DestinationRefused>(&mut app);
        let unit = spawn_unit(
            &mut app,
            Pos::new(1, 1),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );

        press_key(&mut app, KeyCode::KeyE);
        press_key(&mut app, KeyCode::Enter);
        for key in [KeyCode::ArrowRight; 4]
            .into_iter()
            .chain([KeyCode::ArrowDown; 4])
        {
            press_key(&mut app, key);
        }
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(5, 5)));
        press_key(&mut app, KeyCode::Enter);

        assert_eq!(
            app.world()
                .resource::<SelectedUnit>()
                .0
                .map(|selected| selected.entity),
            Some(unit),
            "still in hand"
        );
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected
        );
        assert_eq!(
            *refused.lock().unwrap(),
            [DestinationRefused {
                x: 5,
                y: 5,
                reason: RefusalReason::OutOfRange,
            }]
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

        press_key(&mut app, KeyCode::KeyE);
        press_key(&mut app, KeyCode::Enter);
        press_key(&mut app, KeyCode::Enter);
        let row = unload_row(&app);
        let menu = (menus.lock().unwrap().last())
            .and_then(|event| event.menu.clone())
            .unwrap();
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
        let menu = (menus.lock().unwrap().last())
            .and_then(|event| event.menu.clone())
            .unwrap();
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
                position: Tile::new(2, 1),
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

        press_key(&mut app, KeyCode::KeyE);
        press_key(&mut app, KeyCode::Enter);
        press_key(&mut app, KeyCode::ArrowRight);
        press_key_repeat(&mut app, KeyCode::ArrowRight, true);
        assert_eq!(keyboard_cursor(&app), Some(Pos::new(4, 2)));

        press_key_repeat(&mut app, KeyCode::Enter, true);
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::UnitSelected,
            "a repeat proposes nothing"
        );
        assert_eq!(app.world().resource::<PendingMoveDestination>().0, None);

        press_key(&mut app, KeyCode::Enter);
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        press_key_repeat(&mut app, KeyCode::Enter, true);
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected,
            "the repeat did not answer the menu's tile as well"
        );
    }
}
