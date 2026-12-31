# Combat semantics: neutral slice

This revision normatively exposes only `combat-neutral-v1`. It fixes neutral
unit-versus-unit arithmetic and random-token consumption; commander-specific
combat, charge, destructible targets, fog event
projection, and elimination remain outside this feature.

## Weapon and command eligibility

The target of a unit attack MUST be an enemy unit: its owner's team MUST differ
from the acting player's team. An own or allied unit target is rejected as
`INVALID_TARGET`. This check applies before weapon selection or combat
randomness and is shared by stationary and moving attacks.

Resolve Manhattan distance after movement. A direct weapon has range 1. An
indirect weapon uses the unit's minimum and maximum range and the attacker MUST
not have moved in the command. Selection tries the ammo matrix when ammo is
sufficient, then the unlimited matrix. The selected entry supplies base damage
and ammo cost. If neither entry exists, the attack is invalid.

Selection is matchup-specific, not merely based on whether the attacker has
ammo. For example, Tank has no `ammo` entry against Infantry, so it selects
`unlimited` against Infantry even with full ammo. Against Tank it selects
`ammo` when available and falls back to `unlimited` when empty.

The `weapon` member of `attack-resolved` is the stable mechanical selector
`ammo` or `unlimited`. It is not a localized display name and does not claim
that the unlimited weapon is conventionally a unit's secondary weapon.

## Damage

Let `visual-hp(hp) = ceiling(hp / 10)`. Given selected base damage `B`, attack
percent `A`, defense percent `D`, defender terrain stars `T`, good luck `G`, and
bad luck `L`:

```text
strike       = max(0, B * A + 100 * (G - L))
defense-term = max(0, 200 - D - T * visual-hp(defender.hp))
product      = strike * visual-hp(attacker.hp) * defense-term
damage       = floor((product + 5000) / 100000)
```

`product / 100000` is the exact damage in points. Nothing is rounded before
that quotient: AWBW rounds the exact damage to one decimal, half up, and then
drops the fraction, which is the single rounding above. So 8.96 deals 9 and
40.95 deals 41, while 40.94 deals 40.

Damage is clamped to the defender's exact HP. Exact HP inside a bar does not
change the damage that a unit deals: an attacker at 61 points and one at 70
points both strike as 7 bars.

Zero HP is an event value, not a state value. A lethal strike emits
`unit-damaged` with `to_hp: 0`, performs any capture reset, and removes the unit
before the complete post-state is exposed.

If the removed unit is a transport carrying cargo, remove the transport first,
then remove its cargo in ascending slot order with reason `carrier-lost`. A
carried transport's own cargo follows it, before the next slot.
Those cargo removals are consequences of losing the carrier, not additional
strikes: they emit no `unit-damaged` event and add no combat power charge.

For every executed strike consume one token of type `combat-good-luck`, then
one token of type `combat-bad-luck`. A token value MUST lie in the applicable
inclusive domain and is the resulting `G` or `L`; no scaling is performed.
A counter's tokens are consumed only if a counterattack actually occurs.

## Counterattack and ordering

After the initial damage, a surviving defender counters only when its selected
weapon is direct, can target the attacker, and has sufficient ammo. Counter
damage uses the visual HP of its post-damage exact HP. Ammunition for each strike is deducted
when that strike begins.

For this slice events are ordered: movement events (when the path changes
position), attacker resource change if ammo was spent, `attack-resolved`,
defender `unit-damaged`, then defender removal and any `carrier-lost` cargo
removals if lethal.
For a counter, append its resource change, `attack-resolved`, attacker damage,
and attacker removal in the same order. Finally emit the acting unit's
`unit-action-changed`. Capture reset caused by damage follows
`capture-reset.md` immediately after the corresponding `unit-damaged` event
and before removal.

Ammo is deducted when its strike begins. The acting unit becomes `spent` even
when its target is removed. A removed defender does not select a counter weapon
and consumes no counter luck tokens.

When the defender's revisioned `counter-first` operator is true and that
defender is otherwise eligible to counter, reverse the two strike-resolution
blocks while preserving combat roles. Consume the defender's good- and
bad-luck tokens first. If the acting attacker survives, consume its two tokens
and resolve its initiating strike using the visual HP of its reduced exact HP.
If it does not
survive, remove it immediately; do not consume its tokens, spend ammunition for
its unperformed strike, or emit `unit-action-changed` for the removed unit.

Team elimination, match completion, and fog-sensitive target compatibility are
outside `combat-neutral-v1`. Its fixtures MUST use exposed units and leave both
teams active after combat.

Recipient event projection is no longer outside this feature: `attack-resolved`
and `random-outcome` are omitted for every recipient, and the strike's visible
consequences reach each one through the damage, resource, removal, and tile
events that accompany it (`model/observation.md`). What remains fog-sensitive is
_targeting_, not projection, and is specified separately below. A
`combat-neutral-v1` fixture MUST keep every participant visible to both sides.
Setting `settings.fog = true` while satisfying that is permitted but gains
nothing, and the existing fixtures leave fog disabled.

## Fog-sensitive unit targeting

Feature `combat-visibility-v1` validates a unit target against the acting
player's team and the command's authoritative input state `S` before combat
randomness is consumed. The target MUST satisfy
`visible-unit(R,S,team(player),target)` from `semantics/fog.md`. This is a
pre-command knowledge check. Movement in the same `move-attack` command MUST
NOT make an undisclosed enemy unit eligible as that command's target. An unseen
target is rejected as `INVALID_TARGET`, using the same violation class as an
absent or otherwise invalid unit target.

With map fog disabled, the rule admits every exposed on-board unit. A submerged
Sub or hidden Stealth still requires concealment detection. A one-position
attack uses the same rule; its input state and attack state are identical.

Visibility and attack compatibility are distinct. Any adjacent friendly unit
can detect a voluntarily concealed unit, but a detected submerged Sub can be
attacked only by a Sub or Cruiser, and a detected hidden Stealth can be attacked
only by a Fighter or Stealth. These compatibility restrictions continue to
apply to a unit whose `concealment` is `hidden` when fog is disabled.

For a moving direct attack, preparation records that the target passed this
check in `S`. Validation then checks the target against the intended
destination exactly as if the unit had reached it: unit or tile target
eligibility, attack range, and weapon matchup. It does so whether or not a
hidden blocker will truncate the movement. Whether an order is rejected
therefore depends only on facts disclosed to the actor; an order that would be
invalid at its intended destination is rejected even when a hidden blocker
would have trapped the unit first, so a rejection never says that a route is
clear. Execution then resolves the shared movement prefix. A hidden
blocker can truncate movement and suppress the attack. If movement reaches its
intended destination, attack range, weapon selection, commander effects,
terrain defense, and counter geometry use the resolved destination and the
resulting movement state. Execution MUST carry the preparation result into
that state and MUST NOT repeat target visibility there.

Attack-target queries and forecasts MUST apply the same pre-command disclosure
rule. They MUST NOT offer or forecast a unit that the proposed movement would
reveal. This rule applies to unit identifiers only. Tile-target visibility is
the separate rule in the next section.

A forecast shown to a player MUST hold for every random outcome and for every
exact HP that player's observation allows each unit, and MUST NOT depend on
which of them is the true one. It may call a unit destroyed only when every one
of them destroys it.

## Destructible tile targets

Feature `combat-tile-target-v1` implements
`move-attack.target { type: "tile", position }` for a ruleset terrain carrying
the `destructible` trait and a live `destructible_hp` field. The target
position MUST be in bounds, unoccupied, visible to the acting player's team,
and within the attacker's ordinary effective direct or indirect range. All
other tile targets are rejected as `INVALID_TARGET`; a valid destructible
outside range is `TARGET_OUT_OF_RANGE`.

The terrain profile supplies `target_kind`, used for ordinary weapon selection
and base damage. AWBW's `pipe-seam` has 100 maximum HP, zero defense stars,
uses `neo-tank` as its target kind, and becomes `plain` at zero HP. Resolve one
initial strike with the attacker's effective commander attack modifier, the
seam's fixed defense of 100, and luck exactly zero. A seam does not counter and
tile attacks request and consume no random tokens.

Event order is:

1. `unit-resourced` when the selected weapon consumes ammunition;
2. `attack-resolved` with the tile target;
3. `destructible-damaged`;
4. on lethal damage, `tile-terrain-changed` with reason `combat`; and
5. `unit-action-changed` from `ready` to `spent`.

Nonlethal damage updates `destructible_hp`. Lethal damage removes that field
and installs the profile's `destruction_replacement`. Damage to a destructible
tile has no owner or unit value, grants no power charge or Sasha War Bonds
funds, performs no rout check, and cannot reset capture.

The revisioned pipe seam is an `always-visible` position under
`semantics/fog.md`, so its exact HP and both damage events project to every
recipient. The generic visibility check remains normative for future
destructible terrain without that trait.

## Combat power charge

Feature `combat-power-charge-v1` applies after each executed unit strike,
including a counter or counter-first strike. Let:

```text
visual-damage = visual-hp(from-hp) - visual-hp(to-hp)
target-value  = effective-build-cost(target owner, target kind)
dealt-gain    = floor(target-value * visual-damage / 20)
received-gain = floor(target-value * visual-damage / 10)
```

The striker gains `dealt-gain`; the damaged unit's owner gains
`received-gain`. Only visual HP bars lost by the directly struck unit count.
Destroyed cargo, silo damage, power damage, and other non-unit-strike damage do
not add charge.

A player with an active COP or SCOP gains no charge. Otherwise, in a non-tag
game add charge to the active commander slot and clamp it to that commander's
current scaled maximum charge. A zero gain or already-full meter emits no event.
Feature `tag-v1` extends this step in tag games by also charging the inactive
slot at half rate and clamping the two meters independently.

For each strike, charge changes follow `unit-damaged` and any contextual
strike-funds event, with the striker's change before the target owner's change.
Each mutation emits:

```text
power-charge-changed {
  player, commander_slot, from, to,
  reason: "combat" | "combat-counter"
}
```

These authoritative facts and exact charge are global information under
`model/observation.md`.

## Evidence

Enemy-only unit targeting is `corroborated-implementation` from WarsWorld. Its
target-list path includes a unit only when the target and attacker teams differ,
and its authoritative attack handler independently rejects a defender on the
acting player's team. AWBW Replay Player consumes completed replay actions and
does not expose command eligibility, so it supplies no independent evidence for
this rule. A controlled AWBW experiment is still required for a higher evidence
rank.

The weapon selection and base damage are backed by `weapons.json`. The formula,
counter post-damage HP, and demand-driven counter are
`corroborated-implementation` from AWBW Replay Player and WarsWorld. They need
controlled AWBW experiments before this profile can be marked complete.

The attacker's visual HP in `HA` is `confirmed-replay`. As in Advance Wars, a
unit fights with the HP bars that it shows. Recorded AWBW games agree: every
archived attack that the two rules separate fits visual HP, for initial strikes
and for counters. The `awvm-awbw` test `recorded_attacks_use_visual_attacker_hp`
keeps two of these attacks.

Power charge arithmetic is `documentation-only` from the AWBW Wiki CO power
meter documentation pending replay-controlled confirmation.
