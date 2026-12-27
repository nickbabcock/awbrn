//! The agents, weakest first.
//!
//! Each one implements [`Agent`](crate::Agent) and nothing else, which is what
//! lets an arena play any of them against any other.
//!
//! [`random`] draws a legal play uniformly. It is the floor: an agent that
//! cannot beat it is not an agent yet. [`greedy`] scores every legal play and
//! takes the best one, against a weighting that puts capture first.

mod forest;
pub mod move_policy;
pub mod move_policy2;
pub mod random;
pub mod strategic;

pub mod greedy;

pub(crate) use greedy::Noise;
pub(crate) use greedy::strike;
pub use greedy::{
    GreedyAgent, GreedyAttackBreakdown, GreedyScoreBreakdown, ScoredOrder, ScoredOrders, Weights,
    order_candidate_id,
};
pub use random::RandomAgent;
pub use strategic::StrategicAgent;
