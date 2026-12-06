//! Resources that belong to the board on screen, and are forgotten with it.
//!
//! Every board, the same match's loaded again included, is entered afresh
//! once the game is left, so what a board alone knows is forgotten then: a
//! gesture under way, the view the page was last told of, the readout a
//! finger left. A resource says so where it is set up, with
//! [`BoardScopeExt::init_board_resource`], rather than on a list kept
//! beside the exit.
//!
//! One that keeps part of itself for the next board, or tells the page what
//! it lets go of, is set up as any other resource, with a system of its own
//! on that exit. So is what the next board takes over, such as a reload's
//! turn.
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

/// Sets up resources for the board on screen, each forgotten as the game is
/// left.
pub(crate) trait BoardScopeExt {
    /// Set up `R` for the board on screen: it is put back to its default
    /// as the game is left.
    ///
    /// Two plugins may each set up the same resource. Each adds a reset of
    /// its own, and putting a resource back to its default twice is the same
    /// as doing so once. Nothing is to be ordered against the reset: Bevy
    /// refuses to order against a system a schedule holds twice.
    fn init_board_resource<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self;
}

impl BoardScopeExt for App {
    fn init_board_resource<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self {
        self.init_resource::<R>()
            .add_systems(OnExit(AppState::InGame), reset_board_resource::<R>)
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
