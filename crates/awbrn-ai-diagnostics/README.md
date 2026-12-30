# AI diagnostics

The diagnostics tool runs paired AI experiments from a plan. The plan is user
input. The tool resolves every agent, map, limit, and model before it writes a
manifest.

## Map inputs and run outputs

`assets/maps/<AWBW ID>.json` contains the map data in compact JSON.
`assets/ai-diagnostics/maps.json` selects the default diagnostic maps. Each
entry records its AWBW ID, name, source file, source factions, and category
labels. The source files in this registry are relative to `assets/maps`.
The registry can also set `fog` for a match. Category labels record imported
metadata; they do not set match settings.

The loader preserves the source setup and assigns canonical seats by AWBW
country turn order. It computes map dimensions, property records, initial
units, and fingerprints from the map data. These derived facts are not
stored in a second source manifest.

Run manifests record the computed source and normalized fingerprints. The
runner checks those identities when it resumes a run. Archived map manifests
can still supply expected fingerprints, but new registry entries omit them.
Tests check first-mover assignment, property ownership, and initial units.

## Run a plan

```text
cargo run -p awbrn-ai-diagnostics --bin ai-diagnostics -- \
  run --plan assets/ai-diagnostics/smoke-plan.json --output target/ai-smoke
```

The run always writes the manifest, append-only event log, match rows,
reduction, and performance output. The plan can also request outcome features,
producer usability, review, and verification.

Use the checked-in small plan for a smoke run.

## Parallel workers

The `run` command plays matches on parallel workers. Set `AWBRN_AI_JOBS` to
change the worker count. The default is the number of cores. The runner
keeps at most one uncommitted match per worker. Parallel workers write event
rows to temporary files in the output directory. The files are removed when
their handles close, including after an error or panic. A single worker writes
rows directly to the event log. The runner commits each match in the sequential
order, so the event
log and all derived outputs do not change with the worker count. Turn times
include the effect of other workers on the same host.

## Run a sequential development test

```text
cargo run --release -p awbrn-ai-diagnostics --bin ai-diagnostics -- \
  sprt --plan assets/ai-diagnostics/sprt/planner-v9-vs-v8-move-fixed280.json \
  --output target/planner-v9 [--jobs 8]
```

The `sprt` command retains its name but uses bounded betting evidence.
One pair is two games on one map with one seed and swapped seats. The
runner checks for a decision after each complete round of maps. Each map
has the same weight. It stops at `max_pairs` if no decision occurs.

The default hypotheses are a mean pair differential at most `0` (H0) and
at least `+0.05` (H1). The default error rates are `alpha = beta = 0.05`.
Evidence against H0 must reach `1 / alpha`; evidence against H1 must reach
`1 / beta`. Bets use only previous rounds. The bounds require independent
fresh seed samples with an expected round mean that meets the hypothesis.
Repeated tuning on the same seeds does not provide these guarantees.
See [the bounded betting method](https://arxiv.org/abs/2010.09686).

The schema 3 result records the method, plan, Git source state, map
fingerprints, both log evidence values, every pair, and complete-turn timing.
Each game also records planner counters when its agent supplies them.
Schema 2 results remain readable. A fixed run that ends with a partial map
round retains the decision from its last complete round. Direct calls to
`run_sprt` do not require Git and leave the optional source record empty.
Its normal interval
is descriptive; it has no 95% coverage guarantee after a sequential stop.
Set `"stop_early": false` for a fixed-size run. Very small error rates alone
do not force a fixed-size run. Historical schema 1 results used a different
stopping rule. A clean day-limit exit scores as a draw. Invalid commands or
other missing outcomes stop the run with an error.

The plan's `node_budget` bounds the lines of a planner. Its rollouts do not
spend it. Use `256` to match the Medium and Hard profiles, which use
`planner-v8-move` and `planner-v10`. A budget of `1` scores only the seed turn.
Use a new run directory after a policy or budget change.

Use sequential runs for development. Keep the frozen gate and the sealed
holdout for a release decision.

### Compare a candidate with the Hard profile

Three plans compare a candidate with the profile `ai-hard-v5`, with an agent
built again in each turn as the host does:

- `candidate-vs-hard-clear.json`: two seats without fog, 14 development maps.
- `candidate-vs-hard-fog.json`: the same maps in fog.
- `candidate-vs-hard-multiplayer.json`: maps for five and six seats, no teams.

Copy a plan, and change its candidate, `run_id` and `run_seed`. The candidate
in the file is the planner of Hard itself, so its differential is zero. Both
sides have the same work threshold unless the candidate sets `turn_work`. The
command prints the simulated greedy decisions of each side and the most in one
turn. Compare those, not the turn times.

With `"multiplayer": true`, the map IDs name files in `assets/maps` with three
or more factions. The candidate plays seats 0, 2, 4 and the baseline the
others, and the second game swaps the sides. A game goes to the side that has
the winner. This measures a planner against rivals of both kinds, not a single
candidate among baselines.

### Examine some games of a run again

Copy the plan of a run and add `"pair_indices": [17, 203]` to play pairs 17
and 203 again with their maps and seeds. Such a run does not stop early, and
it does not measure strength.

Add `--trace <folder>` to the `sprt` command to write one JSON Lines file
for each game: a snapshot at the start of each turn and the changes of each
command (`src/sprt_trace.rs`). Use a new folder outside the worktree for each
run. The trace does not change the games, but do not compare the turn times
of a traced run. A game of 35 days on a development map writes about
0.4 MB.

## Score the fog memory

The fog memory (`awbrn_ai::fog`) remembers enemy units that go out of sight
and estimates the enemy properties and army value. The `fog-accuracy` command
plays fog matches from an SPRT plan and compares the memory of each seat with
the true state at the start of each turn:

```text
cargo run --release -p awbrn-ai-diagnostics --bin ai-diagnostics -- \
  fog-accuracy --plan assets/ai-diagnostics/sprt/planner-v9-vs-v8-move-fog-fixed280.json \
  --output target/fog-accuracy [--games 28] [--jobs N]
```

The command always sets fog on. Game `n` uses map `n` of the plan in turn.
The output `fog-accuracy.json` has one row for each sample and a summary for
each range of days. The summary compares the ledger estimate of the enemy
army with the old rule that the enemy army equals our army now. It also
compares the property estimate with the count of properties seen as
enemy-owned. The true state is used only for this score.

The Hard profile uses the memory in fog matches of two seats. Set
`"fog_memory": false` in a planner of a plan to turn it off. Without fog or
with more seats, the memory does not change the commands. The policy uses
only enemy positions known in the current own turn. The planner models hidden
properties with full capture points, for the last owner seen, or neutral if no
owner was seen, and it gives each enemy an infantry far out of sight, so a
kill of the last visible unit is not a win by rout. A host that builds the
agent again in each turn keeps the memory for one turn only.

`planner-v9` with the memory against `planner-v9` without it, in fog and at the
same work threshold. Mean pair differential with the descriptive 95% half
width:

| Seats | Maps | Pairs | Score |
| --- | --- | --- | --- |
| Two | 7 Fog of War maps, SPRT that accepted a gain | 119 | +0.458 ± 0.121 |
| Two | 21 development maps, independent fixed runs | 154 | +0.357 ± 0.106 |
| Five and six | 4 maps, all runs | 144 | −0.021 ± 0.083 |

The gain is for two seats. With more seats there was none, and on one map a
decision took far more work, so the memory is off there. The planner without
the reserve infantry scored 0.232 ± 0.171 less in 56 pairs of two seats.
Memory of enemy units over several turns, which needs a host that keeps the
memory, showed no clear gain in 28 pairs. `crates/awbrn-ai/research` has the
measurements of an earlier planner.

## Measure turn time

Run `mise run ai:timing` on an idle host for native turn times of the Hard
profile. To measure Wasm turn times with Node and V8, run:

```text
rustup target add wasm32-wasip1
cargo build --release -p awbrn-ai-diagnostics --example planner_timing \
  --target wasm32-wasip1
node scripts/run-wasi.mjs \
  target/wasm32-wasip1/release/examples/planner_timing.wasm . \
  /w/assets/ai-diagnostics/global-league-pool/manifest.json 1 hard
```

The timing example plays on one thread: one pair per map for two seats,
against fixed Hard, then one game with the planner in every seat on each of
four maps for five and six seats, which have the longest turns. `medium`
measures the Medium profile, and a last argument `fog` plays the games in
fog. Compare work counts between builds before
comparing times. Host load affects elapsed
time. Measure the service host before setting a runtime requirement.
Wall-clock limits are excluded from CI; tests check deterministic work limits.

## The planners

The Medium profile seats `planner-v8-move`, which adds the move model
(`assets/ai-diagnostics/move-policy/README.md`) to `planner-v8`, and the
Hard profile seats `planner-v10` (below). The experiments that were not kept
are in `crates/awbrn-ai/diagnostics/experiments-not-kept.md`.
`planner-v8`, the common base of the two, has:

- one plan of at most 198 nodes, so plans set a node budget of 256;
- the build model fitted to human builds
  (`assets/ai-diagnostics/build-policy/README.md`), with a term for the
  attack range that the commander adds to indirect units (Grit buys more
  of them, Max fewer);
- the commander effects: the capture bonus in the capture estimates, and
  the day-to-day attack, defense and range in the threat maps;
- the power policy: save the meter for the super power as human players of
  the commander do, use a power first and try later positions, and use a
  power that lets units act again last (`awbrn_ai::power`);
- the firing positions of indirect units;
- the ferry of spare capturers to properties they cannot reach on foot;
- the march plan for a power that takes a property in one capture (Sami's
  super power).

The host builds a new agent for each turn (`awbrn_server::play_ai_turn`). Set
`"rebuild_agent_each_turn": true` in a plan to do the same: each agent is
built again at the start of each own turn, from a seed of its agent seed and
the day. The march plan of `planner-v8` keeps a log of the meter
over the own turns, so its play in a host is the play with this option.

The source fingerprint of a plan reads every untracked file that
`.gitignore` does not exclude. It reads each file in chunks, and it records
a file above 32 MiB by its size only. `.gitignore` excludes the build
directories `target-*/` at the top of the worktree. Put other build
directories outside the worktree.

## Measure planner-v9

`planner-v9` (configuration `v9`) is `planner-v8` with the tree move model
and the next-unit model in its greedy policy
(`assets/ai-diagnostics/move-policy2/README.md`), the contest of decisive
captures (`planner/contest.rs`), and a rollout check of three turns in place
of one (`awbrn_ai::planner::RolloutConfig`).

The plans `planner-v9-vs-v8-move-fixed280.json` and
`planner-v9-vs-v8-move-fog-fixed280.json` compare it with `planner-v8-move`
on the 14 development maps, day limit 35, node budget 256. The Sami runs
set `"commanders": ["sami", "sami"]` and the run seed 2026111418002 without
fog and 2026111418004 in fog. Mean pair differential with the descriptive 95% half width;
no command was invalid:

| Games | Commander | Pairs | Score |
| --- | --- | --- | --- |
| Without fog | Andy | 280 | +0.604 ± 0.068 |
| Without fog | Sami | 280 | +0.514 ± 0.069 |
| Fog | Andy | 280 | +0.529 ± 0.071 |
| Fog | Sami | 280 | +0.545 ± 0.065 |

These runs, and those of `planner-v8-move` against `planner-v8`, had no work
threshold, so their plans set `"turn_work": 0`.

`planner-v9` also fires missile silos and walks units to them
(`planner/silo.rs`). Set `"silos": false` to turn that off, as the plans of the
runs above do. They came before it, on maps with no loaded silo, where it does
not change the commands. Only two checked-in maps have loaded silos, 36927 and
178597, and no Global League map does. On those two, `planner-v9` with silos
scored +0.292 ± 0.176 against `planner-v9` without them (24 pairs, no fog). On 12
other maps with spent silos loaded again, it scored +0.583 ± 0.153 without
fog and +0.385 ± 0.138 in fog (48 pairs each).

A decision takes several times as long as one of `planner-v8-move`;
`planner_timing <manifest> <pairs> v9` measures it.

## Measure planner-v10

`planner-v10` (configuration `v10`) is `planner-v9` with another search in a
match of two seats (`planner/search.rs`). Turns sampled from the greedy policy
with noise join the lines. All lines play one rollout turn, and only the best
play three. The units of one area at a time then play again, and the best line
keeps each change that the rollouts prefer (`refine`). A fitted position value
(below) scores each turn. A plan uses at most half of the work left in the turn,
and it goes on after a small luck roll and, without fog, after a build or a
kill. In larger matches it plays as `planner-v9`. The Hard profile
(`ai-hard-v5`) seats it.

Before `refine`, `planner-v10` had a larger race (14 sampled turns, 16 lines and
6 finalists), no limit for each plan, and new plans after many builds and kills.
Points of the present planner against that one, with the standard error, and the
native mean time of a turn over that of the earlier one in the same run. The
settings were screened on other run seeds:

| Maps | Commanders | Run seed | Pairs | Points | Time |
| --- | --- | --- | --- | --- | --- |
| 14 development, no fog | Andy, Andy | 2026122911001 | 280 | 66.6% ± 1.9 | 0.99 |
| 14 development, fog | Andy, Andy | 2026122913002 | 280 | 66.7% ± 2.0 | 1.51 |
| 7 final, no fog | Andy, Andy | 2026122912001 | 84 | 66.1% ± 3.5 | 0.99 |
| 4 final, fog | Andy, Andy | 2026122912002 | 84 | 58.3% ± 3.6 | 1.38 |
| 14 development, no fog | Max, Sami | 2026122912003 | 56 | 66.5% ± 3.6 | 1.04 |
| 14 development, fog | Hawke, Sasha | 2026122912004 | 56 | 67.4% ± 4.7 | 1.48 |

The final maps are those of the test below, so they were not new here.

The final test of the earlier `planner-v10` against `planner-v9` ran on 7 maps
without fog and 4 Fog of War maps of the Global League holdout, which no fit or
choice of `planner-v10` used. The first two rows are the plans
`planner-v10-vs-v9-fixed140.json` and `planner-v10-vs-v9-fog-fixed140.json`. The
other rows are the first plan with 28 pairs, the `commanders` and the `run_seed`
of the row. Mean pair differential with the descriptive 95% half width, and the
native mean time of a complete turn over that of `planner-v9` in the same run;
no command was invalid:

| Games | Commanders | Run seed | Pairs | Score | Time |
| --- | --- | --- | --- | --- | --- |
| Without fog | Andy, Andy | 2514972303580 | 140 | +0.750 ± 0.075 | 0.58 |
| Fog | Andy, Andy | 2514087524473 | 140 | +0.839 ± 0.060 | 0.60 |
| Without fog | Max, Sami | 2514993412473 | 28 | +0.643 ± 0.181 | 0.58 |
| Without fog | Hawke, Sasha | 2516504255387 | 28 | +0.607 ± 0.210 | 0.60 |
| Without fog | Grit, Sturm | 2516144080554 | 28 | +0.143 ± 0.166 | 0.53 |
| Without fog | Eagle, Kanbei | 2514759885437 | 28 | −0.036 ± 0.070 | 0.58 |

The same plans ran once before, with an earlier fit of the position value:
+0.686 ± 0.091 without fog and +0.864 ± 0.060 in fog.

Each planner plays each commander once in a pair. The last two pairings show
no clear gain: Sturm won 50 of 56 games and Kanbei 55 of 56, whichever planner
played them. These maps are now used, so do not use them for a final
test again.

## Fit the position value

`planner-v10` scores the rollouts of a match of two seats with small networks
(`awbrn_ai::position_value`, `assets/ai-diagnostics/position-value/value.bin`)
in place of the score of human replays. The value of a rollout is the mean over
its turns.

The data comes from self-play without fog: the greedy policy plays itself with
the noise of a sampled turn. In some turns it also plays on from other sampled
turns, as the race does, and their positions get the result. The maps are 89
public AWBW maps for two seats, none of them in the Global League pool and most
of them not in this repository. Put them in a directory as `<id>.json`, and run
nine processes, `i` from 0 to 8:

```text
cargo build --release -p awbrn-ai-diagnostics --example selfplay
target/release/examples/selfplay <maps> <ids,..> <data>/g$i.pos ${i}00000 2800
mise run ai:fit:value -- value.bin value.rows <data>/g?.pos
```

Set `"position_value": "<file>"` in a planner of a plan to play another fit.
`value.rows` has rows of the fit for the test of the Rust network. The present
file came from the maps below, in this order. Its data gave the playouts that
end in a draw a label from their value, where `selfplay` now gives 0. That was
at most 0.6% of the positions of playouts in earlier data of the same kind.

```text
107315,107389,107495,111121,116119,118575,121735,126720,128648,131227,133055,
133121,133605,133723,136301,137039,140314,142560,143619,146461,146471,146968,
147529,148080,150039,151656,151870,151871,151877,153152,153972,154666,156616,
157164,157601,163134,163313,163726,164657,164756,164885,168563,170381,172158,
174556,174768,178597,181576,181746,187833,187835,28759,30765,36927,45557,
48596,51208,52866,53437,56354,57364,58205,58436,58631,58897,58930,59589,61222,
61748,62344,66571,66616,67073,69659,70292,72841,73021,76582,76604,76744,79404,
79493,80184,82543,82950,85639,90379,90948,96502
```

## Bound the turn time

Cloudflare stops a Worker that computes too long, and a Worker cannot read
the time while it computes. So a work threshold bounds a turn by its simulated
greedy decisions (`turn_work` of `PlannerConfig`). After it, the greedy policy
plays the rest of the turn.

| Planner | Decisions |
| --- | --- |
| `planner-v8-move` | 20,000 |
| `planner-v9` | 8,000 |
| `planner-v10` | 8,000 |

Before `planner-v10`, `planner-v9` had 16,000 with two seats, and the plans that
compare against it set that.

The values of `planner-v8-move` and `planner-v9` come from the most expensive
turns of games of `planner-v9` with no threshold: the planner in every seat on
the maps for five and six seats, and against fixed Hard on the development
maps. Those turns took up to 73 s and 25 s of CPU time in Wasm under Node, on an
i7-14700 that was busy with other work. The time follows the work. A simulation
that has started finishes, and no turn passed the threshold by more than 200
decisions. With two seats, `planner-v10` at 8,000 scored +0.007 ± 0.029 against
itself at 16,000. Its race can pass the threshold by the last two rollout turns
of the seed and six lines: by about 200 decisions at most in the final test.
Both figures are of the earlier `planner-v10`. The present one has three such
lines, and it can also pass the threshold by one try on the best line.

With the thresholds, `planner_timing` in Wasm on the same machine, with little
other work, took these CPU seconds for each turn of one game to day 35:

| Profile | Map | Seats | Fog | Median | p95 | Longest |
| --- | --- | --- | --- | --- | --- | --- |
| Hard | 162795 | 5 | no | 0.52 | 4.27 | 5.34 |
| Hard | 168602 | 5 | no | 1.89 | 3.57 | 4.05 |
| Hard | 108806 | 6 | no | 1.40 | 3.30 | 3.73 |
| Hard | 186800 | 6 | no | 0.14 | 2.97 | 3.56 |
| Hard | 162795 | 5 | yes | 0.07 | 6.22 | 10.10 |
| Hard | 168602 | 5 | yes | 0.47 | 4.18 | 5.44 |
| Hard | 108806 | 6 | yes | 0.21 | 3.19 | 4.79 |
| Hard | 186800 | 6 | yes | 0.02 | 2.88 | 5.77 |
| Medium | 162795 | 5 | no | 0.10 | 1.76 | 2.84 |
| Medium | 168602 | 5 | no | 0.07 | 1.96 | 2.84 |
| Medium | 108806 | 6 | no | 0.11 | 1.76 | 2.98 |
| Medium | 186800 | 6 | no | 0.03 | 1.14 | 2.96 |
| Medium | 162795 | 5 | yes | 0.01 | 2.96 | 4.41 |
| Medium | 168602 | 5 | yes | 0.01 | 0.16 | 0.70 |
| Medium | 108806 | 6 | yes | 0.03 | 0.95 | 1.49 |
| Medium | 186800 | 6 | yes | 0.00 | 0.67 | 4.20 |

In the longest turns, one decision of Hard took 0.4 to 0.7 ms without fog and
up to 1.2 ms in fog, and one of Medium at most 0.22 ms. On the development
maps, for two seats, the longest turn of `planner-v9` was 6.38 s, at 0.4 ms for
each decision. The most in 16 consecutive turns was 64 s.

On the same maps without fog, also in Wasm, the turns of the earlier
`planner-v10` with the present fit took 0.29 s on average, 0.80 s at p95 and
1.54 s at most (one pair for each map). In a later run on a busier host, where
the earlier one took 0.48 s on average without fog and 0.33 s in fog, the
present one took 0.51 s and 0.38 s. The longest turns of the present one were
2.15 s and 2.56 s, against 3.27 s and 1.87 s.

The times of Hard in the table are of `planner-v9`, before its fog memory. With
more than two seats, Hard plays as `planner-v9`. In one fog game on each of five
two-seat maps, the memory raised the Wasm instructions for one decision by about
14% on average, from 12% less to 44% more by map. The seconds were not measured
again on a quiet host. Other games keep their cost.

Compare times only from a quiet host: the same games took up to five times as
long while other builds and tests ran. The work counts do not change.

The plans `planner-v9-capped-vs-uncapped-fixed140.json` and
`planner-v8-move-capped-vs-uncapped-fixed56.json` measure what the thresholds
cost with two seats: each planner against itself with no threshold, on the 14
development maps, Andy, no fog, with an agent built again in each turn. Mean
pair differential with the descriptive 95% half width:

| Planner | Threshold | Pairs | Score |
| --- | --- | --- | --- |
| `planner-v8-move` | 20,000 | 56 | 0, every pair level |
| `planner-v9` | 8,000 | 56 | −0.134 ± 0.159 |
| `planner-v9` | 16,000 | 140 | −0.039 ± 0.078 |

The first `planner-v9` run led to the higher threshold for two seats, so the
last run has new seeds. The first one is its plan with `"turn_work": 8000` in
the candidate and the run seed 2026122200001. Both intervals of `planner-v9`
include zero, so neither run proves a loss, but the last one does not rule out
a loss of up to about 0.12: 210 of its 280 games reached the threshold in some
turn. The 56 pairs are the first 56 of longer runs, stopped for time. No run
had fog or a commander other than Andy.

There is no measure of the cost with more than two seats, where the threshold
stops far more turns.

## Analyze and resume

```text
ai-diagnostics analyze --run target/ai-smoke --analysis outcome-features
ai-diagnostics analyze --run target/ai-smoke --analysis producer-usability
ai-diagnostics review --output target/ai-smoke
ai-diagnostics verify --output target/ai-smoke
```

The event log is the source of truth. The `analyze` command first rebuilds the
core derived files from it. Completed matches are skipped on resume. The
manifest must match the plan and source state that started the run. The event
log remains append-only.

Plans do not contain source provenance overrides. The runner records the Git
revision, dirty state, and a source fingerprint. A dirty source fingerprint
includes the tracked working-tree diff and the contents of untracked files.
The fingerprint is part of the manifest identity, so a changed source state
cannot resume an existing run.

Feature analysis records authoritative and fog-visible features in separate
views. It reports early, middle, and late turns, grouped pair-level validation,
map-level intervals, the corpus fingerprint, and the exact reduced model.
Threat features are post-hoc in the authoritative view. Only fog-visible
features can support a live policy.

Producer usability is a diagnostics-only stage. Add
`"producer-usability"` to a plan's `analyses` and provide its
`producer_usability` fixture and threshold settings. Both sides of this plan
must use the same accepted agent configuration. The decision record uses the
separate labels `production-property-count-v1` and `producer-usability-v1` for
the diagnostic comparison.

The manifest stores the materialized producer plan. Reanalysis loads those
settings from the manifest. The stage writes scenario, performance, behavior,
and decision artifacts. It also keeps a disabled-control event log and checks
command and event fingerprints against the enabled run. It does not change
evaluator scores, candidate generation, greedy repair, search, or selected
commands. The producer fields in `feature-analysis/features.jsonl` are the
corpus-level record and are reused by the producer stage.

## Add a candidate

Add an `AgentSpec` variant in the diagnostics crate. Validate all fields,
resolve all files, include every behavior-changing value in the identity, and
add materialization and smoke tests. Keep experimental policy code in this
crate. Do not add experimental fields to `AiProfile`.

## Promotion gate

Do not promote a candidate because an outcome model predicts completed games.
Require a fresh paired experiment with independent seeds and maps, complete
coverage, stable pair-level uncertainty, no invalid-command regression, and a
runtime result that is acceptable for the target. Review the action-selection
result against the locked baseline before changing a production profile.

## Agent seed protocol

Set `"agent_seed_protocol": "seat-seeded"` in a new experiment plan to give
each physical seat the same agent random stream in both games of a pair.
This permits a comparison of policy changes with fixed seat streams.

If the field is absent, the runner uses `role-seeded`: the candidate uses
stream 0 and the baseline uses stream 1 in both games. The default field is
omitted from plan and manifest JSON. The existing plan identity and seed
assignment stay the same. A seat-based plan records its protocol in the
manifest and includes it in the configuration fingerprint. Use a new run
directory when the protocol changes.

SPRT plans accept the same `agent_seed_protocol` field. The SPRT result records
a seat-based protocol. Old SPRT plans and results use role-based seeds. Both
runners use the same seed assignment with one or more workers.

Use `assets/ai-diagnostics/sprt/planner-seat-seeded-smoke.json` to check the
planner with seat-based seeds. Its two pairs and two-day limit test the run
path only. They do not measure match strength. Historical results require
the original source revision and plans.
