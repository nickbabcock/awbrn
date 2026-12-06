//! Where the camera looks as a match opens and as the player's turn begins:
//! at their own army.
//!
//! A board larger than its canvas opens on its middle, and on a phone that is
//! often a stretch of sea with none of the player's units in it. A player
//! should start a turn looking at what they can move, not hunting for it.

use crate::core::coords::tile_center_world_position;
use crate::core::view::Viewport;
use crate::features::camera::{
    BoardHome, CameraCommand, CameraHeading, CameraSteering, CameraTaken, frame_army,
    shows_a_place_whole,
};
use crate::features::whole_map::WholeMap;
use crate::loading::{BoardLoading, PendingLiveTransitions, ReloadedLiveMatch};
use crate::modes::replay::beats::ReplayFollow;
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
    /// The day of that turn.
    live_day: Option<u64>,
    /// The player had taken the camera as their latest turn came to them,
    /// so that turn is not framed (see [`CameraTaken`]).
    taken_as_turn_came: bool,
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

    /// The live turn has passed to the player, who had taken the camera
    /// while the other side played when `taken`.
    pub(crate) fn turn_came(&mut self, taken: bool) {
        self.taken_as_turn_came = taken;
    }

    /// The live match has been seen on `player`'s turn.
    pub(crate) fn saw_live_turn(&mut self, player: &PlayerId) {
        self.live_turn = Some(player.clone());
    }

    /// The live match has been seen on `day`.
    pub(crate) fn saw_live_day(&mut self, day: u64) {
        self.live_day = Some(day);
    }

    /// The board has opened, as [`frame_army_on_turn`] opens it.
    #[cfg(test)]
    pub(super) fn open(&mut self) {
        self.opened = true;
    }

    #[cfg(test)]
    pub(super) fn has_opened(&self) -> bool {
        self.opened
    }

    /// Whose turn the live match was last seen on.
    pub(crate) fn live_turn(&self) -> Option<&PlayerId> {
        self.live_turn.as_ref()
    }
}

/// Let go of the board's turn as the board is let go of. When the same
/// match is loaded again, whose turn the live match was on, as the first board
/// let go of since this reload was asked for saw it, and a turn not yet framed
/// go with it, to be framed on the board that comes back.
pub(crate) fn hand_turn_to_reload(
    mut turn_view: ResMut<TurnView>,
    mut camera: ResMut<CameraTaken>,
    reloaded: Option<ResMut<ReloadedLiveMatch>>,
) {
    if let Some(mut reloaded) = reloaded {
        // A board that opened took its own mark and acted on it, so it hands
        // over only what it saw: the mark of a board sent again as it opened
        // may still hold what this one took. The stopped follow is handed
        // over beside this (see `forget_live_follow`).
        if turn_view.opened {
            *reloaded = ReloadedLiveMatch {
                for_board: reloaded.for_board,
                follow_stopped: reloaded.follow_stopped.take(),
                ..default()
            };
        }
        reloaded.turn_pending |= turn_view.is_pending();
        // A board that never opened, kept out of sight or under review, was
        // never the view the player had: the turn handed over by the board
        // before it is still the one they last saw. With none before it, its
        // own turn is still the nearest to it. A reload's mark is made when a
        // load that keeps the view begins, and kept by a further one before
        // the board opens.
        if turn_view.opened || reloaded.turn_before.is_none() {
            if let Some(turn) = turn_view.live_turn.take() {
                reloaded.turn_before = Some(turn);
            }
            if let Some(day) = turn_view.live_day.take() {
                reloaded.day_before = Some(day);
            }
        }
        // The player who had the camera has it on the board that comes back,
        // and a turn it was taken into is left alone there too.
        reloaded.camera_taken |= camera.is_taken();
        reloaded.taken_as_turn_came |= turn_view.taken_as_turn_came;
    }
    *turn_view = TurnView::default();
    *camera = CameraTaken::default();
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

/// The board and how much of it the view shows, and is going to.
#[derive(SystemParam)]
pub(crate) struct BoardSight<'w> {
    game_map: Res<'w, GameMap>,
    viewport: Res<'w, Viewport>,
    heading: CameraHeading<'w>,
    whole_map: Option<Res<'w, WholeMap>>,
}

/// What the board is still to show before the player's turn is framed: a
/// move playing, more queued, or the other side's last move the camera is
/// still to go to.
///
/// The turn is framed from where the camera ends up, so a follow that came
/// after it would take the view from the player's army again.
#[derive(SystemParam)]
pub(crate) struct StillShowing<'w> {
    lock: Res<'w, ReplayAdvanceLock>,
    pending: Option<Res<'w, PendingLiveTransitions>>,
    follow: Option<Res<'w, ReplayFollow>>,
}

impl StillShowing<'_> {
    fn is_showing(&self) -> bool {
        self.lock.is_active()
            || self
                .pending
                .as_ref()
                .is_some_and(|pending| !pending.0.is_empty())
            || self
                .follow
                .as_ref()
                .is_some_and(|follow| follow.is_pending())
    }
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
/// after the last of the other side's moves has played, when the player
/// would otherwise not see what they can move: none of their units that can
/// act, nor their headquarters when none can, is in view whole. It leaves
/// the view alone when the player has the camera, holding it then or having
/// taken it while the other side played (see [`CameraTaken`]), and when the
/// whole map is open, which shows the army already. A turn that is over by
/// then, run out while the moves played, is not framed at all.
#[allow(clippy::too_many_arguments)]
pub(crate) fn frame_army_on_turn(
    mut turn_view: ResMut<TurnView>,
    seen: ArmyViewpoint,
    sight: BoardSight,
    showing: StillShowing,
    steering: CameraSteering,
    units: Query<ArmyQueryItem<'static>, With<Unit>>,
    mut home: ResMut<BoardHome>,
    mut camera: ResMut<CameraTaken>,
    reloaded: Option<Res<ReloadedLiveMatch>>,
    loading: Option<Res<BoardLoading>>,
    mut world_commands: Commands,
    mut commands: MessageWriter<CameraCommand>,
) {
    let BoardSight {
        game_map,
        viewport,
        heading,
        whole_map,
    } = sight;
    let (Some(viewpoint), Some(replay_state), Some(registry)) =
        (seen.viewpoint, seen.replay_state, seen.registry)
    else {
        return;
    };
    let opening = !turn_view.opened;
    // A board with a later one already loading behind it is let go of
    // unseen: it does not open, and so hands its mark on whole, as a board
    // kept out of sight does, to the board that opens with what the player
    // had. A watcher's board, never framed, is always opening.
    if opening
        && loading
            .as_deref()
            .is_some_and(|loading| loading.board() != loading.entered())
    {
        return;
    }
    // The board opening is the one the game was entered on, with none
    // loading behind it.
    let board = loading.as_deref().map_or(0, BoardLoading::entered);
    let ReplayViewpoint::Player(me) = viewpoint.as_ref() else {
        // A watcher's board is not framed. A camera they had taken stays
        // theirs on the board loaded again while the same turn goes on; each
        // new turn gives it back to the board.
        if let Some(turn) = replay_state.active_player_id.as_ref()
            && let Some(reloaded) =
                ReloadedLiveMatch::take_for(reloaded.as_deref(), board, &mut world_commands)
        {
            let same_turn = reloaded.turn_before.as_ref() == Some(turn)
                && reloaded.day_before == Some(u64::from(replay_state.day));
            camera.keep_taken(reloaded.camera_taken && same_turn);
        }
        return;
    };
    // The board is in place once the first position names whose turn it is.
    let Some(turn) = replay_state.active_player_id.as_ref() else {
        return;
    };
    let Some(army) = registry.faction_for_player(me) else {
        return;
    };
    if !opening {
        match turn_view.pending {
            Pending::None => return,
            Pending::Sent => {
                turn_view.pending = Pending::Arrived;
                return;
            }
            Pending::Arrived if showing.is_showing() => return,
            Pending::Arrived => {}
        }
    }
    turn_view.opened = true;
    turn_view.pending = Pending::None;
    if opening {
        turn_view.saw_live_turn(turn);
        turn_view.saw_live_day(u64::from(replay_state.day));
    }
    // The camera was given back as the turn came; whether the player had
    // taken it then says whether the turn is theirs to frame.
    let taken = !opening && std::mem::take(&mut turn_view.taken_as_turn_came);
    if !opening && (turn != me || steering.is_steering() || taken) {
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
        if let Some(reloaded) =
            ReloadedLiveMatch::take_for(reloaded.as_deref(), board, &mut world_commands)
        {
            home.settle();
            // The player's turn that began while the board was away, or
            // before it went and was not framed yet, is framed as any turn
            // that begins, unless they had the camera as it came. Their own
            // turn come round again, on a later day, is one too. Off their
            // turn, a camera they had taken stays theirs, unless a turn of
            // theirs came and went while the board was away.
            let changed_hands = (reloaded.turn_before.as_ref()).is_some_and(|before| before != me)
                || (reloaded.day_before)
                    .is_some_and(|before| before != u64::from(replay_state.day));
            if turn != me {
                // A turn of the player's that came and went while the board
                // was away gave the camera back.
                let passed = players_turn_passed(
                    &registry,
                    me,
                    (reloaded.day_before, reloaded.turn_before.as_ref()),
                    (u64::from(replay_state.day), turn),
                );
                camera.keep_taken(reloaded.camera_taken && !passed);
            } else if changed_hands {
                turn_view.turn_came(reloaded.camera_taken);
                turn_view.pending = Pending::Arrived;
            } else if reloaded.turn_pending {
                turn_view.turn_came(reloaded.taken_as_turn_came);
                turn_view.pending = Pending::Arrived;
            }
            return;
        }
        if !places.is_empty() {
            home.open_on(places, anchor);
        }
        return;
    }
    // What the player can move, in view already, is where they look first.
    let heading = heading.destination();
    if whole_map.is_some_and(|whole_map| whole_map.is_open())
        || shows_a_place_whole(&places, &heading, &viewport)
    {
        return;
    }
    if let Some(center) = frame_army(&places, anchor, &game_map, &viewport, heading.scale) {
        commands.write(CameraCommand::Frame { center, ease: true });
    }
}

/// Whether a turn of `me`'s began and was handed on between the turn the
/// board was handed over on, `before`, and the one now, `now`, each the day
/// and the seat whose turn it is.
///
/// In the turn order, `me`'s turns come at their seat on each day: the first
/// after `before` is on its day when their seat follows its seat, and on the
/// next day otherwise. That turn was handed on when it comes before `now`,
/// whose seat is not theirs. When the order does not place a seat, or the
/// day handed over on is not known, any change of seat or day counts, so the
/// camera is kept only on the same turn, as on a watcher's board.
fn players_turn_passed(
    registry: &ReplayPlayerRegistry,
    me: &PlayerId,
    before: (Option<u64>, Option<&PlayerId>),
    now: (u64, &PlayerId),
) -> bool {
    let (day_before, turn_before) = before;
    let (day, turn) = now;
    let seat = |player: &PlayerId| registry.player_index(player);
    match (day_before, turn_before.and_then(seat), seat(me), seat(turn)) {
        (Some(day_before), Some(seat_before), Some(mine), Some(seat_now)) => {
            let next = if mine > seat_before {
                (day_before, mine)
            } else {
                (day_before.saturating_add(1), mine)
            };
            next < (day, seat_now)
        }
        _ => turn_before != Some(turn) || day_before != Some(day),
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

    /// A board that opened hands over what it showed, and none of what a
    /// mark already made for the board after it may still hold of the mark
    /// this one took. The stopped follow is handed over beside it.
    #[test]
    fn an_opened_board_hands_over_only_what_it_showed() {
        let mut world = World::new();
        let mut turn_view = TurnView::default();
        turn_view.open();
        turn_view.saw_live_turn(&PlayerId::from("me"));
        world.insert_resource(turn_view);
        world.init_resource::<CameraTaken>();
        world.insert_resource(ReloadedLiveMatch {
            for_board: 2,
            turn_before: Some(PlayerId::from("rival")),
            day_before: Some(3),
            turn_pending: true,
            camera_taken: true,
            taken_as_turn_came: true,
            follow_stopped: Some(PlayerId::from("rival")),
        });

        world.run_system_cached(hand_turn_to_reload).unwrap();

        let reloaded = world.resource::<ReloadedLiveMatch>();
        assert_eq!(reloaded.for_board, 2);
        assert_eq!(reloaded.turn_before, Some(PlayerId::from("me")));
        assert_eq!(reloaded.day_before, None);
        assert!(!reloaded.turn_pending && !reloaded.camera_taken && !reloaded.taken_as_turn_came);
        assert_eq!(reloaded.follow_stopped, Some(PlayerId::from("rival")));
    }
    use crate::core::coords::TILE_SIZE;
    use crate::core::view::ViewTransform;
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
            .init_resource::<CameraTaken>()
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
        // Nor does a unit aboard a transport, which is where its transport is.
        let transport = app.world_mut().spawn_empty().id();
        app.world_mut().spawn((
            Unit(awbrn_types::Unit::Infantry),
            Faction(PlayerFaction::OrangeStar),
            MapPosition(Pos::new(20, 20)),
            UnitActive,
            CarriedBy(transport),
        ));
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

    /// Groups as large are framed toward the army's base, here its
    /// headquarters by the group spawned last.
    #[test]
    fn a_turn_frames_the_group_nearest_the_armys_base() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(27, 27), true);
        app.update();
        sent(&mut app);

        begin_turn(&mut app);
        app.update();
        assert_eq!(
            sent(&mut app),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(27, 27)),
                ease: true
            }]
        );
    }

    #[test]
    fn only_the_turn_selected_for_the_viewer_begins_their_turn() {
        let turn_selected = ObservedEvent::PublicEvent {
            kind: PublicEventKind::TurnSelected,
        };
        let theirs = any_transition();
        let me = theirs.post.recipient.clone().unwrap();
        let other = theirs
            .post
            .players
            .iter()
            .map(|player| player.id().clone())
            .find(|id| *id != me)
            .unwrap();
        let transition = |recipient: Option<&PlayerId>, active: &PlayerId, events: Vec<_>| {
            let mut transition = theirs.clone();
            transition.post.recipient = recipient.cloned();
            transition.post.turn.active_player = active.clone();
            transition.events = events;
            transition
        };

        let cases = [
            (Some(&me), &me, vec![turn_selected.clone()], true),
            (Some(&me), &other, vec![turn_selected.clone()], false),
            (None, &me, vec![turn_selected.clone()], false),
            (Some(&me), &me, Vec::new(), false),
        ];
        for (recipient, active, events, begins) in cases {
            assert_eq!(
                begins_viewers_turn(&transition(recipient, active, events)),
                begins,
                "seen by {recipient:?} on {active:?}'s turn"
            );
        }
    }

    #[test]
    fn a_board_loaded_again_keeps_the_view_the_player_had() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.insert_resource(ReloadedLiveMatch {
            turn_before: Some(PlayerId::from("rival")),
            turn_pending: false,
            camera_taken: false,
            ..ReloadedLiveMatch::default()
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
        let reload_on_day = |turn_before: &str, day_before: u64, turn_pending: bool, day: u32| {
            let mut app = turn_app();
            spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
            let mut state = app.world_mut().resource_mut::<ReplayState>();
            state.active_player_id = Some(PlayerId::from("me"));
            state.day = day;
            app.insert_resource(ReloadedLiveMatch {
                turn_before: Some(PlayerId::from(turn_before)),
                day_before: Some(day_before),
                turn_pending,
                camera_taken: false,
                ..ReloadedLiveMatch::default()
            });
            app.update();
            assert_eq!(sent(&mut app), []);
            app.update();
            sent(&mut app)
        };
        let reload =
            |turn_before: &str, turn_pending: bool| reload_on_day(turn_before, 2, turn_pending, 2);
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
        // The player's turn when it went, and their next one, a day on, when
        // it came back: theirs had run out or been ended elsewhere.
        assert_eq!(reload_on_day("me", 1, false, 2), framed);
    }

    /// A board loaded again but never opened, as one put back while out of
    /// sight, and let go of in turn, hands on the turn the board before it
    /// was let go on, not the one it was sent: the player's next turn, a day
    /// on, is framed on the board after it.
    #[test]
    fn a_reload_never_opened_hands_on_the_turn_before_it() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        let mut state = app.world_mut().resource_mut::<ReplayState>();
        state.active_player_id = Some(PlayerId::from("me"));
        state.day = 1;
        app.update();
        sent(&mut app);
        app.init_resource::<ReloadedLiveMatch>();
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();

        // The board sent again names the player's next turn, and is let go
        // of before it opens.
        let mut turn_view = app.world_mut().resource_mut::<TurnView>();
        turn_view.saw_live_turn(&PlayerId::from("me"));
        turn_view.saw_live_day(2);
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();
        let reloaded = app.world().resource::<ReloadedLiveMatch>();
        assert_eq!(
            (reloaded.turn_before.as_ref(), reloaded.day_before),
            (Some(&PlayerId::from("me")), Some(1))
        );

        app.world_mut().resource_mut::<ReplayState>().day = 2;
        app.update();
        assert_eq!(sent(&mut app), []);
        app.update();
        assert_eq!(
            sent(&mut app),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(2, 3)),
                ease: true,
            }]
        );
    }

    /// A board sent again before any board of the match opened, and let go
    /// of unopened, hands on its own turn: the player's turn that began on
    /// the board after it is framed.
    #[test]
    fn a_first_board_never_opened_hands_on_its_own_turn() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.init_resource::<ReloadedLiveMatch>();
        let mut turn_view = app.world_mut().resource_mut::<TurnView>();
        turn_view.saw_live_turn(&PlayerId::from("rival"));
        turn_view.saw_live_day(1);
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();
        let reloaded = app.world().resource::<ReloadedLiveMatch>();
        assert_eq!(
            (reloaded.turn_before.as_ref(), reloaded.day_before),
            (Some(&PlayerId::from("rival")), Some(1))
        );

        let mut state = app.world_mut().resource_mut::<ReplayState>();
        state.active_player_id = Some(PlayerId::from("me"));
        state.day = 1;
        app.update();
        assert_eq!(sent(&mut app), []);
        app.update();
        assert_eq!(
            sent(&mut app),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(2, 3)),
                ease: true,
            }]
        );
    }

    /// The live day goes with the board as it is let go of, so a turn of the
    /// player's that came round again while it was away is framed.
    #[test]
    fn a_reload_frames_the_players_next_turn_on_a_later_day() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        let mut state = app.world_mut().resource_mut::<ReplayState>();
        state.active_player_id = Some(PlayerId::from("me"));
        state.day = 1;
        app.update();
        sent(&mut app);

        app.init_resource::<ReloadedLiveMatch>();
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();
        assert_eq!(
            app.world().resource::<ReloadedLiveMatch>().day_before,
            Some(1)
        );
        app.world_mut().resource_mut::<ReplayState>().day = 2;
        app.update();
        assert_eq!(sent(&mut app), []);
        app.update();
        assert_eq!(
            sent(&mut app),
            [CameraCommand::Frame {
                center: rest_on(&app, Pos::new(2, 3)),
                ease: true,
            }]
        );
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

    /// A transition of a real match, for a queue to hold.
    fn any_transition() -> ObservedTransition {
        use awbrn_map::AwbwMapData;
        use awbw_replay::ReplayParser;
        use awvm::semantic::{AwbwVisibility, observe};
        use std::path::Path;

        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets");
        let replay = ReplayParser::new()
            .parse(&std::fs::read(root.join("replays/1362397.zip")).unwrap())
            .unwrap();
        let map_data: AwbwMapData =
            serde_json::from_slice(&std::fs::read(root.join("maps/162795.json")).unwrap()).unwrap();
        let adapter = awvm_awbw::RecordedAdapter::new(&replay, &map_data).unwrap();
        let recipient = adapter.state().players[0].id().clone();
        ObservedTransition {
            post: observe(&AwbwVisibility, adapter.state(), &recipient).unwrap(),
            events: Vec::new(),
        }
    }

    /// The tile at the middle of the view.
    fn tile_in_view(app: &App) -> Pos {
        let view = *app.world().resource::<ViewTransform>();
        let game_map = app.world().resource::<GameMap>();
        game_map
            .iter()
            .map(|(tile, _)| tile)
            .min_by(|a, b| {
                let distance = |tile: Pos| {
                    tile_center_world_position(tile, game_map)
                        .to_vec2()
                        .distance(view.center)
                };
                distance(*a).total_cmp(&distance(*b))
            })
            .unwrap()
    }

    #[test]
    fn a_turn_with_something_to_move_in_view_leaves_the_view_alone() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        let in_view = tile_in_view(&app);
        spawn(&mut app, PlayerFaction::OrangeStar, in_view, true);
        app.update();
        sent(&mut app);

        begin_turn(&mut app);
        app.update();
        assert_eq!(sent(&mut app), []);
    }

    #[test]
    fn a_turn_with_only_a_spent_unit_in_view_is_framed_on_what_can_move() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        let in_view = tile_in_view(&app);
        spawn(&mut app, PlayerFaction::OrangeStar, in_view, false);
        app.update();
        sent(&mut app);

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
    fn a_turn_with_its_headquarters_in_view_and_nothing_to_move_leaves_the_view_alone() {
        let mut app = turn_app();
        let in_view = tile_in_view(&app);
        app.world_mut().resource_mut::<GameMap>().set_terrain(
            in_view,
            GraphicalTerrain::Property(Property::HQ(PlayerFaction::OrangeStar)),
        );
        app.update();
        sent(&mut app);

        begin_turn(&mut app);
        app.update();
        assert_eq!(sent(&mut app), []);
    }

    #[test]
    fn a_turn_after_the_player_took_the_camera_leaves_the_view_where_they_put_it() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.update();
        sent(&mut app);

        // The turn came to a player who had the camera (the live board gives
        // it back as it passes the turn on).
        app.world_mut().resource_mut::<TurnView>().turn_came(true);
        begin_turn(&mut app);
        app.update();
        assert_eq!(sent(&mut app), []);

        // The next turn, come to a player who left the camera alone, is.
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(PlayerId::from("rival"));
        app.world_mut().resource_mut::<TurnView>().turn_came(false);
        begin_turn(&mut app);
        app.update();
        assert_eq!(sent(&mut app).len(), 1);
    }

    #[test]
    fn a_turn_with_the_whole_map_open_keeps_it_open() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        let mut whole_map = WholeMap::default();
        whole_map.open(Rect::new(0.0, 0.0, 16.0, 16.0));
        app.insert_resource(whole_map);
        app.update();
        sent(&mut app);

        begin_turn(&mut app);
        app.update();
        assert_eq!(sent(&mut app), []);
    }

    /// A turn is framed from where the camera ends up, once the move playing
    /// and those queued after it have played.
    #[test]
    fn a_turn_is_framed_once_the_moves_before_it_have_played() {
        /// Hold the board with a move still to play, or let it go.
        type StillToPlay = fn(&mut App, bool);
        let playing: StillToPlay = |app, still| {
            let mut lock = app.world_mut().resource_mut::<ReplayAdvanceLock>();
            if still {
                lock.hold(
                    Entity::PLACEHOLDER,
                    crate::modes::replay::presentation::DeferredTransitions::Complete(Vec::new()),
                );
            } else {
                *lock = ReplayAdvanceLock::default();
            }
        };
        let queued: StillToPlay = |app, still| {
            let mut pending = app.world_mut().resource_mut::<PendingLiveTransitions>();
            if still {
                pending.push(any_transition());
            } else {
                pending.0.clear();
            }
        };
        let rows = [("a move playing", playing), ("a move queued", queued)];
        for (what, still) in rows {
            let mut app = turn_app();
            spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
            app.init_resource::<PendingLiveTransitions>();
            app.update();
            sent(&mut app);

            still(&mut app, true);
            begin_turn(&mut app);
            app.update();
            assert_eq!(sent(&mut app), [], "{what} is still to play");

            still(&mut app, false);
            app.update();
            assert_eq!(
                sent(&mut app),
                [CameraCommand::Frame {
                    center: rest_on(&app, Pos::new(2, 3)),
                    ease: true
                }],
                "{what}"
            );
        }
    }

    /// The other side's last move, skimmed, is gone to before the turn is
    /// framed, so the camera ends on the player's army rather than on it.
    #[test]
    fn a_turn_is_framed_once_the_camera_has_gone_to_the_last_move() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.init_resource::<ReplayFollow>();
        app.update();
        sent(&mut app);

        // Two moves at once: the camera goes to the first, and the second is
        // skimmed, to be gone to once the moves stop.
        let rival = vec![Pos::new(28, 0)];
        crate::modes::replay::beats::follow_watched_step(rival.clone(), app.world_mut());
        crate::modes::replay::beats::follow_watched_step(rival, app.world_mut());
        assert!(app.world().resource::<ReplayFollow>().is_pending());
        sent(&mut app);
        begin_turn(&mut app);
        app.update();
        assert_eq!(sent(&mut app), [], "the last move is still to be gone to");

        crate::modes::replay::beats::forget_pending_follow(app.world_mut());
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
    fn a_turn_that_began_away_is_left_alone_when_the_player_had_taken_the_camera() {
        let reload = |camera_taken: bool| {
            let mut app = turn_app();
            spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
            app.world_mut()
                .resource_mut::<ReplayState>()
                .active_player_id = Some(PlayerId::from("me"));
            app.insert_resource(ReloadedLiveMatch {
                turn_before: Some(PlayerId::from("rival")),
                turn_pending: false,
                camera_taken,
                ..ReloadedLiveMatch::default()
            });
            app.update();
            app.update();
            // The camera is the board's again for the other side's next turn.
            assert!(!app.world().resource::<CameraTaken>().is_taken());
            sent(&mut app)
        };
        assert_eq!(reload(true), []);
        assert_eq!(reload(false).len(), 1);
    }

    /// A board loaded again during the other side's turn keeps the camera
    /// the player took.
    #[test]
    fn a_reload_off_the_players_turn_keeps_a_camera_taken() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        app.insert_resource(ReloadedLiveMatch {
            turn_before: Some(PlayerId::from("rival")),
            day_before: Some(1),
            camera_taken: true,
            ..ReloadedLiveMatch::default()
        });
        app.update();
        assert!(app.world().resource::<CameraTaken>().is_taken());
    }

    /// A board let go of on a turn of the player's they took the camera
    /// into, not framed yet, hands that on: loaded again, the turn is left
    /// alone.
    #[test]
    fn a_reload_leaves_alone_a_turn_the_camera_was_taken_into() {
        let mut app = turn_app();
        spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
        let me = PlayerId::from("me");
        app.world_mut()
            .resource_mut::<ReplayState>()
            .active_player_id = Some(me.clone());
        let mut turn_view = app.world_mut().resource_mut::<TurnView>();
        turn_view.saw_live_turn(&me);
        turn_view.turn_came(true);
        turn_view.turn_began();
        app.init_resource::<ReloadedLiveMatch>();
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();
        let handed = app.world().resource::<ReloadedLiveMatch>();
        assert!(handed.turn_pending && handed.taken_as_turn_came);

        app.update();
        app.update();
        assert_eq!(sent(&mut app), []);
    }

    /// A board loaded again on the other side's turn come round again, a
    /// day on, gives the camera back: a turn of the player's came and went
    /// while it was away. The same turn loaded again keeps it.
    #[test]
    fn a_reload_a_round_on_gives_the_camera_back() {
        for (day_before, kept) in [(2, true), (1, false)] {
            let mut app = turn_app();
            spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
            app.world_mut().resource_mut::<ReplayState>().day = 2;
            app.insert_resource(ReloadedLiveMatch {
                turn_before: Some(PlayerId::from("rival")),
                day_before: Some(day_before),
                camera_taken: true,
                ..ReloadedLiveMatch::default()
            });
            app.update();
            assert_eq!(
                app.world().resource::<CameraTaken>().is_taken(),
                kept,
                "the day before: {day_before}"
            );
        }
    }

    /// With three seats in turn, a board loaded again on another seat's turn
    /// gives the camera back when a turn of the player's came and went since
    /// the turn it was handed over on, and keeps it otherwise.
    #[test]
    fn a_reload_gives_the_camera_back_after_a_turn_of_the_players_in_between() {
        let reload = |order: [&str; 3], before: (u64, &str), now: (u64, &str)| {
            let mut app = turn_app();
            let mut registry = ReplayPlayerRegistry::default();
            for player in order {
                let faction = match player {
                    "me" => PlayerFaction::OrangeStar,
                    "mate" => PlayerFaction::BlueMoon,
                    _ => PlayerFaction::GreenEarth,
                };
                registry.add_player(PlayerId::from(player), faction, 0);
            }
            app.insert_resource(registry);
            spawn(&mut app, PlayerFaction::OrangeStar, Pos::new(2, 3), true);
            {
                let mut state = app.world_mut().resource_mut::<ReplayState>();
                state.day = u32::try_from(now.0).unwrap();
                state.active_player_id = Some(PlayerId::from(now.1))
            };
            app.insert_resource(ReloadedLiveMatch {
                turn_before: Some(PlayerId::from(before.1)),
                day_before: Some(before.0),
                camera_taken: true,
                ..ReloadedLiveMatch::default()
            });
            app.update();
            !app.world().resource::<CameraTaken>().is_taken()
        };
        let gives_back = |order, before, now, expected: bool| {
            assert_eq!(
                reload(order, before, now),
                expected,
                "order: {order:?}, before: {before:?}, now: {now:?}"
            );
        };
        // The player's seat between the two on the same day.
        gives_back(["mate", "me", "rival"], (3, "mate"), (3, "rival"), true);
        // A later day, the player's seat first in it.
        gives_back(["me", "mate", "rival"], (3, "rival"), (4, "mate"), true);
        // The same seat a round later.
        gives_back(["me", "mate", "rival"], (3, "mate"), (4, "mate"), true);
        gives_back(["mate", "me", "rival"], (3, "mate"), (4, "mate"), true);
        // The player's seat not between the two, on the same day or the next.
        gives_back(["me", "mate", "rival"], (3, "mate"), (3, "rival"), false);
        gives_back(["mate", "me", "rival"], (3, "rival"), (4, "mate"), false);
        // The same turn.
        gives_back(["me", "mate", "rival"], (3, "mate"), (3, "mate"), false);
    }

    #[test]
    fn a_camera_taken_goes_with_the_board_to_its_reload() {
        let mut app = turn_app();
        app.world_mut().resource_mut::<CameraTaken>().watch(true);
        app.world_mut().resource_mut::<CameraTaken>().take();
        app.init_resource::<ReloadedLiveMatch>();
        app.world_mut()
            .run_system_cached(hand_turn_to_reload)
            .unwrap();
        assert!(app.world().resource::<ReloadedLiveMatch>().camera_taken);
        assert_eq!(
            *app.world().resource::<CameraTaken>(),
            CameraTaken::default(),
            "the board left keeps nothing of it"
        );
    }

    /// A watcher's board loaded again keeps the camera they took while the
    /// same turn goes on, and gives it back once the turn has passed.
    #[test]
    fn a_watchers_reload_keeps_a_camera_taken_for_the_rest_of_the_turn() {
        for (turn_before, kept) in [("rival", true), ("me", false)] {
            let mut app = turn_app();
            app.insert_resource(ReplayViewpoint::Spectator);
            app.world_mut().resource_mut::<ReplayState>().day = 2;
            app.insert_resource(ReloadedLiveMatch {
                turn_before: Some(PlayerId::from(turn_before)),
                day_before: Some(2),
                camera_taken: true,
                ..ReloadedLiveMatch::default()
            });
            app.update();
            assert_eq!(
                app.world().resource::<CameraTaken>().is_taken(),
                kept,
                "the turn before: {turn_before}"
            );
            assert!(!app.world().contains_resource::<ReloadedLiveMatch>());
            assert_eq!(sent(&mut app), []);
        }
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
