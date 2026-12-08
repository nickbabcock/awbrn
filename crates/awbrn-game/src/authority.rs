//! Adapter between the server's compatibility vocabulary and authoritative
//! AWVM state, commands, events, and replay randomness.

use std::collections::HashMap;

use awbrn_map::AwbrnMap;
use awbrn_types::{PlayerFaction, Unit as ServerUnit};
use awvm::event::{AttackTarget, Event};
use awvm::random::{RandomToken, Recording};
use awvm::ruleset::profile;
use awvm::semantic::{
    AwbwVisibility, Concealment, Location, PlayerId, Pos, State, Unit, UnitAction, UnitId,
    Viewpoint, Visibility,
};
use awvm::transition::{
    Command, ExecuteError, ExecuteOutcome, Withdrawal, execute, execute_with, withdraw,
    withdraw_with,
};

use crate::command::{GameCommand, PostMoveAction};
use crate::error::CommandError;
use crate::player::PlayerId as ServerPlayerId;
use crate::unit_id::ServerUnitId;
use crate::{GameSetup, SetupError, faction_players, state_from_setup};

/// Cloning an authority copies the whole position, including the recording of
/// the entropy it has drawn. A clone therefore plays on exactly as the
/// original would, which is what lets a caller keep a position it can come
/// back to instead of replaying a match from its first action.
#[derive(Clone, Debug)]
pub struct Authority {
    state: State,
    entropy: Recording<GameRng>,
    last_random: Vec<RandomToken>,
    faction_players: HashMap<PlayerFaction, PlayerId>,
    player_factions: Vec<PlayerFaction>,
    map: AwbrnMap,
}

#[derive(Debug)]
pub struct AcceptedTransition {
    pub prior: State,
    pub events: Vec<Event>,
}

impl AcceptedTransition {
    /// Project this transition for one recipient.
    ///
    /// `authority` must be the same [`Authority`] that produced the transition,
    /// and it must have executed no command since. The projection reads the
    /// authority's current state as the post-state, so a later command makes
    /// the result describe a transition that never happened.
    pub fn observe(
        &self,
        authority: &Authority,
        recipient: &PlayerId,
    ) -> Result<awvm::semantic::ObservedTransition, awvm::semantic::ObserveError> {
        awvm::semantic::observe_transition(
            &awvm::semantic::AwbwVisibility,
            &self.prior,
            authority.state(),
            &self.events,
            recipient,
        )
    }
}

impl Authority {
    pub fn new(setup: &GameSetup) -> Result<Self, SetupError> {
        let faction_players = faction_players(setup);
        Ok(Self {
            state: state_from_setup(setup)?,
            entropy: Recording::new(GameRng::from_seed(setup.rng_seed)),
            last_random: Vec::new(),
            faction_players,
            player_factions: setup.players.iter().map(|player| player.faction).collect(),
            map: setup.map.clone(),
        })
    }

    pub fn execute(
        &mut self,
        player: ServerPlayerId,
        command: &GameCommand,
    ) -> Result<AcceptedTransition, CommandError> {
        if let Some(cause) = withdrawal(command) {
            let tape_start = self.entropy.tokens().len();
            let leaving = player_id(player);
            let outcome = withdraw_with(&self.state, &leaving, cause, &mut self.entropy);
            let transition = self.accept(outcome, &leaving)?;
            self.last_random = self.entropy.tokens()[tape_start..].to_vec();
            return Ok(transition);
        }
        let acting = player_id(player);
        let commands = commands(player, command, &self.state)?;
        let tape_start = self.entropy.tokens().len();
        let entropy_before = self.entropy.clone();
        let mut prior = None;
        let mut events = Vec::new();

        for command in commands {
            let context = command.clone();
            match execute_with(&self.state, command, &mut self.entropy) {
                Ok(ExecuteOutcome::Accepted(execution)) => {
                    let previous = std::mem::replace(&mut self.state, execution.state);
                    prior.get_or_insert(previous);
                    let trapped = trapped(&execution.events);
                    events.extend(execution.events);
                    if trapped {
                        break;
                    }
                }
                Ok(ExecuteOutcome::Rejected(violation)) => {
                    if prior
                        .as_ref()
                        .is_some_and(|before| uncovered(before, &acting, &violation))
                    {
                        break;
                    }
                    if let Some(prior) = prior {
                        self.state = prior;
                    }
                    self.entropy = entropy_before;
                    return Err(command_error(&context, violation));
                }
                Err(error) => {
                    if let Some(prior) = prior {
                        self.state = prior;
                    }
                    self.entropy = entropy_before;
                    return Err(execute_error(error));
                }
            }
        }

        self.last_random = self.entropy.tokens()[tape_start..].to_vec();
        Ok(AcceptedTransition {
            prior: prior.expect("every server command lowers to at least one AWVM command"),
            events,
        })
    }

    pub fn execute_recorded(
        &mut self,
        player: ServerPlayerId,
        command: &GameCommand,
        random: &[RandomToken],
    ) -> Result<AcceptedTransition, CommandError> {
        if let Some(cause) = withdrawal(command) {
            let leaving = player_id(player);
            let outcome = withdraw(&self.state, &leaving, cause, random);
            // A recorded withdrawal must read the whole tape it was given, the
            // same as any other recorded command. Nothing has touched the state
            // yet, so a short read stops before the seat leaves.
            if let Ok(ExecuteOutcome::Accepted(execution)) = &outcome
                && execution.random_consumed != random.len()
            {
                return Err(CommandError::InvalidAction {
                    reason: format!(
                        "recorded command consumed {} of {} random tokens",
                        execution.random_consumed,
                        random.len()
                    ),
                });
            }
            let transition = self.accept(outcome, &leaving)?;
            self.last_random = random.to_vec();
            return Ok(transition);
        }
        let acting = player_id(player);
        let commands = commands(player, command, &self.state)?;
        let mut consumed = 0;
        let mut prior = None;
        let mut events = Vec::new();
        for command in commands {
            match execute(&self.state, command.clone(), &random[consumed..]) {
                Ok(ExecuteOutcome::Accepted(execution)) => {
                    consumed += execution.random_consumed;
                    let previous = std::mem::replace(&mut self.state, execution.state);
                    prior.get_or_insert(previous);
                    let trapped = trapped(&execution.events);
                    events.extend(execution.events);
                    if trapped {
                        break;
                    }
                }
                Ok(ExecuteOutcome::Rejected(violation)) => {
                    if prior
                        .as_ref()
                        .is_some_and(|before| uncovered(before, &acting, &violation))
                    {
                        break;
                    }
                    if let Some(prior) = prior {
                        self.state = prior;
                    }
                    return Err(command_error(&command, violation));
                }
                Err(error) => {
                    if let Some(prior) = prior {
                        self.state = prior;
                    }
                    return Err(execute_error(error));
                }
            }
        }
        if consumed != random.len() {
            if let Some(prior) = prior {
                self.state = prior;
            }
            return Err(CommandError::InvalidAction {
                reason: format!(
                    "recorded command consumed {consumed} of {} random tokens",
                    random.len()
                ),
            });
        }
        self.last_random = random.to_vec();
        Ok(AcceptedTransition {
            prior: prior.expect("every server command lowers to at least one AWVM command"),
            events,
        })
    }

    /// Take the outcome of a host-decided exit, and keep the state it left.
    ///
    /// A withdrawal is one transition rather than a sequence, so there is no
    /// half-applied state to roll back: either the seat left or nothing
    /// happened. The rejection is reported against the resignation the seat
    /// asked for, which is the command a player would have sent to leave on
    /// their own turn.
    fn accept(
        &mut self,
        outcome: Result<ExecuteOutcome, ExecuteError>,
        leaving: &PlayerId,
    ) -> Result<AcceptedTransition, CommandError> {
        match outcome {
            Ok(ExecuteOutcome::Accepted(execution)) => {
                let prior = std::mem::replace(&mut self.state, execution.state);
                Ok(AcceptedTransition {
                    prior,
                    events: execution.events,
                })
            }
            Ok(ExecuteOutcome::Rejected(violation)) => Err(command_error(
                &Command::Resign {
                    player: leaving.clone(),
                },
                violation,
            )),
            Err(error) => Err(execute_error(error)),
        }
    }

    pub fn spawn_unit(
        &mut self,
        id: ServerUnitId,
        position: Pos,
        kind: ServerUnit,
        faction: PlayerFaction,
        active: bool,
    ) {
        let owner = self
            .faction_players
            .get(&faction)
            .and_then(|player| self.state.player_index(player))
            .unwrap_or_else(|| panic!("spawned unit faction {faction:?} has no player"));
        let id = unit_id(id);
        let profile = profile(kind);
        self.state.units.push(Unit {
            id,
            kind,
            owner,
            hp: 100,
            fuel: profile.max_fuel,
            ammo: profile.max_ammo,
            action: if active {
                UnitAction::Ready
            } else {
                UnitAction::Spent
            },
            concealment: Concealment::Exposed,
            location: Location::Board { position },
        });
        let next = id
            .get()
            .checked_add(1)
            .expect("server unit id exceeds AWVM's identifier domain");
        self.state.next_unit_id = Some(self.state.next_unit_id.unwrap_or(1).max(next));
    }

    pub fn random_tokens(&self) -> &[RandomToken] {
        self.entropy.tokens()
    }

    pub fn last_random_tokens(&self) -> &[RandomToken] {
        &self.last_random
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    pub fn map(&self) -> &AwbrnMap {
        &self.map
    }

    pub fn player_faction(&self, player: &PlayerId) -> Option<PlayerFaction> {
        player
            .as_str()
            .parse::<usize>()
            .ok()
            .and_then(|index| self.player_factions.get(index))
            .copied()
    }

    pub fn players(&self) -> impl Iterator<Item = ServerPlayerId> + '_ {
        (0..self.player_factions.len()).map(|index| ServerPlayerId(index as u8))
    }

    pub fn player(&self, player: ServerPlayerId) -> PlayerId {
        player_id(player)
    }
}

/// Whether a move just ran into a unit its player could not see.
///
/// A trap ends an order where it stops the unit, and whatever the order meant
/// to do next is not done (`spec/semantics/movement.md`, hidden-occupancy trap
/// execution). AWVM does that within one command. A move that unloads is two,
/// so the authority has to stop after the move itself. Going on to the unload
/// would either drop the cargo beside a tile the player never chose, or refuse
/// the whole order, and a refusal takes the trap back: the player would learn
/// that a hidden unit stood on the route without having run into it.
fn trapped(events: &[Event]) -> bool {
    events
        .iter()
        .any(|event| matches!(event, Event::MovementTrapped { .. }))
}

/// Whether `violation` refused the half of an order after a move because of a
/// unit that `player` could not see before the move, in `before`.
///
/// A transport that moves sees tiles it could not see when the order was
/// given, and a unit on one of them blocks the unload. Refusing the whole
/// order for it would take the move back too, so moving a transport and
/// unloading beside it would test any fogged tile next to anywhere it can
/// reach, for free. The move stands instead, as it would have had it been sent
/// on its own, and the unload is not made.
fn uncovered(before: &State, player: &PlayerId, violation: &awvm::violation::Violation) -> bool {
    let awvm::violation::Violation::DestinationOccupied { position } = *violation else {
        return false;
    };
    let Some(seat) = before.player_index(player) else {
        return false;
    };
    let view = AwbwVisibility.view(before, &before.player(seat).team);
    before
        .units
        .iter()
        .any(|unit| unit.location == Location::Board { position } && !view.unit(unit))
}

fn execute_error(error: ExecuteError) -> CommandError {
    CommandError::InvalidAction {
        reason: format!("AWVM execution failed: {error}"),
    }
}

fn command_error(command: &Command, violation: awvm::violation::Violation) -> CommandError {
    use awvm::violation::Violation;

    match violation {
        Violation::MatchFinished => CommandError::GameOver,
        Violation::WrongPhase { .. } | Violation::NotActivePlayer { .. } => {
            CommandError::NotYourTurn
        }
        Violation::UnitNotFound { unit }
        | Violation::UnitNotOnBoard { unit }
        | Violation::UnitNotOwned { unit, .. } => {
            CommandError::InvalidUnit(ServerUnitId(u64::from(unit.get())))
        }
        Violation::UnitAlreadyActed { unit } => {
            CommandError::UnitAlreadyActed(ServerUnitId(u64::from(unit.get())))
        }
        Violation::InsufficientFunds {
            required,
            available,
        } => CommandError::InsufficientFunds {
            cost: u32::try_from(required).unwrap_or(u32::MAX),
            available: u32::try_from(available).unwrap_or(u32::MAX),
        },
        Violation::InsufficientPower {
            required,
            available,
        } => CommandError::InsufficientPower {
            cost: u32::try_from(required).unwrap_or(u32::MAX),
            available: u32::try_from(available).unwrap_or(u32::MAX),
        },
        Violation::InvalidTarget { .. } if matches!(command, Command::ProduceUnit { .. }) => {
            CommandError::InvalidBuildLocation
        }
        Violation::DestinationOccupied { .. } if matches!(command, Command::ProduceUnit { .. }) => {
            CommandError::InvalidBuildLocation
        }
        violation @ (Violation::DestinationOccupied { .. } | Violation::PathOccupied { .. })
            if matches!(command, Command::Unload { .. } | Command::MoveJoin { .. }) =>
        {
            CommandError::InvalidAction {
                reason: format!("{violation:?}"),
            }
        }
        violation @ (Violation::PathOriginMismatch { .. }
        | Violation::PathNonAdjacent { .. }
        | Violation::PathRepeatedPosition { .. }
        | Violation::PathOutOfBounds { .. }
        | Violation::TerrainImpassable { .. }
        | Violation::PathOccupied { .. }
        | Violation::InsufficientMovement { .. }
        | Violation::InsufficientFuel { .. }
        | Violation::DestinationOccupied { .. }) => CommandError::InvalidPath {
            reason: format!("{violation:?}"),
        },
        violation => CommandError::InvalidAction {
            reason: format!("{violation:?}"),
        },
    }
}

/// The exit a wire command asks the host to make, when it asks for one.
///
/// Resignation is the one order a seat may send that AWVM's command surface
/// does not always carry. AWBW records a resignation only from the player
/// holding the turn, so that is what `Command::Resign` spells; AWBRN lets a
/// seat give a match up whenever it wants to, which is hosting policy in the
/// way a time bank is. It therefore goes through the adapter operation of
/// `spec/semantics/elimination.md` rather than through a widened ruleset. On
/// the leaving player's own turn the two are the same transition, and the
/// adapter is the one that says so.
fn withdrawal(command: &GameCommand) -> Option<Withdrawal> {
    match command {
        GameCommand::Resign => Some(Withdrawal::Resignation),
        _ => None,
    }
}

pub(crate) fn commands(
    player: ServerPlayerId,
    command: &GameCommand,
    state: &State,
) -> Result<Vec<Command>, CommandError> {
    awvm_commands(player_id(player), command, state)
}

/// The AWVM commands that `player` gives with the wire command `command` on
/// `state`, in the order that they execute.
///
/// A client that runs AWVM locally, such as a move planner, uses this to
/// read a board order the same way that the authority reads it.
pub fn awvm_commands(
    player: PlayerId,
    command: &GameCommand,
    state: &State,
) -> Result<Vec<Command>, CommandError> {
    let one = |command| Ok(vec![command]);
    match command {
        GameCommand::Build {
            position,
            unit_type,
        } => one(Command::ProduceUnit {
            player,
            position: (*position).into(),
            kind: *unit_type,
        }),
        GameCommand::ActivatePower { level } => one(Command::ActivatePower {
            player,
            level: *level,
        }),
        GameCommand::EndTurn => one(Command::EndTurn { player }),
        // The resignation AWBW itself records: the one a player sends while
        // holding the turn. A seat leaving on any other turn never reaches
        // here, because the host applies it through the adapter instead.
        GameCommand::Resign => one(Command::Resign { player }),
        GameCommand::Timeout => one(Command::Timeout { player }),
        GameCommand::DeleteUnit { unit_id } => one(Command::DeleteUnit {
            player,
            unit: command_unit_id(unit_id.0)?,
        }),
        GameCommand::Unload {
            transport_id,
            cargo_id,
            position,
        } => one(Command::Unload {
            player,
            transport: command_unit_id(transport_id.0)?,
            cargo: command_unit_id(cargo_id.0)?,
            destination: (*position).into(),
        }),
        GameCommand::MoveUnit {
            unit_id: server_unit_id,
            path,
            action,
        } => {
            let unit = command_unit_id(server_unit_id.0)?;
            let path = path.iter().copied().map(Pos::from).collect();
            match action {
                Some(PostMoveAction::Attack { target }) => {
                    let target = attack_target(state, &player, Pos::from(*target));
                    one(Command::MoveAttack {
                        player,
                        unit,
                        path,
                        target,
                    })
                }
                Some(PostMoveAction::Capture) => one(Command::MoveCapture { player, unit, path }),
                Some(PostMoveAction::Load { transport_id }) => one(Command::MoveLoad {
                    player,
                    unit,
                    path,
                    transport: command_unit_id(*transport_id)?,
                }),
                Some(PostMoveAction::Unload { cargo_id, position }) => Ok(vec![
                    Command::MoveWait {
                        player: player.clone(),
                        unit,
                        path,
                    },
                    Command::Unload {
                        player,
                        transport: unit,
                        cargo: command_unit_id(*cargo_id)?,
                        destination: (*position).into(),
                    },
                ]),
                Some(PostMoveAction::Supply) => one(Command::MoveSupply { player, unit, path }),
                Some(PostMoveAction::Repair { target_id }) => one(Command::MoveRepair {
                    player,
                    unit,
                    path,
                    target: command_unit_id(*target_id)?,
                }),
                Some(PostMoveAction::Hide) => one(Command::MoveHide { player, unit, path }),
                Some(PostMoveAction::Unhide) => one(Command::MoveReveal { player, unit, path }),
                Some(PostMoveAction::Join { target_id }) => one(Command::MoveJoin {
                    player,
                    unit,
                    path,
                    target: command_unit_id(*target_id)?,
                }),
                Some(PostMoveAction::Launch { target }) => one(Command::MoveLaunch {
                    player,
                    unit,
                    path,
                    target: (*target).into(),
                }),
                Some(PostMoveAction::Explode) => one(Command::MoveExplode { player, unit, path }),
                Some(PostMoveAction::Wait) | None => one(Command::MoveWait { player, unit, path }),
            }
        }
    }
}

/// What `player` fires on when it names the tile at `position`.
///
/// The wire names a tile, and AWVM names either a tile or a unit. The tile
/// reads as the unit standing on it only when `player`'s team can see that
/// unit in `state`: the test AWVM itself puts a unit target to before it
/// fires (`spec/semantics/combat.md`, fog-sensitive unit targeting).
///
/// Reading the tile against the whole board instead would make the lowering
/// itself disclose what fog hides. A unit the player cannot see would become
/// a unit target, and AWVM would refuse it by naming that unit, while an empty
/// tile is refused by naming the tile, so a refused attack would say which
/// fogged tiles hold a unit. Read this way, a tile with an unseen unit on it is
/// the same order as an empty one and is refused the same way.
fn attack_target(state: &State, player: &PlayerId, position: Pos) -> AttackTarget {
    let tile = AttackTarget::Tile { position };
    let Some(seat) = state.player_index(player) else {
        return tile;
    };
    let view = AwbwVisibility.view(state, &state.player(seat).team);
    state
        .units
        .iter()
        .find(|unit| unit.location == Location::Board { position } && view.unit(unit))
        .map_or(tile, |unit| AttackTarget::Unit { unit: unit.id })
}

fn unit_id(id: ServerUnitId) -> UnitId {
    UnitId::new(u32::try_from(id.0).expect("server unit id exceeds AWVM's identifier domain"))
}

fn command_unit_id(id: u64) -> Result<UnitId, CommandError> {
    u32::try_from(id)
        .map(UnitId::new)
        .map_err(|_| CommandError::InvalidAction {
            reason: format!("unit id {id} exceeds AWVM's identifier domain"),
        })
}

/// The entropy an authority draws from.
///
/// A seed gives one tape, and the tape is what a replay repeats.
#[derive(Clone, Debug)]
pub struct GameRng {
    state: u64,
}

impl GameRng {
    pub fn from_seed(seed: u64) -> Self {
        Self {
            state: if seed == 0 {
                0x9e37_79b9_7f4a_7c15
            } else {
                seed
            },
        }
    }

    fn next_u64(&mut self) -> u64 {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 7;
        self.state ^= self.state << 17;
        self.state
    }

    /// Returns a uniformly distributed value in `0..range`.
    ///
    /// Samples again when a draw falls in the tail that the modulus would
    /// count twice, which keeps each value equally likely.
    fn below(&mut self, range: u64) -> u64 {
        let max_usable = u64::MAX - (u64::MAX % range);

        loop {
            let sample = self.next_u64();
            if sample < max_usable {
                return sample % range;
            }
        }
    }

    /// Returns a uniformly distributed value in `0..=max`.
    pub fn roll(&mut self, max: u8) -> u8 {
        if max == 0 {
            return 0;
        }

        self.below(u64::from(max) + 1) as u8
    }
}

impl awvm::random::Entropy for GameRng {
    fn luck(
        &mut self,
        _polarity: awvm::random::Luck,
        domain: awvm::commander::Domain,
    ) -> Result<i64, awvm::random::RandomError> {
        let width = u64::try_from(domain.maximum - domain.minimum)
            .expect("commander luck domains are ordered");
        let offset = if width == 0 { 0 } else { self.below(width + 1) };
        Ok(domain.minimum + offset as i64)
    }

    fn weather(&mut self) -> Result<awvm::ruleset::WeatherKind, awvm::random::RandomError> {
        Ok(match self.roll(2) {
            0 => awvm::ruleset::WeatherKind::Clear,
            1 => awvm::ruleset::WeatherKind::Rain,
            _ => awvm::ruleset::WeatherKind::Snow,
        })
    }
}

fn player_id(player: ServerPlayerId) -> PlayerId {
    crate::semantic_player_id(usize::from(player.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::command::{PowerLevel, game_command};
    use crate::setup::PlayerSetup;
    use awbrn_map::{Dimensions, Tile};
    use awbrn_types::{Co, GraphicalTerrain};

    fn state() -> State {
        crate::state_from_setup(&GameSetup {
            map: AwbrnMap::new(Dimensions::new(5, 3), GraphicalTerrain::Plain),
            players: vec![
                PlayerSetup {
                    faction: PlayerFaction::OrangeStar,
                    team: None,
                    starting_funds: 1000,
                    co: Co::Andy,
                },
                PlayerSetup {
                    faction: PlayerFaction::BlueMoon,
                    team: None,
                    starting_funds: 1000,
                    co: Co::Andy,
                },
            ],
            fog_enabled: false,
            rng_seed: 1,
            unit_bans: Vec::new(),
            lab_units: Vec::new(),
        })
        .expect("the setup is valid")
    }

    fn moved(action: PostMoveAction) -> GameCommand {
        GameCommand::MoveUnit {
            unit_id: ServerUnitId(3),
            path: vec![Tile::new(1, 1), Tile::new(2, 1)],
            action: Some(action),
        }
    }

    /// The wire vocabulary and AWVM's own have to agree in both directions.
    ///
    /// A seat the server plays decides in AWVM's vocabulary and has to leave a
    /// wire command in the log. If the two ever stop being inverses, that seat
    /// records a match that replays into a different position, and nothing
    /// about the match as it was played would look wrong at the time.
    #[test]
    fn every_wire_command_survives_the_round_trip() {
        let state = state();
        let wire = [
            moved(PostMoveAction::Wait),
            moved(PostMoveAction::Capture),
            moved(PostMoveAction::Supply),
            moved(PostMoveAction::Hide),
            moved(PostMoveAction::Unhide),
            moved(PostMoveAction::Explode),
            moved(PostMoveAction::Join { target_id: 9 }),
            moved(PostMoveAction::Repair { target_id: 9 }),
            moved(PostMoveAction::Load { transport_id: 9 }),
            moved(PostMoveAction::Launch {
                target: Tile::new(4, 2),
            }),
            // No unit stands there, so this is the tile reading, which is the
            // one the authority itself builds from an empty tile.
            moved(PostMoveAction::Attack {
                target: Tile::new(4, 2),
            }),
            GameCommand::Unload {
                transport_id: ServerUnitId(3),
                cargo_id: ServerUnitId(4),
                position: Tile::new(2, 2),
            },
            GameCommand::DeleteUnit {
                unit_id: ServerUnitId(3),
            },
            GameCommand::Build {
                position: Tile::new(0, 0),
                unit_type: awbrn_types::Unit::Infantry,
            },
            GameCommand::ActivatePower {
                level: PowerLevel::Cop,
            },
            GameCommand::EndTurn,
            GameCommand::Resign,
            GameCommand::Timeout,
        ];

        for command in wire {
            let expanded = commands(ServerPlayerId(0), &command, &state)
                .unwrap_or_else(|error| panic!("{command:?} does not expand: {error}"));
            let [single] = expanded.as_slice() else {
                panic!("{command:?} expands to {} commands", expanded.len());
            };
            let round_tripped = game_command(single, &state)
                .unwrap_or_else(|error| panic!("{single:?} has no wire form: {error}"));
            assert_eq!(round_tripped, command);
        }
    }

    /// The one wire command that is two AWVM commands. It reads back as the
    /// pair a client sends today rather than as the shape it replaced.
    #[test]
    fn a_move_that_unloads_reads_back_as_the_two_commands_it_is() {
        let state = state();
        let expanded = commands(
            ServerPlayerId(0),
            &GameCommand::MoveUnit {
                unit_id: ServerUnitId(3),
                path: vec![Tile::new(1, 1)],
                action: Some(PostMoveAction::Unload {
                    cargo_id: 7,
                    position: Tile::new(2, 1),
                }),
            },
            &state,
        )
        .expect("the command expands");

        let wire: Vec<_> = expanded
            .iter()
            .map(|command| game_command(command, &state).expect("each half has a wire form"))
            .collect();

        assert_eq!(
            wire,
            vec![
                GameCommand::MoveUnit {
                    unit_id: ServerUnitId(3),
                    path: vec![Tile::new(1, 1)],
                    action: Some(PostMoveAction::Wait),
                },
                GameCommand::Unload {
                    transport_id: ServerUnitId(3),
                    cargo_id: ServerUnitId(7),
                    position: Tile::new(2, 1),
                },
            ]
        );
    }

    /// A command outside the wire vocabulary is a fault in the caller, and
    /// saying so is better than inventing a wire spelling for it.
    #[test]
    fn a_command_no_client_can_send_has_no_wire_form() {
        let state = state();
        let player = crate::semantic_player_id(0);
        for command in [
            Command::Tag {
                player: player.clone(),
            },
            Command::Unsupported,
        ] {
            assert!(game_command(&command, &state).is_err(), "{command:?}");
        }
    }
}
