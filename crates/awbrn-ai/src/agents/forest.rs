//! The highest score of a set of rows in a tree ensemble, without a walk of
//! every tree for every row.
//!
//! The rows of one decision differ in few features, and those have few
//! values. So the rows go through each tree together, as a set of bits:
//!
//! 1. For each split of the ensemble, find the rows that go left. The splits
//!    of a feature are in order of their thresholds, so this is one search
//!    for each value of the feature and one pass over its splits.
//! 2. Take the row sets of all the trees down one level at a time. A set that
//!    a split divides becomes two sets. This loop has no branch that depends
//!    on the data.
//! 3. Add the value of each leaf to the rows that reach it, as fixed-point
//!    integers.
//!
//! The integers can differ from the exact sum by less than the number of
//! trees, in units of the last place. When a row is that close to the best
//! one, the exact sums decide.

/// The bounds that the arrays below have, so that no index needs a check.
/// The models have at most 500 trees of depth 6 and 7,145 distinct splits.
const DEPTH: usize = Forest::DEPTH;
const TREES: usize = 512;
const LEAVES: usize = TREES << DEPTH;
const SPLITS: usize = 8192;

/// The most rows that one pass takes, one bit each.
const LANES: usize = 32;

/// The number of slots for the last choices.
const CHOICES: usize = 4096;

/// The thresholds of one feature.
#[derive(Clone, Debug, PartialEq)]
struct Splits {
    feature: usize,
    /// The first entry of the feature in the split table. The entries are
    /// the splits in order, and one that is never read.
    first: usize,
    /// In ascending order.
    thresholds: Vec<f32>,
}

/// An ensemble in the layout of the passes.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Forest {
    trees: usize,
    /// The features with splits.
    splits: Vec<Splits>,
    /// For each level, the split table entry of each node: the nodes of a
    /// level, tree by tree. The children of node `n` are `2n` and `2n + 1` of
    /// the next level.
    levels: [Vec<u16>; DEPTH],
    /// The leaves, tree by tree, in fixed point.
    leaves: Vec<i32>,
    /// The start of each [`rows_key`], which tells the forests apart.
    seed: u64,
    /// The fixed-point units of one.
    scale: f64,
}

/// The working memory of [`Forest::best`], for any number of forests.
#[derive(Debug, Default)]
pub(super) struct ForestBuffers {
    /// The rows that go left at each split. The last entry is the split that
    /// every row passes to the left.
    table: Vec<u32>,
    columns: Vec<[f32; LANES]>,
    /// The row sets at the nodes of a level, and of the next.
    sets: Vec<[u32; 2]>,
    next: Vec<[u32; 2]>,
    scores: Vec<i32>,
    /// The last choices by [`rows_key`]. The planner tries one position in
    /// several lines, where a unit often has the same orders.
    choices: Vec<(u64, usize)>,
}

impl ForestBuffers {
    pub(super) const fn new() -> Self {
        Self {
            table: Vec::new(),
            columns: Vec::new(),
            sets: Vec::new(),
            next: Vec::new(),
            scores: Vec::new(),
            choices: Vec::new(),
        }
    }

    fn prepare(&mut self, features: usize) {
        self.table.resize(SPLITS, u32::MAX);
        if self.columns.len() < features {
            self.columns.resize(features, [0.0; LANES]);
        }
        self.sets.resize(LEAVES, [0; 2]);
        self.next.resize(LEAVES, [0; 2]);
        self.choices.resize(CHOICES, (0, 0));
    }
}

impl Forest {
    /// The depth of every tree.
    pub(super) const DEPTH: usize = 6;

    /// Build the forest from complete trees of depth [`DEPTH`]: the feature
    /// and threshold of each inner node and the leaves, in level order. A
    /// node with an infinite threshold sends every row left.
    pub(super) fn new(
        features: usize,
        nodes: &[(u16, f32)],
        leaves: &[f64],
    ) -> Result<Self, String> {
        let inner = (1 << DEPTH) - 1;
        let trees = nodes.len() / inner;
        if trees > TREES || leaves.len() != trees << DEPTH {
            return Err("the model has too many trees".into());
        }
        let mut thresholds = vec![Vec::new(); features];
        for (feature, threshold) in nodes {
            if *threshold != f32::INFINITY {
                thresholds[usize::from(*feature)].push(*threshold);
            }
        }
        let mut splits = Vec::new();
        let mut first = 0;
        for (feature, mut thresholds) in thresholds.into_iter().enumerate() {
            // Adding zero makes a negative zero positive.
            thresholds.iter_mut().for_each(|value| *value += 0.0);
            thresholds.sort_by(f32::total_cmp);
            thresholds.dedup();
            if thresholds.is_empty() {
                continue;
            }
            let entries = thresholds.len() + 1;
            splits.push(Splits {
                feature,
                first,
                thresholds,
            });
            first += entries;
        }
        if first >= SPLITS {
            return Err("the model has too many splits".into());
        }
        let mut of_feature = vec![None; features];
        for split in &splits {
            of_feature[split.feature] = Some(split);
        }
        let entry = |(feature, threshold): (u16, f32)| {
            if threshold == f32::INFINITY {
                return (SPLITS - 1) as u16;
            }
            let split = of_feature[usize::from(feature)].expect("a feature of a node has splits");
            let at = split.thresholds.partition_point(|value| *value < threshold);
            (split.first + at) as u16
        };
        let levels = std::array::from_fn(|level| {
            let mut out: Vec<u16> = nodes
                .chunks_exact(inner)
                .flat_map(|tree| &tree[(1 << level) - 1..(2 << level) - 1])
                .map(|node| entry(*node))
                .collect();
            out.resize(TREES << level, (SPLITS - 1) as u16);
            out
        });
        // No sum of leaves, or difference of two sums, overflows.
        let most: f64 = leaves
            .chunks_exact(inner + 1)
            .map(|tree| {
                tree.iter()
                    .fold(0.0, |most: f64, leaf| most.max(leaf.abs()))
            })
            .sum();
        let scale = 2.0_f64.powi(29 - (most.max(1.0).log2().ceil() as i32));
        let seed = leaves
            .iter()
            .fold(0, |hash, leaf| mix(hash, leaf.to_bits()));
        let mut leaves: Vec<i32> = leaves
            .iter()
            .map(|leaf| (leaf * scale).round() as i32)
            .collect();
        leaves.resize(LEAVES, 0);
        Ok(Self {
            trees,
            splits,
            levels,
            leaves,
            seed,
            scale,
        })
    }

    /// The first row with the highest score. `exact` gives the exact
    /// score of the trees for a row, and `noise` a value that adds to it.
    pub(super) fn best<const N: usize>(
        &self,
        rows: &[[f32; N]],
        exact: impl Fn(&[f32; N]) -> f64,
        noise: Option<impl Fn(usize) -> f64>,
        buffers: &mut ForestBuffers,
    ) -> Option<usize> {
        if rows.len() < 2 {
            return (!rows.is_empty()).then_some(0);
        }
        buffers.prepare(N);
        if let Some(noise) = noise {
            return self.choose(rows, exact, noise, buffers);
        }
        let key = rows_key(self.seed, rows);
        let slot = key as usize % CHOICES;
        let (known, choice) = buffers.choices[slot];
        if known == key {
            return Some(choice);
        }
        let choice = self.choose(rows, exact, |_| 0.0, buffers)?;
        buffers.choices[slot] = (key, choice);
        Some(choice)
    }

    /// [`Self::best`] for rows that are not among the last choices.
    fn choose<const N: usize>(
        &self,
        rows: &[[f32; N]],
        exact: impl Fn(&[f32; N]) -> f64,
        noise: impl Fn(usize) -> f64,
        buffers: &mut ForestBuffers,
    ) -> Option<usize> {
        self.score(rows, buffers);
        for (row, score) in buffers.scores.iter_mut().enumerate() {
            *score = score.saturating_add((noise(row) * self.scale).round() as i32);
        }
        let scores = &buffers.scores;
        let high = *scores.iter().max()?;
        // Each of two sums is off by at most half a unit for each tree and for
        // the noise, and the exact sums round by far less than one unit.
        let close = |row: &usize| high.saturating_sub(scores[*row]) <= self.trees as i32 + 2;
        let mut near = (0..rows.len()).filter(close);
        let first = near.next()?;
        let Some(second) = near.next() else {
            return Some(first);
        };
        let mut chosen = (first, exact(&rows[first]) + noise(first));
        for row in std::iter::once(second).chain(near) {
            let score = exact(&rows[row]) + noise(row);
            if score > chosen.1 {
                chosen = (row, score);
            }
        }
        Some(chosen.0)
    }

    /// Put the fixed-point score of each row in the buffers.
    fn score<const N: usize>(&self, rows: &[[f32; N]], buffers: &mut ForestBuffers) {
        debug_assert!(
            rows.iter().flatten().all(|value| value.is_finite()),
            "a feature is not finite"
        );
        buffers.scores.clear();
        for rows in rows.chunks(LANES) {
            self.split(rows, buffers);
            let ForestBuffers {
                table,
                sets,
                next,
                scores,
                ..
            } = buffers;
            let table = table.first_chunk().expect("the table has every split");
            let mut sets = sets.first_chunk_mut().expect("the sets have every leaf");
            let mut next = next.first_chunk_mut().expect("the sets have every leaf");
            let all = u32::MAX >> (LANES - rows.len());
            for (tree, set) in sets[..self.trees].iter_mut().enumerate() {
                *set = [tree as u32, all];
            }
            let mut count = self.trees;
            for nodes in &self.levels {
                count = descend(table, nodes, &sets[..count], next);
                std::mem::swap(&mut sets, &mut next);
            }
            let sums = add_leaves(&self.leaves, &sets[..count], rows.len());
            scores.extend_from_slice(&sums[..rows.len()]);
        }
    }

    /// Set the split table for `rows`.
    fn split<const N: usize>(&self, rows: &[[f32; N]], buffers: &mut ForestBuffers) {
        let count = rows.len();
        let columns: &mut [[f32; LANES]; N] = buffers
            .columns
            .first_chunk_mut()
            .expect("there is a column for each feature");
        for (lane, row) in rows.iter().enumerate().take(LANES) {
            for (column, value) in columns.iter_mut().zip(row) {
                column[lane] = *value;
            }
        }
        for split in &self.splits {
            let entries = &mut buffers.table[split.first..=split.first + split.thresholds.len()];
            let column = &columns[split.feature][..count];
            let entry_of = |value| split.thresholds.partition_point(|at| *at < value);
            // Most features have one value in all rows.
            let first = column[0].to_bits();
            let differ = column
                .iter()
                .fold(0, |bits, x| bits | (x.to_bits() ^ first));
            if differ == 0 {
                let (right, left) = entries.split_at_mut(entry_of(column[0]));
                right.fill(0);
                left.fill(u32::MAX);
                continue;
            }
            entries.fill(0);
            for (row, value) in column.iter().enumerate() {
                entries[entry_of(*value)] |= 1 << row;
            }
            let mut rows = 0;
            for entry in entries {
                rows |= *entry;
                *entry = rows;
            }
        }
    }
}

/// A 64-bit hash of the rows, equal on every platform. Each value is mixed
/// before it joins a lane: small feature values differ in a few high bits,
/// which one multiplication does not spread.
fn rows_key<const N: usize>(seed: u64, rows: &[[f32; N]]) -> u64 {
    // Independent lanes let the processor hash them at the same time.
    let mut lanes = [1_u64, 2, 3, 4];
    for row in rows {
        let (parts, rest) = row.as_chunks::<8>();
        for part in parts {
            for (lane, [low, high]) in lanes.iter_mut().zip(part.as_chunks().0) {
                let value = u64::from(low.to_bits()) | u64::from(high.to_bits()) << 32;
                *lane = mix(*lane, value);
            }
        }
        for value in rest {
            lanes[1] = mix(lanes[1], u64::from(value.to_bits()));
        }
    }
    let hash = lanes.into_iter().fold(seed ^ rows.len() as u64, mix);
    // The low bits of a product depend only on low bits, and they name the
    // slot. Zero is the key of an empty slot.
    (hash ^ hash >> 32).max(1)
}

fn mix(hash: u64, value: u64) -> u64 {
    const FACTOR: u64 = 0x9e37_79b9_7f4a_7c15;
    let value = value.wrapping_mul(FACTOR);
    let value = (value ^ value >> 32).wrapping_mul(FACTOR);
    (hash.rotate_left(23) ^ value).wrapping_mul(FACTOR)
}

/// Take the row sets at the nodes of a level to the next level. Return the
/// number of sets there. The sets stay in the order of the trees.
#[inline(never)]
fn descend(
    table: &[u32; SPLITS],
    nodes: &[u16],
    sets: &[[u32; 2]],
    next: &mut [[u32; 2]; LEAVES],
) -> usize {
    let mut count = 0;
    for &[node, set] in sets {
        let entry = nodes[node as usize];
        let left = set & table[usize::from(entry) % SPLITS];
        let right = set ^ left;
        next[count % LEAVES] = [2 * node, left];
        count += usize::from(left != 0);
        next[count % LEAVES] = [2 * node + 1, right];
        count += usize::from(right != 0);
    }
    count
}

/// Add the value of each leaf to the rows that reach it.
fn add_leaves(leaves: &[i32], sets: &[[u32; 2]], rows: usize) -> [i32; LANES] {
    match rows.div_ceil(4) {
        1 => add_lanes::<1>(leaves, sets),
        2 => add_lanes::<2>(leaves, sets),
        3 => add_lanes::<3>(leaves, sets),
        4 => add_lanes::<4>(leaves, sets),
        5 => add_lanes::<5>(leaves, sets),
        6 => add_lanes::<6>(leaves, sets),
        7 => add_lanes::<7>(leaves, sets),
        _ => add_lanes::<8>(leaves, sets),
    }
}

/// [`add_leaves`] for `FOURS` times four rows. The compiler makes one vector
/// addition of each four, so the Wasm build asks for its vectors here. This
/// turns on SIMD for the whole server module.
#[cfg_attr(target_arch = "wasm32", target_feature(enable = "simd128"))]
#[inline(never)]
fn add_lanes<const FOURS: usize>(leaves: &[i32], sets: &[[u32; 2]]) -> [i32; LANES] {
    /// All bits of each lane whose bit is set in the index.
    static MASKS: [[i32; 4]; 16] = {
        let mut masks = [[0; 4]; 16];
        let mut index = 0;
        while index < 64 {
            masks[index / 4][index % 4] = -(((index / 4) >> (index % 4) & 1) as i32);
            index += 1;
        }
        masks
    };
    let leaves: &[i32; LEAVES] = leaves.try_into().expect("the forest has every leaf");
    let mut sums = [[0_i32; 4]; FOURS];
    for &[leaf, set] in sets {
        let value = leaves[leaf as usize % LEAVES];
        for (four, sums) in sums.iter_mut().enumerate() {
            let mask = &MASKS[(set >> (4 * four)) as usize % 16];
            for (sum, mask) in sums.iter_mut().zip(mask) {
                *sum = sum.wrapping_add(value & mask);
            }
        }
    }
    let mut out = [0; LANES];
    out[..4 * FOURS].copy_from_slice(sums.as_flattened());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    /// Rows that differ in two or three small numbers have different keys.
    /// Without the mix of each value, a sign and a 2 that becomes a 3 cancel.
    #[test]
    fn small_changes_of_two_features_change_the_key() {
        const VALUES: [f32; 8] = [0.0, 1.0, -1.0, 2.0, 3.0, 4.0, 5.0, 1.75];
        let mut keys = HashSet::new();
        let mut cases = 0;
        for first in 0..8 {
            for second in first + 1..28 {
                for (left, right) in VALUES
                    .into_iter()
                    .flat_map(|left| VALUES.map(|right| (left, right)))
                {
                    let mut row = [6.0_f32; 28];
                    row[first] = left;
                    row[second] = right;
                    keys.insert(rows_key(0, &[row]));
                    cases += 1;
                }
            }
        }
        assert_eq!(keys.len(), cases);
    }
}
