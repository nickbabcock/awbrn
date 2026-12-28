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
    Command, ExecuteError, ExecuteOutcome, Execution, Withdrawal, execute, execute_with, withdraw,
    withdraw_with,
};

use crate::command::{GameCommand, PostMoveAction};
use crate::error::CommandError;
use crate::player::PlayerId as ServerPlayerId;
use crate::seed::{GameRng, MatchSeed};
use crate::unit_id::ServerUnitId;
use crate::{GameSetup, SetupError, faction_players, state_from_setup};

/// Cloning an authority copies the whole position, including how many actions
/// it has accepted, which is where the next action's entropy comes from. A
/// clone therefore plays on exactly as the original would, which is what lets
/// a caller keep a position it can come back to instead of replaying a match
/// from its first action.
#[derive(Clone, Debug)]
pub struct Authority {
    state: State,
    /// The match's secret. Each accepted action draws from its own stream
    /// under it, numbered by [`Self::accepted`].
    seed: MatchSeed,
    /// Actions accepted so far, live or read back from the log. A rejected
    /// command does not count, so the action that is accepted after it draws
    /// what it would have drawn had the rejected one never been sent.
    accepted: u64,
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
            seed: setup.rng_seed,
            accepted: 0,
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
        let mut entropy = Recording::new(GameRng::for_action(self.seed, self.accepted));
        let player = player_id(player);
        let order = awvm_command(player.clone(), command, &self.state)?;
        let outcome = match withdrawal(command) {
            Some(cause) => withdraw_with(&self.state, &player, cause, &mut entropy),
            None => execute_with(&self.state, order.clone(), &mut entropy),
        };
        let execution = accepted(&order, outcome)?;
        Ok(self.take(execution, entropy.into_parts().1))
    }

    pub fn execute_recorded(
        &mut self,
        player: ServerPlayerId,
        command: &GameCommand,
        random: &[RandomToken],
    ) -> Result<AcceptedTransition, CommandError> {
        let player = player_id(player);
        let order = awvm_command(player.clone(), command, &self.state)?;
        let outcome = match withdrawal(command) {
            Some(cause) => withdraw(&self.state, &player, cause, random),
            None => execute(&self.state, order.clone(), random),
        };
        let execution = accepted(&order, outcome)?;
        // A recorded command must read the whole tape it was given. Nothing
        // has touched the state yet, so a short read changes nothing.
        if execution.random_consumed != random.len() {
            return Err(CommandError::InvalidAction {
                reason: format!(
                    "recorded command consumed {} of {} random tokens",
                    execution.random_consumed,
                    random.len()
                ),
            });
        }
        Ok(self.take(execution, random.to_vec()))
    }

    /// Keep the state an accepted action left, live or from the log, with what
    /// it drew.
    ///
    /// A recorded action counts the same as a live one, though it draws
    /// nothing, so a match rebuilt from its log hands its next action the
    /// stream the match it rebuilds would have.
    fn take(&mut self, execution: Execution, random: Vec<RandomToken>) -> AcceptedTransition {
        self.accepted += 1;
        self.last_random = random;
        AcceptedTransition {
            prior: std::mem::replace(&mut self.state, execution.state),
            events: execution.events,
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

fn execute_error(error: ExecuteError) -> CommandError {
    CommandError::InvalidAction {
        reason: format!("AWVM execution failed: {error}"),
    }
}

/// The execution of `command`, or why it was refused.
fn accepted(
    command: &Command,
    outcome: Result<ExecuteOutcome, ExecuteError>,
) -> Result<Execution, CommandError> {
    match outcome {
        Ok(ExecuteOutcome::Accepted(execution)) => Ok(execution),
        Ok(ExecuteOutcome::Rejected(violation)) => Err(command_error(command, violation)),
        Err(error) => Err(execute_error(error)),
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

/// The AWVM command that `player` gives with the wire command `command` on
/// `state`.
///
/// A client that runs AWVM locally, such as a move planner, uses this to
/// read a board order the same way that the authority reads it.
pub fn awvm_command(
    player: PlayerId,
    command: &GameCommand,
    state: &State,
) -> Result<Command, CommandError> {
    Ok(match command {
        GameCommand::Build {
            position,
            unit_type,
        } => Command::ProduceUnit {
            player,
            position: (*position).into(),
            kind: *unit_type,
        },
        GameCommand::ActivatePower { level } => Command::ActivatePower {
            player,
            level: *level,
        },
        GameCommand::EndTurn => Command::EndTurn { player },
        // The resignation AWBW itself records: the one a player sends while
        // holding the turn. The host applies one from any seat through the
        // adapter instead, and reports a refusal against this.
        GameCommand::Resign => Command::Resign { player },
        GameCommand::Timeout => Command::Timeout { player },
        GameCommand::DeleteUnit { unit_id } => Command::DeleteUnit {
            player,
            unit: command_unit_id(unit_id.0)?,
        },
        GameCommand::Unload {
            transport_id,
            cargo_id,
            position,
        } => Command::Unload {
            player,
            transport: command_unit_id(transport_id.0)?,
            cargo: command_unit_id(cargo_id.0)?,
            destination: (*position).into(),
        },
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
                    Command::MoveAttack {
                        player,
                        unit,
                        path,
                        target,
                    }
                }
                Some(PostMoveAction::Capture) => Command::MoveCapture { player, unit, path },
                Some(PostMoveAction::Load { transport_id }) => Command::MoveLoad {
                    player,
                    unit,
                    path,
                    transport: command_unit_id(*transport_id)?,
                },
                Some(PostMoveAction::Supply) => Command::MoveSupply { player, unit, path },
                Some(PostMoveAction::Repair { target_id }) => Command::MoveRepair {
                    player,
                    unit,
                    path,
                    target: command_unit_id(*target_id)?,
                },
                Some(PostMoveAction::Hide) => Command::MoveHide { player, unit, path },
                Some(PostMoveAction::Unhide) => Command::MoveReveal { player, unit, path },
                Some(PostMoveAction::Join { target_id }) => Command::MoveJoin {
                    player,
                    unit,
                    path,
                    target: command_unit_id(*target_id)?,
                },
                Some(PostMoveAction::Launch { target }) => Command::MoveLaunch {
                    player,
                    unit,
                    path,
                    target: (*target).into(),
                },
                Some(PostMoveAction::Explode) => Command::MoveExplode { player, unit, path },
                Some(PostMoveAction::Wait) | None => Command::MoveWait { player, unit, path },
            }
        }
    })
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
                    unit_bans: Vec::new(),
                },
                PlayerSetup {
                    faction: PlayerFaction::BlueMoon,
                    team: None,
                    starting_funds: 1000,
                    co: Co::Andy,
                    unit_bans: Vec::new(),
                },
            ],
            fog_enabled: false,
            rng_seed: MatchSeed::from_u64(1),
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
            let read = awvm_command(player_id(ServerPlayerId(0)), &command, &state)
                .unwrap_or_else(|error| panic!("{command:?} does not read: {error}"));
            let round_tripped = game_command(&read, &state)
                .unwrap_or_else(|error| panic!("{read:?} has no wire form: {error}"));
            assert_eq!(round_tripped, command);
        }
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
