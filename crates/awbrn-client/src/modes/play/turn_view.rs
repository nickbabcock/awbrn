//! Where the camera looks as a match opens and as the player's turn begins:
//! at their own army.
//!
//! A board larger than its canvas opens on its middle, and on a phone that is
//! often a stretch of sea with none of the player's units in it. A player
//! should start a turn looking at what they can move, not hunting for it.

use crate::core::coords::tile_center_world_position;
use crate::core::view::{ViewTransform, Viewport};
use crate::features::camera::{BoardHome, CameraCommand, CameraSteering, frame_army};
use crate::loading::ReloadedLiveMatch;
use crate::modes::replay::presentation::ReplayAdvanceLock;
use awbrn_bevy::MapPosition;
use awbrn_bevy::replay::{ReplayPlayerRegistry, ReplayState, ReplayViewpoint};
use awbrn_bevy::world::{CarriedBy, Faction, GameMap, Unit, UnitActive};
use awbrn_types::{GraphicalTerrain, PlayerFaction, Property};
use awvm::event::PublicEventKind;
use awvm::semantic::{ObservedEvent, ObservedTransition, PlayerId};
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

/// What the camera has framed of the match so far.
#[derive(Resource, Debug, Default)]
pub(crate) struct TurnView {
    /// The board has opened on the player's army.
    opened: bool,
    /// The player's turn has begun and waits to be framed.
    pending: Pending,
    /// Whose turn the live match was last seen on. The board's own position
    /// may be an earlier one, under review.
    live_turn: Option<PlayerId>,
}

/// A turn waiting to be framed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum Pending {
    #[default]
    None,
    /// The transition that begins it has been sent to the board this frame,
    /// and is not on it yet.
    Sent,
    /// The transition is on the board, and the turn is framed once it and
    /// any moves before it have finished playing out.
    Arrived,
}

impl TurnView {
    /// Frame the army once the transition that began the player's turn has
    /// played out.
    pub(crate) fn turn_began(&mut self) {
        self.pending = Pending::Sent;
    }

    /// The viewer has gone to read an earlier moment: a turn still waiting
    /// to be framed would be framed on that board, or on the one left as the
    /// viewer comes back before the live board is put back on. A turn that
    /// arrives while they read is not framed either.
    pub(crate) fn review_began(&mut self) {
        self.pending = Pending::None;
    }

    /// The player's turn has begun and has not been framed yet.
    pub(crate) fn is_pending(&self) -> bool {
        self.pending != Pending::None
    }

    /// The live match has been seen on `player`'s turn.
    pub(crate) fn saw_live_turn(&mut self, player: &PlayerId) {
        self.live_turn = Some(player.clone());
    }
}

/// Let go of the board's turn as the board is let go of. When the same
/// match is loaded again, whose turn the live match was on and a turn not yet
/// framed go with it, to be framed on the board that comes back.
pub(crate) fn hand_turn_to_reload(
    mut turn_view: ResMut<TurnView>,
    reloaded: Option<ResMut<ReloadedLiveMatch>>,
) {
    if let Some(mut reloaded) = reloaded {
        reloaded.turn_pending |= turn_view.is_pending();
        if let Some(turn) = turn_view.live_turn.take() {
            reloaded.turn_before = Some(turn);
        }
    }
    *turn_view = TurnView::default();
}

/// Whether `transition` is the one that begins its viewer's turn.
///
/// The turn is read off the live match as it is played, not off the board's
/// position: a board brought back from reviewing an earlier moment changes
/// whose turn it shows without any turn beginning.
pub(crate) fn begins_viewers_turn(transition: &ObservedTransition) -> bool {
    transition.post.recipient.as_ref() == Some(&transition.post.turn.active_player)
        && transition.events.iter().any(|event| {
            matches!(
                event,
                ObservedEvent::PublicEvent {
                    kind: PublicEventKind::TurnSelected
                }
            )
        })
}

/// A unit and whether it belongs to the viewer, can act, and is aboard.
type ArmyQueryItem<'a> = (
    &'a Faction,
    &'a MapPosition,
    Has<UnitActive>,
    Has<CarriedBy>,
);

/// Whose eyes the board is seen through, and whose turn it is.
#[derive(SystemParam)]
pub(crate) struct ArmyViewpoint<'w> {
    viewpoint: Option<Res<'w, ReplayViewpoint>>,
    replay_state: Option<Res<'w, ReplayState>>,
    registry: Option<Res<'w, ReplayPlayerRegistry>>,
}

/// The board and how much of it the view shows.
#[derive(SystemParam)]
pub(crate) struct BoardSight<'w> {
    game_map: Res<'w, GameMap>,
    viewport: Res<'w, Viewport>,
    view: Res<'w, ViewTransform>,
}

/// Frame the player's army when the board opens, and again when their turn
/// begins.
///
/// A board loaded again, as after a reconnect, is not opened at all: the
/// view stays exactly where the player had it. A turn of theirs that began
/// while it was away is framed as it would have been.
///
/// The opening is the board's [`BoardHome`], which the camera frames at once
/// and again at the scale the page opens it at. A new turn slides there,
/// after the last of the other side's moves has played, unless the player
/// has hold of the camera at that moment: then the view is theirs and stays.
/// A turn that is over by then, run out while the moves played, is not
/// framed at all.
#[allow(clippy::too_many_arguments)]
pub(crate) fn frame_army_on_turn(
    mut turn_view: ResMut<TurnView>,
    seen: ArmyViewpoint,
    sight: BoardSight,
    lock: Res<ReplayAdvanceLock>,
    steering: CameraSteering,
    units: Query<ArmyQueryItem<'static>, With<Unit>>,
    mut home: ResMut<BoardHome>,
    reloaded: Option<Res<ReloadedLiveMatch>>,
    mut world_commands: Commands,
    mut commands: MessageWriter<CameraCommand>,
) {
    let BoardSight {
        game_map,
        viewport,
        view,
    } = sight;
    let (Some(viewpoint), Some(replay_state), Some(registry)) =
        (seen.viewpoint, seen.replay_state, seen.registry)
    else {
        return;
    };
    let ReplayViewpoint::Player(me) = viewpoint.as_ref() else {
        return;
    };
    // The board is in place once the first position names whose turn it is.
    let Some(turn) = replay_state.active_player_id.as_ref() else {
        return;
    };
    let Some(army) = registry.faction_for_player(me) else {
        return;
    };

    let opening = !turn_view.opened;
    if !opening {
        match turn_view.pending {
            Pending::None => return,
            Pending::Sent => {
                turn_view.pending = Pending::Arrived;
                return;
            }
            Pending::Arrived if lock.is_active() => return,
            Pending::Arrived => {}
        }
    }
    turn_view.opened = true;
    turn_view.pending = Pending::None;
    if opening {
        turn_view.saw_live_turn(turn);
    }
    if !opening && (turn != me || steering.is_steering()) {
        return;
    }

    let places = army_places(
        army,
        turn == me,
        units
            .iter()
            .map(|(faction, position, active, carried)| (faction.0, position.0, active, carried)),
        &game_map,
    );
    let anchor = army_base(army, &game_map);
    if opening {
        if let Some(reloaded) = reloaded {
            world_commands.remove_resource::<ReloadedLiveMatch>();
            home.settle();
            // The player's turn that began while the board was away, or
            // before it went and was not framed yet, is framed as any turn
            // that begins.
            let changed_hands = (reloaded.turn_before.as_ref()).is_some_and(|before| before != me);
            if turn == me && (changed_hands || reloaded.turn_pending) {
                turn_view.pending = Pending::Arrived;
            }
            return;
        }
        if !places.is_empty() {
            home.open_on(places, anchor);
        }
        return;
    }
    if let Some(center) = frame_army(&places, anchor, &game_map, &viewport, view.scale) {
        commands.write(CameraCommand::Frame { center, ease: true });
    }
}

/// Where the army of `army` is, in world units: on its turn, its units that
/// can still act; off it, all of its units; and its headquarters when it has
/// none. Units aboard another are where their transport is, so they are left
/// out.
fn army_places(
    army: PlayerFaction,
    its_turn: bool,
    units: impl Iterator<Item = (PlayerFaction, awbrn_map::Pos, bool, bool)>,
    game_map: &GameMap,
) -> Vec<Vec2> {
    let places: Vec<Vec2> = units
        .filter(|(faction, _, active, carried)| {
            *faction == army && !*carried && (*active || !its_turn)
        })
        .map(|(_, position, ..)| tile_center_world_position(position, game_map).to_vec2())
        .collect();
    if !places.is_empty() {
        return places;
    }
    game_map
        .iter()
        .filter(|(_, terrain)| {
            matches!(terrain, GraphicalTerrain::Property(Property::HQ(owner)) if *owner == army)
        })
        .map(|(position, _)| tile_center_world_position(position, game_map).to_vec2())
        .collect()
}

/// Where the army of `army` is based, in world units: its headquarters, or
/// without one its first factory.
fn army_base(army: PlayerFaction, game_map: &GameMap) -> Option<Vec2> {
    let owned = |wanted: fn(&Property) -> bool| {
        game_map
            .iter()
            .find_map(|(position, terrain)| match terrain {
                GraphicalTerrain::Property(property)
                    if wanted(&property)
                        && property.faction() == awbrn_types::Faction::Player(army) =>
                {
                    Some(tile_center_world_position(position, game_map).to_vec2())
                }
                _ => None,
            })
    };
    owned(|property| matches!(property, Property::HQ(_)))
        .or_else(|| owned(|property| matches!(property, Property::Base(_))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::coords::TILE_SIZE;
    use crate::features::camera::{CameraDrag, frame_places};
    use awbrn_map::{AwbrnMap, Pos};

    const TILE: f32 = TILE_SIZE;

    #[test]
    fn an_army_that_fits_is_framed_whole() {
        let units = [Vec2::new(0.0, 0.0), Vec2::new(4.0 * TILE, -2.0 * TILE)];
        let view = Vec2::new(10.0 * TILE, 8.0 * TILE);

        assert_eq!(
            frame_places(&units, None, view),
            Some(Vec2::new(2.0 * TILE, -TILE))
        );
    }

    #[test]
    fn an_army_too_wide_for_the_view_is_framed_where_most_of_it_stands() {
        // Three units together in the west, one far east.
        let units = [
            Vec2::new(0.0, 0.0),
            Vec2::new(2.0 * TILE, 0.0),
            Vec2::new(TILE, 2.0 * TILE),
            Vec2::new(30.0 * TILE, 0.0),
        ];
        let view = Vec2::new(10.0 * TILE, 8.0 * TILE);

        assert_eq!(
            frame_places(&units, None, view),
            Some(Vec2::new(TILE, TILE))
        );
    }

    #[test]
    fn groups_as_large_are_settled_toward_the_armys_base() {
        // A lone unit in each corner, none of which a view takes in with
        // another.
        let units = [
            Vec2::new(0.0, 0.0),
            Vec2::new(30.0 * TILE, 0.0),
            Vec2::new(0.0, -30.0 * TILE),
            Vec2::new(30.0 * TILE, -30.0 * TILE),
        ];
        let view = Vec2::new(10.0 * TILE, 8.0 * TILE);
        let base = Vec2::new(28.0 * TILE, -27.0 * TILE);

        assert_eq!(frame_places(&units, Some(base), view), Some(units[3]));
        assert_eq!(frame_places(&units, None, view), Some(units[0]));
    }

    #[test]
    fn an_army_is_based_at_its_headquarters_or_else_its_first_factory() {
        let board = |headquarters: Option<Pos>| {
            let mut map =
                AwbrnMap::new(awbrn_map::Dimensions::new(10, 10), GraphicalTerrain::Plain);
            let base = |faction| GraphicalTerrain::Property(Property::Base(faction));
            let ours = awbrn_types::Faction::Player(PlayerFaction::OrangeStar);
            map.set_terrain(Pos::new(1, 1), base(awbrn_types::Faction::Neutral));
            map.set_terrain(
                Pos::new(6, 2),
                base(awbrn_types::Faction::Player(PlayerFaction::BlueMoon)),
            );
            map.set_terrain(Pos::new(3, 4), base(ours));
            map.set_terrain(Pos::new(7, 7), base(ours));
            if let Some(at) = headquarters {
                map.set_terrain(
                    at,
                    GraphicalTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)),
                );
            }
            let mut game_map = GameMap::default();
            game_map.set(map);
            game_map
        };
        let at = |x, y, game_map: &GameMap| {
            Some(tile_center_world_position(Pos::new(x, y), game_map).to_vec2())
        };

        let factories = board(None);
        assert_eq!(
            army_base(PlayerFaction::OrangeStar, &factories),
            at(3, 4, &factories)
        );
        assert_eq!(army_base(PlayerFaction::YellowComet, &factories), None);
        let headquarters = board(Some(Pos::new(8, 8)));
        assert_eq!(
            army_base(PlayerFaction::OrangeStar, &headquarters),
            at(8, 8, &headquarters)
        );
    }

    #[test]
    fn no_army_is_no_focus() {
        assert_eq!(frame_places(&[], None, Vec2::splat(100.0)), None);
    }

    fn turn_app() -> App {
        let mut game_map = GameMap::default();
        let mut map = AwbrnMap::new(awbrn_map::Dimensions::new(30, 30), GraphicalTerrain::Plain);
        map.set_terrain(
            Pos::new(25, 25),
            GraphicalTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)),
        );
        // A teammate's headquarters, which is not the player's.
        map.set_terrain(
            Pos::new(5, 25),
            GraphicalTerrain::Property(Property::HQ(PlayerFaction::BlueMoon)),
        );
        game_map.set(map);
        let mut registry = ReplayPlayerRegistry::default();
        registry.add_player(PlayerId::from("me"), PlayerFaction::OrangeStar, 0);
        registry.add_player(PlayerId::from("mate"), PlayerFaction::BlueMoon, 0);
        let mut app = App::new();
        app.insert_resource(game_map)
            .insert_resource(Viewport::from_physical(320, 240, 1.0))
            .insert_resource(ViewTransform {
                center: Vec2::ZERO,
                scale: 2.0,
            })
            .insert_resource(registry)
            .insert_resource(ReplayViewpoint::Player(PlayerId::from("me")))
            .insert_resource(ReplayState {
                active_player_id: Some(PlayerId::from("rival")),
                ..ReplayState::default()
            })
            .init_resource::<ReplayAdvanceLock>()
            .init_resource::<CameraDrag>()
            .init_resource::<crate::features::camera::ZoomGesture>()
            .init_resource::<BoardHome>()
            .init_resource::<TurnView>()
            .add_message::<CameraCommand>()
            .add_systems(Update, frame_army_on_turn);
        app
    }

    fn sent(app: &mut App) -> Vec<CameraCommand> {
        app.world_mut()
            .resource_mut::<Messages<CameraCommand>>()
            .drain()
            .collect()
    }

    fn spawn(app: &mut App, faction: PlayerFaction, at: Pos, active: bool) {
        let mut unit = app.world_mut().spawn((
            Unit(awbrn_types::Unit::Infantry),
            Faction(faction),
            MapPosition(at),
        ));
        if active {
            unit.insert(UnitActive);
        }
    }

    fn center(app: &App, at: Pos) -> Vec2 {
        tile_center_world_position(at, app.world().resource::<GameMap>()).to_vec2()
    }

    /// Where the view rests on the unit at `at`: on it, as near as the map's
    /// edge lets it.
    fn rest_on(app: &App, at: Pos) -> Vec2 {
        crate::features::camera::focus_within_map(
            center(app, at),
            app.world().resource::<GameMap>(),
            app.world().resource::<Viewport>(),
            app.world().resource::<ViewTransform>().scale,
        )
    }

    fn begin_turn(app: &mut App) {
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("me"));
        app.world_mut().resource_mut::<TurnView>().turn_began();
        // The frame the transition is sent in, it is not on the board yet.
        app.update();
        assert_eq!(sent(app), []);
    }

    #[test]
    fn the_board_opens_on_the_army_and_frames_it_again_when_the_turn_comes() {
        let mut app = turn_app();
        // Off the player's turn, all of their units count, whatever is left
        // of their last turn; a teammate's do not.
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), false);
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(4, 3), true);
        spawn(&mut app, PlayerFaction::BlueMoon, Pos::new(12, 10), true);
        app.update();
        // The opening is the camera's to frame, at whatever scale it opens at.
        assert_eq!(sent(&mut app), []);
        assert_eq!(
            app.world().resource::<BoardHome>().places(),
            Some(&[center(&app, Pos::new(2, 3)), center(&app, Pos::new(4, 3))][..])
        );
        app.update();
        assert_eq!(sent(&mut app), []);

        // A change of whose turn the board shows is not a turn beginning.
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("me"));
        app.update();
        assert_eq!(sent(&mut app), []);

        // On the player's turn, only the units that can act count.
        begin_turn(&mut app);
        app.update();
        assert_eq!(
            sent(&mut app),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(4, 3)),
                ease: true
            }]
        );
    }

    #[test]
    fn an_army_with_nothing_to_move_is_framed_at_its_headquarters() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), false);
        app.update();
        sent(&mut app);

        begin_turn(&mut app);
        app.update();
        assert_eq!(
            sent(&mut app),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(25, 25)),
                ease: true
            }]
        );
    }

    #[test]
    fn a_board_loaded_again_keeps_the_view_the_player_had() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.insert_resource(ReloadedLiveMatch {
            turn_before: Some(PlayerId::from("rival")),
            turn_pending: false,
        });
        app.update();

        assert_eq!(sent(&mut app), []);
        assert_eq!(app.world().resource::<BoardHome>().places(), None);
        assert!(!app.world().contains_resource::<ReloadedLiveMatch>());
        // Nor does the page's opening move it, should one come.
        let mut settled = BoardHome::default();
        settled.settle();
        assert_eq!(*app.world().resource::<BoardHome>(), settled);

        // The turn that begins next is framed as ever.
        begin_turn(&mut app);
        app.update();
        assert_eq!(
            sent(&mut app),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(2, 3)),
                ease: true
            }]
        );
    }

    #[test]
    fn a_turn_that_began_while_the_board_was_away_is_framed_when_it_comes_back() {
        let reload = |turn_before: &str, turn_pending: bool| {
            let mut app = turn_app();
            spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
            app.world_mut()
                .resource_mut::<ReplayState>()
                .active_player_id = Some(PlayerId::from("me"));
            app.insert_resource(ReloadedLiveMatch {
                turn_before: Some(PlayerId::from(turn_before)),
                turn_pending,
            });
            app.update();
            assert_eq!(sent(&mut app), []);
            app.update();
            sent(&mut app)
        };
        let framed = [CameraCommand::Frame {
            center: rest_on(&turn_app(), Pos::new(2, 3)),
            ease: true,
        }];
        // The rival's turn when it went, the player's when it came back.
        assert_eq!(reload("rival", false), framed);
        // The player's turn had begun and was waiting to be framed.
        assert_eq!(reload("me", true), framed);
        // The player's turn, framed already, before and after.
        assert_eq!(reload("me", false), []);
    }

    /// The board let go of and loaded again, as after a reconnect: the
    /// play mode's own hand-over, then the reloaded board showing `turn`.
    /// What the camera is asked once the reloaded board settles.
    fn reload_onto(app: &mut App, turn: &str) -> Vec<CameraCommand> {
        app.init_resource::<ReloadedLiveMatch>();
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from(turn));
        app.update();
        assert_eq!(sent(app), []);
        app.update();
        sent(app)
    }

    #[test]
    fn a_reload_frames_a_turn_by_the_live_match_not_the_reviewed_board() {
        let army = |app: &App| {
            [CameraCommand::Frame {
                center: rest_on(app, Pos::new(2, 3)),
                ease: true,
            }]
        };
        // The player's turn, framed; they review the rival's turn before it,
        // and the board drops and comes back on the same turn of theirs.
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("me"));
        app.update();
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("rival"));
        assert_eq!(reload_onto(&mut app, "me"), []);

        // The rival's turn, live; the player reviews a turn of their own,
        // and the turn passes to them while the board is away.
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.update();
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("me"));
        assert_eq!(reload_onto(&mut app, "me"), army(&app));
    }

    #[test]
    fn a_turn_waiting_to_be_framed_survives_two_reloads_in_a_row() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.update();
        // The player's turn begins, and the board drops before it is framed.
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("me"));
        app.world_mut()
            .resource_mut::<TurnView>()
            .saw_live_turn(&PlayerId::from("me"));
        app.world_mut().resource_mut::<TurnView>().turn_began();
        app.init_resource::<ReloadedLiveMatch>();
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();
        // It drops again before the first reload has opened.
        assert_eq!(
            reload_onto(&mut app, "me"),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(2, 3)),
                ease: true,
            }]
        );
    }

    #[test]
    fn a_turn_over_before_its_moves_finish_playing_is_not_framed() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.update();

        // The turn begins, and is over by the time it would be framed.
        begin_turn(&mut app);
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("rival"));
        app.update();
        assert_eq!(sent(&mut app), []);
        app.update();
        assert_eq!(sent(&mut app), []);
    }

    #[test]
    fn a_turn_that_comes_while_the_player_steers_leaves_the_view_alone() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.update();
        sent(&mut app);

        app.insert_resource(CameraDrag::held());
        begin_turn(&mut app);
        app.update();
        assert_eq!(sent(&mut app), []);
        // Nor is it framed once the player lets go.
        app.insert_resource(CameraDrag::default());
        app.update();
        assert_eq!(sent(&mut app), []);
    }

    /// A turn not yet framed when the viewer goes to read an earlier moment
    /// is not framed on the board they read, nor on the one they come back to.
    #[test]
    fn a_turn_waiting_when_review_begins_is_not_framed() {
        use crate::modes::play::review::{
            BoardReview, BoardReviewEntered, handle_board_review_entered,
        };
        use bevy::ecs::system::RunSystemOnce;

        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.update();
        sent(&mut app);

        begin_turn(&mut app);
        app.init_resource::<BoardReview>()
            .add_message::<BoardReviewEntered>();
        app.world_mut().write_message(BoardReviewEntered);
        app.world_mut()
            .run_system_once(handle_board_review_entered)
            .unwrap();
        // The board now shows an earlier moment, the unit where it stood then.
        let units: Vec<Entity> = app
            .world_mut()
            .query_filtered::<Entity, With<MapPosition>>()
            .iter(app.world())
            .collect();
        for unit in units {
            app.world_mut()
                .entity_mut(unit)
                .insert(MapPosition(Pos::new(20, 20)));
        }
        app.update();
        app.update();
        assert_eq!(sent(&mut app), []);
    }
}
