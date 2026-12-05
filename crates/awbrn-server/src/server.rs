use crate::results::{MatchResults, SeatExits, match_results};
use crate::view::{self, CommandResult, PlayerView, SpectatorView};
use awbrn_game::{
    Authority, CommandError, GameCommand, GameSetup, PlayerId, ReplayEventError, ServerUnitId,
    SetupError, StoredActionEvent,
};
use awbrn_map::Pos;
use awbrn_types::{PlayerFaction, Unit};
use awvm::semantic::{AwbwVisibility, Observation, ObservedTransition, observe, observe_public};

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
    pub fn for_viewer(&self, viewer: Option<PlayerId>) -> Option<&ObservedTransition> {
        match viewer {
            Some(player) => self
                .seats
                .iter()
                .find(|(seat, _)| *seat == player)
                .map(|(_, transition)| transition),
            None => self.public.as_ref(),
        }
    }
}

/// Authoritative game server driven by AWVM.
///
/// A clone is a position a caller can return to. It copies the recipient ID
/// allocators as well as the board, so a unit an opponent was shown keeps the
/// opaque ID it was shown under.
#[derive(Clone, Debug)]
pub struct GameServer {
    authority: Authority,
    unit_ids: view::RecipientUnitIds,
    exits: SeatExits,
}

impl GameServer {
    /// Create a new game server with the given configuration.
    pub fn new(setup: GameSetup) -> Result<Self, SetupError> {
        let authority = Authority::new(&setup)?;
        Ok(Self {
            authority,
            unit_ids: view::RecipientUnitIds::default(),
            exits: SeatExits::default(),
        })
    }

    /// Submit a command from a player. Returns per-player updates on success.
    pub fn submit_command(
        &mut self,
        player: PlayerId,
        command: GameCommand,
    ) -> Result<CommandResult, CommandError> {
        let transition = self.authority.execute(player, &command)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        Ok(view::build_command_result(
            &self.authority,
            &transition,
            &mut self.unit_ids,
        ))
    }

    pub(crate) fn replay_stored_action_event(
        &mut self,
        event: &StoredActionEvent,
    ) -> Result<(), ReplayEventError> {
        let transition =
            self.authority
                .execute_recorded(event.player, &event.command, &event.random)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        // Discard the result, but advance recipient ID allocators. This keeps
        // opaque IDs equal between replay and live servers. Nobody is answered,
        // so the public projection, which allocates nothing, is not built.
        view::build_seat_results(&self.authority, &transition, &mut self.unit_ids);
        Ok(())
    }

    /// Replay one stored action and return the same typed projections that a
    /// live submission produces.
    pub fn replay_stored_action_event_observations(
        &mut self,
        event: &StoredActionEvent,
    ) -> Result<ObservedStep, ReplayEventError> {
        let transition =
            self.authority
                .execute_recorded(event.player, &event.command, &event.random)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        let result = view::build_command_result(&self.authority, &transition, &mut self.unit_ids);
        Ok(ObservedStep {
            seats: result.observed_transitions,
            public: result.public_transition,
        })
    }

    /// Replay one stored action and return one seat's projection of it, the
    /// same one [`Self::replay_stored_action_event_observations`] returns for
    /// that seat, without projecting it for anybody else. `player` must play
    /// in the match.
    ///
    /// The recipient ID allocators are not advanced, so a server replayed this
    /// way answers only for observations from here on: it is for a copy that
    /// is thrown away afterwards, never one a match goes on from.
    pub(crate) fn replay_stored_action_event_observation(
        &mut self,
        event: &StoredActionEvent,
        player: PlayerId,
    ) -> Result<awvm::semantic::ObservedTransition, ReplayEventError> {
        let transition =
            self.authority
                .execute_recorded(event.player, &event.command, &event.random)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        let recipient = self.authority.player(player);
        Ok(awvm::semantic::observe_transition(
            &AwbwVisibility,
            &transition.prior,
            self.authority.state(),
            &transition.events,
            &recipient,
        )
        .expect("an authoritative transition projects for every server player"))
    }

    /// Replay one stored action and return its public projection, the one
    /// [`Self::replay_stored_action_event_observations`] returns for somebody
    /// who holds no seat, without projecting it for any seat. The caller
    /// decides whether the match shows a watcher anything: a fogged match
    /// shows them nothing.
    ///
    /// Like [`Self::replay_stored_action_event_observation`], the recipient ID
    /// allocators are not advanced, so it is only for a copy that is thrown
    /// away afterwards.
    pub(crate) fn replay_stored_action_event_public_observation(
        &mut self,
        event: &StoredActionEvent,
    ) -> Result<ObservedTransition, ReplayEventError> {
        let transition =
            self.authority
                .execute_recorded(event.player, &event.command, &event.random)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        Ok(awvm::semantic::observe_transition_public(
            &AwbwVisibility,
            &transition.prior,
            self.authority.state(),
            &transition.events,
        )
        .expect("an authoritative transition projects for the public"))
    }

    /// Replay one stored action and project it for nobody.
    ///
    /// Like [`Self::replay_stored_action_event_observation`], the recipient ID
    /// allocators are not advanced: it is for a copy brought up to the start
    /// of a run and thrown away afterwards, which reads nothing of the actions
    /// before the run.
    pub(crate) fn replay_stored_action_event_unprojected(
        &mut self,
        event: &StoredActionEvent,
    ) -> Result<(), ReplayEventError> {
        let transition =
            self.authority
                .execute_recorded(event.player, &event.command, &event.random)?;
        self.exits
            .observe(self.authority.state(), &transition.events);
        Ok(())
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

    /// Get the full visible state for a player (for initial load or reconnection).
    pub fn player_view(&mut self, player: PlayerId) -> Option<PlayerView> {
        view::build_player_view(&self.authority, &mut self.unit_ids, player)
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

    /// The board as somebody who holds no seat may see it.
    ///
    /// That is the public projection, which is the same whichever seat is
    /// asked about and holds nothing only a team may know: no hidden Sub or
    /// Stealth, no cargo, and no HP a commander hides. A fogged match has
    /// none, because it would show a watcher nothing but the map.
    pub fn spectator_observation(&self) -> Option<Observation> {
        let state = self.authority.state();
        if state.settings.fog {
            return None;
        }
        match observe_public(&AwbwVisibility, state) {
            Ok(observation) => Some(observation),
            Err(error) => {
                tracing::error!(%error, "failed to project the public board");
                None
            }
        }
    }

    /// [`Self::spectator_observation`] in the compatibility vocabulary.
    pub fn spectator_view(&self) -> Option<SpectatorView> {
        self.spectator_observation()
            .map(|observation| view::build_spectator_view(&self.authority, &observation))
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
