//! Where a match's luck comes from.
//!
//! Every match is keyed by its own secret, a [`MatchSeed`], and every action
//! the match accepts draws from its own ChaCha20 stream under that key: the
//! stream numbered by how many actions came before it. Two things follow.
//!
//! The draws cannot be worked out from the draws already seen. ChaCha20 is a
//! stream cipher, so the luck a seat watched land on earlier attacks says
//! nothing about the luck still to come, nor about the key. A generator that
//! could be run backwards from its output would let a seat that counts the
//! rolls know the next one, and attack only when it is high.
//!
//! An action's draws depend on nothing but the key and where the action sits
//! in the log. A match rebuilt from its log, which reads each action's luck
//! back from the tokens recorded with it and draws nothing, is therefore
//! exactly where the match it rebuilds was, and its next action draws what
//! that one would have.
//!
//! The seed is a secret for as long as the match lasts, and the host never
//! needs to show it to anybody after: playback reads the recorded tokens, not
//! the seed.

use std::fmt;

use chacha20::ChaCha20Rng;
use chacha20::rand_core::{Rng, SeedableRng};

/// The bytes a [`MatchSeed`] is made of.
pub const MATCH_SEED_BYTES: usize = 32;

/// The stream a seat the server plays takes its own seed from.
///
/// Actions number their streams from zero, and no match comes near this many,
/// so the seats' seed is drawn from a stream no action ever draws luck from.
/// What a seat does is seen by everyone, and keeping it on its own stream is
/// what stops it saying anything about the luck.
const AI_STREAM: u64 = u64::MAX;

/// The secret one match's entropy is keyed by.
///
/// `Debug` does not print it, so a setup that is logged does not give it away.
/// There is no `Default`: a match that was given no secret must not quietly
/// play on one that every such match shares.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct MatchSeed([u8; MATCH_SEED_BYTES]);

impl MatchSeed {
    pub const fn from_bytes(bytes: [u8; MATCH_SEED_BYTES]) -> Self {
        Self(bytes)
    }

    /// A seed made from a small number, for tests and tools that want a
    /// repeatable match. A match people play is keyed by 32 random bytes,
    /// which the host makes.
    pub const fn from_u64(value: u64) -> Self {
        let mut bytes = [0; MATCH_SEED_BYTES];
        let little = value.to_le_bytes();
        let mut index = 0;
        while index < little.len() {
            bytes[index] = little[index];
            index += 1;
        }
        Self(bytes)
    }

    /// Read a seed written as 64 lowercase hexadecimal digits, which is how
    /// the host stores it.
    pub fn from_hex(text: &str) -> Result<Self, String> {
        let digits = text.as_bytes();
        if digits.len() != MATCH_SEED_BYTES * 2 {
            return Err(format!(
                "rngSeed must be {} hexadecimal digits",
                MATCH_SEED_BYTES * 2
            ));
        }
        let mut bytes = [0; MATCH_SEED_BYTES];
        let (pairs, _) = digits.as_chunks::<2>();
        for (byte, [high, low]) in bytes.iter_mut().zip(pairs) {
            let (Some(high), Some(low)) = (hex_digit(*high), hex_digit(*low)) else {
                return Err(String::from(
                    "rngSeed must hold lowercase hexadecimal digits only",
                ));
            };
            *byte = (high << 4) | low;
        }
        Ok(Self(bytes))
    }

    /// The seed a seat the server plays decides its turns from.
    ///
    /// It comes from the match's key on a stream of its own, so a match's
    /// seats play the same way when it is rebuilt from its log, and watching
    /// them play gives nobody the luck.
    pub fn ai_seed(&self) -> u64 {
        let mut rng = ChaCha20Rng::from_seed(self.0);
        rng.set_stream(AI_STREAM);
        rng.next_u64()
    }
}

/// A seed is read as the host stores it, 64 lowercase hexadecimal digits.
///
/// There is deliberately no `Serialize`: nothing the engine writes out, which
/// is everything a seat or a watcher is sent, can carry the seed.
impl<'de> serde::Deserialize<'de> for MatchSeed {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = <std::borrow::Cow<'de, str>>::deserialize(deserializer)?;
        Self::from_hex(&text).map_err(serde::de::Error::custom)
    }
}

impl From<u64> for MatchSeed {
    fn from(value: u64) -> Self {
        Self::from_u64(value)
    }
}

impl fmt::Debug for MatchSeed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MatchSeed(..)")
    }
}

fn hex_digit(digit: u8) -> Option<u8> {
    match digit {
        b'0'..=b'9' => Some(digit - b'0'),
        b'a'..=b'f' => Some(digit - b'a' + 10),
        _ => None,
    }
}

/// The entropy one action draws from.
///
/// The stream is not started until the action first draws from it, so the
/// many actions that roll nothing (a move, a build, most of what a turn is)
/// cost no keystream.
pub struct GameRng {
    seed: MatchSeed,
    action: u64,
    stream: Option<ChaCha20Rng>,
}

impl fmt::Debug for GameRng {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GameRng")
            .field("action", &self.action)
            .finish_non_exhaustive()
    }
}

impl GameRng {
    /// The draws of the action that has `action` accepted actions before it.
    pub const fn for_action(seed: MatchSeed, action: u64) -> Self {
        Self {
            seed,
            action,
            stream: None,
        }
    }

    fn next_u64(&mut self) -> u64 {
        let seed = self.seed;
        let action = self.action;
        self.stream
            .get_or_insert_with(|| {
                let mut rng = ChaCha20Rng::from_seed(seed.0);
                rng.set_stream(action);
                rng
            })
            .next_u64()
    }

    /// Returns a uniformly distributed value in `0..range`.
    ///
    /// Samples again when a draw falls in the tail that the modulus would
    /// count twice, which keeps each value equally likely.
    fn below(&mut self, range: u64) -> u64 {
        let max_usable = u64::MAX - (u64::MAX % range);

        loop {
            let sample = self.next_u64();
            if sample < max_usable {
                return sample % range;
            }
        }
    }

    /// Returns a uniformly distributed value in `0..=max`.
    pub fn roll(&mut self, max: u8) -> u8 {
        if max == 0 {
            return 0;
        }

        self.below(u64::from(max) + 1) as u8
    }
}

impl awvm::random::Entropy for GameRng {
    fn luck(
        &mut self,
        _polarity: awvm::random::Luck,
        domain: awvm::commander::Domain,
    ) -> Result<i64, awvm::random::RandomError> {
        let width = u64::try_from(domain.maximum - domain.minimum)
            .expect("commander luck domains are ordered");
        let offset = if width == 0 { 0 } else { self.below(width + 1) };
        Ok(domain.minimum + offset as i64)
    }

    fn weather(&mut self) -> Result<awvm::ruleset::WeatherKind, awvm::random::RandomError> {
        Ok(match self.roll(2) {
            0 => awvm::ruleset::WeatherKind::Clear,
            1 => awvm::ruleset::WeatherKind::Rain,
            _ => awvm::ruleset::WeatherKind::Snow,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seed_reads_back_from_its_hex() {
        let mut bytes = [0; MATCH_SEED_BYTES];
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = (index as u8).wrapping_mul(37).wrapping_add(5);
        }
        let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(MatchSeed::from_hex(&hex), Ok(MatchSeed::from_bytes(bytes)));
    }

    #[test]
    fn a_seed_that_is_not_64_lowercase_hex_digits_is_refused() {
        let good = "0123456789abcdef".repeat(4);
        MatchSeed::from_hex(&good).unwrap();
        for bad in [
            String::new(),
            good[..63].to_string(),
            format!("{good}0"),
            good.to_uppercase(),
            format!("{}g", &good[..63]),
            format!("{}é", &good[..62]),
        ] {
            MatchSeed::from_hex(&bad).expect_err(&format!("{bad:?} was read"));
        }
    }

    #[test]
    fn a_seed_deserializes_from_its_hex_and_nothing_else() {
        let hex = "00".repeat(31) + "2a";
        let mut bytes = [0; MATCH_SEED_BYTES];
        bytes[31] = 42;
        let seed: MatchSeed = serde_json::from_value(serde_json::json!(hex)).unwrap();
        assert_eq!(seed, MatchSeed::from_bytes(bytes));
        for bad in [serde_json::json!(42), serde_json::json!("2a")] {
            let error = serde_json::from_value::<MatchSeed>(bad).unwrap_err();
            assert!(!error.to_string().contains("2a"), "{error}");
        }
    }

    #[test]
    fn a_seed_does_not_print_itself() {
        let seed = MatchSeed::from_bytes([0xab; MATCH_SEED_BYTES]);
        let printed = format!("{seed:?} {:?}", GameRng::for_action(seed, 3));
        assert!(!printed.contains("ab"), "{printed}");
        assert!(!printed.contains("171"), "{printed}");
    }

    fn draws(seed: MatchSeed, action: u64) -> Vec<u8> {
        let mut rng = GameRng::for_action(seed, action);
        (0..16).map(|_| rng.roll(9)).collect()
    }

    #[test]
    fn each_action_draws_from_its_own_stream() {
        let seed = MatchSeed::from_u64(7);
        assert_eq!(draws(seed, 4), draws(seed, 4));
        assert_ne!(draws(seed, 4), draws(seed, 5));
        assert_ne!(draws(seed, 4), draws(MatchSeed::from_u64(8), 4));
    }

    #[test]
    fn the_seats_seed_is_not_an_actions_draw() {
        let seed = MatchSeed::from_u64(7);
        let mut first_action = ChaCha20Rng::from_seed(seed.0);
        first_action.set_stream(0);
        assert_ne!(seed.ai_seed(), first_action.next_u64());
        assert_ne!(seed.ai_seed(), MatchSeed::from_u64(8).ai_seed());
    }

    /// Luck is drawn as a value in 0..=9 and every value should turn up about
    /// as often as every other.
    #[test]
    fn rolls_are_spread_evenly() {
        let mut counts = [0u32; 10];
        for action in 0..2_000 {
            let mut rng = GameRng::for_action(MatchSeed::from_u64(1), action);
            for _ in 0..5 {
                counts[usize::from(rng.roll(9))] += 1;
            }
        }
        for count in counts {
            assert!((850..1_150).contains(&count), "{counts:?}");
        }
    }
}
