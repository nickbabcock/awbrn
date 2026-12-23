use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;

use awbrn_map::AwbwMapData;
use awbw_replay::{ReplayParser, turn_models::Action};
use awvm_awbw::{LocalCompatibility, RecordedAdapter, diagnose_local_compatibility_until_match};
use highway::{HighwayHash, HighwayHasher, Key};

use crate::common::{begin_turns, map_path, replay_archives_in_parallel};

#[test]
fn archived_actions_have_an_advisory_local_compatibility_report() {
    let mut prefix = Report::new("fog-off pre-power prefix");
    let mut fog_off = Report::new("all fog-off");
    let mut fog = Report::new("all fog");

    for (replay_file, diagnosed) in replay_archives_in_parallel(diagnose_archive) {
        for (index, (action, result)) in diagnosed.actions.iter().enumerate() {
            if diagnosed.fog {
                fog.record(&replay_file, index, action, result);
                continue;
            }
            fog_off.record(&replay_file, index, action, result);
            if index < diagnosed.before_powers {
                prefix.record(&replay_file, index, action, result);
            }
        }
    }

    assert_eq!(prefix.actions, 4_199, "fog-off prefix definition drifted");
    assert_eq!(fog_off.actions, 10_987, "fog-off archive size drifted");
    assert_eq!(fog.actions, 8_129, "fog archive size drifted");
    // The rules refuel only units on the board. AWBW's APC also refuels the
    // cargo of the transport beside it.
    assert_eq!(fog.divergent, ["1391406.zip:754:Supply"]);
    assert_eq!(fog_off.divergent, [""; 0]);

    insta::assert_snapshot!(
        "compatibility_corpus",
        format!(
            "{}\n\n{}\n\n{}",
            prefix.render(),
            fog_off.render(),
            fog.render()
        )
    );
}

/// What the rules make of each action of one archive, in order.
struct Diagnosed {
    fog: bool,
    /// How many actions come before the first power or tag.
    before_powers: usize,
    actions: Vec<(&'static str, LocalCompatibility)>,
}

fn diagnose_archive(replay_path: &Path) -> Diagnosed {
    let replay = ReplayParser::new()
        .parse(&std::fs::read(replay_path).unwrap())
        .unwrap();
    let game = replay.games.first().expect("archived replay has a game");
    let map: AwbwMapData = serde_json::from_slice(
        &std::fs::read(map_path(&format!("{}.json", game.maps_id.as_u32()))).unwrap(),
    )
    .unwrap();
    let mut adapter = RecordedAdapter::new(&replay, &map).unwrap();
    let actions = replay
        .turns
        .iter()
        .enumerate()
        .map(|(index, action)| {
            begin_turns(&replay, &mut adapter, index);
            let prior = adapter.state().clone();
            let transition = adapter.advance(action).unwrap_or_else(|error| {
                panic!(
                    "{} action {index} ({}): {error}",
                    replay_path.display(),
                    action.kind_name()
                )
            });
            let result =
                diagnose_local_compatibility_until_match(&prior, action, transition.post_state());
            (action.kind_name(), result)
        })
        .collect();
    Diagnosed {
        fog: game.fog,
        before_powers: replay
            .turns
            .iter()
            .position(|action| matches!(action, Action::Power(_) | Action::Tag { .. }))
            .unwrap_or(replay.turns.len()),
        actions,
    }
}

struct Report {
    name: &'static str,
    actions: usize,
    classes: [usize; 3],
    by_action: BTreeMap<&'static str, [usize; 3]>,
    insufficient: BTreeMap<String, usize>,
    divergences: BTreeMap<String, usize>,
    samples: BTreeMap<String, Vec<String>>,
    divergent: Vec<String>,
    sequences: BTreeMap<String, HighwayHasher>,
}

impl Report {
    fn new(name: &'static str) -> Self {
        Self {
            name,
            actions: 0,
            classes: [0; 3],
            by_action: BTreeMap::new(),
            insufficient: BTreeMap::new(),
            divergences: BTreeMap::new(),
            samples: BTreeMap::new(),
            divergent: Vec::new(),
            sequences: BTreeMap::new(),
        }
    }

    fn record(
        &mut self,
        replay: &str,
        index: usize,
        action: &'static str,
        result: &LocalCompatibility,
    ) {
        let (class, detail) = match result {
            LocalCompatibility::LocallyCompatible(_) => (0, None),
            LocalCompatibility::LocallyDivergent(divergence) => {
                let detail = if !divergence.first_mismatched_components.is_empty() {
                    format!(
                        "mismatch:{}",
                        divergence.first_mismatched_components.join("+")
                    )
                } else if let Some(rejection) = &divergence.first_rejection {
                    format!(
                        "rejected:{}",
                        rejection.split([' ', '{']).next().unwrap_or(rejection)
                    )
                } else if divergence.first_execution_error.is_some() {
                    "execution-error".into()
                } else {
                    "no-execution".into()
                };
                (1, Some(detail))
            }
            LocalCompatibility::InsufficientReplayData(insufficient) => {
                (2, Some(insufficient_bucket(&insufficient.reason)))
            }
        };
        self.actions += 1;
        self.classes[class] += 1;
        self.by_action.entry(action).or_default()[class] += 1;
        if class == 1 {
            self.divergent.push(format!("{replay}:{index}:{}", action));
        }
        if let Some(detail) = detail {
            let histogram = if class == 1 {
                &mut self.divergences
            } else {
                &mut self.insufficient
            };
            *histogram.entry(detail.clone()).or_default() += 1;
            let sample_key = format!("{}:{detail}", if class == 1 { "D" } else { "I" });
            let samples = self.samples.entry(sample_key).or_default();
            if samples.len() < 3 {
                samples.push(format!("{replay}:{index}:{}", action));
            }
        }

        let hasher = self
            .sequences
            .entry(replay.into())
            .or_insert_with(|| HighwayHasher::new(Key::default()));
        hasher.append(&u64::try_from(index).unwrap().to_le_bytes());
        hasher.append(&[u8::try_from(class).unwrap()]);
    }

    fn render(&self) -> String {
        let mut output = String::new();
        writeln!(output, "[{}]", self.name).unwrap();
        writeln!(
            output,
            "total={} compatible={} divergent={} insufficient={}",
            self.actions, self.classes[0], self.classes[1], self.classes[2]
        )
        .unwrap();
        writeln!(output, "by-action (compatible/divergent/insufficient):").unwrap();
        for (action, counts) in &self.by_action {
            writeln!(
                output,
                "  {action:<10} {:>5}/{:>5}/{:>5}",
                counts[0], counts[1], counts[2]
            )
            .unwrap();
        }
        writeln!(output, "divergence-buckets:").unwrap();
        for (reason, count) in &self.divergences {
            writeln!(output, "  {count:>5} {reason}").unwrap();
        }
        writeln!(output, "insufficient-buckets:").unwrap();
        for (reason, count) in &self.insufficient {
            writeln!(output, "  {count:>5} {reason}").unwrap();
        }
        writeln!(output, "bucket-samples:").unwrap();
        for (bucket, samples) in &self.samples {
            writeln!(output, "  {bucket} {}", samples.join(", ")).unwrap();
        }
        writeln!(output, "per-action-classification-digests:").unwrap();
        for (replay, hasher) in &self.sequences {
            writeln!(output, "  {replay} {:016x}", hasher.clone().finalize64()).unwrap();
        }
        output.pop();
        output
    }
}

fn insufficient_bucket(reason: &str) -> String {
    if reason.contains("has no movement payload") {
        "missing-move".into()
    } else if reason.contains("absent from the graphical pre-state") {
        "unit-absent".into()
    } else if reason.contains("beyond the bounded local candidate set") {
        "broad-exact-hp-dependence".into()
    } else if reason.contains("advisory search limit") {
        "advisory-search-limit".into()
    } else {
        reason.into()
    }
}
