//! Where a match's luck comes from.
//!
//! Each match has its own secret, in two halves. Each action seeds a xorshift
//! from the luck half and the number of actions before it, so a match rebuilt
//! from its log draws next what the original would have. A seat the server
//! plays decides from the other half.

use std::fmt;

/// The hexadecimal digits a [`MatchSeed`] is written as.
const HEX_DIGITS: usize = 32;

/// The secret one match's entropy is keyed by.
///
/// The two halves are independent. Neither generator here is a cipher, so its
/// seed can be worked back from what it draws, and everybody sees how a seat
/// the server plays decides. Were that seat's seed made from the luck, its
/// play would lead back to every roll still to come.
///
/// `Debug` does not print it, so a setup that is logged does not give it away.
/// There is no `Default`: a match that was given no secret must not quietly
/// play on one that every such match shares.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct MatchSeed {
    luck: u64,
    ai: u64,
}

impl MatchSeed {
    /// A seed made from a small number, for tests and tools that want a
    /// repeatable match. Both halves are the same number, where a match people
    /// play is seeded with 16 random bytes, which the host makes.
    pub const fn from_u64(value: u64) -> Self {
        Self {
            luck: value,
            ai: value,
        }
    }

    /// Read a seed written as 32 lowercase hexadecimal digits, which is how
    /// the host stores it: the luck's half, then the server's seats'.
    pub fn from_hex(text: &str) -> Result<Self, String> {
        if text.len() != HEX_DIGITS
            || !text
                .bytes()
                .all(|digit| matches!(digit, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err(format!(
                "rngSeed must be {HEX_DIGITS} lowercase hexadecimal digits"
            ));
        }
        let secret = u128::from_str_radix(text, 16).map_err(|error| error.to_string())?;
        Ok(Self {
            luck: (secret >> 64) as u64,
            ai: secret as u64,
        })
    }

    /// The seed a seat the server plays decides its turns from, the same
    /// when the match is rebuilt from its log.
    pub const fn ai_seed(&self) -> u64 {
        self.ai
    }
}

/// A seed is read as the host stores it, 32 lowercase hexadecimal digits.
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
            .luck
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
        assert_eq!(
            MatchSeed::from_hex("0123456789abcdeffedcba9876543210"),
            Ok(MatchSeed {
                luck: 0x0123_4567_89ab_cdef,
                ai: 0xfedc_ba98_7654_3210,
            })
        );
    }

    #[test]
    fn a_seed_that_is_not_32_lowercase_hex_digits_is_refused() {
        let good = "0123456789abcdef".repeat(2);
        MatchSeed::from_hex(&good).unwrap();
        for bad in [
            String::new(),
            good[..31].to_string(),
            format!("{good}0"),
            good.to_uppercase(),
            format!("{}g", &good[..31]),
            format!("+{}", &good[..31]),
            format!("{}é", &good[..30]),
        ] {
            MatchSeed::from_hex(&bad).expect_err(&format!("{bad:?} was read"));
        }
    }

    #[test]
    fn a_seed_deserializes_from_its_hex_and_nothing_else() {
        let hex = "000000000000002a".repeat(2);
        let seed: MatchSeed = serde_json::from_value(serde_json::json!(hex)).unwrap();
        assert_eq!(seed, MatchSeed::from_u64(42));
        for bad in [serde_json::json!(42), serde_json::json!("2a")] {
            let error = serde_json::from_value::<MatchSeed>(bad).unwrap_err();
            assert!(!error.to_string().contains("2a"), "{error}");
        }
    }

    #[test]
    fn a_seed_does_not_print_itself() {
        let value = 0xabab_abab_abab_abab_u64;
        let seed = MatchSeed::from_u64(value);
        let printed = format!("{seed:?} {:?}", GameRng::for_action(seed, 3));
        assert!(!printed.contains("ab"), "{printed}");
        assert!(!printed.contains(&value.to_string()), "{printed}");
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
    fn the_seats_seed_and_the_luck_say_nothing_of_each_other() {
        let seed = MatchSeed { luck: 7, ai: 7 };
        let other_luck = MatchSeed { luck: 8, ..seed };
        assert_eq!(seed.ai_seed(), other_luck.ai_seed());
        assert_ne!(draws(seed, 0), draws(other_luck, 0));

        let other_ai = MatchSeed { ai: 8, ..seed };
        assert_ne!(seed.ai_seed(), other_ai.ai_seed());
        assert_eq!(draws(seed, 0), draws(other_ai, 0));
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
