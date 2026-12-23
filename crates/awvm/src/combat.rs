//! Pure AWBW weapon selection and exact-HP combat arithmetic.

use crate::ruleset::{self, UnitKind};

/// Which of a unit's weapons fired. The vocabulary is the ruleset's, so the
/// name this serializes under cannot drift from the table it was selected from.
pub use crate::ruleset::WeaponSlot as Weapon;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SelectedWeapon {
    pub weapon: Weapon,
    pub base_damage: u64,
    pub ammo_cost: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Side {
    pub kind: UnitKind,
    pub hp: u8,
    pub ammo: u64,
    pub attack: i64,
    pub defense: i64,
    pub terrain_stars: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hit {
    pub damage: u8,
    /// The same strike before it is limited by what the target still has.
    ///
    /// Nothing in the reducer uses this: a unit cannot lose more health than it
    /// has, so [`Hit::damage`] is what lands. It is reported because the margin
    /// is real information to a player choosing an attacker — 101 and 160
    /// against the same target are a bare kill and an overkill worth spending
    /// something cheaper on, and clamping both to 100 hides the difference.
    pub raw_damage: u16,
    pub weapon: SelectedWeapon,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Combat {
    pub attack: Hit,
    pub counter: Option<Hit>,
}

/// The damage one strike lands, from its unluckiest roll to its luckiest.
///
/// Values are percentage points of a unit at full health, reported the way
/// [`Hit::raw_damage`] is: not limited by what the target still has, so the
/// overkill margin survives and a bare kill is distinguishable from a rout.
/// `low` equals `high` whenever no commander in the exchange grants luck.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DamageRange {
    pub low: u16,
    pub high: u16,
}

/// The power charge one side gains from an exchange, from the least it can be to
/// the most, before its meter's maximum.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ChargeRange {
    pub low: u64,
    pub high: u64,
}

/// The power charge an exchange gives both sides.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ChargeForecast {
    pub attacker: ChargeRange,
    pub target: ChargeRange,
}

/// The exact HP values one unit may have, as far as somebody knows.
///
/// A unit's owner knows one value. An opponent is shown bars, which leave ten,
/// and a commander that hides HP leaves all of them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HpRange {
    pub low: u8,
    pub high: u8,
}

impl HpRange {
    /// Nothing is known but that the unit stands.
    pub const ANY: Self = Self { low: 1, high: 100 };

    pub const fn exact(hp: u8) -> Self {
        Self { low: hp, high: hp }
    }

    /// Every HP drawn as this many bars.
    pub const fn displayed(bars: u8) -> Self {
        let high = bars * HEALTH_STEP;
        Self {
            low: high - (HEALTH_STEP - 1),
            high,
        }
    }

    /// Whether raw damage in `range` destroys the unit at every HP and roll.
    const fn is_destroyed_by(self, range: DamageRange) -> bool {
        range.low >= self.high as u16
    }

    /// Whether raw damage in `range` destroys the unit at some HP and roll,
    /// and leaves it standing at some other.
    const fn may_be_destroyed_by(self, range: DamageRange) -> bool {
        range.high >= self.low as u16 && !self.is_destroyed_by(range)
    }
}

/// What an exchange can cost both sides, before a single roll is drawn.
///
/// The ranges hold for every roll and for every exact HP in `attacker_hp` and
/// `target_hp`. The two ranges are not independent. A counter is scored from what the
/// initiating strike left standing. The attacker's best surviving roll bounds
/// the reply's worst, and its worst roll bounds the reply's best. If the best
/// roll destroys the defender, the reply is not made at all and `counter.low`
/// is zero. Read that case from [`Forecast::may_destroy`] rather than from the
/// zero itself, because a live defender too weak to scratch the
/// attacker also answers with nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Forecast {
    pub attack: DamageRange,
    /// `None` when nothing can answer: an indirect strike, a target with no
    /// weapon that bites back, a destructible tile, or a target that does not
    /// survive the attacker's weakest roll.
    pub counter: Option<DamageRange>,
    /// The counter range split by each possible visible health bar.
    ///
    /// These are the healths the defender answers from, so they cover survival
    /// alone: a strike that destroys it is the absent rung, not a rung of zero.
    /// This is empty when no counter occurs or when the counter occurs first.
    pub counter_steps: Vec<CounterStep>,
    /// Whether the defender's commander fires before the strike that provoked
    /// it, which is what makes the attacker's own damage depend on the reply.
    pub counter_first: bool,
    /// What was known of both sides' health before the exchange.
    pub attacker_hp: HpRange,
    pub target_hp: HpRange,
}

impl Forecast {
    /// Whether the strike destroys the target whatever its HP and the roll.
    pub const fn destroys(&self) -> bool {
        self.target_hp.is_destroyed_by(self.attack)
    }

    /// Whether the strike destroys the target at some HP and roll, and not at
    /// every one.
    pub const fn may_destroy(&self) -> bool {
        self.target_hp.may_be_destroyed_by(self.attack)
    }

    /// The least and the most bars of health the target may be left with.
    pub const fn target_bars_left(&self) -> (u8, u8) {
        const fn left(hp: u8, damage: u16) -> u8 {
            ((hp as u16).saturating_sub(damage) as u8).div_ceil(HEALTH_STEP)
        }
        (
            left(self.target_hp.low, self.attack.high),
            left(self.target_hp.high, self.attack.low),
        )
    }

    /// The least damage that destroys the target whatever its HP, when some
    /// rolls deal that much and some do not.
    pub const fn destroyed_from(&self) -> Option<u16> {
        let sure = self.target_hp.high as u16;
        if self.attack.low < sure && sure <= self.attack.high {
            Some(sure)
        } else {
            None
        }
    }

    /// Whether the reply destroys the attacker whatever is left to fire it.
    pub const fn counter_destroys(&self) -> bool {
        match self.counter {
            Some(counter) => self.attacker_hp.is_destroyed_by(counter),
            None => false,
        }
    }

    /// Whether the reply destroys the attacker in some outcomes only.
    pub const fn counter_may_destroy(&self) -> bool {
        match self.counter {
            Some(counter) => self.attacker_hp.may_be_destroyed_by(counter),
            None => false,
        }
    }
}

/// What a defender answers with, from one of the healths it may be left at.
///
/// A single counter range carries two different kinds of spread at once: how
/// much of the defender survives the strike, and the luck its reply is scored
/// with. A player reading `27 - 36%` cannot tell which part is which, and the
/// two are not equally useful — the surviving health is the part they can
/// reason about, because it follows from a roll they are about to watch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CounterStep {
    /// The health in points the defender is left standing at: the top of the
    /// bar the board would draw, so a caller converts it to bars exactly the
    /// way it converts every other health it holds.
    pub target_hp: u8,
    /// What it answers with from there, across the luck alone.
    pub counter: DamageRange,
}

/// A whole bar, in the points the reducer counts.
pub(crate) const HEALTH_STEP: u8 = 10;

/// The weapon this attacker would fire at this defender, in the order
/// `weapons.json` mandates.
///
/// `None` means the engagement is impossible: an unknown unit kind, or no
/// weapon that both has a damage entry against the defender and is affordable.
pub fn select_weapon(attacker: UnitKind, defender: UnitKind, ammo: u64) -> Option<SelectedWeapon> {
    let profile = ruleset::profile(attacker);
    for slot in ruleset::WEAPON_SELECTION_ORDER {
        let Some(weapon) = profile.weapon(slot) else {
            continue;
        };
        if ruleset::WEAPON_SELECTION_REQUIRES_AVAILABLE_AMMO && weapon.ammo_cost > ammo {
            continue;
        }
        if let Some(base_damage) = weapon.damage(defender) {
            return Some(SelectedWeapon {
                weapon: slot,
                base_damage: u64::from(base_damage),
                ammo_cost: weapon.ammo_cost,
            });
        }
    }
    None
}

/// AWBW integer damage formula. Luck is the already-mapped signed modifier.
///
/// Both units count their HP in visible bars. An attacker at 61 points hits as
/// hard as one at 70, because Advance Wars shows both as 7 bars.
///
/// The product is kept exact and rounded once: AWBW rounds the damage to one
/// decimal and then drops the fraction, so 78.95 deals 79 and 78.94 deals 78.
pub fn damage(attacker: Side, defender: Side, luck: i64) -> Option<Hit> {
    let weapon = select_weapon(attacker.kind, defender.kind, attacker.ammo)?;
    let visual_defender = i64::from(defender.hp.div_ceil(HEALTH_STEP));
    let visual_attacker = i64::from(attacker.hp.div_ceil(HEALTH_STEP));
    let strike = (weapon.base_damage as i64 * attacker.attack + 100 * luck).max(0);
    let defense_numerator =
        (200 - (defender.defense + i64::from(defender.terrain_stars) * visual_defender)).max(0);
    // `product / 100_000` is the damage in points before rounding.
    let product = strike * visual_attacker * defense_numerator;
    let raw = (product + 5_000) / 100_000;
    let points = raw.min(i64::from(defender.hp));
    Some(Hit {
        damage: points as u8,
        raw_damage: u16::try_from(raw).unwrap_or(u16::MAX),
        weapon,
    })
}

pub fn resolve(
    attacker: Side,
    defender: Side,
    attacker_luck: i64,
    counter_luck: Option<i64>,
    direct: bool,
) -> Option<Combat> {
    let attack = damage(attacker, defender, attacker_luck)?;
    let remaining = defender.hp - attack.damage;
    let counter = if direct && remaining > 0 {
        counter_luck.and_then(|luck| {
            damage(
                Side {
                    hp: remaining,
                    ..defender
                },
                attacker,
                luck,
            )
        })
    } else {
        None
    };
    Some(Combat { attack, counter })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn infantry(hp: u8, ammo: u64, stars: u8) -> Side {
        Side {
            kind: UnitKind::Infantry,
            hp,
            ammo,
            attack: 100,
            defense: 100,
            terrain_stars: stars,
        }
    }
    /// A strike destroys its target for certain when its weakest roll finishes
    /// the most health the target may have, and perhaps when its strongest
    /// finishes the least.
    #[test]
    fn a_kill_is_read_over_every_health_a_unit_may_have() {
        let exact = HpRange::exact(70);
        let shown = HpRange::displayed(7);
        // (rolls, health, destroys, may destroy)
        let cases = [
            ((72, 81), exact, true, false),
            ((70, 78), exact, true, false),
            ((64, 73), exact, false, true),
            ((24, 30), exact, false, false),
            ((70, 78), shown, true, false),
            ((69, 78), shown, false, true),
            ((55, 61), shown, false, true),
            ((55, 60), shown, false, false),
            ((0, 1), HpRange::ANY, false, true),
            ((100, 109), HpRange::ANY, true, false),
        ];
        for ((low, high), hp, destroys, may_destroy) in cases {
            let range = DamageRange { low, high };
            let forecast = Forecast {
                attack: range,
                counter: Some(range),
                counter_steps: Vec::new(),
                counter_first: false,
                attacker_hp: hp,
                target_hp: hp,
            };
            let case = format!("{range:?} against {hp:?}");
            assert_eq!(forecast.destroys(), destroys, "{case}");
            assert_eq!(forecast.may_destroy(), may_destroy, "{case}");
            assert_eq!(forecast.counter_destroys(), destroys, "{case}");
            assert_eq!(forecast.counter_may_destroy(), may_destroy, "{case}");
            let unanswered = Forecast {
                counter: None,
                ..forecast
            };
            assert!(!unanswered.counter_destroys() && !unanswered.counter_may_destroy());
        }
    }
    #[test]
    fn infantry_plain_zero_luck() {
        let hit = damage(infantry(100, 0, 0), infantry(100, 0, 1), 0).unwrap();
        assert_eq!(hit.damage, 49);
        assert_eq!(hit.weapon.weapon, Weapon::Unlimited);
        assert_eq!(hit.weapon.ammo_cost, 0)
    }
    #[test]
    fn damage_is_rounded_once_to_one_decimal() {
        // Exactly 8.96, which rounds to 9.0. Flooring it would deal 8.
        let hit = damage(infantry(20, 0, 0), infantry(100, 0, 3), 9).unwrap();
        assert_eq!(hit.damage, 9);
        // 90% attack: 49.5 + 9 luck on a city is exactly 40.95, which AWBW
        // rounds up. Flooring 49.5 to 49 first would give 40.6.
        let weak = Side {
            attack: 90,
            ..infantry(100, 0, 0)
        };
        assert_eq!(damage(weak, infantry(100, 0, 3), 9).unwrap().damage, 41);
        assert_eq!(damage(weak, infantry(100, 0, 3), 8).unwrap().damage, 40);
    }
    #[test]
    fn counter_uses_damaged_visible_hp() {
        // The defender keeps 45 points, which Advance Wars shows as 5 bars,
        // so it counters as a 50-point unit.
        let c = resolve(infantry(100, 0, 0), infantry(100, 0, 0), 0, Some(0), true).unwrap();
        assert_eq!(c.attack.damage, 55);
        assert_eq!(c.counter.unwrap().damage, 27)
    }
    #[test]
    fn attacker_hp_counts_in_visible_bars() {
        // 61 and 70 points are both 7 bars. 71 points is 8 bars.
        let hit = |hp| {
            damage(infantry(hp, 0, 0), infantry(100, 0, 0), 0)
                .unwrap()
                .damage
        };
        assert_eq!(hit(61), hit(70));
        assert_eq!(hit(70), 38);
        assert_eq!(hit(71), 44);
        // A unit at 1 point still attacks as a whole bar.
        assert_eq!(hit(1), 5);
    }
    #[test]
    fn tank_falls_back_at_zero_ammo() {
        assert_eq!(
            select_weapon(UnitKind::Tank, UnitKind::Infantry, 0).unwrap(),
            SelectedWeapon {
                weapon: Weapon::Unlimited,
                base_damage: 75,
                ammo_cost: 0
            }
        );
        assert_eq!(
            select_weapon(UnitKind::Tank, UnitKind::Tank, 1)
                .unwrap()
                .weapon,
            Weapon::Ammo
        );
        assert_eq!(
            select_weapon(UnitKind::Tank, UnitKind::Infantry, 9).unwrap(),
            SelectedWeapon {
                weapon: Weapon::Unlimited,
                base_damage: 75,
                ammo_cost: 0
            }
        );
        assert_eq!(
            select_weapon(UnitKind::Tank, UnitKind::Tank, 0)
                .unwrap()
                .weapon,
            Weapon::Unlimited
        );
    }
    #[test]
    fn lethal_hit_has_no_counter() {
        let c = resolve(
            Side {
                kind: UnitKind::Bomber,
                hp: 100,
                ammo: 9,
                attack: 100,
                defense: 100,
                terrain_stars: 0,
            },
            infantry(12, 0, 0),
            0,
            Some(0),
            true,
        )
        .unwrap();
        assert_eq!(c.attack.damage, 12);
        assert!(c.counter.is_none())
    }
}
