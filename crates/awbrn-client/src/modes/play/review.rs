//! Reading an earlier moment of a match that is still being played.
//!
//! A board under review is not a board anybody can play on: the position it
//! shows was left behind, and an order given against it would be spelled
//! against units that have since moved. So review does two things and no more.
//! It stops the play systems, which is what makes the board something to read
//! rather than something to act on, and it holds the live match at the edge
//! until the viewer comes back to it.
//!
//! Nothing here decides what an earlier board looked like. Every position a
//! viewer is shown arrives already projected for them, the same way a live one
//! does, because only the host holds the log a position is rebuilt from.

use awbrn_map::Pos;
use awvm::semantic::ObservedTransition;
use bevy::prelude::*;

use crate::loading::BoardLoading;
use crate::modes::play::feed::LiveFeed;
use crate::modes::replay::beats::show_log_line;
use crate::modes::replay::presentation::LiveTransitionCommand;

/// Whether the board is showing a moment the match has moved on from.
#[derive(Resource, Debug, Default)]
pub struct BoardReview {
    active: bool,
    /// The newest moment is being played out, and the board comes back to
    /// the match as it stands once it is under way ([`ReviewStep::Land`]).
    landing: bool,
}

impl BoardReview {
    pub fn is_active(&self) -> bool {
        self.active
    }

    /// A board being read, as a test finds one.
    #[cfg(test)]
    pub(crate) fn reading() -> Self {
        Self {
            active: true,
            landing: false,
        }
    }
}

/// One step of a reading, as the host takes it.
#[derive(Debug, Clone, PartialEq)]
pub enum ReviewStep {
    /// Read an earlier moment instead of playing on: the board stops taking
    /// orders, and the live match waits at the edge.
    Enter,
    /// Show a position the host answered a question about the past with, and
    /// the tile of the action that led to it, where the viewer asked for that
    /// action and it is not played out.
    Show(Box<ObservedTransition>, Option<Pos>),
    /// Come back to the match as it stands.
    Exit,
    /// Play out the newest action, the last step forward of a reading, and
    /// come back to the match as it stands once it is under way.
    Land(Box<ObservedTransition>),
}

/// The steps of a reading the host sent and the board has not taken yet, in
/// the order sent, each with the host's number for the board it is of.
///
/// One stream, so the board ends where the last step sent leaves it, however
/// many came in one frame: an exit and an entry sent together are taken in
/// that order, and a position answered after the viewer came back is not
/// shown.
#[derive(Resource, Debug, Default)]
pub struct ReviewSteps(Vec<(u32, ReviewStep)>);

/// Take `step` for the board the host numbered `ticket`, if that is the
/// board asked for last; a step for any other is for a board that is not
/// coming, and is dropped. Says whether it was taken.
pub fn ask_review(world: &mut World, ticket: u32, step: ReviewStep) -> bool {
    if !world
        .get_resource::<BoardLoading>()
        .is_some_and(|loading| loading.is_asked(ticket))
    {
        return false;
    }
    world.resource_mut::<ReviewSteps>().0.push((ticket, step));
    true
}

/// A reviewed position waiting to be shown.
///
/// Only the newest is kept. A viewer holding a key down asks for boundaries
/// faster than the host answers, and every answer is a whole board, so showing
/// each one in turn would be showing a scrub the viewer has already finished.
#[derive(Resource, Debug, Default)]
pub struct PendingReviewTransition(pub Option<(ObservedTransition, Option<Pos>)>);

/// Run condition: the board is being read rather than played.
pub(crate) fn board_is_under_review(review: Res<BoardReview>) -> bool {
    review.is_active()
}

/// Run condition: the board has just stopped being something to play on.
pub(crate) fn board_review_started(review: Res<BoardReview>) -> bool {
    review.is_changed() && review.is_active()
}

/// What taking a reading's steps changes beside the reading.
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct ReviewEffects<'w> {
    pending: ResMut<'w, PendingReviewTransition>,
    turn_view: Option<ResMut<'w, super::turn_view::TurnView>>,
    follow: Option<ResMut<'w, super::live::LiveFollow>>,
    feed: Option<ResMut<'w, LiveFeed>>,
}

/// Take the reading's steps sent for the board on screen, in the order sent.
///
/// Entering takes the board out of the viewer's hands. What the viewer had
/// selected is cleared by the play systems' own cleanup, which
/// [`board_review_started`] runs for this one frame: a selection left
/// standing would be a unit lit up on a board it is no longer on.
///
/// Coming back gives the board back at the match as it stands: the moves
/// made while the viewer read are on it at once, rather than played out one
/// by one, since each describes a step from a position the viewer never saw
/// (see [`LiveFeed::give_back`]). A landing comes back once its moment is
/// under way, so the board takes the match as it stands after that moment.
pub(crate) fn take_review_steps(
    mut steps: ResMut<ReviewSteps>,
    loading: Res<BoardLoading>,
    mut review: ResMut<BoardReview>,
    mut effects: ReviewEffects,
    mut commands: Commands,
) {
    // A landing comes back a frame after its moment set off, so the moment
    // is under way, and the match as it stands waits for it to finish.
    if review.landing && effects.pending.0.is_none() {
        come_back(&mut review, &mut effects);
    }
    if steps.0.is_empty() {
        return;
    }
    let board = loading.ticket();
    // A step for the board coming waits for it; one for a board the one on
    // screen replaced is no part of it.
    let (taken, coming) = std::mem::take(&mut steps.0)
        .into_iter()
        .filter(|(ticket, _)| *ticket >= board)
        .partition::<Vec<_>, _>(|(ticket, _)| *ticket == board);
    steps.0 = coming;
    for (_, step) in taken {
        match step {
            ReviewStep::Enter => {
                if review.active {
                    // A reading begun again before a landing came back goes
                    // on from the moment the landing shows.
                    review.bypass_change_detection().landing = false;
                    continue;
                }
                review.active = true;
                // The viewer has taken the view: a turn waiting to be framed
                // is not, nor is a skimmed move of the live match the camera
                // was still to go to.
                if let Some(turn_view) = effects.turn_view.as_deref_mut() {
                    turn_view.review_began();
                }
                commands.queue(crate::features::camera::forget_stale_asks);
            }
            ReviewStep::Show(transition, at) => {
                // An answer taken after the viewer came back is never shown.
                if review.active {
                    effects.pending.0 = Some((*transition, at));
                    review.bypass_change_detection().landing = false;
                }
            }
            ReviewStep::Land(transition) => {
                if review.active {
                    effects.pending.0 = Some((*transition, None));
                    review.bypass_change_detection().landing = true;
                }
            }
            ReviewStep::Exit => {
                if !review.active {
                    continue;
                }
                come_back(&mut review, &mut effects);
            }
        }
    }
}

/// End the reading: the board is the match's again, given back as it stands.
fn come_back(review: &mut BoardReview, effects: &mut ReviewEffects) {
    review.active = false;
    review.landing = false;
    effects.pending.0 = None;
    // A backlog being caught up on is caught up on at once.
    if let Some(follow) = effects.follow.as_deref_mut() {
        follow.forget_queue();
    }
    if let Some(feed) = effects.feed.as_deref_mut() {
        feed.give_back();
    }
}

/// Escape lets go of a unit being read while the board is under review, as
/// it does on a board in play: a reading of a unit opened before the review
/// would otherwise stay up with no key to put it down, the play systems that
/// answer Escape being stopped.
pub(crate) fn let_go_on_escape(
    keys: Res<ButtonInput<KeyCode>>,
    mut inspected: ResMut<super::inspect::InspectedUnit>,
    mut stepped_back: MessageWriter<super::SteppedBack>,
) {
    if !keys.just_pressed(KeyCode::Escape) || inspected.0.is_none() {
        return;
    }
    inspected.0 = None;
    stepped_back.write(super::SteppedBack::Unit);
}

/// Show the position the host answered with.
///
/// A position waits while the one before it is still being watched: an answer
/// that arrived during a move would put the board somewhere else half-way
/// through it.
pub(crate) fn apply_pending_review_transition(
    mut pending: ResMut<PendingReviewTransition>,
    lock: Res<crate::modes::replay::presentation::ReplayAdvanceLock>,
    mut commands: Commands,
) {
    if lock.is_active() {
        return;
    }
    let Some((transition, at)) = pending.0.take() else {
        return;
    };
    // A step played out is followed, and a line picked in the log is cut to.
    // A scrub or a turn's jump names neither, and leaves the camera be.
    commands.queue(LiveTransitionCommand {
        follow: !transition.events.is_empty(),
        transition,
    });
    commands.queue(move |world: &mut World| go_to_line(at, world));
}

fn go_to_line(at: Option<Pos>, world: &mut World) {
    if let Some(at) = at {
        show_log_line(&[at], world);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_map::AwbwMapData;
    use awbw_replay::ReplayParser;
    use awvm::semantic::{AwbwVisibility, observe};
    use awvm_awbw::RecordedAdapter;
    use bevy::ecs::system::RunSystemOnce;
    use std::path::Path;

    /// The board the host numbered 1 on screen, as a match page's.
    fn app() -> App {
        let mut app = App::new();
        app.insert_resource(BoardLoading::on_screen(1))
            .init_resource::<ReviewSteps>()
            .init_resource::<BoardReview>()
            .init_resource::<PendingReviewTransition>()
            .init_resource::<LiveFeed>()
            .init_resource::<crate::modes::replay::presentation::ReplayAdvanceLock>();
        app
    }

    /// Send `steps` for the board numbered `ticket`, and let a frame take them.
    fn send(app: &mut App, ticket: u32, steps: impl IntoIterator<Item = ReviewStep>) {
        for step in steps {
            ask_review(app.world_mut(), ticket, step);
        }
        app.world_mut().run_system_once(take_review_steps).unwrap();
    }

    fn reading(app: &App) -> bool {
        app.world().resource::<BoardReview>().is_active()
    }

    fn shown(app: &App) -> Option<u64> {
        app.world()
            .resource::<PendingReviewTransition>()
            .0
            .as_ref()
            .map(|(transition, _)| transition.post.turn.day)
    }

    /// [`transition`], told apart by its day.
    fn on_day(day: u64) -> ObservedTransition {
        let mut transition = transition();
        transition.post.turn.day = day;
        transition
    }

    fn show(day: u64) -> ReviewStep {
        ReviewStep::Show(Box::new(on_day(day)), None)
    }

    /// A transition that reconciles to a board rather than describing a step.
    fn transition() -> ObservedTransition {
        let replay = ReplayParser::new()
            .parse(
                &std::fs::read(
                    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/replays/1362397.zip"),
                )
                .unwrap(),
            )
            .unwrap();
        let map_data: AwbwMapData = serde_json::from_slice(
            &std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/maps/162795.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let adapter = RecordedAdapter::new(&replay, &map_data).unwrap();
        let recipient = adapter.state().players[0].id().clone();
        ObservedTransition {
            post: observe(&AwbwVisibility, adapter.state(), &recipient).unwrap(),
            events: Vec::new(),
        }
    }

    #[test]
    fn the_board_stops_taking_orders_while_it_is_being_read() {
        let mut app = app();
        send(&mut app, 1, [ReviewStep::Enter]);

        assert!(reading(&app));
        assert!(
            app.world_mut()
                .run_system_once(board_review_started)
                .unwrap(),
            "the frame the reading starts on is the frame the selection is cleared on"
        );
    }

    /// A move of the live match skimmed just before the reading starts is
    /// not gone to on the board being read.
    #[test]
    fn reading_forgets_a_skimmed_move_the_camera_was_still_to_go_to() {
        use crate::features::camera::FollowAsked;
        use crate::modes::replay::beats::follow_watched_step;

        let mut app = app();
        app.init_resource::<FollowAsked>();
        // A board for the moves to stand on.
        let mut game_map = awbrn_bevy::world::GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(40, 40),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        app.insert_resource(game_map);
        // Two moves at once: the second is skimmed, to be gone to later.
        follow_watched_step(vec![Pos::new(1, 1)], app.world_mut());
        follow_watched_step(vec![Pos::new(30, 30)], app.world_mut());
        assert!(app.world().resource::<FollowAsked>().has_skimmed_step());

        send(&mut app, 1, [ReviewStep::Enter]);
        assert!(!app.world().resource::<FollowAsked>().has_skimmed_step());
    }

    /// The camera goes to an action the viewer asked for by its line, and
    /// stays where it is for a moment reached by a scrub or a turn.
    #[test]
    fn a_line_read_takes_the_camera_to_its_tile_and_a_scrub_does_not() {
        use crate::features::camera::CameraCommand;

        for (at, goes) in [(None, 0), (Some(Pos::new(30, 30)), 1)] {
            let mut app = app();
            app.init_resource::<Messages<CameraCommand>>();
            let mut game_map = awbrn_bevy::world::GameMap::default();
            game_map.set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(40, 40),
                awbrn_types::GraphicalTerrain::Plain,
            ));
            app.insert_resource(game_map);
            let show = ReviewStep::Show(Box::new(on_day(1)), at);
            send(&mut app, 1, [ReviewStep::Enter, show]);
            let (_, tile) = app
                .world_mut()
                .resource_mut::<PendingReviewTransition>()
                .0
                .take()
                .unwrap();
            go_to_line(tile, app.world_mut());
            assert_eq!(
                app.world().resource::<Messages<CameraCommand>>().len(),
                goes,
                "{at:?}"
            );
        }
    }

    /// Coming back puts the match as it stands on the board, the moves made
    /// while the viewer read included, before any move after it: not the
    /// moves one by one, each a step from a position the viewer never saw.
    #[test]
    fn coming_back_gives_the_board_back_as_the_match_stands() {
        let mut app = app();
        let opening = on_day(3);
        app.world_mut().resource_mut::<LiveFeed>().play(
            crate::modes::play::feed::LiveKey::of("m", &opening.post),
            4,
            opening.post.clone(),
        );
        send(&mut app, 1, [ReviewStep::Enter, show(1)]);
        let mut feed = app.world_mut().resource_mut::<LiveFeed>();
        feed.offer("m", 5, on_day(5));
        feed.offer("m", 6, on_day(6));

        send(&mut app, 1, [ReviewStep::Exit]);

        assert!(!reading(&app));
        assert_eq!(shown(&app), None);
        let mut feed = app.world_mut().resource_mut::<LiveFeed>();
        assert_eq!(feed.next().map(|board| board.post.turn.day), Some(6));
        assert!(feed.next().is_none());
        feed.offer("m", 7, on_day(7));
        assert_eq!(feed.next().map(|board| board.post.turn.day), Some(7));
    }

    /// A backlog the board was catching up on goes with the moves it was
    /// catching up on: the moves after review are followed again.
    #[test]
    fn coming_back_forgets_a_backlog_being_caught_up_on() {
        let mut app = app();
        app.insert_resource(crate::modes::play::live::LiveFollow::catching_up(5));
        send(&mut app, 1, [ReviewStep::Enter, ReviewStep::Exit]);

        assert!(
            !app.world()
                .resource::<crate::modes::play::live::LiveFollow>()
                .is_catching_up()
        );
    }

    /// The steps are taken in the order sent, however many come in a frame,
    /// so the board ends where the last one leaves it (#463 r2: an exit and
    /// an entry read together were taken in system order).
    #[test]
    fn the_board_ends_where_the_last_step_sent_leaves_it() {
        let cases: [(&str, Vec<ReviewStep>, bool, Option<u64>); 5] = [
            (
                "enter, exit",
                vec![ReviewStep::Enter, ReviewStep::Exit],
                false,
                None,
            ),
            (
                "exit, enter",
                vec![ReviewStep::Enter, ReviewStep::Exit, ReviewStep::Enter],
                true,
                None,
            ),
            (
                "enter, show, show",
                vec![ReviewStep::Enter, show(1), show(2)],
                true,
                Some(2),
            ),
            (
                "a position answered after coming back",
                vec![ReviewStep::Enter, ReviewStep::Exit, show(1)],
                false,
                None,
            ),
            (
                "a position before entering",
                vec![show(1), ReviewStep::Enter],
                true,
                None,
            ),
        ];
        for (case, steps, is_reading, day) in cases {
            let mut app = app();
            send(&mut app, 1, steps);
            assert_eq!((reading(&app), shown(&app)), (is_reading, day), "{case}");
        }
    }

    /// A frame with no step sent.
    fn frame(app: &mut App) {
        app.world_mut().run_system_once(take_review_steps).unwrap();
    }

    fn land(day: u64) -> ReviewStep {
        ReviewStep::Land(Box::new(on_day(day)))
    }

    /// The moment set off on the board, as `apply_pending_review_transition`
    /// takes it once the board is still.
    fn set_off(app: &mut App) {
        app.world_mut().resource_mut::<PendingReviewTransition>().0 = None;
    }

    /// The last step forward plays its moment out, and the board comes back
    /// to the match a frame after it set off, never before: given back
    /// earlier, the match as it stands would cut the moment short.
    #[test]
    fn a_landing_plays_its_moment_out_and_then_comes_back() {
        let mut app = app();
        let opening = on_day(3);
        app.world_mut().resource_mut::<LiveFeed>().play(
            crate::modes::play::feed::LiveKey::of("m", &opening.post),
            4,
            opening.post.clone(),
        );
        send(&mut app, 1, [ReviewStep::Enter, show(1), land(4)]);
        assert!(
            reading(&app),
            "still read while the moment waits to set off"
        );
        assert_eq!(shown(&app), Some(4));

        frame(&mut app);
        assert!(
            reading(&app),
            "a moment that has not set off holds the board"
        );

        set_off(&mut app);
        frame(&mut app);
        assert!(!reading(&app));
        let mut feed = app.world_mut().resource_mut::<LiveFeed>();
        assert_eq!(feed.next().map(|board| board.post.turn.day), Some(3));
    }

    /// A reading begun again before a landing came back goes on from the
    /// moment the landing shows; an exit cuts the landing short.
    #[test]
    fn a_landing_gives_way_to_a_step_sent_after_it() {
        let mut app = app();
        send(&mut app, 1, [ReviewStep::Enter, land(4), ReviewStep::Enter]);
        set_off(&mut app);
        frame(&mut app);
        assert!(reading(&app), "entered again");

        let mut app = self::app();
        send(&mut app, 1, [ReviewStep::Enter, land(4), show(2)]);
        set_off(&mut app);
        frame(&mut app);
        assert!(reading(&app), "shown another moment");

        let mut app = self::app();
        send(&mut app, 1, [ReviewStep::Enter, land(4), ReviewStep::Exit]);
        assert_eq!((reading(&app), shown(&app)), (false, None), "cut short");

        let mut app = self::app();
        send(&mut app, 1, [land(4)]);
        assert_eq!(
            (reading(&app), shown(&app)),
            (false, None),
            "no reading to land"
        );
    }

    /// Escape lets go of a unit read before the reading began, and says it
    /// was a step back; with nothing read, it does nothing.
    #[test]
    fn escape_lets_go_of_a_unit_read_under_review() {
        use crate::modes::play::inspect::InspectedUnit;
        let mut app = App::new();
        app.add_message::<crate::modes::play::SteppedBack>();
        let unit = app.world_mut().spawn_empty().id();
        app.insert_resource(InspectedUnit(Some(unit)));
        let mut keys = ButtonInput::<KeyCode>::default();
        keys.press(KeyCode::Escape);
        app.insert_resource(keys);

        app.world_mut().run_system_once(let_go_on_escape).unwrap();
        assert_eq!(app.world().resource::<InspectedUnit>().0, None);
        let steps = app
            .world()
            .resource::<Messages<crate::modes::play::SteppedBack>>();
        assert_eq!(steps.len(), 1);

        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .clear();
        app.insert_resource(InspectedUnit(Some(unit)));
        app.world_mut().run_system_once(let_go_on_escape).unwrap();
        assert_eq!(
            app.world().resource::<InspectedUnit>().0,
            Some(unit),
            "a key held, not pressed"
        );
    }

    /// A step sent for a board another has been asked in place of is for a
    /// board that is not coming: refused as it is sent, and dropped if it
    /// was sent before.
    #[test]
    fn a_step_for_a_board_replaced_is_taken_on_no_board() {
        let mut app = app();
        assert!(ask_review(app.world_mut(), 1, ReviewStep::Enter));
        app.world_mut().insert_resource(BoardLoading::on_screen(2));
        assert!(!ask_review(app.world_mut(), 1, show(1)));
        app.world_mut().run_system_once(take_review_steps).unwrap();

        assert!(!reading(&app));
        assert!(app.world().resource::<ReviewSteps>().0.is_empty());
    }

    /// A step sent for the board asked for waits while it loads, and is
    /// taken once it is on screen.
    #[test]
    fn a_step_for_the_board_coming_waits_for_it() {
        let mut app = app();
        let mut loading = BoardLoading::on_screen(1);
        loading.ask_for_test(2);
        app.world_mut().insert_resource(loading);
        assert!(ask_review(app.world_mut(), 2, ReviewStep::Enter));
        app.world_mut().run_system_once(take_review_steps).unwrap();
        assert!(!reading(&app), "not on the board numbered 1");

        app.world_mut().insert_resource(BoardLoading::on_screen(2));
        app.world_mut().run_system_once(take_review_steps).unwrap();
        assert!(reading(&app), "the step sent while it loaded is taken");

        assert!(ask_review(app.world_mut(), 2, ReviewStep::Exit));
        assert!(ask_review(app.world_mut(), 2, ReviewStep::Enter));
        app.world_mut().run_system_once(take_review_steps).unwrap();
        assert!(reading(&app));
    }

    #[test]
    fn a_position_waits_while_the_one_before_it_is_still_being_watched() {
        let mut app = app();
        app.world_mut().resource_mut::<PendingReviewTransition>().0 = Some((transition(), None));
        // Standing in for an animation the board is part-way through.
        let entity = app.world_mut().spawn_empty().id();
        app.world_mut()
            .resource_mut::<crate::modes::replay::presentation::ReplayAdvanceLock>()
            .hold_for_test(entity);

        app.world_mut()
            .run_system_once(apply_pending_review_transition)
            .unwrap();

        assert!(
            app.world()
                .resource::<PendingReviewTransition>()
                .0
                .is_some(),
            "the position is kept until the board is done moving"
        );
    }
}
