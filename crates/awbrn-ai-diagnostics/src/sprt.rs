//! Sequential paired tests for development work.
//!
//! A frozen gate plays a fixed number of games and then compares one mean
//! with one threshold. That design needs many games to find a small gain, and
//! it uses the same number of games for a clear result and for a close one.
//! This module plays paired games until a sequential probability ratio test
//! (SPRT) makes a decision, or until a maximum pair count.
//!
//! One pair is two games on one map with one match seed. The candidate plays
//! the first seat in one game and the second seat in the other game. The pair
//! differential is the candidate points from both games minus one. It is in
//! `[-1, 1]`, and zero means no difference.
//!
//! The command retains its SPRT name. The test uses bounded betting evidence.
//! Each observation is the mean of one complete round of maps. This gives
//! each map the same weight. Bets depend only on previous rounds.
//!
//! Evidence against H0 multiplies `1 + bet * (round_mean - h0)`.
//! Evidence against H1 multiplies `1 + bet * (h1 - round_mean)`.
//! The bets keep each factor positive for every outcome in `[-1, 1]`.
//! Under the corresponding hypothesis the evidence is a nonnegative
//! supermartingale. Ville's inequality bounds the probability that evidence
//! ever exceeds `1 / alpha` or `1 / beta`.
//!
//! The bounds require independent fresh seed samples whose expected round
//! mean satisfies the hypothesis. Repeated tuning on the same seeds does not
//! meet this requirement. Deterministic seed generation alone supplies no
//! probability model.
//!
//! Reference: Waudby-Smith and Ramdas, "Estimating means of bounded random
//! variables by betting", https://arxiv.org/abs/2010.09686.
//!
//! Workers play pairs in parallel. The runner commits results in pair order.
//! The decision is the same for each worker count.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use awbrn_ai::agent::{Agent, AgentTiming, NodeBudget};
use awbrn_ai::baseline::BaselineConfig;
use awbrn_ai::harness::{Limits, play_measured, play_observed_fallible};
use awbrn_ai::planner::PlannerStats;
use awbrn_ai::rng::Rng;
use awbrn_ai_diagnostic_types::{AgentIdentity, AgentSeedProtocol, RunLimits, SeatOrderVariant};
use awvm::semantic::{Match, Observation, Outcome, State};
use awvm::session::Session;
use serde::{Deserialize, Serialize};

use crate::map_registry::{
    MapManifest, MapRegistry, MapRegistryError, MultiplayerMap, RegisteredMap,
};
use crate::plan::{AgentSpec, PlanError};
use crate::source::{SourceProvenance, source_provenance};
use crate::tournament::{
    AgentFactory, CompleteTurnTiming, match_agent_seeds, summarize_complete_turns,
};

/// The current SPRT plan schema.
pub const SPRT_PLAN_SCHEMA_VERSION: u16 = 1;

/// The current SPRT result schema.
pub const SPRT_RESULT_SCHEMA_VERSION: u16 = 3;

/// The minimum number of pairs before the test can make a decision.
///
/// This prevents a decision from a very short run. The evidence thresholds
/// provide the error bounds.
pub const SPRT_MINIMUM_PAIRS: usize = 16;

/// The hypotheses and the error rates of one test.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SprtBounds {
    /// The mean pair differential under the null hypothesis.
    pub h0: f64,
    /// The mean pair differential under the alternative hypothesis.
    pub h1: f64,
    /// The probability to accept `H1` when `H0` is true.
    pub alpha: f64,
    /// The probability to accept `H0` when `H1` is true.
    pub beta: f64,
}

impl SprtBounds {
    /// The default development test: no gain against a gain of 0.05 points.
    pub const DEFAULT: Self = Self {
        h0: 0.0,
        h1: 0.05,
        alpha: 0.05,
        beta: 0.05,
    };

    /// Return the log evidence thresholds against H0 and H1.
    pub fn limits(self) -> (f64, f64) {
        (-self.alpha.ln(), -self.beta.ln())
    }

    fn validate(self) -> Result<(), String> {
        let rate = |value: f64| value > 0.0 && value < 0.5;
        if !(-1.0..1.0).contains(&self.h0) || !(-1.0..1.0).contains(&self.h1) || self.h1 <= self.h0
        {
            return Err("SPRT bounds need -1 <= h0 < h1 < 1".into());
        }
        if !rate(self.alpha) || !rate(self.beta) {
            return Err("SPRT alpha and beta must be in (0, 0.5)".into());
        }
        Ok(())
    }
}

impl Default for SprtBounds {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// One user-authored SPRT run.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SprtPlan {
    pub schema_version: u16,
    pub run_id: String,
    pub candidate: AgentSpec,
    pub baseline: AgentSpec,
    /// A map manifest relative to the plan. Without it, the run uses the
    /// checked-in registry.
    #[serde(default)]
    pub map_manifest: Option<PathBuf>,
    /// The maps in the pool. Pairs use the maps in turn.
    pub maps: Vec<u32>,
    /// Play maps for three or more seats, with no teams. The maps are those of
    /// `assets/maps` with these IDs, not of the registry. The candidate plays
    /// every second seat, and the baseline the others. The second game swaps
    /// them, so an equal candidate has a mean differential of zero, also
    /// with an odd number of seats. A game goes to the side of the winner.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub multiplayer: bool,
    /// Set fog for all maps. Without it, each map uses its registry
    /// value, and a multiplayer map has no fog.
    #[serde(default)]
    pub fog: Option<bool>,
    /// Commander assignments by physical seat. Both games keep these seats.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commanders: Option<[awvm::ruleset::CommanderKind; 2]>,
    pub run_seed: u64,
    /// Assign agent random streams by role or by physical seat.
    #[serde(default, skip_serializing_if = "is_role_seeded")]
    pub agent_seed_protocol: AgentSeedProtocol,
    /// The test stops without a decision after this many pairs.
    pub max_pairs: usize,
    /// Play only these pair indices, in this order. Each index keeps its map
    /// and match seed from the full run. Use it to play some pairs of an
    /// earlier run again. The indices must be distinct. The run plays at
    /// most `max_pairs` of them. It does not stop early, and its decision is
    /// inconclusive, because these pairs are not complete rounds of maps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pair_indices: Option<Vec<usize>>,
    /// Stop when evidence crosses a threshold. False plays every pair.
    #[serde(default = "stop_early_default")]
    pub stop_early: bool,
    pub limits: RunLimits,
    #[serde(default)]
    pub bounds: SprtBounds,
    /// Build each agent again at the start of each of its turns, as the host
    /// does ([`RebuiltEachTurn`]).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rebuild_agent_each_turn: bool,
}

fn stop_early_default() -> bool {
    true
}

fn is_role_seeded(protocol: &AgentSeedProtocol) -> bool {
    *protocol == AgentSeedProtocol::RoleSeeded
}

/// The test state after some pairs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SprtStatistic {
    pub pairs: usize,
    pub mean: f64,
    pub variance: f64,
    /// A descriptive normal interval half width. Coverage is not preserved
    /// after a sequential stop.
    pub ci95_half_width: f64,
    pub rounds: usize,
    pub log_e_h0: f64,
    pub log_e_h1: f64,
}

/// What the test decided.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SprtDecision {
    /// The evidence rejects H0.
    AcceptH1,
    /// The evidence rejects H1.
    AcceptH0,
    /// The test reached the pair limit before a decision.
    Inconclusive,
}

/// Pair statistics and evidence from complete rounds of maps.
#[derive(Clone, Copy, Debug)]
pub struct SprtAccumulator {
    bounds: SprtBounds,
    maps_per_round: usize,
    pairs: usize,
    sum: f64,
    sum_squares: f64,
    round_sum: f64,
    rounds: usize,
    round_total: f64,
    round_squares: f64,
    log_e_h0: f64,
    log_e_h1: f64,
}

impl Default for SprtAccumulator {
    fn default() -> Self {
        Self::new(SprtBounds::DEFAULT, std::num::NonZeroUsize::MIN)
            .expect("the default bounds are valid")
    }
}

impl SprtAccumulator {
    /// Build an accumulator for a fixed set of hypotheses and maps.
    pub fn new(
        bounds: SprtBounds,
        maps_per_round: std::num::NonZeroUsize,
    ) -> Result<Self, SprtError> {
        bounds.validate().map_err(SprtError::Configuration)?;
        Ok(Self {
            bounds,
            maps_per_round: maps_per_round.get(),
            pairs: 0,
            sum: 0.0,
            sum_squares: 0.0,
            round_sum: 0.0,
            rounds: 0,
            round_total: 0.0,
            round_squares: 0.0,
            log_e_h0: 0.0,
            log_e_h1: 0.0,
        })
    }

    /// Add a pair differential in `[-1, 1]`.
    pub fn push(&mut self, differential: f64) -> Result<(), SprtError> {
        if !(-1.0..=1.0).contains(&differential) {
            return Err(SprtError::Configuration(
                "pair differential must be in [-1, 1]".into(),
            ));
        }
        self.pairs += 1;
        self.sum += differential;
        self.sum_squares += differential * differential;
        self.round_sum += differential;
        if !self.pairs.is_multiple_of(self.maps_per_round) {
            return Ok(());
        }
        let outcome = self.round_sum / self.maps_per_round as f64;
        self.round_sum = 0.0;
        let n = self.rounds as f64;
        let mean = if self.rounds == 0 {
            (self.bounds.h0 + self.bounds.h1) / 2.0
        } else {
            self.round_total / n
        };
        let variance = if self.rounds < 2 {
            1.0
        } else {
            ((self.round_squares - n * mean * mean) / (n - 1.0)).max(0.0)
        };
        // Estimate a useful bet from previous rounds. The cap keeps each
        // factor at least 0.5 for all possible round outcomes.
        let bet = |edge: f64, bound: f64| {
            (edge.max(0.0) / (variance + edge * edge).max(0.01)).min(0.5 / (1.0 + bound.abs()))
        };
        let up = bet(mean - self.bounds.h0, self.bounds.h0);
        let down = bet(self.bounds.h1 - mean, self.bounds.h1);
        self.log_e_h0 += (up * (outcome - self.bounds.h0)).ln_1p();
        self.log_e_h1 += (down * (self.bounds.h1 - outcome)).ln_1p();
        self.rounds += 1;
        self.round_total += outcome;
        self.round_squares += outcome * outcome;
        Ok(())
    }

    /// Return pair statistics and the current log evidence.
    pub fn statistic(&self) -> SprtStatistic {
        if self.pairs == 0 {
            return SprtStatistic::default();
        }
        let n = self.pairs as f64;
        let mean = self.sum / n;
        let variance = if self.pairs > 1 {
            ((self.sum_squares - n * mean * mean) / (n - 1.0)).max(0.0)
        } else {
            0.0
        };
        SprtStatistic {
            pairs: self.pairs,
            mean,
            variance,
            ci95_half_width: 1.96 * (variance / n).sqrt(),
            rounds: self.rounds,
            log_e_h0: self.log_e_h0,
            log_e_h1: self.log_e_h1,
        }
    }

    /// Return a decision only at the end of a complete round of maps.
    pub fn decision(&self) -> Option<SprtDecision> {
        if self.pairs < SPRT_MINIMUM_PAIRS || !self.pairs.is_multiple_of(self.maps_per_round) {
            return None;
        }
        let (against_h0, against_h1) = self.bounds.limits();
        if self.log_e_h0 >= against_h0 {
            Some(SprtDecision::AcceptH1)
        } else if self.log_e_h1 >= against_h1 {
            Some(SprtDecision::AcceptH0)
        } else {
            None
        }
    }
}

/// One played game of a pair.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SprtGame {
    pub seat_order: SeatOrderVariant,
    /// Candidate points: one for a win, half for a draw, zero for a loss.
    pub candidate_points: f64,
    pub outcome: String,
    /// The ruleset reason. Older results can omit this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_reason: Option<String>,
    pub days: u32,
    pub commands: u64,
    pub candidate_invalid_commands: u64,
    pub baseline_invalid_commands: u64,
    /// Candidate planner counters for this game.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_planner_stats: Option<PlannerStats>,
    /// Baseline planner counters for this game.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_planner_stats: Option<PlannerStats>,
}

/// One played pair.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SprtPair {
    pub pair_index: usize,
    pub map_id: u32,
    pub match_seed: u64,
    pub games: [SprtGame; 2],
    pub differential: f64,
    pub statistic_after: SprtStatistic,
}

/// The mean differential on one map.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SprtMapSummary {
    pub pairs: usize,
    pub mean: f64,
}

/// The result of one SPRT run.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SprtResult {
    /// The agent random stream assignment used by this run.
    #[serde(default, skip_serializing_if = "is_role_seeded")]
    pub agent_seed_protocol: AgentSeedProtocol,
    pub schema_version: u16,
    pub run_id: String,
    pub plan: SprtPlan,
    /// The source state recorded by the plan runner. Older results and
    /// direct library runs can omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SourceProvenance>,
    pub map_fingerprints: BTreeMap<u32, String>,
    pub candidate: AgentIdentity,
    pub baseline: AgentIdentity,
    pub bounds: SprtBounds,
    pub method: String,
    pub log_e_h0_threshold: f64,
    pub log_e_h1_threshold: f64,
    pub decision: SprtDecision,
    pub statistic: SprtStatistic,
    pub maps: BTreeMap<u32, SprtMapSummary>,
    pub candidate_complete_turn_timing: CompleteTurnTiming,
    pub baseline_complete_turn_timing: CompleteTurnTiming,
    pub candidate_invalid_commands: u64,
    pub baseline_invalid_commands: u64,
    pub jobs: usize,
    pub wall_clock_nanos: u64,
    pub pairs: Vec<SprtPair>,
}

impl SprtResult {
    /// The planner counters of the candidate and of the baseline over all
    /// games. The work of a turn shows whether both had the same limit.
    pub fn planner_stats(&self) -> (Option<PlannerStats>, Option<PlannerStats>) {
        let total = |stats: fn(&SprtGame) -> &Option<PlannerStats>| {
            self.pairs
                .iter()
                .flat_map(|pair| &pair.games)
                .fold(None, |total, game| {
                    sum(total, stats(game).clone(), |total, stats| total.add(&stats))
                })
        };
        (
            total(|game| &game.candidate_planner_stats),
            total(|game| &game.baseline_planner_stats),
        )
    }
}

/// Errors from an SPRT run.
#[derive(Debug, thiserror::Error)]
pub enum SprtError {
    #[error("plan error: {0}")]
    Plan(#[from] PlanError),
    #[error("map registry error: {0}")]
    Map(#[from] crate::map_registry::MapRegistryError),
    #[error("match execution error: {0}")]
    Execute(#[from] awvm::transition::ExecuteError),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("configuration error: {0}")]
    Configuration(String),
}

/// Read an SPRT plan.
pub fn read_sprt_plan(path: impl AsRef<Path>) -> Result<SprtPlan, SprtError> {
    let plan: SprtPlan = serde_json::from_slice(&fs::read(path)?)?;
    if plan.schema_version != SPRT_PLAN_SCHEMA_VERSION {
        return Err(SprtError::Configuration(format!(
            "SPRT plan schema {} is not supported; expected {SPRT_PLAN_SCHEMA_VERSION}",
            plan.schema_version
        )));
    }
    Ok(plan)
}

/// Run an SPRT plan and write `sprt-result.json` to `output`.
pub fn run_sprt_plan(
    plan_path: impl AsRef<Path>,
    output: impl AsRef<Path>,
    jobs: usize,
    trace: Option<&Path>,
    progress: impl FnMut(&SprtPair, &SprtStatistic),
) -> Result<SprtResult, SprtError> {
    let plan_path = plan_path.as_ref();
    let plan = read_sprt_plan(plan_path)?;
    let registry = plan_registry(&plan, plan_path)?;
    let candidate = plan.candidate.materialize()?;
    let baseline = plan.baseline.materialize()?;
    let source = source_provenance(plan_path)?;
    let mut result = run_sprt(
        &plan,
        &registry,
        &*candidate,
        &*baseline,
        jobs,
        trace,
        progress,
    )?;
    result.source = Some(source);
    let output = output.as_ref();
    fs::create_dir_all(output)?;
    fs::write(
        output.join("sprt-result.json"),
        serde_json::to_vec_pretty(&result)?,
    )?;
    Ok(result)
}

/// Load the maps of a plan. A map manifest is relative to the plan.
pub(crate) fn plan_registry(plan: &SprtPlan, plan_path: &Path) -> Result<MapRegistry, SprtError> {
    Ok(match &plan.map_manifest {
        Some(manifest) => {
            let path = plan_path
                .parent()
                .map_or_else(|| manifest.clone(), |parent| parent.join(manifest));
            MapRegistry::load(&MapManifest::read(path)?)?
        }
        None => MapRegistry::load_checked_in()?,
    })
}

/// Run an SPRT with `jobs` workers. With `trace`, each game writes a trace
/// file in that folder (see `src/sprt_trace.rs`).
pub fn run_sprt(
    plan: &SprtPlan,
    registry: &MapRegistry,
    candidate: &dyn AgentFactory,
    baseline: &dyn AgentFactory,
    jobs: usize,
    trace: Option<&Path>,
    mut progress: impl FnMut(&SprtPair, &SprtStatistic),
) -> Result<SprtResult, SprtError> {
    plan.bounds.validate().map_err(SprtError::Configuration)?;
    if plan.limits.day_limit == 0 || plan.limits.refusal_limit == 0 {
        return Err(SprtError::Configuration(
            "SPRT day and refusal limits must be positive".into(),
        ));
    }
    if plan.maps.is_empty()
        || plan.max_pairs == 0
        || plan.pair_indices.as_ref().is_some_and(Vec::is_empty)
    {
        return Err(SprtError::Configuration(
            "an SPRT plan needs at least one map and one pair".into(),
        ));
    }
    if let Some(indices) = &plan.pair_indices
        && indices
            .iter()
            .collect::<std::collections::BTreeSet<_>>()
            .len()
            != indices.len()
    {
        return Err(SprtError::Configuration(
            "SPRT pair indices must be distinct".into(),
        ));
    }
    if plan
        .maps
        .iter()
        .collect::<std::collections::BTreeSet<_>>()
        .len()
        != plan.maps.len()
    {
        return Err(SprtError::Configuration(
            "SPRT maps must be distinct".into(),
        ));
    }
    if plan.multiplayer
        && (plan.commanders.is_some()
            || plan.map_manifest.is_some()
            || plan.agent_seed_protocol != AgentSeedProtocol::SeatSeeded)
    {
        return Err(SprtError::Configuration(
            "a multiplayer SPRT plan needs seat-seeded agents and takes no commanders and no map manifest"
                .into(),
        ));
    }
    let maps = plan
        .maps
        .iter()
        .map(|id| {
            if plan.multiplayer {
                return Ok(SprtMap::Multiplayer(MultiplayerMap::load_checked_in(*id)?));
            }
            registry
                .get(*id)
                .map(SprtMap::TwoSeats)
                .ok_or_else(|| SprtError::Configuration(format!("map {id} is not loaded")))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let limits = Limits {
        nodes: NodeBudget::new(plan.limits.node_budget)
            .ok_or_else(|| SprtError::Configuration("node budget must be nonzero".into()))?,
        days: plan.limits.day_limit,
        refusals: plan.limits.refusal_limit,
    };
    let started = Instant::now();
    let selected = plan.pair_indices.as_deref();
    let count = selected.map_or(plan.max_pairs, |indices| indices.len().min(plan.max_pairs));
    let play = |task: usize| {
        let pair_index = selected.map_or(task, |indices| indices[task]);
        play_pair(
            plan,
            &maps[pair_index % maps.len()],
            pair_index,
            candidate,
            baseline,
            limits,
            trace,
        )
    };

    let jobs = jobs.max(1);
    let mut accumulator = SprtAccumulator::new(
        plan.bounds,
        std::num::NonZeroUsize::new(maps.len()).expect("maps are nonempty"),
    )?;
    let mut pairs = Vec::new();
    let mut candidate_turns = Vec::new();
    let mut baseline_turns = Vec::new();
    let mut decision = None;
    let mut commit = |output: PairOutput| -> Result<bool, SprtError> {
        let PairOutput {
            mut pair,
            candidate_turn_nanos,
            baseline_turn_nanos,
        } = output;
        accumulator.push(pair.differential)?;
        let statistic = accumulator.statistic();
        pair.statistic_after = statistic;
        progress(&pair, &statistic);
        pairs.push(pair);
        candidate_turns.extend(candidate_turn_nanos);
        baseline_turns.extend(baseline_turn_nanos);
        if accumulator.pairs.is_multiple_of(accumulator.maps_per_round) {
            decision = accumulator.decision();
        }
        let stop = plan.stop_early && selected.is_none() && decision.is_some();
        Ok(stop || pairs.len() >= count)
    };

    crate::workers::run_ordered(count, jobs, play, |_, output| commit(output?))?;

    let statistic = accumulator.statistic();
    let mut by_map = BTreeMap::<u32, (usize, f64)>::new();
    for pair in &pairs {
        let entry = by_map.entry(pair.map_id).or_default();
        entry.0 += 1;
        entry.1 += pair.differential;
    }
    let (log_e_h0_threshold, log_e_h1_threshold) = plan.bounds.limits();
    let invalid = |candidate: bool| {
        pairs
            .iter()
            .flat_map(|pair| pair.games.iter())
            .map(|game| {
                if candidate {
                    game.candidate_invalid_commands
                } else {
                    game.baseline_invalid_commands
                }
            })
            .sum()
    };
    Ok(SprtResult {
        agent_seed_protocol: plan.agent_seed_protocol,
        schema_version: SPRT_RESULT_SCHEMA_VERSION,
        run_id: plan.run_id.clone(),
        plan: plan.clone(),
        source: None,
        map_fingerprints: maps
            .iter()
            .map(|map| (map.id(), map.fingerprint().to_owned()))
            .collect(),
        candidate: candidate.identity().clone(),
        baseline: baseline.identity().clone(),
        bounds: plan.bounds,
        method: "bounded-betting-map-round-v1".into(),
        log_e_h0_threshold,
        log_e_h1_threshold,
        // Some pairs of a run are not complete rounds of maps, so they give
        // no decision.
        decision: decision
            .filter(|_| selected.is_none())
            .unwrap_or(SprtDecision::Inconclusive),
        statistic,
        maps: by_map
            .into_iter()
            .map(|(map, (pairs, sum))| {
                (
                    map,
                    SprtMapSummary {
                        pairs,
                        mean: sum / pairs as f64,
                    },
                )
            })
            .collect(),
        candidate_complete_turn_timing: summarize_complete_turns(candidate_turns),
        baseline_complete_turn_timing: summarize_complete_turns(baseline_turns),
        candidate_invalid_commands: invalid(true),
        baseline_invalid_commands: invalid(false),
        jobs,
        wall_clock_nanos: started.elapsed().as_nanos().try_into().unwrap_or(u64::MAX),
        pairs,
    })
}

/// The map of a pair.
enum SprtMap<'a> {
    TwoSeats(&'a RegisteredMap),
    Multiplayer(MultiplayerMap),
}

impl SprtMap<'_> {
    fn id(&self) -> u32 {
        match self {
            Self::TwoSeats(map) => map.id,
            Self::Multiplayer(map) => map.id,
        }
    }

    fn fingerprint(&self) -> &str {
        match self {
            Self::TwoSeats(map) => &map.normalized_fingerprint,
            Self::Multiplayer(map) => &map.fingerprint,
        }
    }

    fn state(&self, fog: Option<bool>, seed: u64) -> Result<State, MapRegistryError> {
        match self {
            Self::TwoSeats(map) => {
                let mut state = map.state(seed)?;
                state.settings.fog = fog.unwrap_or(state.settings.fog);
                Ok(state)
            }
            Self::Multiplayer(map) => map.state(fog.unwrap_or(false), seed),
        }
    }
}

struct PairOutput {
    pair: SprtPair,
    candidate_turn_nanos: Vec<u64>,
    baseline_turn_nanos: Vec<u64>,
}

/// An agent that is built again at the start of each of its turns.
///
/// The host builds a new agent for each turn of a seat that the server
/// plays (`awbrn_server::play_ai_turn`), from a seed of the match seed, the seat
/// and the day. This wrapper does the same from the agent seed of the seat,
/// so a run measures the play of the host. An agent that keeps state over
/// turns loses it here, as it does in the host. The counters (planner,
/// timing) are the sums over the agents of the turns.
struct RebuiltEachTurn<'a> {
    factory: &'a dyn AgentFactory,
    seed: u64,
    agent: Box<dyn Agent>,
    turn: Option<(awvm::semantic::PlayerId, u64)>,
    /// The counters of the agents of the earlier turns.
    earlier: EarlierCounters,
}

/// The counters of the agents that a [`RebuiltEachTurn`] has replaced.
#[derive(Default)]
struct EarlierCounters {
    planner: Option<PlannerStats>,
    timing: Option<AgentTiming>,
}

impl EarlierCounters {
    fn keep(&mut self, agent: &dyn Agent) {
        self.planner = self.with_planner(agent.planner_stats());
        self.timing = self.with_timing(agent.timing());
    }

    fn with_planner(&self, current: Option<PlannerStats>) -> Option<PlannerStats> {
        sum(self.planner.clone(), current, |total, current| {
            total.add(&current)
        })
    }

    fn with_timing(&self, current: Option<AgentTiming>) -> Option<AgentTiming> {
        sum(self.timing, current, |total, current| {
            *total = total.add(current)
        })
    }
}

/// The sum of `earlier` and `current`, by `add`. `None` when both are `None`.
fn sum<T>(earlier: Option<T>, current: Option<T>, add: impl FnOnce(&mut T, T)) -> Option<T> {
    match (earlier, current) {
        (Some(mut total), Some(current)) => {
            add(&mut total, current);
            Some(total)
        }
        (earlier, current) => current.or(earlier),
    }
}

impl<'a> RebuiltEachTurn<'a> {
    fn boxed(factory: &'a dyn AgentFactory, seed: u64) -> Box<dyn Agent + 'a> {
        Box::new(Self {
            factory,
            seed,
            agent: factory.create(seed),
            turn: None,
            earlier: EarlierCounters::default(),
        })
    }
}

impl Agent for RebuiltEachTurn<'_> {
    fn act(&mut self, view: &Observation, budget: NodeBudget) -> Option<awbrn_ai::agent::Play> {
        self.agent.act(view, budget)
    }

    fn observe(&mut self, events: &[awvm::semantic::ObservedEvent]) {
        self.agent.observe(events);
    }

    fn start_match(&mut self) {
        self.agent.start_match();
    }

    fn start_turn(&mut self, view: &Observation) {
        let turn = (view.turn.active_player.clone(), view.turn.day);
        if self.turn.as_ref() != Some(&turn) {
            self.earlier.keep(&*self.agent);
            // The host seeds each turn from the match seed, the seat and the
            // day (`AiProfile::turn_seed`).
            let seed = Rng::mix(self.seed ^ turn.1.wrapping_mul(0x9e37_79b9));
            self.agent = self.factory.create(seed);
            self.agent.start_match();
            self.turn = Some(turn);
        }
        self.agent.start_turn(view);
    }

    fn refresh(&mut self, view: &Observation) {
        self.agent.refresh(view);
    }

    fn reject(&mut self, view: &Observation) {
        self.agent.reject(view);
    }

    fn timing(&self) -> Option<AgentTiming> {
        self.earlier.with_timing(self.agent.timing())
    }

    fn planner_stats(&self) -> Option<PlannerStats> {
        self.earlier.with_planner(self.agent.planner_stats())
    }
}

fn play_pair(
    plan: &SprtPlan,
    map: &SprtMap<'_>,
    pair_index: usize,
    candidate: &dyn AgentFactory,
    baseline: &dyn AgentFactory,
    limits: Limits,
    trace: Option<&Path>,
) -> Result<PairOutput, SprtError> {
    let match_seed = Rng::mix(plan.run_seed ^ (u64::from(map.id()) << 32) ^ pair_index as u64);
    let mut candidate_turn_nanos = Vec::new();
    let mut baseline_turn_nanos = Vec::new();
    let mut games = Vec::with_capacity(2);
    for seat_order in SeatOrderVariant::ALL {
        let mut state = map.state(plan.fog, match_seed)?;
        if let Some(commanders) = plan.commanders {
            let seats = state
                .players
                .seats()
                .map(|(seat, _)| seat)
                .collect::<Vec<_>>();
            for (seat, id) in seats.into_iter().zip(commanders) {
                state.player_mut(seat).commanders = vec![awvm::semantic::Commander {
                    id,
                    active: true,
                    power_charge: 0,
                    power_uses: 0,
                }];
            }
        }
        let mut session = Session::new(state.clone());
        let mut entropy = Rng::from_seed(BaselineConfig::LOCKED.entropy_seed(match_seed));
        // The first seat of the candidate. It also has every second seat
        // after that one.
        let first_seat = match seat_order {
            SeatOrderVariant::AgentFirst => 0,
            SeatOrderVariant::BaselineFirst => 1,
        };
        let is_candidate = |seat: usize| seat % 2 == first_seat;
        let mut agents = (0..state.players.len())
            .map(|seat| {
                let (candidate_seed, baseline_seed) =
                    match_agent_seeds(plan.agent_seed_protocol, match_seed, seat, seat);
                let (factory, seed) = if is_candidate(seat) {
                    (candidate, candidate_seed)
                } else {
                    (baseline, baseline_seed)
                };
                if plan.rebuild_agent_each_turn {
                    RebuiltEachTurn::boxed(factory, seed)
                } else {
                    factory.create(seed)
                }
            })
            .collect::<Vec<Box<dyn Agent + '_>>>();
        let mut players = agents
            .iter_mut()
            .map(|agent| &mut **agent as &mut dyn Agent)
            .collect::<Vec<_>>();
        let mut game_trace = match trace {
            Some(folder) => Some(crate::sprt_trace::GameTrace::create(
                folder,
                map.id(),
                pair_index,
                match seat_order {
                    SeatOrderVariant::AgentFirst => "agent-first",
                    SeatOrderVariant::BaselineFirst => "baseline-first",
                },
                first_seat,
            )?),
            None => None,
        };
        let record = match game_trace.as_mut() {
            // The same game as `play_measured`, with an observer.
            Some(game_trace) => play_observed_fallible(
                state,
                &mut session,
                &mut players,
                &mut entropy,
                limits,
                |state, command| game_trace.observe(state, command).map_err(SprtError::from),
            )?,
            None => play_measured(state, &mut session, &mut players, &mut entropy, limits)?,
        };
        let mut invalid = [0, 0];
        for (seat, turns) in record.complete_turn_times_by_seat.into_iter().enumerate() {
            let (side, nanos) = if is_candidate(seat) {
                (0, &mut candidate_turn_nanos)
            } else {
                (1, &mut baseline_turn_nanos)
            };
            nanos.extend(turns);
            invalid[side] += record.refusals_by_seat[seat]
                + record.preflight_rejections_by_seat[seat]
                + record.unrealizable_plays_by_seat[seat];
        }
        let planner_stats = |of_candidate: bool| {
            agents
                .iter()
                .enumerate()
                .filter(|(seat, _)| is_candidate(*seat) == of_candidate)
                .fold(None, |total, (_, agent)| {
                    sum(total, agent.planner_stats(), |total, stats| {
                        total.add(&stats)
                    })
                })
        };
        let final_state = session.state();
        if invalid != [0, 0] {
            return Err(SprtError::Configuration(
                "invalid agent commands cannot enter the sequential test".into(),
            ));
        }
        let points = match candidate_points(final_state, is_candidate) {
            Some(points) => points,
            None if matches!(final_state.match_state, Match::Active { .. })
                && record.days > limits.days =>
            {
                0.5
            }
            None => {
                return Err(SprtError::Configuration(
                    "the game has no scorable outcome".into(),
                ));
            }
        };
        if let Some(game_trace) = game_trace {
            game_trace.finish(
                final_state,
                points,
                record.days,
                outcome_reason(final_state).as_deref(),
            )?;
        }
        games.push(SprtGame {
            seat_order,
            candidate_points: points,
            outcome: outcome_name(final_state).into(),
            outcome_reason: outcome_reason(final_state),
            days: record.days,
            commands: record.commands,
            candidate_invalid_commands: invalid[0],
            baseline_invalid_commands: invalid[1],
            candidate_planner_stats: planner_stats(true),
            baseline_planner_stats: planner_stats(false),
        });
    }
    let games: [SprtGame; 2] = games.try_into().expect("a pair has two games");
    let differential = games[0].candidate_points + games[1].candidate_points - 1.0;
    Ok(PairOutput {
        pair: SprtPair {
            pair_index,
            map_id: map.id(),
            match_seed,
            games,
            differential,
            statistic_after: SprtStatistic::default(),
        },
        candidate_turn_nanos,
        baseline_turn_nanos,
    })
}

/// Return the candidate points from a final state.
///
/// A game that did not finish gives `None`. Only a clean day-limit exit
/// may be scored as a draw by the caller.
fn candidate_points(state: &State, is_candidate: impl Fn(usize) -> bool) -> Option<f64> {
    let Match::Finished { outcome } = &state.match_state else {
        return None;
    };
    match outcome {
        Outcome::Victory { winners, .. } => {
            let won = state
                .players
                .seats()
                .any(|(seat, player)| is_candidate(seat.get()) && winners.contains(&player.team));
            Some(if won { 1.0 } else { 0.0 })
        }
        Outcome::Draw { .. } => Some(0.5),
        Outcome::Cancelled { .. } => None,
    }
}

fn outcome_name(state: &State) -> &'static str {
    match &state.match_state {
        Match::Finished {
            outcome: Outcome::Victory { .. },
        } => "victory",
        Match::Finished {
            outcome: Outcome::Draw { .. },
        } => "draw",
        Match::Finished {
            outcome: Outcome::Cancelled { .. },
        } => "cancelled",
        _ => "incomplete",
    }
}

fn outcome_reason(state: &State) -> Option<String> {
    let Match::Finished { outcome } = &state.match_state else {
        return None;
    };
    serde_json::to_value(outcome)
        .ok()?
        .get("reason")?
        .as_str()
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clear_gain_accepts_h1_and_a_clear_loss_accepts_h0() {
        let mut gain = SprtAccumulator::default();
        let mut loss = SprtAccumulator::default();
        for index in 0..400 {
            // A spread of results with mean +0.25 and mean -0.25.
            let noise = [0.5, 0.0, 0.5, 0.0][index % 4];
            gain.push(noise).unwrap();
            loss.push(-noise).unwrap();
            if gain.decision().is_some() && loss.decision().is_some() {
                break;
            }
        }
        assert_eq!(gain.decision(), Some(SprtDecision::AcceptH1));
        assert_eq!(loss.decision(), Some(SprtDecision::AcceptH0));
    }

    #[test]
    fn no_decision_comes_before_the_minimum_pair_count() {
        let mut accumulator = SprtAccumulator::default();
        for _ in 0..SPRT_MINIMUM_PAIRS - 1 {
            accumulator.push(1.0).unwrap();
        }
        assert_eq!(accumulator.decision(), None);
        for _ in 0..32 {
            accumulator.push(1.0).unwrap();
        }
        assert_eq!(accumulator.decision(), Some(SprtDecision::AcceptH1));
    }

    #[test]
    fn the_statistic_reports_the_sample_mean_and_variance() {
        let mut accumulator = SprtAccumulator::default();
        for value in [1.0, -1.0, 0.5, -0.5] {
            accumulator.push(value).unwrap();
        }
        let statistic = accumulator.statistic();
        assert_eq!(statistic.pairs, 4);
        assert!(statistic.mean.abs() < 1e-12);
        assert!((statistic.variance - 2.5 / 3.0).abs() < 1e-12);
    }
    #[test]
    fn rare_wins_do_not_trigger_the_old_false_rejection() {
        let mut accumulator = SprtAccumulator::default();
        for _ in 0..24 {
            accumulator.push(0.0).unwrap();
        }
        assert_eq!(accumulator.decision(), None);
        let mut zeros = 24;
        while accumulator.decision().is_none() && zeros < 1000 {
            accumulator.push(0.0).unwrap();
            zeros += 1;
        }
        assert_eq!(accumulator.decision(), Some(SprtDecision::AcceptH0));
        assert!(0.95_f64.powi(zeros) <= SprtBounds::DEFAULT.beta);
    }

    #[test]
    fn evidence_uses_complete_map_rounds() {
        let mut accumulator =
            SprtAccumulator::new(SprtBounds::DEFAULT, std::num::NonZeroUsize::new(3).unwrap())
                .unwrap();
        for _ in 0..9 {
            accumulator.push(1.0).unwrap();
            accumulator.push(0.0).unwrap();
            let before = accumulator.statistic();
            assert_eq!(accumulator.decision(), None);
            accumulator.push(-1.0).unwrap();
            let after = accumulator.statistic();
            assert_eq!(after.rounds, before.rounds + 1);
            assert_eq!(after.log_e_h0, 0.0);
        }
        assert_eq!(accumulator.statistic().mean, 0.0);
    }

    #[test]
    fn invalid_differentials_do_not_change_the_accumulator() {
        let mut accumulator = SprtAccumulator::default();
        for value in [f64::NAN, f64::INFINITY, -1.1, 1.1] {
            accumulator.push(value).unwrap_err();
        }
        assert_eq!(accumulator.statistic(), SprtStatistic::default());
    }

    #[test]
    fn hypotheses_must_fit_the_outcome_range() {
        for (h0, h1) in [(-1.1, 0.05), (0.0, 1.0), (0.1, 0.05), (f64::NAN, 0.05)] {
            SprtAccumulator::new(
                SprtBounds {
                    h0,
                    h1,
                    ..SprtBounds::DEFAULT
                },
                std::num::NonZeroUsize::MIN,
            )
            .unwrap_err();
        }
    }

    #[test]
    fn zero_limits_are_rejected_before_agents_are_created() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/sprt/hard-vs-hard-null.json");
        let plan = read_sprt_plan(path).unwrap();
        let candidate = SeedRecordingFactory::new();
        let baseline = SeedRecordingFactory::new();
        for day_limit in [true, false] {
            let mut invalid = plan.clone();
            if day_limit {
                invalid.limits.day_limit = 0;
            } else {
                invalid.limits.refusal_limit = 0;
            }
            run_sprt(
                &invalid,
                &registry,
                &candidate,
                &baseline,
                2,
                None,
                |_, _| {},
            )
            .unwrap_err();
        }
        assert!(candidate.seeds.lock().unwrap().is_empty());
        assert!(baseline.seeds.lock().unwrap().is_empty());
    }

    #[test]
    fn fixed_runs_and_early_stops_are_the_same_for_each_worker_count() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/sprt/hard-vs-hard-null.json");
        let mut plan = read_sprt_plan(path).unwrap();
        plan.maps = vec![61748];
        plan.max_pairs = 17;
        plan.limits.day_limit = 1;
        plan.agent_seed_protocol = AgentSeedProtocol::SeatSeeded;
        plan.bounds = SprtBounds {
            h0: -0.9,
            h1: -0.5,
            ..SprtBounds::DEFAULT
        };
        for stop_early in [true, false] {
            plan.stop_early = stop_early;
            let mut serial = None;
            for jobs in [1, 2] {
                let candidate = SeedRecordingFactory::new();
                let baseline = SeedRecordingFactory::new();
                let result = run_sprt(
                    &plan,
                    &registry,
                    &candidate,
                    &baseline,
                    jobs,
                    None,
                    |_, _| {},
                )
                .unwrap();
                assert_eq!(result.decision, SprtDecision::AcceptH1);
                assert_eq!(result.pairs.len(), if stop_early { 16 } else { 17 });
                if let Some(serial) = &serial {
                    assert_eq!(&result.pairs, serial);
                } else {
                    serial = Some(result.pairs);
                }
            }
        }
    }

    /// With `rebuild_agent_each_turn`, each seat gets a new agent at the
    /// start of each own turn, with a seed for each day. Without it, each
    /// game creates one agent for each seat.
    #[test]
    fn a_rebuilt_agent_gets_a_new_seed_each_turn() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/sprt/hard-vs-hard-null.json");
        let mut plan = read_sprt_plan(path).unwrap();
        plan.maps = vec![61748];
        plan.max_pairs = 1;
        plan.stop_early = false;
        plan.limits.day_limit = 3;
        for rebuild in [false, true] {
            plan.rebuild_agent_each_turn = rebuild;
            let candidate = SeedRecordingFactory::new();
            let baseline = SeedRecordingFactory::new();
            let result =
                run_sprt(&plan, &registry, &candidate, &baseline, 1, None, |_, _| {}).unwrap();
            assert_eq!(result.pairs.len(), 1);
            let seeds = candidate.seeds.lock().unwrap().clone();
            if rebuild {
                // Two games: one agent at the start of each game and one for
                // each of its three turns.
                assert_eq!(seeds.len(), 2 * 4, "{seeds:?}");
                // The plan seeds by role, so both games repeat the same
                // four seeds.
                let unique: std::collections::BTreeSet<_> = seeds.iter().collect();
                assert_eq!(unique.len(), 4, "{seeds:?}");
            } else {
                assert_eq!(seeds.len(), 2, "{seeds:?}");
            }
        }
    }

    /// An agent with fixed counters, for the sums of [`RebuiltEachTurn`].
    struct FixedCounters;

    impl Agent for FixedCounters {
        fn act(
            &mut self,
            _view: &Observation,
            _budget: NodeBudget,
        ) -> Option<awbrn_ai::agent::Play> {
            None
        }

        fn timing(&self) -> Option<AgentTiming> {
            Some(AgentTiming {
                plan_construction_nanos: 3,
                ..AgentTiming::default()
            })
        }

        fn planner_stats(&self) -> Option<PlannerStats> {
            Some(PlannerStats {
                plans: 2,
                max_turn_work: 5,
                ..PlannerStats::default()
            })
        }
    }

    struct FixedCountersFactory(AgentIdentity);

    impl AgentFactory for FixedCountersFactory {
        fn identity(&self) -> &AgentIdentity {
            &self.0
        }

        fn create(&self, _seed: u64) -> Box<dyn Agent> {
            Box::new(FixedCounters)
        }
    }

    /// The counters of a rebuilt agent are the sums over the agents of its
    /// turns, and the most work in one turn is the largest value.
    #[test]
    fn a_rebuilt_agent_sums_the_counters_of_its_turns() {
        let factory = FixedCountersFactory(AgentIdentity {
            identifier: "fixed".into(),
            configuration_fingerprint: "0".into(),
            executable_fingerprint: "0".into(),
        });
        let mut agent = RebuiltEachTurn::boxed(&factory, 1);
        agent.start_match();
        let mut state = awbrn_ai::board::arena(false, 1);
        for day in 1..=3 {
            state.turn.day = day;
            let view = awvm::semantic::observe(
                &awvm::semantic::AwbwVisibility,
                &state,
                &state.turn.active_player,
            )
            .unwrap();
            agent.start_turn(&view);
            // A second start in the same turn keeps the agent.
            agent.start_turn(&view);
        }
        // The first agent and one agent for each of three turns.
        let stats = agent.planner_stats().unwrap();
        assert_eq!(stats.plans, 4 * 2);
        assert_eq!(stats.max_turn_work, 5);
        assert_eq!(agent.timing().unwrap().plan_construction_nanos, 4 * 3);
    }

    #[test]
    fn a_partial_final_round_keeps_the_last_complete_round_decision() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/sprt/hard-vs-hard-null.json");
        let mut plan = read_sprt_plan(path).unwrap();
        plan.maps = vec![61748, 67945];
        plan.limits.day_limit = 1;
        plan.stop_early = false;
        plan.bounds = SprtBounds {
            h0: -0.99,
            h1: -0.95,
            ..SprtBounds::DEFAULT
        };
        let factory = SeedRecordingFactory::new();
        for jobs in [1, 2] {
            plan.max_pairs = 32;
            let complete =
                run_sprt(&plan, &registry, &factory, &factory, jobs, None, |_, _| {}).unwrap();
            plan.max_pairs = 33;
            let partial =
                run_sprt(&plan, &registry, &factory, &factory, jobs, None, |_, _| {}).unwrap();
            assert_eq!(complete.decision, SprtDecision::AcceptH1);
            assert_eq!(partial.decision, complete.decision);
            assert_eq!(partial.statistic.rounds, complete.statistic.rounds);
            assert_eq!(partial.statistic.log_e_h0, complete.statistic.log_e_h0);
            assert_eq!(partial.statistic.log_e_h1, complete.statistic.log_e_h1);
        }
    }

    #[test]
    fn results_record_source_state_and_planner_counters() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/sprt/planner-seat-seeded-smoke.json");
        let output = tempfile::tempdir().unwrap();
        let result = run_sprt_plan(&path, output.path(), 2, None, |_, _| {}).unwrap();
        let expected = source_provenance(&path).unwrap();
        assert_eq!(result.source.as_ref(), Some(&expected));
        for game in result.pairs.iter().flat_map(|pair| &pair.games) {
            let stats = game.candidate_planner_stats.as_ref().unwrap();
            assert!(stats.plans > 0);
            assert!(stats.evaluations > 0);
            assert!(game.baseline_planner_stats.is_none());
        }
        let mut old = serde_json::to_value(&result).unwrap();
        old.as_object_mut().unwrap().remove("source");
        old["schema_version"] = serde_json::json!(2);
        for pair in old["pairs"].as_array_mut().unwrap() {
            for game in pair["games"].as_array_mut().unwrap() {
                game.as_object_mut()
                    .unwrap()
                    .remove("candidate_planner_stats");
            }
        }
        let old: SprtResult = serde_json::from_value(old).unwrap();
        assert!(old.source.is_none());
        assert!(
            old.pairs
                .iter()
                .flat_map(|pair| &pair.games)
                .all(|game| game.candidate_planner_stats.is_none())
        );
    }

    /// A plan of 4 pairs on two maps with a short day limit.
    fn short_plan(pair_indices: Option<Vec<usize>>) -> SprtPlan {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/sprt/hard-vs-hard-null.json");
        let mut plan = read_sprt_plan(path).unwrap();
        plan.maps = vec![61748, 67945];
        plan.max_pairs = 4;
        plan.stop_early = false;
        plan.limits.day_limit = 3;
        plan.pair_indices = pair_indices;
        plan
    }

    /// A plan with pair indices plays only those pairs, and each pair keeps
    /// the map, the match seed and the games that it has in the full run.
    #[test]
    fn pair_indices_play_the_same_pairs_as_the_full_run() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let factory = SeedRecordingFactory::new();
        let run =
            |plan: &SprtPlan| run_sprt(plan, &registry, &factory, &factory, 2, None, |_, _| {});
        let full = run(&short_plan(None)).unwrap();
        let some = run(&short_plan(Some(vec![3, 1]))).unwrap();
        assert_eq!(some.pairs.len(), 2);
        for (pair, index) in some.pairs.iter().zip([3, 1]) {
            let other = &full.pairs[index];
            assert_eq!(pair.pair_index, index);
            assert_eq!(
                (pair.map_id, pair.match_seed, &pair.games),
                (other.map_id, other.match_seed, &other.games)
            );
        }
        assert!(
            serde_json::to_value(short_plan(None))
                .unwrap()
                .get("pair_indices")
                .is_none()
        );
        assert_eq!(some.decision, SprtDecision::Inconclusive);
        run(&short_plan(Some(Vec::new()))).unwrap_err();
        run(&short_plan(Some(vec![1, 1]))).unwrap_err();
    }

    /// A trace does not change the games. Each game writes one file with
    /// the game line, the terrain, a snapshot for each turn, each command
    /// and the end.
    #[test]
    fn a_trace_writes_each_game_and_does_not_change_it() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let factory = SeedRecordingFactory::new();
        let plan = short_plan(Some(vec![1]));
        let folder = tempfile::tempdir().unwrap();
        let run = |trace| run_sprt(&plan, &registry, &factory, &factory, 1, trace, |_, _| {});
        let plain = run(None).unwrap();
        let traced = run(Some(folder.path())).unwrap();
        assert_eq!(plain.pairs, traced.pairs);
        // A second run into the same folder does not replace the files.
        run(Some(folder.path())).unwrap_err();
        let mut names = fs::read_dir(folder.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        names.sort();
        assert_eq!(
            names,
            [
                "map-67945-pair-1-agent-first.jsonl",
                "map-67945-pair-1-baseline-first.jsonl"
            ]
        );
        for (name, game) in names.iter().zip(&traced.pairs[0].games) {
            let lines = fs::read_to_string(folder.path().join(name))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
                .collect::<Vec<_>>();
            let kind =
                |line: &serde_json::Value| line.as_object().unwrap().keys().next().unwrap().clone();
            assert_eq!(kind(&lines[0]), "game");
            assert_eq!(kind(&lines[1]), "terrain");
            assert_eq!(kind(&lines[2]), "turn");
            assert_eq!(kind(lines.last().unwrap()), "end");
            let count = |name: &str| lines.iter().filter(|line| kind(line) == name).count();
            assert_eq!(count("command") as u64, game.commands);
            assert_eq!(
                lines.last().unwrap()["end"]["points"],
                game.candidate_points
            );
            // A snapshot at the start, and one after each end of a turn
            // while the match is active.
            assert!(count("turn") >= 2);
        }
    }

    /// Three days on a map for five seats.
    fn multiplayer_plan() -> SprtPlan {
        SprtPlan {
            multiplayer: true,
            maps: vec![162795],
            max_pairs: 1,
            map_manifest: None,
            agent_seed_protocol: AgentSeedProtocol::SeatSeeded,
            ..short_plan(None)
        }
    }

    /// The candidate plays every second seat, and the other seats in the
    /// second game. A seat keeps its random stream in both games, so two equal
    /// agents play the same game twice and their differential is zero.
    #[test]
    fn a_multiplayer_pair_swaps_the_seats_of_the_sides() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let (candidate, baseline) = (SeedRecordingFactory::new(), SeedRecordingFactory::new());
        let result = run_sprt(
            &multiplayer_plan(),
            &registry,
            &candidate,
            &baseline,
            1,
            None,
            |_, _| {},
        )
        .unwrap();
        let [pair] = &*result.pairs else {
            panic!("one pair")
        };
        let seeds = |seats: [usize; 5]| {
            seats.map(|seat| BaselineConfig::LOCKED.agent_seed(pair.match_seed, seat))
        };
        assert_eq!(*candidate.seeds.lock().unwrap(), seeds([0, 2, 4, 1, 3]));
        assert_eq!(*baseline.seeds.lock().unwrap(), seeds([1, 3, 0, 2, 4]));
        let [first, second] = &pair.games;
        assert_eq!(first.outcome, "victory");
        assert_eq!(first.commands, second.commands);
        assert_eq!(first.candidate_points + second.candidate_points, 1.0);
    }

    /// Greedy seats that capture properties beat seats that only pass, from
    /// either half of the seats, with the counters of all seats of a side.
    #[test]
    fn a_multiplayer_game_goes_to_the_side_of_the_winner() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let mut plan = multiplayer_plan();
        // On this map, no seat starts so far ahead that passing wins.
        plan.maps = vec![186800];
        plan.limits.day_limit = 6;
        let active = SeedRecordingFactory::new();
        let passing = FixedCountersFactory(active.identity().clone());
        let run = |candidate: &dyn AgentFactory, baseline: &dyn AgentFactory| {
            run_sprt(&plan, &registry, candidate, baseline, 1, None, |_, _| {}).unwrap()
        };
        let win = run(&active, &passing);
        assert_eq!(win.statistic.mean, 1.0);
        assert_eq!(run(&passing, &active).statistic.mean, -1.0);
        // Three passing seats in each of the two games, with two plans each.
        let (candidate, baseline) = win.planner_stats();
        assert_eq!(candidate, None);
        assert_eq!(baseline.unwrap().plans, 6 * 2);
    }

    #[test]
    fn a_multiplayer_plan_rejects_options_for_two_seats() {
        let registry = MapRegistry::load_checked_in().unwrap();
        let factory = SeedRecordingFactory::new();
        let change: [fn(&mut SprtPlan); 4] = [
            |plan| plan.maps = vec![61748],
            |plan| plan.map_manifest = Some("maps.json".into()),
            |plan| plan.commanders = Some([awvm::ruleset::CommanderKind::Andy; 2]),
            |plan| plan.agent_seed_protocol = AgentSeedProtocol::RoleSeeded,
        ];
        for change in change {
            let mut plan = multiplayer_plan();
            change(&mut plan);
            run_sprt(&plan, &registry, &factory, &factory, 1, None, |_, _| {}).unwrap_err();
        }
        assert!(factory.seeds.lock().unwrap().is_empty());
    }

    /// The plans for new candidates compare with the current Hard profile, at
    /// its node budget and work threshold.
    #[test]
    fn the_candidate_plans_compare_with_the_current_hard_profile() {
        let directory =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/ai-diagnostics/sprt");
        for (name, fog, multiplayer) in [
            ("clear", false, false),
            ("fog", true, false),
            ("multiplayer", false, true),
        ] {
            let path = directory.join(format!("candidate-vs-hard-{name}.json"));
            let plan = read_sprt_plan(&path).unwrap();
            let hard = awbrn_ai::profile::HARD;
            assert_eq!(
                plan.baseline,
                AgentSpec::AiProfile {
                    profile_id: hard.id.into()
                }
            );
            assert_eq!(plan.limits.node_budget, hard.node_budget().get());
            assert!(plan.rebuild_agent_each_turn);
            assert_eq!((plan.fog, plan.multiplayer), (Some(fog), multiplayer));
            plan.candidate.materialize().unwrap();
            let registry = plan_registry(&plan, &path).unwrap();
            for map in &plan.maps {
                if multiplayer {
                    assert!(MultiplayerMap::load_checked_in(*map).unwrap().seats.len() >= 5);
                } else {
                    registry.get(*map).expect("the map is in the registry");
                }
            }
        }
    }

    #[derive(Debug)]
    struct SeedRecordingFactory {
        inner: crate::tournament::AiProfileFactory,
        seeds: std::sync::Mutex<Vec<u64>>,
    }

    impl SeedRecordingFactory {
        fn new() -> Self {
            Self {
                inner: crate::tournament::AiProfileFactory::new("ai-hard-v2").unwrap(),
                seeds: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    impl AgentFactory for SeedRecordingFactory {
        fn identity(&self) -> &AgentIdentity {
            self.inner.identity()
        }

        fn create(&self, seed: u64) -> Box<dyn Agent> {
            self.seeds.lock().unwrap().push(seed);
            self.inner.create(seed)
        }
    }

    /// The plans of planner-v9 against planner-v8-move resolve their agents
    /// and maps.
    #[test]
    fn planner_v9_plans_resolve_their_agents_and_maps() {
        let directory =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/ai-diagnostics/sprt");
        let mut plans = 0;
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_stem().unwrap().to_str().unwrap().to_owned();
            if !name.starts_with("planner-v9-vs-v8-move-") {
                continue;
            }
            let plan = read_sprt_plan(&path).unwrap();
            assert_eq!(plan.run_id, name);
            assert_eq!(plan.maps.len(), 14);
            assert_eq!(plan.max_pairs, 280);
            assert_eq!(plan.fog == Some(true), name.contains("-fog-"));
            assert_eq!(plan.limits.day_limit, 35);
            assert_eq!(plan.limits.node_budget, 256);
            assert_eq!(plan.agent_seed_protocol, AgentSeedProtocol::SeatSeeded);
            let registry = plan_registry(&plan, &path).unwrap();
            assert!(plan.maps.iter().all(|map| registry.get(*map).is_some()));
            let factory = plan.candidate.materialize().unwrap();
            assert_eq!(factory.identity().identifier, "planner-v9");
            let factory = plan.baseline.materialize().unwrap();
            assert_eq!(factory.identity().identifier, "planner-v8-move");
            plans += 1;
        }
        // Andy without fog and in fog.
        assert_eq!(plans, 2);
    }

    /// The plans that measure the work threshold play a seated planner against
    /// itself with no threshold.
    #[test]
    fn capped_plans_differ_only_in_the_work_threshold() {
        let directory =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/ai-diagnostics/sprt");
        for (planner, pairs) in [("planner-v8-move", 56), ("planner-v9", 140)] {
            let name = format!("{planner}-capped-vs-uncapped-fixed{pairs}");
            let path = directory.join(format!("{name}.json"));
            let plan = read_sprt_plan(&path).unwrap();
            assert_eq!(plan.run_id, name);
            assert_eq!(plan.maps.len(), 14);
            assert_eq!(plan.max_pairs, pairs);
            assert!(plan.rebuild_agent_each_turn);
            let registry = plan_registry(&plan, &path).unwrap();
            assert!(plan.maps.iter().all(|map| registry.get(*map).is_some()));
            let capped = plan.candidate.materialize().unwrap();
            let uncapped = plan.baseline.materialize().unwrap();
            assert_eq!(capped.identity().identifier, planner);
            assert_eq!(
                uncapped.identity().identifier,
                format!("{planner}-uncapped")
            );
            assert_ne!(
                capped.identity().configuration_fingerprint,
                uncapped.identity().configuration_fingerprint
            );
        }
    }

    #[test]
    fn old_sprt_plans_keep_role_seeded_json() {
        let directory =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/ai-diagnostics/sprt");
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_none_or(|extension| extension != "json") {
                continue;
            }
            let input: serde_json::Value =
                serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            if input.get("agent_seed_protocol").is_some() {
                continue;
            }
            let plan = read_sprt_plan(path).unwrap();
            assert_eq!(plan.agent_seed_protocol, AgentSeedProtocol::RoleSeeded);
            assert!(
                serde_json::to_value(plan)
                    .unwrap()
                    .get("agent_seed_protocol")
                    .is_none()
            );
        }
    }

    #[test]
    fn seed_protocol_is_used_by_serial_and_parallel_sprt() {
        let registry = MapRegistry::load_checked_in().unwrap();
        for protocol in [AgentSeedProtocol::RoleSeeded, AgentSeedProtocol::SeatSeeded] {
            let plan: SprtPlan = serde_json::from_value(serde_json::json!({
                "schema_version": 1,
                "run_id": "seed-protocol-test",
                "candidate": {"kind": "ai-profile", "profile_id": "ai-hard-v2"},
                "baseline": {"kind": "ai-profile", "profile_id": "ai-hard-v2"},
                "maps": [61748],
                "run_seed": 91,
                "agent_seed_protocol": protocol,
                "max_pairs": 2,
                "limits": {"day_limit": 2, "node_budget": 1, "refusal_limit": 8}
            }))
            .unwrap();
            let mut serial_pairs = None;
            for jobs in [1, 2] {
                let candidate = SeedRecordingFactory::new();
                let baseline = SeedRecordingFactory::new();
                let result = run_sprt(
                    &plan,
                    &registry,
                    &candidate,
                    &baseline,
                    jobs,
                    None,
                    |_, _| {},
                )
                .unwrap();
                let mut expected_candidate = Vec::new();
                let mut expected_baseline = Vec::new();
                for pair in &result.pairs {
                    for candidate_seat in [0, 1] {
                        let candidate_slot = match protocol {
                            AgentSeedProtocol::RoleSeeded => 0,
                            AgentSeedProtocol::SeatSeeded => candidate_seat,
                        };
                        expected_candidate.push(
                            BaselineConfig::LOCKED.agent_seed(pair.match_seed, candidate_slot),
                        );
                        expected_baseline.push(
                            BaselineConfig::LOCKED.agent_seed(pair.match_seed, 1 - candidate_slot),
                        );
                    }
                }
                let mut actual_candidate = candidate.seeds.into_inner().unwrap();
                let mut actual_baseline = baseline.seeds.into_inner().unwrap();
                actual_candidate.sort_unstable();
                actual_baseline.sort_unstable();
                expected_candidate.sort_unstable();
                expected_baseline.sort_unstable();
                assert_eq!(actual_candidate, expected_candidate);
                assert_eq!(actual_baseline, expected_baseline);
                assert_eq!(result.agent_seed_protocol, protocol);
                let encoded = serde_json::to_value(&result).unwrap();
                if protocol == AgentSeedProtocol::SeatSeeded {
                    assert_eq!(encoded["agent_seed_protocol"], "seat-seeded");
                } else {
                    assert!(encoded.get("agent_seed_protocol").is_none());
                }
                let restored: SprtResult = serde_json::from_value(encoded).unwrap();
                assert_eq!(restored.agent_seed_protocol, protocol);
                if let Some(serial) = &serial_pairs {
                    assert_eq!(&result.pairs, serial);
                } else {
                    serial_pairs = Some(result.pairs);
                }
            }
        }
    }
}
