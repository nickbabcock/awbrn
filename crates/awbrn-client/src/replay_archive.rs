use std::collections::BTreeMap;
use std::num::NonZeroU8;

use awbrn_game::{Authority, GameSetup, PlayerSetup, StoredActionEvent};
use awbrn_map::{AwbrnMap, ValidatedMapDocument};
use awbrn_types::{Co, CoExt, PlayerFaction};
use awbw_types::AwbwCoId;
use awvm::semantic::{Observation, ObservedTransition, PlayerId};
use bevy::log;
use serde::Deserialize;

/// One seat, as the server archived it.
///
/// A seat is held by a person or by the server, so `userId` and `aiProfileId`
/// are both optional and the archive can name either one.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AwbrnReplayPlayer {
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub ai_profile_id: Option<String>,
    pub faction_id: u8,
    pub team: Option<NonZeroU8>,
    pub starting_funds: u32,
    pub co_id: u32,
    #[serde(default)]
    pub unit_bans: Vec<awvm::ruleset::UnitKind>,
}

/// The setup a match started from, as the server archived it.
///
/// The fields the archive holds beyond these ones - who made the match, the
/// pool it counted for, the clock it ran on - say how the match was played
/// rather than what board it was played on, so playback does not read them.
/// Nor does it read the match's secret seed, which the server leaves out of
/// the archive: every roll a match made is recorded with the action that
/// made it, and playback reads those.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AwbrnReplaySetup {
    pub match_id: String,
    /// The AWBRN map identifier, which is a string and not an AWBW number.
    pub map_id: String,
    pub revision: u32,
    /// The map itself, so playback needs no map from the catalog.
    pub map: ValidatedMapDocument,
    pub players: Vec<AwbrnReplayPlayer>,
    pub fog_enabled: bool,
    pub starting_funds: u32,
    // Archives from before unit bans have neither list.
    #[serde(default)]
    pub unit_bans: Vec<awvm::ruleset::UnitKind>,
    #[serde(default)]
    pub lab_units: Vec<awvm::ruleset::UnitKind>,
}

#[derive(Debug, Deserialize)]
pub struct AwbrnReplayFile {
    pub version: u32,
    pub setup: AwbrnReplaySetup,
    pub actions: Vec<StoredActionEvent>,
}

impl AwbrnReplayFile {
    pub fn parse(data: &[u8]) -> Result<Self, String> {
        let replay: Self = serde_json::from_slice(data).map_err(|error| {
            log::warn!("Could not parse AWBRN replay JSON: {error}");
            match error.classify() {
                serde_json::error::Category::Data => {
                    "This .json file is not an AWBRN replay.".to_string()
                }
                _ => "This .json file is damaged or incomplete.".to_string(),
            }
        })?;
        if replay.version != 1 {
            return Err(format!(
                "Unsupported AWBRN replay version {}",
                replay.version
            ));
        }
        // Opening the archive is where a game starts from its setup, but
        // that is not until the next frame: an archive no game can start from
        // is turned away now, while whoever asked for it can still be told,
        // and the board already shown stays shown.
        Authority::new(&replay.game_setup()?).map_err(|error| error.to_string())?;
        Ok(replay)
    }

    pub fn game_setup(&self) -> Result<GameSetup, String> {
        let players = self
            .setup
            .players
            .iter()
            .map(|player| {
                let faction = PlayerFaction::from_awbw_id(player.faction_id)
                    .ok_or_else(|| format!("Unknown AWBW faction ID {}", player.faction_id))?;
                let co_id = AwbwCoId::new(player.co_id);
                let co = Co::from_awbw_id(co_id)
                    .ok_or_else(|| format!("Unknown AWBW CO ID {}", player.co_id))?;
                Ok(PlayerSetup {
                    faction,
                    team: player.team,
                    starting_funds: player.starting_funds,
                    co,
                    unit_bans: player.unit_bans.clone(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let armies: Vec<_> = players.iter().map(|player| player.faction).collect();
        Ok(GameSetup {
            // The map carries its own starting units.
            map: AwbrnMap::from_map(&self.setup.map.map().with_seat_armies(&armies)),
            players,
            fog_enabled: self.setup.fog_enabled,
            // Playback draws nothing: each action is read back with the
            // tokens recorded beside it, so any key gives the same match.
            rng_seed: awbrn_game::MatchSeed::from_u64(0),
            unit_bans: self.setup.unit_bans.clone(),
            lab_units: self.setup.lab_units.clone(),
        })
    }
}

pub enum ReplayArchive {
    Awbw(awbw_replay::AwbwReplay),
    /// Boxed: the file holds the map it was played on, so it dwarfs the other
    /// variant.
    Awbrn(Box<AwbrnReplayFile>),
}

impl std::fmt::Debug for ReplayArchive {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReplayArchive").finish_non_exhaustive()
    }
}

impl ReplayArchive {
    /// Read an archive of either kind. The error is in words for whoever
    /// chose the file; what the parser found wrong goes to the log.
    pub fn parse(data: &[u8]) -> Result<Self, String> {
        if data
            .iter()
            .copied()
            .find(|byte| !byte.is_ascii_whitespace())
            == Some(b'{')
        {
            return AwbrnReplayFile::parse(data).map(Box::new).map(Self::Awbrn);
        }
        awbw_replay::ReplayParser::new()
            .parse(data)
            .map(Self::Awbw)
            .map_err(|error| {
                log::warn!("Could not parse AWBW replay archive: {error}");
                if data.starts_with(b"PK") {
                    "This .zip file is damaged or incomplete.".to_string()
                } else {
                    "This file is not a .zip or .json replay.".to_string()
                }
            })
    }

    pub fn len(&self) -> usize {
        match self {
            Self::Awbw(replay) => replay.turns.len(),
            Self::Awbrn(replay) => replay.actions.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn awbw(&self) -> Option<&awbw_replay::AwbwReplay> {
        match self {
            Self::Awbw(replay) => Some(replay),
            Self::Awbrn(_) => None,
        }
    }
}

/// How many actions separate the positions a seek may start from.
///
/// A seek replays at most this many actions, which is what keeps a dragged
/// scrubber inside a frame.
pub const CHECKPOINT_INTERVAL: usize = 64;

pub enum ReplayTimeline {
    Awbw {
        initial: Box<awvm_awbw::RecordedAdapter>,
        current: Box<awvm_awbw::RecordedAdapter>,
        checkpoints: BTreeMap<usize, awvm_awbw::RecordedAdapter>,
    },
    Awbrn {
        setup: GameSetup,
        current: Box<Authority>,
        checkpoints: BTreeMap<usize, Authority>,
    },
}

impl std::fmt::Debug for ReplayTimeline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReplayTimeline").finish_non_exhaustive()
    }
}

impl From<awvm_awbw::RecordedAdapter> for ReplayTimeline {
    fn from(adapter: awvm_awbw::RecordedAdapter) -> Self {
        Self::Awbw {
            initial: Box::new(adapter.clone()),
            current: Box::new(adapter),
            checkpoints: BTreeMap::new(),
        }
    }
}

/// Where an archive stood at one boundary.
///
/// The board is not here. This is what the controls read to label a moment
/// and to find where a turn begins, so a whole archive's worth of it stays
/// smaller than a single board would be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayBoundary {
    pub day: u32,
    /// The player holding the turn here.
    pub active_player: PlayerId,
}

impl ReplayTimeline {
    /// Replay the whole archive once, recording the turn each boundary falls
    /// in.
    ///
    /// The pass runs on a timeline of its own, so the position the viewer is
    /// reading never moves. Days and seats come from the state AWVM reaches
    /// rather than from reading the archived actions, because what counts as
    /// a turn is a rule and the archive does not hold the rules. The turn is
    /// public, so the pass reads it off the state and projects nothing.
    ///
    /// The pass keeps the checkpoints it passes, so a seek anywhere in the
    /// archive replays at most one checkpoint interval.
    pub fn outline(&mut self, archive: &ReplayArchive) -> Result<Vec<ReplayBoundary>, String> {
        let mut scratch = self.rewound()?;
        let mut boundaries = Vec::with_capacity(archive.len() + 1);
        boundaries.push(boundary(scratch.turn()));
        for index in 0..archive.len() {
            scratch.apply(archive, index, false)?;
            boundaries.push(boundary(scratch.turn()));
        }
        match (self, scratch) {
            (
                Self::Awbw { checkpoints, .. },
                Self::Awbw {
                    checkpoints: kept, ..
                },
            ) => *checkpoints = kept,
            (
                Self::Awbrn { checkpoints, .. },
                Self::Awbrn {
                    checkpoints: kept, ..
                },
            ) => *checkpoints = kept,
            _ => unreachable!("a rewound timeline keeps its format"),
        }
        Ok(boundaries)
    }

    fn turn(&self) -> &awvm::semantic::Turn {
        match self {
            Self::Awbw { current, .. } => &current.state().turn,
            Self::Awbrn { current, .. } => &current.state().turn,
        }
    }

    /// A copy of this timeline standing before its first action.
    fn rewound(&self) -> Result<Self, String> {
        match self {
            Self::Awbw { initial, .. } => Ok(Self::Awbw {
                initial: initial.clone(),
                current: initial.clone(),
                checkpoints: BTreeMap::new(),
            }),
            Self::Awbrn { setup, .. } => Ok(Self::Awbrn {
                setup: setup.clone(),
                current: Box::new(Authority::new(setup).map_err(|error| error.to_string())?),
                checkpoints: BTreeMap::new(),
            }),
        }
    }

    /// The authoritative state before the first action of an AWBW archive.
    ///
    /// An AWBRN archive starts from its setup, so it has no stored state.
    pub fn initial_state(&self) -> Option<&awvm::semantic::State> {
        match self {
            Self::Awbw { initial, .. } => Some(initial.state()),
            Self::Awbrn { .. } => None,
        }
    }

    pub fn initial_observations(&self) -> Result<Vec<Observation>, String> {
        match self {
            Self::Awbw { initial, .. } => observe_awbw_state(initial),
            Self::Awbrn { setup, .. } => {
                observe_authority(&Authority::new(setup).map_err(|error| error.to_string())?)
            }
        }
    }

    pub fn advance(
        &mut self,
        archive: &ReplayArchive,
        index: usize,
    ) -> Result<Vec<ObservedTransition>, String> {
        self.apply(archive, index, true)
    }

    /// Apply one action, projecting it for every player only when `observe`
    /// is set. A seek passes through actions nobody is shown, and deriving
    /// what each changed and projecting it is most of what replaying them
    /// costs.
    ///
    /// An error without `observe` can leave the current state half changed.
    fn apply(
        &mut self,
        archive: &ReplayArchive,
        index: usize,
        observe: bool,
    ) -> Result<Vec<ObservedTransition>, String> {
        let completed = index + 1;
        match (self, archive) {
            (
                Self::Awbw {
                    current,
                    checkpoints,
                    ..
                },
                ReplayArchive::Awbw(replay),
            ) => {
                let action = replay
                    .turns
                    .get(index)
                    .ok_or_else(|| format!("Missing AWBW action {index}"))?;
                // A turn that ended without an `End`, as one a clock ran out
                // on, passes as this one's first action is taken, and is
                // shown with it. A turn whose clock ran out before its army
                // acted starts at the same action as the next, so each turn
                // that starts here passes, in order.
                let first = replay.turn_starts.partition_point(|start| *start < index);
                let begins = (first.max(1)..replay.turn_starts.len())
                    .take_while(|turn| replay.turn_starts[*turn] == index)
                    .filter_map(|turn| replay.games.get(turn));
                let observations = if observe {
                    let begun = begins
                        .map(|game| current.begin_turn(game).map_err(|error| error.to_string()))
                        .filter_map(Result::transpose)
                        .collect::<Result<Vec<_>, String>>()?;
                    let transition = current.advance(action).map_err(|error| error.to_string())?;
                    transition
                        .post_state()
                        .players
                        .iter()
                        .map(|player| {
                            let mut observed = transition
                                .observe(player.id())
                                .map_err(|error| error.to_string())?;
                            let mut events = Vec::new();
                            for begun in &begun {
                                events.extend(
                                    begun
                                        .observe(player.id())
                                        .map_err(|error| error.to_string())?
                                        .events,
                                );
                            }
                            events.append(&mut observed.events);
                            observed.events = events;
                            Ok(observed)
                        })
                        .collect::<Result<_, String>>()?
                } else {
                    for game in begins {
                        current
                            .skip_turn_start(game)
                            .map_err(|error| error.to_string())?;
                    }
                    current.skip(action).map_err(|error| error.to_string())?;
                    Vec::new()
                };
                if completed.is_multiple_of(CHECKPOINT_INTERVAL) {
                    checkpoints
                        .entry(completed)
                        .or_insert_with(|| (**current).clone());
                }
                Ok(observations)
            }
            (
                Self::Awbrn {
                    current,
                    checkpoints,
                    ..
                },
                ReplayArchive::Awbrn(replay),
            ) => {
                let event = replay
                    .actions
                    .get(index)
                    .ok_or_else(|| format!("Missing AWBRN action {index}"))?;
                let transition = current
                    .execute_recorded(event.player, &event.command, &event.random)
                    .map_err(|error| format!("Could not replay AWBRN action {index}: {error}"))?;
                let observations = if observe {
                    current
                        .players()
                        .map(|player| {
                            transition
                                .observe(current, &current.player(player))
                                .map_err(|error| error.to_string())
                        })
                        .collect::<Result<_, _>>()?
                } else {
                    Vec::new()
                };
                if completed.is_multiple_of(CHECKPOINT_INTERVAL) {
                    checkpoints
                        .entry(completed)
                        .or_insert_with(|| (**current).clone());
                }
                Ok(observations)
            }
            _ => Err("Replay archive and timeline formats do not match".to_string()),
        }
    }

    /// Stand at `target`, replaying from the nearest checkpoint before it.
    ///
    /// The projections are of the position arrived at, with no events: a
    /// seek shows where it landed rather than how it got there.
    pub fn rebuild(
        &mut self,
        archive: &ReplayArchive,
        target: usize,
    ) -> Result<Vec<ObservedTransition>, String> {
        let start = self.stand_at_checkpoint(target)?;
        for index in start..target {
            if let Err(error) = self.apply(archive, index, false) {
                // The action can be half applied, and the checkpoint is whole.
                self.stand_at_checkpoint(start)?;
                return Err(error);
            }
        }
        let observations = match self {
            Self::Awbw { current, .. } => observe_awbw_state(current)?,
            Self::Awbrn { current, .. } => observe_authority(current)?,
        };
        Ok(observations
            .into_iter()
            .map(|post| ObservedTransition {
                post,
                events: Vec::new(),
            })
            .collect())
    }

    /// Stand at the nearest checkpoint that is not past `target`, and return
    /// how many actions come before it.
    fn stand_at_checkpoint(&mut self, target: usize) -> Result<usize, String> {
        Ok(match self {
            Self::Awbw {
                initial,
                current,
                checkpoints,
            } => {
                let (start, checkpoint) = checkpoints
                    .range(..=target)
                    .next_back()
                    .map(|(index, adapter)| (*index, adapter))
                    .unwrap_or((0, initial));
                **current = checkpoint.clone();
                start
            }
            Self::Awbrn {
                setup,
                current,
                checkpoints,
            } => match checkpoints.range(..=target).next_back() {
                Some((index, authority)) => {
                    **current = authority.clone();
                    *index
                }
                None => {
                    **current = Authority::new(setup).map_err(|error| error.to_string())?;
                    0
                }
            },
        })
    }
}

fn boundary(turn: &awvm::semantic::Turn) -> ReplayBoundary {
    ReplayBoundary {
        day: u32::try_from(turn.day).unwrap_or(u32::MAX),
        active_player: turn.active_player.clone(),
    }
}

fn observe_authority(authority: &Authority) -> Result<Vec<Observation>, String> {
    authority
        .players()
        .map(|player| {
            awvm::semantic::observe(
                &awvm::semantic::AwbwVisibility,
                authority.state(),
                &authority.player(player),
            )
            .map_err(|error| error.to_string())
        })
        .collect()
}

fn observe_awbw_state(adapter: &awvm_awbw::RecordedAdapter) -> Result<Vec<Observation>, String> {
    adapter
        .state()
        .players
        .iter()
        .map(|player| {
            awvm::semantic::observe(
                &awvm::semantic::AwbwVisibility,
                adapter.state(),
                player.id(),
            )
            .map_err(|error| error.to_string())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_map::{AwbrnMapDocument, AwbrnMapMetadata, AwbwMap, AwbwMapData};
    use awbw_replay::{AwbwUnitId, turn_models::Action};
    use serde_json::json;

    /// The archive as the server writes it: a stored AWBRN map document, and
    /// a string map identifier rather than an AWBW number. The map is for two,
    /// as the two seats are: the server starts no match on a map whose other
    /// armies would hold units nobody plays.
    fn replay_json(version: u32) -> Vec<u8> {
        let awbw: AwbwMapData = serde_json::from_slice(
            &std::fs::read(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../../assets/maps/159501.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let map = AwbwMap::try_from(&awbw).unwrap();
        let document = AwbrnMapDocument::from_awbw_map(
            &map,
            AwbrnMapMetadata {
                name: awbw.name.clone(),
                author: awbw.author.clone(),
                player_count: awbw.player_count,
            },
        );
        serde_json::to_vec(&json!({
            "version": version,
            "setup": {
                "matchId": "x9lw2qab0jlf",
                "mapId": "000000000001",
                "revision": 1,
                "map": document,
                "players": [
                    {
                        "userId": "one",
                        "aiProfileId": null,
                        "factionId": 1,
                        "team": null,
                        "startingFunds": 0,
                        "coId": 1
                    },
                    {
                        "userId": null,
                        "aiProfileId": "scout",
                        "factionId": 2,
                        "team": null,
                        "startingFunds": 0,
                        "coId": 2
                    }
                ],
                "fogEnabled": false,
                "startingFunds": 0,
                "creatorUserId": "one",
                "pool": null,
                "season": null,
                "clock": { "initialMs": 604800000, "incrementMs": 172800000, "maxBankMs": 604800000 }
            },
            "actions": []
        }))
        .unwrap()
    }

    #[test]
    fn detects_awbrn_json_and_uses_the_embedded_map() {
        let replay = ReplayArchive::parse(&replay_json(1)).unwrap();
        let ReplayArchive::Awbrn(replay) = replay else {
            panic!("JSON replay should use the AWBRN adapter");
        };
        assert_eq!(replay.setup.match_id, "x9lw2qab0jlf");
        assert_eq!(replay.setup.map_id, "000000000001");
        assert_eq!(replay.actions.len(), 0);
        assert_eq!(replay.game_setup().unwrap().players.len(), 2);
    }

    #[test]
    fn rejects_unknown_awbrn_versions() {
        let error = match ReplayArchive::parse(&replay_json(2)) {
            Ok(_) => panic!("unknown version should fail"),
            Err(error) => error,
        };
        assert!(error.contains("Unsupported AWBRN replay version 2"));
    }

    /// A setup no game can start from is refused as the archive is read,
    /// not on the frame it was to be opened in.
    #[test]
    fn rejects_an_archive_no_game_can_start_from() {
        let mut archive: serde_json::Value = serde_json::from_slice(&replay_json(1)).unwrap();
        archive["setup"]["players"] = json!([]);
        let error = match ReplayArchive::parse(&serde_json::to_vec(&archive).unwrap()) {
            Ok(_) => panic!("an archive with no players should fail"),
            Err(error) => error,
        };
        assert!(error.contains("at least one player"), "{error}");
    }

    /// Whoever chose a file is told what is wrong with it in words, and not
    /// how the parser puts it.
    #[test]
    fn a_file_that_cannot_be_read_is_refused_in_words() {
        let zip = std::fs::read(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../assets/replays/replay_1714174_timeout_2026-08-21.zip"),
        )
        .unwrap();
        let mut garbled = zip.clone();
        garbled[200..260].fill(0);
        let native = replay_json(1);
        for (bytes, words) in [
            (
                b"not an archive".as_slice(),
                "This file is not a .zip or .json replay.",
            ),
            (b"", "This file is not a .zip or .json replay."),
            (
                &zip[..zip.len() / 2],
                "This .zip file is damaged or incomplete.",
            ),
            (&garbled, "This .zip file is damaged or incomplete."),
            (
                &native[..native.len() / 2],
                "This .json file is damaged or incomplete.",
            ),
            (
                br#"{"name": "app"}"#,
                "This .json file is not an AWBRN replay.",
            ),
        ] {
            assert_eq!(ReplayArchive::parse(bytes).err().as_deref(), Some(words));
        }
    }

    /// Land on boundaries through the checkpoints an outline keeps, and check
    /// each against the board reached by stepping every action from the
    /// opening.
    fn assert_seeks_match_stepping(
        archive: &ReplayArchive,
        mut outlined: ReplayTimeline,
        mut stepped: ReplayTimeline,
    ) {
        let outline = outlined.outline(archive).unwrap();
        let kept = match &outlined {
            ReplayTimeline::Awbw { checkpoints, .. } => checkpoints.len(),
            ReplayTimeline::Awbrn { checkpoints, .. } => checkpoints.len(),
        };
        assert_eq!(kept, archive.len() / CHECKPOINT_INTERVAL);
        assert!(kept >= 2, "the archive has to cross two checkpoints");

        let mut expected = stepped.initial_observations().unwrap();
        for (target, outlined_at) in outline.iter().enumerate() {
            if target > 0 {
                expected = stepped
                    .advance(archive, target - 1)
                    .unwrap()
                    .into_iter()
                    .map(|transition| transition.post)
                    .collect();
            }
            assert_eq!(
                *outlined_at,
                boundary(&expected[0].turn),
                "the outline at {target} names the turn a projection does"
            );
            if target > 3 * CHECKPOINT_INTERVAL && target < archive.len() {
                continue;
            }
            let landed: Vec<_> = outlined
                .rebuild(archive, target)
                .unwrap()
                .into_iter()
                .map(|transition| transition.post)
                .collect();
            assert_eq!(landed, expected, "boundary {target}");
        }
    }

    #[test]
    fn an_awbw_seek_from_a_kept_checkpoint_lands_where_stepping_does() {
        let assets = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets");
        let archive =
            ReplayArchive::parse(&std::fs::read(assets.join("replays/1362397.zip")).unwrap())
                .unwrap();
        let map: AwbwMapData =
            serde_json::from_slice(&std::fs::read(assets.join("maps/162795.json")).unwrap())
                .unwrap();
        let adapter = awvm_awbw::RecordedAdapter::new(archive.awbw().unwrap(), &map).unwrap();

        assert_seeks_match_stepping(
            &archive,
            ReplayTimeline::from(adapter.clone()),
            ReplayTimeline::from(adapter),
        );
    }

    /// A seek applies actions in place, so one that fails part of the way
    /// through must not leave its half on the board.
    #[test]
    fn a_seek_that_fails_stands_at_the_checkpoint_it_began_from() {
        let assets = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets");
        let ReplayArchive::Awbw(mut replay) =
            ReplayArchive::parse(&std::fs::read(assets.join("replays/1362397.zip")).unwrap())
                .unwrap()
        else {
            panic!("a zip should use the AWBW adapter");
        };
        let map: AwbwMapData =
            serde_json::from_slice(&std::fs::read(assets.join("maps/162795.json")).unwrap())
                .unwrap();
        // The cargo is put down before its transport is looked for.
        let (broken, transport) = replay
            .turns
            .iter_mut()
            .enumerate()
            .skip(CHECKPOINT_INTERVAL)
            .find_map(|(index, action)| match action {
                Action::Unload { transport_id, .. } => Some((index, transport_id)),
                _ => None,
            })
            .unwrap();
        *transport = AwbwUnitId::new(1);
        let adapter = awvm_awbw::RecordedAdapter::new(&replay, &map).unwrap();
        let archive = ReplayArchive::Awbw(replay);
        let start = broken / CHECKPOINT_INTERVAL * CHECKPOINT_INTERVAL;
        let mut expected = ReplayTimeline::from(adapter.clone());
        expected.rebuild(&archive, start).unwrap();

        let mut timeline = ReplayTimeline::from(adapter);
        timeline.rebuild(&archive, broken).unwrap();
        timeline.rebuild(&archive, broken + 1).unwrap_err();

        let state = |timeline: &ReplayTimeline| match timeline {
            ReplayTimeline::Awbw { current, .. } => current.state().clone(),
            ReplayTimeline::Awbrn { .. } => unreachable!("the timeline is of an AWBW archive"),
        };
        assert!(state(&timeline) == state(&expected));
    }

    #[test]
    fn each_turn_a_clock_ran_out_on_before_its_army_acted_passes() {
        let assets = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets");
        let ReplayArchive::Awbw(mut replay) =
            ReplayArchive::parse(&std::fs::read(assets.join("replays/1403019.zip")).unwrap())
                .unwrap()
        else {
            panic!("a zip should use the AWBW adapter");
        };
        let map_id = replay.games[0].maps_id.as_u32();
        let map: AwbwMapData = serde_json::from_slice(
            &std::fs::read(assets.join(format!("maps/{map_id}.json"))).unwrap(),
        )
        .unwrap();
        // The turns that start at 540 and 559 both ended on the clock. Drop
        // the first one's actions, so its army never acts and both turns
        // start at 540.
        let empty = replay.turn_starts.binary_search(&540).unwrap();
        assert_eq!(replay.turn_starts[empty + 1], 559);
        replay.turns.drain(540..559);
        for start in &mut replay.turn_starts[empty + 1..] {
            *start -= 559 - 540;
        }
        let incoming = awvm_awbw::player_id(awbw_replay::AwbwGamePlayerId::new(
            replay.games[empty + 1].turn,
        ));
        let day = u64::from(replay.games[empty + 1].day);
        let archive = ReplayArchive::Awbw(replay);
        let adapter = awvm_awbw::RecordedAdapter::new(archive.awbw().unwrap(), &map).unwrap();
        let mut timeline = ReplayTimeline::from(adapter.clone());

        timeline.rebuild(&archive, 540).unwrap();
        let shown = timeline.advance(&archive, 540).unwrap();

        for transition in &shown {
            assert_eq!(transition.post.turn.active_player, incoming);
            assert_eq!(transition.post.turn.day, day);
            let passes = transition
                .events
                .iter()
                .filter(|event| {
                    matches!(
                        event,
                        awvm::semantic::ObservedEvent::PublicEvent {
                            kind: awvm::event::PublicEventKind::TurnSelected
                        }
                    )
                })
                .count();
            assert_eq!(
                passes, 2,
                "both turns pass for {:?}",
                transition.post.recipient
            );
        }

        // A seek past the same action takes both turns too.
        let sought = ReplayTimeline::from(adapter)
            .rebuild(&archive, 541)
            .unwrap();
        assert!(
            sought
                .iter()
                .map(|landed| &landed.post)
                .eq(shown.iter().map(|stepped| &stepped.post))
        );
    }

    #[test]
    fn an_awbrn_seek_from_a_kept_checkpoint_lands_where_stepping_does() {
        let archive = std::fs::read(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../assets/replays/awbrn-replay-3zceh5a97b31o.json"),
        )
        .unwrap();
        let ReplayArchive::Awbrn(mut replay) = ReplayArchive::parse(&archive).unwrap() else {
            panic!("JSON replay should use the AWBRN adapter");
        };
        let setup = replay.game_setup().unwrap();
        let mut authority = Authority::new(&setup).unwrap();
        replay.actions = (0..150)
            .map(|turn| {
                let player = awbrn_game::PlayerId(turn % 2);
                let command = awbrn_game::GameCommand::EndTurn;
                authority.execute(player, &command).unwrap();
                StoredActionEvent {
                    player,
                    command,
                    random: authority.last_random_tokens().to_vec(),
                }
            })
            .collect();
        let timeline = || ReplayTimeline::Awbrn {
            setup: setup.clone(),
            current: Box::new(Authority::new(&setup).unwrap()),
            checkpoints: BTreeMap::new(),
        };

        assert_seeks_match_stepping(&ReplayArchive::Awbrn(replay), timeline(), timeline());
    }
}
