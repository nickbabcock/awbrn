//! Reading a unit without commanding it.
//!
//! Commanding a unit answers "what shall this do"; inspection answers "what is
//! this". The board already knows the second answer for every unit on it, and
//! until now it only offered the answer for the units the viewer was allowed to
//! move. A player watching an opponent's turn, a spectator, and anyone stepping
//! through a replay all looked at a board that reported nothing.
//!
//! Inspection is not a phase of [`super::PlayUiPhase`]. It is a subject that
//! sits beside the selection, so it cannot reach a menu and cannot commit. The
//! selection implies it: a commanded unit is an inspected unit, and the two
//! draw the same fields, so a player learns one language rather than two.

use std::collections::HashSet;

use awbrn_bevy::MapPosition;
use awbrn_bevy::world::{GameMap, Unit};
use awbrn_map::Pos;
use awbrn_types::UnitExt;
use awvm::semantic::PlayerId;
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

use crate::core::coords::{TILE_SIZE, position_to_world_translation};
use crate::core::{AppState, GameMode};
use crate::visuals::outline::{
    OUTLINE_SPRITE_SIZE, OUTLINE_WIDTH, OUTLINE_Z, boundary_edges, edge_is_horizontal,
    spawn_segment,
};

use crate::features::event_bus::{
    EventSink, InspectedSight, InspectedUnitReadout, UnitInspectionChanged, js_player_id,
};

use super::visuals::spawn_reach;
use super::{PendingMoveDestination, PlayUnitSelectionParams, SelectedUnit};
use crate::features::player_roster::{PlayerRosterConfig, player_id_for_faction};

/// The unit the board is currently reporting on.
///
/// One entity, or none. This never holds a unit the viewer cannot see: the
/// fields are derived from the viewer's own projection, and a unit missing from
/// that projection produces no fields and is therefore never inspected.
#[derive(Resource, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct InspectedUnit(pub Option<Entity>);

/// How far a unit reaches with each of its three senses.
///
/// The three sets are kept apart rather than merged because each is drawn in a
/// different form: movement is the only field a unit can stand in and is the
/// only one that gets a fill, while the other two are outlines that must lie
/// over it without burying it.
#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub struct InspectionFields {
    /// Where the unit stands, absent when nothing is inspected.
    pub origin: Option<Pos>,
    /// The tile the unit is being read *from*.
    ///
    /// The same as `origin` until the player proposes a move, and the proposed
    /// destination afterwards. Movement is asked of the tile a unit is on;
    /// sight and fire are asked of the tile it would be on, because that is
    /// the question a player holding a route open is actually asking.
    pub vantage: Option<Pos>,
    /// Everywhere the unit could move to.
    pub movement: HashSet<Pos>,
    /// Everywhere the unit could put a shot.
    pub fire: HashSet<Pos>,
    /// Everywhere the unit reveals. Empty in a match without fog.
    pub vision: HashSet<Pos>,
    /// Tiles the unit's sight reaches that still conceal a ground unit.
    ///
    /// These belong to the sight field and are drawn inside its boundary, not
    /// outside it. A wood a unit is looking straight at is a tile it is
    /// watching and cannot see into, and cutting it out of the ring would say
    /// the opposite: that the unit is not looking there at all.
    pub blind: HashSet<Pos>,
    /// The same three answers as numbers, for the readout.
    pub readout: Option<InspectionReadout>,
    /// Whether the selection is already painting this unit's movement.
    ///
    /// The reach is drawn once, by the selection when it holds the same unit.
    pub movement_drawn_by_selection: bool,
}

impl InspectionFields {
    /// Everywhere the unit's sight reaches: what it reveals, and what it
    /// watches without seeing into.
    ///
    /// This is the region the amber boundary is traced around. The two sets
    /// are kept apart because they are marked differently inside the ring, and
    /// joined here because the ring is one claim about how far the unit
    /// watches.
    pub fn sight_reach(&self) -> HashSet<Pos> {
        self.vision.union(&self.blind).copied().collect()
    }

    fn clear(&mut self) {
        self.origin = None;
        self.vantage = None;
        self.movement.clear();
        self.fire.clear();
        self.vision.clear();
        self.blind.clear();
        self.readout = None;
        self.movement_drawn_by_selection = false;
    }
}

/// What the readout says about an inspected unit.
///
/// These are the same facts the board paints. A player who only wants the
/// number should not have to read a field of color to get it, and a player
/// who cannot see color at all gets the whole feature here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InspectionReadout {
    /// Movement points, after fuel and the commander.
    pub movement: u32,
    /// Whether the unit has moved or acted this turn, so its movement is spent.
    pub moved: bool,
    /// The firing band, absent for a unit with no weapon that reaches.
    pub range: Option<(u32, u32)>,
    /// What the unit sees, absent in a match without fog.
    pub sight: Option<InspectedSight>,
}

#[derive(SystemParam)]
pub(crate) struct InspectionParams<'w, 's> {
    positions: Query<'w, 's, &'static MapPosition, With<Unit>>,
    kinds: Query<'w, 's, &'static Unit>,
}

/// Work out what the inspected unit reaches.
///
/// Everything here is asked of AWVM. Movement comes from the same search the
/// selection uses, sight from the same operators the fog projection uses, and
/// the firing band from the ruleset profile. The client owns none of these
/// rules and must not restate one, or the board and the outcome drift apart.
pub(crate) fn update_inspection_fields(
    inspected: Res<InspectedUnit>,
    selected: Res<SelectedUnit>,
    pending: Res<PendingMoveDestination>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    params: InspectionParams<'_, '_>,
    mut fields: ResMut<InspectionFields>,
) {
    // The subject moving is one reason to recompute; the match moving under a
    // held subject is the other. A commander power that lengthens a range, a
    // weather turn that closes an eye, a unit that arrives or dies — all of it
    // reaches the client as a new projection, so a changed projection is the
    // one signal that catches every rule change without naming any of them.
    // Otherwise a power would leave the last answer painted, and a painted
    // answer is one a player trusts.
    let projection_changed = unit_selection
        .observations
        .as_ref()
        .is_some_and(DetectChanges::is_changed)
        || unit_selection
            .viewpoint
            .as_ref()
            .is_some_and(DetectChanges::is_changed);
    if !inspected.is_changed()
        && !selected.is_changed()
        && !pending.is_changed()
        && !projection_changed
    {
        return;
    }

    let Some(entity) = inspected.0 else {
        if fields.origin.is_some() {
            fields.clear();
        }
        return;
    };

    let mut next = InspectionFields::default();
    if let Some(origin) = params
        .positions
        .get(entity)
        .ok()
        .map(|position| position.position())
    {
        // A route held open moves the subject without moving the unit. The
        // fields follow the ghost, because a player weighing a destination is
        // asking what they will see and hit from there rather than from here.
        let vantage = pending
            .0
            .as_ref()
            .filter(|proposal| proposal.unit == entity)
            .map_or(origin, |proposal| proposal.destination);
        next.origin = Some(origin);
        next.vantage = Some(vantage);
        next.movement_drawn_by_selection = selected
            .0
            .is_some_and(|selection| selection.entity == entity);
        collect_fields(
            entity,
            origin,
            vantage,
            next.movement_drawn_by_selection,
            &unit_selection,
            &params,
            &mut next,
        );
    }

    if *fields != next {
        *fields = next;
    }
}

/// Fill `into` with everything the unit at `origin` reaches.
///
/// A unit the viewer's projection does not describe leaves the fields empty
/// rather than guessed at. That is the same limit the order list already
/// carries, and an empty field says less than a wrong one.
fn collect_fields(
    entity: Entity,
    origin: Pos,
    vantage: Pos,
    commanded: bool,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
    params: &InspectionParams<'_, '_>,
    into: &mut InspectionFields,
) {
    // A projection gives every enemy a synthetic id, so the board's own id can
    // only ever name a friendly unit. The tile is what both sides agree on.
    let Some((session, unit_id)) = session_reading(origin, unit_selection) else {
        return;
    };
    let state = session.state();

    // Movement, from the search that answers for a unit of any seat. The
    // selection's own field answers only for the seat whose turn it is, which
    // is exactly the unit an inspection does not need help with.
    let mut movement_points = 0;
    // Where the unit can stop, kept apart from where it can get to. A shot is
    // fired from a standstill, so the firing band is measured from the first
    // and never from the second.
    let mut stops: Vec<Pos> = Vec::new();
    if let Ok(field) = awvm::query::reachable(state, unit_id) {
        movement_points = u32::try_from(field.budget()).unwrap_or(u32::MAX);
        // Everywhere the unit can get to, a tile it only walks through
        // included, as the selection shows it.
        for (position, _) in field.reach() {
            if position != origin {
                into.movement.insert(position);
            }
        }
        stops.extend(field.destinations().map(|(position, _)| position));
    }

    // Sight, and the tiles inside it that still hide a ground unit. Asked of
    // the vantage rather than of the unit, because the ground under a unit
    // that climbs to see is part of the answer.
    // Only in a match that has fog. On a map where nothing is hidden, sight
    // decides nothing: every tile is already seen by everyone, so a third
    // field painted over the board would be answering a question the match
    // settled before the first turn.
    let mut sight = None;
    if state.settings.fog
        && let Ok(vision) = awvm::query::vision_from(state, unit_id, vantage)
    {
        sight = Some(u32::try_from(vision.sight).unwrap_or(u32::MAX));
        into.vision.extend(vision.seen);
        into.blind.extend(vision.blind);
    }

    let Ok(unit) = params.kinds.get(entity) else {
        return;
    };
    let kind = unit.0;
    // A commander, or its power, may carry an indirect's shot further.
    let range = state
        .units
        .get(unit_id)
        .and_then(|unit| awvm::commander::attack_range(state, unit))
        .map(|range| (*range.start() as u32, *range.end() as u32));

    if let Some((minimum, maximum)) = range {
        let fires_in_place =
            vantage == origin && (state.units.get(unit_id)).is_some_and(|unit| unit.ammo > 0);
        for source in band_sources(minimum, commanded, fires_in_place, origin, &stops) {
            collect_band(source, minimum, maximum, &state.board, into);
        }
    }

    let moved = state
        .units
        .get(unit_id)
        .is_some_and(|unit| has_moved(state, unit));

    into.readout = Some(InspectionReadout {
        movement: movement_points,
        moved,
        range,
        sight: sight.map(|tiles| InspectedSight {
            tiles,
            base: kind.base_vision(),
        }),
    });
}

/// Whether `unit` has spent its movement this turn.
///
/// Only the army whose turn it is spends movement. Another army's units keep
/// last turn's action until their own turn starts, yet their reach is whole
/// for the turn ahead.
fn has_moved(state: &awvm::semantic::State, unit: &awvm::semantic::Unit) -> bool {
    unit.action != awvm::semantic::UnitAction::Ready
        && state.players.seat(&state.turn.active_player) == Some(unit.owner)
}

/// The tiles a unit's firing band is measured from, or nothing where the band
/// is not the player's answer.
///
/// A direct in hand has its targets marked on the units themselves, and the
/// tiles beside its ghost need no outline. An indirect in hand draws its band
/// from its own tile, until a destination elsewhere says it will not fire.
fn band_sources(
    minimum: u32,
    commanded: bool,
    fires_in_place: bool,
    origin: Pos,
    stops: &[Pos],
) -> Vec<Pos> {
    if commanded && (minimum <= 1 || !fires_in_place) {
        return Vec::new();
    }
    if minimum > 1 {
        // An indirect fires from where it stands, so its band is measured from
        // the origin and nowhere else.
        return vec![origin];
    }
    // A direct carries its reach with it, so the band is measured from every
    // tile it could stop on as well as the one it holds.
    let mut sources = stops.to_vec();
    if !sources.contains(&origin) {
        sources.push(origin);
    }
    sources
}

/// The unit standing at `position` in `state`.
///
/// An observation discloses the id of a friendly unit and withholds the id of
/// an enemy, replacing it with a synthetic one. A caller that needs to ask
/// about an enemy therefore cannot carry an id in from the board, and asks by
/// tile instead.
fn unit_at(state: &awvm::semantic::State, position: Pos) -> Option<&awvm::semantic::Unit> {
    state.units.iter().find(|unit| {
        matches!(
            unit.location,
            awvm::semantic::Location::Board { position: at } if at == position
        )
    })
}

/// The projection to read the unit at `position` from, and that unit's id in
/// it.
///
/// A viewer holding a seat reads their own projection and no other. What the
/// opponent knows is not theirs to see, and a unit their fog hides is a unit
/// they may not ask about — the projection enforces both by simply not
/// describing it.
///
/// A viewer holding no seat has no projection to call their own. A spectator
/// and a replay stepping through without a player locked in are outside the
/// match rather than inside it, and nothing is being kept from them. So the
/// answer comes from the projection of the unit's own commander, which is the
/// one view that describes the unit fully instead of as a silhouette. Any
/// other view would report an enemy's movement as the guess an opponent is
/// allowed to make rather than as the fact the unit itself knows.
///
/// Reifying is the cost here, and a seated viewer still pays it once. A viewer
/// without a seat pays it once per player the match holds, and only on the tap
/// that changes the subject.
/// The player whose eyes the board is currently being watched through.
///
/// A replay following the turn is a seat that changes hands rather than no
/// seat at all: the board it draws is fogged to whoever is playing, and a
/// reading that answered past that fog would contradict the picture around it.
fn seated_player<'a>(unit_selection: &'a PlayUnitSelectionParams<'_, '_>) -> Option<&'a PlayerId> {
    match unit_selection.viewpoint.as_deref()? {
        awbrn_bevy::replay::ReplayViewpoint::Player(player) => Some(player),
        awbrn_bevy::replay::ReplayViewpoint::ActivePlayer => unit_selection
            .replay_state
            .as_deref()?
            .active_player_id
            .as_ref(),
        awbrn_bevy::replay::ReplayViewpoint::Spectator => None,
    }
}

fn session_reading(
    position: Pos,
    unit_selection: &PlayUnitSelectionParams<'_, '_>,
) -> Option<(awvm::session::Session, awvm::semantic::UnitId)> {
    let observations = unit_selection.observations.as_deref()?;

    if let Some(player) = seated_player(unit_selection) {
        let observation = observations.for_player(player)?;
        let session = awvm::session::Session::from_observation(observation).ok()?;
        let unit = unit_at(session.state(), position)?.id;
        return Some((session, unit));
    }

    // A projection that only sees the unit is still an answer, and on a map
    // without fog it is the same answer. It is taken as the fallback so that a
    // unit whose own commander has no projection here — a live match sends one
    // view and one only — is still read rather than passed over.
    let mut seen_by_another = None;
    for observation in observations.all() {
        let Ok(session) = awvm::session::Session::from_observation(observation) else {
            continue;
        };
        let state = session.state();
        let Some(unit) = unit_at(state, position) else {
            continue;
        };
        let (id, owner) = (unit.id, unit.owner);
        if observation
            .recipient
            .as_ref()
            .is_some_and(|recipient| state.players.seat(recipient) == Some(owner))
        {
            return Some((session, id));
        }
        seen_by_another.get_or_insert((session, id));
    }
    seen_by_another
}

/// Add every tile between `minimum` and `maximum` steps of `from`.
///
/// The ruleset measures range as Manhattan distance, so the band is a diamond
/// and the walk is bounded by the range rather than by the board.
fn collect_band(
    from: Pos,
    minimum: u32,
    maximum: u32,
    board: &awvm::semantic::Board,
    into: &mut InspectionFields,
) {
    let radius = i16::try_from(maximum).unwrap_or(i16::MAX);
    for dy in -radius..=radius {
        let span = radius - dy.abs();
        for dx in -span..=span {
            let distance = u32::from(dx.unsigned_abs()) + u32::from(dy.unsigned_abs());
            if distance < minimum {
                continue;
            }
            let Some(position) = offset(from, dx, dy) else {
                continue;
            };
            if board.contains(position) {
                into.fire.insert(position);
            }
        }
    }
}

/// The coordinate `dx` right and `dy` down of `from`, where one exists.
///
/// The board is anchored at the origin, so a tile off the top or left edge has
/// no coordinate at all and is dropped rather than clamped onto the far edge.
fn offset(from: Pos, dx: i16, dy: i16) -> Option<Pos> {
    let x = i16::from(from.x).checked_add(dx)?;
    let y = i16::from(from.y).checked_add(dy)?;
    Some(Pos::new(u8::try_from(x).ok()?, u8::try_from(y).ok()?))
}

/// Keep the inspection pointed at whatever the selection holds.
///
/// Commanding a unit is a way of reading it, so the selection drives the
/// subject rather than competing with it. This is what keeps one visual
/// language on the board: the fields under a unit the player is moving are the
/// same fields as under a unit they are only looking at.
pub(crate) fn follow_selection(selected: Res<SelectedUnit>, mut inspected: ResMut<InspectedUnit>) {
    if !selected.is_changed() {
        return;
    }
    match selected.0 {
        Some(selection) => {
            if inspected.0 != Some(selection.entity) {
                inspected.0 = Some(selection.entity);
            }
        }
        // Letting go of a unit stops reporting on it. A field left painted
        // under no unit is a field the player cannot dismiss.
        None => {
            if inspected.0.is_some() {
                inspected.0 = None;
            }
        }
    }
}

/// The turn the inspection was opened in.
///
/// Held rather than read off the board each frame because the clearing is
/// wanted on the change and not on the value: a reading opened on day three
/// stays up for the rest of day three.
#[derive(Resource, Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct InspectionTurn(Option<(u32, Option<PlayerId>)>);

/// Put a reading down when the turn passes.
///
/// Every number in the readout is a fact about a board that has just been
/// replaced. Fuel burned, a unit moved out of the band, a power ended, and the
/// unit the player was reading may not even be theirs to see any more. The
/// fields do recompute, but a field that reappears under a new turn without
/// being asked for is a claim the player never made, and the first thing they
/// do on their own turn is look somewhere else.
pub(crate) fn clear_inspection_on_turn_boundary(
    replay_state: Option<Res<awbrn_bevy::replay::ReplayState>>,
    mut turn: ResMut<InspectionTurn>,
    mut inspected: ResMut<InspectedUnit>,
) {
    let Some(replay_state) = replay_state else {
        return;
    };
    let now = (replay_state.day, replay_state.active_player_id.clone());
    if turn.0.as_ref() == Some(&now) {
        return;
    }
    // The first turn the client ever sees is not a boundary. Clearing there
    // would drop the reading a player opened while the match was loading.
    let opened = turn.0.is_some();
    turn.0 = Some(now);
    if opened && inspected.0.is_some() {
        inspected.0 = None;
    }
}

/// Read the unit under a tap while a replay is being stepped through.
///
/// Playback has no selection and no orders, so the tap that commands a unit in
/// a live match is free here, and it does the one thing left to do with a
/// unit: report on it. The gesture is the same one, on the same units, with
/// the same second tap letting go, so a player who learned the board in a
/// match already knows this.
pub(crate) fn read_unit_under_replay_tap(
    mut clicks: MessageReader<crate::features::input::TileClicked>,
    board_index: Res<awbrn_bevy::world::BoardIndex>,
    mut inspected: ResMut<InspectedUnit>,
) {
    let Some(click) = clicks.read().last().copied() else {
        return;
    };
    let entity = board_index.unit_entity(click.position).ok().flatten();
    let next = match entity {
        // Reading the same unit twice lets go of it, which is the only way a
        // finger has to dismiss a field it did not want.
        Some(entity) => (inspected.0 != Some(entity)).then_some(entity),
        None => None,
    };
    if inspected.0 != next {
        inspected.0 = next;
    }
}

/// Stop reporting on a unit that has left the board.
pub(crate) fn clear_missing_inspection(
    mut inspected: ResMut<InspectedUnit>,
    units: Query<Entity, With<Unit>>,
) {
    if let Some(entity) = inspected.0
        && units.get(entity).is_err()
    {
        inspected.0 = None;
    }
}

pub(crate) fn cleanup_inspection(
    mut inspected: ResMut<InspectedUnit>,
    mut fields: ResMut<InspectionFields>,
    mut emitted: ResMut<EmittedInspection>,
    mut turn: ResMut<InspectionTurn>,
    sink: Option<Res<EventSink<UnitInspectionChanged>>>,
) {
    inspected.0 = None;
    fields.clear();
    emitted.let_go(sink.as_deref());
    // The next match starts on its own first turn rather than on a boundary
    // out of the last one.
    *turn = InspectionTurn::default();
}

/// A reading is shown in both Game and Replay, so leaving either clears it.
fn despawn_on_leaving_a_read_board() -> DespawnWhen<GameMode> {
    DespawnWhen::new(|transition| {
        matches!(transition.exited, Some(GameMode::Game | GameMode::Replay))
    })
}

/// The solid outline that says what a unit can hit.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnWhen<GameMode> = despawn_on_leaving_a_read_board())]
pub struct InspectionFireOutline;

/// The dashed outline that says what a unit can see.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnWhen<GameMode> = despawn_on_leaving_a_read_board())]
pub struct InspectionVisionOutline;

/// The firing band, in the same red the board already uses for damage.
const FIRE_OUTLINE_COLOR: Color = Color::srgba(0.92, 0.08, 0.12, 0.85);
/// Sight, in the amber the interface already spends on a low supply.
const VISION_OUTLINE_COLOR: Color = Color::srgba(0.98, 0.74, 0.09, 0.88);
/// The stipple that marks a tile a unit is watching and cannot see into.
///
/// A dot screen, not the diagonal hatch: the danger zone claims the hatch, and
/// two textures that mean different things must not be the same texture. The
/// screen door is also what sprite art has always used for "obscured", so it
/// says what it means before anything explains it.
const BLIND_STIPPLE_COLOR: Color = Color::srgba(0.98, 0.74, 0.09, 0.72);
/// How big each dot of the stipple is, in world units.
const BLIND_DOT: f32 = 2.0;
/// The pitch of the dot lattice. Four dots to a tile edge, laid on every other
/// crossing, which is the checker the era's own screen doors used.
const BLIND_DOT_PITCH: f32 = 4.0;
/// How long each dash of the vision outline is, in world units.
///
/// A tile divides into three dashes and two gaps, which keeps the rhythm the
/// same on every edge. An outline whose dashes do not divide the tile reads as
/// a rendering fault rather than as a line style.
const VISION_DASH: f32 = TILE_SIZE / 5.0;

/// How far over the firing band the sight field sits. Where the two boundaries
/// run along one edge, the dashes lie on the solid line and the line shows in
/// their gaps; at one depth the renderer would stack them in no set order.
/// Under half a row's depth bias, and under the gap between a line and its
/// casing, so every line still sits over every casing.
const VISION_OVER_FIRE_Z: f32 = 0.0005;

/// Where the edge at `index` sits, relative to the middle of its tile.
fn edge_offset(index: usize) -> Vec3 {
    let half = (TILE_SIZE - OUTLINE_WIDTH) * 0.5;
    match index {
        0 => Vec3::new(0.0, half, OUTLINE_Z),
        1 => Vec3::new(-half, 0.0, OUTLINE_Z),
        2 => Vec3::new(0.0, -half, OUTLINE_Z),
        _ => Vec3::new(half, 0.0, OUTLINE_Z),
    }
}

/// Draw the band a unit can put a shot into.
///
/// An outline and never a fill, so the reach under it stays readable.
pub(crate) fn sync_fire_outline(
    mut commands: Commands,
    game_map: Res<GameMap>,
    fields: Res<InspectionFields>,
    outlines: Query<Entity, With<InspectionFireOutline>>,
) {
    if !fields.is_changed() {
        return;
    }
    for entity in &outlines {
        commands.entity(entity).try_despawn();
    }

    let mut tiles: Vec<Pos> = fields.fire.iter().copied().collect();
    tiles.sort();
    for tile in tiles {
        let center = position_to_world_translation(&OUTLINE_SPRITE_SIZE, tile, &game_map);
        for index in boundary_edges(tile, &fields.fire) {
            let size = if edge_is_horizontal(index) {
                Vec2::new(TILE_SIZE, OUTLINE_WIDTH)
            } else {
                Vec2::new(OUTLINE_WIDTH, TILE_SIZE)
            };
            spawn_segment(
                &mut commands,
                InspectionFireOutline,
                FIRE_OUTLINE_COLOR,
                size,
                center + edge_offset(index),
            );
        }
    }
}

/// Draw what a unit reveals.
///
/// The line is dashed, and that is the whole distinction from the firing band
/// beside it. Sight is a soft claim — terrain conceals, and a unit inside the
/// ring can still be missed — while a firing band is a hard rule. The line
/// style carries that difference, so the two fields stay apart for a player who
/// cannot separate them by color.
pub(crate) fn sync_vision_outline(
    mut commands: Commands,
    game_map: Res<GameMap>,
    fields: Res<InspectionFields>,
    outlines: Query<Entity, With<InspectionVisionOutline>>,
) {
    if !fields.is_changed() {
        return;
    }
    for entity in &outlines {
        commands.entity(entity).try_despawn();
    }

    // The boundary is drawn around everything the unit's sight reaches, which
    // is the tiles it reveals *and* the tiles inside that reach which conceal.
    // Tracing the revealed tiles alone punched a hole in the ring at every
    // wood, and a hole reads as "not looking there" when the truth is the
    // opposite: the unit is looking straight at it and cannot see in. The ring
    // says how far the unit watches; the stipple inside says where watching
    // stops paying.
    let reach = fields.sight_reach();
    let mut tiles: Vec<Pos> = reach.iter().copied().collect();
    tiles.sort();
    for tile in tiles {
        let center = position_to_world_translation(&OUTLINE_SPRITE_SIZE, tile, &game_map);
        for index in boundary_edges(tile, &reach) {
            let offset = edge_offset(index);
            let horizontal = edge_is_horizontal(index);
            // Three dashes to a tile, with a gap between each pair.
            for step in 0..3 {
                let along = (step as f32 - 1.0) * (TILE_SIZE / 2.5);
                let size = if horizontal {
                    Vec2::new(VISION_DASH, OUTLINE_WIDTH)
                } else {
                    Vec2::new(OUTLINE_WIDTH, VISION_DASH)
                };
                let slide = if horizontal {
                    Vec3::new(along, 0.0, 0.0)
                } else {
                    Vec3::new(0.0, along, 0.0)
                };
                spawn_segment(
                    &mut commands,
                    InspectionVisionOutline,
                    VISION_OUTLINE_COLOR,
                    size,
                    center + offset + slide + Vec3::Z * VISION_OVER_FIRE_Z,
                );
            }
        }
    }

    // The tiles the unit is watching and cannot see into. They carry the same
    // marker as the ring around them, so the whole sight field is raised and
    // cleared as one thing.
    let mut blind: Vec<Pos> = fields.blind.iter().copied().collect();
    blind.sort();
    for tile in blind {
        let center = position_to_world_translation(&OUTLINE_SPRITE_SIZE, tile, &game_map);
        for (column, row) in stipple_lattice() {
            spawn_segment(
                &mut commands,
                InspectionVisionOutline,
                BLIND_STIPPLE_COLOR,
                Vec2::splat(BLIND_DOT),
                center + Vec3::new(column, row, OUTLINE_Z + VISION_OVER_FIRE_Z),
            );
        }
    }
}

/// Where the dots of one tile's stipple sit, relative to the middle of it.
///
/// Every other crossing of a four-by-four lattice, which puts the dots on the
/// diagonal and leaves the terrain underneath readable between them. A tile
/// the player cannot still identify is a tile the mark has taken rather than
/// annotated.
fn stipple_lattice() -> impl Iterator<Item = (f32, f32)> {
    let first = -1.5 * BLIND_DOT_PITCH;
    (0..4).flat_map(move |column| {
        (0..4).filter_map(move |row| {
            ((column + row) % 2 == 0).then_some((
                first + column as f32 * BLIND_DOT_PITCH,
                first + row as f32 * BLIND_DOT_PITCH,
            ))
        })
    })
}

/// The shade and lines that say where a unit being read can go.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
#[require(DespawnWhen<GameMode> = despawn_on_leaving_a_read_board())]
pub struct InspectionReach;

/// Draw the movement field of a unit the player is reading rather than moving.
///
/// It is drawn as the selection's own reach is, so a player reads one kind of
/// reach. Only the ownership differs: the selection draws its own unit's, and
/// this every other one's.
pub(crate) fn sync_inspection_reach(
    mut commands: Commands,
    game_map: Res<GameMap>,
    fields: Res<InspectionFields>,
    glass: Query<Entity, With<InspectionReach>>,
) {
    if !fields.is_changed() {
        return;
    }
    for entity in &glass {
        commands.entity(entity).try_despawn();
    }
    if fields.movement_drawn_by_selection {
        return;
    }

    let tiles = fields.movement.iter().copied().chain(fields.origin);
    let tiles = if fields.movement.is_empty() {
        HashSet::new()
    } else {
        tiles.collect()
    };
    spawn_reach(
        &mut commands,
        InspectionReach,
        &tiles,
        &HashSet::new(),
        &game_map,
    );
}

/// What the readout was last told, so an unchanged inspection is not re-sent
/// every frame.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct EmittedInspection(Option<InspectedUnitReadout>);

impl EmittedInspection {
    /// End a reading the page was told of, telling it so: a board loaded
    /// again for the same match keeps the page's readout, which would
    /// otherwise go on naming a unit nobody is reading, even to the next
    /// seat in a hotseat.
    pub(crate) fn let_go(&mut self, sink: Option<&EventSink<UnitInspectionChanged>>) {
        if self.0.take().is_some()
            && let Some(sink) = sink
        {
            sink.emit(UnitInspectionChanged {
                unit: None,
                stepped_back: false,
            });
        }
    }
}

/// End a reading the page was told of as the board is left, which a board
/// loaded again for the same match does without leaving its mode.
fn let_go_of_inspection(
    mut emitted: ResMut<EmittedInspection>,
    sink: Option<Res<EventSink<UnitInspectionChanged>>>,
) {
    emitted.let_go(sink.as_deref());
}

/// Send the three numbers to the readout.
///
/// The numbers travel with the paint they describe. A legend that named a value
/// the board was not drawing would be worse than no legend, because a player
/// would trust it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_inspection_readout(
    fields: Res<InspectionFields>,
    inspected: Res<InspectedUnit>,
    selected: Res<SelectedUnit>,
    unit_selection: PlayUnitSelectionParams<'_, '_>,
    roster: Option<Res<PlayerRosterConfig>>,
    sink: Option<Res<EventSink<UnitInspectionChanged>>>,
    mut emitted: ResMut<EmittedInspection>,
    mut stepped_back: MessageReader<super::SteppedBack>,
) {
    // Read every frame, so a step back is never taken for a later let-go.
    let let_go = stepped_back
        .read()
        .any(|step| *step == super::SteppedBack::Unit);
    // A unit read and then picked up is the same unit with the same fields.
    if !fields.is_changed() && !selected.is_changed() {
        return;
    }
    let Some(sink) = sink else {
        return;
    };

    let readout = inspected
        .0
        .zip(fields.readout)
        .and_then(|(entity, values)| {
            let (unit, faction, position, ..) = unit_selection.units.get(entity).ok()?;
            Some(InspectedUnitReadout {
                unit: unit.0,
                name: unit.0.name().to_string(),
                faction_code: faction.0.country_code().to_string(),
                position: position.position().into(),
                movement: values.movement,
                moved: values.moved,
                range_minimum: values.range.map(|(minimum, _)| minimum),
                range_maximum: values.range.map(|(_, maximum)| maximum),
                sight: values.sight,
                commanded: selected
                    .0
                    .is_some_and(|selection| selection.entity == entity),
                player_id: roster
                    .as_deref()
                    .and_then(|roster| player_id_for_faction(roster, faction.0))
                    .map(js_player_id),
            })
        });

    if emitted.0 == readout {
        return;
    }
    emitted.0 = readout.clone();
    sink.emit(UnitInspectionChanged {
        stepped_back: let_go && readout.is_none(),
        unit: readout,
    });
}

/// Reading a unit, wherever a board is on screen.
///
/// This is its own plugin rather than part of the play mode because the
/// question it answers outlives the seat. A live player, a player watching an
/// opponent's turn, a spectator with no seat at all, and a replay being
/// stepped through are all looking at the same board and asking the same thing
/// of it. Registered beside the play mode, whose selection it follows, and
/// after it, so a unit picked up this frame is reported on in the same frame
/// rather than one behind.
#[derive(Debug)]
pub struct InspectionPlugin;

/// Whether a board is on screen at all.
///
/// Named rather than composed out of state conditions because the two modes
/// that show a board are the whole of the answer, and a condition that reads
/// as a list of modes says what it means.
fn a_board_is_on_screen(mode: Option<Res<State<crate::core::GameMode>>>) -> bool {
    mode.is_some_and(|mode| {
        matches!(
            **mode,
            crate::core::GameMode::Game | crate::core::GameMode::Replay
        )
    })
}

impl Plugin for InspectionPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<InspectedUnit>()
            .init_resource::<InspectionFields>()
            .init_resource::<EmittedInspection>()
            .add_systems(
                OnExit(AppState::InGame),
                let_go_of_inspection.in_set(crate::core::board_scope::BoardExit::Forget),
            )
            .init_resource::<InspectionTurn>()
            // Its readout says when a step back ended the reading.
            .add_message::<super::SteppedBack>()
            .add_systems(
                Update,
                (
                    // The turn is settled first, so a boundary that lands in
                    // the same frame as a tap loses to the tap rather than
                    // wiping it.
                    clear_inspection_on_turn_boundary,
                    follow_selection,
                    read_unit_under_replay_tap.run_if(in_state(crate::core::GameMode::Replay)),
                    clear_missing_inspection,
                    update_inspection_fields,
                    sync_inspection_reach,
                    sync_fire_outline,
                    sync_vision_outline,
                    emit_inspection_readout,
                )
                    .chain()
                    .in_set(crate::features::input::PointerSet::Consume)
                    // After the gesture that changes the subject, in either
                    // mode, and after the state a live match just received, so
                    // one frame carries the tap and the answer to it.
                    .after(super::handle_play_pointer_gestures)
                    .after(super::apply_pending_live_transition)
                    .after(crate::features::input::handle_tile_clicks)
                    .run_if(a_board_is_on_screen)
                    .run_if(in_state(AppState::InGame)),
            )
            // The reading is let go of before the selection it read.
            .add_systems(
                OnExit(crate::core::GameMode::Game),
                cleanup_inspection.before(super::cleanup_play_selection),
            )
            .add_systems(OnExit(crate::core::GameMode::Replay), cleanup_inspection);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modes::play::inspect;
    use crate::modes::play::test_support::*;
    use crate::modes::play::{AttackTargets, PlayUiPhase};
    use awbrn_bevy::world::FriendlyFactions;
    use awbrn_bevy::world::initialize_terrain_semantic_world;
    use awbrn_types::{GraphicalTerrain, PlayerFaction};

    /// A two-army match on day 1, the first army to move, with one unit of
    /// each army per `(owner, action)`.
    fn state_with(units: &[(&str, &str)]) -> awvm::semantic::State {
        let commander = serde_json::json!([{ "id": "nell", "active": true, "power_charge": 0, "power_uses": 0 }]);
        let units: Vec<_> = units
            .iter()
            .enumerate()
            .map(|(index, (owner, action))| {
                serde_json::json!({
                    "id": index + 1, "kind": "infantry", "owner": owner, "hp": 100,
                    "fuel": 99, "ammo": 0, "action": action, "concealment": "exposed",
                    "location": { "type": "board", "position": [index, 0] }
                })
            })
            .collect();
        serde_json::from_value(serde_json::json!({
            "ruleset": { "id": "awbw", "revision": "2026-07-10" },
            "settings": {
                "fog": false, "income_per_property": 1000, "starting_funds": 0,
                "powers": "disabled", "tags": false, "weather": "clear",
                "lab_units": [], "unit_bans": [], "commander_bans": { "lead": [], "backup": [] },
                "capture_limit": null, "day_limit": null, "unit_limit": null
            },
            "board": { "width": 4, "height": 1, "tiles": [[
                { "terrain": "plain" }, { "terrain": "plain" }, { "terrain": "plain" }, { "terrain": "plain" }
            ]] },
            "teams": [{ "id": "red", "status": "active" }, { "id": "blue", "status": "active" }],
            "players": [
                { "id": "0", "team": "red", "funds": 0, "status": "active", "commanders": commander, "power_state": { "type": "none" } },
                { "id": "1", "team": "blue", "funds": 0, "status": "active", "commanders": commander, "power_state": { "type": "none" } }
            ],
            "turn": { "day": 1, "active_player": "0", "phase": "unit-action", "order": ["0", "1"], "position": 0 },
            "weather": { "kind": "clear", "remaining_turns": 0 },
            "units": units,
            "next_unit_id": null,
            "match": { "status": "active", "draw_offers": [] }
        }))
        .expect("a valid state")
    }

    /// Move reads as spent for the moving army's moved and spent units only,
    /// which covers a transport that moved and then unloaded.
    #[test]
    fn only_the_moving_armys_acted_units_have_moved() {
        let state = state_with(&[
            ("0", "ready"),
            ("0", "moved"),
            ("0", "spent"),
            ("1", "spent"),
        ]);
        let moved: Vec<_> = state
            .units
            .iter()
            .map(|unit| has_moved(&state, unit))
            .collect();
        assert_eq!(moved, [false, true, true, false]);
    }

    /// The enemy a player taps is the enemy the board reports on.
    ///
    /// This is the whole entry point of inspection: the tap a curious player
    /// already makes, on the units that until now answered nothing.
    #[test]
    fn tapping_an_enemy_unit_reads_it() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        let enemy = spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(4, 4));

        assert_eq!(
            app.world().resource::<inspect::InspectedUnit>().0,
            Some(enemy),
            "tapping an enemy should read it"
        );
        // Reading a unit must never pick it up, because a selection is the one
        // thing on this board that can reach a command.
        assert!(app.world().resource::<SelectedUnit>().0.is_none());
        assert_eq!(*app.world().resource::<PlayUiPhase>(), PlayUiPhase::Idle);
    }

    /// A finger has no second gesture, so the same tap lets go.
    #[test]
    fn tapping_the_same_unit_twice_stops_reading_it() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(4, 4));
        click_tile(&mut app, Pos::new(4, 4));

        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);
    }

    /// An inspected enemy gets all three fields, and the indirect's band is
    /// measured from where it stands rather than from where it could go.
    #[test]
    fn reading_an_indirect_reports_its_band_and_its_sight() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        // An enemy under fog is only there to be read while something of ours
        // is watching it.
        spawn_unit(
            &mut app,
            Pos::new(5, 4),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        let readout = fields.readout.expect("a read unit reports its numbers");
        assert_eq!(readout.range, Some((2, 3)), "artillery fires two to three");

        // The band is a diamond around the origin. A tile one step away is
        // inside the minimum and therefore outside the band.
        assert!(fields.fire.contains(&Pos::new(5, 2)));
        assert!(!fields.fire.contains(&Pos::new(5, 4)));
        assert!(!fields.fire.contains(&Pos::new(5, 1)));

        assert!(
            fields.vision.contains(&Pos::new(5, 5)),
            "a unit sees itself"
        );
        assert!(
            !fields.movement.is_empty(),
            "an enemy still reports a reach"
        );
    }

    /// An indirect in hand shows where it can fire from its own tile, until it
    /// is sent elsewhere.
    #[test]
    fn an_indirect_in_hand_shows_its_band_until_it_moves() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 9, 9);
        spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        let fires_on = |app: &App, tile| {
            let fields = app.world().resource::<inspect::InspectionFields>();
            fields.fire.contains(&tile)
        };

        click_tile(&mut app, Pos::new(4, 4));
        assert!(fires_on(&app, Pos::new(4, 2)));
        assert!(!fires_on(&app, Pos::new(4, 3)));

        click_tile(&mut app, Pos::new(5, 4));
        assert!(!fires_on(&app, Pos::new(4, 2)));
    }

    /// A direct carries its reach with it, so its band grows out of the tiles
    /// it can stop on rather than out of the one it holds.
    #[test]
    fn reading_a_direct_measures_its_band_from_everywhere_it_could_go() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(fields.readout.expect("numbers").range, Some((1, 1)));
        // Infantry walk three, so a tile four away is reachable by a shot and
        // not by a step.
        assert!(fields.fire.contains(&Pos::new(5, 1)));
        assert!(!fields.movement.contains(&Pos::new(5, 1)));
    }

    #[test]
    fn an_unarmed_unit_has_no_attack_range() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        let at = Pos::new(5, 5);
        spawn_unit(
            &mut app,
            at,
            awbrn_types::Unit::Apc,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, at);

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(fields.readout.expect("numbers").range, None);
        assert!(fields.fire.is_empty());
    }

    /// A commander's longer range is in the band drawn and in the readout, as
    /// it is in the targets offered.
    #[test]
    fn an_indirects_band_reaches_every_target_its_commander_gives_it() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 1);
        let origin = Pos::new(0, 0);
        spawn_unit(
            &mut app,
            origin,
            awbrn_types::Unit::Artillery,
            PlayerFaction::OrangeStar,
            true,
            Some(99),
        );
        for x in 1..8 {
            spawn_unit(
                &mut app,
                Pos::new(x, 0),
                awbrn_types::Unit::Infantry,
                PlayerFaction::BlueMoon,
                true,
                None,
            );
        }
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        click_tile(&mut app, origin);
        let observations = app
            .world()
            .resource::<awbrn_bevy::replay::RecipientObservations>()
            .all()
            .iter()
            .map(|seen| {
                let mut seen = serde_json::to_value(seen).unwrap();
                seen["players"][0]["commanders"][0]["id"] = "grit".into();
                serde_json::from_value(seen).unwrap()
            })
            .collect();
        app.world_mut()
            .resource_mut::<awbrn_bevy::replay::RecipientObservations>()
            .set(observations);
        app.update();

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(fields.readout.expect("numbers").range, Some((2, 4)));
        let targets = &app.world().resource::<AttackTargets>().approaches;
        assert_eq!(targets.len(), 3);
        assert!(targets.keys().all(|target| fields.fire.contains(target)));
    }

    /// Commanding a unit is a way of reading it, so the two subjects agree and
    /// the reach is drawn once.
    #[test]
    fn selecting_a_unit_reads_it_and_keeps_one_movement_field() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        let friendly = spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));

        assert_eq!(
            app.world().resource::<inspect::InspectedUnit>().0,
            Some(friendly)
        );
        assert!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .movement_drawn_by_selection,
            "the selection draws the reach when it holds the same unit"
        );
    }

    /// The readout says whether the unit is in hand or only read, which is
    /// the board's to know: a unit of the player's own picked up is commanded,
    /// and the enemy's is read.
    #[test]
    fn the_readout_says_whether_the_unit_is_commanded_or_read() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.insert_resource(crate::features::player_roster::seated_roster(&[
            ("0", PlayerFaction::OrangeStar),
            ("1", PlayerFaction::BlueMoon),
        ]));
        let readings = capture::<UnitInspectionChanged>(&mut app);
        let last = |readings: &std::sync::Mutex<Vec<UnitInspectionChanged>>| {
            let readings = readings.lock().unwrap();
            let reading = readings.last().and_then(|reading| reading.unit.clone());
            let reading = reading.expect("a unit is read");
            (reading.commanded, reading.player_id)
        };
        app.update();

        click_tile(&mut app, Pos::new(5, 5));
        assert_eq!(
            last(&readings),
            (false, Some(1)),
            "the enemy's is only read"
        );
        click_tile(&mut app, Pos::new(2, 2));
        assert_eq!(last(&readings), (true, Some(0)), "our own unit is in hand");
    }

    /// A route held open moves the question. Sight is answered from the tile
    /// under the ghost, because what a move uncovers is the reason to weigh it.
    #[test]
    fn proposing_a_destination_moves_the_sight_onto_the_ghost() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Artillery,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(fields.origin, Some(Pos::new(2, 2)));
        assert_eq!(fields.vantage, Some(Pos::new(2, 5)));
        assert!(
            fields.vision.contains(&Pos::new(2, 6)),
            "the ring travels with the ghost"
        );
        assert!(
            !fields.vision.contains(&Pos::new(2, 1)),
            "and leaves the tile the unit is standing on"
        );
        assert!(
            fields.fire.is_empty(),
            "a commanded unit leaves the band to the targets the board marks"
        );
    }

    /// Opening a route does not bring the band back. The tiles a direct would
    /// threaten from the ghost are the four beside it, which the player reads
    /// off the ghost; an outline around what is already on screen is a second
    /// copy of the question rather than an answer to it.
    #[test]
    fn a_route_held_open_does_not_bring_a_commanded_bands_outline_back() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));
        click_tile(&mut app, Pos::new(2, 3));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(
            *app.world().resource::<PlayUiPhase>(),
            PlayUiPhase::DestinationSelected
        );
        assert!(fields.fire.is_empty());
        assert_eq!(
            fields.readout.expect("numbers").range,
            Some((1, 1)),
            "the reading still answers how far it fires"
        );
    }

    /// An ally in the way is walked through, not walked around. Cutting its
    /// tile out of the field would draw it as a wall, and the shot the unit
    /// cannot take from there is a separate question from the step it can.
    #[test]
    fn an_ally_in_the_way_stays_inside_the_movement_field() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        // Three steps out, which is the whole walk, so the tiles past it are
        // reachable only by standing on it.
        let ally = Pos::new(2, 5);
        spawn_unit(
            &mut app,
            ally,
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(2, 2));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(
            fields.movement.contains(&ally),
            "the walk goes through an ally rather than stopping at one"
        );
        assert!(
            fields.fire.contains(&ally),
            "and the tile is reachable by a shot from the step before it"
        );
        assert!(
            !fields.fire.contains(&Pos::new(2, 6)),
            "but a shot comes from a standstill, and the unit cannot stand on \
             its ally"
        );
    }

    /// Commanding a unit marks every enemy it can reach, on the enemies
    /// themselves. The envelope would say the same thing again on the ground,
    /// and spend red on a region when red here names who rather than where.
    #[test]
    fn commanding_a_unit_leaves_its_band_to_the_targets_the_board_marks() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(2, 2),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            true,
            None,
        );
        spawn_unit(
            &mut app,
            Pos::new(2, 4),
            awbrn_types::Unit::Infantry,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.world_mut()
            .resource_mut::<FriendlyFactions>()
            .0
            .insert(PlayerFaction::OrangeStar);
        app.update();

        click_tile(&mut app, Pos::new(2, 2));

        assert!(
            app.world()
                .resource::<AttackTargets>()
                .approaches
                .contains_key(&Pos::new(2, 4)),
            "the enemy it can reach is marked"
        );
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.fire.is_empty(), "so the ground is left alone");
        assert_eq!(
            fields.readout.expect("numbers").range,
            Some((1, 1)),
            "the reading still answers how far it fires"
        );
    }

    /// Sight is only a fact where something can be hidden. Without fog the
    /// board paints no ring and the readout names no sight, so the legend and
    /// the board go on agreeing.
    #[test]
    fn a_match_without_fog_reads_a_unit_without_its_sight() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        let readout = fields
            .readout
            .expect("a read unit still reports its numbers");
        assert_eq!(readout.sight, None, "nothing is hidden, so nothing is seen");
        assert!(fields.vision.is_empty() && fields.blind.is_empty());
        assert_eq!(
            readout.range,
            Some((2, 3)),
            "the other two answers are untouched"
        );
        assert!(!fields.fire.is_empty() && !fields.movement.is_empty());
    }

    /// A wood a unit is looking straight at is inside its sight, not outside
    /// it. The ring says how far the unit watches; the mark inside says where
    /// watching stops paying.
    #[test]
    fn concealing_terrain_stays_inside_the_ring_it_is_marked_in() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        // Infantry see two tiles, and a wood is only seen into from next to
        // it, so a wood two steps out is inside the reach and still hides.
        let wood = Pos::new(7, 5);
        app.world_mut()
            .resource_mut::<GameMap>()
            .set_terrain(wood, GraphicalTerrain::Wood);
        initialize_terrain_semantic_world(app.world_mut());
        spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();
        click_tile(&mut app, Pos::new(5, 5));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(
            fields.blind.contains(&wood),
            "a wood at the edge of the reach conceals a ground unit"
        );
        assert!(
            !fields.vision.contains(&wood),
            "and is therefore not revealed"
        );
        assert!(
            fields.sight_reach().contains(&wood),
            "but the ring encloses it: cutting it out would say the unit is not \
             looking there at all"
        );
    }

    /// Letting go of a unit stops reporting on it. A field painted under no
    /// unit is a field the player cannot dismiss.
    #[test]
    fn tapping_open_ground_stops_reading() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(4, 4));
        click_tile(&mut app, Pos::new(0, 0));

        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.fire.is_empty() && fields.vision.is_empty());
    }

    /// Following the turn is a seat that changes hands, not a seat given up.
    ///
    /// The board a replay draws on this viewpoint is fogged to whoever is
    /// playing, so a reading that answered past that fog would contradict the
    /// picture around it.
    #[test]
    fn a_replay_following_the_turn_reads_as_the_player_it_follows() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(9, 9),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::ActivePlayer);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayState {
                active_player_id: Some(PlayerId::from("0")),
                ..Default::default()
            });
        app.update();

        click_tile(&mut app, Pos::new(9, 9));

        assert!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .readout
                .is_none(),
            "the fog of the seat being followed still holds"
        );
    }

    /// A viewer with no seat reads a unit out of that unit's own projection.
    ///
    /// Under fog a seated player is told nothing about an enemy their own
    /// units are not watching, and that limit is the fog working. A spectator
    /// is outside the match and nothing is being kept from them, so the answer
    /// comes from the commander who owns the unit — the one view that
    /// describes it fully rather than as a silhouette.
    #[test]
    fn a_spectator_reads_an_enemy_no_seated_player_could_see() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(9, 9),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        // Far from anything of ours, so the seated player's own projection
        // does not carry it at all.
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Spectator);
        app.update();

        click_tile(&mut app, Pos::new(9, 9));

        let fields = app.world().resource::<inspect::InspectionFields>();
        let readout = fields
            .readout
            .expect("a spectator's tap still reports numbers");
        assert_eq!(readout.range, Some((2, 3)));
        assert!(
            fields.vision.contains(&Pos::new(9, 9)),
            "and the unit's own sight, which only its commander knows"
        );
        assert!(!fields.movement.is_empty());
    }

    /// A seat still reads only what its own projection carries.
    ///
    /// The spectator's reach must not become a way for a player to ask what
    /// their opponent knows, so the same board answers nothing from a seat the
    /// fog has kept the unit from.
    #[test]
    fn a_seated_player_reads_nothing_the_fog_keeps_from_them() {
        let mut app = play_test_app();
        set_fog(&mut app);
        set_plain_map(&mut app, 12, 12);
        spawn_unit(
            &mut app,
            Pos::new(9, 9),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        spawn_unit(
            &mut app,
            Pos::new(0, 0),
            awbrn_types::Unit::Infantry,
            PlayerFaction::OrangeStar,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(9, 9));

        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.readout.is_none());
        assert!(fields.fire.is_empty() && fields.vision.is_empty());
    }

    /// Playback has no orders, so the tap that commands a unit reads it.
    #[test]
    fn a_tap_during_playback_reads_the_unit_under_it() {
        let mut app = replay_test_app();
        set_plain_map(&mut app, 12, 12);
        let artillery = spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        tap_in_playback(&mut app, Pos::new(5, 5));
        assert_eq!(
            app.world().resource::<inspect::InspectedUnit>().0,
            Some(artillery)
        );
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert_eq!(
            fields.readout.expect("playback reports numbers too").range,
            Some((2, 3))
        );

        // The same tap lets go, exactly as it does in a match.
        tap_in_playback(&mut app, Pos::new(5, 5));
        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);

        // And the play mode never wakes: playback has no selection to make.
        assert!(app.world().resource::<SelectedUnit>().0.is_none());
    }

    /// A rule that moves under a held reading repaints it.
    ///
    /// Every rule change — a commander power lengthening a range, weather
    /// closing an eye, fuel spent down to a shorter reach — arrives as a new
    /// projection, so a changed projection is the one signal that catches all
    /// of them. A stale field is worse than none, because a player trusts a
    /// painted answer.
    #[test]
    fn a_rule_moving_under_a_held_reading_repaints_it() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 12, 12);
        let artillery = spawn_unit(
            &mut app,
            Pos::new(5, 5),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.update();

        click_tile(&mut app, Pos::new(5, 5));
        assert_eq!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .readout
                .expect("numbers")
                .movement,
            5
        );

        app.world_mut()
            .entity_mut(artillery)
            .insert(awbrn_bevy::world::Fuel(1));
        sync_test_observation(&mut app);
        app.update();

        assert_eq!(
            app.world()
                .resource::<inspect::InspectionFields>()
                .readout
                .expect("numbers")
                .movement,
            1,
            "the reading follows the rules rather than the tap that opened it"
        );
    }

    /// The turn passing puts a reading down.
    ///
    /// Every number in it describes a board that has just been replaced, and a
    /// field that comes back under a new turn is a claim the player never
    /// made.
    #[test]
    fn the_turn_passing_puts_a_reading_down() {
        let mut app = play_test_app();
        set_plain_map(&mut app, 8, 8);
        spawn_unit(
            &mut app,
            Pos::new(4, 4),
            awbrn_types::Unit::Artillery,
            PlayerFaction::BlueMoon,
            false,
            None,
        );
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayState::default());
        app.update();

        click_tile(&mut app, Pos::new(4, 4));
        assert!(app.world().resource::<inspect::InspectedUnit>().0.is_some());

        app.world_mut()
            .resource_mut::<awbrn_bevy::replay::ReplayState>()
            .day = 2;
        app.update();

        assert_eq!(app.world().resource::<inspect::InspectedUnit>().0, None);
        let fields = app.world().resource::<inspect::InspectionFields>();
        assert!(fields.fire.is_empty() && fields.movement.is_empty());
    }

    /// A tap on the board while a replay is being stepped through.
    fn tap_in_playback(app: &mut App, position: Pos) {
        sync_test_observation(app);
        app.world_mut()
            .resource_mut::<Messages<crate::features::input::TileClicked>>()
            .write(crate::features::input::TileClicked { position });
        app.update();
    }
}
