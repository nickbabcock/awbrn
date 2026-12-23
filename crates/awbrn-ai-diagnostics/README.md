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

Use the checked-in small plan for a smoke run. Use
`search-production-multimap-plan.json` for the saved search experiment. Search,
learned, and tactical agents are diagnostics candidates. They are not player
profiles.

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
  sprt --plan assets/ai-diagnostics/sprt/planner-v1-vs-hard.json \
  --output target/sprt-planner-v1 [--jobs 8]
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

The planner respects the plan's `node_budget`, including reply evaluations.
Use `256` to match the Medium and Hard profiles, which use `planner-v8-move`
and `planner-v9`.
`planner-v3` uses at most 16 evaluations, so a budget of `32` does not change
it. A budget of `1` scores only the seed turn. Use a new run directory after a
policy or budget change.

Use sequential runs for development. Keep the frozen gate and the sealed
holdout for a release decision.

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
  fog-accuracy --plan assets/ai-diagnostics/sprt/planner-v6-fog-state-dev-fixed56.json \
  --output target/fog-accuracy [--games 28] [--jobs N]
```

The command always sets fog on. Game `n` uses map `n` of the plan in turn.
The output `fog-accuracy.json` has one row for each sample and a summary for
each range of days. The summary compares the ledger estimate of the enemy
army with the old rule that the enemy army equals our army now. It also
compares the property estimate with the count of properties seen as
enemy-owned. The true state is used only for this score.

The plan `planner-v6-fog-state-dev-fixed56.json` compares `planner-v6-fog`
with `planner-v6` on the 14 development maps with fog on. It uses 56 pairs
and no early stop. Without fog, `planner-v6-fog` plays the same commands as
`planner-v6`. Diagnostics average threat over the possible positions of
each tracked unit. The policy uses only enemy positions known in the current
own turn.
Production uses the v6 estimate of enemy composition.
The income ledger remains available for diagnostics. It does not set build
scores.

The planner models hidden properties with full capture points. It uses the
last owner seen, or neutral ownership if no owner was seen. It projects each
predicted position through the player's view before comparing it with the
next observation. These steps let capture rollouts complete and keep an
expected loss of sight from causing a new plan. The plan
`planner-v6-fog-state-dev-fixed56.json` tests this position model against v6
on new development seeds.

## Measure planner strength and turn time

Run the fixed comparison of the final `planner-v6` against `planner-v4`, the
production baseline before this stack:

```text
cargo run --release -p awbrn-ai-diagnostics --bin ai-diagnostics -- \
  sprt --plan assets/ai-diagnostics/sprt/planner-v6-vs-v4-fixed280.json \
  --output target/planner-v6-comparison
```

The [corrected comparison](../../assets/ai-diagnostics/sprt/results/planner-v6-vs-v4-fixed280-summary.json)
completed 280 pairs with a mean pair differential of +0.2679 and a descriptive
95% half-width of 0.0757. There were no invalid commands. Each of the 14
development maps has 20 pairs. The run uses fresh seat seeds. It does not
provide a map holdout result. The sequential decision remains inconclusive
at the configured error rates of 1e-9.

The [earlier v6 summary](../../assets/ai-diagnostics/sprt/results/planner-v6-vs-v5-fixed280-summary.json)
used twice the fitted bank value. It records the old score. It does not
measure the corrected score. The corrected model stores the bank coefficient
per fund. The live score uses half the difference between the two bank terms.

Run the fixed comparison of `planner-v5` against `planner-v4`:

```text
cargo run --release -p awbrn-ai-diagnostics --bin ai-diagnostics -- \
  sprt --plan assets/ai-diagnostics/sprt/planner-v5-vs-v4-fixed280.json \
  --output target/planner-v5-comparison
```

`planner-v5` adds two changes to `planner-v4`. A power plan uses a legal
commander power before all other orders, and the Hard policy plays the rest of
the turn. The scoring `HARD_V3_CONFIG` adds a build floor, so a factory is
not left empty while the funds can buy a unit. This configuration is an intermediate step. Use the final `planner-v6`
comparison against `planner-v4` for the production decision.

The plan `planner-v4-vs-v3-fixed280.json` records the earlier comparison of
`planner-v4` against `planner-v3`. Each plan plays 280 pairs on 14 development
maps. Each plan uses both seats, a 35-day limit, and 32 evaluations per
planning call. The
[archived summary](../../assets/ai-diagnostics/sprt/results/planner-v4-review-summary.json)
records the source, inputs, results, and timing environment. The
[summary of the `planner-v3` promotion](../../assets/ai-diagnostics/sprt/results/hard-v3-review-summary.json)
records the earlier comparison against `ai-hard-v2`. Its plan was removed
with the profile `ai-hard-v3`. These maps have been used
in development. Their results do not supply holdout evidence.

The replay regression tests in `crates/awbrn-ai/tests/replay_regressions.rs`
play positions from a match that a person won against the Hard profile. They
are fast tactical checks. They do not replace a paired experiment.

The [corrected v6 timing record](../../assets/ai-diagnostics/sprt/results/planner-v6-timing.json)
measures 715 turns on one thread. Native p95 is 1,136.6 ms. Wasm p95 under
Node 24.14.1 and V8 is 1,599.1 ms. The work counts and game lengths match.
These measurements use a local virtual machine. They do not measure the
service host.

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

## Measure planner-v8

The Medium profile seats `planner-v8-move`, which adds the move model
(`assets/ai-diagnostics/move-policy/README.md`) to `planner-v8`, and the
Hard profile seats `planner-v9` (below). The experiments that were
not kept are in `crates/awbrn-ai/diagnostics/experiments-not-kept.md`.
`planner-v8` is `planner-v7` with:

- the wider search of `planner-v7-wide`: no work threshold (`planner-v8-move`
  has one, see "Bound the turn time"), and about four times the plans and
  reply checks. One plan uses at most 215 nodes, so its
  plans set a node budget of 256;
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

The plans compare `planner-v8` with `planner-v7` on the 14 development maps
with a day limit of 35:

- `planner-v8-vs-v7-fixed280.json`: the Andy mirror, 280 pairs.
- `planner-v8-vs-v7-<commander>-fixed56.json`: the mirrors of Drake, Eagle,
  Grit, Kindle, Lash, Max and Sami, 56 pairs each.
- `planner-v8-vs-v7-fog-fixed56.json`: the Andy mirror in fog, 56 pairs.
- `planner-v8-vs-v7-rebuilt-fixed280.json` and
  `planner-v8-vs-v7-sami-rebuilt-fixed56.json`: the Andy and Sami mirrors with
  an agent built again in each turn, as the host does (see below).

```text
cargo run --release -p awbrn-ai-diagnostics --bin ai-diagnostics -- \
  sprt --plan assets/ai-diagnostics/sprt/planner-v8-vs-v7-fixed280.json \
  --output target/planner-v8
```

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
of the Hard reply check (`awbrn_ai::planner::RolloutConfig`). The Hard
profile (`ai-hard-v5`) seats it.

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

A decision takes several times as long as one of `planner-v8-move`;
`planner_timing <manifest> <pairs> hard` measures it.

## Bound the turn time

Cloudflare stops a Worker that computes too long, and a Worker cannot read
the time while it computes. So a work threshold bounds a turn by its simulated
greedy decisions (`turn_work` and `duel_turn_work` of `PlannerConfig`). After
it, the greedy policy plays the rest of the turn.

| Planner | Two seats | More seats |
| --- | --- | --- |
| `planner-v8-move` | 20,000 | 20,000 |
| `planner-v9` | 16,000 | 8,000 |

The values come from the most expensive turns of games of `planner-v9` with no
threshold: the planner in every seat on the maps for five and six seats, and
against fixed Hard on the development maps. Those turns took up to 73 s and
25 s of CPU time in Wasm under Node, on an i7-14700 that was busy with other
work. The time follows the work. A simulation that has started finishes, and
no turn passed the threshold by more than 200 decisions.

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
maps, for two seats, the longest turn of Hard was 6.38 s, at 0.4 ms for each
decision. The most in 16 consecutive turns was 64 s.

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
stops far more turns: the SPRT runner seats two agents.

## Run a search budget sweep

```text
cargo run -p awbrn-ai-diagnostics --bin ai-diagnostics -- \
  search-sweep --plan assets/ai-diagnostics/search-budget-sweep-plan.json \
  --output target/ai-search-sweep
```

The search budget sweep holds the evaluator, maps, seeds, and reply policy fixed.
It compares sequential-quota and round-robin allocation at 4, 16, 64, and 256
nodes. It uses separate tuning and evaluation seed sets. The output contains
`search-coverage-matrix.json`, `budget-sweep.json`, `scenario-reachability.json`,
and `search-sweep-decision.json` with a Markdown rendering beside the JSON record.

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

Model files are resolved as safe paths relative to the plan. Their content,
not their path, enters the agent identity. A non-converged or insufficient
corpus cannot enter a learned candidate.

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

Use `assets/ai-diagnostics/sprt/planner-v3-seat-seeded-smoke.json` to check the
planner with seat-based seeds. Its two pairs and two-day limit test the run
path only. They do not measure match strength. Historical results require
the original source revision and plans.
