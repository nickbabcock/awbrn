//! Resources that belong to the board on screen, and how one board hands
//! over to the next.
//!
//! Every board, the same match's loaded again included, is entered afresh
//! once the game is left, so what a board alone knows is forgotten then: a
//! gesture under way, the view the page was last told of, the readout a
//! finger left. A resource says so where it is set up, with
//! [`BoardScopeExt::init_board_resource`], rather than on a list kept
//! beside the exit. One that tells the page what it lets go of is set up as
//! any other resource, with a system of its own on that exit.
//!
//! The game is left in three phases, [`BoardExit`]: first each feature
//! writes what the board leaves behind into its part of what is carried
//! ([`HandedTurn`], [`KeptFollow`], [`KeptJump`]), then what the board was
//! showing is taken off it, then the board's own resources are put back.
//! It is entered in four, [`BoardEnter`]: the board is opened, what its
//! load made ready is laid in place, the board is built from it, and, when
//! it is the same match sent again, it is given back what the board before
//! it carried. Whether it is is decided once, as its load begins (see
//! [`crate::loading`]).
//!
//! What is carried is for the board after, should that be the same match
//! sent again, as after a reconnect. Each part is written by one feature as
//! the game is left, and read back by the same feature as a board that
//! keeps its view is entered. Any other board takes none of it, and the
//! next board left writes it afresh.
//!
//! What a match knows, which a board sent again for the same match keeps,
//! is forgotten later, as another match's load begins: such a resource is
//! set up with [`init_match_resource`], and forgotten in [`ForgetMatch`].
//! That scope lives in `awbrn-bevy`, whose plugins set up resources of a
//! match too.
//!
//! [`init_match_resource`]: awbrn_bevy::match_scope::MatchScopeExt::init_match_resource
//! [`ForgetMatch`]: awbrn_bevy::match_scope::ForgetMatch

use bevy::ecs::component::Mutable;
use bevy::prelude::*;

use super::AppState;
use super::view::ViewTransform;
use awvm::semantic::PlayerId;

/// The phases of letting go of the board on screen, as the game is left.
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum BoardExit {
    /// Each feature writes what the board leaves behind into its part of
    /// what is carried ([`HandedTurn`], [`KeptFollow`], [`KeptJump`]),
    /// reading the board as it stands.
    Carry,
    /// What the board was showing is taken off it: its beats, effects,
    /// marks and routes, and what they held. It takes the world, so it has
    /// the phase to itself.
    Clear,
    /// The board's own resources are put back.
    Forget,
}

/// The phases of entering a board.
#[derive(SystemSet, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum BoardEnter {
    /// The board is the one on screen, and the page is told so.
    Open,
    /// What its load made ready is put in place: its map, its sight, and
    /// what the board is built from. Nothing before reads it.
    Lay,
    /// The board is built from what its load left, tearing down the one
    /// before it. It is entered in the same frame, so no frame shows the
    /// ground bare.
    Build,
    /// A board that is the same match sent again takes what the board
    /// before it carried. Runs for such a board only.
    Restore,
}

/// Order the phases of leaving and entering a board, and hold what one
/// board carries to the next.
pub(crate) fn configure_board_phases(app: &mut App) -> &mut App {
    app.init_resource::<HandedTurn>()
        .init_resource::<KeptFollow>()
        .init_resource::<KeptJump>()
        .configure_sets(
            OnExit(AppState::InGame),
            (BoardExit::Carry, BoardExit::Clear, BoardExit::Forget).chain(),
        )
        .configure_sets(
            OnEnter(AppState::InGame),
            (
                BoardEnter::Open,
                BoardEnter::Lay,
                BoardEnter::Build,
                BoardEnter::Restore.run_if(crate::loading::board_is_a_reload),
            )
                .chain(),
        )
}

/// The turn a board hands to the board that replaces it.
#[derive(Resource, Debug, Default, Clone, PartialEq)]
pub(crate) struct HandedTurn {
    /// Whose turn the live match was last seen on.
    pub(crate) turn_before: Option<PlayerId>,
    /// The day of that turn: the same seat on a later day is a turn of
    /// theirs that came round again while the board was away.
    pub(crate) day_before: Option<u64>,
    /// The player's turn had begun and was not yet framed.
    pub(crate) turn_pending: bool,
    /// The player had taken the camera while another seat played.
    pub(crate) camera_taken: bool,
    /// The player had taken the camera as their turn came, which is then
    /// not framed.
    pub(crate) taken_as_turn_came: bool,
}

/// The follow a board hands to the board that replaces it.
#[derive(Resource, Debug, Default, Clone, PartialEq)]
pub(crate) struct KeptFollow {
    /// The seat whose moves the player stopped following, for the rest of
    /// its turn.
    pub(crate) stopped: Option<PlayerId>,
}

/// The jump a board hands to the board that replaces it: the whole map
/// left open, and the view Back returns to.
#[derive(Resource, Debug, Default, Clone, Copy, PartialEq)]
pub(crate) struct KeptJump {
    /// The view the whole map was opened from, when it is open.
    pub(crate) whole_map_left: Option<Rect>,
    /// The view Back returns to.
    pub(crate) back_to: Option<ViewTransform>,
    /// Whether the board was brought up to the touch floor already: the
    /// view kept was, or was zoomed out from it since. Checked again, a
    /// whole map kept open would be zoomed up off its fit, and closed.
    pub(crate) touch_floor_checked: bool,
}

/// Sets up resources for the board on screen, each forgotten as the game is
/// left.
pub(crate) trait BoardScopeExt {
    /// Set up `R` for the board on screen: it is put back to its default
    /// as the game is left.
    ///
    /// Two plugins may each set up the same resource. Each adds a reset of
    /// its own, and putting a resource back to its default twice is the same
    /// as doing so once. Nothing is to be ordered against the reset itself:
    /// Bevy refuses to order against a system a schedule holds twice. What
    /// must read the board before it is forgotten runs in
    /// [`BoardExit::Carry`].
    fn init_board_resource<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self;
}

impl BoardScopeExt for App {
    fn init_board_resource<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self {
        self.init_resource::<R>().add_systems(
            OnExit(AppState::InGame),
            reset_board_resource::<R>.in_set(BoardExit::Forget),
        )
    }
}

fn reset_board_resource<R: Resource<Mutability = Mutable> + Default>(mut resource: ResMut<R>) {
    *resource = R::default();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Resource, Debug, Default, PartialEq)]
    struct Seen(Option<u8>);

    #[derive(Resource, Debug, Default, PartialEq)]
    struct Told(Option<u8>);

    /// A board on screen that has seen 3 and been told 4.
    fn in_game_app() -> App {
        let mut app = App::new();
        app.add_plugins(bevy::state::app::StatesPlugin)
            .init_state::<AppState>()
            .init_board_resource::<Seen>()
            .init_board_resource::<Told>()
            // Put back to its default by a second plugin too.
            .init_board_resource::<Told>();
        enter(&mut app, AppState::InGame);
        app.insert_resource(Seen(Some(3)));
        app.insert_resource(Told(Some(4)));
        app
    }

    fn enter(app: &mut App, state: AppState) {
        app.world_mut()
            .resource_mut::<NextState<AppState>>()
            .set(state);
        app.update();
    }

    #[test]
    fn nothing_is_forgotten_while_the_board_is_on_screen() {
        let mut app = in_game_app();
        app.update();
        assert_eq!(*app.world().resource::<Seen>(), Seen(Some(3)));
        assert_eq!(*app.world().resource::<Told>(), Told(Some(4)));
    }

    #[test]
    fn what_a_board_alone_knows_is_forgotten_as_the_game_is_left() {
        let mut app = in_game_app();
        enter(&mut app, AppState::Loading);
        assert_eq!(*app.world().resource::<Seen>(), Seen(None));
    }

    #[derive(Resource, Debug, Default, PartialEq)]
    struct Carried(Option<u8>, Option<u8>);

    #[test]
    fn what_the_board_leaves_is_read_before_anything_of_it_is_forgotten() {
        let mut app = in_game_app();
        configure_board_phases(&mut app);
        // A clean-up of its own, as a feature that lets go of the board has,
        // and a carry that reads what it lets go of: added in that order.
        app.init_resource::<Carried>()
            .add_systems(
                OnExit(AppState::InGame),
                (|mut told: ResMut<Told>| told.0 = None).in_set(BoardExit::Forget),
            )
            .add_systems(
                OnExit(AppState::InGame),
                (|seen: Res<Seen>, told: Res<Told>, mut carried: ResMut<Carried>| {
                    *carried = Carried(seen.0, told.0);
                })
                .in_set(BoardExit::Carry),
            );
        enter(&mut app, AppState::Loading);
        assert_eq!(
            *app.world().resource::<Carried>(),
            Carried(Some(3), Some(4))
        );
        assert_eq!(*app.world().resource::<Seen>(), Seen(None));
        assert_eq!(*app.world().resource::<Told>(), Told(None));
    }

    #[test]
    fn a_resource_set_up_for_the_board_twice_is_forgotten_as_once() {
        let mut app = in_game_app();
        enter(&mut app, AppState::Loading);
        assert_eq!(*app.world().resource::<Told>(), Told(None));

        // The next board is told its own, and forgets it in turn.
        enter(&mut app, AppState::InGame);
        app.insert_resource(Told(Some(5)));
        app.update();
        assert_eq!(*app.world().resource::<Told>(), Told(Some(5)));
        enter(&mut app, AppState::Loading);
        assert_eq!(*app.world().resource::<Told>(), Told(None));
    }
}
