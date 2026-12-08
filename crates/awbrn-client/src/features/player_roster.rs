use crate::features::event_bus::{
    EventSink, PlayerRosterEntry, PlayerRosterSnapshot, PlayerRosterStats, js_player_id,
    player_id_from_js,
};
use crate::features::player_display::{PlayerDisplayFactionOverrides, display_faction_for_player};
use crate::loading::LiveMatchPlayer;
use awbrn_bevy::match_scope::{ForgetMatch, MatchScopeExt};
use awbrn_bevy::replay::ReplayState;
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{Faction, GraphicalHp, TerrainTile, Unit, ViewerVisibility};
use awbrn_content::{CoPortraitMetadata, co_portraits};
use awbrn_types::{
    Faction as TerrainFaction, GraphicalTerrain, PlayerFaction, PropertyKind, UnitExt,
};
use awvm::semantic::{Observation, ObservedPlayer, PlayerId};
use bevy::ecs::system::{SystemParam, SystemState};
use bevy::prelude::*;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Resource, Clone)]
pub struct PlayerRosterConfig {
    pub match_id: u32,
    pub map_id: u32,
    pub funds_per_property: u32,
    pub players: Vec<PlayerRosterPlayer>,
}

#[derive(Debug, Clone)]
pub struct PlayerRosterPlayer {
    pub player_id: PlayerId,
    /// The AWBW account that played the seat, which only an archive has.
    pub user_id: Option<awbw_replay::AwbwPlayerId>,
    pub turn_order: u32,
    pub team: Option<String>,
    pub eliminated: bool,
    pub faction: PlayerFaction,
    pub faction_code: String,
    pub faction_name: String,
    pub co_key: Option<String>,
    pub co_name: Option<String>,
    pub tag_co_key: Option<String>,
    pub tag_co_name: Option<String>,
}

#[derive(Debug, Resource, Clone, Default)]
pub struct PlayerFunds(pub HashMap<PlayerId, u32>);

impl PlayerFunds {
    pub fn set(&mut self, player_id: PlayerId, funds: u32) {
        self.0.insert(player_id, funds);
    }

    pub fn subtract(&mut self, player_id: &PlayerId, amount: u32) {
        let entry = self.0.entry(player_id.clone()).or_default();
        *entry = entry.saturating_sub(amount);
    }

    pub fn get(&self, player_id: &PlayerId) -> u32 {
        self.0.get(player_id).copied().unwrap_or_default()
    }
}

/// Public CO power meter values for the active commander of each player.
///
/// The current charge and use count are public AWVM facts. COP and SCOP costs
/// and the value of one star are calculated through AWVM's revisioned commander
/// query, keeping the UI payload self-contained without duplicating the scaling
/// formula.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlayerPowerMeter {
    pub charge: u32,
    pub cop_cost: Option<u32>,
    pub scop_cost: Option<u32>,
    /// Charge that one star is worth at this player's current use count.
    pub star_charge: Option<u32>,
    /// The power that this player has active.
    pub active_power: Option<awvm::commander::PowerLevel>,
}

#[derive(Debug, Resource, Clone, Default)]
pub struct PlayerPowerMeters(pub HashMap<PlayerId, PlayerPowerMeter>);

impl PlayerPowerMeters {
    pub fn set(&mut self, player_id: PlayerId, meter: PlayerPowerMeter) {
        self.0.insert(player_id, meter);
    }

    pub fn get(&self, player_id: &PlayerId) -> Option<PlayerPowerMeter> {
        self.0.get(player_id).copied()
    }
}

#[derive(Debug, Resource, Clone, Default)]
pub struct PlayerUnitCosts(pub HashMap<UnitId, u32>);

impl PlayerUnitCosts {
    pub fn set(&mut self, unit_id: UnitId, cost: u32) {
        self.0.insert(unit_id, cost);
    }

    pub fn get(&self, unit_id: UnitId) -> Option<u32> {
        self.0.get(&unit_id).copied()
    }
}

/// Forgets the roster with the match: the seats, their funds, their units'
/// costs and their power meters. A match's load sets these up, not a plugin,
/// so this one only puts them back.
#[derive(Debug)]
pub struct PlayerRosterScopePlugin;

impl Plugin for PlayerRosterScopePlugin {
    fn build(&self, app: &mut App) {
        app.forget_with_match::<PlayerFunds>()
            .forget_with_match::<PlayerUnitCosts>()
            .forget_with_match::<PlayerPowerMeters>()
            .add_systems(ForgetMatch, forget_seats);
    }
}

/// Let go of the last match's seats: with none, nothing is drawn or told of
/// the next match's seats until it sets its own.
fn forget_seats(mut commands: Commands) {
    commands.remove_resource::<PlayerRosterConfig>();
}

/// Seed the roster for a live match from its bootstrap observation.
///
/// A live match has no AWBW replay record to read, so identity comes from the
/// bootstrap player list and everything else from the observation. `match_id`
/// and `map_id` are not part of the live payload and stay zero.
pub fn player_roster_seed_from_live_match(
    players: &[LiveMatchPlayer],
    observation: &Observation,
) -> (
    PlayerRosterConfig,
    PlayerFunds,
    PlayerUnitCosts,
    PlayerPowerMeters,
) {
    let teams = observation
        .players
        .iter()
        .map(observed_player_team)
        .collect::<std::collections::HashSet<_>>();
    let team_game = teams.len() > 1 && teams.len() < observation.players.len();

    let mut config_players = Vec::with_capacity(players.len());
    let mut funds = PlayerFunds::default();
    let mut power_meters = PlayerPowerMeters::default();

    for (index, player) in players.iter().enumerate() {
        let Some(faction) = PlayerFaction::from_id(player.faction_id) else {
            continue;
        };
        let player_id = player_id_from_js(player.player_id);
        let observed = observation
            .players
            .iter()
            .find(|candidate| *candidate.id() == player_id);

        let commanders = observed.map(observed_player_commanders).unwrap_or_default();
        let co = commanders
            .first()
            .and_then(|kind| co_portrait_for_commander(*kind));
        let tag_co = commanders
            .get(1)
            .and_then(|kind| co_portrait_for_commander(*kind));

        if let Some(observed) = observed {
            if let Some(value) = observed.funds() {
                funds.set(player_id.clone(), u32::try_from(value).unwrap_or(u32::MAX));
            }
            if let Some(meter) = active_power_meter(observed) {
                power_meters.set(player_id.clone(), meter);
            }
        }

        config_players.push(PlayerRosterPlayer {
            player_id,
            // Turn order follows the bootstrap player list.
            user_id: None,
            turn_order: index as u32,
            team: team_game
                .then(|| observed.map(|observed| observed_player_team(observed).to_string()))
                .flatten(),
            eliminated: observed.is_some_and(|observed| {
                observed_player_status(observed) != awvm::semantic::PlayerStatus::Active
            }),
            faction,
            faction_code: faction.country_code().to_string(),
            faction_name: faction.name().to_string(),
            co_key: co.map(|portrait| portrait.key().to_string()),
            co_name: co.map(|portrait| portrait.display_name().to_string()),
            tag_co_key: tag_co.map(|portrait| portrait.key().to_string()),
            tag_co_name: tag_co.map(|portrait| portrait.display_name().to_string()),
        });
    }

    (
        PlayerRosterConfig {
            match_id: 0,
            map_id: 0,
            funds_per_property: u32::try_from(observation.settings.income_per_property)
                .unwrap_or_default(),
            players: config_players,
        },
        funds,
        // Live builds have no recorded purchase price; `player_roster_snapshot`
        // falls back to the ruleset base cost for any unit missing here.
        PlayerUnitCosts::default(),
        power_meters,
    )
}

fn observed_player_team(player: &ObservedPlayer) -> &str {
    match player {
        ObservedPlayer::Private { team, .. } | ObservedPlayer::Public { team, .. } => team.as_str(),
    }
}

fn observed_player_status(player: &ObservedPlayer) -> awvm::semantic::PlayerStatus {
    match player {
        ObservedPlayer::Private { status, .. } | ObservedPlayer::Public { status, .. } => *status,
    }
}

fn observed_player_commanders(player: &ObservedPlayer) -> Vec<awvm::semantic::CommanderId> {
    match player {
        ObservedPlayer::Private { commanders, .. } => {
            commanders.iter().map(|commander| commander.id).collect()
        }
        ObservedPlayer::Public { commanders, .. } => {
            commanders.iter().map(|commander| commander.id).collect()
        }
    }
}

/// Meter values for the commander currently leading, falling back to the first.
pub fn active_power_meter(player: &ObservedPlayer) -> Option<PlayerPowerMeter> {
    let (commander, charge, power_uses, power_state) = match player {
        ObservedPlayer::Private {
            commanders,
            power_state,
            ..
        } => commanders
            .iter()
            .find(|commander| commander.active)
            .or_else(|| commanders.first())
            .map(|commander| {
                (
                    commander.id,
                    commander.power_charge,
                    commander.power_uses,
                    power_state,
                )
            }),
        ObservedPlayer::Public {
            commanders,
            power_state,
            ..
        } => commanders
            .iter()
            .find(|commander| commander.active)
            .or_else(|| commanders.first())
            .map(|commander| {
                (
                    commander.id,
                    commander.power_charge,
                    commander.power_uses,
                    power_state,
                )
            }),
    }?;
    let cost = |level| {
        awvm::commander::power_activation_cost(commander, level, power_uses)
            .ok()
            .flatten()
            .and_then(|cost| u32::try_from(cost).ok())
    };
    Some(PlayerPowerMeter {
        charge: u32::try_from(charge).ok()?,
        cop_cost: cost(awvm::commander::PowerLevel::Cop),
        scop_cost: cost(awvm::commander::PowerLevel::Scop),
        star_charge: awvm::commander::power_star_charge(power_uses)
            .ok()
            .and_then(|charge| u32::try_from(charge).ok()),
        active_power: match power_state {
            awvm::semantic::PowerState::None => None,
            awvm::semantic::PowerState::Cop { .. } => Some(awvm::commander::PowerLevel::Cop),
            awvm::semantic::PowerState::Scop { .. } => Some(awvm::commander::PowerLevel::Scop),
        },
    })
}

/// Collect every public power meter from one canonical observation.
pub fn power_meters_from_observation(observation: &Observation) -> PlayerPowerMeters {
    PlayerPowerMeters(
        observation
            .players
            .iter()
            .filter_map(|player| Some((player.id().clone(), active_power_meter(player)?)))
            .collect(),
    )
}

/// AWVM names commanders by the same kebab key the portrait table uses, except
/// for the no-CO placeholder.
fn co_portrait_for_commander(kind: awvm::semantic::CommanderId) -> Option<CoPortraitMetadata> {
    let key = match kind {
        awvm::semantic::CommanderId::Neutral => "no-co",
        other => other.as_str(),
    };
    co_portraits()
        .iter()
        .copied()
        .find(|portrait| portrait.key() == key)
}

/// What the roster is read from: the seats, their money, units, powers and
/// properties, the colors the page picked, and what the viewer may see. It
/// only reads, so the roster can be told beside any system that reads.
#[derive(SystemParam)]
pub(crate) struct RosterReads<'w, 's> {
    config: Option<Res<'w, PlayerRosterConfig>>,
    funds: Option<Res<'w, PlayerFunds>>,
    unit_costs: Option<Res<'w, PlayerUnitCosts>>,
    power_meters: Option<Res<'w, PlayerPowerMeters>>,
    replay_state: Option<Res<'w, ReplayState>>,
    display_faction_overrides: Option<Res<'w, PlayerDisplayFactionOverrides>>,
    visibility: Option<Res<'w, ViewerVisibility>>,
    units: Query<
        'w,
        's,
        (
            &'static UnitId,
            &'static Faction,
            Option<&'static GraphicalHp>,
            &'static Unit,
        ),
    >,
    terrain: Query<'w, 's, &'static TerrainTile>,
}

pub fn player_roster_snapshot(world: &mut World) -> Option<PlayerRosterSnapshot> {
    let mut reads = SystemState::<RosterReads>::new(world);
    roster_snapshot(&reads.get(world).ok()?)
}

/// The roster, as `reads` show it.
fn roster_snapshot(reads: &RosterReads) -> Option<PlayerRosterSnapshot> {
    let config = reads.config.as_deref()?;
    let funds = reads.funds.as_deref()?;
    let unit_costs = reads.unit_costs.as_deref()?;
    let power_meters = reads.power_meters.as_deref().cloned().unwrap_or_default();
    let replay_state = reads.replay_state.as_deref()?;
    let display_faction_overrides = reads.display_faction_overrides.as_deref();
    // Whose funds and roster are disclosed is the projection's own rule: a
    // teammate is reported privately and an opponent publicly.
    let disclosed = config
        .players
        .iter()
        .filter(|player| {
            reads
                .visibility
                .as_deref()
                .is_none_or(|visibility| visibility.player_disclosed(&player.player_id))
        })
        .map(|player| &player.player_id)
        .collect::<HashSet<_>>();
    let mut unit_counts = config
        .players
        .iter()
        .map(|player| (&player.player_id, 0_u32))
        .collect::<HashMap<_, _>>();
    let mut unit_values = config
        .players
        .iter()
        .map(|player| (&player.player_id, 0_u32))
        .collect::<HashMap<_, _>>();
    let mut income_counts = config
        .players
        .iter()
        .map(|player| (&player.player_id, 0_u32))
        .collect::<HashMap<_, _>>();
    // Counted on the same pass as the income, because a com tower is a property
    // that also happens to change what every unit in the army deals.
    let mut tower_counts = config
        .players
        .iter()
        .map(|player| (&player.player_id, 0_u32))
        .collect::<HashMap<_, _>>();
    let mut lab_counts = config
        .players
        .iter()
        .map(|player| (&player.player_id, 0_u32))
        .collect::<HashMap<_, _>>();

    {
        for (unit_id, faction, hp, unit) in &reads.units {
            let Some(player_id) = player_id_for_faction(config, faction.0) else {
                continue;
            };
            *unit_counts.entry(player_id).or_default() += 1;
            let hp_value = u32::from(
                hp.and_then(|value| value.visible())
                    .map_or(10, awbrn_types::VisualHp::get),
            );
            let unit_cost = unit_costs
                .get(*unit_id)
                .unwrap_or_else(|| unit.0.base_cost());
            *unit_values.entry(player_id).or_default() += unit_cost.saturating_mul(hp_value) / 10;
        }
    }

    {
        for terrain_tile in &reads.terrain {
            let GraphicalTerrain::Property(property) = terrain_tile.terrain else {
                continue;
            };
            let TerrainFaction::Player(faction) = property.faction() else {
                continue;
            };
            if let Some(player_id) = player_id_for_faction(config, faction) {
                // Com towers and Labs are owned but pay nothing (spec/semantics/turn.md).
                match property.kind() {
                    PropertyKind::ComTower => *tower_counts.entry(player_id).or_default() += 1,
                    PropertyKind::Lab => *lab_counts.entry(player_id).or_default() += 1,
                    _ => *income_counts.entry(player_id).or_default() += 1,
                }
            }
        }
    }

    Some(PlayerRosterSnapshot {
        match_id: config.match_id,
        map_id: config.map_id,
        day: replay_state.day,
        active_player_id: replay_state.active_player_id.as_ref().map(js_player_id),
        players: config
            .players
            .iter()
            .map(|player| {
                let stats = if !disclosed.contains(&player.player_id) {
                    PlayerRosterStats {
                        funds: None,
                        unit_count: None,
                        unit_value: None,
                        income: None,
                        properties: None,
                        com_towers: None,
                        labs: None,
                    }
                } else {
                    PlayerRosterStats {
                        funds: Some(funds.get(&player.player_id)),
                        unit_count: Some(
                            unit_counts
                                .get(&player.player_id)
                                .copied()
                                .unwrap_or_default(),
                        ),
                        unit_value: Some(
                            unit_values
                                .get(&player.player_id)
                                .copied()
                                .unwrap_or_default(),
                        ),
                        income: Some(
                            income_counts
                                .get(&player.player_id)
                                .copied()
                                .unwrap_or_default()
                                .saturating_mul(config.funds_per_property),
                        ),
                        properties: Some(
                            income_counts
                                .get(&player.player_id)
                                .copied()
                                .unwrap_or_default(),
                        ),
                        com_towers: Some(
                            tower_counts
                                .get(&player.player_id)
                                .copied()
                                .unwrap_or_default(),
                        ),
                        labs: Some(
                            lab_counts
                                .get(&player.player_id)
                                .copied()
                                .unwrap_or_default(),
                        ),
                    }
                };
                let actual_faction_code = player.faction_code.clone();
                let actual_faction_name = player.faction_name.clone();
                let display_faction = display_faction_for_player(
                    display_faction_overrides,
                    &player.player_id,
                    player.faction,
                );
                let display_faction_code = display_faction.country_code().to_string();
                let display_faction_name = display_faction.name().to_string();
                let power_meter = power_meters.get(&player.player_id);
                PlayerRosterEntry {
                    player_id: js_player_id(&player.player_id),
                    // JavaScript reads 0 as no account.
                    user_id: player.user_id.map_or(0, |id| id.as_u32()),
                    turn_order: player.turn_order,
                    team: player.team.clone(),
                    eliminated: player.eliminated,
                    actual_faction_code,
                    actual_faction_name,
                    display_faction_code: display_faction_code.clone(),
                    display_faction_name: display_faction_name.clone(),
                    faction_code: display_faction_code,
                    faction_name: display_faction_name,
                    co_key: player.co_key.clone(),
                    co_name: player.co_name.clone(),
                    tag_co_key: player.tag_co_key.clone(),
                    tag_co_name: player.tag_co_name.clone(),
                    // Power meter values stay outside `stats` because AWVM
                    // projects their inputs to every player, fog or not.
                    power_charge: power_meter.map(|meter| meter.charge),
                    cop_cost: power_meter.and_then(|meter| meter.cop_cost),
                    scop_cost: power_meter.and_then(|meter| meter.scop_cost),
                    power_star_charge: power_meter.and_then(|meter| meter.star_charge),
                    active_power: power_meter.and_then(|meter| meter.active_power),
                    stats,
                }
            })
            .collect(),
    })
}

pub fn emit_player_roster_updated(world: &mut World) {
    let mut state =
        SystemState::<(RosterReads, Option<Res<EventSink<PlayerRosterSnapshot>>>)>::new(world);
    if let Ok((reads, sink)) = state.get(world) {
        emit_player_roster(reads, sink);
    }
}

/// Tell the page the roster, as [`emit_player_roster_updated`] does, from a
/// system that only reads.
pub(crate) fn emit_player_roster(
    reads: RosterReads,
    sink: Option<Res<EventSink<PlayerRosterSnapshot>>>,
) {
    let Some(snapshot) = roster_snapshot(&reads) else {
        return;
    };
    let Some(sink) = sink else {
        return;
    };
    sink.emit(snapshot);
}

pub fn player_ids_for_team(
    config: &PlayerRosterConfig,
    team: u8,
) -> impl Iterator<Item = &PlayerId> + '_ {
    // AWBW encodes teams as single ASCII letters ("A", "B", ...), so the
    // replay-side `team: u8` can be compared against the first team-name byte.
    config.players.iter().filter_map(move |player| {
        player
            .team
            .as_deref()
            .and_then(|team_name| team_name.as_bytes().first().copied())
            .filter(|team_id| *team_id == team)
            .map(|_| &player.player_id)
    })
}

pub fn player_id_for_faction(
    config: &PlayerRosterConfig,
    faction: PlayerFaction,
) -> Option<&PlayerId> {
    config
        .players
        .iter()
        .find(|player| player.faction == faction)
        .map(|player| &player.player_id)
}

/// A roster of `seats`, each a player id and its army, and nothing else.
#[cfg(test)]
pub(crate) fn seated_roster(seats: &[(&str, PlayerFaction)]) -> PlayerRosterConfig {
    PlayerRosterConfig {
        match_id: 1,
        map_id: 1,
        funds_per_property: 1000,
        players: seats
            .iter()
            .map(|&(player_id, faction)| PlayerRosterPlayer {
                player_id: PlayerId::from(player_id),
                user_id: None,
                turn_order: 0,
                team: None,
                eliminated: false,
                faction,
                faction_code: String::new(),
                faction_name: String::new(),
                co_key: None,
                co_name: None,
                tag_co_key: None,
                tag_co_name: None,
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_bevy::GameWorldPlugin;
    use awbw_replay::AwbwPlayerId;

    #[test]
    fn active_power_meter_reports_active_power() {
        let player: ObservedPlayer = serde_json::from_value(serde_json::json!({
            "id": "0",
            "team": "red-team",
            "relation": "self",
            "funds": 0,
            "status": "active",
            "commanders": [{
                "id": "andy",
                "active": true,
                "power_charge": 0,
                "power_uses": 1
            }],
            "power_state": { "type": "cop", "commander_slot": 0 }
        }))
        .unwrap();

        assert_eq!(
            active_power_meter(&player).unwrap().active_power,
            Some(awvm::commander::PowerLevel::Cop)
        );
    }

    #[test]
    fn fog_hides_opponent_roster_stats() {
        let mut app = App::new();
        app.add_plugins(GameWorldPlugin);
        app.world_mut().insert_resource(PlayerRosterConfig {
            match_id: 1,
            map_id: 2,
            funds_per_property: 1000,
            players: vec![
                PlayerRosterPlayer {
                    player_id: PlayerId::from("1"),
                    user_id: Some(AwbwPlayerId::new(10)),
                    turn_order: 1,
                    team: None,
                    eliminated: false,
                    faction: PlayerFaction::OrangeStar,
                    faction_code: "os".to_string(),
                    faction_name: "Orange Star".to_string(),
                    co_key: None,
                    co_name: None,
                    tag_co_key: None,
                    tag_co_name: None,
                },
                PlayerRosterPlayer {
                    player_id: PlayerId::from("2"),
                    user_id: Some(AwbwPlayerId::new(20)),
                    turn_order: 2,
                    team: None,
                    eliminated: false,
                    faction: PlayerFaction::BlueMoon,
                    faction_code: "bm".to_string(),
                    faction_name: "Blue Moon".to_string(),
                    co_key: None,
                    co_name: None,
                    tag_co_key: None,
                    tag_co_name: None,
                },
            ],
        });
        app.world_mut().insert_resource(PlayerFunds(HashMap::from([
            (PlayerId::from("1"), 5000),
            (PlayerId::from("2"), 6000),
        ])));
        app.world_mut()
            .insert_resource(PlayerUnitCosts(HashMap::from([
                (UnitId(awvm::semantic::UnitId::new(1)), 7000),
                (UnitId(awvm::semantic::UnitId::new(2)), 7000),
            ])));
        app.world_mut().insert_resource(ReplayState {
            next_action_index: 0,
            day: 1,
            active_player_id: Some(PlayerId::from("1")),
        });
        // Orange Star's own projection reports Orange Star privately and
        // Blue Moon publicly.
        {
            let mut visibility = app.world_mut().resource_mut::<ViewerVisibility>();
            visibility.reset(true, awbrn_map::Dimensions::new(1, 1));
            visibility.set_player_disclosed(PlayerId::from("1"));
        };

        app.world_mut().spawn((
            Faction(PlayerFaction::OrangeStar),
            Unit(awbrn_types::Unit::Tank),
            UnitId(awvm::semantic::UnitId::new(1)),
            GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(100)),
        ));
        app.world_mut().spawn((
            Faction(PlayerFaction::BlueMoon),
            Unit(awbrn_types::Unit::Tank),
            UnitId(awvm::semantic::UnitId::new(2)),
            GraphicalHp::from(awvm::semantic::ObservedUnitHp::Exact(100)),
        ));

        // A city pays; a com tower and a Lab are owned but pay nothing.
        use awbrn_types::Property;
        let owned = TerrainFaction::Player(PlayerFaction::OrangeStar);
        for property in [
            Property::City(owned),
            Property::ComTower(owned),
            Property::Lab(owned),
        ] {
            app.world_mut().spawn(TerrainTile {
                terrain: GraphicalTerrain::Property(property),
            });
        }

        let snapshot = player_roster_snapshot(app.world_mut()).unwrap();
        assert_eq!(snapshot.players[0].stats.income, Some(1000));
        assert_eq!(snapshot.players[0].stats.funds, Some(5000));
        assert_eq!(snapshot.players[0].stats.unit_count, Some(1));
        assert_eq!(snapshot.players[1].stats.funds, None);
        assert_eq!(snapshot.players[1].stats.unit_count, None);
        assert_eq!(snapshot.players[1].stats.unit_value, None);
        assert_eq!(snapshot.players[1].stats.income, None);
    }
}
