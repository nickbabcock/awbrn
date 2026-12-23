//! Typed AWVM transition application for the headless presentation ECS.
//!
//! The ECS is a cache of recipient-safe presentation facts, not another rules
//! engine. Native games and fixtures can obtain these values from AWVM
//! execution; archived AWBW games obtain the same values from the
//! recorded-outcome adapter. This module deliberately cannot tell which source
//! produced them.

use std::collections::{BTreeMap, HashMap};

use awbrn_map::Pos;
use awbrn_types::Faction as MapFaction;
use awvm::semantic::{
    Location, Observation, ObservedEvent, ObservedTileOwner, ObservedTransition, ObservedUnit,
    ObservedUnitRef, PlayerId, UnitAction, UnitId as VmUnitId,
};
use bevy::prelude::*;

use crate::MapPosition;
use crate::replay::{
    RecipientObservations, ReplayPlayerRegistry, ReplayState, refresh_viewer_visibility,
};
use crate::world::{
    Ammo, BoardIndex, BoardOf, CaptureProgress, CarriedBy, CurrentWeather, Faction, Fuel, GameMap,
    GraphicalHp, Hiding, StrongIdMap, TerrainHp, TerrainTile, Unit, UnitActive, UnitId,
    VisionRange, board_root,
};

#[derive(Component)]
struct RecipientEnemy;

#[derive(Resource)]
struct RecipientEnemyIds {
    next: u32,
}

impl Default for RecipientEnemyIds {
    fn default() -> Self {
        Self { next: u32::MAX }
    }
}

/// Reconcile a complete set of recipient projections into the presentation ECS.
///
/// One transition per player makes every authoritative unit available through
/// its owner's `Friendly` reference, even when fog hides it from opponents.
/// Repeated board and public facts must agree.
pub fn apply_observed_transitions(
    world: &mut World,
    transitions: &[ObservedTransition],
) -> Result<(), TransitionApplyError> {
    let first = transitions
        .first()
        .ok_or(TransitionApplyError::EmptyTransitionSet)?;
    let post = &first.post;
    for transition in transitions {
        ensure_public_post_agrees(post, &transition.post)?;
        consume_events(&transition.events);
    }
    ensure_every_player_is_represented(transitions, post)?;

    let units = collect_owned_units(transitions)?;
    ensure_players_are_known(world, transitions)?;
    sync_replay_state(world, post)?;
    sync_weather(world, post);
    let capture_points = sync_tiles(world, transitions)?;
    sync_units(world, &units, &capture_points)?;
    store_observations(world, transitions);
    refresh_viewer_visibility(world);
    Ok(())
}

/// Reconcile one recipient-safe transition into the presentation ECS.
///
/// Unlike [`apply_observed_transitions`], this mode never requires or infers
/// other players' private projections. Friendly units retain their semantic
/// IDs. Visible enemies receive presentation-local IDs and are matched by the
/// positions and movement facts the recipient is entitled to observe.
pub fn apply_observed_transition(
    world: &mut World,
    transition: &ObservedTransition,
) -> Result<(), TransitionApplyError> {
    consume_events(&transition.events);
    let units = collect_recipient_units(world, transition)?;
    ensure_players_are_known(world, std::slice::from_ref(transition))?;
    sync_replay_state(world, &transition.post)?;
    sync_weather(world, &transition.post);
    let capture_points = sync_tiles(world, std::slice::from_ref(transition))?;
    sync_units(world, &units, &capture_points)?;
    store_observations(world, std::slice::from_ref(transition));
    refresh_viewer_visibility(world);
    Ok(())
}

fn ensure_public_post_agrees(
    expected: &Observation,
    candidate: &Observation,
) -> Result<(), TransitionApplyError> {
    if expected.ruleset != candidate.ruleset
        || expected.settings != candidate.settings
        || expected.teams != candidate.teams
        || expected.turn != candidate.turn
        || expected.weather != candidate.weather
        || expected.match_state != candidate.match_state
    {
        return Err(TransitionApplyError::InconsistentPostObservations);
    }
    if expected.board.width() != candidate.board.width()
        || expected.board.height() != candidate.board.height()
    {
        return Err(TransitionApplyError::InconsistentPostObservations);
    }
    Ok(())
}

/// Units are only authoritative in their owner's projection, so a set missing a
/// player would despawn every unit that player owns. Reject it instead.
fn ensure_every_player_is_represented(
    transitions: &[ObservedTransition],
    post: &Observation,
) -> Result<(), TransitionApplyError> {
    for player in &post.players {
        let id = match player {
            awvm::semantic::ObservedPlayer::Private { id, .. }
            | awvm::semantic::ObservedPlayer::Public { id, .. } => id,
        };
        if !transitions
            .iter()
            .any(|transition| transition.post.recipient.as_ref() == Some(id))
        {
            return Err(TransitionApplyError::MissingPlayerTransition(
                id.to_string(),
            ));
        }
    }
    Ok(())
}

/// Reject a projection that names a player the registry does not hold, before
/// the world changes. A faction lookup that fails halfway through leaves the
/// ECS between two states, so make reconciliation all-or-nothing.
fn ensure_players_are_known(
    world: &World,
    transitions: &[ObservedTransition],
) -> Result<(), TransitionApplyError> {
    // A world with no registry does no faction lookups either, so it has
    // nothing to check.
    let Some(registry) = world.get_resource::<ReplayPlayerRegistry>() else {
        return Ok(());
    };
    for transition in transitions {
        for player in &transition.post.players {
            let id = match player {
                awvm::semantic::ObservedPlayer::Private { id, .. }
                | awvm::semantic::ObservedPlayer::Public { id, .. } => id,
            };
            if registry.faction_for_player(id).is_none() {
                return Err(TransitionApplyError::UnknownPlayer(id.clone()));
            }
        }
    }
    Ok(())
}

fn consume_events(events: &[ObservedEvent]) {
    for event in events {
        match event {
            ObservedEvent::UnitMoved { .. }
            | ObservedEvent::UnitAppeared { .. }
            | ObservedEvent::UnitDisappeared { .. }
            | ObservedEvent::MovementStopped { .. }
            | ObservedEvent::CombatEngaged { .. }
            | ObservedEvent::UnitChanged { .. }
            | ObservedEvent::UnitRemoved { .. }
            | ObservedEvent::TileChanged { .. }
            | ObservedEvent::PlayerChanged { .. }
            | ObservedEvent::AreaStrikeResolved { .. }
            | ObservedEvent::PublicEvent { .. } => {}
        }
    }
}

fn collect_owned_units(
    transitions: &[ObservedTransition],
) -> Result<BTreeMap<VmUnitId, ObservedUnit>, TransitionApplyError> {
    let mut units = BTreeMap::new();
    for transition in transitions {
        for unit in &transition.post.units {
            let ObservedUnitRef::Friendly { unit: id } = &unit.reference else {
                continue;
            };
            if transition.post.recipient.as_ref() != Some(&unit.owner) {
                continue;
            }
            let id = *id;
            if let Some(previous) = units.insert(id, unit.clone())
                && previous != *unit
            {
                return Err(TransitionApplyError::InconsistentUnit(id.get()));
            }
        }
    }
    Ok(units)
}

fn collect_recipient_units(
    world: &mut World,
    transition: &ObservedTransition,
) -> Result<BTreeMap<VmUnitId, ObservedUnit>, TransitionApplyError> {
    world.init_resource::<RecipientEnemyIds>();
    let moved_enemies = transition
        .events
        .iter()
        .filter_map(|event| match event {
            ObservedEvent::UnitMoved {
                unit: ObservedUnitRef::Enemy { .. },
                from,
                to,
                ..
            } => Some((*from, *to)),
            ObservedEvent::UnitMoved { .. }
            | ObservedEvent::UnitAppeared { .. }
            | ObservedEvent::UnitDisappeared { .. }
            | ObservedEvent::MovementStopped { .. }
            | ObservedEvent::CombatEngaged { .. }
            | ObservedEvent::UnitChanged { .. }
            | ObservedEvent::UnitRemoved { .. }
            | ObservedEvent::TileChanged { .. }
            | ObservedEvent::PlayerChanged { .. }
            | ObservedEvent::AreaStrikeResolved { .. }
            | ObservedEvent::PublicEvent { .. } => None,
        })
        .collect::<Vec<_>>();
    let mut used = std::collections::HashSet::new();
    let mut units = BTreeMap::new();
    for unit in &transition.post.units {
        let id = match unit.reference {
            ObservedUnitRef::Friendly { unit } => unit,
            ObservedUnitRef::Enemy { position } => {
                let post = position;
                let moved_from = moved_enemies
                    .iter()
                    .find_map(|(from, to)| (*to == position).then_some(*from));
                let existing = moved_from
                    .and_then(|position| recipient_enemy_at(world, position))
                    .or_else(|| recipient_enemy_at(world, post))
                    .filter(|id| !used.contains(id));
                existing.unwrap_or_else(|| spawn_recipient_enemy(world, unit, post))
            }
        };
        used.insert(id);
        units.insert(id, unit.clone());
    }
    Ok(units)
}

fn recipient_enemy_at(world: &World, position: Pos) -> Option<VmUnitId> {
    let entity = world
        .resource::<BoardIndex>()
        .unit_entity(position)
        .ok()
        .flatten()?;
    world.get::<RecipientEnemy>(entity)?;
    world.get::<UnitId>(entity).map(|id| id.0)
}

fn spawn_recipient_enemy(world: &mut World, unit: &ObservedUnit, position: Pos) -> VmUnitId {
    let id = loop {
        let candidate = {
            let mut ids = world.resource_mut::<RecipientEnemyIds>();
            let candidate = ids.next;
            ids.next = ids.next.saturating_sub(1);
            VmUnitId::new(candidate)
        };
        if world
            .resource::<StrongIdMap<UnitId>>()
            .get(&UnitId(candidate))
            .is_none()
        {
            break candidate;
        }
    };
    let root = board_root(world);
    let mut spawned = world.spawn((
        UnitId(id),
        Unit(unit.kind),
        MapPosition::from(position),
        RecipientEnemy,
    ));
    if let Some(root) = root {
        spawned.insert(BoardOf(root));
    }
    id
}

/// Keep the projections the ECS was reconciled from.
///
/// Presentation visibility is a restatement of one of these, so a viewpoint
/// change can re-select without asking the rules engine again.
fn store_observations(world: &mut World, transitions: &[ObservedTransition]) {
    world.init_resource::<RecipientObservations>();
    world.resource_mut::<RecipientObservations>().set(
        transitions
            .iter()
            .map(|transition| transition.post.clone())
            .collect(),
    );
}

fn sync_replay_state(world: &mut World, post: &Observation) -> Result<(), TransitionApplyError> {
    let mut state = world
        .get_resource_mut::<ReplayState>()
        .ok_or(TransitionApplyError::MissingResource("ReplayState"))?;
    state.day =
        u32::try_from(post.turn.day).map_err(|_| TransitionApplyError::OutOfRange("turn.day"))?;
    state.active_player_id = Some(post.turn.active_player.clone());
    Ok(())
}

fn sync_weather(world: &mut World, post: &Observation) {
    // Unlike ReplayState, weather is optional: headless fixtures reconcile board
    // and unit facts without installing the presentation resource.
    match world.get_resource_mut::<CurrentWeather>() {
        // Only new weather marks the resource changed: that change redraws
        // every tile and so restarts every building's animation.
        Some(mut weather) => {
            if weather.weather() != post.weather.kind {
                weather.set(post.weather.kind);
            }
        }
        None => debug!("Skipping weather sync: CurrentWeather is not installed"),
    }
}

fn sync_tiles(
    world: &mut World,
    transitions: &[ObservedTransition],
) -> Result<HashMap<Pos, u8>, TransitionApplyError> {
    let first = &transitions[0].post;
    let tile_updates = first
        .board
        .positions()
        .map(|position| {
            let tile = transitions
                .iter()
                .map(|transition| transition.post.board.tile(position))
                .find(|tile| tile.visibility == awvm::semantic::TileVisibility::Visible)
                .unwrap_or_else(|| first.board.tile(position));
            let terrain_entity = world
                .resource::<BoardIndex>()
                .terrain_entity(position)
                .map_err(|_| TransitionApplyError::MissingTerrain(position))?;
            let graphical = world
                .get::<TerrainTile>(terrain_entity)
                .ok_or(TransitionApplyError::MissingTerrain(position))?
                .terrain;
            let owner = match &tile.owner {
                ObservedTileOwner::NotOwnable => None,
                ObservedTileOwner::Neutral => Some(MapFaction::Neutral),
                ObservedTileOwner::Owned(player) => {
                    let faction = world
                        .resource::<ReplayPlayerRegistry>()
                        .faction_for_player(player)
                        .ok_or_else(|| TransitionApplyError::UnknownPlayer(player.clone()))?;
                    Some(MapFaction::Player(faction))
                }
            };
            let graphical = match (graphical, owner) {
                (awbrn_types::GraphicalTerrain::Property(property), Some(owner)) => {
                    awbrn_types::GraphicalTerrain::Property(property_shown(
                        property,
                        tile.terrain,
                        owner,
                    ))
                }
                (terrain, _) => terrain,
            };
            let graphical = match (graphical, tile.silo) {
                (
                    awbrn_types::GraphicalTerrain::MissileSilo(_),
                    Some(awvm::semantic::Silo::Ready),
                ) => awbrn_types::GraphicalTerrain::MissileSilo(
                    awbrn_types::MissileSiloStatus::Loaded,
                ),
                (
                    awbrn_types::GraphicalTerrain::MissileSilo(_),
                    Some(awvm::semantic::Silo::Spent),
                ) => awbrn_types::GraphicalTerrain::MissileSilo(
                    awbrn_types::MissileSiloStatus::Unloaded,
                ),
                (terrain, _) => terrain,
            };
            let graphical = match (graphical, tile.terrain, tile.destructible_hp()) {
                (
                    awbrn_types::GraphicalTerrain::PipeSeam(direction),
                    awvm::ruleset::Terrain::Plain,
                    None,
                ) => awbrn_types::GraphicalTerrain::PipeRubble(match direction {
                    awbrn_types::PipeSeamType::Horizontal => {
                        awbrn_types::PipeRubbleType::Horizontal
                    }
                    awbrn_types::PipeSeamType::Vertical => awbrn_types::PipeRubbleType::Vertical,
                }),
                (terrain, _, _) => terrain,
            };
            let hp = tile
                .destructible_hp()
                .map(|hp| {
                    u8::try_from(hp)
                        .map(TerrainHp)
                        .map_err(|_| TransitionApplyError::OutOfRange("tile.destructible_hp"))
                })
                .transpose()?;
            Ok((position, terrain_entity, graphical, hp, tile.capture_points))
        })
        .collect::<Result<Vec<_>, TransitionApplyError>>()?;

    for (position, entity, graphical, hp, _) in &tile_updates {
        // Most tiles are untouched by any given action. Writing them anyway
        // would mark every terrain entity as changed and re-render the board.
        let unchanged = world
            .get::<TerrainTile>(*entity)
            .is_some_and(|tile| tile.terrain == *graphical)
            && world.get::<TerrainHp>(*entity).copied() == *hp;
        if unchanged {
            continue;
        }

        world
            .resource_mut::<GameMap>()
            .set_terrain(*position, *graphical);
        let mut entity = world.entity_mut(*entity);
        entity.insert(TerrainTile {
            terrain: *graphical,
        });
        if let Some(hp) = hp {
            entity.insert(*hp);
        } else {
            entity.remove::<TerrainHp>();
        }
    }
    Ok(tile_updates
        .into_iter()
        .filter_map(|(position, _, _, _, capture)| capture.map(|value| (position, value)))
        .collect())
}

/// The property to draw on a tile of `terrain` that `owner` holds.
///
/// A property keeps its kind for the whole match, except that the HQ of an
/// army that is out becomes a city, and is an HQ again when an archive steps
/// back to before that.
fn property_shown(
    drawn: awbrn_types::Property,
    terrain: awvm::ruleset::Terrain,
    owner: MapFaction,
) -> awbrn_types::Property {
    use awbrn_types::Property;
    match (drawn, terrain, owner) {
        (Property::HQ(_), awvm::ruleset::Terrain::City, _) => Property::City(owner),
        (Property::City(_), awvm::ruleset::Terrain::Hq, MapFaction::Player(player)) => {
            Property::HQ(player)
        }
        _ => drawn.with_owner(owner),
    }
}

fn sync_units(
    world: &mut World,
    units: &BTreeMap<VmUnitId, ObservedUnit>,
    capture_points: &HashMap<Pos, u8>,
) -> Result<(), TransitionApplyError> {
    let existing: Vec<(VmUnitId, Entity)> = {
        let mut query = world.query::<(Entity, &UnitId)>();
        query
            .iter(world)
            .map(|(entity, id)| (id.0, entity))
            .collect()
    };
    for (id, entity) in existing {
        if !units.contains_key(&id) {
            world.despawn(entity);
        }
    }

    let board_root = board_root(world);
    for (id, unit) in units {
        let entity = world
            .resource::<StrongIdMap<UnitId>>()
            .get(&UnitId(*id))
            .unwrap_or_else(|| {
                // No tile until it is placed below with the others: a stand-in
                // tile would index it over whatever stands there.
                let mut spawned = world.spawn((UnitId(*id), Unit(unit.kind)));
                if let Some(root) = board_root {
                    spawned.insert(BoardOf(root));
                }
                spawned.id()
            });
        sync_unit_components(world, entity, unit)?;
    }

    // Rebuild relationships only after every transport exists. Sorting by the
    // typed cargo slot keeps Bevy's fixed relationship array deterministic.
    for id in units.keys() {
        let entity = world
            .resource::<StrongIdMap<UnitId>>()
            .get(&UnitId(*id))
            .ok_or(TransitionApplyError::MissingUnit(id.get()))?;
        world.entity_mut(entity).remove::<CarriedBy>();
    }
    // A unit moving onto a tile another unit has yet to leave would be indexed
    // over it, so every unit that moves leaves its tile before any arrives.
    for (id, unit) in units {
        let entity = world
            .resource::<StrongIdMap<UnitId>>()
            .get(&UnitId(*id))
            .ok_or(TransitionApplyError::MissingUnit(id.get()))?;
        let target = match unit.location {
            Location::Board { position } => Some(MapPosition::from(position)),
            Location::Cargo { .. } => None,
        };
        if world
            .get::<MapPosition>(entity)
            .is_some_and(|current| Some(*current) != target)
        {
            world.entity_mut(entity).remove::<MapPosition>();
        }
    }
    for (id, unit) in units {
        let entity = world
            .resource::<StrongIdMap<UnitId>>()
            .get(&UnitId(*id))
            .ok_or(TransitionApplyError::MissingUnit(id.get()))?;
        match &unit.location {
            Location::Board { position } => {
                world
                    .entity_mut(entity)
                    .insert(MapPosition::from(*position));
            }
            Location::Cargo { .. } => {
                world.entity_mut(entity).remove::<MapPosition>();
            }
        }
    }
    let mut cargo = units
        .iter()
        .filter_map(|(id, unit)| match unit.location {
            Location::Cargo { transport, slot } => Some((*id, transport, slot)),
            Location::Board { .. } => None,
        })
        .collect::<Vec<_>>();
    cargo.sort_by_key(|(id, transport, slot)| (transport.get(), *slot, id.get()));
    for (id, transport, _) in cargo {
        let entity = world
            .resource::<StrongIdMap<UnitId>>()
            .get(&UnitId(id))
            .ok_or(TransitionApplyError::MissingUnit(id.get()))?;
        let transport_entity = world
            .resource::<StrongIdMap<UnitId>>()
            .get(&UnitId(transport))
            .ok_or(TransitionApplyError::MissingUnit(transport.get()))?;
        world.entity_mut(entity).insert(CarriedBy(transport_entity));
    }

    sync_capture_progress(world, capture_points)
}

fn sync_unit_components(
    world: &mut World,
    entity: Entity,
    unit: &ObservedUnit,
) -> Result<(), TransitionApplyError> {
    let faction = world
        .resource::<ReplayPlayerRegistry>()
        .faction_for_player(&unit.owner)
        .ok_or_else(|| TransitionApplyError::UnknownPlayer(unit.owner.clone()))?;
    let fuel =
        u32::try_from(unit.fuel).map_err(|_| TransitionApplyError::OutOfRange("unit.fuel"))?;
    let ammo =
        u32::try_from(unit.ammo).map_err(|_| TransitionApplyError::OutOfRange("unit.ammo"))?;
    let vision = awvm::ruleset::profile(unit.kind).vision;
    let vision =
        u32::try_from(vision).map_err(|_| TransitionApplyError::OutOfRange("unit.vision"))?;

    let mut entity = world.entity_mut(entity);
    entity.insert((
        Unit(unit.kind),
        Faction(faction),
        Fuel(fuel),
        Ammo(ammo),
        VisionRange(vision),
    ));
    entity.insert(GraphicalHp::from(unit.hp));
    if unit.action == UnitAction::Ready {
        entity.insert(UnitActive);
    } else {
        entity.remove::<UnitActive>();
    }
    if unit.concealment == awvm::semantic::Concealment::Hidden {
        entity.insert(Hiding);
    } else {
        entity.remove::<Hiding>();
    }
    Ok(())
}

fn sync_capture_progress(
    world: &mut World,
    capture_points: &HashMap<Pos, u8>,
) -> Result<(), TransitionApplyError> {
    // AWVM stores points that the property still owes. The ECS component stores
    // points already paid, because capture actions add unit HP to it.
    let positions: Vec<(Entity, Pos)> = {
        let mut query = world.query_filtered::<(Entity, &MapPosition), With<Unit>>();
        query
            .iter(world)
            .map(|(entity, position)| (entity, position.position()))
            .collect()
    };
    for (entity, position) in positions {
        let mut entity = world.entity_mut(entity);
        if let Some(points) = capture_points.get(&position).copied()
            && let Some(progress) = CaptureProgress::from_remaining_points(points)
        {
            entity.insert(progress);
        } else {
            entity.remove::<CaptureProgress>();
        }
    }
    Ok(())
}

#[derive(Debug, thiserror::Error)]
pub enum TransitionApplyError {
    #[error("an observed transition set cannot be empty")]
    EmptyTransitionSet,
    #[error("recipient post-observations disagree on public state")]
    InconsistentPostObservations,
    #[error("no observed transition for player {0:?}")]
    MissingPlayerTransition(String),
    #[error("recipient post-observations disagree on unit {0}")]
    InconsistentUnit(u32),
    #[error("unknown player {0}")]
    UnknownPlayer(PlayerId),
    #[error("missing unit {0}")]
    MissingUnit(u32),
    #[error("missing terrain at {0}")]
    MissingTerrain(Pos),
    #[error("missing ECS resource {0}")]
    MissingResource(&'static str),
    #[error("{0} exceeds the ECS presentation domain")]
    OutOfRange(&'static str),
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_types::Weather;

    #[test]
    fn sync_capture_progress_counts_down_from_the_authoritative_value() {
        let mut world = World::new();
        let position = Pos::new(0, 0);
        let unit = world
            .spawn((
                MapPosition::from(position),
                Unit(awbrn_types::Unit::Infantry),
            ))
            .id();
        let capture_points = HashMap::from([(position, 15)]);

        sync_capture_progress(&mut world, &capture_points).unwrap();

        assert_eq!(
            world
                .get::<CaptureProgress>(unit)
                .map(|progress| progress.value()),
            Some(5)
        );
    }

    /// An army that leaves a match loses its HQ, which becomes a city, and a
    /// step back makes it an HQ again.
    #[test]
    fn an_hq_that_becomes_a_city_is_drawn_as_one_and_back() {
        use awbrn_types::{PlayerFaction, Property};
        use awvm::ruleset::Terrain;

        let army = MapFaction::Player(PlayerFaction::OrangeStar);
        let hq = Property::HQ(PlayerFaction::OrangeStar);
        for owner in [MapFaction::Neutral, army] {
            let city = property_shown(hq, Terrain::City, owner);
            assert_eq!(city, Property::City(owner));
            assert_eq!(property_shown(city, Terrain::Hq, army), hq);
        }
        assert_eq!(property_shown(hq, Terrain::Hq, army), hq);
        assert_eq!(
            property_shown(Property::Base(army), Terrain::Base, MapFaction::Neutral),
            Property::Base(MapFaction::Neutral)
        );
    }

    /// New weather redraws every tile, which restarts every building's
    /// animation, so a step in the weather already shown leaves the resource
    /// untouched.
    #[test]
    fn a_step_marks_the_weather_changed_only_when_it_changes() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../spec/fixtures/movement/infantry-plain-move.json"
        ))
        .unwrap();
        let state: awvm::semantic::State =
            serde_json::from_value(fixture["initial_state"].clone()).unwrap();
        let mut post = awvm::semantic::observe(
            &awvm::semantic::AwbwVisibility,
            &state,
            &state.turn.active_player,
        )
        .unwrap();
        let mut world = World::new();
        world.init_resource::<CurrentWeather>();

        for (weather, changed) in [
            (Weather::Clear, false),
            (Weather::Snow, true),
            (Weather::Snow, false),
        ] {
            post.weather.kind = weather;
            world.clear_trackers();
            sync_weather(&mut world, &post);
            assert_eq!(world.resource::<CurrentWeather>().weather(), weather);
            assert_eq!(
                world.is_resource_changed::<CurrentWeather>(),
                changed,
                "{weather:?}"
            );
        }
    }
}
