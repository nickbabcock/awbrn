//! Resources that belong to the match on screen, and are forgotten as the
//! next is begun.
//!
//! A board is built anew for each match, but what is drawn on it is read
//! from resources a board outlives: the owner each seat last saw on a fogged
//! property, the seats and the seat it is drawn for, their funds, its
//! weather. Each is the last match's until the next sets its own, and a
//! match that sets none of them, such as the map of a fogged match somebody
//! only watches, would draw the last match's. A resource says so where it is
//! set up, with [`MatchScopeExt`], rather than on a list kept where a match
//! is begun.
//!
//! The match is forgotten by running [`ForgetMatch`], as the load of another
//! match begins. A board of the same match loaded again keeps all of it.

use bevy::ecs::component::Mutable;
use bevy::ecs::schedule::ScheduleLabel;
use bevy::prelude::*;

/// Forget the match on screen, as the load of another begins.
///
/// Each resource of the match is put back by a system of its own here, set
/// up by the plugin that owns it. One that is let go of some other way, such
/// as removed outright, is a system here too.
#[derive(ScheduleLabel, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ForgetMatch;

/// Sets up resources for the match on screen, each forgotten in
/// [`ForgetMatch`].
pub trait MatchScopeExt {
    /// Set up `R` for the match on screen: it is put back to its default as
    /// the next match is begun.
    fn init_match_resource<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self;

    /// Forget `R` with the match on screen, for a resource that a match's load
    /// sets up rather than a plugin: it is put back to its default as the
    /// next match is begun, when a match set it up.
    ///
    /// Two plugins may each forget the same resource. Each adds a reset of
    /// its own, and putting a resource back to its default twice is the same
    /// as doing so once. Nothing is to be ordered against the reset: Bevy
    /// refuses to order against a system a schedule holds twice.
    fn forget_with_match<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self;
}

impl MatchScopeExt for App {
    fn init_match_resource<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self {
        self.init_resource::<R>().forget_with_match::<R>()
    }

    fn forget_with_match<R: Resource<Mutability = Mutable> + Default>(&mut self) -> &mut Self {
        self.add_systems(ForgetMatch, reset_match_resource::<R>)
    }
}

fn reset_match_resource<R: Resource<Mutability = Mutable> + Default>(resource: Option<ResMut<R>>) {
    if let Some(mut resource) = resource {
        *resource = R::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Resource, Debug, Default, PartialEq)]
    struct Seen(Option<u8>);

    #[derive(Resource, Debug, Default, PartialEq)]
    struct Loaded(Option<u8>);

    #[derive(Resource, Debug, Default, PartialEq)]
    struct Kept(Option<u8>);

    fn app() -> App {
        let mut app = App::new();
        app.init_match_resource::<Seen>()
            // Forgotten by a second plugin too.
            .forget_with_match::<Seen>()
            .forget_with_match::<Loaded>()
            .init_resource::<Kept>();
        app.insert_resource(Seen(Some(3)))
            .insert_resource(Kept(Some(4)));
        app
    }

    #[test]
    fn nothing_is_forgotten_until_the_next_match_is_begun() {
        let mut app = app();
        app.update();
        assert_eq!(*app.world().resource::<Seen>(), Seen(Some(3)));
    }

    #[test]
    fn what_a_match_alone_knows_is_forgotten_as_the_next_is_begun() {
        let mut app = app();
        app.world_mut().run_schedule(ForgetMatch);
        assert_eq!(*app.world().resource::<Seen>(), Seen(None));
        assert_eq!(*app.world().resource::<Kept>(), Kept(Some(4)));
    }

    #[test]
    fn a_resource_no_match_set_up_is_not_set_up_by_forgetting_it() {
        let mut app = app();
        app.world_mut().run_schedule(ForgetMatch);
        assert!(!app.world().contains_resource::<Loaded>());

        app.insert_resource(Loaded(Some(5)));
        app.world_mut().run_schedule(ForgetMatch);
        assert_eq!(*app.world().resource::<Loaded>(), Loaded(None));
    }
}
