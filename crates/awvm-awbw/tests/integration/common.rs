//! Helpers shared by the integration suites.

use std::collections::BTreeMap;
use std::io::BufWriter;
use std::path::{Path, PathBuf};

use awbw_replay::AwbwReplay;
use awvm_awbw::{RecordedAdapter, RecordedTransition};
use highway::HighwayHash;
use rayon::prelude::*;

/// Hash `bytes` with an explicit length frame so concatenated inputs cannot
/// collide with a differently split pair.
pub fn append_framed(hasher: &mut highway::HighwayHasher, bytes: &[u8]) {
    let length = u64::try_from(bytes.len()).expect("serialized length fits u64");
    hasher.append(&length.to_le_bytes());
    hasher.append(bytes);
}

/// Hash `value`'s JSON encoding without materializing it.
///
/// Serializing into the hasher keeps the same framing as [`append_framed`] --
/// the byte count is known once the value is written -- while avoiding the
/// buffer entirely. These suites hash gigabytes of observations, so that
/// buffer was pure allocation churn.
pub fn append_framed_json(hasher: &mut highway::HighwayHasher, value: &impl serde::Serialize) {
    // Buffered: the hasher is much faster over a few large blocks than over the
    // many small writes serde_json emits.
    let mut writer = BufWriter::with_capacity(0x8000, CountingHasher { hasher, written: 0 });
    serde_json::to_writer(&mut writer, value).expect("observations serialize as JSON");
    let Ok(counter) = writer.into_inner() else {
        unreachable!("hashing a serialized observation cannot fail");
    };
    let written = counter.written;
    let length = u64::try_from(written).expect("serialized length fits u64");
    hasher.append(&length.to_le_bytes());
}

struct CountingHasher<'a> {
    hasher: &'a mut highway::HighwayHasher,
    written: usize,
}

impl std::io::Write for CountingHasher<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.hasher.append(buf);
        self.written += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Where each area strike the transition reports landed, and how far it
/// reached.
pub fn area_strikes(
    transition: &awvm_awbw::RecordedTransition,
) -> Vec<(awvm::semantic::Pos, usize)> {
    transition
        .recorded_events()
        .iter()
        .filter_map(|event| match event {
            awvm::event::Event::AreaStrikeResolved { center, radius, .. } => {
                Some((*center, *radius))
            }
            _ => None,
        })
        .collect()
}

/// Begin each turn that starts at action `index`, as a reader of the archive
/// does before it takes that action. A turn that an `End` already passed to
/// has begun, and gives no transition.
pub fn begin_turns(
    replay: &AwbwReplay,
    adapter: &mut RecordedAdapter,
    index: usize,
) -> Vec<RecordedTransition> {
    turns_starting_at(replay, index)
        .filter_map(|turn| adapter.begin_turn(&replay.games[turn]).unwrap())
        .collect()
}

/// The turns that start at action `index`, after the first turn.
pub fn turns_starting_at(replay: &AwbwReplay, index: usize) -> std::ops::Range<usize> {
    let first = replay.turn_starts.partition_point(|start| *start < index);
    let end = replay.turn_starts.partition_point(|start| *start <= index);
    first.max(1)..end.min(replay.games.len()).max(first.max(1))
}

/// Read every archived game on rayon's pool, by file name.
///
/// The pool is sized to the machine rather than to the archive: a thread per
/// replay oversubscribes once the archive outgrows the core count, and every
/// in-flight replay holds a parsed archive and its adapter state, so peak
/// memory would grow with the archive instead of with the pool. Replays vary
/// in length by an order of magnitude, so the work stealing also matters --
/// a static partition would strand workers behind the longest games.
pub fn replay_archives_in_parallel<T: Send>(
    read: impl Fn(&Path) -> T + Sync,
) -> BTreeMap<String, T> {
    std::fs::read_dir(workspace_path("assets/replays"))
        .expect("the replay archive is readable")
        .map(|entry| entry.expect("replay archive entries are readable").path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "zip"))
        .collect::<Vec<_>>()
        .par_iter()
        .map(|path| (archive_name(path), read(path)))
        .collect()
}

pub fn archive_name(path: &Path) -> String {
    path.file_name()
        .expect("a replay path names a file")
        .to_string_lossy()
        .into_owned()
}

pub fn map_path(file_name: &str) -> PathBuf {
    workspace_path("assets/maps").join(file_name)
}

pub fn replay_path(file_name: &str) -> PathBuf {
    workspace_path("assets/replays").join(file_name)
}

pub fn workspace_path(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(relative)
}
