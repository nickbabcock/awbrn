//! The baseline-backed strategic agent.
//!
//! This agent has a separate identity and configuration. It delegates choices
//! to the greedy baseline and supports the common agent lifecycle.

use awvm::semantic::{Observation, ObservedEvent};

use crate::agent::{Agent, AgentTiming, NodeBudget, Play};
use crate::baseline::BaselineConfig;

use super::GreedyAgent;

/// A strategic agent backed by a greedy baseline.
#[derive(Debug)]
pub struct StrategicAgent {
    config: BaselineConfig,
    baseline: GreedyAgent,
}

impl StrategicAgent {
    /// Build the agent from the locked baseline configuration.
    pub const fn from_seed(seed: u64) -> Self {
        Self::with_config(seed, BaselineConfig::LOCKED)
    }

    /// Build the agent with an explicit configuration.
    pub const fn with_config(seed: u64, config: BaselineConfig) -> Self {
        Self {
            config,
            baseline: config.build_greedy(seed),
        }
    }

    /// Return the configuration used by this agent.
    pub const fn config(&self) -> BaselineConfig {
        self.config
    }
}

impl Agent for StrategicAgent {
    fn act(&mut self, view: &Observation, budget: NodeBudget) -> Option<Play> {
        self.baseline.act(view, budget)
    }

    fn observe(&mut self, events: &[ObservedEvent]) {
        self.baseline.observe(events);
    }

    fn start_match(&mut self) {
        self.baseline.start_match();
    }

    fn start_turn(&mut self, view: &Observation) {
        self.baseline.start_turn(view);
    }

    fn refresh(&mut self, view: &Observation) {
        self.baseline.refresh(view);
    }

    fn reject(&mut self, view: &Observation) {
        self.baseline.reject(view);
    }

    fn timing(&self) -> Option<AgentTiming> {
        Some(AgentTiming::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::arena;
    use crate::rng::Rng;
    use awvm::semantic::{AwbwVisibility, observe};

    #[test]
    fn delegating_agent_matches_baseline_for_one_decision() {
        let state = arena(false, 1);
        let view = observe(&AwbwVisibility, &state, &state.turn.active_player)
            .expect("the baseline test position is observable");
        let seed = Rng::mix(7);
        let mut strategic = StrategicAgent::from_seed(seed);
        let mut baseline = BaselineConfig::LOCKED.build_greedy(seed);

        assert_eq!(
            strategic.act(&view, BaselineConfig::LOCKED.node_budget),
            baseline.act(&view, BaselineConfig::LOCKED.node_budget)
        );
        assert_eq!(
            strategic.config().identifier,
            BaselineConfig::LOCKED.identifier
        );
    }
}
