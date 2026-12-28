//! The beat an action is shown with once any walk is over: a shot and its
//! counter, an explosion, a capture count, a new unit's spark.
//!
//! A beat is planned from what the board showed before the action and what
//! the viewer's projection shows after it. Its script is a list of cues at
//! set times and a moment to commit: until then the board still shows the
//! state before the action, with the HP a shot lands with held on its target;
//! at the commit the action's transitions apply, which is when a destroyed
//! unit leaves, at its explosion's peak. The beat holds the replay's advance
//! lock until its last effect is over, and a press that arrives first
//! finishes it on the spot (see [`FinishPresentation`]).
//!
//! Some effects outlast the beat and hold nothing: the HP a unit lost, the
//! fire of an area strike. The next action can begin under them.
//!
//! The timings follow the AWBW Replay Player (`AttackUnitAction.cs`,
//! `GameMap.cs`): a reticle travels to its target, the counter's is two
//! thirds as long, and each explosion plays at its own length. Under reduced
//! motion nothing travels or flashes: the board shows the outcome at once,
//! with a still mark where it happened and the HP it cost.

use std::time::Duration;

use awbrn_bevy::replay::ReplayPlayerRegistry;
use awbrn_bevy::world::{
    Ammo, BoardIndex, CaptureProgress, Fuel, GameMap, GraphicalHp, StrongIdMap, TerrainTile, Unit,
};
use awbrn_bevy::world::{UnitId, ViewerVisibility};
use awbrn_map::Pos;
use awbrn_types::{GraphicalTerrain, PlayerFaction, Property, UnitDomain, UnitExt};
use awvm::event::{EventKind, ObservedReason, PublicEventKind};
use awvm::semantic::{
    KnownReason, Location, ObservedEvent, ObservedTile, ObservedTileOwner, ObservedTransition,
    ObservedUnit, ObservedUnitRef, PowerState, Reason, TileVisibility,
};
use bevy::prelude::*;

use crate::core::VisualFootprint;
use crate::core::coords::{TILE_SIZE, position_to_world_translation, tile_center_world_position};
use crate::core::view::Viewport;
use crate::features::ReducedMotion;
use crate::features::camera::shows_a_place_whole;
use crate::features::event_bus::{BoardMoment, BoardMomentKind, EventSink, js_player_id};
use crate::features::player_display::{PlayerDisplayFactionOverrides, display_faction_for_player};
use crate::modes::replay::presentation::{
    DeferredTransitions, ReplayAdvanceLock, ReplayTransitionFailed, apply_deferred_transitions,
    selected_transition,
};
use crate::visuals::UiAtlasResource;
use crate::visuals::animation::UnitPathAnimation;
use crate::visuals::effects::{
    self, BoardEffect, EFFECT_FRAME, EXPLOSION_PEAK_FRAME, EffectsEnabled, HeldHealth, Nudge,
};

/// The latest a power's last ring sets out, however many units the army has,
/// so the army answers as one and the moment is over in some 700 ms.
pub const POWER_RING_SPREAD: Duration = Duration::from_millis(60);
/// When a power's first ring sets out: as the commander's ground, which the
/// page takes over the board (`MatchMoment.tsx`), begins to fall back.
/// 0.55 of [`MOMENT`], as `advanceAndHold` in `moving_front.ts` has it.
pub const POWER_LEAD: Duration = Duration::from_millis(330);

/// How long one power ring plays quickened `pace` times: each frame it
/// still shows, whole, at the ring's own frame time.
fn quickened_ring_length(pace: u32) -> Duration {
    let frames = u32::try_from(
        effects::power_ring_length().as_nanos() / effects::POWER_RING_FRAME.as_nanos(),
    )
    .unwrap_or(u32::MAX);
    effects::POWER_RING_FRAME * frames.div_ceil(pace.max(1))
}

/// How long the reticle takes to reach the unit it is fired at.
pub const STRIKE_TRAVEL: Duration = Duration::from_millis(300);
/// How long the counter's reticle takes. The source tool plays a shot at
/// 0.9 of its base length and a counter at 0.66, so a counter takes about
/// 0.73 of the shot's time.
pub const COUNTER_TRAVEL: Duration = Duration::from_millis(220);
/// The pause between a shot landing and the counter setting out, while the
/// shot's spark is at its brightest. The source tool has no such pause;
/// without it the two reticles read as one movement there and back.
pub const COUNTER_DELAY: Duration = Duration::from_millis(100);
/// How long a unit takes to be thrown off its tile and come home. Shorter
/// than the spark it happens under, so it holds nothing up.
pub const NUDGE_LENGTH: Duration = Duration::from_millis(100);
/// How far a unit is thrown toward its target as it fires, in texels.
const RECOIL: i8 = 2;
/// How long after one ring of an area strike the next, a tile farther out,
/// catches.
pub const BLAST_STEP: Duration = Duration::from_millis(40);
/// How long after one strike of a power the next lands.
pub const BLAST_STAGGER: Duration = Duration::from_millis(120);
/// How long a capture count shows the points left before the capture.
pub const COUNT_BEFORE: Duration = Duration::from_millis(200);
/// How long it shows the points left after.
pub const COUNT_AFTER: Duration = Duration::from_millis(300);
/// How far, in tiles, the ground a captured property takes reaches.
const TAKE_REACH: u8 = 3;
/// How long after one ring of that ground the next, a tile farther out, is
/// taken. The whole of it is let go of together, with the count.
pub const TAKE_STEP: Duration = Duration::from_millis(45);
/// How long the front a captured HQ sends out takes to cross the board, and
/// how long it covers each tile.
pub const HQ_CROSSING: Duration = Duration::from_millis(420);
pub const HQ_COVER: Duration = Duration::from_millis(140);
/// How long a still mark stays when the viewer asked for less motion: on
/// an archive, at 2×, and as much longer or shorter as the speed it plays
/// at is slower or faster.
pub const MARK_LENGTH: Duration = Duration::from_millis(400);
use crate::features::camera::FOLLOW_MARGIN_TILES;

/// Where an archived attack's units stood when it was fired.
///
/// A recorded archive reports what an attack did to each unit but not which
/// unit fired, so the step that presents it reads the attack off the archive
/// and leaves it here for the beat. A live or planned attack names both units
/// in its own events and leaves this empty.
#[derive(Resource, Debug, Default)]
pub(crate) struct ArchivedStrike(pub(crate) Option<StrikeHint>);

/// Bring a watched step into view: at once, or once the viewer stops
/// skimming through steps. Which steps are worth the camera's while is the
/// board's to say; whether it goes, and when, is the camera's (see
/// [`crate::features::camera::follow_step`]). The walk or beat that shows a
/// step waits for the camera's slide, and no longer than it lasts.
pub(crate) fn follow_watched_step(tiles: Vec<Pos>, world: &mut World) {
    // A playing archive's steps come fast at 4×, but each is shown whole:
    // none is skimmed.
    let playing = world
        .get_resource::<super::playback::ReplayPlayback>()
        .is_some_and(|playback| playback.playing);
    let action = world
        .get_resource::<GameMap>()
        .and_then(|game_map| tiles_rect(&tiles, game_map));
    let secs = follow_secs(true, world);
    crate::features::camera::follow_step(world, action, secs, !playing);
}

/// Bring what an action shows the viewer into view, as a watched step: the
/// tiles of it their projection shows, or, for a power whose army is all out
/// of view, the army, so its rings are seen.
///
/// Only the projected facts are followed, never the events behind them, so
/// fog hides from the camera what it hides from the board.
pub(crate) fn follow_action(
    transitions: &[ObservedTransition],
    hint: Option<StrikeHint>,
    world: &mut World,
) {
    let facts = gather_facts(transitions, hint, world);
    let mut watched = facts.tiles();
    if watched.is_empty() && !facts.power.is_empty() {
        watched = army_to_frame(&facts.power, world);
    }
    // What a turn or a power does to units all over the board is told there,
    // but is no one place to go to.
    if ActionView::new(transitions, world).moment().is_none() {
        watched.extend(facts.changes.iter().map(|change| change.tile));
    }
    if !watched.is_empty() || touches_seen_tile(transitions, world) {
        // Something the viewer sees changed, held or not.
        note_step_shown(world, Duration::ZERO);
    }
    follow_watched_step(watched, world);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StrikeHint {
    /// `None` when the archive hides the attacker from every viewer.
    pub(crate) attacker: Option<Pos>,
    pub(crate) defender: Pos,
    /// Whether the shot was at a pipe seam on `defender`, not a unit.
    pub(crate) seam: bool,
}

/// Where an archived attack's units stood when it was fired, read off the
/// archive. The positions are the same in every viewer's copy that shows
/// them; one that masks a unit leaves it out.
pub(crate) fn archived_strike(action: &awbw_replay::turn_models::Action) -> Option<StrikeHint> {
    if let awbw_replay::turn_models::Action::AttackSeam {
        attack_seam_action, ..
    } = action
    {
        let seam = Pos::new(
            u8::try_from(attack_seam_action.seam_x).ok()?,
            u8::try_from(attack_seam_action.seam_y).ok()?,
        );
        let attacker = attack_seam_action.unit.values().find_map(|combat| {
            let unit = combat.combat_info.get_value()?;
            Some(Pos::new(
                u8::try_from(unit.units_x).ok()?,
                u8::try_from(unit.units_y).ok()?,
            ))
        });
        return Some(StrikeHint {
            attacker,
            defender: seam,
            seam: true,
        });
    }
    let awbw_replay::turn_models::Action::Fire { fire_action, .. } = action else {
        return None;
    };
    let combats = || {
        fire_action
            .combat_info_vision
            .values()
            .map(|vision| &vision.combat_info)
    };
    let tile = |unit: &awbw_replay::turn_models::CombatUnit| {
        Some(Pos::new(
            u8::try_from(unit.units_x).ok()?,
            u8::try_from(unit.units_y).ok()?,
        ))
    };
    let defender = combats().find_map(|combat| tile(combat.defender.get_value()?))?;
    let attacker = combats().find_map(|combat| tile(combat.attacker.get_value()?));
    Some(StrikeHint {
        attacker,
        defender,
        seam: false,
    })
}

/// The tiles an archived action happened on, for the camera to show when the
/// viewer lands on it from elsewhere in the archive.
///
/// `rows` are the archive rows written for the viewer (see
/// [`archive_shows_unit`]), `None` for a viewer who sees every army: what
/// the action showed is read off those rows alone, so a course is the one
/// the viewer was shown, with the tiles a submerged Sub crossed unseen left
/// out, and a defender hidden from the viewer is not there to frame.
///
/// `unit_seen` says whether the viewer sees a unit, by its archive id, where
/// the action left it: a mover's course and an attacker's tile are shown only
/// for a unit the viewer sees.
pub(crate) fn archived_action_tiles(
    action: &awbw_replay::turn_models::Action,
    rows: Option<&[awbw_replay::turn_models::TargetedPlayer]>,
    unit_seen: impl Fn(awbw_replay::AwbwUnitId) -> bool,
) -> Vec<Pos> {
    use awbw_replay::turn_models::Action;

    // The values of a per-row map in the rows the viewer reads.
    fn read<'a, V>(
        map: &'a indexmap::IndexMap<awbw_replay::turn_models::TargetedPlayer, V>,
        rows: Option<&'a [awbw_replay::turn_models::TargetedPlayer]>,
    ) -> impl Iterator<Item = &'a V> {
        map.iter()
            .filter(move |(row, _)| rows.is_none_or(|rows| rows.contains(row)))
            .map(|(_, value)| value)
    }

    let unit_tile = |unit: &awbw_replay::turn_models::UnitProperty| {
        Some(Pos::new(
            u8::try_from(unit.units_x?).ok()?,
            u8::try_from(unit.units_y?).ok()?,
        ))
    };
    let mut tiles: Vec<Pos> = action
        .move_action()
        .and_then(|move_action| {
            use crate::modes::replay::navigation::{path_tiles, replay_move_unit};
            let Some(rows) = rows else {
                let unit = replay_move_unit(move_action)?;
                if !unit_seen(unit.units_id) {
                    return None;
                }
                return move_action.fullest_path().map(path_tiles);
            };
            // The mover and its course are read off the same row, the first
            // of the viewer's to show the mover, or else the course off the
            // first of the viewer's rows with one.
            let (row, unit) = rows.iter().find_map(|row| {
                let unit = move_action.unit.get(row)?;
                awbw_replay::Hidden::get_value(unit).map(|unit| (row, unit))
            })?;
            if !unit_seen(unit.units_id) {
                return None;
            }
            let path = move_action
                .paths
                .get(row)
                .or_else(|| rows.iter().find_map(|row| move_action.paths.get(row)))?;
            Some(path_tiles(path))
        })
        .into_iter()
        .flatten()
        .filter(|tile| tile.unit_visible)
        .map(|tile| tile.position)
        .collect();
    let combat_tile = |unit: &awbw_replay::turn_models::CombatUnit| {
        Some(Pos::new(
            u8::try_from(unit.units_x).ok()?,
            u8::try_from(unit.units_y).ok()?,
        ))
    };
    if let Action::Fire { fire_action, .. } = action {
        let combats =
            || read(&fire_action.combat_info_vision, rows).map(|vision| &vision.combat_info);
        // A shot the viewer saw fired into the fog frames the attacker
        // alone.
        let attacker = combats()
            .find_map(|combat| combat.attacker.get_value())
            .filter(|attacker| unit_seen(attacker.units_id));
        tiles.extend(attacker.and_then(combat_tile));
        let defender = combats().find_map(|combat| combat.defender.get_value());
        tiles.extend(defender.and_then(combat_tile));
    }
    if let Action::AttackSeam {
        attack_seam_action, ..
    } = action
    {
        let attacker = read(&attack_seam_action.unit, rows)
            .find_map(|combat| combat.combat_info.get_value())
            .filter(|attacker| unit_seen(attacker.units_id));
        tiles.extend(attacker.and_then(combat_tile));
        tiles.extend(
            u8::try_from(attack_seam_action.seam_x)
                .ok()
                .zip(u8::try_from(attack_seam_action.seam_y).ok())
                .map(|(x, y)| Pos::new(x, y)),
        );
    }
    match action {
        Action::Build {
            new_unit: units, ..
        }
        | Action::Unload { unit: units, .. } => {
            tiles.extend(
                read(units, rows)
                    .find_map(awbw_replay::Hidden::get_value)
                    .and_then(unit_tile),
            );
        }
        Action::Capt { capture_action, .. } => {
            let building = &capture_action.building_info;
            tiles.extend(
                u8::try_from(building.buildings_x)
                    .ok()
                    .zip(u8::try_from(building.buildings_y).ok())
                    .map(|(x, y)| Pos::new(x, y)),
            );
        }
        _ => {}
    }
    tiles
}

/// Whether the archive's rows for a viewer show `unit` in `action`: as the
/// mover, or as either side of a shot. `rows` are the rows AWBW wrote for
/// the viewer: the one for everyone, their player's and their team's. A unit
/// a viewer could not see acting is masked in their rows.
pub(crate) fn archive_shows_unit(
    action: &awbw_replay::turn_models::Action,
    unit: awbw_replay::AwbwUnitId,
    rows: &[awbw_replay::turn_models::TargetedPlayer],
) -> bool {
    use awbw_replay::turn_models::Action;

    let moved = action.move_action().is_some_and(|move_action| {
        rows.iter().any(|row| {
            move_action
                .unit
                .get(row)
                .and_then(awbw_replay::Hidden::get_value)
                .is_some_and(|mover| mover.units_id == unit)
        })
    });
    let fought = match action {
        Action::Fire { fire_action, .. } => rows.iter().any(|row| {
            fire_action
                .combat_info_vision
                .get(row)
                .is_some_and(|vision| {
                    [&vision.combat_info.attacker, &vision.combat_info.defender]
                        .into_iter()
                        .filter_map(|side| side.get_value())
                        .any(|side| side.units_id == unit)
                })
        }),
        Action::AttackSeam {
            attack_seam_action, ..
        } => rows.iter().any(|row| {
            attack_seam_action
                .unit
                .get(row)
                .and_then(|combat| combat.combat_info.get_value())
                .is_some_and(|attacker| attacker.units_id == unit)
        }),
        _ => false,
    };
    moved || fought
}

/// What a shot did to one of the two units.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Unharmed,
    Damaged(GraphicalHp),
    Destroyed,
}

/// One unit of an attack, as the viewer sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Combatant {
    /// Where it stands when the shot is fired, after any walk.
    pub(crate) tile: Pos,
    pub(crate) unit: Option<Entity>,
    /// Whether the viewer can see its tile.
    pub(crate) seen: bool,
    pub(crate) outcome: Outcome,
    /// The HP the shot took, on the scale of the unit's digit, or `None`
    /// when the viewer cannot tell: a digit hidden from them, or one they
    /// had not been shown.
    pub(crate) lost: Option<u8>,
    pub(crate) domain: UnitDomain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Strike {
    pub(crate) attacker: Combatant,
    pub(crate) defender: Combatant,
    pub(crate) counter: Counter,
}

/// Whether, and when, the defender shot back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Counter {
    /// The transitions do not say, as a recorded archive's do not. Whether
    /// the rules let the defender shoot back: next to the attacker, a
    /// direct-fire unit, with a weapon that can hit it. A counter can do too
    /// little to change the digit shown, so the outcome cannot tell.
    Allowed(bool),
    /// The transitions say the defender did not shoot back.
    None,
    /// The defender shot back after the shot.
    After,
    /// The defender's commander fired first, and the attacker lived to fire
    /// back. One that did not plays as the defender's own strike, as the
    /// engagement is read in the order of fire.
    First,
}

/// A shot at a pipe seam the viewer can see.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SeamStrike {
    /// Where the attacker fired from, when the viewer can see it.
    pub(crate) attacker: Option<Pos>,
    /// The attacker itself, when the viewer can see it.
    pub(crate) unit: Option<Entity>,
    pub(crate) seam: Pos,
    /// Whether the shot broke the seam open.
    pub(crate) broken: bool,
}

/// A building's capture points going down, or the building changing hands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CaptureTick {
    pub(crate) tile: Pos,
    pub(crate) before: u8,
    pub(crate) after: u8,
    /// The ground its captor takes with it.
    pub(crate) taken: Option<Taken>,
}

/// The ground a property that changes hands takes in its new army's color.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Taken {
    /// The tiles around the property.
    Around(PlayerFaction),
    /// The whole board, whose farthest tile is `reach` from the captured HQ.
    Board { by: PlayerFaction, reach: u8 },
}

/// What an action did to a unit that did not fight in it: a repair, a supply,
/// a power's heal or harm, an area strike's damage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct UnitChange {
    pub(crate) tile: Pos,
    pub(crate) unit: Entity,
    /// The change of its digit, when the viewer sees both of its values, and
    /// what the digit shows after.
    pub(crate) hp: Option<(i8, GraphicalHp)>,
    /// Whether it was given fuel or ammunition.
    pub(crate) supplied: bool,
}

/// One area strike, which every viewer is told of in full.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Blast {
    pub(crate) center: Pos,
    pub(crate) radius: u8,
}

/// Everything in one action that a beat shows, as the viewer saw it happen.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct BeatFacts {
    pub(crate) strike: Option<Strike>,
    pub(crate) seam: Option<SeamStrike>,
    /// Units destroyed by something other than the strike, such as a
    /// bomb's own blast.
    pub(crate) explosions: Vec<(Pos, UnitDomain)>,
    pub(crate) captures: Vec<CaptureTick>,
    /// Units that came onto the board, as a factory builds them.
    pub(crate) arrivals: Vec<Pos>,
    /// The tiles the viewer watched a unit walk.
    pub(crate) path: Vec<Pos>,
    /// The units a commander's power rings, in the order the rings set out:
    /// the army's units the viewer can see.
    pub(crate) power: Vec<Pos>,
    /// The area strikes that landed, in order.
    pub(crate) blasts: Vec<Blast>,
    /// What happened to units that did not fight.
    pub(crate) changes: Vec<UnitChange>,
}

impl BeatFacts {
    /// Every tile the action touched that the viewer can see.
    pub(crate) fn tiles(&self) -> Vec<Pos> {
        let mut tiles = self.path.clone();
        if let Some(strike) = &self.strike {
            for combatant in [strike.attacker, strike.defender] {
                if combatant.seen {
                    tiles.push(combatant.tile);
                }
            }
        }
        if let Some(seam) = &self.seam {
            tiles.extend(seam.attacker);
            tiles.push(seam.seam);
        }
        tiles.extend(self.explosions.iter().map(|(tile, _)| *tile));
        tiles.extend(self.captures.iter().map(|capture| capture.tile));
        tiles.extend(self.arrivals.iter().copied());
        tiles.extend(self.blasts.iter().map(|blast| blast.center));
        tiles
    }
}

/// One thing a beat does at its time.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Cue {
    Reticle {
        from: Pos,
        to: Pos,
        travel: Duration,
    },
    Spark {
        at: Pos,
    },
    Explosion {
        at: Pos,
        domain: UnitDomain,
    },
    Count {
        at: Pos,
        value: u8,
        lasts: Duration,
    },
    /// Show `hp` on the unit's digit until the commit.
    Hold {
        unit: Entity,
        hp: GraphicalHp,
    },
    /// The reticle resting on a tile, for a board without motion.
    Mark {
        at: Pos,
    },
    /// A power's ring on a unit of its army.
    PowerRing {
        at: Pos,
    },
    /// The unit thrown off the tile it stands on, `at`, by `throw` texels
    /// right and up: toward its target as it fires, or back as it is `hurt`.
    Nudge {
        unit: Entity,
        at: Pos,
        throw: (i8, i8),
        hurt: bool,
        lasts: Duration,
    },
    /// The HP the unit on `at` lost or got back.
    HpChange {
        at: Pos,
        change: i8,
    },
    /// The unit on `at` was refueled and rearmed.
    Supplied {
        at: Pos,
    },
    /// The tiles `ring` out from `center` are `by`'s ground.
    Take {
        center: Pos,
        ring: u8,
        by: PlayerFaction,
        lasts: Duration,
    },
    /// The tiles `ring` out from the center of the `strike`th area strike
    /// catch fire, and the center goes up with them when the strike `bursts`
    /// there.
    Blast {
        strike: u8,
        center: Pos,
        ring: u8,
        bursts: bool,
    },
}

impl Cue {
    /// Whether what the cue shows stays on once its beat is over, holding
    /// nothing.
    fn outlasts_beat(&self) -> bool {
        matches!(
            self,
            Cue::HpChange { .. } | Cue::Supplied { .. } | Cue::Blast { .. }
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct TimedCue {
    pub(crate) at: Duration,
    pub(crate) cue: Cue,
}

/// What a beat plays, in order, and when it lets the action's state in.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct BeatScript {
    pub(crate) cues: Vec<TimedCue>,
    pub(crate) commit_at: Duration,
    /// When the last effect is over and the board is free.
    pub(crate) ends_at: Duration,
    /// How many times as fast as authored it plays.
    pub(crate) pace: u32,
}

impl BeatScript {
    /// The beat played `pace` times as fast: every cue sooner, every travel
    /// and count shorter, and its flipbooks leaving frames out. A power's
    /// rings set out closer together and each leaves frames out as well,
    /// so the power is over with the page's moment rather than after it. Still marks
    /// hold nothing, and stand as long as the step does at each speed, so
    /// they are left as they are.
    pub(crate) fn quickened(mut self, pace: u32) -> Self {
        if pace <= 1 || !self.holds_board() {
            return self;
        }
        // A flipbook keeps each frame it still shows whole, so one with an
        // odd number of frames ends a little after half its time.
        let mut ends_at = self.ends_at / pace;
        for TimedCue { at, cue } in &mut self.cues {
            *at /= pace;
            let lasts = match cue {
                Cue::Reticle { travel, .. } => {
                    *travel /= pace;
                    *travel
                }
                Cue::Count { lasts, .. } => {
                    *lasts /= pace;
                    *lasts
                }
                Cue::Spark { .. } => effects::quickened_length(effects::spark_length(), pace),
                Cue::Explosion { domain, .. } => {
                    effects::quickened_length(effects::explosion_length(*domain), pace)
                }
                Cue::PowerRing { .. } => quickened_ring_length(pace),
                Cue::Nudge { lasts, .. } | Cue::Take { lasts, .. } => {
                    *lasts /= pace;
                    *lasts
                }
                Cue::Hold { .. }
                | Cue::Mark { .. }
                | Cue::HpChange { .. }
                | Cue::Supplied { .. }
                | Cue::Blast { .. } => Duration::ZERO,
            };
            ends_at = ends_at.max(*at + lasts);
        }
        self.commit_at /= pace;
        self.ends_at = ends_at;
        self.pace = pace;
        self
    }

    /// Whether the beat takes time, holding the board while it plays. A
    /// beat that does not is a set of still marks shown over the outcome.
    pub(crate) fn holds_board(&self) -> bool {
        !self.ends_at.is_zero()
    }
}

#[derive(Default)]
struct ScriptBuilder {
    cues: Vec<TimedCue>,
    commit_at: Duration,
    ends_at: Duration,
}

impl ScriptBuilder {
    fn cue(&mut self, at: Duration, cue: Cue, lasts: Duration) {
        self.ends_at = self.ends_at.max(at + lasts);
        self.cues.push(TimedCue { at, cue });
    }

    fn commit_no_earlier_than(&mut self, at: Duration) {
        self.commit_at = self.commit_at.max(at);
    }

    /// A shot landing on `target` at `at`: its spark, its HP, and its
    /// explosion if it is destroyed. The unit is thrown back from `from`, or,
    /// hit by a unit the viewer cannot see, straight up, which says nothing
    /// of where the shot came from.
    fn land(&mut self, target: Combatant, from: Option<Pos>, at: Duration) {
        self.cue(at, Cue::Spark { at: target.tile }, effects::spark_length());
        if let Some(unit) = target.unit {
            let (x, y) = from.map_or((0, 1), |from| heading(from, target.tile));
            let texels = knock(target);
            self.cue(
                at,
                Cue::Nudge {
                    unit,
                    at: target.tile,
                    throw: (x * texels, y * texels),
                    hurt: true,
                    lasts: NUDGE_LENGTH,
                },
                NUDGE_LENGTH,
            );
        }
        if let Some(lost) = target.lost.filter(|lost| *lost > 0) {
            self.hp_change(target.tile, -(lost as i8), at);
        }
        self.commit_no_earlier_than(at);
        let held = match target.outcome {
            Outcome::Unharmed => None,
            Outcome::Damaged(hp) => Some(hp),
            Outcome::Destroyed => Some(GraphicalHp::from(awbrn_types::ExactHp::new(0))),
        };
        if let (Some(unit), Some(hp)) = (target.unit, held) {
            self.cue(at, Cue::Hold { unit, hp }, Duration::ZERO);
        }
        if target.outcome == Outcome::Destroyed {
            self.explode(target.tile, target.domain, at);
        }
    }

    /// `unit` on `tile` thrown toward `target` as it fires the shot that
    /// lands at `at`: out as the shot goes, home as it hits.
    fn recoil(&mut self, unit: Option<Entity>, tile: Pos, target: Pos, at: Duration) {
        let Some(unit) = unit else {
            return;
        };
        let (x, y) = heading(tile, target);
        self.cue(
            at.saturating_sub(NUDGE_LENGTH / 2),
            Cue::Nudge {
                unit,
                at: tile,
                throw: (x * RECOIL, y * RECOIL),
                hurt: false,
                lasts: NUDGE_LENGTH,
            },
            NUDGE_LENGTH,
        );
    }

    fn hp_change(&mut self, at: Pos, change: i8, when: Duration) {
        self.cue(when, Cue::HpChange { at, change }, Duration::ZERO);
    }

    fn explode(&mut self, tile: Pos, domain: UnitDomain, at: Duration) {
        self.cue(
            at,
            Cue::Explosion { at: tile, domain },
            effects::explosion_length(domain),
        );
        self.commit_no_earlier_than(at + EFFECT_FRAME * EXPLOSION_PEAK_FRAME);
    }

    /// The ground a property on `center` takes from `at` on: ring by ring
    /// around it, or, from an HQ, a front that crosses the whole board.
    fn take(&mut self, center: Pos, taken: Taken, at: Duration) {
        let (by, reach) = match taken {
            Taken::Around(by) => (by, TAKE_REACH),
            Taken::Board { by, reach } => (by, reach),
        };
        for ring in 0..=reach {
            let (after, lasts) = match taken {
                Taken::Around(_) => {
                    let after = TAKE_STEP * u32::from(ring);
                    (after, COUNT_AFTER.saturating_sub(after))
                }
                Taken::Board { .. } => (
                    HQ_CROSSING * u32::from(ring) / u32::from(reach.max(1)),
                    HQ_COVER,
                ),
            };
            let cue = Cue::Take {
                center,
                ring,
                by,
                lasts,
            };
            self.cue(at + after, cue, lasts);
        }
    }

    fn finish(mut self) -> Option<BeatScript> {
        if self.cues.is_empty() {
            return None;
        }
        self.cues.sort_by_key(|cue| cue.at);
        Some(BeatScript {
            cues: self.cues,
            commit_at: self.commit_at,
            ends_at: self.ends_at,
            pace: 1,
        })
    }
}

/// Which way `to` lies from `from`, right and up, as the nearest of the eight
/// ways a unit can be thrown.
fn heading(from: Pos, to: Pos) -> (i8, i8) {
    let right = i32::from(to.x) - i32::from(from.x);
    let up = i32::from(from.y) - i32::from(to.y);
    let most = right.abs().max(up.abs());
    // A way is taken when it is at least half of the way there.
    let toward = |along: i32| {
        if most > 0 && along.abs() * 2 >= most {
            along.signum() as i8
        } else {
            0
        }
    };
    (toward(right), toward(up))
}

/// How far a shot throws the unit it hits, in texels: farther the more it
/// took. A hit that shows no loss says no more than that it landed.
fn knock(target: Combatant) -> i8 {
    match (target.outcome, target.lost) {
        (Outcome::Destroyed, _) => 3,
        (_, Some(4..)) | (_, None) => 2,
        (_, Some(_)) => 1,
    }
}

/// Whether the defender shot back where the viewer could see it: the
/// transitions say so, or, where they do not, it survived and the rules let
/// it, or the attacker came away hurt.
fn countered(strike: Strike) -> bool {
    let Strike {
        attacker,
        defender,
        counter,
    } = strike;
    let shot_back = match counter {
        Counter::Allowed(armed) => {
            defender.outcome != Outcome::Destroyed
                && (armed || attacker.outcome != Outcome::Unharmed)
        }
        Counter::None => false,
        Counter::After | Counter::First => true,
    };
    attacker.seen && shot_back
}

/// The beat for `facts`, or `None` when nothing in them is shown with one.
pub(crate) fn plan_beat(facts: &BeatFacts, reduced_motion: bool) -> Option<BeatScript> {
    if reduced_motion {
        return plan_marks(facts);
    }
    let mut script = ScriptBuilder::default();
    if let Some(
        strike @ Strike {
            attacker, defender, ..
        },
    ) = facts.strike
        && defender.seen
    {
        // A shot from a unit the viewer cannot see lands without coming
        // from anywhere, as the source tool shows it.

        // One reticle and its landing, and when the next may set out.
        let fire = |script: &mut ScriptBuilder,
                    start: Duration,
                    firer: Combatant,
                    target: Combatant,
                    travel: Duration| {
            let from = if firer.seen { firer.tile } else { target.tile };
            script.cue(
                start,
                Cue::Reticle {
                    from,
                    to: target.tile,
                    travel,
                },
                travel,
            );
            if firer.seen {
                script.recoil(firer.unit, firer.tile, target.tile, start + travel);
            }
            let from = firer.seen.then_some(firer.tile);
            script.land(target, from, start + travel);
            start + travel + COUNTER_DELAY
        };
        let counter = countered(strike);
        if counter && strike.counter == Counter::First {
            let next = fire(
                &mut script,
                Duration::ZERO,
                defender,
                attacker,
                COUNTER_TRAVEL,
            );
            fire(&mut script, next, attacker, defender, STRIKE_TRAVEL);
        } else {
            let next = fire(
                &mut script,
                Duration::ZERO,
                attacker,
                defender,
                STRIKE_TRAVEL,
            );
            if counter {
                fire(&mut script, next, defender, attacker, COUNTER_TRAVEL);
            }
        }
    } else if let Some(Strike { attacker, .. }) = facts.strike
        && attacker.seen
        && attacker.outcome != Outcome::Unharmed
    {
        // A counter from a unit the viewer cannot see lands on the attacker
        // without coming from anywhere, as an unseen attacker's shot does.
        script.cue(
            Duration::ZERO,
            Cue::Reticle {
                from: attacker.tile,
                to: attacker.tile,
                travel: COUNTER_TRAVEL,
            },
            COUNTER_TRAVEL,
        );
        script.land(attacker, None, COUNTER_TRAVEL);
    }
    if let Some(seam) = facts.seam {
        // A shot at a seam lands as one at a unit does. A seam it breaks
        // goes up as a unit would on land, and is a broken seam from the
        // explosion's peak, as the source tool shows it.
        script.cue(
            Duration::ZERO,
            Cue::Reticle {
                from: seam.attacker.unwrap_or(seam.seam),
                to: seam.seam,
                travel: STRIKE_TRAVEL,
            },
            STRIKE_TRAVEL,
        );
        script.cue(
            STRIKE_TRAVEL,
            Cue::Spark { at: seam.seam },
            effects::spark_length(),
        );
        script.commit_no_earlier_than(STRIKE_TRAVEL);
        if let Some(attacker) = seam.attacker {
            script.recoil(seam.unit, attacker, seam.seam, STRIKE_TRAVEL);
        }
        if seam.broken {
            script.explode(seam.seam, UnitDomain::Ground, STRIKE_TRAVEL);
        }
    }
    for &(tile, domain) in &facts.explosions {
        script.explode(tile, domain, Duration::ZERO);
    }
    // The properties an army loses as it falls go with its HQ, without a
    // count of their own.
    let hq = facts
        .captures
        .iter()
        .find(|capture| matches!(capture.taken, Some(Taken::Board { .. })));
    for capture in facts
        .captures
        .iter()
        .filter(|capture| hq.is_none_or(|hq| hq == *capture))
    {
        script.cue(
            Duration::ZERO,
            Cue::Count {
                at: capture.tile,
                value: capture.before,
                lasts: COUNT_BEFORE,
            },
            COUNT_BEFORE,
        );
        script.cue(
            COUNT_BEFORE,
            Cue::Count {
                at: capture.tile,
                value: capture.after,
                lasts: COUNT_AFTER,
            },
            COUNT_AFTER,
        );
        if let Some(taken) = capture.taken {
            script.take(capture.tile, taken, COUNT_BEFORE);
        }
        script.commit_no_earlier_than(COUNT_BEFORE);
    }
    for &tile in &facts.arrivals {
        script.cue(
            Duration::ZERO,
            Cue::Spark { at: tile },
            effects::spark_length(),
        );
    }
    // A power is in force at once; its rings follow one another across the
    // army, closer together the more units there are.
    let gaps = u32::try_from(facts.power.len().saturating_sub(1)).unwrap_or(u32::MAX);
    let stagger = POWER_RING_SPREAD / gaps.max(1);
    for (index, &tile) in facts.power.iter().enumerate() {
        let at = POWER_LEAD + stagger * u32::try_from(index).unwrap_or(u32::MAX);
        script.cue(
            at,
            Cue::PowerRing { at: tile },
            effects::power_ring_length(),
        );
    }
    plan_blasts(facts, &mut script);
    script.finish()
}

/// The area strikes of an action, one after another, each a ring of fire from
/// its center out, and what became of the units that did not fight: struck as
/// the fire last reaches them, and all else at once.
fn plan_blasts(facts: &BeatFacts, script: &mut ScriptBuilder) {
    // A power's strikes land once its last ring has set out, and what it
    // mends is told with the first.
    let (rings, first) = if facts.power.is_empty() {
        (Duration::ZERO, Duration::ZERO)
    } else {
        (POWER_LEAD, POWER_LEAD + POWER_RING_SPREAD)
    };
    let lands = |index: usize| first + BLAST_STAGGER * index as u32;
    for (index, blast) in facts.blasts.iter().enumerate() {
        // A bomb goes up in its own explosion.
        let bursts = !facts
            .explosions
            .iter()
            .any(|(tile, _)| *tile == blast.center);
        for ring in 0..=blast.radius {
            let at = lands(index) + BLAST_STEP * u32::from(ring);
            let cue = Cue::Blast {
                strike: u8::try_from(index).unwrap_or(u8::MAX),
                center: blast.center,
                ring,
                bursts: bursts && ring == 0,
            };
            script.cue(at, cue, Duration::ZERO);
            script.commit_no_earlier_than(at);
        }
    }
    for change in &facts.changes {
        let reached = facts
            .blasts
            .iter()
            .enumerate()
            .filter_map(|(index, blast)| {
                let ring = blast.center.distance(change.tile);
                (ring <= u64::from(blast.radius)).then(|| lands(index) + BLAST_STEP * ring as u32)
            })
            .max()
            .unwrap_or(rings);
        if let Some((by, hp)) = change.hp {
            script.hp_change(change.tile, by, reached);
            // The board commits as the last strike lands: until then the
            // digit shows what this one left.
            if !facts.blasts.is_empty() {
                let unit = change.unit;
                script.cue(reached, Cue::Hold { unit, hp }, Duration::ZERO);
            }
        } else if change.supplied {
            script.cue(reached, Cue::Supplied { at: change.tile }, Duration::ZERO);
        }
    }
}

/// Still marks over the outcome, for a viewer who asked for less motion.
fn plan_marks(facts: &BeatFacts) -> Option<BeatScript> {
    let mut cues = Vec::new();
    let mut mark = |cue| {
        cues.push(TimedCue {
            at: Duration::ZERO,
            cue,
        });
    };
    if let Some(
        strike @ Strike {
            attacker, defender, ..
        },
    ) = facts.strike
    {
        if defender.seen {
            mark(Cue::Mark { at: defender.tile });
        }
        let hit_back = if defender.seen {
            countered(strike)
        } else {
            attacker.seen && attacker.outcome != Outcome::Unharmed
        };
        if hit_back {
            mark(Cue::Mark { at: attacker.tile });
        }
    }
    let lost = facts
        .strike
        .iter()
        .flat_map(|strike| [strike.attacker, strike.defender])
        .filter(|combatant| combatant.seen)
        .filter_map(|combatant| Some((combatant.tile, combatant.lost.filter(|lost| *lost > 0)?)));
    for (at, lost) in lost {
        mark(Cue::HpChange {
            at,
            change: -(lost as i8),
        });
    }
    if let Some(seam) = facts.seam {
        mark(Cue::Mark { at: seam.seam });
    }
    for &(tile, _) in &facts.explosions {
        mark(Cue::Mark { at: tile });
    }
    for blast in &facts.blasts {
        // A bomb's own loss has marked it.
        if !facts.explosions.iter().any(|(at, _)| *at == blast.center) {
            mark(Cue::Mark { at: blast.center });
        }
    }
    for change in &facts.changes {
        if let Some((by, _)) = change.hp {
            mark(Cue::HpChange {
                at: change.tile,
                change: by,
            });
        } else if change.supplied {
            mark(Cue::Supplied { at: change.tile });
        }
    }
    for capture in &facts.captures {
        mark(Cue::Count {
            at: capture.tile,
            value: capture.after,
            lasts: MARK_LENGTH,
        });
        let (by, reach) = match capture.taken {
            Some(Taken::Around(by)) => (by, 1),
            Some(Taken::Board { by, .. }) => (by, TAKE_REACH),
            None => continue,
        };
        for ring in 0..=reach {
            mark(Cue::Take {
                center: capture.tile,
                ring,
                by,
                lasts: MARK_LENGTH,
            });
        }
    }
    for &tile in &facts.arrivals {
        mark(Cue::Mark { at: tile });
    }
    (!cues.is_empty()).then_some(BeatScript {
        cues,
        commit_at: Duration::ZERO,
        ends_at: Duration::ZERO,
        pace: 1,
    })
}

/// A beat playing on the board. The advance lock names this entity while it
/// plays, and holds the action's transitions until the commit.
#[derive(Component, Debug)]
pub(crate) struct ActionBeat {
    script: BeatScript,
    /// The board clock when the beat began, or none while it waits for the
    /// camera to show its step.
    started: Option<Duration>,
    next: usize,
    committed: bool,
    over: bool,
    /// The moment the action brings, told to the page as the beat begins,
    /// so a power's name goes up with its first ring.
    moment: Option<BoardMoment>,
}

/// What a beat does as its clock reaches `now`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum BeatStep {
    /// Tell the page of the moment the action brings.
    Moment(BoardMoment),
    /// Play `cue`, which was due this long ago.
    Cue(Cue, Duration),
    Commit,
    End,
}

impl ActionBeat {
    #[cfg(test)]
    pub(crate) fn new(script: BeatScript, started: Duration) -> Self {
        Self {
            started: Some(started),
            ..Self::after_camera(script)
        }
    }

    /// A beat that sets out once the camera has shown its step (see
    /// [`Self::set_out`]).
    pub(crate) fn after_camera(script: BeatScript) -> Self {
        Self {
            script,
            started: None,
            next: 0,
            committed: false,
            over: false,
            moment: None,
        }
    }

    /// Set out at `now`, unless the beat already has.
    pub(crate) fn set_out(&mut self, now: Duration) {
        self.started.get_or_insert(now);
    }

    /// The beat, telling the page of `moment` as it begins.
    pub(crate) fn announcing(mut self, moment: Option<BoardMoment>) -> Self {
        self.moment = moment;
        self
    }

    /// Everything due between the last call and `now`, in order: cues, then
    /// the commit, then the end. Cues due at the commit play before it, so a
    /// held digit is in place when the state behind it changes.
    pub(crate) fn advance_to(&mut self, now: Duration) -> Vec<BeatStep> {
        // A beat waiting for the camera has nothing due yet.
        let Some(elapsed) = self.started.and_then(|started| now.checked_sub(started)) else {
            return Vec::new();
        };
        let mut steps: Vec<BeatStep> = self
            .moment
            .take()
            .map(BeatStep::Moment)
            .into_iter()
            .collect();
        while let Some(cue) = self.script.cues.get(self.next)
            && cue.at <= elapsed
        {
            steps.push(BeatStep::Cue(cue.cue.clone(), elapsed - cue.at));
            self.next += 1;
        }
        if !self.committed && elapsed >= self.script.commit_at {
            self.committed = true;
            steps.push(BeatStep::Commit);
        }
        if self.committed && !self.over && elapsed >= self.script.ends_at {
            self.over = true;
            steps.push(BeatStep::End);
        }
        steps
    }
}

/// An effect a beat spawned, which leaves with it.
#[derive(Component, Debug)]
#[relationship(relationship_target = BeatEffects)]
pub(crate) struct EffectOf(pub(crate) Entity);

#[derive(Component, Debug, Default)]
#[relationship_target(relationship = EffectOf, linked_spawn)]
pub(crate) struct BeatEffects(Vec<Entity>);

/// An effect no beat holds: a still mark shown over an outcome, or what
/// outlasts the beat that showed it. It leaves when its time is up, or
/// sooner when the viewer presses on. A board that goes on by itself, as a
/// playing archive and a live board do, leaves it up under the next action.
#[derive(Component, Debug)]
pub(crate) struct OutcomeMark;

/// An effect written across the top of the tile it names: a count, a change
/// of HP, a supply. A tile has one note at a time.
#[derive(Component, Debug)]
pub(crate) struct TileNote(Pos);

/// Show an action's transitions with its beat, or apply them now when the
/// board draws no effects or nothing in them is shown with one.
pub(crate) fn present_with_beat(transitions: DeferredTransitions, world: &mut World) {
    let moment = moment_shown(transitions.as_slice(), world);
    let hint = world
        .get_resource_mut::<ArchivedStrike>()
        .and_then(|mut hint| hint.0.take());
    if !world.contains_resource::<EffectsEnabled>() {
        tell_moment(world, moment);
        apply_deferred_transitions(&transitions, world);
        return;
    }
    let facts = gather_facts(transitions.as_slice(), hint, world);
    let reduced_motion = world
        .get_resource::<ReducedMotion>()
        .is_some_and(|reduced| reduced.0);
    let Some(script) = plan_beat(&facts, reduced_motion) else {
        tell_moment(world, moment);
        apply_deferred_transitions(&transitions, world);
        return;
    };
    let pace = beat_pace(world);
    let script = script.quickened(pace);

    let now = board_clock(world);
    if !script.holds_board() {
        tell_moment(world, moment);
        apply_deferred_transitions(&transitions, world);
        // Still marks stand as long as the step does at the archive's speed.
        let mark = mark_length(world);
        for TimedCue { mut cue, .. } in script.cues {
            if let Cue::Count { lasts, .. } | Cue::Take { lasts, .. } = &mut cue {
                *lasts = mark;
            }
            spawn_cue(world, None, cue, Duration::ZERO, now, 1);
        }
        // At 4× an archive goes on under them.
        if pace == 1 {
            note_step_shown(world, mark);
        }
        return;
    }

    // A beat waits for a camera still on its way to it, and the page is
    // told of its moment as it sets out.
    let mut beat = ActionBeat::after_camera(script).announcing(moment);
    if !crate::features::camera::is_following(world) {
        beat.set_out(now);
    }
    let steps = beat.advance_to(now);
    let beat = world.spawn(beat).id();
    world
        .resource_mut::<ReplayAdvanceLock>()
        .hold(beat, transitions);
    apply_steps(world, beat, steps, now);
}

/// The turn beginning or power going up that the action shows, for the
/// page to be told of as the action is shown: at once, or with the first
/// ring of a power's beat. A playing archive gives it its time.
fn moment_shown(transitions: &[ObservedTransition], world: &mut World) -> Option<BoardMoment> {
    let moment = ActionView::new(transitions, world).moment()?;
    note_moment_shown(world);
    Some(moment)
}

/// Give a moment told now its time: a beat that waited for the camera tells
/// its moment as it begins, and the moment is read from then.
fn note_moment_shown(world: &mut World) {
    let lasts = moment_length(world);
    note_step_shown(world, lasts);
}

/// How long the page shows a moment to this viewer.
fn moment_length(world: &World) -> Duration {
    let still = world
        .get_resource::<ReducedMotion>()
        .is_some_and(|reduced| reduced.0);
    let (lasts, lasts_still) = moment_lengths(world);
    if still { lasts_still } else { lasts }
}

/// Tell the page of a turn beginning or a power going up.
fn tell_moment(world: &World, moment: Option<BoardMoment>) {
    if let (Some(moment), Some(sink)) = (moment, world.get_resource::<EventSink<BoardMoment>>()) {
        sink.emit(moment);
    }
}

/// Whether any of the action's events lands on a tile the viewer sees: a
/// unit showing up, going from sight, or changing there, or the tile itself
/// changing. However the board shows it, there is something there to read.
pub(crate) fn touches_seen_tile(transitions: &[ObservedTransition], world: &World) -> bool {
    let view = ActionView::new(transitions, world);
    view.events.iter().any(|event| {
        let tile = match event {
            ObservedEvent::UnitAppeared { position, .. }
            | ObservedEvent::UnitDisappeared { position, .. }
            | ObservedEvent::TileChanged { position, .. } => Some(*position),
            ObservedEvent::UnitChanged { state, .. } => match state.location {
                Location::Board { position } => Some(position),
                Location::Cargo { .. } => None,
            },
            ObservedEvent::UnitRemoved {
                unit: ObservedUnitRef::Enemy { position },
                ..
            } => Some(*position),
            _ => None,
        };
        tile.is_some_and(|tile| view.seen(tile))
    })
}

/// How long the page shows a turn or a power that it is told of, and with
/// less motion, when still words are the moment (`MatchMoment.tsx`), on a
/// board that is not an archive's. A playing archive holds a moment as long
/// as [`MOMENT`] at 2× and 1×, and half as long at 4×. Still words stand
/// [`MOMENT`] at 2× and as much longer or shorter as the archive plays
/// slower or faster.
pub const MOMENT: Duration = Duration::from_millis(600);
pub const MOMENT_STILL: Duration = Duration::from_millis(1200);

/// How long a moment holds a playing archive, with motion and without.
pub(crate) fn moment_lengths(world: &World) -> (Duration, Duration) {
    match paced_speed(world) {
        Some(speed) => (speed.scaled_at_most_two(MOMENT), speed.scaled(MOMENT)),
        None => (MOMENT, MOMENT_STILL),
    }
}

/// How long a still mark stays, at the archive's speed.
pub(crate) fn mark_length(world: &World) -> Duration {
    at_replay_speed(world, MARK_LENGTH)
}

/// A length `at_two` long on an archive at 2×, at the speed the archive
/// plays at; on a board that is not an archive's, as it is.
pub(crate) fn at_replay_speed(world: &World, at_two: Duration) -> Duration {
    paced_speed(world).map_or(at_two, |speed| speed.scaled(at_two))
}

/// As [`at_replay_speed`], but never longer than at 2×: for the camera's
/// travel, which is not time to read anything in.
pub(crate) fn at_replay_speed_at_most_two(world: &World, at_two: Duration) -> Duration {
    paced_speed(world).map_or(at_two, |speed| speed.scaled_at_most_two(at_two))
}

/// Say the action just presented showed the viewer something to read for
/// at least `lasts` from now, without holding the board: a playing archive
/// gives it that time before it steps on. A moment told once a walk is
/// over counts from then, not from the step that set the walk out.
pub(crate) fn note_step_shown(world: &mut World, lasts: Duration) {
    let now = board_clock(world);
    if let Some(mut shown) = world.get_resource_mut::<super::playback::StepShown>() {
        let at = *shown.at.get_or_insert(now);
        shown.lasts = shown.lasts.max(now.saturating_sub(at) + lasts);
    }
}

/// How many times as fast as authored the board's beats play: an archive
/// at 4× quickens them, and nothing else does.
pub(crate) fn beat_pace(world: &World) -> u32 {
    replay_speed(world).map_or(1, super::playback::ReplaySpeed::pace)
}

/// The speed the archive plays at, on an archive's board.
pub(crate) fn replay_speed(world: &World) -> Option<super::playback::ReplaySpeed> {
    let replay = world
        .get_resource::<State<crate::core::GameMode>>()
        .is_some_and(|mode| *mode.get() == crate::core::GameMode::Replay);
    world
        .get_resource::<super::playback::ReplayPlayback>()
        .filter(|_| replay)
        .map(|playback| playback.speed)
}

/// The speed the lengths the board waits on go at, on an archive's board:
/// the archive's own while it plays itself, and 2× while the viewer steps
/// it by hand, at whatever speed it would play.
///
/// A step taken by hand is read for as long as the viewer likes, so a mark
/// at 4× would only flash, and at 1× hold the next press up.
pub(crate) fn paced_speed(world: &World) -> Option<super::playback::ReplaySpeed> {
    let replay = world
        .get_resource::<State<crate::core::GameMode>>()
        .is_some_and(|mode| *mode.get() == crate::core::GameMode::Replay);
    paced_speed_of(
        replay,
        world.get_resource::<super::playback::ReplayPlayback>(),
    )
}

/// [`paced_speed`], for a system: whether the board is an archive's, and
/// how it plays.
pub(crate) fn paced_speed_of(
    replay: bool,
    playback: Option<&super::playback::ReplayPlayback>,
) -> Option<super::playback::ReplaySpeed> {
    let playback = playback.filter(|_| replay)?;
    Some(if playback.playing {
        playback.speed
    } else {
        super::playback::ReplaySpeed::Two
    })
}

/// The board clock, which a beat and the camera's follow are timed by.
fn board_clock(world: &World) -> Duration {
    world
        .get_resource::<Time>()
        .map_or(Duration::ZERO, Time::elapsed)
}

/// Bring every beat's clock up to the board's. A beat waiting for the
/// camera sets out once the camera has shown its step.
pub(crate) fn run_action_beats(world: &mut World) {
    let now = board_clock(world);
    let following = crate::features::camera::is_following(world);
    let beats: Vec<Entity> = world
        .query_filtered::<Entity, With<ActionBeat>>()
        .iter(world)
        .collect();
    for beat in beats {
        let Some(mut action_beat) = world.get_mut::<ActionBeat>(beat) else {
            continue;
        };
        if !following {
            action_beat.set_out(now);
        }
        let steps = action_beat.advance_to(now);
        apply_steps(world, beat, steps, now);
    }
}

fn apply_steps(world: &mut World, beat: Entity, steps: Vec<BeatStep>, now: Duration) {
    let pace = world
        .get::<ActionBeat>(beat)
        .map_or(1, |action_beat| action_beat.script.pace);
    for step in steps {
        match step {
            BeatStep::Moment(moment) => {
                note_moment_shown(world);
                tell_moment(world, Some(moment));
            }
            BeatStep::Cue(cue, late) => spawn_cue(world, Some(beat), cue, late, now, pace),
            BeatStep::Commit => commit_beat(world, beat),
            BeatStep::End => end_beat(world, beat),
        }
    }
}

fn spawn_cue(
    world: &mut World,
    beat: Option<Entity>,
    cue: Cue,
    late: Duration,
    now: Duration,
    pace: u32,
) {
    // A beat's script already carries its quickened travels and counts; its
    // flipbooks quicken as they spawn.
    let flipbook = matches!(
        cue,
        Cue::Spark { .. } | Cue::Explosion { .. } | Cue::PowerRing { .. } | Cue::Blast { .. }
    );
    let outlasts_beat = cue.outlasts_beat();
    let noted = match cue {
        Cue::Count { at, .. } | Cue::HpChange { at, .. } | Cue::Supplied { at } => Some(at),
        _ => None,
    };
    let mark = mark_length(world);
    let still = world
        .get_resource::<ReducedMotion>()
        .is_some_and(|reduced| reduced.0);
    // A note on a unit stands as long as it takes to read, at the pace of the
    // beat, or of the archive when no beat plays.
    let note = match beat {
        Some(_) => effects::HP_CHANGE_LENGTH / pace,
        None => at_replay_speed(world, effects::HP_CHANGE_LENGTH),
    };
    if matches!(cue, Cue::Blast { ring: 0, .. }) {
        // The fire burns on once the board is free, and a playing archive
        // lets it.
        note_step_shown(world, effects::explosion_length(UnitDomain::Ground) / pace);
    }
    let effects = {
        let game_map = world.resource::<GameMap>();
        match cue {
            Cue::Reticle { from, to, travel } => vec![effects::reticle(from, to, travel, game_map)],
            Cue::Spark { at } => vec![effects::spark(at, game_map)],
            Cue::Explosion { at, domain } => vec![effects::explosion(at, domain, game_map)],
            Cue::Count { at, value, lasts } => effects::count(at, value, lasts, game_map),
            Cue::Mark { at } => vec![effects::reticle_mark(at, mark, game_map)],
            Cue::PowerRing { at } => vec![effects::power_ring(at, game_map)],
            Cue::Take {
                center,
                ring,
                by,
                lasts,
            } => {
                let tiles: Vec<_> = ring_tiles(center, ring, game_map)
                    .map(|tile| effects::ground(tile, by, now - late, lasts, !still, game_map))
                    .collect();
                for tile in tiles {
                    let mut ground = world.spawn(tile);
                    match beat {
                        Some(beat) => ground.insert(EffectOf(beat)),
                        None => ground.insert(OutcomeMark),
                    };
                }
                return;
            }
            Cue::Hold { unit, hp } => {
                if let Ok(mut unit) = world.get_entity_mut(unit) {
                    unit.insert(HeldHealth(hp));
                }
                return;
            }
            Cue::Nudge {
                unit,
                at,
                throw: (right, up),
                hurt,
                lasts,
            } => {
                let home = world
                    .get::<VisualFootprint>(unit)
                    .map(|size| position_to_world_translation(size, at, game_map));
                if let (Some(home), Ok(mut unit)) = (home, world.get_entity_mut(unit)) {
                    unit.insert(Nudge {
                        home,
                        throw: Vec2::new(right.into(), up.into()),
                        hurt,
                        born: now - late,
                        lasts,
                    });
                }
                return;
            }
            Cue::HpChange { at, change } => effects::hp_change(at, change, note, !still, game_map),
            Cue::Supplied { at } => effects::supplied(at, note, game_map),
            Cue::Blast {
                strike,
                center,
                ring,
                bursts,
            } => {
                let burst =
                    bursts.then(|| effects::explosion(center, UnitDomain::Ground, game_map));
                ring_tiles(center, ring, game_map)
                    .map(|tile| effects::blast(tile, strike, game_map))
                    .chain(burst)
                    .collect()
            }
        }
    };
    let Some(ui_atlas) = world.get_resource::<UiAtlasResource>() else {
        return;
    };
    let bundles: Vec<_> = effects
        .into_iter()
        .map(|(effect, depth)| {
            let effect = if flipbook {
                effect.quickened(pace)
            } else {
                effect
            };
            effects::effect_bundle(effect.started(late).born(now - late), depth, ui_atlas)
        })
        .collect();
    if let Some(tile) = noted {
        drop_note(world, tile);
    }
    for bundle in bundles {
        let mut effect = world.spawn(bundle);
        if let Some(tile) = noted {
            effect.insert(TileNote(tile));
        }
        match beat.filter(|_| !outlasts_beat) {
            Some(beat) => effect.insert(EffectOf(beat)),
            None => effect.insert(OutcomeMark),
        };
    }
}

/// The tiles of the board exactly `ring` tiles from `center`.
fn ring_tiles(center: Pos, ring: u8, game_map: &GameMap) -> impl Iterator<Item = Pos> {
    let (width, height) = (game_map.width(), game_map.height());
    (0..height)
        .flat_map(move |y| (0..width).map(move |x| Pos::new(x, y)))
        .filter(move |tile| center.distance(*tile) == u64::from(ring))
}

fn release_held_health(world: &mut World) {
    let held: Vec<Entity> = world
        .query_filtered::<Entity, With<HeldHealth>>()
        .iter(world)
        .collect();
    for unit in held {
        world.entity_mut(unit).remove::<HeldHealth>();
    }
}

/// Let the action's state in: the held digits give way to the units' own
/// HP, and a destroyed unit leaves.
fn commit_beat(world: &mut World, beat: Entity) {
    release_held_health(world);
    let transitions = world
        .resource_mut::<ReplayAdvanceLock>()
        .take_deferred(beat);
    if let Some(transitions) = transitions {
        apply_deferred_transitions(&transitions, world);
    }
}

fn end_beat(world: &mut World, beat: Entity) {
    effects::settle_nudges(world);
    world.resource_mut::<ReplayAdvanceLock>().release_for(beat);
    if let Ok(beat) = world.get_entity_mut(beat) {
        beat.despawn();
    }
}

/// Finish whatever the board is showing, at once: a walk lands on its last
/// tile, a beat commits and its effects go, and the action's state applies.
///
/// A press that arrives while an action is shown sends this ahead of its own
/// step, so no press is lost and the step it asks for starts from the state
/// the shown action left.
#[derive(Debug, Clone, Copy)]
pub struct FinishPresentation;

/// Forget the moment a beat still on the board has yet to tell, for a
/// seek that leaves its action: a power the viewer jumped away from before
/// its rings set out is not theirs to be told of.
pub(crate) fn forget_pending_moment(world: &mut World) {
    let Some(entity) = world
        .get_resource::<ReplayAdvanceLock>()
        .and_then(ReplayAdvanceLock::active_entity)
    else {
        return;
    };
    if let Some(mut beat) = world.get_mut::<ActionBeat>(entity) {
        beat.moment = None;
    }
}

impl Command for FinishPresentation {
    type Out = ();

    fn apply(self, world: &mut World) {
        clear_outcome_marks(world);
        if let Some(mut hint) = world.get_resource_mut::<ArchivedStrike>() {
            hint.0 = None;
        }
        let Some(entity) = world
            .get_resource::<ReplayAdvanceLock>()
            .and_then(ReplayAdvanceLock::active_entity)
        else {
            return;
        };

        if let Some(mut beat) = world.get_mut::<ActionBeat>(entity) {
            // A beat finished before it set out still tells its moment.
            let moment = beat.moment.take();
            tell_moment(world, moment);
            commit_beat(world, entity);
            end_beat(world, entity);
            return;
        }

        // A walk cut to one tile is over: the transitions put the unit on its
        // tile, and the walk system restores its idle pose.
        if let Some(mut walk) = world.get_mut::<UnitPathAnimation>(entity) {
            walk.path.truncate(1);
        }
        let followup = world
            .resource_mut::<ReplayAdvanceLock>()
            .release_for(entity);
        if let Some(transitions) = followup.and_then(|followup| followup.transitions) {
            apply_deferred_transitions(&transitions, world);
        }
    }
}

/// Forget what the board was showing, without applying any of it: the board
/// it was shown on is gone.
///
/// Run as the board is left, for whatever replaces it. A beat or a walk that
/// held the advance lock would otherwise hold it over the next board, and
/// commit the old board's action into it the moment the next one starts.
pub(crate) fn drop_presentation(world: &mut World) {
    let shown: Vec<Entity> = world
        .query_filtered::<Entity, Or<(
            With<ActionBeat>,
            With<BoardEffect>,
            With<effects::Ground>,
            With<OutcomeMark>,
            // A route, fading or not, lies on this board's tiles only.
            With<super::navigation::CourseArrowPiece>,
        )>>()
        .iter(world)
        .collect();
    for entity in shown {
        if let Ok(entity) = world.get_entity_mut(entity) {
            entity.despawn();
        }
    }
    effects::settle_nudges(world);
    release_held_health(world);
    world.insert_resource(ReplayAdvanceLock::default());
    world.insert_resource(ArchivedStrike::default());
    world.remove_resource::<ReplayTransitionFailed>();
    // A new board opens paused, at the speed the viewer chose.
    if let Some(mut playback) = world.get_resource_mut::<super::playback::ReplayPlayback>() {
        playback.playing = false;
    }
}

fn clear_outcome_marks(world: &mut World) {
    let marks: Vec<Entity> = world
        .query_filtered::<Entity, With<OutcomeMark>>()
        .iter(world)
        .collect();
    for mark in marks {
        world.entity_mut(mark).despawn();
    }
}

fn drop_note(world: &mut World, tile: Pos) {
    let glyphs: Vec<Entity> = world
        .query::<(Entity, &TileNote)>()
        .iter(world)
        .filter(|(_, note)| note.0 == tile)
        .map(|(entity, _)| entity)
        .collect();
    for glyph in glyphs {
        world.entity_mut(glyph).despawn();
    }
}

/// Whether the defender shot back, read off the causes of what the viewer
/// saw of an exchange, in order, or `None` when they do not say.
///
/// The engine names each fact of an exchange for its part in it: combat for
/// the shot, combat-counter for the counter, in the order they were fired. A
/// recorded archive cites only itself, so its exchanges are read off the
/// rules instead. Fog can hide every fact of the shot, so a counter seen
/// first means it was fired first only when the shot is seen after it.
fn counter_from_causes(causes: impl IntoIterator<Item = KnownReason>) -> Option<Counter> {
    let mut first = None;
    let mut countered = false;
    let mut shot_after_counter = false;
    for cause in causes {
        match cause {
            KnownReason::Combat => shot_after_counter |= countered,
            KnownReason::CombatCounter => countered = true,
            _ => continue,
        }
        first.get_or_insert(cause);
    }
    match first? {
        KnownReason::CombatCounter if shot_after_counter => Some(Counter::First),
        // A counter with no shot seen after it: either the shot was hidden,
        // or the attacker never lived to fire, and the engagement is read
        // with the defender first. Both play as one strike.
        KnownReason::CombatCounter => Some(Counter::None),
        _ if countered => Some(Counter::After),
        _ => Some(Counter::None),
    }
}

/// Read what an action did off its transitions and the board before it.
///
/// The board still stands as it was before the action: a walk moves only the
/// walker's sprite, so a unit is found where its walk began.
pub(crate) fn gather_facts(
    transitions: &[ObservedTransition],
    hint: Option<StrikeHint>,
    world: &World,
) -> BeatFacts {
    let view = ActionView::new(transitions, world);
    let seam = view.seam_strike(hint);
    let strike = hint
        .filter(|hint| !hint.seam)
        .map(|hint| (hint.attacker, Some(hint.defender)))
        .or_else(|| view.engagement())
        .or_else(|| view.unseen_shot())
        .and_then(|(attacker, defender)| {
            let defender = view.combatant(defender?)?;
            let attacker = match attacker {
                Some(tile) => view.combatant(tile)?,
                // An attacker the viewer cannot see fires from where it is
                // hit back, which is nowhere the viewer is shown.
                None => Combatant {
                    seen: false,
                    ..defender
                },
            };
            let counter = view.observed_counter();
            // The engagement is read in the order of fire, which puts the
            // defender first when its commander fires first.
            let (attacker, defender) = match counter {
                Some(Counter::First) => (defender, attacker),
                _ => (attacker, defender),
            };
            let counter =
                counter.unwrap_or_else(|| Counter::Allowed(view.counter_armed(attacker, defender)));
            Some(Strike {
                attacker,
                defender,
                counter,
            })
        });
    let fought: Vec<Pos> = strike
        .iter()
        .flat_map(|strike| [strike.attacker.tile, strike.defender.tile])
        .collect();

    let explosions = view
        .events
        .iter()
        .filter_map(|event| match event {
            // A unit that joined another leaves the board, but is not lost.
            ObservedEvent::UnitRemoved { reason, .. }
                if *reason == ObservedReason::Kind(EventKind::UnitsJoined) =>
            {
                None
            }
            ObservedEvent::UnitRemoved { unit, .. } => view.tile_of(*unit),
            _ => None,
        })
        .filter(|tile| !fought.contains(tile))
        .filter(|tile| view.seen(*tile) && view.post_unit_at(*tile).is_none())
        .filter_map(|tile| Some((tile, view.domain(view.unit_at(tile)?))))
        .fold(Vec::new(), |mut explosions, explosion| {
            if !explosions.contains(&explosion) {
                explosions.push(explosion);
            }
            explosions
        });

    BeatFacts {
        strike,
        seam,
        explosions,
        blasts: view.blasts(),
        changes: view.changes(&fought),
        captures: view.captures(),
        arrivals: view.arrivals(),
        path: view.watched_path(),
        power: view.power_units(),
    }
}

/// One action's transitions read from where the viewer sits.
struct ActionView<'a> {
    world: &'a World,
    transitions: &'a [ObservedTransition],
    selected: Option<&'a ObservedTransition>,
    events: Vec<&'a ObservedEvent>,
}

impl<'a> ActionView<'a> {
    fn new(transitions: &'a [ObservedTransition], world: &'a World) -> Self {
        let selected = selected_transition(transitions, world);
        let events = match selected {
            Some(transition) => transition.events.iter().collect(),
            None => transitions
                .iter()
                .flat_map(|transition| transition.events.iter())
                .collect(),
        };
        Self {
            world,
            transitions,
            selected,
            events,
        }
    }

    fn announces(&self, kind: PublicEventKind) -> bool {
        self.events.iter().any(|event| {
            matches!(event, ObservedEvent::PublicEvent { kind: announced } if *announced == kind)
        })
    }

    /// The board after the action, as the viewer has it. A viewer with no
    /// seat watches every army whole, so they have it as the army whose turn
    /// it is does: that army knows every one of its own units and its own
    /// power, and those are all a turn or a power is read from.
    fn post(&self) -> Option<&'a awvm::semantic::Observation> {
        self.selected
            .or_else(|| {
                let active = &self.transitions.first()?.post.turn.active_player;
                self.transitions
                    .iter()
                    .find(|transition| transition.post.recipient.as_ref() == Some(active))
            })
            .or_else(|| self.transitions.first())
            .map(|transition| &transition.post)
    }

    /// A turn beginning or a power going up, which the page marks.
    fn moment(&self) -> Option<BoardMoment> {
        let post = self.post()?;
        let player = &post.turn.active_player;
        let kind = if self.announces(PublicEventKind::PowerActivated) {
            let power =
                post.players.iter().find(|entry| entry.id() == player).map(
                    |entry| match entry {
                        awvm::semantic::ObservedPlayer::Private { power_state, .. }
                        | awvm::semantic::ObservedPlayer::Public { power_state, .. } => {
                            power_state.clone()
                        }
                    },
                )?;
            match power {
                PowerState::Cop { .. } => BoardMomentKind::Power,
                PowerState::Scop { .. } => BoardMomentKind::SuperPower,
                PowerState::None => return None,
            }
        } else if self.announces(PublicEventKind::TurnSelected) {
            BoardMomentKind::Turn
        } else {
            return None;
        };
        Some(BoardMoment {
            kind,
            day: u32::try_from(post.turn.day).unwrap_or(u32::MAX),
            player_id: js_player_id(player),
            new_day: self.announces(PublicEventKind::DayAdvanced),
            lasts_ms: u32::try_from(moment_length(self.world).as_millis()).unwrap_or(u32::MAX),
        })
    }

    /// The units a power that went up with this action rings: the active
    /// army's units on the board that the viewer sees, in reading order.
    fn power_units(&self) -> Vec<Pos> {
        if !self.announces(PublicEventKind::PowerActivated) {
            return Vec::new();
        }
        let Some(post) = self.post() else {
            return Vec::new();
        };
        let mut tiles: Vec<Pos> = post
            .units
            .iter()
            .filter(|unit| unit.owner == post.turn.active_player)
            .filter_map(|unit| match unit.location {
                Location::Board { position } => Some(position),
                _ => None,
            })
            .filter(|tile| self.seen(*tile))
            .collect();
        tiles.sort_by_key(|tile| (tile.y, tile.x));
        tiles.dedup();
        tiles
    }

    /// The area strikes of the action, in the order they landed. Every viewer
    /// is told of each in full, whatever fog hides of the units it hits.
    fn blasts(&self) -> Vec<Blast> {
        let mut blasts: Vec<(usize, Blast)> = Vec::new();
        for event in &self.events {
            if let ObservedEvent::AreaStrikeResolved {
                strike,
                center,
                radius,
                ..
            } = event
            {
                let blast = Blast {
                    center: *center,
                    radius: u8::try_from(*radius).unwrap_or(u8::MAX),
                };
                // A viewer with no seat is told of it once for each army.
                if !blasts.contains(&(*strike, blast)) {
                    blasts.push((*strike, blast));
                }
            }
        }
        blasts.into_iter().map(|(_, blast)| blast).collect()
    }

    /// What the action did to the units standing on tiles other than
    /// `fought`, as far as the viewer can tell: those they saw before it and
    /// see after it.
    fn changes(&self, fought: &[Pos]) -> Vec<UnitChange> {
        let mut changes: Vec<UnitChange> = Vec::new();
        let posted = match self.selected {
            Some(selected) => std::slice::from_ref(selected),
            None => self.transitions,
        };
        for unit in posted.iter().flat_map(|posted| &posted.post.units) {
            let Location::Board { position: tile } = unit.location else {
                continue;
            };
            if fought.contains(&tile) || !self.seen(tile) {
                continue;
            }
            // A unit another joins stands where the other's walk ends.
            let stood = self
                .world
                .get_resource::<BoardIndex>()
                .and_then(|index| index.unit_entity(tile).ok().flatten());
            let Some(entity) = stood.or_else(|| self.unit_at(tile)) else {
                continue;
            };
            if !self.known_before(entity)
                || (self.world.get::<Unit>(entity)).is_none_or(|before| before.0 != unit.kind)
            {
                continue;
            }
            let after = GraphicalHp::from(unit.hp);
            let hp = (self.world.get::<GraphicalHp>(entity).copied())
                .and_then(|before| Some((before.visible()?, after.visible()?)))
                .map(|(before, after)| after.get() as i8 - before.get() as i8)
                .filter(|change| *change != 0)
                .map(|change| (change, after));
            // A join pools what the two units carried: nothing was supplied.
            let joined = stood.is_some() && self.moves().any(|(_, _, to, _)| to == tile);
            let gained = |before: Option<u32>, after: u64| {
                before.is_some_and(|before| after > u64::from(before))
            };
            let supplied = !joined
                && (gained(self.world.get(entity).map(Fuel::value), unit.fuel)
                    || gained(self.world.get(entity).map(Ammo::value), unit.ammo));
            if hp.is_none() && !supplied {
                continue;
            }
            let change = UnitChange {
                tile,
                unit: entity,
                hp,
                supplied,
            };
            // A viewer with no seat reads each unit from the first army that
            // shows its HP.
            match changes.iter_mut().find(|known| known.tile == tile) {
                Some(known) if known.hp.is_none() => *known = change,
                Some(_) => {}
                None => changes.push(change),
            }
        }
        changes
    }

    /// Whether the board showed the viewer `unit`, and so its digit, before
    /// the action.
    fn known_before(&self, unit: Entity) -> bool {
        self.world
            .get_resource::<ViewerVisibility>()
            .is_none_or(|viewer| {
                self.world
                    .get::<UnitId>(unit)
                    .is_some_and(|id| viewer.unit_visible(id.0))
            })
    }

    fn seen(&self, tile: Pos) -> bool {
        match self.selected {
            Some(transition) => transition
                .post
                .board
                .get(tile)
                .is_some_and(|tile| tile.visibility == TileVisibility::Visible),
            None => self
                .world
                .get_resource::<ViewerVisibility>()
                .is_none_or(|viewer| viewer.tile_visible(tile)),
        }
    }

    /// The unit standing on `tile` after the action, as the viewer's own
    /// projection reports it, or any projection when the viewer has none.
    fn post_unit_at(&self, tile: Pos) -> Option<&'a ObservedUnit> {
        let on_tile = |unit: &&ObservedUnit| unit.location == Location::Board { position: tile };
        match self.selected {
            Some(transition) => transition.post.units.iter().find(on_tile),
            None => self
                .transitions
                .iter()
                .find_map(|transition| transition.post.units.iter().find(on_tile)),
        }
    }

    fn moves(&self) -> impl Iterator<Item = (ObservedUnitRef, Pos, Pos, &'a [Pos])> + '_ {
        self.events.iter().filter_map(|event| match event {
            ObservedEvent::UnitMoved {
                unit,
                from,
                to,
                path,
            } => Some((*unit, *from, *to, path.as_slice())),
            _ => None,
        })
    }

    /// The unit that stands on `tile` once any walk of this action is over.
    fn unit_at(&self, tile: Pos) -> Option<Entity> {
        let start = self
            .moves()
            .find_map(|(_, from, to, _)| (to == tile).then_some(from))
            .unwrap_or(tile);
        self.world
            .get_resource::<BoardIndex>()?
            .unit_entity(start)
            .ok()
            .flatten()
    }

    /// Where a unit an event names stands once any walk is over.
    fn tile_of(&self, unit: ObservedUnitRef) -> Option<Pos> {
        let id = match unit {
            ObservedUnitRef::Enemy { position } => return Some(position),
            ObservedUnitRef::Friendly { unit } => unit,
        };
        if let Some((_, _, to, _)) = self.moves().find(|(mover, ..)| *mover == unit) {
            return Some(to);
        }
        let posted = self
            .selected
            .into_iter()
            .chain(self.transitions)
            .flat_map(|transition| transition.post.units.iter())
            .find(|posted| posted.reference == unit)
            .and_then(|posted| match posted.location {
                Location::Board { position } => Some(position),
                Location::Cargo { .. } => None,
            });
        posted.or_else(|| {
            let entity = self
                .world
                .get_resource::<StrongIdMap<UnitId>>()?
                .get(&UnitId(id))?;
            Some(
                self.world
                    .get::<awbrn_bevy::MapPosition>(entity)?
                    .position(),
            )
        })
    }

    /// The two units of a live or planned attack, by its own event, the first
    /// to fire first: the defender, when its commander fires first.
    fn engagement(&self) -> Option<(Option<Pos>, Option<Pos>)> {
        self.events.iter().find_map(|event| match event {
            ObservedEvent::CombatEngaged {
                attacker,
                defender,
                counter_first,
            } => {
                let attacker = self.tile_of(*attacker);
                let defender = self.tile_of(*defender);
                Some(if *counter_first {
                    (defender, attacker)
                } else {
                    (attacker, defender)
                })
            }
            _ => None,
        })
    }

    /// A shot whose firer the viewer cannot see. The projection names no
    /// engagement when either unit is out of sight, but still says what the
    /// shot did to the unit the viewer sees, which is hit in place.
    ///
    /// A unit the viewer sees fire is no target: the ammunition its own shot
    /// spends is a fact of the shot too, as at a pipe seam.
    fn unseen_shot(&self) -> Option<(Option<Pos>, Option<Pos>)> {
        let shot = ObservedReason::Declared(Reason::Known(KnownReason::Combat));
        let fired = ObservedReason::Declared(Reason::Known(KnownReason::Attack));
        let firers: Vec<ObservedUnitRef> = self
            .events
            .iter()
            .filter_map(|event| match event {
                ObservedEvent::UnitChanged { unit, reason, .. } if *reason == fired => Some(*unit),
                _ => None,
            })
            .collect();
        self.events.iter().find_map(|event| match event {
            ObservedEvent::UnitChanged { unit, reason, .. }
            | ObservedEvent::UnitRemoved { unit, reason }
                if *reason == shot && !firers.contains(unit) =>
            {
                Some((None, Some(self.tile_of(*unit)?)))
            }
            _ => None,
        })
    }

    fn domain(&self, unit: Entity) -> UnitDomain {
        self.world
            .get::<Unit>(unit)
            .map_or(UnitDomain::Ground, |unit| unit.0.domain())
    }

    /// A shot at a pipe seam the viewer can see: the archive's, or the
    /// engine's, which says the seam was damaged.
    fn seam_strike(&self, hint: Option<StrikeHint>) -> Option<SeamStrike> {
        let (seam, attacker) = match hint {
            Some(hint) if hint.seam => (hint.defender, hint.attacker),
            _ => {
                let seam = self.events.iter().find_map(|event| match event {
                    ObservedEvent::TileChanged {
                        position,
                        reason: ObservedReason::Kind(EventKind::DestructibleDamaged),
                        ..
                    } => Some(*position),
                    _ => None,
                })?;
                (seam, self.actor_tile())
            }
        };
        if !self.seen(seam) {
            return None;
        }
        let broken = self.events.iter().any(|event| {
            matches!(event, ObservedEvent::TileChanged { position, tile, .. }
                if *position == seam && tile.terrain != awvm::ruleset::Terrain::PipeSeam)
        });
        // The firer as a shot at a unit judges it: a hidden unit on a tile in
        // sight is not seen there.
        let attacker = attacker
            .and_then(|tile| self.combatant(tile))
            .filter(|attacker| attacker.seen);
        Some(SeamStrike {
            attacker: attacker.map(|attacker| attacker.tile),
            unit: attacker.and_then(|attacker| attacker.unit),
            seam,
            broken,
        })
    }

    /// Where the unit that acted stands once it has: at the end of its walk,
    /// or where it was spent.
    fn actor_tile(&self) -> Option<Pos> {
        self.moves().map(|(_, _, to, _)| to).next().or_else(|| {
            self.events.iter().find_map(|event| match event {
                ObservedEvent::UnitChanged {
                    unit,
                    reason: ObservedReason::Declared(Reason::Known(KnownReason::Attack)),
                    ..
                } => self.tile_of(*unit),
                _ => None,
            })
        })
    }

    /// What the transitions say of the defender shooting back, or `None`
    /// when they do not say. See [`counter_from_causes`].
    fn observed_counter(&self) -> Option<Counter> {
        counter_from_causes(self.events.iter().filter_map(|event| {
            let (ObservedEvent::UnitChanged { reason, .. }
            | ObservedEvent::UnitRemoved { reason, .. }
            | ObservedEvent::PlayerChanged { reason, .. }) = event
            else {
                return None;
            };
            match reason {
                ObservedReason::Declared(Reason::Known(cause)) => Some(*cause),
                _ => None,
            }
        }))
    }

    /// Whether the rules let the defender shoot back at the attacker, read
    /// off the two units as they stood before the shot.
    fn counter_armed(&self, attacker: Combatant, defender: Combatant) -> bool {
        if !attacker.seen || attacker.tile.distance(defender.tile) != 1 {
            return false;
        }
        let (Some(attacker), Some(defender)) = (attacker.unit, defender.unit) else {
            return false;
        };
        let (Some(Unit(attacker_kind)), Some(Unit(defender_kind))) = (
            self.world.get::<Unit>(attacker),
            self.world.get::<Unit>(defender),
        ) else {
            return false;
        };
        let ammo = self
            .world
            .get::<Ammo>(defender)
            .map_or(u64::from(defender_kind.max_ammo()), |ammo| {
                u64::from(ammo.0)
            });
        awvm::ruleset::profile(*defender_kind).fire_mode == awvm::ruleset::FireMode::Direct
            && awvm::combat::select_weapon(*defender_kind, *attacker_kind, ammo).is_some()
    }

    fn combatant(&self, tile: Pos) -> Option<Combatant> {
        let unit = self.unit_at(tile);
        // Seen as the shot was fired: shown on the board before the action,
        // even when the action takes the viewer's sight of its tile with it,
        // or disclosed on a tile in sight after it, standing there or told
        // gone from it (a walker the counter destroys). A tile in sight is
        // not enough: a submerged Sub or hidden Stealth stands unseen on one.
        let seen = unit.is_some_and(|unit| self.shown_before(tile, unit))
            || (self.seen(tile)
                && (self.post_unit_at(tile).is_some() || self.removal_disclosed(tile)));
        // Gone is destroyed only where the viewer can tell: the tile still in
        // sight, or the unit's removal disclosed to them.
        let loss_seen = self.seen(tile) || self.removal_disclosed(tile);
        let before = unit.and_then(|unit| self.world.get::<GraphicalHp>(unit).copied());
        let after = self
            .post_unit_at(tile)
            .map(|posted| GraphicalHp::from(posted.hp));
        let outcome = match (before, after) {
            (_, None) if seen && loss_seen && unit.is_some() => Outcome::Destroyed,
            (Some(before), Some(after)) if after != before => Outcome::Damaged(after),
            _ => Outcome::Unharmed,
        };
        let left = match outcome {
            Outcome::Destroyed => Some(0),
            _ => after.and_then(GraphicalHp::visible).map(|hp| hp.get()),
        };
        let lost = unit
            .filter(|unit| seen && self.known_before(*unit))
            .and(before)
            .and_then(GraphicalHp::visible)
            .zip(left)
            .map(|(before, left)| before.get().saturating_sub(left));
        Some(Combatant {
            tile,
            unit,
            seen,
            outcome,
            lost,
            domain: unit.map_or(UnitDomain::Ground, |unit| self.domain(unit)),
        })
    }

    /// Whether the board showed the viewer `unit` on `tile` before the
    /// action. A unit that walked there was shown somewhere else, so only the
    /// projection after the action can say whether it is seen on `tile`.
    fn shown_before(&self, tile: Pos, unit: Entity) -> bool {
        let walked = self
            .moves()
            .any(|(_, from, to, _)| to == tile && from != tile);
        if walked {
            return false;
        }
        let Some(viewer) = self.world.get_resource::<ViewerVisibility>() else {
            return true;
        };
        viewer.tile_visible(tile)
            && self
                .world
                .get::<UnitId>(unit)
                .is_some_and(|id| viewer.unit_visible(id.0))
    }

    /// Whether the viewer is told that the unit on `tile` left the board.
    fn removal_disclosed(&self, tile: Pos) -> bool {
        self.events.iter().any(|event| {
            matches!(event, ObservedEvent::UnitRemoved { unit, .. }
                if self.tile_of(*unit) == Some(tile))
        })
    }

    /// The ground a property on `position` takes as it goes to an army, in the
    /// color the viewer has that army in.
    fn taken(&self, position: Pos, tile: &ObservedTile) -> Option<Taken> {
        let ObservedTileOwner::Owned(captor) = &tile.owner else {
            return None;
        };
        let by = display_faction_for_player(
            self.world.get_resource::<PlayerDisplayFactionOverrides>(),
            captor,
            self.world
                .get_resource::<ReplayPlayerRegistry>()?
                .faction_for_player(captor)?,
        );
        let map = self.world.get_resource::<GameMap>()?;
        let drawn = self
            .world
            .get_resource::<BoardIndex>()
            .and_then(|index| index.terrain_entity(position).ok())
            .and_then(|terrain| self.world.get::<TerrainTile>(terrain))
            .map(|terrain| terrain.terrain);
        Some(match drawn {
            Some(GraphicalTerrain::Property(Property::HQ(_))) => {
                let far = |at: u8, length: u8| at.max(length.saturating_sub(1).saturating_sub(at));
                Taken::Board {
                    by,
                    reach: far(position.x, map.width())
                        .saturating_add(far(position.y, map.height())),
                }
            }
            // One that only changes hands, as its army falls, takes none.
            _ => {
                self.unit_at(position)?;
                Taken::Around(by)
            }
        })
    }

    fn captures(&self) -> Vec<CaptureTick> {
        let mut captures: Vec<CaptureTick> = Vec::new();
        for event in &self.events {
            let ObservedEvent::TileChanged {
                position,
                tile,
                reason,
            } = event
            else {
                continue;
            };
            // A seat that cannot see the property is told nothing of its
            // capture.
            if tile.visibility != TileVisibility::Visible {
                continue;
            }
            let after = tile.capture_points.unwrap_or(CaptureProgress::REQUIRED);
            // A property that an elimination passes on can still be in the
            // middle of a capture, which has taken nothing yet.
            let flipped = *reason == ObservedReason::Kind(EventKind::TileOwnerChanged)
                && after == CaptureProgress::REQUIRED;
            let taken = flipped.then(|| self.taken(*position, tile)).flatten();
            let after = if flipped { 0 } else { after };
            if let Some(capture) = captures.iter_mut().find(|c| c.tile == *position) {
                // Taken, it stays taken whatever its points start over at.
                if capture.after > 0 {
                    capture.after = after;
                }
                capture.taken = capture.taken.or(taken);
                continue;
            }
            // A capture starts over for a unit that walked onto the
            // building: what it had taken of another one stays behind.
            let walked_on = self
                .moves()
                .any(|(_, from, to, _)| to == *position && from != *position);
            let before = self
                .unit_at(*position)
                .filter(|_| !walked_on)
                .and_then(|unit| self.world.get::<CaptureProgress>(unit))
                .map_or(CaptureProgress::REQUIRED, |progress| {
                    CaptureProgress::REQUIRED - progress.value()
                });
            captures.push(CaptureTick {
                tile: *position,
                before,
                after,
                taken,
            });
        }
        captures
            .into_iter()
            .filter(|capture| self.seen(capture.tile))
            .filter(|capture| capture.after < capture.before)
            .collect()
    }

    /// Units that came onto the board without walking onto it, owned by the
    /// army whose turn it is: what a factory builds. A unit that only comes
    /// out of fog does so as something walks, so it is not one.
    fn arrivals(&self) -> Vec<Pos> {
        if self.moves().next().is_some() {
            return Vec::new();
        }
        let Some(active) = self
            .selected
            .or(self.transitions.first())
            .map(|transition| &transition.post.turn.active_player)
        else {
            return Vec::new();
        };
        self.events
            .iter()
            .filter_map(|event| match event {
                ObservedEvent::UnitAppeared { unit, position } if unit.owner == *active => {
                    Some(*position)
                }
                _ => None,
            })
            .filter(|tile| self.seen(*tile))
            .collect()
    }

    fn watched_path(&self) -> Vec<Pos> {
        let unloads = self.events.iter().filter_map(|event| {
            super::presentation::unloaded_course(event, self.world).map(|(_, _, path)| path)
        });
        self.moves()
            .map(|(_, _, _, path)| path.to_vec())
            .chain(unloads)
            .flatten()
            .collect()
    }
}

/// The units of a power's army for the camera to frame before their rings
/// play, when none of them is in view: those that a view with one of them at
/// its middle or along an edge takes in, the most it can, nearest the view
/// on a tie. None when one is in view already, as the rings then play where
/// the viewer is looking.
pub(crate) fn army_to_frame(army: &[Pos], world: &World) -> Vec<Pos> {
    let (Some(heading), Some(game_map), Some(viewport)) = (
        crate::features::camera::camera_destination(world),
        world.get_resource::<GameMap>(),
        world.get_resource::<Viewport>(),
    ) else {
        return Vec::new();
    };
    if army.is_empty() || viewport.is_empty() || heading.scale <= 0.0 {
        return Vec::new();
    }
    let center = |tile: Pos| tile_center_world_position(tile, game_map).to_vec2();
    let size = viewport.size / heading.scale;
    // A unit is in view when the whole of its tile is.
    let places: Vec<Vec2> = army.iter().map(|&tile| center(tile)).collect();
    if shows_a_place_whole(&places, &heading, viewport) {
        return Vec::new();
    }
    // The follow's margin is kept clear around the units it frames.
    let window =
        (size - Vec2::splat(2.0 * FOLLOW_MARGIN_TILES * TILE_SIZE + TILE_SIZE)).max(Vec2::ZERO);
    let taken = |window: Rect| -> Vec<Pos> {
        (army.iter().copied())
            .filter(|&tile| window.contains(center(tile)))
            .collect()
    };
    // Two units that fit in a view together may sit too far apart for a view
    // centered on either to take in both, so a view also has a unit on each
    // of its edges and corners.
    let half = window / 2.0;
    let sides = [-1.0, 0.0, 1.0];
    let windows = army.iter().flat_map(|&around| {
        sides.into_iter().flat_map(move |x| {
            sides.into_iter().map(move |y| {
                Rect::from_center_size(center(around) + Vec2::new(x, y) * half, window)
            })
        })
    });
    windows
        .map(taken)
        .max_by(|a, b| {
            let distance = |tiles: &[Pos]| {
                tiles_rect(tiles, game_map)
                    .map_or(f32::INFINITY, |rect| rect.center().distance(heading.center))
            };
            a.len()
                .cmp(&b.len())
                .then_with(|| distance(b).total_cmp(&distance(a)))
        })
        .unwrap_or_default()
}

/// The world rectangle the tiles cover, or `None` for no tiles.
pub(crate) fn tiles_rect(tiles: &[Pos], game_map: &GameMap) -> Option<Rect> {
    let half = Vec2::splat(TILE_SIZE / 2.0);
    tiles
        .iter()
        .map(|tile| {
            let center = tile_center_world_position(*tile, game_map).to_vec2();
            Rect::from_corners(center - half, center + half)
        })
        .reduce(|a, b| a.union(b))
}

/// How long the camera slides to show a step: as much faster as a playing
/// archive plays, never slower than at 2×, and at its fastest it cuts. One
/// stepped by hand slides as at 2×. No slide for a cut, as `ease` false asks.
fn follow_secs(ease: bool, world: &World) -> f32 {
    let speed = paced_speed(world);
    let ease = ease && !speed.is_some_and(super::playback::ReplaySpeed::follow_cuts);
    if !ease {
        return 0.0;
    }
    at_replay_speed_at_most_two(
        world,
        Duration::from_secs_f32(crate::features::camera::PAN_EASE_SECS),
    )
    .as_secs_f32()
}

/// Bring `tiles` into view as a step the board shows, when they are not on
/// screen, sliding there when `ease` and cutting otherwise, never skimmed.
/// The camera has the last word: it may turn the follow down, or stop short
/// at the map's edge (see [`crate::features::camera::FollowReads::ask`]).
#[cfg(test)]
pub(crate) fn follow_tiles(tiles: &[Pos], ease: bool, world: &mut World) {
    let Some(action) = world
        .get_resource::<GameMap>()
        .and_then(|game_map| tiles_rect(tiles, game_map))
    else {
        return;
    };
    let secs = follow_secs(ease, world);
    crate::features::camera::ask_to_follow(world, action, secs);
}

/// Show `tiles` as the viewer asked, as a line picked in the log does: the
/// camera cuts there once the player's hand lets go of it, unless they are
/// on screen by then (see [`crate::features::camera::show_log_line`]).
pub(crate) fn show_log_line(tiles: &[Pos], world: &mut World) {
    if let Some(action) = world
        .get_resource::<GameMap>()
        .and_then(|game_map| tiles_rect(tiles, game_map))
    {
        crate::features::camera::show_log_line(world, action);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::view::ViewTransform;
    use crate::features::camera::{
        SKIM_SETTLE, follow_after_skimming, follow_target, skim_settled,
    };

    /// The page holds a power's ground, and tells a handed turn, by its own numbers.
    #[test]
    fn a_moment_lasts_as_long_as_the_page_says() {
        let front = include_str!("../../../../../web/src/matches/components/moving_front.ts");
        let falls_back = POWER_LEAD.as_secs_f64() / MOMENT.as_secs_f64();
        assert!(front.contains(&format!("{{ at: {falls_back:.2}, front }}")));
        let page = include_str!("../../../../../web/src/matches/screens/MatchActivePage.tsx");
        let lasts = [MOMENT_STILL, MOMENT].map(|length| length.as_millis());
        assert!(page.contains(&format!("isStill ? {} : {}", lasts[0], lasts[1])));
    }

    /// A moment told once a walk is over is read for its full length from
    /// then, though the step that set the walk out was noted before it.
    #[test]
    fn a_moment_told_after_a_walk_keeps_its_hold() {
        let mut world = World::new();
        world.insert_resource(Time::<()>::default());
        world.init_resource::<super::super::playback::StepShown>();

        note_step_shown(&mut world, Duration::ZERO);
        world
            .resource_mut::<Time>()
            .advance_by(Duration::from_millis(700));
        note_step_shown(&mut world, MOMENT_STILL);

        let shown = world.resource::<super::super::playback::StepShown>();
        assert_eq!(
            shown.at.unwrap() + shown.lasts,
            Duration::from_millis(700) + MOMENT_STILL
        );
    }

    /// A beat that waits for the camera tells its moment as it begins, and
    /// the moment holds a playing archive its full length from then, not
    /// from the step that set the camera off.
    #[test]
    fn a_moment_told_as_a_late_beat_begins_holds_from_then() {
        let mut world = World::new();
        world.insert_resource(Time::<()>::default());
        world.init_resource::<super::super::playback::StepShown>();
        // As the action is presented: the moment is noted at once.
        note_moment_shown(&mut world);
        let wait = Duration::from_millis(250);
        world.resource_mut::<Time>().advance_by(wait);

        let beat = world.spawn_empty().id();
        let moment = BoardMoment {
            kind: BoardMomentKind::Power,
            day: 1,
            player_id: 1,
            new_day: false,
            lasts_ms: 600,
        };
        apply_steps(&mut world, beat, vec![BeatStep::Moment(moment)], wait);

        let shown = world.resource::<super::super::playback::StepShown>();
        assert_eq!(shown.at.unwrap() + shown.lasts, wait + MOMENT);
    }

    const ATTACKER: Pos = Pos::new(2, 2);
    const DEFENDER: Pos = Pos::new(3, 2);

    fn combatant(tile: Pos, unit: u32, outcome: Outcome) -> Combatant {
        Combatant {
            tile,
            unit: Some(Entity::from_raw_u32(unit).unwrap()),
            seen: true,
            outcome,
            lost: match outcome {
                Outcome::Unharmed => Some(0),
                Outcome::Damaged(hp) => hp.visible().map(|hp| 10 - hp.get()),
                Outcome::Destroyed => Some(10),
            },
            domain: UnitDomain::Ground,
        }
    }

    fn hp(value: u8) -> GraphicalHp {
        GraphicalHp::from(awbrn_types::ExactHp::new(value))
    }

    fn strike(attacker: Outcome, defender: Outcome) -> BeatFacts {
        BeatFacts {
            strike: Some(Strike {
                attacker: combatant(ATTACKER, 1, attacker),
                defender: combatant(DEFENDER, 2, defender),
                counter: Counter::Allowed(false),
            }),
            ..BeatFacts::default()
        }
    }

    fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    /// The cues as (time, cue) pairs, for reading against the timeline,
    /// without the feel of a hit or the notes on it (see [`flourishes`]).
    fn timeline(script: &BeatScript) -> Vec<(u64, Cue)> {
        timed(script, false)
    }

    /// The nudges and notes alone, as (time, cue) pairs.
    fn flourishes(script: &BeatScript) -> Vec<(u64, Cue)> {
        timed(script, true)
    }

    fn timed(script: &BeatScript, flourish: bool) -> Vec<(u64, Cue)> {
        script
            .cues
            .iter()
            .filter(|cue| {
                let is_flourish = matches!(
                    cue.cue,
                    Cue::Nudge { .. } | Cue::HpChange { .. } | Cue::Supplied { .. }
                );
                is_flourish == flourish
            })
            .map(|cue| (cue.at.as_millis() as u64, cue.cue.clone()))
            .collect()
    }

    fn nudge(unit: u32, at: Pos, throw: (i8, i8), hurt: bool) -> Cue {
        Cue::Nudge {
            unit: Entity::from_raw_u32(unit).unwrap(),
            at,
            throw,
            hurt,
            lasts: NUDGE_LENGTH,
        }
    }

    /// The attacker is thrown toward its target as it fires, and the target
    /// away from it, farther the more it lost. The loss is told as the digit
    /// changes, and none of it makes the beat any longer.
    #[test]
    fn a_shot_throws_both_units_and_says_what_it_took() {
        let script = plan_beat(
            &strike(Outcome::Damaged(hp(80)), Outcome::Damaged(hp(40))),
            false,
        )
        .unwrap();
        let lost = |at, change| Cue::HpChange { at, change };
        assert_eq!(
            flourishes(&script),
            [
                (250, nudge(1, ATTACKER, (2, 0), false)),
                (300, nudge(2, DEFENDER, (2, 0), true)),
                (300, lost(DEFENDER, -6)),
                (570, nudge(2, DEFENDER, (-2, 0), false)),
                (620, nudge(1, ATTACKER, (-1, 0), true)),
                (620, lost(ATTACKER, -2)),
            ]
        );
        assert_eq!(script.ends_at, ms(770));

        let kill = plan_beat(&strike(Outcome::Unharmed, Outcome::Destroyed), false).unwrap();
        assert!(flourishes(&kill).contains(&(300, nudge(2, DEFENDER, (3, 0), true))));
        assert!(flourishes(&kill).contains(&(300, lost(DEFENDER, -10))));
    }

    #[test]
    fn a_unit_is_thrown_the_nearest_of_eight_ways() {
        let from = Pos::new(5, 5);
        for (x, y, way) in [
            (6, 5, (1, 0)),
            (5, 4, (0, 1)),
            (5, 9, (0, -1)),
            (3, 6, (-1, -1)),
            (2, 6, (-1, 0)),
            (5, 5, (0, 0)),
        ] {
            assert_eq!(heading(from, Pos::new(x, y)), way, "{x},{y}");
        }
    }

    /// A hit whose loss the viewer cannot know throws the unit all the same,
    /// and always as far, and a hit that leaves the digit as it was says no
    /// number.
    #[test]
    fn a_loss_the_viewer_cannot_know_is_not_told() {
        for (lost, texels) in [(None, 2), (Some(0), 1)] {
            let mut facts = strike(Outcome::Unharmed, Outcome::Unharmed);
            facts.strike.as_mut().unwrap().defender.lost = lost;
            let script = plan_beat(&facts, false).unwrap();
            assert_eq!(
                flourishes(&script),
                [
                    (250, nudge(1, ATTACKER, (2, 0), false)),
                    (300, nudge(2, DEFENDER, (texels, 0), true)),
                ],
                "{lost:?}"
            );
            let still = plan_beat(&facts, true).unwrap();
            assert_eq!(flourishes(&still), [], "{lost:?}");
        }
    }

    /// The way a unit is thrown would give away where an unseen firer
    /// stands, so it is thrown straight up.
    #[test]
    fn a_hit_from_an_unseen_firer_says_nothing_of_where_it_came_from() {
        let mut facts = strike(Outcome::Unharmed, Outcome::Damaged(hp(70)));
        facts.strike.as_mut().unwrap().attacker.seen = false;
        let script = plan_beat(&facts, false).unwrap();
        assert_eq!(
            flourishes(&script),
            [
                (300, nudge(2, DEFENDER, (0, 1), true)),
                (
                    300,
                    Cue::HpChange {
                        at: DEFENDER,
                        change: -3
                    }
                ),
            ]
        );
    }

    fn change(tile: Pos, unit: u32, by: i8, left: u8) -> UnitChange {
        UnitChange {
            tile,
            unit: Entity::from_raw_u32(unit).unwrap(),
            hp: Some((by, hp(left))),
            supplied: false,
        }
    }

    /// A silo's strike is one fire from its center out. Each unit loses its
    /// HP as the fire reaches it, and the board is free as the last tile
    /// catches, while the fire burns on.
    #[test]
    fn an_area_strike_is_one_fire_from_its_center_out() {
        let center = Pos::new(5, 5);
        let near = Pos::new(5, 6);
        let far = Pos::new(7, 5);
        let facts = BeatFacts {
            blasts: vec![Blast { center, radius: 2 }],
            changes: vec![change(near, 1, -3, 70), change(far, 2, -3, 20)],
            ..BeatFacts::default()
        };
        let script = plan_beat(&facts, false).unwrap();
        let fire = |ring, bursts| Cue::Blast {
            strike: 0,
            center,
            ring,
            bursts,
        };
        let hold = |unit, left| Cue::Hold {
            unit: Entity::from_raw_u32(unit).unwrap(),
            hp: hp(left),
        };
        assert_eq!(
            timeline(&script),
            [
                (0, fire(0, true)),
                (40, fire(1, false)),
                (40, hold(1, 70)),
                (80, fire(2, false)),
                (80, hold(2, 20)),
            ]
        );
        assert_eq!(
            flourishes(&script),
            [
                (
                    40,
                    Cue::HpChange {
                        at: near,
                        change: -3
                    }
                ),
                (
                    80,
                    Cue::HpChange {
                        at: far,
                        change: -3
                    }
                ),
            ]
        );
        assert_eq!((script.commit_at, script.ends_at), (ms(80), ms(80)));

        let quick = script.quickened(2);
        assert_eq!((quick.commit_at, quick.ends_at), (ms(40), ms(40)));

        // With less motion the center is marked, and nothing burns.
        let still = plan_beat(&facts, true).unwrap();
        assert!(!still.holds_board());
        assert_eq!(timeline(&still), [(0, Cue::Mark { at: center })]);
        assert_eq!(flourishes(&still).len(), 2);
    }

    /// A bomb goes up in its own explosion, so its strike adds only the fire.
    #[test]
    fn a_bombs_own_explosion_is_its_strikes_center() {
        let center = Pos::new(5, 5);
        let facts = BeatFacts {
            blasts: vec![Blast { center, radius: 3 }],
            explosions: vec![(center, UnitDomain::Air)],
            ..BeatFacts::default()
        };
        let script = plan_beat(&facts, false).unwrap();
        assert!(
            !timeline(&script)
                .iter()
                .any(|(_, cue)| matches!(cue, Cue::Blast { bursts: true, .. }))
        );
        let marks = plan_beat(&facts, true).unwrap();
        assert_eq!(timeline(&marks), [(0, Cue::Mark { at: center })]);
    }

    /// A power's strikes land one after another once its rings have set out,
    /// and a unit two of them reach is told its whole loss at the later.
    #[test]
    fn a_powers_strikes_follow_its_rings() {
        let (first, second) = (Pos::new(5, 5), Pos::new(7, 5));
        let between = Pos::new(6, 5);
        let facts = BeatFacts {
            power: vec![Pos::new(0, 0), Pos::new(1, 0)],
            blasts: [first, second]
                .map(|center| Blast { center, radius: 2 })
                .to_vec(),
            changes: vec![change(between, 1, -6, 40)],
            ..BeatFacts::default()
        };
        let script = plan_beat(&facts, false).unwrap();
        let caught: Vec<u64> = timeline(&script)
            .into_iter()
            .filter(|(_, cue)| matches!(cue, Cue::Blast { ring: 0, .. }))
            .map(|(at, _)| at)
            .collect();
        assert_eq!(caught, [390, 510]);
        assert_eq!(flourishes(&script)[0].0, 550);
        assert_eq!(script.commit_at, ms(590));
        assert!(script.ends_at <= ms(690));
    }

    /// What a power mends is told as the page's ground falls back from the
    /// army, not under it.
    #[test]
    fn what_a_power_mends_is_told_with_its_first_ring() {
        let facts = BeatFacts {
            power: vec![Pos::new(0, 0)],
            changes: vec![change(Pos::new(0, 0), 1, 2, 80)],
            ..BeatFacts::default()
        };
        let script = plan_beat(&facts, false).unwrap();
        let told = script
            .cues
            .iter()
            .find(|cue| matches!(cue.cue, Cue::HpChange { change: 2, .. }));
        assert_eq!(told.unwrap().at, POWER_LEAD);
    }

    /// A repair, a supply or a join changes the board at once and is only
    /// noted on it, so it never holds the next order up.
    #[test]
    fn a_repair_and_a_supply_are_noted_without_holding_the_board() {
        let supplied = Pos::new(4, 4);
        let facts = BeatFacts {
            changes: vec![
                // A repair brings supplies with it, which goes without saying.
                UnitChange {
                    supplied: true,
                    ..change(ATTACKER, 1, 2, 90)
                },
                UnitChange {
                    hp: None,
                    supplied: true,
                    ..change(supplied, 2, 0, 0)
                },
            ],
            ..BeatFacts::default()
        };
        for reduced_motion in [false, true] {
            let script = plan_beat(&facts, reduced_motion).unwrap();
            assert!(!script.holds_board());
            assert_eq!(
                flourishes(&script),
                [
                    (
                        0,
                        Cue::HpChange {
                            at: ATTACKER,
                            change: 2
                        }
                    ),
                    (0, Cue::Supplied { at: supplied }),
                ]
            );
            assert_eq!(timeline(&script), []);
        }
    }

    #[test]
    fn a_shot_travels_lands_and_commits_as_it_lands() {
        let script =
            plan_beat(&strike(Outcome::Unharmed, Outcome::Damaged(hp(60))), false).unwrap();
        let defender = Entity::from_raw_u32(2).unwrap();
        assert_eq!(
            timeline(&script),
            [
                (
                    0,
                    Cue::Reticle {
                        from: ATTACKER,
                        to: DEFENDER,
                        travel: STRIKE_TRAVEL
                    }
                ),
                (300, Cue::Spark { at: DEFENDER }),
                (
                    300,
                    Cue::Hold {
                        unit: defender,
                        hp: hp(60)
                    }
                ),
            ]
        );
        assert_eq!(script.commit_at, ms(300));
        assert_eq!(script.ends_at, ms(450), "the spark plays out");
    }

    #[test]
    fn a_counter_sets_out_after_the_shot_and_takes_two_thirds_as_long() {
        let script = plan_beat(
            &strike(Outcome::Damaged(hp(80)), Outcome::Damaged(hp(40))),
            false,
        )
        .unwrap();
        let attacker = Entity::from_raw_u32(1).unwrap();
        let counter: Vec<_> = timeline(&script)
            .into_iter()
            .filter(|(at, _)| *at >= 400)
            .collect();
        assert_eq!(
            counter,
            [
                (
                    400,
                    Cue::Reticle {
                        from: DEFENDER,
                        to: ATTACKER,
                        travel: COUNTER_TRAVEL
                    }
                ),
                (620, Cue::Spark { at: ATTACKER }),
                (
                    620,
                    Cue::Hold {
                        unit: attacker,
                        hp: hp(80)
                    }
                ),
            ]
        );
        assert_eq!(
            script.commit_at,
            ms(620),
            "the defender's digit is held from 300 until the counter lands"
        );
        assert_eq!(script.ends_at, ms(770));
    }

    #[test]
    fn a_destroyed_unit_explodes_where_the_shot_lands_and_leaves_at_the_peak() {
        let script =
            plan_beat(&strike(Outcome::Damaged(hp(90)), Outcome::Destroyed), false).unwrap();
        assert!(
            timeline(&script).contains(&(
                300,
                Cue::Explosion {
                    at: DEFENDER,
                    domain: UnitDomain::Ground
                }
            )),
            "{:?}",
            timeline(&script)
        );
        assert!(
            !timeline(&script)
                .iter()
                .any(|(_, cue)| matches!(cue, Cue::Reticle { to, .. } if *to == ATTACKER)),
            "a destroyed defender does not counter"
        );
        assert_eq!(script.commit_at, ms(400));
        assert_eq!(script.ends_at, ms(800), "the land explosion plays 500 ms");
    }

    #[test]
    fn a_counter_that_destroys_the_attacker_commits_at_its_explosions_peak() {
        let script =
            plan_beat(&strike(Outcome::Destroyed, Outcome::Damaged(hp(70))), false).unwrap();
        assert_eq!(script.commit_at, ms(620 + 100));
        assert_eq!(script.ends_at, ms(620 + 500));
    }

    #[test]
    fn a_counter_too_light_to_change_the_digit_is_still_shown() {
        let mut facts = strike(Outcome::Unharmed, Outcome::Damaged(hp(50)));
        facts.strike.as_mut().unwrap().counter = Counter::Allowed(true);
        let script = plan_beat(&facts, false).unwrap();
        assert!(
            timeline(&script).contains(&(
                400,
                Cue::Reticle {
                    from: DEFENDER,
                    to: ATTACKER,
                    travel: COUNTER_TRAVEL
                }
            )),
            "{:?}",
            timeline(&script)
        );
        let attacker = Entity::from_raw_u32(1).unwrap();
        assert!(
            !script
                .cues
                .iter()
                .any(|cue| matches!(cue.cue, Cue::Hold { unit, .. } if unit == attacker)),
            "the attacker's digit stays as it was"
        );
    }

    #[test]
    fn a_counter_fired_first_shows_before_the_shot() {
        let mut facts = strike(Outcome::Damaged(hp(40)), Outcome::Damaged(hp(80)));
        facts.strike.as_mut().unwrap().counter = Counter::First;
        let script = plan_beat(&facts, false).unwrap();
        let reticles: Vec<_> = timeline(&script)
            .into_iter()
            .filter(|(_, cue)| matches!(cue, Cue::Reticle { .. }))
            .collect();
        assert_eq!(
            reticles,
            [
                (
                    0,
                    Cue::Reticle {
                        from: DEFENDER,
                        to: ATTACKER,
                        travel: COUNTER_TRAVEL
                    }
                ),
                (
                    320,
                    Cue::Reticle {
                        from: ATTACKER,
                        to: DEFENDER,
                        travel: STRIKE_TRAVEL
                    }
                ),
            ]
        );
    }

    #[test]
    fn the_causes_say_whether_and_when_the_defender_shot_back() {
        use KnownReason::{Attack, Combat, CombatCounter};
        assert_eq!(counter_from_causes([]), None, "an archive does not say");
        assert_eq!(counter_from_causes([Attack]), None);
        assert_eq!(counter_from_causes([Combat, Combat]), Some(Counter::None));
        assert_eq!(
            counter_from_causes([Combat, CombatCounter, CombatCounter]),
            Some(Counter::After)
        );
        assert_eq!(
            counter_from_causes([CombatCounter, CombatCounter, Combat]),
            Some(Counter::First)
        );
        // The shot hidden by fog, or never fired: either way one strike.
        assert_eq!(
            counter_from_causes([CombatCounter, CombatCounter]),
            Some(Counter::None)
        );
    }

    #[test]
    fn an_attacker_destroyed_by_a_counter_fired_first_plays_as_one_strike() {
        // The engine names the defender, who fired first, as the attacker.
        let mut facts = strike(Outcome::Unharmed, Outcome::Destroyed);
        facts.strike.as_mut().unwrap().counter =
            counter_from_causes([KnownReason::CombatCounter]).unwrap();
        let script = plan_beat(&facts, false).unwrap();
        assert_eq!(
            timeline(&script)
                .into_iter()
                .filter(|(_, cue)| matches!(cue, Cue::Reticle { .. } | Cue::Explosion { .. }))
                .collect::<Vec<_>>(),
            [
                (
                    0,
                    Cue::Reticle {
                        from: ATTACKER,
                        to: DEFENDER,
                        travel: STRIKE_TRAVEL
                    }
                ),
                (
                    300,
                    Cue::Explosion {
                        at: DEFENDER,
                        domain: UnitDomain::Ground
                    }
                ),
            ]
        );
    }

    #[test]
    fn a_counter_whose_shot_fog_hid_still_brings_the_attacker_down() {
        // Only the counter's facts were seen: the shot did no visible
        // damage, and the defender went out of sight.
        let mut facts = strike(Outcome::Destroyed, Outcome::Unharmed);
        let strike = facts.strike.as_mut().unwrap();
        strike.defender.seen = false;
        strike.counter =
            counter_from_causes([KnownReason::CombatCounter, KnownReason::CombatCounter]).unwrap();
        let script = plan_beat(&facts, false).unwrap();
        assert!(
            timeline(&script).contains(&(
                220,
                Cue::Explosion {
                    at: ATTACKER,
                    domain: UnitDomain::Ground
                }
            )),
            "{:?}",
            timeline(&script)
        );
        let marks = plan_beat(&facts, true).unwrap();
        assert_eq!(timeline(&marks), [(0, Cue::Mark { at: ATTACKER })]);
    }

    #[test]
    fn a_counter_from_an_unseen_defender_still_brings_the_attacker_down() {
        let mut facts = strike(Outcome::Destroyed, Outcome::Damaged(hp(50)));
        facts.strike.as_mut().unwrap().defender.seen = false;
        let script = plan_beat(&facts, false).unwrap();
        assert_eq!(
            timeline(&script)[0],
            (
                0,
                Cue::Reticle {
                    from: ATTACKER,
                    to: ATTACKER,
                    travel: COUNTER_TRAVEL
                }
            )
        );
        assert!(timeline(&script).contains(&(
            220,
            Cue::Explosion {
                at: ATTACKER,
                domain: UnitDomain::Ground
            }
        )));
        assert_eq!(
            script.commit_at,
            ms(320),
            "it leaves at the explosion's peak"
        );
        let marks = plan_beat(&facts, true).unwrap();
        assert_eq!(timeline(&marks), [(0, Cue::Mark { at: ATTACKER })]);
    }

    #[test]
    fn a_shot_from_an_unseen_attacker_lands_without_traveling_or_a_counter() {
        let mut facts = strike(Outcome::Damaged(hp(50)), Outcome::Damaged(hp(50)));
        facts.strike.as_mut().unwrap().attacker.seen = false;
        let script = plan_beat(&facts, false).unwrap();
        assert_eq!(
            script.cues[0].cue,
            Cue::Reticle {
                from: DEFENDER,
                to: DEFENDER,
                travel: STRIKE_TRAVEL
            }
        );
        assert_eq!(script.commit_at, ms(300));
    }

    #[test]
    fn a_shot_at_an_unseen_unit_shows_nothing() {
        let mut facts = strike(Outcome::Unharmed, Outcome::Damaged(hp(50)));
        facts.strike.as_mut().unwrap().defender.seen = false;
        assert_eq!(plan_beat(&facts, false), None);
    }

    /// A unit on the plain 6×1 board the fact tests stand on.
    #[derive(Clone, Copy)]
    struct Piece {
        id: u32,
        kind: awbrn_types::Unit,
        seat: &'static str,
        hp: u8,
        tile: Pos,
    }

    const RECORDED: &str = "recorded";

    /// The board before an action, as seat "0" was shown it in fog: the
    /// pieces stand on it, and only `tiles` and the `units` named were in
    /// sight.
    fn board_before(pieces: &[Piece], tiles: &[Pos], units: &[u32]) -> World {
        let dimensions = awbrn_map::Dimensions::new(6, 1);
        let mut world = World::new();
        world.insert_resource(BoardIndex::new(dimensions));
        world.init_resource::<StrongIdMap<UnitId>>();
        let mut viewer = ViewerVisibility::default();
        viewer.reset(true, dimensions);
        for tile in tiles {
            viewer.set_tile_visible(*tile);
        }
        for unit in units {
            viewer.set_unit_visible(awvm::semantic::UnitId::new(*unit));
        }
        world.insert_resource(viewer);
        for piece in pieces {
            world.spawn((
                awbrn_bevy::MapPosition::from(piece.tile),
                Unit(piece.kind),
                UnitId(awvm::semantic::UnitId::new(piece.id)),
                hp(piece.hp),
            ));
        }
        world
    }

    /// What seat "0" is shown after the action: the `pieces` disclosed on the
    /// board, only `tiles` in sight, and `events`.
    fn shown_after(
        pieces: &[Piece],
        tiles: &[Pos],
        events: Vec<ObservedEvent>,
    ) -> ObservedTransition {
        let seat = |id: &str| {
            serde_json::json!({
                "id": id, "team": format!("team-{id}"), "funds": 0, "status": "active",
                "commanders": [{ "id": "nell", "active": true, "power_charge": 0, "power_uses": 0 }],
                "power_state": { "type": "none" }
            })
        };
        let units: Vec<_> = pieces
            .iter()
            .map(|piece| {
                let profile = awvm::ruleset::profile(piece.kind);
                serde_json::json!({
                    "id": piece.id, "kind": piece.kind, "owner": piece.seat, "hp": piece.hp,
                    "fuel": profile.max_fuel, "ammo": profile.max_ammo, "action": "ready",
                    "concealment": "exposed",
                    "location": { "type": "board", "position": [piece.tile.x, piece.tile.y] }
                })
            })
            .collect();
        let state = serde_json::json!({
            "ruleset": { "id": "awbw", "revision": "2026-07-10" },
            "settings": {
                "fog": false, "income_per_property": 1000, "starting_funds": 0,
                "powers": "disabled", "tags": false, "weather": "clear",
                "lab_units": [], "unit_bans": [], "commander_bans": { "lead": [], "backup": [] },
                "capture_limit": null, "day_limit": null, "unit_limit": null
            },
            "board": { "width": 6, "height": 1, "tiles": [vec![serde_json::json!({ "terrain": "plain" }); 6]] },
            "teams": [
                { "id": "team-0", "status": "active" },
                { "id": "team-1", "status": "active" },
                { "id": "team-2", "status": "active" }
            ],
            "players": [seat("0"), seat("1"), seat("2")],
            "turn": { "day": 1, "active_player": "1", "phase": "unit-action", "order": ["0", "1", "2"], "position": 1 },
            "weather": { "kind": "clear", "remaining_turns": 0 },
            "units": units,
            "next_unit_id": null,
            "match": { "status": "active", "draw_offers": [] }
        });
        let state: awvm::semantic::State = serde_json::from_value(state).unwrap();
        let mut post = awvm::semantic::observe(
            &awvm::semantic::AwbwVisibility,
            &state,
            &awvm::semantic::PlayerId::from("0"),
        )
        .unwrap();
        let board = post
            .board
            .iter()
            .map(|(position, tile)| {
                let mut tile = tile.clone();
                tile.visibility = if tiles.contains(&position) {
                    TileVisibility::Visible
                } else {
                    TileVisibility::Fogged
                };
                tile
            })
            .collect();
        post.board = awvm::semantic::ObservedBoard::new(6, 1, board).unwrap();
        ObservedTransition { post, events }
    }

    fn friendly(id: u32) -> ObservedUnitRef {
        ObservedUnitRef::Friendly {
            unit: awvm::semantic::UnitId::new(id),
        }
    }

    fn cues(script: &BeatScript) -> Vec<Cue> {
        script.cues.iter().map(|cue| cue.cue.clone()).collect()
    }

    /// What the viewer is told of units that did not fight: only of those the
    /// board showed them before, and only the change their digits show.
    #[test]
    fn a_change_is_told_only_of_a_unit_the_viewer_was_shown() {
        let piece = |id, seat, hp, x| Piece {
            id,
            kind: awbrn_types::Unit::Tank,
            seat,
            hp,
            tile: Pos::new(x, 0),
        };
        // The viewer's own, repaired; one hit too lightly to show; an enemy
        // in sight, and one that was not, whose loss is not theirs to know.
        let before = [
            piece(1, "0", 55, 0),
            piece(2, "0", 99, 1),
            piece(3, "1", 100, 2),
            piece(4, "1", 100, 3),
        ];
        let after = [
            piece(1, "0", 75, 0),
            piece(2, "0", 92, 1),
            piece(3, "1", 70, 2),
            piece(4, "1", 70, 3),
        ];
        let sight: Vec<Pos> = (0..6).map(|x| Pos::new(x, 0)).collect();
        let world = board_before(&before, &sight, &[1, 2, 3]);
        let shown = shown_after(&after, &sight, Vec::new());
        let facts = gather_facts(std::slice::from_ref(&shown), None, &world);
        let told: Vec<_> = facts
            .changes
            .iter()
            .map(|change| (change.tile.x, change.hp.map(|(by, _)| by)))
            .collect();
        assert_eq!(told, [(0, Some(2)), (2, Some(-3))]);
    }

    /// A fight can disclose an enemy the board had not shown, on a tile in
    /// sight. What it lost would say what it had before.
    #[test]
    fn a_fighters_loss_is_told_only_if_the_viewer_was_shown_it_before() {
        let piece = |id, seat, hp, x| Piece {
            id,
            kind: awbrn_types::Unit::Tank,
            seat,
            hp,
            tile: Pos::new(x, 0),
        };
        let (tank, enemy) = (piece(1, "0", 100, 1), piece(2, "1", 100, 2));
        let both = [tank.tile, enemy.tile];
        let hint = Some(StrikeHint {
            attacker: Some(enemy.tile),
            defender: tank.tile,
            seam: false,
        });
        let transition = shown_after(
            &[Piece { hp: 60, ..tank }, Piece { hp: 70, ..enemy }],
            &both,
            Vec::new(),
        );
        let lost = |shown_before: &[u32]| {
            let world = board_before(&[tank, enemy], &both, shown_before);
            let strike = gather_facts(std::slice::from_ref(&transition), hint, &world)
                .strike
                .unwrap();
            assert_eq!(strike.attacker.outcome, Outcome::Damaged(hp(70)));
            (strike.attacker.lost, strike.defender.lost)
        };
        assert_eq!(lost(&[tank.id, enemy.id]), (Some(3), Some(4)));
        assert_eq!(lost(&[tank.id]), (None, Some(4)));
    }

    /// A strike is public, so its fire is shown where it lands even in fog,
    /// and the units fog hides there are not.
    #[test]
    fn an_area_strike_in_fog_burns_without_giving_a_unit_away() {
        let center = Pos::new(4, 0);
        let hidden = |hp| Piece {
            id: 1,
            kind: awbrn_types::Unit::Tank,
            seat: "1",
            hp,
            tile: center,
        };
        let strike = ObservedEvent::AreaStrikeResolved {
            strike: 0,
            policy: awvm::commander::AreaStrikePolicy::UnitHp,
            center,
            radius: 2,
            damage: 30,
        };
        let world = board_before(&[hidden(100)], &[], &[]);
        let mut shown = shown_after(&[hidden(70)], &[], vec![strike.clone(), strike]);
        shown.post.units.clear();
        let facts = gather_facts(std::slice::from_ref(&shown), None, &world);
        assert_eq!(facts.blasts, [Blast { center, radius: 2 }], "told once");
        assert_eq!(facts.changes, []);
        assert_eq!(facts.tiles(), [center], "the camera goes to it");
    }

    /// A third seat looks on as a Sub it cannot see fires from a tile it
    /// does: the shot lands in place, with no counter and no false kill on
    /// the Sub's tile.
    #[test]
    fn a_shot_from_a_unit_hidden_on_a_tile_in_sight_does_not_give_it_away() {
        let sub = Piece {
            id: 1,
            kind: awbrn_types::Unit::Sub,
            seat: "1",
            hp: 100,
            tile: Pos::new(1, 0),
        };
        let cruiser = Piece {
            id: 2,
            kind: awbrn_types::Unit::Cruiser,
            seat: "2",
            hp: 100,
            tile: Pos::new(2, 0),
        };
        let both = [sub.tile, cruiser.tile];
        let world = board_before(&[sub, cruiser], &both, &[cruiser.id]);
        let transition = shown_after(&[Piece { hp: 60, ..cruiser }], &both, Vec::new());

        let facts = gather_facts(
            std::slice::from_ref(&transition),
            Some(StrikeHint {
                attacker: Some(sub.tile),
                defender: cruiser.tile,
                seam: false,
            }),
            &world,
        );
        let strike = facts.strike.unwrap();
        assert!(!strike.attacker.seen);
        assert_eq!(strike.attacker.outcome, Outcome::Unharmed);
        assert_eq!(strike.defender.outcome, Outcome::Damaged(hp(60)));

        let cues = cues(&plan_beat(&facts, false).unwrap());
        assert_eq!(
            cues[0],
            Cue::Reticle {
                from: cruiser.tile,
                to: cruiser.tile,
                travel: STRIKE_TRAVEL
            }
        );
        assert!(
            cues.iter().all(|cue| !matches!(
                cue,
                Cue::Explosion { .. }
                    | Cue::Reticle {
                        to: Pos { x: 1, .. },
                        ..
                    }
            )),
            "{cues:?}"
        );
    }

    /// An explosion, a capture, a built unit or a power's ring on a tile in
    /// fog is not shown, read off the viewer's own projection or, for a
    /// viewer with none, off every seat's: the cue would give the tile away.
    #[test]
    fn nothing_is_cued_on_a_tile_in_fog() {
        let piece = |id, seat, tile| Piece {
            id,
            kind: awbrn_types::Unit::Tank,
            seat,
            hp: 100,
            tile: Pos::new(tile, 0),
        };
        // Tiles 0 to 2 are in sight, 3 to 5 in fog.
        let sight = [Pos::new(0, 0), Pos::new(1, 0), Pos::new(2, 0)];
        let lost = [piece(3, "2", 1), piece(4, "2", 4)];
        let built = [piece(5, "1", 0), piece(6, "1", 3)];
        let world = board_before(&lost, &sight, &[3, 4]);
        let post = shown_after(&built, &sight, Vec::new()).post;
        let mut events: Vec<ObservedEvent> = lost
            .iter()
            .map(|lost| ObservedEvent::UnitRemoved {
                unit: friendly(lost.id),
                reason: ObservedReason::Declared(Reason::Other(RECORDED.into())),
            })
            .collect();
        for x in [2, 5] {
            let position = Pos::new(x, 0);
            events.push(ObservedEvent::TileChanged {
                position,
                tile: post.board.get(position).unwrap().clone(),
                reason: ObservedReason::Kind(EventKind::TileOwnerChanged),
            });
        }
        for unit in &post.units {
            let Location::Board { position } = unit.location else {
                unreachable!()
            };
            events.push(ObservedEvent::UnitAppeared {
                unit: unit.clone(),
                position,
            });
        }
        events.push(ObservedEvent::PublicEvent {
            kind: PublicEventKind::PowerActivated,
        });
        let shown = ObservedTransition { post, events };
        // Another seat's projection, shown nothing.
        let other = shown_after(&built, &sight, Vec::new());

        for transitions in [vec![shown.clone()], vec![other, shown]] {
            let facts = gather_facts(&transitions, None, &world);
            assert_eq!(facts.explosions, [(Pos::new(1, 0), UnitDomain::Ground)]);
            assert_eq!(
                facts.captures,
                [CaptureTick {
                    tile: Pos::new(2, 0),
                    before: CaptureProgress::REQUIRED,
                    after: 0,
                    taken: None,
                }]
            );
            assert_eq!(facts.arrivals, [Pos::new(0, 0)]);
            assert_eq!(facts.power, [Pos::new(0, 0)]);
        }
    }

    /// What a captured property takes, read off the board and the roster: an HQ
    /// all of the board, a city under the capturing unit the tiles around it,
    /// and a city that only changes hands with its army nothing, each in the
    /// color the viewer has the captor in.
    #[test]
    fn a_capture_takes_ground_by_what_was_captured() {
        let captor = awvm::semantic::PlayerId::from("2");
        let capture = |terrain, unit_on: u8| {
            let tile = Pos::new(1, 0);
            let piece = Piece {
                id: 3,
                kind: awbrn_types::Unit::Infantry,
                seat: "2",
                hp: 100,
                tile: Pos::new(unit_on, 0),
            };
            let mut world = board_before(&[piece], &[tile], &[3]);
            let mut map = GameMap::default();
            map.set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(6, 1),
                GraphicalTerrain::Plain,
            ));
            world.insert_resource(map);
            world.spawn((awbrn_bevy::MapPosition::from(tile), TerrainTile { terrain }));
            let mut registry = ReplayPlayerRegistry::default();
            registry.add_player(captor.clone(), PlayerFaction::BlueMoon, 0);
            world.insert_resource(registry);
            let mut colors = PlayerDisplayFactionOverrides::default();
            colors.set(captor.clone(), Some(PlayerFaction::GreenEarth));
            world.insert_resource(colors);

            let mut shown = shown_after(&[piece], &[tile], Vec::new());
            let mut after = shown.post.board.get(tile).unwrap().clone();
            after.owner = ObservedTileOwner::Owned(captor.clone());
            shown.events.push(ObservedEvent::TileChanged {
                position: tile,
                tile: after,
                reason: ObservedReason::Kind(EventKind::TileOwnerChanged),
            });
            gather_facts(&[shown], None, &world).captures[0].taken
        };
        let by = PlayerFaction::GreenEarth;
        let red = PlayerFaction::OrangeStar;
        let hq = GraphicalTerrain::Property(Property::HQ(red));
        let city = GraphicalTerrain::Property(Property::City(red.into()));
        assert_eq!(capture(hq, 1), Some(Taken::Board { by, reach: 4 }));
        assert_eq!(capture(city, 1), Some(Taken::Around(by)));
        assert_eq!(capture(city, 0), None);
    }

    /// An army that is out leaves a property neutral in the middle of another
    /// army's capture. The capture goes on, so nothing is counted or taken.
    #[test]
    fn a_capture_that_outlives_the_owner_of_the_property_is_not_shown_as_done() {
        let position = Pos::new(1, 0);
        let captor = [Piece {
            id: 3,
            kind: awbrn_types::Unit::Infantry,
            seat: "2",
            hp: 100,
            tile: position,
        }];
        let mut world = board_before(&captor, &[position], &[3]);
        let unit = world
            .query_filtered::<Entity, With<Unit>>()
            .single(&world)
            .unwrap();
        world
            .entity_mut(unit)
            .insert(CaptureProgress::new(15).unwrap());

        let projection = |sight: &[Pos], capture_points| {
            let mut shown = shown_after(&captor, sight, Vec::new());
            let mut tile = shown.post.board.get(position).unwrap().clone();
            tile.capture_points = capture_points;
            shown.events.push(ObservedEvent::TileChanged {
                position,
                tile,
                reason: ObservedReason::Kind(EventKind::TileOwnerChanged),
            });
            shown
        };
        let captor_sees = projection(&[position], Some(5));
        // The army that is out lost sight of the property along with it.
        let eliminated_sees = projection(&[], None);

        for transitions in [
            vec![captor_sees.clone()],
            vec![captor_sees.clone(), eliminated_sees.clone()],
            vec![eliminated_sees, captor_sees],
        ] {
            assert_eq!(gather_facts(&transitions, None, &world).captures, []);
        }
    }

    /// A shot at a pipe seam from a unit hidden on a tile in sight, such as
    /// a submerged Sub, flies from nowhere: the seam alone is shown.
    #[test]
    fn a_seam_shot_from_a_unit_hidden_on_a_tile_in_sight_does_not_give_it_away() {
        let sub = Piece {
            id: 1,
            kind: awbrn_types::Unit::Sub,
            seat: "1",
            hp: 100,
            tile: Pos::new(1, 0),
        };
        let seam = Pos::new(2, 0);
        let sight = [sub.tile, seam];
        let hint = Some(StrikeHint {
            attacker: Some(sub.tile),
            defender: seam,
            seam: true,
        });
        let transition = shown_after(&[], &sight, Vec::new());
        let facts = |units: &[u32]| {
            let world = board_before(&[sub], &sight, units);
            gather_facts(std::slice::from_ref(&transition), hint, &world)
                .seam
                .unwrap()
        };
        assert_eq!(facts(&[sub.id]).attacker, Some(sub.tile));
        let hidden = facts(&[]);
        assert_eq!(hidden.attacker, None);
        assert_eq!(hidden.seam, seam);
    }

    /// The viewer's lone Recon is destroyed, and its sight goes with it: the
    /// shot it watched land is still shown, and so is its explosion. The
    /// Tank that fired is not read as destroyed for going dark.
    #[test]
    fn a_kill_that_takes_the_viewers_sight_with_it_is_still_shown() {
        let recon = Piece {
            id: 1,
            kind: awbrn_types::Unit::Recon,
            seat: "0",
            hp: 20,
            tile: Pos::new(1, 0),
        };
        let tank = Piece {
            id: 2,
            kind: awbrn_types::Unit::Tank,
            seat: "1",
            hp: 100,
            tile: Pos::new(2, 0),
        };
        let both = [recon.tile, tank.tile];
        let hint = Some(StrikeHint {
            attacker: Some(tank.tile),
            defender: recon.tile,
            seam: false,
        });
        let transition = shown_after(
            &[],
            &[],
            vec![ObservedEvent::UnitRemoved {
                unit: friendly(recon.id),
                reason: ObservedReason::Declared(Reason::Other(RECORDED.into())),
            }],
        );

        let world = board_before(&[recon, tank], &both, &[recon.id, tank.id]);
        let facts = gather_facts(std::slice::from_ref(&transition), hint, &world);
        let strike = facts.strike.unwrap();
        assert!(strike.attacker.seen);
        assert_eq!(strike.attacker.outcome, Outcome::Unharmed);
        assert!(strike.defender.seen);
        assert_eq!(strike.defender.outcome, Outcome::Destroyed);
        let cues = cues(&plan_beat(&facts, false).unwrap());
        assert!(
            cues.contains(&Cue::Explosion {
                at: recon.tile,
                domain: UnitDomain::Ground
            }),
            "{cues:?}"
        );

        // Units the viewer was not shown before stay unshown.
        let world = board_before(&[recon, tank], &[], &[]);
        let facts = gather_facts(std::slice::from_ref(&transition), hint, &world);
        assert_eq!(plan_beat(&facts, false), None);
    }

    /// The viewer's Tank walks up, fires, and is destroyed by the counter: it
    /// was seen firing, and is seen go up, though nothing stands on its tile
    /// after.
    #[test]
    fn a_walker_destroyed_by_the_counter_is_shown_going_up() {
        let tank = Piece {
            id: 1,
            kind: awbrn_types::Unit::Tank,
            seat: "0",
            hp: 10,
            tile: Pos::new(1, 0),
        };
        let infantry = Piece {
            id: 2,
            kind: awbrn_types::Unit::Infantry,
            seat: "1",
            hp: 100,
            tile: Pos::new(3, 0),
        };
        let stop = Pos::new(2, 0);
        let all: Vec<Pos> = (0..6).map(|x| Pos::new(x, 0)).collect();
        let world = board_before(&[tank, infantry], &all, &[tank.id, infantry.id]);
        let mut transition = shown_after(
            &[Piece { hp: 70, ..infantry }],
            &all,
            vec![
                ObservedEvent::UnitMoved {
                    unit: friendly(tank.id),
                    from: tank.tile,
                    to: stop,
                    path: vec![tank.tile, stop],
                },
                ObservedEvent::CombatEngaged {
                    attacker: friendly(tank.id),
                    defender: ObservedUnitRef::Enemy {
                        position: infantry.tile,
                    },
                    counter_first: false,
                },
            ],
        );
        transition.events.extend([
            ObservedEvent::UnitChanged {
                unit: ObservedUnitRef::Enemy {
                    position: infantry.tile,
                },
                state: transition.post.units[0].clone(),
                reason: ObservedReason::Declared(Reason::Known(KnownReason::Combat)),
            },
            ObservedEvent::UnitRemoved {
                unit: friendly(tank.id),
                reason: ObservedReason::Declared(Reason::Known(KnownReason::CombatCounter)),
            },
        ]);

        let facts = gather_facts(std::slice::from_ref(&transition), None, &world);
        let strike = facts.strike.unwrap();
        assert!(strike.attacker.seen);
        assert_eq!(strike.attacker.outcome, Outcome::Destroyed);
        assert_eq!(strike.defender.outcome, Outcome::Damaged(hp(70)));
        let cues = cues(&plan_beat(&facts, false).unwrap());
        assert!(
            cues.contains(&Cue::Explosion {
                at: stop,
                domain: UnitDomain::Ground
            }),
            "{cues:?}"
        );
    }

    /// The viewer's Tank walks up to attack an Infantry whose commander fires
    /// first. The engagement names the Tank as the attacker and says the
    /// Infantry fired first, so the Infantry's counter shows first.
    fn counter_fired_first(lethal: bool) -> (BeatFacts, Pos, Pos) {
        let tank = Piece {
            id: 1,
            kind: awbrn_types::Unit::Tank,
            seat: "0",
            hp: 30,
            tile: Pos::new(1, 0),
        };
        let infantry = Piece {
            id: 2,
            kind: awbrn_types::Unit::Infantry,
            seat: "1",
            hp: 100,
            tile: Pos::new(3, 0),
        };
        let stop = Pos::new(2, 0);
        let all: Vec<Pos> = (0..6).map(|x| Pos::new(x, 0)).collect();
        let world = board_before(&[tank, infantry], &all, &[tank.id, infantry.id]);
        let after = if lethal {
            vec![infantry]
        } else {
            vec![
                Piece {
                    hp: 20,
                    tile: stop,
                    ..tank
                },
                Piece { hp: 70, ..infantry },
            ]
        };
        let mut transition = shown_after(
            &after,
            &all,
            vec![
                ObservedEvent::UnitMoved {
                    unit: friendly(tank.id),
                    from: tank.tile,
                    to: stop,
                    path: vec![tank.tile, stop],
                },
                ObservedEvent::CombatEngaged {
                    attacker: friendly(tank.id),
                    defender: ObservedUnitRef::Enemy {
                        position: infantry.tile,
                    },
                    counter_first: true,
                },
            ],
        );
        let counter = ObservedReason::Declared(Reason::Known(KnownReason::CombatCounter));
        if lethal {
            transition.events.push(ObservedEvent::UnitRemoved {
                unit: friendly(tank.id),
                reason: counter,
            });
        } else {
            let tank_after = transition.post.units[0].clone();
            let infantry_after = transition.post.units[1].clone();
            transition.events.extend([
                ObservedEvent::UnitChanged {
                    unit: friendly(tank.id),
                    state: tank_after,
                    reason: counter,
                },
                ObservedEvent::UnitChanged {
                    unit: ObservedUnitRef::Enemy {
                        position: infantry.tile,
                    },
                    state: infantry_after,
                    reason: ObservedReason::Declared(Reason::Known(KnownReason::Combat)),
                },
            ]);
        }
        let facts = gather_facts(std::slice::from_ref(&transition), None, &world);
        (facts, stop, infantry.tile)
    }

    #[test]
    fn a_counter_fired_first_sets_out_before_the_attackers_shot() {
        let (facts, stop, infantry) = counter_fired_first(false);
        let strike = facts.strike.unwrap();
        assert_eq!(strike.counter, Counter::First);
        assert_eq!(strike.attacker.tile, stop, "the Tank attacked");
        assert_eq!(strike.defender.tile, infantry);
        let reticles: Vec<_> = cues(&plan_beat(&facts, false).unwrap())
            .into_iter()
            .filter_map(|cue| match cue {
                Cue::Reticle { from, to, .. } => Some((from, to)),
                _ => None,
            })
            .collect();
        assert_eq!(reticles, [(infantry, stop), (stop, infantry)]);
    }

    #[test]
    fn an_attacker_a_counter_fired_first_destroys_never_fires() {
        let (facts, stop, infantry) = counter_fired_first(true);
        let strike = facts.strike.unwrap();
        // It plays as the Infantry's own strike on the Tank.
        assert_eq!(strike.attacker.tile, infantry);
        assert_eq!(strike.defender.tile, stop);
        assert_eq!(strike.defender.outcome, Outcome::Destroyed);
        assert_eq!(strike.counter, Counter::None);
        let cues = cues(&plan_beat(&facts, false).unwrap());
        let reticles: Vec<_> = cues
            .iter()
            .filter_map(|cue| match cue {
                Cue::Reticle { from, to, .. } => Some((*from, *to)),
                _ => None,
            })
            .collect();
        assert_eq!(reticles, [(infantry, stop)]);
        assert!(
            cues.contains(&Cue::Explosion {
                at: stop,
                domain: UnitDomain::Ground
            }),
            "{cues:?}"
        );
    }

    /// A live shot from a firer out of sight names no engagement, but says
    /// what it did to the viewer's unit, which is hit in place.
    #[test]
    fn a_hit_from_an_unseen_firer_lands_in_place() {
        let infantry = Piece {
            id: 1,
            kind: awbrn_types::Unit::Infantry,
            seat: "0",
            hp: 100,
            tile: Pos::new(1, 0),
        };
        let world = board_before(&[infantry], &[infantry.tile], &[infantry.id]);
        let hit = |reason| {
            let mut transition = shown_after(
                &[Piece { hp: 40, ..infantry }],
                &[infantry.tile],
                Vec::new(),
            );
            transition.events.push(ObservedEvent::UnitChanged {
                unit: friendly(infantry.id),
                state: transition.post.units[0].clone(),
                reason,
            });
            transition
        };

        let transition = hit(ObservedReason::Declared(Reason::Known(KnownReason::Combat)));
        let facts = gather_facts(std::slice::from_ref(&transition), None, &world);
        let strike = facts.strike.unwrap();
        assert!(!strike.attacker.seen);
        assert_eq!(strike.defender.outcome, Outcome::Damaged(hp(40)));
        assert_eq!(
            cues(&plan_beat(&facts, false).unwrap())[..2],
            [
                Cue::Reticle {
                    from: infantry.tile,
                    to: infantry.tile,
                    travel: STRIKE_TRAVEL
                },
                Cue::Spark { at: infantry.tile },
            ]
        );

        // An archive's facts cite the archive, and its shots come with a hint.
        let transition = hit(ObservedReason::Declared(Reason::Other(RECORDED.into())));
        let facts = gather_facts(std::slice::from_ref(&transition), None, &world);
        assert_eq!(facts.strike, None);

        // The viewer's own unit spends ammunition on a shot it fires, at a
        // pipe seam say, and is no target of it.
        let mut transition = hit(ObservedReason::Declared(Reason::Known(KnownReason::Combat)));
        transition.events.push(ObservedEvent::UnitChanged {
            unit: friendly(infantry.id),
            state: transition.post.units[0].clone(),
            reason: ObservedReason::Declared(Reason::Known(KnownReason::Attack)),
        });
        let facts = gather_facts(std::slice::from_ref(&transition), None, &world);
        assert_eq!(facts.strike, None);
    }

    fn captured(taken: Taken) -> CaptureTick {
        CaptureTick {
            tile: DEFENDER,
            before: 10,
            after: 0,
            taken: Some(taken),
        }
    }

    /// When each ring of the ground a script takes is taken, and until when.
    fn ground(script: &BeatScript) -> Vec<(u8, Duration, Duration)> {
        script
            .cues
            .iter()
            .filter_map(|TimedCue { at, cue }| match cue {
                Cue::Take { ring, lasts, .. } => Some((*ring, *at, *at + *lasts)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_completed_capture_takes_the_ground_around_it_as_it_changes_hands() {
        let facts = BeatFacts {
            captures: vec![captured(Taken::Around(PlayerFaction::BlueMoon))],
            ..BeatFacts::default()
        };
        let script = plan_beat(&facts, false).unwrap();
        let counts: Vec<_> = timeline(&script)
            .into_iter()
            .filter_map(|(at, cue)| match cue {
                Cue::Count { value, .. } => Some((at, value)),
                _ => None,
            })
            .collect();
        assert_eq!(counts, [(0, 10), (200, 0)]);
        assert_eq!(script.commit_at, ms(200), "the owner changes with it");
        assert_eq!(
            ground(&script),
            [
                (0, ms(200), ms(500)),
                (1, ms(245), ms(500)),
                (2, ms(290), ms(500)),
                (3, ms(335), ms(500)),
            ],
            "ring by ring, and let go of together"
        );
        assert_eq!(script.ends_at, ms(500), "no longer than the count");
    }

    /// Each tile of a ring flashes white, takes the army's color, and is let
    /// go of when due, or with the board.
    #[test]
    fn taken_ground_is_drawn_on_its_ring_until_it_is_due_or_the_board_is_left() {
        let mut app = App::new();
        let mut game_map = GameMap::default();
        game_map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(5, 5),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        app.insert_resource(game_map)
            .init_resource::<Time>()
            .add_systems(Update, effects::animate_ground);
        let beat = app.world_mut().spawn_empty().id();
        let take = |app: &mut App| {
            let by = PlayerFaction::BlueMoon;
            let (center, ring, lasts) = (Pos::new(2, 2), 1, ms(300));
            let cue = Cue::Take {
                center,
                ring,
                by,
                lasts,
            };
            let now = app.world().resource::<Time>().elapsed();
            spawn_cue(app.world_mut(), Some(beat), cue, Duration::ZERO, now, 1);
        };
        let drawn = |app: &mut App| -> Vec<Color> {
            let mut ground = app
                .world_mut()
                .query_filtered::<&Sprite, With<effects::Ground>>();
            (ground.iter(app.world()))
                .map(|sprite| sprite.color.with_alpha(1.0))
                .collect()
        };

        take(&mut app);
        let accent = Color::srgb_u8(0x70, 0x8c, 0xfe);
        for color in [vec![Color::WHITE; 4], vec![accent; 4], vec![]] {
            app.update();
            assert_eq!(drawn(&mut app), color);
            app.world_mut().resource_mut::<Time>().advance_by(ms(150));
        }

        take(&mut app);
        drop_presentation(app.world_mut());
        assert_eq!(drawn(&mut app), []);
    }

    /// The front of a captured HQ reaches the far corner of the board in the
    /// same time on every map. The rest its army loses is not told beside it.
    #[test]
    fn a_captured_hq_sends_one_front_across_the_board() {
        let lost = CaptureTick {
            tile: ATTACKER,
            before: CaptureProgress::REQUIRED,
            taken: None,
            ..captured(Taken::Around(PlayerFaction::BlueMoon))
        };
        for reach in [8, 60] {
            let by = PlayerFaction::BlueMoon;
            let facts = BeatFacts {
                captures: vec![lost, captured(Taken::Board { by, reach })],
                ..BeatFacts::default()
            };
            let script = plan_beat(&facts, false).unwrap();
            let ground = ground(&script);
            assert_eq!(ground.len(), usize::from(reach) + 1);
            assert_eq!(ground.last().unwrap().1, COUNT_BEFORE + HQ_CROSSING);
            assert_eq!(script.ends_at, COUNT_BEFORE + HQ_CROSSING + HQ_COVER);
            assert!(
                !cues(&script)
                    .iter()
                    .any(|cue| matches!(cue, Cue::Count { at, .. } if *at == ATTACKER))
            );

            // Still, it marks the HQ and crosses nothing.
            let still = plan_beat(&facts, true).unwrap();
            assert!(!still.holds_board());
            assert!(self::ground(&still).len() < 5);
        }
    }

    #[test]
    fn a_built_unit_arrives_with_a_spark_and_is_there_at_once() {
        let facts = BeatFacts {
            arrivals: vec![DEFENDER],
            ..BeatFacts::default()
        };
        let script = plan_beat(&facts, false).unwrap();
        assert_eq!(script.commit_at, Duration::ZERO);
        assert_eq!(script.ends_at, ms(150), "the spark's three frames");
    }

    #[test]
    fn at_four_times_a_beat_plays_in_half_the_time() {
        let facts = strike(Outcome::Damaged(hp(6)), Outcome::Destroyed);
        let script = plan_beat(&facts, false).unwrap();
        let quick = script.clone().quickened(2);
        assert_eq!(quick.commit_at, script.commit_at / 2);
        // Half, or a half frame more where a spark of three frames ends it.
        assert!(quick.ends_at >= script.ends_at / 2);
        assert!(quick.ends_at <= script.ends_at / 2 + EFFECT_FRAME / 2);
        for (fast, slow) in quick.cues.iter().zip(&script.cues) {
            assert_eq!(fast.at, slow.at / 2);
            if let (Cue::Reticle { travel: fast, .. }, Cue::Reticle { travel: slow, .. }) =
                (&fast.cue, &slow.cue)
            {
                assert_eq!(*fast, *slow / 2);
            }
        }
        assert_eq!(script.clone().quickened(1), script);
    }

    /// At 4x a power is over soon after the page's 300 ms, however many units
    /// ring: the rings set out twice as close together and each
    /// plays every other frame of its flipbook, 5 of its 9 frames of 33 ms.
    #[test]
    fn at_four_times_a_power_rings_with_the_page() {
        // The units that ring, when the last ring sets out, and when the
        // last ring is over.
        for (count, last, ends) in [(1, 165, 330), (3, 195, 360), (13, 195, 360)] {
            let power = BeatFacts {
                power: (0..count).map(|x| Pos::new(x, 0)).collect(),
                ..BeatFacts::default()
            };
            let rings = plan_beat(&power, false).unwrap();
            let quick = rings.clone().quickened(2);
            assert_eq!(quick.commit_at, Duration::ZERO, "in force at once");
            assert_eq!(quick.cues.last().unwrap().at, ms(last), "{count}");
            assert_eq!(quick.ends_at, ms(ends), "{count}");
            for (fast, slow) in quick.cues.iter().zip(&rings.cues) {
                assert_eq!(fast.at, slow.at / 2);
            }
        }
    }

    /// An archive playing at 4x plays its beats at twice the pace they are
    /// authored at, and at 2x as authored.
    #[test]
    fn an_archive_at_four_times_plays_its_beats_at_twice_the_pace() {
        use super::super::playback::{ReplayPlayback, ReplaySpeed};

        let tank = Piece {
            id: 1,
            kind: awbrn_types::Unit::Tank,
            seat: "1",
            hp: 100,
            tile: Pos::new(0, 0),
        };
        let power = shown_after(
            &[tank],
            &[tank.tile],
            vec![ObservedEvent::PublicEvent {
                kind: PublicEventKind::PowerActivated,
            }],
        );
        for (speed, pace) in [(ReplaySpeed::Two, 1), (ReplaySpeed::Four, 2)] {
            let mut world = board_before(&[tank], &[tank.tile], &[tank.id]);
            let mut map = GameMap::default();
            map.set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(6, 1),
                awbrn_types::GraphicalTerrain::Plain,
            ));
            world.insert_resource(map);
            world.insert_resource(EffectsEnabled);
            world.init_resource::<ReplayAdvanceLock>();
            world.insert_resource(State::new(crate::core::GameMode::Replay));
            world.insert_resource(ReplayPlayback {
                playing: true,
                speed,
            });
            present_with_beat(
                DeferredTransitions::Complete(vec![power.clone()]),
                &mut world,
            );
            let beat = world.query::<&ActionBeat>().single(&world).unwrap();
            assert_eq!(beat.script.pace, pace, "{speed:?}");
        }
    }

    #[test]
    fn a_power_rings_its_army_unit_by_unit_and_is_over_with_the_page() {
        let few = BeatFacts {
            power: vec![Pos::new(1, 1), Pos::new(2, 1), Pos::new(1, 2)],
            ..BeatFacts::default()
        };
        let script = plan_beat(&few, false).unwrap();
        let starts: Vec<u64> = timeline(&script).iter().map(|(at, _)| *at).collect();
        assert_eq!(starts, vec![330, 360, 390]);
        assert_eq!(script.commit_at, Duration::ZERO, "in force at once");

        let many = BeatFacts {
            power: (0..40).map(|x| Pos::new(x, 0)).collect(),
            ..BeatFacts::default()
        };
        let script = plan_beat(&many, false).unwrap();
        let last = script.cues.last().unwrap().at;
        assert!(last <= POWER_LEAD + POWER_RING_SPREAD, "{last:?}");
        assert!(script.ends_at <= ms(690), "{:?}", script.ends_at);

        assert_eq!(plan_beat(&many, true), None, "less motion rings nothing");
    }

    #[test]
    fn a_playing_archive_slides_no_slower_than_at_two_times_and_cuts_at_four_times() {
        use super::super::playback::{ReplayPlayback, ReplaySpeed};
        let follow_secs = |speed: ReplaySpeed, playing: bool| {
            let mut world = follow_world();
            world.insert_resource(ReplayPlayback { playing, speed });
            follow_tiles(&[Pos::new(0, 0)], true, &mut world);
            asked(&world).expect("a follow asked for").1
        };
        let two = follow_secs(ReplaySpeed::Two, true);
        assert!(two > 0.0);
        assert_eq!(
            follow_secs(ReplaySpeed::One, true),
            two,
            "travel is not reading"
        );
        assert_eq!(follow_secs(ReplaySpeed::Four, true), 0.0, "a cut");
        // Stepped by hand, the archive slides as at 2×, at any speed.
        for speed in [ReplaySpeed::One, ReplaySpeed::Two, ReplaySpeed::Four] {
            assert_eq!(follow_secs(speed, false), two, "{speed:?} by hand");
        }
    }

    /// A step skimmed past is asked for once the presses stop; whether the
    /// camera goes is its own to say.
    #[test]
    fn a_skimmed_step_is_asked_for_once_the_presses_stop() {
        let mut world = follow_world();
        world.insert_resource(State::new(crate::core::GameMode::Game));
        world.insert_resource(Time::<()>::default());
        world
            .resource_mut::<crate::features::camera::FollowAsked>()
            .stepped(Duration::ZERO);
        follow_watched_step(vec![Pos::new(0, 0)], &mut world);
        assert!(
            world
                .resource::<crate::features::camera::FollowAsked>()
                .has_skimmed_step(),
            "skimmed"
        );
        assert_eq!(asked(&world), None);

        world.resource_mut::<Time>().advance_by(SKIM_SETTLE);
        bevy::ecs::system::RunSystemOnce::run_system_once(&mut world, follow_after_skimming)
            .unwrap();
        assert!(
            !world
                .resource::<crate::features::camera::FollowAsked>()
                .has_skimmed_step()
        );
        assert!(asked(&world).is_some());
    }

    /// A step skimmed before the player took the camera is not kept for
    /// their turn: the turn gives the camera back, and the step's follow
    /// would then slide the view away from where they left it.
    #[test]
    fn a_skimmed_step_is_forgotten_once_the_player_takes_the_camera() {
        use crate::features::camera::CameraTaken;
        let mut world = follow_world();
        world.insert_resource(State::new(crate::core::GameMode::Game));
        world.insert_resource(Time::<()>::default());
        let mut taken = CameraTaken::default();
        taken.watch(true);
        world.insert_resource(taken);
        world
            .resource_mut::<crate::features::camera::FollowAsked>()
            .stepped(Duration::ZERO);
        follow_watched_step(vec![Pos::new(0, 0)], &mut world);
        assert!(
            world
                .resource::<crate::features::camera::FollowAsked>()
                .has_skimmed_step(),
            "skimmed"
        );

        // The player drags the board before the presses stop.
        world.resource_mut::<CameraTaken>().take();
        bevy::ecs::system::RunSystemOnce::run_system_once(&mut world, follow_after_skimming)
            .unwrap();
        assert!(
            !world
                .resource::<crate::features::camera::FollowAsked>()
                .has_skimmed_step()
        );

        // Their turn comes, giving the camera back, with its turn change
        // skimmed after the step.
        assert!(world.resource_mut::<CameraTaken>().give_back());
        follow_watched_step(Vec::new(), &mut world);
        world.resource_mut::<Time>().advance_by(SKIM_SETTLE);
        bevy::ecs::system::RunSystemOnce::run_system_once(&mut world, follow_after_skimming)
            .unwrap();
        assert_eq!(asked(&world), None);
    }

    /// A taken camera with nothing skimmed leaves the follow unmarked, frame
    /// after frame.
    #[test]
    fn a_taken_camera_with_nothing_skimmed_leaves_the_follow_unchanged() {
        use crate::features::camera::CameraTaken;
        let mut world = follow_world();
        world.insert_resource(Time::<()>::default());
        let mut taken = CameraTaken::default();
        taken.watch(true);
        taken.take();
        world.insert_resource(taken);
        world.clear_trackers();
        bevy::ecs::system::RunSystemOnce::run_system_once(&mut world, follow_after_skimming)
            .unwrap();
        assert!(!world.is_resource_changed::<crate::features::camera::FollowAsked>());
    }

    /// A live board follows another seat's step at a replay stepped by
    /// hand's pace, the 2× one.
    #[test]
    fn a_live_board_follows_at_the_pace_of_a_replay_stepped_by_hand() {
        let mut world = follow_world();
        world.insert_resource(State::new(crate::core::GameMode::Game));
        follow_tiles(&[Pos::new(0, 0)], true, &mut world);
        assert_eq!(
            asked(&world),
            Some((
                tiles_rect(&[Pos::new(0, 0)], world.resource::<GameMap>())
                    .unwrap()
                    .center(),
                crate::features::camera::PAN_EASE_SECS,
            ))
        );
    }

    /// A beat set out while the camera is still to show its step waits for
    /// it, as long as it takes and no longer, and so do the beats already
    /// playing; one with nothing to wait for sets out at once.
    #[test]
    fn a_beat_sets_out_once_the_camera_has_shown_its_step() {
        let tank = Piece {
            id: 1,
            kind: awbrn_types::Unit::Tank,
            seat: "1",
            hp: 100,
            tile: Pos::new(0, 0),
        };
        let power = shown_after(
            &[tank],
            &[tank.tile],
            vec![ObservedEvent::PublicEvent {
                kind: PublicEventKind::PowerActivated,
            }],
        );
        let started = |follow: Option<(Vec2, f32)>| {
            let mut world = board_before(&[tank], &[tank.tile], &[tank.id]);
            let mut map = GameMap::default();
            map.set(awbrn_map::AwbrnMap::new(
                awbrn_map::Dimensions::new(6, 1),
                awbrn_types::GraphicalTerrain::Plain,
            ));
            world.insert_resource(map);
            world.insert_resource(EffectsEnabled);
            world.init_resource::<ReplayAdvanceLock>();
            world.insert_resource(State::new(crate::core::GameMode::Replay));
            world.insert_resource(Time::<()>::default());
            world.insert_resource(crate::features::camera::FollowAsked::asking(follow));
            present_with_beat(
                DeferredTransitions::Complete(vec![power.clone()]),
                &mut world,
            );
            let beat =
                |world: &mut World| world.query::<&ActionBeat>().single(world).unwrap().started;
            let at_first = beat(&mut world);
            world.resource_mut::<Time>().advance_by(ms(120));
            run_action_beats(&mut world);
            let still = beat(&mut world);
            // The camera lands, or turns the follow down.
            world
                .resource_mut::<crate::features::camera::FollowAsked>()
                .set_step(None);
            world.resource_mut::<Time>().advance_by(ms(16));
            run_action_beats(&mut world);
            (at_first, still, beat(&mut world))
        };
        assert_eq!(
            started(None),
            (
                Some(Duration::ZERO),
                Some(Duration::ZERO),
                Some(Duration::ZERO)
            ),
            "nothing to wait for"
        );
        assert_eq!(
            started(Some((Vec2::new(64.0, 0.0), 0.25))),
            (None, None, Some(ms(136))),
            "set out the frame the camera has shown the step"
        );
    }

    fn asked(world: &World) -> Option<(Vec2, f32)> {
        world
            .resource::<crate::features::camera::FollowAsked>()
            .step()
    }

    /// A board as an archive's, the view at its middle on a 40 tile square map.
    fn follow_world() -> World {
        let mut map = GameMap::default();
        map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(40, 40),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        let mut world = World::new();
        world.insert_resource(map);
        world.insert_resource(Viewport {
            size: Vec2::new(320.0, 320.0),
            scale_factor: 1.0,
        });
        world.insert_resource(ViewTransform {
            center: Vec2::ZERO,
            scale: 2.0,
        });
        world.insert_resource(ReducedMotion(false));
        world.insert_resource(State::new(crate::core::GameMode::Replay));
        world.init_resource::<crate::features::camera::FollowAsked>();
        world
    }

    /// The lengths the board waits on follow the speed only while the
    /// archive plays itself; stepped by hand they are 2×'s. With motion a
    /// moment holds no longer than the page's words at 2× stands.
    #[test]
    fn an_archive_paces_its_marks_and_moments_only_while_it_plays() {
        use super::super::playback::{ReplayPlayback, ReplaySpeed};
        let lengths = |speed: ReplaySpeed, playing: bool| {
            let mut world = follow_world();
            world.insert_resource(ReplayPlayback { playing, speed });
            (mark_length(&world), moment_lengths(&world))
        };
        let ms = Duration::from_millis;
        assert_eq!(
            lengths(ReplaySpeed::One, true),
            (ms(800), (ms(600), ms(1200)))
        );
        assert_eq!(
            lengths(ReplaySpeed::Two, true),
            (ms(400), (ms(600), ms(600)))
        );
        assert_eq!(
            lengths(ReplaySpeed::Four, true),
            (ms(200), (ms(300), ms(300)))
        );
        for speed in [ReplaySpeed::One, ReplaySpeed::Four] {
            assert_eq!(
                lengths(speed, false),
                lengths(ReplaySpeed::Two, true),
                "{speed:?} by hand"
            );
        }
    }

    /// Two units that a view takes in together, but only off center: neither
    /// a view centered on one nor the other holds both, and the camera frames
    /// them both rather than one alone.
    #[test]
    fn a_power_frames_the_units_that_fit_together_off_center() {
        let world = follow_world();
        // The view is 160 world units, ten tiles, a side; inside the follow's
        // margin, five. These two stand four tiles apart, the third alone.
        let pair = [Pos::new(30, 30), Pos::new(34, 30)];
        let army = [pair[0], Pos::new(5, 38), pair[1]];
        let mut framed = army_to_frame(&army, &world);
        framed.sort_by_key(|tile| (tile.x, tile.y));
        assert_eq!(framed, pair);
        let mut framed = army_to_frame(&[pair[0], pair[1], Pos::new(30, 34)], &world);
        framed.sort_by_key(|tile| (tile.x, tile.y));
        assert_eq!(
            framed,
            [Pos::new(30, 30), Pos::new(30, 34), Pos::new(34, 30)],
            "a corner takes in all three"
        );
    }

    #[test]
    fn an_action_with_nothing_to_show_has_no_beat() {
        assert_eq!(plan_beat(&BeatFacts::default(), false), None);
        assert_eq!(plan_beat(&BeatFacts::default(), true), None);
    }

    #[test]
    fn reduced_motion_shows_still_marks_over_the_outcome_without_holding_the_board() {
        let script =
            plan_beat(&strike(Outcome::Damaged(hp(80)), Outcome::Destroyed), true).unwrap();
        assert!(!script.holds_board());
        assert_eq!(script.commit_at, Duration::ZERO);
        assert_eq!(
            timeline(&script),
            [(0, Cue::Mark { at: DEFENDER })],
            "nothing travels, flashes or explodes, and a destroyed unit does not counter"
        );
    }

    #[test]
    fn a_still_capture_count_holds_nothing_at_four_times() {
        let facts = BeatFacts {
            captures: vec![CaptureTick {
                tile: DEFENDER,
                before: 10,
                after: 6,
                taken: None,
            }],
            ..BeatFacts::default()
        };
        let marks = plan_beat(&facts, true).unwrap().quickened(2);
        assert!(
            !marks.holds_board(),
            "a quickened archive holds a still count no more than any other"
        );
    }

    #[test]
    fn a_beat_steps_through_its_cues_then_commits_then_ends() {
        let script = plan_beat(
            &strike(Outcome::Damaged(hp(80)), Outcome::Damaged(hp(40))),
            false,
        )
        .unwrap();
        let start = ms(1000);
        let mut beat = ActionBeat::new(script, start);
        let kinds = |steps: Vec<BeatStep>| -> Vec<&'static str> {
            steps
                .into_iter()
                .map(|step| match step {
                    BeatStep::Cue(Cue::Reticle { .. }, _) => "reticle",
                    BeatStep::Cue(Cue::Spark { .. }, _) => "spark",
                    BeatStep::Cue(Cue::Hold { .. }, _) => "hold",
                    BeatStep::Cue(Cue::Nudge { .. }, _) => "nudge",
                    BeatStep::Cue(Cue::HpChange { .. }, _) => "loss",
                    BeatStep::Cue(..) => "other",
                    BeatStep::Moment(_) => "moment",
                    BeatStep::Commit => "commit",
                    BeatStep::End => "end",
                })
                .collect()
        };
        assert_eq!(kinds(beat.advance_to(start)), ["reticle"]);
        assert_eq!(kinds(beat.advance_to(start + ms(299))), ["nudge"]);
        assert_eq!(
            kinds(beat.advance_to(start + ms(316))),
            ["spark", "nudge", "loss", "hold"]
        );
        assert_eq!(kinds(beat.advance_to(start + ms(400))), ["reticle"]);
        assert_eq!(
            kinds(beat.advance_to(start + ms(620))),
            ["nudge", "spark", "nudge", "loss", "hold", "commit"]
        );
        assert_eq!(kinds(beat.advance_to(start + ms(769))), Vec::<&str>::new());
        assert_eq!(kinds(beat.advance_to(start + ms(770))), ["end"]);
        assert_eq!(kinds(beat.advance_to(start + ms(2000))), Vec::<&str>::new());
    }

    #[test]
    fn a_beat_that_starts_later_plays_nothing_until_then() {
        let script =
            plan_beat(&strike(Outcome::Unharmed, Outcome::Damaged(hp(60))), false).unwrap();
        let mut beat = ActionBeat::new(script, ms(250));
        assert_eq!(beat.advance_to(Duration::ZERO), []);
        assert_eq!(beat.advance_to(ms(249)), []);
        assert!(matches!(
            beat.advance_to(ms(250)).as_slice(),
            [BeatStep::Cue(Cue::Reticle { .. }, late)] if late.is_zero()
        ));
    }

    #[test]
    fn a_cue_due_before_the_frame_that_plays_it_starts_part_way_in() {
        let script =
            plan_beat(&strike(Outcome::Unharmed, Outcome::Damaged(hp(60))), false).unwrap();
        let mut beat = ActionBeat::new(script, Duration::ZERO);
        beat.advance_to(ms(299));
        let steps = beat.advance_to(ms(316));
        assert!(matches!(steps[0], BeatStep::Cue(Cue::Spark { .. }, late) if late == ms(16)));
    }

    #[test]
    fn a_long_frame_plays_every_step_it_passed_in_order() {
        let script = plan_beat(&strike(Outcome::Unharmed, Outcome::Destroyed), false).unwrap();
        let mut beat = ActionBeat::new(script, Duration::ZERO);
        let steps = beat.advance_to(ms(5000));
        assert!(matches!(
            steps.first(),
            Some(BeatStep::Cue(Cue::Reticle { .. }, _))
        ));
        assert_eq!(steps[steps.len() - 2..], [BeatStep::Commit, BeatStep::End]);
    }

    fn rect(min: (f32, f32), max: (f32, f32)) -> Rect {
        Rect::new(min.0, min.1, max.0, max.1)
    }

    #[test]
    fn a_step_soon_after_the_last_waits_for_the_presses_to_stop() {
        assert!(skim_settled(None, ms(1000)), "a first press");
        assert!(
            skim_settled(Some(ms(400)), ms(1000)),
            "a press well after the last"
        );
        assert!(
            !skim_settled(Some(ms(967)), ms(1000)),
            "a held key's repeat"
        );
        assert!(!skim_settled(Some(ms(1000)), ms(1249)));
        assert!(skim_settled(Some(ms(1000)), ms(1250)));
    }

    #[test]
    fn the_camera_stays_put_for_an_action_inside_the_view() {
        let view = rect((0.0, 0.0), (320.0, 240.0));
        assert_eq!(
            follow_target(rect((64.0, 64.0), (128.0, 96.0)), view, 32.0),
            None
        );
    }

    #[test]
    fn the_camera_goes_to_an_action_near_the_edge_or_off_screen() {
        let view = rect((0.0, 0.0), (320.0, 240.0));
        assert_eq!(
            follow_target(rect((300.0, 64.0), (316.0, 80.0)), view, 32.0),
            Some(Vec2::new(308.0, 72.0)),
            "within two tiles of the edge"
        );
        assert_eq!(
            follow_target(rect((640.0, 640.0), (672.0, 656.0)), view, 32.0),
            Some(Vec2::new(656.0, 648.0)),
            "off screen"
        );
    }

    #[test]
    fn an_action_wider_than_the_view_is_centered() {
        let view = rect((0.0, 0.0), (160.0, 160.0));
        assert_eq!(
            follow_target(rect((-200.0, 64.0), (400.0, 80.0)), view, 32.0),
            Some(Vec2::new(100.0, 72.0))
        );
    }
}
