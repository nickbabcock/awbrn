//! Measure planner turn time on one thread, for native and Wasm builds.
//!
//! The server runs the AI in Wasm on one thread, and Cloudflare stops a
//! Worker that computes too long. This program plays whole games, one at a
//! time, and prints the distribution of complete planner turn times, the
//! turn time for each decision of [`PlannerConfig::turn_work`], and the most
//! time in 16 consecutive planner turns of one game (a server wake plays at
//! most 16 AI turns).
//!
//! It plays two groups of maps:
//!
//! - the development maps for two seats, the planner against fixed Hard
//!   (`ai-hard-v2`), one game from each seat;
//! - maps for five and six seats ([`CROWDED_MAPS`]) with the planner in every
//!   seat and no teams. Their turns are the longest that a match has.
//!
//! As in a match, each turn has a new agent. Build it for `wasm32-wasip1` and
//! run it under Node to measure Wasm time on V8, the engine of a Worker. Build
//! it natively to get the ratio for the same games. The work counts must be
//! equal in the two builds.
//!
//! `medium` and `hard` are the planners that those profiles seat. The other
//! modes name a planner configuration.
//!
//! ```text
//! cargo build --release -p awbrn-ai-diagnostics --example planner_timing \
//!   --target wasm32-wasip1
//! node scripts/run-wasi.mjs \
//!   target/wasm32-wasip1/release/examples/planner_timing.wasm . \
//!   /w/assets/ai-diagnostics/global-league-pool/manifest.json 1 hard
//! ```
//!
//! Usage: `planner_timing <manifest> <pairs-per-map> <medium|hard|v2|v3|v4|v5|v6|v6-canonical|v7|v8|v8-move|v9> [map-id] [fog]`
//!
//! With `fog`, the games are played in fog.

use awbrn_ai::agent::Agent;
use awbrn_ai::baseline::BaselineConfig;
use awbrn_ai::harness::run_agent_turn;
use awbrn_ai::planner::{PlannerAgent, PlannerConfig};
use awbrn_ai::profile::{HARD, HARD_V2, MEDIUM};
use awbrn_ai::rng::Rng;
use awbrn_ai_diagnostics::{MapManifest, MapRegistry};
use awbrn_game::{GameSetup, MatchSeed, PlayerSetup, state_from_setup};
use awbrn_map::{AwbrnMap, AwbwMap};
use awvm::semantic::{Match, State};

const MAPS: [u32; 14] = [
    159501, 77060, 69201, 180298, 126428, 166877, 133665, 172238, 182023, 132144, 160882, 173362,
    169069, 169382,
];
/// The maps for five and six seats: the map ID, the seats and the map.
const CROWDED_MAPS: [(u32, usize, &str); 4] = [
    (162795, 5, include_str!("../../../assets/maps/162795.json")),
    (168602, 5, include_str!("../../../assets/maps/168602.json")),
    (108806, 6, include_str!("../../../assets/maps/108806.json")),
    (186800, 6, include_str!("../../../assets/maps/186800.json")),
];
const RUN_SEED: u64 = 0x7a11_0002;
const DAYS: u64 = 35;

const USAGE: &str = "usage: planner_timing <manifest> <pairs-per-map> <medium|hard|v2|v3|v4|v5|v6|v6-canonical|v7|v8|v8-move|v9> [map-id] [fog]";

/// One complete planner turn.
struct Turn {
    nanos: u64,
    work: u64,
}

/// The planner turns of one group of maps.
#[derive(Default)]
struct Group {
    turns: Vec<Turn>,
    plans: u64,
    fallbacks: u64,
    most_in_16: u64,
}

fn main() {
    let arguments: Vec<String> = std::env::args().collect();
    let [_, manifest, pairs, mode, selected @ ..] = arguments.as_slice() else {
        eprintln!("{USAGE}");
        std::process::exit(2);
    };
    let (fog, selected) = match selected {
        [rest @ .., last] if last == "fog" => (true, rest),
        rest => (false, rest),
    };
    let selected = match selected {
        [] => None,
        [map] => {
            let map = map.parse::<u32>().expect("map ID is a number");
            assert!(
                MAPS.contains(&map) || CROWDED_MAPS.iter().any(|(id, ..)| *id == map),
                "map ID is in the timing set"
            );
            Some(map)
        }
        _ => panic!("expected at most one map ID"),
    };
    let is_selected = |map: u32| selected.is_none_or(|selected| selected == map);
    let pairs: std::num::NonZeroUsize = pairs.parse().expect("pairs must be positive");
    let config = match mode.as_str() {
        "medium" => MEDIUM.planner.expect("Medium seats a planner"),
        "hard" => HARD.planner.expect("Hard seats a planner"),
        "v2" => PlannerConfig::V2,
        "v3" => PlannerConfig::V3,
        "v4" => PlannerConfig::V4,
        "v5" => PlannerConfig::V5,
        "v6" => PlannerConfig::V6,
        "v6-canonical" => PlannerConfig::V6_CANONICAL,
        "v7" => PlannerConfig::V7,
        "v8" => PlannerConfig::V8,
        "v8-move" => PlannerConfig::V8_MOVE,
        "v9" => PlannerConfig::V9,
        other => panic!("unknown mode {other}"),
    };
    let registry = MapRegistry::load(&MapManifest::read(manifest).expect("manifest reads"))
        .expect("maps load");

    let mut two_seat = Group::default();
    for map_id in MAPS.into_iter().filter(|map| is_selected(*map)) {
        let map = registry.get(map_id).expect("map is in the manifest");
        for pair in 0..pairs.get() {
            let match_seed = match_seed(map_id, pair);
            for planner_seat in 0..2 {
                let mut state = map.state(match_seed).expect("state builds");
                state.settings.fog = fog;
                let name = format!("map {map_id} pair {pair} seat {planner_seat}");
                two_seat.play(&name, state, match_seed, config, |seat| {
                    seat == planner_seat
                });
            }
        }
    }
    let mut crowded = Group::default();
    for (map_id, seats, map) in CROWDED_MAPS.into_iter().filter(|map| is_selected(map.0)) {
        for pair in 0..pairs.get() {
            let match_seed = match_seed(map_id, pair);
            let state = crowded_state(map, seats, fog, match_seed);
            let name = format!("map {map_id} game {pair}");
            crowded.play(&name, state, match_seed, config, |_| true);
        }
    }
    two_seat.report(config.identifier, "two seats");
    crowded.report(config.identifier, "five and six seats");
}

fn match_seed(map_id: u32, pair: usize) -> u64 {
    Rng::mix(RUN_SEED ^ (u64::from(map_id) << 32) ^ pair as u64)
}

/// The first day of a map with every seat on its own.
fn crowded_state(map: &str, seats: usize, fog: bool, seed: u64) -> State {
    let map = AwbwMap::parse_json(map.as_bytes()).expect("the map parses");
    let players = map
        .slot_factions(seats)
        .into_iter()
        .map(|faction| PlayerSetup {
            faction,
            team: None,
            starting_funds: 0,
            co: awbrn_types::Co::Andy,
        })
        .collect();
    state_from_setup(&GameSetup {
        map: AwbrnMap::from_map(&map),
        players,
        fog_enabled: fog,
        rng_seed: MatchSeed::from_u64(seed),
        unit_bans: Vec::new(),
        lab_units: Vec::new(),
    })
    .expect("state builds")
}

impl Group {
    /// Play one game, with the planner in the seats that `plans` names and
    /// fixed Hard in the others.
    fn play(
        &mut self,
        name: &str,
        mut state: State,
        match_seed: u64,
        config: PlannerConfig,
        plans: impl Fn(usize) -> bool,
    ) {
        state.settings.day_limit = Some(DAYS);
        let mut entropy = Rng::from_seed(BaselineConfig::LOCKED.entropy_seed(match_seed));
        let first = self.turns.len();
        let mut commands = 0;
        while matches!(state.match_state, Match::Active { .. }) && state.turn.day <= DAYS {
            let seat = state
                .players
                .seat(&state.turn.active_player)
                .expect("the active player has a seat")
                .get();
            let seed = HARD.turn_seed(match_seed, seat, state.turn.day);
            let mut planner = plans(seat).then(|| PlannerAgent::with_config(seed, config));
            let mut fixed = HARD_V2.agent(seed);
            let agent: &mut dyn Agent = match planner.as_mut() {
                Some(planner) => planner,
                None => &mut *fixed,
            };
            agent.start_match();
            let result = run_agent_turn(state, agent, &mut entropy, HARD.node_budget())
                .expect("the turn plays");
            commands += result.commands.len();
            state = result.state;
            if let Some(planner) = planner {
                let stats = planner.stats();
                self.plans += stats.plans;
                self.fallbacks += stats.fallbacks;
                self.turns.push(Turn {
                    nanos: result.total_nanos,
                    work: stats.work,
                });
            }
        }
        let turns = &self.turns[first..];
        self.most_in_16 = turns
            .windows(16.min(turns.len()).max(1))
            .map(|window| window.iter().map(|turn| turn.nanos).sum())
            .fold(self.most_in_16, u64::max);
        eprintln!(
            "{name}: {} days, {commands} commands, work {}, planner turn ms {:?}",
            state.turn.day,
            turns.iter().map(|turn| turn.work).sum::<u64>(),
            turns
                .iter()
                .map(|turn| turn.nanos / 1_000_000)
                .collect::<Vec<_>>()
        );
    }

    fn report(&mut self, planner: &str, maps: &str) {
        if self.turns.is_empty() {
            return;
        }
        let nanos: u64 = self.turns.iter().map(|turn| turn.nanos).sum();
        let work: u64 = self.turns.iter().map(|turn| turn.work).sum();
        let most_work = self.turns.iter().map(|turn| turn.work).max().unwrap_or(0);
        self.turns.sort_unstable_by_key(|turn| turn.nanos);
        let turns = &self.turns;
        let seconds = |nanos: u64| nanos as f64 / 1e9;
        let at = |q: f64| {
            let index = (turns.len() as f64 * q) as usize;
            seconds(turns[index.min(turns.len() - 1)].nanos)
        };
        let over = |limit: f64| {
            turns
                .iter()
                .filter(|turn| seconds(turn.nanos) > limit)
                .count()
        };
        let longest = &turns[turns.len() - 1];
        println!(
            "{planner}, {maps}: turns {} median {:.2} s p95 {:.2} s p99 {:.2} s max {:.2} s; >10 s {}, >30 s {}",
            turns.len(),
            at(0.5),
            at(0.95),
            at(0.99),
            seconds(longest.nanos),
            over(10.0),
            over(30.0),
        );
        println!(
            "  most in 16 consecutive turns {:.2} s; plans {}, greedy fallback decisions {}",
            seconds(self.most_in_16),
            self.plans,
            self.fallbacks,
        );
        println!(
            "  work {work} decisions, most in one turn {most_work}, {:.0} us for each decision, {:.0} us in the longest turn ({} decisions)",
            nanos as f64 / work.max(1) as f64 / 1e3,
            longest.nanos as f64 / longest.work.max(1) as f64 / 1e3,
            longest.work,
        );
    }
}
