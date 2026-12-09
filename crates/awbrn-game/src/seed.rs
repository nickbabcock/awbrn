//! Where a match's luck comes from.
//!
//! Each match has its own seed. Each action seeds a xorshift from the match
//! seed and the number of actions before it, so a match rebuilt from its log
//! draws next what the original would have.

use std::fmt;

/// The bytes a [`MatchSeed`] is made of.
pub const MATCH_SEED_BYTES: usize = 32;

/// The action index a seat the server plays takes its own seed from. No match
/// comes near this many actions, so no action draws the same.
const AI_STREAM: u64 = u64::MAX;

/// The secret one match's entropy is keyed by.
///
/// `Debug` does not print it, so a setup that is logged does not give it away.
/// There is no `Default`: a match that was given no secret must not quietly
/// play on one that every such match shares.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct MatchSeed(u64);

impl MatchSeed {
    /// The seed in the host's 32 bytes: the first eight, little-endian. The
    /// rest are unused.
    pub const fn from_bytes(bytes: [u8; MATCH_SEED_BYTES]) -> Self {
        let [a, b, c, d, e, f, g, h, ..] = bytes;
        Self(u64::from_le_bytes([a, b, c, d, e, f, g, h]))
    }

    /// A seed made from a small number, for tests and tools that want a
    /// repeatable match. A match people play takes its seed from random bytes
    /// the host makes.
    pub const fn from_u64(value: u64) -> Self {
        Self(value)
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
        Ok(Self::from_bytes(bytes))
    }

    /// The seed a seat the server plays decides its turns from, the same
    /// when the match is rebuilt from its log.
    pub fn ai_seed(&self) -> u64 {
        GameRng::for_action(*self, AI_STREAM).next_u64()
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
pub struct GameRng {
    state: u64,
}

impl fmt::Debug for GameRng {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("GameRng(..)")
    }
}

impl GameRng {
    /// The draws of the action that has `action` accepted actions before it.
    pub const fn for_action(seed: MatchSeed, action: u64) -> Self {
        // One splitmix64 step spreads neighboring actions apart.
        let mut z = seed
            .0
            .wrapping_add(action)
            .wrapping_add(0x9e37_79b9_7f4a_7c15);
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^= z >> 31;
        // Xorshift never leaves zero.
        Self {
            state: if z == 0 { 0x9e37_79b9_7f4a_7c15 } else { z },
        }
    }

    fn next_u64(&mut self) -> u64 {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 7;
        self.state ^= self.state << 17;
        self.state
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
        let hex = "2a".to_string() + &"00".repeat(31);
        let seed: MatchSeed = serde_json::from_value(serde_json::json!(hex)).unwrap();
        assert_eq!(seed, MatchSeed::from_u64(42));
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
        assert_ne!(seed.ai_seed(), GameRng::for_action(seed, 0).next_u64());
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
