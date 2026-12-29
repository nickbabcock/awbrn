# Experiments that were not kept

These experiments for `planner-v8` (November 2026) were neutral or negative.
Do not repeat them without a new reason. A result is the mean pair
differential with the descriptive 95% half width, Andy mirror, 14
development maps, 280 pairs, unless the item tells otherwise. A gain below
about +0.1 on one run is not proven until new seeds or a holdout agree.
`human-v1` is the first build model, which `human-v2a` replaced; it is not
in the repository.

Against the wide search with build model `human-v1`:

- Counter veto on the kind of the build model: +0.009 ± 0.033; strict
  +0.018 ± 0.041. Human players build the vetoed b-copter in 49 of 52 rows.
- Indirect tactics, first version: +0.021 ± 0.028; Grit mirror
  −0.009 ± 0.047.
- Build rules nearer to the human mix of kinds: −0.127 ± 0.081; sampling at
  temperature 1 about −0.23.
- Build model v2 on 20,682 rows without the reserved tournament maps:
  −0.127 ± 0.079, with the same held-out top-1 as `human-v1`. Held-out
  accuracy on human builds does not predict game strength.
- Lead push on top of the ferry: no gain.
- First-contact tactics: a trace study found no policy fault (the bot takes
  88% to 94% of the attacks with a positive value).

Against the wide search with `human-v1` and the ferry:

- Wider search again (limits doubled): +0.014 ± 0.074, 30% more turn time.
- Joint purchases over the turn: −0.014 ± 0.074.
- Build model `human-v3` with generic commander features: +0.015 ± 0.060
  against `human-v2a` (167 pairs). Human builds cannot teach commander
  adaptation: in the corpus the range changes only for Max, and there are no
  Grit games.

Against later configurations:

- Two earlier rules for the position of a power in the turn: worse for
  Eagle.
- Headquarters guard: neutral (map 169382 +0.05).
- Build term from all commander effects (attack, defense, range, movement):
  Grit mirror +0.491, +0.384, +0.393 at strengths 1.5, 3, 5 against +0.384
  without it (56 pairs). With the threat terms it helped Grit, but Sami lost
  −0.277 ± 0.193 (56 pairs), because `human-v2a` already reads attack and
  defense. `planner-v8` uses the range-only term.

Against `planner-v7`:

- Joint orders (not the current `planner-v8`): +0.029 ± 0.060.
- Repair plans: −0.078 ± 0.110 (103 pairs); second version pooled
  +0.013 ± 0.040 (560 pairs).
- Lab as headquarters on maps without one: −0.021 ± 0.045.
- Leaf score fitted to self-play games of v7: −0.186 ± 0.076. A better
  outcome predictor on the games of one policy is not a better planning
  score.
- Day-limit tile term: +0.005 ± 0.012. Build-swap plans: −0.130 ± 0.078.
- Human Cups 3 to 4 refit with a tile margin as the leaf score:
  +0.054 ± 0.048 on development maps (560 pairs), −0.004 ± 0.067 on the
  holdout.
- Three-turn rollouts in the reply check: +0.129 ± 0.074, but
  +0.007 ± 0.110 (135 pairs) against the same work allowance with one reply.
  The gain probably came from the extra work. A gain from the depth is not
  proven.
- The search agent at a large budget: its budget did not bind, and it lost
  4 of 4 short games to v7.

Against `planner-v9` in games of five and six seats (December 2026), at the
same work limit. Placement compares each candidate seat with each baseline
seat: who stays in longer, then who holds more properties. The range is −1
to +1.

- Every rival in the position value (the square root of the summed squares of
  the rival strengths, in place of the strongest rival alone): placement
  +0.037 ± 0.059, win differential +0.094 ± 0.133 (48 pairs on two held-out
  maps). A gain is not proven, and the code was not kept.
- The sum of the rival strengths: placement −0.171 ± 0.182 (12 pairs).

For `planner-v10` with two seats before it improved its best line (`refine`,
December 2026), Andy mirror, no fog unless told, 84 to 153 pairs with new seeds
for each run. A time is the turn time over that of `planner-v10` without the
change:

- 24 sampled turns, 24 lines and 8 finalists: +0.033 ± 0.112 at 1.35. Noise of
  0.6: +0.007 ± 0.109.
- The human score beside the position value: +0.039 ± 0.104.
- Linear weights over the move features from self-play: +0.020 ± 0.111.
- A work threshold of 4,000: −0.108 ± 0.080 at 0.89.
- In fog, half the lines of a plan without fog, not a third: +0.058 ± 0.131 at
  1.19.

Changes tried on the way to `refine`, against the same `planner-v10`, as points
with the standard error, 84 pairs unless told. `pace` is the limit of half of the
work left for each plan, and `renames` lets a plan go on after a build or a kill:

- `refine` 100 alone: 60.7% ± 3.6 at 1.87. The first plan left no work for later
  ones, so the greedy policy played 5.8 orders of a turn. With `pace`: 74.1% ±
  3.0 at 1.69.
- `refine` 100, `pace` and `renames` with the larger race: 66.7% ± 2.0 at 1.24,
  and 68.9% ± 1.8 at 2.04 in fog (280 pairs each). The smaller race
  that `planner-v10` now has scores about the same in less time.
- `refine` 100 and `pace` with a work threshold of 4,000: 47.6% ± 3.4 at 0.90.
- `renames` alone: 41.1% ± 3.6 at 0.58.
- `pace` and a race of 32 sampled turns, 36 lines, 12 finalists, 6 kill plans
  and 6 reroutes: 54.2% ± 3.7 at 1.63, and 61.3% ± 3.3 at 1.52 in fog.
- In fog, 6 sampled turns and `refine` 12: 51.3% ± 2.0 at 1.01 (280 pairs).

Against an earlier `planner-v10` without the sampled turns:

- A new plan after each small luck roll: 0.000 ± 0.108 at 1.31.
- A build model improved by self-play, with the linear weights:
  +0.036 ± 0.119, and −0.375 ± 0.211 with five and six seats.
- The last 100 trees of the move model fitted to orders of the planner:
  −0.021 ± 0.116.

Lines that change one build of the seed plan scored −0.44 (9 pairs, stopped
early), although greedy rollouts of 5 and 14 turns valued them above the seed
plan. So such rollouts do not measure builds.
