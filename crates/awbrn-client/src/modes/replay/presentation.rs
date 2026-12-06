//! Replay and live presentation over typed AWVM observation transitions.
//!
//! Historical actions advance the recorded-outcome adapter. Both historical
//! and live presentation then consume only recipient-safe
//! `ObservedTransition` values.

use awbw_replay::turn_models::Action;
use awvm::semantic::{ObservedEvent, ObservedTransition, ObservedUnitRef, PlayerId};
use awvm_awbw::unit_kind;
use bevy::{log, prelude::*};

use crate::features::event_bus::{EventSink, NewDay as ExternalNewDay};
use crate::features::player_roster::{
    PlayerFunds, PlayerPowerMeters, PlayerRosterConfig, PlayerUnitCosts, active_power_meter,
    emit_player_roster_updated, power_meters_from_observation,
};
use crate::modes::replay::navigation::ShowCourse;
use crate::modes::replay::roster::player_roster_seed_from_replay;
use crate::visuals::animation::UnitPathAnimation;
use awbrn_bevy::replay::{
    NewDay, ReplayState, ReplayTerrainKnowledge, ReplayViewpoint, TransitionApplyError,
    apply_observed_transition, apply_observed_transitions,
};
use awbrn_bevy::world::UnitId;
use awbrn_bevy::world::{BoardIndex, StrongIdMap};
use awbrn_types::UnitExt;

/// Historical replay source for the typed presentation boundary.
///
/// `RecordedAdapter` applies archived graphical outcomes and never executes an
/// AWVM command or reconstructs random tokens.
#[derive(Debug, Resource)]
pub struct ReplayTransitionSource {
    timeline: crate::replay_archive::ReplayTimeline,
    initial_terrain_knowledge: Option<ReplayTerrainKnowledge>,
}

impl ReplayTransitionSource {
    pub fn new(timeline: impl Into<crate::replay_archive::ReplayTimeline>) -> Self {
        Self {
            timeline: timeline.into(),
            initial_terrain_knowledge: None,
        }
    }

    pub(crate) fn set_initial_terrain_knowledge(&mut self, knowledge: ReplayTerrainKnowledge) {
        self.initial_terrain_knowledge = Some(knowledge);
    }

    /// Each player's view of the archive before any action is applied.
    ///
    /// Bootstrap spawns units from the replay's own roster, so the ECS is
    /// already populated; these projections are what a viewpoint switch made
    /// before the first action selects between.
    pub fn initial_observations(&self) -> Result<Vec<awvm::semantic::Observation>, String> {
        self.timeline.initial_observations()
    }

    /// The authoritative state before the first action, when the archive
    /// stores one.
    pub fn initial_state(&self) -> Option<&awvm::semantic::State> {
        self.timeline.initial_state()
    }

    /// The turn every boundary of the archive falls in.
    pub(crate) fn outline(
        &mut self,
        archive: &crate::replay_archive::ReplayArchive,
    ) -> Result<Vec<crate::replay_archive::ReplayBoundary>, String> {
        self.timeline.outline(archive)
    }

    fn rebuild_to(
        &mut self,
        replay: &crate::replay_archive::ReplayArchive,
        target_index: usize,
    ) -> Result<Vec<ObservedTransition>, String> {
        self.timeline.rebuild(replay, target_index)
    }
}

/// Terminal marker for a replay whose typed source can no longer be trusted.
///
/// A failed advance or projection desynchronizes the adapter from the archived
/// action stream, so every later action would compound the divergence. The
/// marker halts advancement instead of logging once per remaining action.
#[derive(Resource, Debug)]
pub struct ReplayTransitionFailed;

#[derive(Resource, Debug, Default)]
pub struct ReplayAdvanceLock {
    active_entity: Option<Entity>,
    deferred_transitions: Option<DeferredTransitions>,
}

impl ReplayAdvanceLock {
    pub fn is_active(&self) -> bool {
        self.active_entity.is_some()
    }

    fn activate_typed(&mut self, entity: Entity, transitions: Vec<ObservedTransition>) {
        self.active_entity = Some(entity);
        self.deferred_transitions = Some(DeferredTransitions::Complete(transitions));
    }

    fn activate_recipient(&mut self, entity: Entity, transition: ObservedTransition) {
        self.active_entity = Some(entity);
        self.deferred_transitions = Some(DeferredTransitions::Recipient(Box::new(transition)));
    }

    /// Hold the board for a beat, which applies `transitions` when it
    /// commits.
    pub(crate) fn hold(&mut self, entity: Entity, transitions: DeferredTransitions) {
        self.active_entity = Some(entity);
        self.deferred_transitions = Some(transitions);
    }

    /// The transitions `entity` holds the board for, taken without letting
    /// the board go: a beat commits its action before its last effect ends.
    pub(crate) fn take_deferred(&mut self, entity: Entity) -> Option<DeferredTransitions> {
        if self.active_entity != Some(entity) {
            return None;
        }
        self.deferred_transitions.take()
    }

    /// Hold the board for an animation nothing is going to run.
    #[cfg(test)]
    pub(crate) fn hold_for_test(&mut self, entity: Entity) {
        self.active_entity = Some(entity);
    }

    pub fn active_entity(&self) -> Option<Entity> {
        self.active_entity
    }

    pub fn release_for(&mut self, entity: Entity) -> Option<ReplayAnimationFollowup> {
        if self.active_entity != Some(entity) {
            return None;
        }

        self.active_entity = None;
        Some(ReplayAnimationFollowup {
            transitions: self.deferred_transitions.take(),
        })
    }
}

#[derive(Debug)]
pub struct ReplayAnimationFollowup {
    pub transitions: Option<DeferredTransitions>,
}

#[derive(Debug)]
pub struct ReplayFollowupCommand {
    pub transitions: Option<DeferredTransitions>,
}

impl Command for ReplayFollowupCommand {
    type Out = ();

    fn apply(self, world: &mut World) {
        if let Some(transitions) = self.transitions {
            // The apply paths already emit the roster snapshot.
            crate::modes::replay::beats::present_with_beat(transitions, world);
            return;
        }
        emit_player_roster_updated(world);
    }
}

#[derive(Debug)]
pub enum DeferredTransitions {
    Complete(Vec<ObservedTransition>),
    Recipient(Box<ObservedTransition>),
}

impl DeferredTransitions {
    pub fn as_slice(&self) -> &[ObservedTransition] {
        match self {
            Self::Complete(transitions) => transitions,
            Self::Recipient(transition) => std::slice::from_ref(transition),
        }
    }
}

/// Apply one live server transition through the same typed presentation and
/// animation path used by archived replay playback.
#[derive(Debug)]
pub struct LiveTransitionCommand {
    pub transition: ObservedTransition,
    /// Whether the camera follows the move, as a replay's watched step: a
    /// move by a seat other than the viewer's, played as it comes. The
    /// player holding the camera, or the whole map being open, still keeps
    /// it where it is: the camera turns the follow down (see
    /// [`crate::features::camera::ask_to_follow`]). A camera the player took
    /// is not asked at all.
    pub follow: bool,
}

impl Command for LiveTransitionCommand {
    type Out = ();

    fn apply(self, world: &mut World) {
        // A camera the player took is not followed until their turn, and a
        // step skimmed meanwhile is not kept to go to then: the turn gives
        // the camera back to frame their army, not the other side's past.
        let taken = world
            .get_resource::<crate::features::camera::CameraTaken>()
            .is_some_and(crate::features::camera::CameraTaken::is_taken);
        if self.follow && taken {
            crate::modes::replay::beats::forget_pending_follow(world);
        } else if self.follow {
            crate::modes::replay::beats::follow_action(
                std::slice::from_ref(&self.transition),
                None,
                world,
            );
        }
        if start_typed_movement_animation(
            std::slice::from_ref(&self.transition),
            DeferredTransitions::Recipient(Box::new(self.transition.clone())),
            world,
        ) {
            return;
        }
        crate::modes::replay::beats::present_with_beat(
            DeferredTransitions::Recipient(Box::new(self.transition)),
            world,
        );
    }
}

/// Apply one transition for every player, through the same animation path as
/// archived replay playback.
///
/// A local board that holds the whole state, such as a move planner, uses
/// this. Every unit keeps its own ID, because no projection hides one.
#[derive(Debug)]
pub struct CompleteTransitionCommand {
    pub transitions: Vec<ObservedTransition>,
}

impl Command for CompleteTransitionCommand {
    type Out = ();

    fn apply(self, world: &mut World) {
        if start_typed_movement_animation(
            &self.transitions,
            DeferredTransitions::Complete(self.transitions.clone()),
            world,
        ) {
            return;
        }
        crate::modes::replay::beats::present_with_beat(
            DeferredTransitions::Complete(self.transitions),
            world,
        );
    }
}

/// A custom Command for processing replay turn actions.
#[derive(Debug)]
pub struct ReplayTurnCommand {
    pub index: usize,
}

impl Command for ReplayTurnCommand {
    type Out = ();

    fn apply(self, world: &mut World) {
        if !world.contains_resource::<ReplayTransitionSource>() {
            log::error!("Cannot advance replay without a typed transition source");
            return;
        }
        self.apply_typed(world);
    }
}

/// Stand at one stable replay action boundary without presenting the actions
/// used to calculate it. The adapter is rebuilt in local memory first; only
/// the final projections are committed to the ECS.
///
/// The boundary may be behind the viewer or ahead of them. Either way it is
/// arrived at rather than played through, which is what separates a jump from
/// the step-by-step reading the archive is otherwise presented by.
#[derive(Debug)]
pub struct ReplaySeekCommand {
    pub target_index: u32,
}

impl Command for ReplaySeekCommand {
    type Out = ();

    fn apply(self, world: &mut World) {
        // A seek lands somewhere of its own; the camera does not go on to a
        // step skimmed before it.
        crate::modes::replay::beats::forget_pending_follow(world);
        if world
            .get_resource::<ReplayAdvanceLock>()
            .is_some_and(ReplayAdvanceLock::is_active)
        {
            return;
        }

        let Some(replay) = world.get_resource::<crate::loading::LoadedReplay>() else {
            log::error!("Cannot rewind replay without a loaded replay");
            return;
        };
        let target_index = usize::try_from(self.target_index)
            .unwrap_or(usize::MAX)
            .min(replay.0.len());

        if !world.contains_resource::<ReplayTransitionSource>() {
            log::error!("Cannot rewind replay without a typed transition source");
            return;
        }
        let rebuilt = world.resource_scope(|world, mut source: Mut<ReplayTransitionSource>| {
            let replay = &world.resource::<crate::loading::LoadedReplay>().0;
            source.rebuild_to(replay, target_index)
        });
        let transitions = match rebuilt {
            Ok(rebuilt) => rebuilt,
            Err(error) => {
                log::error!("{error}");
                return;
            }
        };

        // Reset action-derived roster caches before applying the final AWVM
        // projections. All of this happens in one deferred command, between
        // rendered frames, so no intermediate replay state is observable.
        reset_player_roster_for_rewind(target_index, world);
        if let Some(knowledge) = world
            .resource::<ReplayTransitionSource>()
            .initial_terrain_knowledge
            .clone()
        {
            world.insert_resource(knowledge);
        }
        if let Err(error) = apply_typed_transitions(&transitions, world, true) {
            log::error!("Could not apply typed replay presentation transition: {error}");
            return;
        }
        world.resource_mut::<ReplayState>().next_action_index = target_index as u32;
        world.remove_resource::<ReplayTransitionFailed>();
    }
}

impl ReplayTurnCommand {
    fn apply_typed(self, world: &mut World) {
        if world.contains_resource::<ReplayTransitionFailed>() {
            return;
        }

        let observed = {
            world.resource_scope(|world, mut source: Mut<ReplayTransitionSource>| {
                let replay = &world.resource::<crate::loading::LoadedReplay>().0;
                source.timeline.advance(replay, self.index)
            })
        };
        let observed = match observed {
            Ok(observed) => observed,
            Err(error) => {
                log::error!("{error}");
                world.insert_resource(ReplayTransitionFailed);
                return;
            }
        };

        let cost_updates = world
            .resource::<crate::loading::LoadedReplay>()
            .0
            .awbw()
            .and_then(|replay| replay.turns.get(self.index))
            .map(collect_player_roster_unit_cost_updates)
            .unwrap_or_default();
        if let Some(mut unit_costs) = world.get_resource_mut::<PlayerUnitCosts>() {
            for (unit_id, cost) in cost_updates {
                unit_costs.set(unit_id, cost);
            }
        }

        let hint = world
            .resource::<crate::loading::LoadedReplay>()
            .0
            .awbw()
            .and_then(|replay| replay.turns.get(self.index))
            .and_then(crate::modes::replay::beats::archived_strike);
        if let Some(mut slot) =
            world.get_resource_mut::<crate::modes::replay::beats::ArchivedStrike>()
        {
            slot.0 = hint;
        }
        // The step is watched, so the camera goes to it when it is off
        // screen, before the walk sets out.
        crate::modes::replay::beats::follow_action(&observed, hint, world);

        if start_typed_movement_animation(
            &observed,
            DeferredTransitions::Complete(observed.clone()),
            world,
        ) {
            return;
        }

        crate::modes::replay::beats::present_with_beat(
            DeferredTransitions::Complete(observed),
            world,
        );
    }
}

pub(crate) fn apply_deferred_transitions(transitions: &DeferredTransitions, world: &mut World) {
    match transitions {
        DeferredTransitions::Complete(transitions) => {
            if let Err(error) = apply_typed_transitions(transitions, world, true) {
                log::error!("Could not apply typed replay presentation transition: {error}");
                world.insert_resource(ReplayTransitionFailed);
            }
        }
        DeferredTransitions::Recipient(transition) => {
            apply_recipient_transition(transition, world);
        }
    }
}

fn apply_typed_transitions(
    transitions: &[ObservedTransition],
    world: &mut World,
    emit_new_day: bool,
) -> Result<(), TransitionApplyError> {
    let previous_day = world
        .get_resource::<ReplayState>()
        .map_or(1, |state| state.day);
    apply_observed_transitions(world, transitions)?;
    sync_player_roster_from_transition(transitions, world);
    let current_day = world
        .get_resource::<ReplayState>()
        .map_or(previous_day, |state| state.day);
    if emit_new_day && current_day != previous_day {
        world.trigger(NewDay { day: current_day });
    }
    emit_player_roster_updated(world);
    Ok(())
}

fn reset_player_roster_for_rewind(target_index: usize, world: &mut World) {
    let rebuilt = {
        let replay = &world.resource::<crate::loading::LoadedReplay>().0;
        let Some(replay) = replay.awbw() else {
            return;
        };
        let Some((config, funds, mut unit_costs)) = player_roster_seed_from_replay(replay) else {
            return;
        };
        for action in replay.turns.iter().take(target_index) {
            for (unit_id, cost) in collect_player_roster_unit_cost_updates(action) {
                unit_costs.set(unit_id, cost);
            }
        }
        (config, funds, unit_costs)
    };
    let (config, funds, unit_costs) = rebuilt;
    world.insert_resource(config);
    world.insert_resource(funds);
    world.insert_resource(unit_costs);
    let power_meters = (target_index == 0)
        .then(|| {
            world
                .resource::<ReplayTransitionSource>()
                .initial_observations()
                .ok()
                .and_then(|observations| observations.first().map(power_meters_from_observation))
        })
        .flatten()
        .unwrap_or_default();
    world.insert_resource(power_meters);
}

fn apply_recipient_transition(transition: &ObservedTransition, world: &mut World) {
    let previous_day = world
        .get_resource::<ReplayState>()
        .map_or(1, |state| state.day);
    if let Err(error) = apply_observed_transition(world, transition) {
        log::error!("Could not apply live typed presentation transition: {error}");
        return;
    }
    sync_player_roster_from_transition(std::slice::from_ref(transition), world);
    let current_day = world
        .get_resource::<ReplayState>()
        .map_or(previous_day, |state| state.day);
    if current_day != previous_day {
        world.trigger(NewDay { day: current_day });
    }
    emit_player_roster_updated(world);
}

fn sync_player_roster_from_transition(transitions: &[ObservedTransition], world: &mut World) {
    let updates = transitions
        .iter()
        .flat_map(|transition| transition.post.players.iter())
        .filter_map(|player| Some((player.id().clone(), u32::try_from(player.funds()?).ok()?)))
        .collect::<Vec<_>>();
    if let Some(mut player_funds) = world.get_resource_mut::<PlayerFunds>() {
        for (player, funds) in updates {
            player_funds.set(player, funds);
        }
    }

    let statuses = transitions
        .first()
        .into_iter()
        .flat_map(|transition| transition.post.players.iter())
        .map(|player| match player {
            awvm::semantic::ObservedPlayer::Private { id, status, .. }
            | awvm::semantic::ObservedPlayer::Public { id, status, .. } => (id.clone(), *status),
        })
        .collect::<Vec<_>>();
    // Power meter inputs are public in AWVM, so every transition reports them
    // for every player and the first one is authoritative for all of them.
    let power_meters = transitions
        .first()
        .into_iter()
        .flat_map(|transition| transition.post.players.iter())
        .filter_map(|player| Some((player.id().clone(), active_power_meter(player)?)))
        .collect::<Vec<_>>();
    if let Some(mut meters) = world.get_resource_mut::<PlayerPowerMeters>() {
        for (player, meter) in power_meters {
            meters.set(player, meter);
        }
    }

    if let Some(mut config) = world.get_resource_mut::<PlayerRosterConfig>() {
        for (player, status) in statuses {
            if let Some(entry) = config
                .players
                .iter_mut()
                .find(|entry| entry.player_id == player)
            {
                entry.eliminated = status != awvm::semantic::PlayerStatus::Active;
            }
        }
    }
}

fn collect_player_roster_unit_cost_updates(action: &Action) -> Vec<(UnitId, u32)> {
    match action {
        Action::Build { new_unit, .. } => new_unit
            .values()
            .find_map(|unit| unit.get_value())
            .map(|unit| {
                vec![(
                    UnitId(awvm_awbw::unit_id(unit.units_id)),
                    unit.units_cost
                        .unwrap_or(unit_kind(unit.units_name).base_cost()),
                )]
            })
            .unwrap_or_default(),
        Action::Power(power_action) => power_action
            .unit_add
            .as_ref()
            .into_iter()
            .flat_map(|groups| groups.values())
            .flat_map(|group| {
                group.units.iter().map(|unit| {
                    (
                        UnitId(awvm_awbw::unit_id(unit.units_id)),
                        unit_kind(group.unit_name).base_cost(),
                    )
                })
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Turn a projected movement path into course-arrow tiles.
///
/// `ObservedEvent::UnitMoved` already reports only the stretch the recipient
/// could watch (`spec/semantics/fog.md`), so every position that reaches here
/// is one the viewer is entitled to see. `unit_visible` stays on the tile
/// because the archived AWBW path in `replay_path_tiles` still carries it.
fn typed_path_for_current_view(
    path: &[awbrn_map::Pos],
) -> Vec<crate::modes::replay::navigation::ReplayPathTile> {
    use crate::modes::replay::navigation::ReplayPathTile;

    path.iter()
        .map(|position| ReplayPathTile {
            position: *position,
            unit_visible: true,
        })
        .collect()
}

fn start_typed_movement_animation(
    transitions: &[ObservedTransition],
    deferred: DeferredTransitions,
    world: &mut World,
) -> bool {
    let Some((unit, origin, path)) = movement_for_current_view(transitions, world) else {
        return false;
    };
    if path.len() < 2 {
        return false;
    }
    let Some(entity) = entity_for_observed_unit(unit, origin, world) else {
        return false;
    };
    let Some(mut animation) = UnitPathAnimation::new(path.clone()) else {
        return false;
    };
    // An archive walks at the speed the viewer chose.
    if world
        .get_resource::<State<crate::core::GameMode>>()
        .is_some_and(|mode| *mode.get() == crate::core::GameMode::Replay)
        && let Some(playback) =
            world.get_resource::<crate::modes::replay::playback::ReplayPlayback>()
        && let Some(motion) = super::navigation::UnitPathMotion::with_speed(
            path.len() - 1,
            playback.speed.walk_factor(),
        )
    {
        animation.total_duration = motion.duration();
        animation.motion = motion;
    }
    // The walk waits for a camera still on its way to it (see
    // `animate_unit_paths`). With less motion the route shows a moment with
    // the unit at its start, as long as the archive's speed gives it, and
    // the unit then stands at the end of it.
    if world
        .get_resource::<crate::features::ReducedMotion>()
        .is_some_and(|reduced| reduced.0)
    {
        let shown = crate::modes::replay::beats::at_replay_speed(
            world,
            super::navigation::STILL_ROUTE_SHOWN,
        );
        animation.wait = shown;
        animation.cut = true;
    }
    // A move the viewer could watch nowhere reports an empty path and was
    // already rejected above, so the state change applies without motion.
    let arrow_path = typed_path_for_current_view(&path);
    world.entity_mut(entity).insert(animation);
    world.trigger(ShowCourse {
        entity,
        path: arrow_path,
    });
    match deferred {
        DeferredTransitions::Complete(transitions) => world
            .resource_mut::<ReplayAdvanceLock>()
            .activate_typed(entity, transitions),
        DeferredTransitions::Recipient(transition) => world
            .resource_mut::<ReplayAdvanceLock>()
            .activate_recipient(entity, *transition),
    }
    true
}

/// The transition the viewer sees the board through: the only one, or the
/// selected viewpoint's. A spectator has none of their own.
pub(crate) fn selected_transition<'a>(
    transitions: &'a [ObservedTransition],
    world: &World,
) -> Option<&'a ObservedTransition> {
    if transitions.len() == 1 {
        return transitions.first();
    }
    match world.get_resource::<ReplayViewpoint>() {
        Some(ReplayViewpoint::Player(player)) => transition_for_player(transitions, player),
        Some(ReplayViewpoint::ActivePlayer) => world
            .get_resource::<ReplayState>()
            .and_then(|state| state.active_player_id.as_ref())
            .and_then(|player| transition_for_player(transitions, player)),
        Some(ReplayViewpoint::Spectator) | None => None,
    }
}

fn movement_for_current_view(
    transitions: &[ObservedTransition],
    world: &World,
) -> Option<(ObservedUnitRef, awbrn_map::Pos, Vec<awbrn_map::Pos>)> {
    // A viewer without a seat watches each army walk from its own seat.
    let events: Vec<&ObservedEvent> = match selected_transition(transitions, world) {
        Some(transition) => transition.events.iter().collect(),
        None => transitions
            .iter()
            .flat_map(|transition| transition.events.iter())
            .filter(|event| {
                matches!(
                    event,
                    ObservedEvent::UnitMoved {
                        unit: ObservedUnitRef::Friendly { .. },
                        ..
                    } | ObservedEvent::UnitChanged {
                        unit: ObservedUnitRef::Friendly { .. },
                        ..
                    }
                )
            })
            .collect(),
    };
    events
        .iter()
        .find_map(|event| match event {
            ObservedEvent::UnitMoved {
                unit, from, path, ..
            } => Some((*unit, *from, path.to_vec())),
            _ => None,
        })
        .or_else(|| {
            events
                .iter()
                .find_map(|event| unloaded_course(event, world))
        })
}

/// The step a unit takes off its transport onto the tile it is unloaded
/// to, when `event` tells its own seat it was. An unload is no move to the
/// rules, but on the board the unit steps out of its transport and onto
/// its tile. Any other seat sees it only appear.
pub(crate) fn unloaded_course(
    event: &ObservedEvent,
    world: &World,
) -> Option<(ObservedUnitRef, awbrn_map::Pos, Vec<awbrn_map::Pos>)> {
    let ObservedEvent::UnitChanged {
        unit: unit @ ObservedUnitRef::Friendly { unit: id },
        state,
        reason: awvm::event::ObservedReason::Kind(awvm::event::EventKind::UnitUnloaded),
    } = event
    else {
        return None;
    };
    let awvm::semantic::Location::Board { position: to } = state.location else {
        return None;
    };
    let entity = world.resource::<StrongIdMap<UnitId>>().get(&UnitId(*id))?;
    let transport = world.get::<awbrn_bevy::world::CarriedBy>(entity)?.0;
    let from = world.get::<awbrn_bevy::MapPosition>(transport)?.0;
    (from != to).then(|| (*unit, from, vec![from, to]))
}

fn transition_for_player<'a>(
    transitions: &'a [ObservedTransition],
    player: &PlayerId,
) -> Option<&'a ObservedTransition> {
    transitions
        .iter()
        .find(|transition| transition.post.recipient.as_ref() == Some(player))
}

fn entity_for_observed_unit(
    unit: ObservedUnitRef,
    origin: awbrn_map::Pos,
    world: &World,
) -> Option<Entity> {
    match unit {
        ObservedUnitRef::Friendly { unit } => {
            world.resource::<StrongIdMap<UnitId>>().get(&UnitId(unit))
        }
        ObservedUnitRef::Enemy { .. } => world
            .resource::<BoardIndex>()
            .unit_entity(origin)
            .ok()
            .flatten(),
    }
}

/// Forward semantic day changes to registered client sinks.
pub(crate) fn on_new_day(trigger: On<NewDay>, sink: If<Res<EventSink<ExternalNewDay>>>) {
    sink.emit(ExternalNewDay { day: trigger.day });
}
