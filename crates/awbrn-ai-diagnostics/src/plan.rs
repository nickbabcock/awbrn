//! User-authored experiment plans and materialized run manifests.

use std::collections::BTreeSet;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use awbrn_ai::baseline::BaselineConfig;
use awbrn_ai_diagnostic_types::{
    AgentSeedProtocol, CapturePolicy, ExecutionMode, MapIdentity, PairKey,
    RUN_MANIFEST_SCHEMA_VERSION, RunLimits, RunManifest, SeedDerivation, TelemetryMode,
    fingerprint_bytes,
};
use serde::{Deserialize, Serialize};

use crate::map_registry::MapRegistry;
use crate::producer_diagnostics::ProducerUsabilityPlan;
use crate::source::source_provenance;
use crate::tournament::{AgentFactory, AiProfileFactory, PlannerFactory, StrategicFactory};
use awbrn_ai::planner::PlannerConfig;
use awbrn_ai::position_value::{PositionValue, ValueModel};

/// The current experiment plan schema.
pub const EXPERIMENT_PLAN_SCHEMA_VERSION: u16 = 1;

/// A candidate agent configuration.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
#[expect(clippy::large_enum_variant, reason = "a plan has two")]
pub enum AgentSpec {
    /// A versioned opponent profile stored in match records.
    AiProfile { profile_id: String },
    /// A production or locked strategic configuration.
    Strategic { configuration: String },
    /// The whole-turn planner. This is not a production profile.
    ///
    /// The optional fields change one value of the named configuration.
    Planner {
        identifier: String,
        configuration: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_weight: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        front: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_work: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plans_per_turn: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kill_plans: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        safety_plans: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_plans: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seed_margin: Option<f64>,
        /// Whether the planner remembers the enemy in fog. The memory lasts
        /// one turn when `rebuild_agent_each_turn` is on.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fog_memory: Option<bool>,
        /// Whether the planner fires missile silos.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        silos: Option<bool>,
        /// Values of the race that replace those of the configuration,
        /// by name ([`awbrn_ai::planner::SearchConfig`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        search: Option<serde_json::Map<String, serde_json::Value>>,
        /// A file of `fit_value.py` in place of the position value, from the
        /// working directory.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        position_value: Option<PathBuf>,
        /// Greedy weights that replace those of the seed policy, by name.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        baseline_weights: Option<serde_json::Map<String, serde_json::Value>>,
    },
}

/// Analysis stages requested after the run.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnalysisStage {
    OutcomeFeatures,
    ProducerUsability,
    Review,
    Verification,
}

/// One user-authored diagnostic experiment.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExperimentPlan {
    pub schema_version: u16,
    pub run_id: String,
    pub candidate: AgentSpec,
    pub baseline: AgentSpec,
    pub maps: Vec<u32>,
    pub run_seed: u64,
    pub pairs_per_map: u64,
    /// Assign agent random streams by role or by physical seat.
    #[serde(default, skip_serializing_if = "is_role_seeded")]
    pub agent_seed_protocol: AgentSeedProtocol,
    pub limits: RunLimits,
    #[serde(default)]
    pub telemetry: TelemetryMode,
    #[serde(default)]
    pub capture_policy: CapturePolicy,
    #[serde(default)]
    pub analyses: Vec<AnalysisStage>,
    /// Fixture and threshold configuration for producer usability analysis.
    #[serde(default)]
    pub producer_usability: Option<ProducerUsabilityPlan>,
    #[serde(default)]
    pub annotations: Option<String>,
}

fn is_role_seeded(protocol: &AgentSeedProtocol) -> bool {
    *protocol == AgentSeedProtocol::RoleSeeded
}

/// A plan with its immutable manifest and resolved factories.
pub struct MaterializedPlan {
    pub manifest: RunManifest,
    pub candidate: Box<dyn AgentFactory>,
    pub baseline: Box<dyn AgentFactory>,
    pub analyses: Vec<AnalysisStage>,
    pub producer_usability: Option<ProducerUsabilityPlan>,
}

impl fmt::Debug for MaterializedPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MaterializedPlan")
            .field("manifest", &self.manifest)
            .field("candidate", &self.candidate.identity())
            .field("baseline", &self.baseline.identity())
            .field("analyses", &self.analyses)
            .finish()
    }
}

/// Errors while loading or resolving a plan.
#[derive(Debug, thiserror::Error)]
pub enum PlanError {
    #[error("experiment plan I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("experiment plan JSON failed: {0}")]
    Json(#[from] serde_json::Error),
    #[error("experiment plan map error: {0}")]
    Map(#[from] crate::map_registry::MapRegistryError),
    #[error("experiment plan configuration error: {0}")]
    Configuration(String),
}

/// Read and validate a plan.
pub fn read_plan(path: impl AsRef<Path>) -> Result<ExperimentPlan, PlanError> {
    let plan: ExperimentPlan = serde_json::from_slice(&fs::read(path)?)?;
    plan.validate()?;
    Ok(plan)
}

impl ExperimentPlan {
    /// Validate fields that do not depend on the map registry.
    pub fn validate(&self) -> Result<(), PlanError> {
        if self.schema_version != EXPERIMENT_PLAN_SCHEMA_VERSION {
            return Err(PlanError::Configuration(format!(
                "unsupported experiment plan schema {}",
                self.schema_version
            )));
        }
        if self.run_id.is_empty() {
            return Err(PlanError::Configuration(
                "experiment plan needs a run id".into(),
            ));
        }
        if self.maps.is_empty() {
            return Err(PlanError::Configuration(
                "experiment plan needs at least one map".into(),
            ));
        }
        if self.pairs_per_map == 0 {
            return Err(PlanError::Configuration(
                "experiment plan needs a positive pairs_per_map".into(),
            ));
        }
        let mut maps = BTreeSet::new();
        if self.maps.iter().any(|map| !maps.insert(*map)) {
            return Err(PlanError::Configuration(
                "experiment plan repeats a map".into(),
            ));
        }
        if self.limits.day_limit == 0
            || self.limits.node_budget == 0
            || self.limits.refusal_limit == 0
        {
            return Err(PlanError::Configuration(
                "experiment plan limits must be positive".into(),
            ));
        }
        let mut stages = BTreeSet::new();
        if self.analyses.iter().any(|stage| !stages.insert(*stage)) {
            return Err(PlanError::Configuration(
                "experiment plan repeats an analysis stage".into(),
            ));
        }
        if self.analyses.contains(&AnalysisStage::ProducerUsability)
            && self.candidate != self.baseline
        {
            return Err(PlanError::Configuration(
                "producer usability requires the same agent configuration on both sides".into(),
            ));
        }
        if self.analyses.contains(&AnalysisStage::ProducerUsability)
            && self.producer_usability.is_none()
        {
            return Err(PlanError::Configuration(
                "producer usability needs materialized plan settings".into(),
            ));
        }
        if let Some(producer_usability) = &self.producer_usability {
            producer_usability
                .validate()
                .map_err(PlanError::Configuration)?;
            if !self.analyses.contains(&AnalysisStage::ProducerUsability) {
                return Err(PlanError::Configuration(
                    "producer usability settings need the producer-usability analysis stage".into(),
                ));
            }
        }
        Ok(())
    }

    /// Resolve agents and materialize the immutable run manifest.
    pub fn materialize(
        &self,
        plan_path: impl AsRef<Path>,
        registry: &MapRegistry,
    ) -> Result<MaterializedPlan, PlanError> {
        self.validate()?;
        let candidate = self.candidate.materialize()?;
        let baseline = self.baseline.materialize()?;
        let maps = self
            .maps
            .iter()
            .map(|map_id| {
                let map = registry.get(*map_id).ok_or_else(|| {
                    PlanError::Configuration(format!("map {map_id} is not in the fixed registry"))
                })?;
                Ok(MapIdentity {
                    map_id: map.id,
                    name: map.name.clone(),
                    source: map.source_path.clone(),
                    source_fingerprint: map.source_fingerprint.clone(),
                    normalized_fingerprint: map.normalized_fingerprint.clone(),
                    fog: map.fog,
                })
            })
            .collect::<Result<Vec<_>, PlanError>>()?;
        let pairs = self
            .maps
            .iter()
            .flat_map(|map_id| {
                (0..self.pairs_per_map)
                    .map(move |pair_index| PairKey::new(*map_id, self.run_seed, pair_index))
            })
            .collect::<Vec<_>>();
        let source = source_provenance(plan_path.as_ref())?;
        let experiment_plan_fingerprint = fingerprint_bytes(&serde_json::to_vec(self)?);
        let legacy_configuration = (
            candidate.identity(),
            baseline.identity(),
            &maps,
            &self.maps,
            self.run_seed,
            self.pairs_per_map,
            &self.limits,
            self.telemetry,
            &self.capture_policy,
            &self.analyses,
            &self.producer_usability,
            &source.fingerprint,
        );
        let configuration_bytes = match self.agent_seed_protocol {
            AgentSeedProtocol::RoleSeeded => serde_json::to_vec(&legacy_configuration)?,
            AgentSeedProtocol::SeatSeeded => {
                serde_json::to_vec(&(&legacy_configuration, self.agent_seed_protocol))?
            }
        };
        let configuration_fingerprint = fingerprint_bytes(&configuration_bytes);
        let manifest = RunManifest {
            schema_version: RUN_MANIFEST_SCHEMA_VERSION,
            run_id: self.run_id.clone(),
            mode: ExecutionMode::Diagnostic,
            telemetry: self.telemetry,
            source_revision: source.revision,
            dirty_worktree: source.dirty,
            source_fingerprint: source.fingerprint,
            executable_fingerprint: format!(
                "{}+{}",
                candidate.identity().executable_fingerprint,
                baseline.identity().executable_fingerprint
            ),
            configuration_fingerprint,
            experiment_plan_fingerprint,
            producer_usability_plan: self
                .producer_usability
                .as_ref()
                .map(serde_json::to_value)
                .transpose()?,
            maps,
            seed_derivation: SeedDerivation {
                agent_seed_protocol: self.agent_seed_protocol,
                run_seed: self.run_seed,
                algorithm: "baseline-game-seed-v1".into(),
                pair_index_domain: format!("0..{}", self.pairs_per_map),
            },
            limits: self.limits.clone(),
            agents: vec![candidate.identity().clone(), baseline.identity().clone()],
            referenced_artifacts: Vec::new(),
            event_log: None,
            capture_policy: self.capture_policy.clone(),
            annotations: self.annotations.clone(),
            expected: Default::default(),
            pairs,
        };
        manifest.validate().map_err(PlanError::Configuration)?;
        Ok(MaterializedPlan {
            manifest,
            candidate,
            baseline,
            analyses: self.analyses.clone(),
            producer_usability: self.producer_usability.clone(),
        })
    }
}

impl AgentSpec {
    /// Build the agent factory for this specification.
    pub fn materialize(&self) -> Result<Box<dyn AgentFactory>, PlanError> {
        match self {
            Self::AiProfile { profile_id } => Ok(Box::new(
                AiProfileFactory::new(profile_id).map_err(PlanError::Configuration)?,
            )),
            Self::Strategic { configuration } => {
                if configuration.is_empty() {
                    return Err(PlanError::Configuration(
                        "strategic configuration must not be empty".into(),
                    ));
                }
                Ok(Box::new(StrategicFactory::new(configuration_name(
                    configuration,
                )?)))
            }
            Self::Planner {
                identifier,
                configuration,
                reply_weight,
                front,
                turn_work,
                plans_per_turn,
                kill_plans,
                safety_plans,
                block_plans,
                seed_margin,
                fog_memory,
                silos,
                search,
                position_value,
                baseline_weights,
            } => {
                if identifier.is_empty() {
                    return Err(PlanError::Configuration(
                        "planner identifier must not be empty".into(),
                    ));
                }
                let mut config = match configuration.as_str() {
                    "v8-move" => PlannerConfig::V8_MOVE,
                    "v9" => PlannerConfig::V9,
                    "v10" => PlannerConfig::V10,
                    "v9-nseat" => PlannerConfig::V9_NSEAT,
                    other => {
                        return Err(PlanError::Configuration(format!(
                            "unknown planner configuration {other}"
                        )));
                    }
                };
                if let Some(value) = reply_weight {
                    config.reply_weight = *value;
                }
                if let Some(value) = front {
                    config.eval_weights.front = *value;
                }
                if let Some(value) = turn_work {
                    config.turn_work = (*value > 0).then_some(*value);
                }
                if let Some(value) = plans_per_turn {
                    if *value == 0 {
                        return Err(PlanError::Configuration(
                            "planner plans_per_turn must be positive".into(),
                        ));
                    }
                    config.plans_per_turn = *value;
                }
                if let Some(value) = kill_plans {
                    config.kill_plans = *value;
                }
                if let Some(value) = safety_plans {
                    config.safety_plans = *value;
                }
                if let Some(value) = block_plans {
                    config.block_plans = *value;
                }
                if let Some(value) = seed_margin {
                    config.seed_margin = *value;
                }
                if let Some(value) = fog_memory {
                    config.fog_memory = *value;
                }
                if let Some(value) = silos {
                    config.silos = *value;
                }
                if search.is_some() || position_value.is_some() {
                    let duel = config.duel.as_mut().ok_or_else(|| {
                        PlanError::Configuration(format!(
                            "planner configuration {configuration} has no race, which search \
                             and position_value change"
                        ))
                    })?;
                    if let Some(overrides) = search {
                        duel.search = overridden(&duel.search, overrides)?;
                    }
                    if let Some(path) = position_value {
                        duel.value = load_value(path)?;
                    }
                }
                if let Some(overrides) = baseline_weights {
                    config.baseline.weights = overridden(&config.baseline.weights, overrides)?;
                }
                if [
                    config.reply_weight,
                    config.eval_weights.front,
                    config.seed_margin,
                ]
                .iter()
                .any(|value| !value.is_finite() || *value < 0.0)
                {
                    return Err(PlanError::Configuration(
                        "planner score overrides must be finite and nonnegative".into(),
                    ));
                }
                Ok(Box::new(PlannerFactory::new(identifier, config)))
            }
        }
    }
}

/// The position value in the file `path`. It stays in memory: a run has at most
/// two.
fn load_value(path: &Path) -> Result<ValueModel, PlanError> {
    let error = |error: String| {
        PlanError::Configuration(format!("position value {}: {error}", path.display()))
    };
    let bytes = fs::read(path).map_err(|io| error(io.to_string()))?;
    let value = PositionValue::from_bytes(&bytes).map_err(error)?;
    Ok(ValueModel::Loaded(Box::leak(Box::new(value))))
}

/// `base` with the fields of `overrides`. The type denies unknown fields, so
/// a misspelled name fails.
fn overridden<T: Serialize + serde::de::DeserializeOwned>(
    base: &T,
    overrides: &serde_json::Map<String, serde_json::Value>,
) -> Result<T, PlanError> {
    let mut value =
        serde_json::to_value(base).map_err(|error| PlanError::Configuration(error.to_string()))?;
    let fields = value
        .as_object_mut()
        .expect("the values serialize as an object");
    for (name, value) in overrides {
        fields.insert(name.clone(), value.clone());
    }
    serde_json::from_value(value).map_err(|error| PlanError::Configuration(error.to_string()))
}

fn configuration_name(name: &str) -> Result<BaselineConfig, PlanError> {
    match name {
        "locked" => Ok(BaselineConfig::LOCKED),
        "production" => Ok(BaselineConfig::PRODUCTION),
        other => Err(PlanError::Configuration(format!(
            "unknown baseline configuration {other:?}; use locked or production"
        ))),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn planner_limits_and_score_overrides_are_validated() {
        let mut input = serde_json::json!({
            "kind": "planner", "identifier": "validation", "configuration": "v9",
            "kill_plans": 0, "safety_plans": 0, "block_plans": 0,
            "reply_weight": 0.0
        });
        let spec: super::AgentSpec = serde_json::from_value(input.clone()).unwrap();
        spec.materialize().unwrap();
        for (key, value) in [
            ("plans_per_turn", serde_json::json!(0)),
            ("reply_weight", serde_json::json!(-1.0)),
            ("front", serde_json::json!(-1.0)),
            ("seed_margin", serde_json::json!(-1.0)),
            // planner-v9 has no race.
            ("search", serde_json::json!({"samples": 2})),
            ("position_value", serde_json::json!("value.bin")),
        ] {
            input[key] = value;
            let spec: super::AgentSpec = serde_json::from_value(input.clone()).unwrap();
            assert!(spec.materialize().is_err());
            input.as_object_mut().unwrap().remove(key);
        }
        input["misspelled"] = serde_json::json!(0);
        serde_json::from_value::<super::AgentSpec>(input).unwrap_err();
    }

    use super::*;

    #[test]
    fn ai_profile_plan_resolves_the_current_hard_profile() {
        let spec = AgentSpec::AiProfile {
            profile_id: "ai-hard-v2".into(),
        };
        let factory = spec.materialize().expect("the current profile resolves");

        assert_eq!(factory.identity().identifier, "ai-hard-v2");
        assert!(!factory.identity().configuration_fingerprint.is_empty());
        assert_eq!(
            factory.identity().executable_fingerprint,
            crate::tournament::AI_PROFILE_EXECUTABLE_FINGERPRINT
        );
    }

    #[test]
    fn ai_profile_plan_rejects_unknown_identifiers() {
        let spec = AgentSpec::AiProfile {
            profile_id: "ai-hard-v99".into(),
        };
        assert!(spec.materialize().is_err());
    }
    #[test]
    fn old_plans_keep_role_seeded_identity() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/smoke-plan.json");
        let original: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let plan = read_plan(&path).unwrap();
        assert_eq!(plan.agent_seed_protocol, AgentSeedProtocol::RoleSeeded);
        let encoded = serde_json::to_value(&plan).unwrap();
        assert!(encoded.get("agent_seed_protocol").is_none());
        let mut explicit = original;
        explicit["agent_seed_protocol"] = serde_json::json!("role-seeded");
        let restored: ExperimentPlan = serde_json::from_value(explicit).unwrap();
        assert_eq!(
            serde_json::to_vec(&restored).unwrap(),
            serde_json::to_vec(&plan).unwrap()
        );
    }

    #[test]
    fn seat_seeded_configuration_has_a_distinct_identity() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../assets/ai-diagnostics/smoke-plan.json");
        let registry = MapRegistry::load_checked_in().unwrap();
        let mut plan = read_plan(&path).unwrap();
        let role = plan.materialize(&path, &registry).unwrap().manifest;
        plan.agent_seed_protocol = AgentSeedProtocol::SeatSeeded;
        let seat = plan.materialize(&path, &registry).unwrap().manifest;
        assert_ne!(
            role.experiment_plan_fingerprint,
            seat.experiment_plan_fingerprint
        );
        assert_ne!(
            role.configuration_fingerprint,
            seat.configuration_fingerprint
        );
        assert_eq!(
            seat.seed_derivation.agent_seed_protocol,
            AgentSeedProtocol::SeatSeeded
        );
    }
}
