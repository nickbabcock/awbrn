use crate::results::{MatchResults, SeatExits, match_results};
use crate::review::Boundary;
use awbrn_game::{
    AcceptedTransition, Authority, CommandError, GameCommand, GameSetup, PlayerId,
    ReplayEventError, ServerUnitId, SetupError, StoredActionEvent,
};
use awbrn_map::Pos;
use awbrn_types::{PlayerFaction, Unit};
use awvm::semantic::{
    Audience, AwbwVisibility, Observation, ObservedTransition, Settings, observe,
    observe_transition,
};

/// Whether somebody who holds no seat in a match sees its board.
///
/// The one rule every path a watcher reads through consults: the opening
/// board, each action, a moment read back and a run of the log. A fogged
/// match shows a watcher nothing but the map, because the public projection
/// of a fogged board would still say where every army's units stand.
pub(crate) fn watchers_see_board(settings: &Settings) -> bool {
    !settings.fog
}

/// Who is asking to see a match: a seat, or somebody holding none.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Viewer {
    /// The player in this seat, who sees what their team sees.
    Seat(PlayerId),
    /// Somebody who holds no seat, who sees the public board when the match
    /// shows watchers one, and nothing when it does not.
    Watcher,
}

impl From<PlayerId> for Viewer {
    fn from(player: PlayerId) -> Self {
        Self::Seat(player)
    }
}

/// A seat's slot, or none for somebody who holds no seat, as a host names a
/// viewer.
impl From<Option<u8>> for Viewer {
    fn from(slot: Option<u8>) -> Self {
        slot.map_or(Self::Watcher, |slot| Self::Seat(PlayerId(slot)))
    }
}

/// One action as each audience is entitled to see it.
#[derive(Clone, Debug)]
pub struct ObservedStep {
    /// Every seat's own projection, in slot order.
    pub seats: Vec<(PlayerId, ObservedTransition)>,
    /// The projection for somebody who holds no seat. A fogged match shows
    /// them nothing, so it has none.
    pub public: Option<ObservedTransition>,
}

impl ObservedStep {
    /// The projection one viewer is entitled to: their seat's own, or the
    /// public one when they hold no seat.
    pub fn for_viewer(&self, viewer: Viewer) -> Option<&ObservedTransition> {
        match viewer {
            Viewer::Seat(player) => self
                .seats
                .iter()
                .find(|(seat, _)| *seat == player)
                .map(|(_, transition)| transition),
            Viewer::Watcher => self.public.as_ref(),
        }
    }
}

/// Authoritative game server driven by AWVM.
///
/// A clone is a position a caller can return to.
#[derive(Clone, Debug)]
pub struct GameServer {
    authority: Authority,
    exits: SeatExits,
    /// How many actions have been taken since the opening.
    actions: usize,
    /// The seat whose action the match last took, `None` at the opening.
    last_actor: Option<PlayerId>,
}

impl GameServer {
    /// Create a new game server with the given configuration.
    pub fn new(setup: GameSetup) -> Result<Self, SetupError> {
        let authority = Authority::new(&setup)?;
        Ok(Self {
            authority,
            exits: SeatExits::default(),
            actions: 0,
            last_actor: None,
        })
    }

    /// Submit a command from a player. Returns what each audience is shown
    /// of it on success.
    pub fn submit_command(
        &mut self,
        player: PlayerId,
        command: GameCommand,
    ) -> Result<ObservedStep, CommandError> {
        let transition = self.authority.execute(player, &command)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        self.took(player);
        Ok(self.observe_step(&transition))
    }

    /// Take one stored action: what every replay does before it projects
    /// the action for anybody, or for nobody.
    fn advance(
        &mut self,
        event: &StoredActionEvent,
    ) -> Result<AcceptedTransition, ReplayEventError> {
        let transition =
            self.authority
                .execute_recorded(event.player, &event.command, &event.random)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        self.took(event.player);
        Ok(transition)
    }

    /// Count an action the authority took, live or replayed, and whose it was.
    fn took(&mut self, player: PlayerId) {
        self.actions += 1;
        self.last_actor = Some(player);
    }

    /// Replay one stored action and project it for nobody.
    pub(crate) fn replay_stored_action_event(
        &mut self,
        event: &StoredActionEvent,
    ) -> Result<(), ReplayEventError> {
        self.advance(event).map(drop)
    }

    /// Replay one stored action and return the same typed projections that a
    /// live submission produces.
    pub fn replay_stored_action_event_observations(
        &mut self,
        event: &StoredActionEvent,
    ) -> Result<ObservedStep, ReplayEventError> {
        let transition = self.advance(event)?;
        Ok(self.observe_step(&transition))
    }

    /// Replay one stored action and return one viewer's projection of it, the
    /// same one [`Self::replay_stored_action_event_observations`] returns for
    /// them, without projecting it for anybody else: a seat's own, or the
    /// public one, which a match that does not
    /// [show watchers](Self::shows_watchers) its board does not have. A seat
    /// must play in the match.
    pub(crate) fn replay_stored_action_event_for(
        &mut self,
        event: &StoredActionEvent,
        viewer: Viewer,
    ) -> Result<Option<ObservedTransition>, ReplayEventError> {
        let transition = self.advance(event)?;
        Ok(self.observe_transition_for(&transition, viewer))
    }

    /// The action just taken as every audience is entitled to see it: each
    /// seat in slot order, and the public.
    fn observe_step(&self, transition: &AcceptedTransition) -> ObservedStep {
        let seats = self
            .authority
            .players()
            .filter_map(|player| {
                let seen = self.observe_transition_for(transition, Viewer::Seat(player))?;
                Some((player, seen))
            })
            .collect();
        ObservedStep {
            seats,
            public: self.observe_transition_for(transition, Viewer::Watcher),
        }
    }

    /// The action just taken as one viewer is entitled to see it.
    fn observe_transition_for(
        &self,
        transition: &AcceptedTransition,
        viewer: Viewer,
    ) -> Option<ObservedTransition> {
        let recipient;
        let audience = match viewer {
            // Somebody the match does not seat is shown nothing as a seat.
            Viewer::Seat(player) if !self.has_player(player) => return None,
            Viewer::Seat(player) => {
                recipient = self.authority.player(player);
                Audience::Seat(&recipient)
            }
            Viewer::Watcher if self.shows_watchers() => Audience::Public,
            Viewer::Watcher => return None,
        };
        Some(
            observe_transition(
                &AwbwVisibility,
                &transition.prior,
                self.authority.state(),
                &transition.events,
                audience,
            )
            .expect("an authoritative transition projects for every server player and the public"),
        )
    }

    /// Return the opening observation for every player in slot order.
    pub fn player_observations(&self) -> Vec<(PlayerId, Observation)> {
        self.authority
            .players()
            .filter_map(|player| Some((player, self.player_observation(player)?)))
            .collect()
    }

    /// Return results for a finished non-cancelled match.
    pub fn results(&self) -> Option<MatchResults> {
        match_results(self.authority.state(), &self.exits)
    }

    /// The seat whose turn is open, or `None` once the match is over.
    ///
    /// The host asks this to find out whether it owes a turn to a seat it
    /// plays itself. A finished match owes nobody a turn, which is why the
    /// answer is one value rather than a slot and a phase the caller has to
    /// read together.
    pub fn active_player(&self) -> Option<PlayerId> {
        let state = self.authority.state();
        if matches!(state.match_state, awvm::semantic::Match::Finished { .. }) {
            return None;
        }
        let active = &state.turn.active_player;
        self.authority
            .players()
            .find(|player| self.authority.player(*player) == *active)
    }

    /// How many actions the match has taken, which is the boundary it stands
    /// at: the opening is boundary 0, and action `k` reaches boundary `k`.
    pub fn action_count(&self) -> usize {
        self.actions
    }

    /// The boundary the match stands at, as its outline describes it: a
    /// live action and a replayed one are described by the same server, so
    /// what a page is told as an action lands is what the outline says of it.
    pub fn boundary(&self) -> Boundary {
        Boundary {
            day: self.authority.state().turn.day,
            acting_slot: self.last_actor.map(|player| player.0),
            active_slot: self.active_player().map(|player| player.0),
        }
    }

    /// The authoritative position.
    ///
    /// For a host that has to spell a command against the true board, which a
    /// server-played seat does. A recipient's own board is
    /// [`Self::player_observation`], and nothing that answers a client may
    /// read this one.
    pub fn state(&self) -> &awvm::semantic::State {
        self.authority.state()
    }

    /// Get the typed recipient-safe state used by presentation clients.
    pub fn player_observation(&self, player: PlayerId) -> Option<Observation> {
        let recipient = self.authority.player(player);
        self.authority.state().find_player(&recipient)?;
        observe(&AwbwVisibility, self.authority.state(), &recipient).ok()
    }

    /// Whether somebody who holds no seat sees this match's board: the rule
    /// every one of [`Viewer::Watcher`]'s answers is read under.
    pub fn shows_watchers(&self) -> bool {
        watchers_see_board(&self.authority.state().settings)
    }

    /// The board as somebody who holds no seat may see it.
    ///
    /// That is the public projection, which is the same whichever seat is
    /// asked about and holds nothing only a team may know: no hidden Sub or
    /// Stealth, no cargo, and no HP a commander hides. A match that does not
    /// [show watchers](Self::shows_watchers) its board has none.
    pub fn spectator_observation(&self) -> Option<Observation> {
        if !self.shows_watchers() {
            return None;
        }
        match observe(&AwbwVisibility, self.authority.state(), Audience::Public) {
            Ok(observation) => Some(observation),
            Err(error) => {
                tracing::error!(%error, "failed to project the public board");
                None
            }
        }
    }

    /// The board one viewer is entitled to see: a seat's own projection, or
    /// [`Self::spectator_observation`] for a watcher. `None` for a seat that
    /// does not play in the match, and for a watcher of a match that shows
    /// watchers nothing.
    pub fn observation_for(&self, viewer: Viewer) -> Option<Observation> {
        match viewer {
            Viewer::Seat(player) => self.player_observation(player),
            Viewer::Watcher => self.spectator_observation(),
        }
    }

    pub fn has_player(&self, player: PlayerId) -> bool {
        self.authority
            .state()
            .find_player(&self.authority.player(player))
            .is_some()
    }

    /// Every random token drawn by AWVM since this server was created.
    pub fn recorded_random(&self) -> &[awvm::random::RandomToken] {
        self.authority.random_tokens()
    }

    /// Random tokens drawn while executing the most recently accepted command.
    pub fn last_random(&self) -> &[awvm::random::RandomToken] {
        self.authority.last_random_tokens()
    }

    /// Spawn a unit into the game world. Returns the assigned [`ServerUnitId`].
    pub fn spawn_unit(
        &mut self,
        position: Pos,
        unit_type: Unit,
        faction: PlayerFaction,
    ) -> ServerUnitId {
        let id = ServerUnitId(
            self.authority
                .state()
                .next_unit_id
                .expect("server states allocate unit ids")
                .into(),
        );
        self.authority
            .spawn_unit(id, position, unit_type, faction, true);
        id
    }
}
