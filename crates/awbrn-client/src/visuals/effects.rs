//! Short marks the board draws over an action: a reticle that travels to its
//! target, the spark a shot lands with, an explosion, the fire of an area
//! strike, a capture count, the HP a unit lost or got back.
//!
//! An effect is a sprite from the UI atlas that steps through its frames on
//! its own clock and leaves when its time is up. It never rotates or scales:
//! the art stays on whole texels, and motion is a change of frame or of
//! place. Effects are drawn through the board's sprites, so every renderer
//! draws them.
//!
//! What an action plays, and when, is the replay beat's business
//! (`modes::replay::beats`); this module only draws.

use crate::core::DrawLayer;
use crate::core::coords::{TILE_SIZE, map_visual_world_size, tile_center_world_position};
use crate::core::view::{Prescale, ViewTransform, Viewport, device_pixel_offset};
use crate::visuals::{UiAtlas, UiAtlasResource};
use awbrn_bevy::world::{GameMap, GraphicalHp};
use awbrn_content::UiFrame;
use awbrn_map::Pos;
use awbrn_types::{PlayerFaction, UnitDomain};
use bevy::prelude::*;
use std::time::Duration;

/// How long each frame of a flipbook shows.
///
/// The source tool plays each explosion over its length at an even pace,
/// which comes to 50 ms a frame for all three.
pub const EFFECT_FRAME: Duration = Duration::from_millis(50);

/// The frame the explosion covers its tile most, which is when the unit it
/// destroys leaves the board.
pub const EXPLOSION_PEAK_FRAME: u32 = 2;

const EXPLOSION_AIR: [UiFrame; 9] = [
    UiFrame::EffectsExplosionAir0,
    UiFrame::EffectsExplosionAir1,
    UiFrame::EffectsExplosionAir2,
    UiFrame::EffectsExplosionAir3,
    UiFrame::EffectsExplosionAir4,
    UiFrame::EffectsExplosionAir5,
    UiFrame::EffectsExplosionAir6,
    UiFrame::EffectsExplosionAir7,
    UiFrame::EffectsExplosionAir8,
];
const EXPLOSION_LAND: [UiFrame; 10] = [
    UiFrame::EffectsExplosionLand0,
    UiFrame::EffectsExplosionLand1,
    UiFrame::EffectsExplosionLand2,
    UiFrame::EffectsExplosionLand3,
    UiFrame::EffectsExplosionLand4,
    UiFrame::EffectsExplosionLand5,
    UiFrame::EffectsExplosionLand6,
    UiFrame::EffectsExplosionLand7,
    UiFrame::EffectsExplosionLand8,
    UiFrame::EffectsExplosionLand9,
];
const EXPLOSION_SEA: [UiFrame; 7] = [
    UiFrame::EffectsExplosionSea0,
    UiFrame::EffectsExplosionSea1,
    UiFrame::EffectsExplosionSea2,
    UiFrame::EffectsExplosionSea3,
    UiFrame::EffectsExplosionSea4,
    UiFrame::EffectsExplosionSea5,
    UiFrame::EffectsExplosionSea6,
];
const SPARK: [UiFrame; 3] = [
    UiFrame::EffectsHit0,
    UiFrame::EffectsHit1,
    UiFrame::EffectsHit2,
];
const RETICLE: [UiFrame; 1] = [UiFrame::EffectsTarget];
/// The circle a CO power's ring opens with, then its sparkles.
const POWER_RING: [UiFrame; 9] = [
    UiFrame::EffectsPowerSelectCircle,
    UiFrame::EffectsPowerSelect0,
    UiFrame::EffectsPowerSelect1,
    UiFrame::EffectsPowerSelect2,
    UiFrame::EffectsPowerSelect3,
    UiFrame::EffectsPowerSelect4,
    UiFrame::EffectsPowerSelect5,
    UiFrame::EffectsPowerSelect6,
    UiFrame::EffectsPowerSelect7,
];

/// How long each frame of a power's ring shows. The source tool plays its
/// circle and sparkles over 775 ms; a ring here is the whole of one unit's
/// part in a moment held to 600 ms, so it plays them at 300 ms.
pub const POWER_RING_FRAME: Duration = Duration::from_millis(33);
/// The fire on a tile an area strike reaches, burning out.
const BLAST: [UiFrame; 5] = [
    UiFrame::EffectsBlast0,
    UiFrame::EffectsBlast1,
    UiFrame::EffectsBlast2,
    UiFrame::EffectsBlast3,
    UiFrame::EffectsBlast4,
];
const MINUS: [UiFrame; 1] = [UiFrame::EffectsMinus];
const PLUS: [UiFrame; 1] = [UiFrame::EffectsPlus];
/// The can of the low-fuel warning, full: what a unit that was supplied got.
const SUPPLIES: [UiFrame; 1] = [UiFrame::Fuel];

/// How long the HP a unit lost or got back stands over it.
pub const HP_CHANGE_LENGTH: Duration = Duration::from_millis(700);
/// How long of that it takes to rise over the unit to where it stands.
const HP_CHANGE_RISE: Duration = Duration::from_millis(150);
/// How far it rises, in world units.
const HP_CHANGE_RISES: f32 = 5.0;
/// The inks of HP lost and HP got back. The sign says it as well.
const LOST: Color = Color::srgb(1.0, 0.56, 0.44);
const RESTORED: Color = Color::srgb(0.60, 1.0, 0.56);

const DIGITS: [[UiFrame; 1]; 10] = [
    [UiFrame::Health0],
    [UiFrame::Health1],
    [UiFrame::Health2],
    [UiFrame::Health3],
    [UiFrame::Health4],
    [UiFrame::Health5],
    [UiFrame::Health6],
    [UiFrame::Health7],
    [UiFrame::Health8],
    [UiFrame::Health9],
];

/// The explosion a unit of `domain` goes up in (`GameMap.playExplosion`).
pub fn explosion_frames(domain: UnitDomain) -> &'static [UiFrame] {
    match domain {
        UnitDomain::Air => &EXPLOSION_AIR,
        UnitDomain::Sea => &EXPLOSION_SEA,
        UnitDomain::Ground => &EXPLOSION_LAND,
    }
}

/// How long the explosion of a unit of `domain` plays: 450 ms in the air,
/// 350 ms at sea and 500 ms on land, as the source tool plays them.
pub fn explosion_length(domain: UnitDomain) -> Duration {
    EFFECT_FRAME * explosion_frames(domain).len() as u32
}

/// How long one ring of a power plays.
pub fn power_ring_length() -> Duration {
    POWER_RING_FRAME * POWER_RING.len() as u32
}

/// How long a flipbook that plays for `length` at [`EFFECT_FRAME`] a frame
/// plays quickened `pace` times: each frame it still shows, whole.
pub fn quickened_length(length: Duration, pace: u32) -> Duration {
    let frames = u32::try_from(length.as_nanos() / EFFECT_FRAME.as_nanos()).unwrap_or(u32::MAX);
    EFFECT_FRAME * frames.div_ceil(pace.max(1))
}

/// How long the spark a shot lands with shows.
pub fn spark_length() -> Duration {
    EFFECT_FRAME * SPARK.len() as u32
}

/// The HP a unit's digit shows while a beat holds it, in place of its own.
///
/// A strike lands before the board commits the action, and the digit changes
/// as it lands. The beat takes the component off when it commits, when the
/// unit's own HP is what the digit should show.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeldHealth(pub GraphicalHp);

/// The board can draw effects, so an action is shown with its beat.
///
/// Inserted by [`EffectsPlugin`]. A world without it, such as a headless test
/// app, applies each action as soon as any walk ends.
#[derive(Resource, Debug, Default)]
pub struct EffectsEnabled;

/// How wide each digit and sign is, in world units.
const GLYPH_WIDTH: f32 = 8.0;

/// What an effect is, which settles where it sits on its tile and which of
/// two overlapping effects is drawn on top.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectKind {
    /// The ring a CO power plays on each of its army's units.
    PowerRing,
    Explosion,
    Spark,
    Reticle,
    /// A count, a change of HP or a mark of supplies, `width` glyphs wide.
    Digits {
        width: u8,
    },
}

impl EffectKind {
    /// Depth within [`DrawLayer::ACTION_EFFECT`]. Kinds sit a tenth apart,
    /// above a row offset of a thousandth, so no two effects that can overlap
    /// share a depth.
    fn depth(self) -> f32 {
        match self {
            EffectKind::PowerRing => 0.0,
            EffectKind::Explosion => 0.1,
            EffectKind::Spark => 0.3,
            EffectKind::Reticle => 0.5,
            EffectKind::Digits { .. } => 0.7,
        }
    }

    /// Where the middle of the sprite sits from the middle of its tile, in
    /// world units (y up).
    ///
    /// Sprites of even size sit on whole world units; the digits, seven texels
    /// tall, sit half a unit off so their texels do too.
    fn offset(self) -> Vec2 {
        match self {
            // 32 texels square, standing on the bottom of the tile.
            EffectKind::Explosion => Vec2::new(0.0, 8.0),
            EffectKind::PowerRing | EffectKind::Spark | EffectKind::Reticle => Vec2::ZERO,
            // Across the top of the tile.
            EffectKind::Digits { .. } => Vec2::new(0.0, TILE_SIZE / 2.0 - 3.5),
        }
    }
}

impl EffectKind {
    /// Half the sprite's size, in world units.
    fn half_size(self) -> Vec2 {
        match self {
            EffectKind::PowerRing => Vec2::splat(32.0),
            EffectKind::Explosion => Vec2::splat(16.0),
            EffectKind::Spark => Vec2::splat(7.0),
            EffectKind::Reticle => Vec2::splat(13.0),
            EffectKind::Digits { width } => Vec2::new(f32::from(width) * GLYPH_WIDTH / 2.0, 3.5),
        }
    }
}

/// One effect on the board.
#[derive(Component, Debug, Clone)]
pub struct BoardEffect {
    frames: &'static [UiFrame],
    frame_time: Duration,
    lifetime: Duration,
    /// Where the sprite's middle starts and ends, in world units, and how
    /// long it takes to get there. A still effect starts where it ends.
    from: Vec2,
    to: Vec2,
    travel: Duration,
    /// Whether it slows as it gets there, rather than speeding up.
    settles: bool,
    /// What its art is multiplied by.
    tint: Color,
    elapsed: Duration,
    /// The board clock when the effect began, which its age is read from.
    born: Duration,
    /// How many of its frames a flipbook steps each frame time: more than
    /// one plays it that much faster by leaving frames out, each frame it
    /// does show as long as ever.
    stride: u32,
}

impl BoardEffect {
    /// A flipbook played once, at `EFFECT_FRAME` a frame.
    pub fn flipbook(frames: &'static [UiFrame], at: Vec2) -> Self {
        Self {
            frames,
            frame_time: EFFECT_FRAME,
            lifetime: EFFECT_FRAME * frames.len() as u32,
            from: at,
            to: at,
            travel: Duration::ZERO,
            settles: false,
            tint: Color::WHITE,
            elapsed: Duration::ZERO,
            born: Duration::ZERO,
            stride: 1,
        }
    }

    /// A flipbook played once, at `frame_time` a frame.
    pub fn flipbook_every(frames: &'static [UiFrame], at: Vec2, frame_time: Duration) -> Self {
        Self {
            frame_time,
            lifetime: frame_time * frames.len() as u32,
            ..Self::flipbook(frames, at)
        }
    }

    /// One frame held for `lifetime`.
    pub fn still(frame: &'static [UiFrame], at: Vec2, lifetime: Duration) -> Self {
        Self {
            frames: frame,
            frame_time: lifetime,
            lifetime,
            from: at,
            to: at,
            travel: Duration::ZERO,
            settles: false,
            tint: Color::WHITE,
            elapsed: Duration::ZERO,
            born: Duration::ZERO,
            stride: 1,
        }
    }

    /// The reticle traveling from `from` to `to` over `travel`, speeding up
    /// as it goes, and gone the moment it arrives.
    pub fn reticle(from: Vec2, to: Vec2, travel: Duration) -> Self {
        Self {
            frames: &RETICLE,
            frame_time: travel.max(EFFECT_FRAME),
            lifetime: travel,
            from,
            to,
            travel,
            settles: false,
            tint: Color::WHITE,
            elapsed: Duration::ZERO,
            born: Duration::ZERO,
            stride: 1,
        }
    }

    /// The flipbook played `pace` times as fast, by showing every `pace`th
    /// frame for the usual frame time: no frame is drawn between two, and
    /// the last one shown gets its whole time.
    pub fn quickened(mut self, pace: u32) -> Self {
        let pace = pace.max(1);
        let shown = u32::try_from(self.frames.len())
            .unwrap_or(u32::MAX)
            .div_ceil(pace);
        self.stride = pace;
        self.lifetime = self.frame_time * shown;
        self.travel /= pace;
        self
    }

    /// Start part-way in, for an effect that was due before the frame that
    /// spawns it.
    pub fn started(mut self, elapsed: Duration) -> Self {
        self.elapsed = elapsed;
        self
    }

    /// Read the effect's age off the board clock from `at`, the time it
    /// began, however many frames pass between then and its first update.
    pub fn born(mut self, at: Duration) -> Self {
        self.born = at;
        self
    }

    pub fn is_over(&self) -> bool {
        self.elapsed >= self.lifetime
    }

    pub fn frame(&self) -> UiFrame {
        let step = self.elapsed.as_nanos() / self.frame_time.as_nanos().max(1);
        let index = (step as usize).saturating_mul(self.stride as usize);
        self.frames[index.min(self.frames.len() - 1)]
    }

    /// Where the sprite's middle is.
    pub fn position(&self) -> Vec2 {
        self.from + self.traveled()
    }

    /// How far from where it set out the sprite's middle is, in world
    /// units: drawn, it is rounded to whole device pixels, so the sprite
    /// keeps the phase it has at both ends and never lands between them.
    fn traveled(&self) -> Vec2 {
        if self.travel.is_zero() {
            return self.to - self.from;
        }
        let t = (self.elapsed.as_secs_f32() / self.travel.as_secs_f32()).clamp(0.0, 1.0);
        let gone = if self.settles {
            1.0 - (1.0 - t).powi(3)
        } else {
            t.powi(3)
        };
        (self.to - self.from) * gone
    }
}

/// Where an effect of `kind` on `tile` puts its middle, in world units.
///
/// An effect wider than its tile is kept on the drawn map, which is as far as
/// the camera shows: on an edge tile it leans inward rather than being cut
/// by the edge of the board. The drawn map is whole tiles, so a sprite that
/// sat on whole texels still does.
pub fn effect_anchor(kind: EffectKind, tile: Pos, game_map: &GameMap) -> Vec2 {
    let anchor = tile_center_world_position(tile, game_map).to_vec2() + kind.offset();
    let reach = (map_visual_world_size(game_map) * 0.5 - kind.half_size()).max(Vec2::ZERO);
    anchor.clamp(-reach, reach)
}

/// The depth an effect of `kind` draws at over `tile`.
pub fn effect_depth(kind: EffectKind, tile: Pos) -> f32 {
    f32::from(DrawLayer::ACTION_EFFECT)
        + kind.depth()
        + f32::from(tile.y) * 0.001
        + f32::from(tile.x) * 0.000_01
}

/// The ring a CO power plays on a unit of its army: centered on the unit's
/// tile, even where it reaches past the edge of the board, so it rings the
/// unit and not a tile beside it.
pub fn power_ring(tile: Pos, game_map: &GameMap) -> (BoardEffect, f32) {
    let at = tile_center_world_position(tile, game_map).to_vec2();
    (
        BoardEffect::flipbook_every(&POWER_RING, at, POWER_RING_FRAME),
        effect_depth(EffectKind::PowerRing, tile),
    )
}

/// The spark a shot lands with, a building changes hands with, or a new unit
/// arrives with.
pub fn spark(tile: Pos, game_map: &GameMap) -> (BoardEffect, f32) {
    (
        BoardEffect::flipbook(&SPARK, effect_anchor(EffectKind::Spark, tile, game_map)),
        effect_depth(EffectKind::Spark, tile),
    )
}

/// A unit of `domain` going up on `tile`.
pub fn explosion(tile: Pos, domain: UnitDomain, game_map: &GameMap) -> (BoardEffect, f32) {
    (
        BoardEffect::flipbook(
            explosion_frames(domain),
            effect_anchor(EffectKind::Explosion, tile, game_map),
        ),
        effect_depth(EffectKind::Explosion, tile),
    )
}

/// The reticle traveling from one tile to another.
pub fn reticle(from: Pos, to: Pos, travel: Duration, game_map: &GameMap) -> (BoardEffect, f32) {
    (
        BoardEffect::reticle(
            effect_anchor(EffectKind::Reticle, from, game_map),
            effect_anchor(EffectKind::Reticle, to, game_map),
            travel,
        ),
        effect_depth(EffectKind::Reticle, to),
    )
}

/// The reticle resting on a tile, the mark a reduced-motion board shows a
/// shot with.
///
/// It stays long enough to be read, so it lies under the units rather than
/// over them: the unit it marks, and the HP digit the shot changed, show
/// through its middle.
pub fn reticle_mark(tile: Pos, lifetime: Duration, game_map: &GameMap) -> (BoardEffect, f32) {
    (
        BoardEffect::still(
            &RETICLE,
            effect_anchor(EffectKind::Reticle, tile, game_map),
            lifetime,
        ),
        still_mark_depth(tile),
    )
}

/// The depth a still mark draws at over `tile`: above the terrain, the fog,
/// the move range and a walked course, below every unit.
fn still_mark_depth(tile: Pos) -> f32 {
    f32::from(DrawLayer::UNIT) - 0.2 + f32::from(tile.y) * 0.001 + f32::from(tile.x) * 0.000_01
}

/// The fire of an area strike on `tile`, the `strike`th of its action.
///
/// It lies under the units, as a still mark does: a struck unit stands out
/// against it, and the HP digit the strike left stays readable.
pub fn blast(tile: Pos, strike: u8, game_map: &GameMap) -> (BoardEffect, f32) {
    let at = tile_center_world_position(tile, game_map).to_vec2();
    (
        BoardEffect::flipbook(&BLAST, at),
        // Over a walked course, and over the fire of the strike before it,
        // which it can reach the same tile as.
        f32::from(DrawLayer::UNIT) - 0.35 + f32::from(strike) * 0.01,
    )
}

/// The mark that the unit on `tile` was refueled and rearmed: a plus and a
/// fuel can, in the place a change of its HP is written.
pub fn supplied(tile: Pos, lifetime: Duration, game_map: &GameMap) -> Vec<(BoardEffect, f32)> {
    let mut row = glyph_row(vec![&PLUS, &SUPPLIES], tile, lifetime, game_map);
    let [(plus, _), (can, _)] = row.as_mut_slice() else {
        unreachable!("a row has an effect a glyph");
    };
    plus.tint = RESTORED;
    // The can is a texel narrower and a texel taller than a digit: half of
    // each brings it onto the texel grid, inside the tile.
    can.from -= Vec2::splat(0.5);
    can.to = can.from;
    row
}

/// `glyphs` in a row across the top of `tile` for `lifetime`, each an effect.
/// The row is kept on the drawn map whole, so no two of its glyphs meet on an
/// edge tile.
fn glyph_row(
    glyphs: Vec<&'static [UiFrame]>,
    tile: Pos,
    lifetime: Duration,
    game_map: &GameMap,
) -> Vec<(BoardEffect, f32)> {
    let width = glyphs.len() as u8;
    let kind = EffectKind::Digits { width };
    let middle = effect_anchor(kind, tile, game_map);
    let depth = effect_depth(kind, tile);
    glyphs
        .into_iter()
        .enumerate()
        .map(|(column, glyph)| {
            let along = (column as f32 - f32::from(width.saturating_sub(1)) / 2.0) * GLYPH_WIDTH;
            let at = middle + Vec2::new(along, 0.0);
            // No glyph overlaps another of its row, but a row can sit over a
            // spark, so it takes the digits' depth.
            (BoardEffect::still(glyph, at, lifetime), depth)
        })
        .collect()
}

fn digits(value: u8) -> impl Iterator<Item = &'static [UiFrame]> {
    value
        .to_string()
        .into_bytes()
        .into_iter()
        .map(|digit| DIGITS[usize::from(digit - b'0')].as_slice())
}

/// `value` written across the top of `tile` for `lifetime`, a digit an
/// effect.
pub fn count(
    tile: Pos,
    value: u8,
    lifetime: Duration,
    game_map: &GameMap,
) -> Vec<(BoardEffect, f32)> {
    glyph_row(digits(value).collect(), tile, lifetime, game_map)
}

/// The HP the unit on `tile` lost or got back, on the scale of its digit,
/// for `lifetime`: rising to the top of its tile when it `rises`, and
/// otherwise there from the first.
///
/// It keeps to its own tile, whose bottom has the unit's digit, so it hides
/// no digit, its own or a neighbor's.
pub fn hp_change(
    tile: Pos,
    change: i8,
    lifetime: Duration,
    rises: bool,
    game_map: &GameMap,
) -> Vec<(BoardEffect, f32)> {
    let (sign, tint) = if change < 0 {
        (&MINUS, LOST)
    } else {
        (&PLUS, RESTORED)
    };
    let glyphs = std::iter::once(sign.as_slice()).chain(digits(change.unsigned_abs()));
    let mut row = glyph_row(glyphs.collect(), tile, lifetime, game_map);
    for (effect, _) in &mut row {
        effect.tint = tint;
        if rises {
            effect.from.y -= HP_CHANGE_RISES;
            effect.travel =
                HP_CHANGE_RISE * lifetime.as_millis() as u32 / HP_CHANGE_LENGTH.as_millis() as u32;
            effect.settles = true;
        }
    }
    row
}

/// The components that draw `effect` at `depth`.
pub fn effect_bundle(effect: BoardEffect, depth: f32, ui_atlas: &UiAtlasResource) -> impl Bundle {
    let sprite = Sprite {
        color: effect.tint,
        ..Sprite::from_atlas_image(
            ui_atlas.texture.clone(),
            TextureAtlas {
                layout: ui_atlas.layout.clone(),
                index: effect.frame().index(),
            },
        )
    };
    let transform = Transform::from_translation(effect.position().extend(depth));
    (sprite, transform, Visibility::Inherited, effect)
}

/// Step every effect along its own clock, and take away the ones whose time
/// is up.
pub(crate) fn animate_board_effects(
    mut commands: Commands,
    time: Res<Time>,
    ui_atlas: UiAtlas,
    mut effects: Query<(Entity, &mut BoardEffect, &mut Sprite, &mut Transform)>,
    view: Option<Res<ViewTransform>>,
    viewport: Option<Res<Viewport>>,
    prescale: Option<Res<Prescale>>,
) {
    for (entity, mut effect, mut sprite, mut transform) in &mut effects {
        effect.elapsed = time.elapsed().saturating_sub(effect.born);
        if effect.is_over() {
            commands.entity(entity).despawn();
            continue;
        }
        let frame = effect.frame();
        if sprite
            .texture_atlas
            .as_ref()
            .is_some_and(|atlas| atlas.index != frame.index())
        {
            sprite.set_if_neq(Sprite {
                color: effect.tint,
                ..ui_atlas.sprite(frame)
            });
        }
        let position = effect.from
            + device_pixel_offset(
                effect.traveled(),
                view.as_deref(),
                viewport.as_deref(),
                prescale.as_deref(),
            );
        if transform.translation.truncate() != position {
            transform.translation = position.extend(transform.translation.z);
        }
    }
}

/// A unit knocked off its tile for a moment: thrown toward its target as it
/// fires, or back from a shot that hits it.
///
/// It goes the whole way at once, comes most of the way back, and is home
/// when its time is up, always by whole texels, so its art stays on them.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
pub struct Nudge {
    /// Where the unit stands, which it goes back to.
    pub home: Vec3,
    /// How far it is thrown, in world units.
    pub throw: Vec2,
    /// Whether it reddens at the far end, as a unit that is hit does.
    pub hurt: bool,
    /// The board clock when it was thrown.
    pub born: Duration,
    pub lasts: Duration,
}

/// What a unit that is hit is multiplied by as it is thrown. The source tool
/// tints it too.
const HURT: Color = Color::srgb(1.0, 0.45, 0.38);

impl Nudge {
    /// Where the unit is `elapsed` into it, and in what tint, or `None` once
    /// it is home.
    fn at(&self, elapsed: Duration) -> Option<(Vec3, Color)> {
        if elapsed >= self.lasts {
            return None;
        }
        Some(if elapsed * 2 < self.lasts {
            let tint = if self.hurt { HURT } else { Color::WHITE };
            (self.home + self.throw.extend(0.0), tint)
        } else {
            (
                self.home + (self.throw / 2.0).trunc().extend(0.0),
                Color::WHITE,
            )
        })
    }
}

/// Throw every nudged unit off its tile and bring it home.
///
/// The unit's place is written from the tile it stands on, not from where it
/// is drawn, so a step that puts it back there meanwhile changes nothing.
pub(crate) fn animate_nudges(
    mut commands: Commands,
    time: Res<Time>,
    mut nudged: Query<(Entity, &Nudge, &mut Transform, &mut Sprite), Without<BoardEffect>>,
) {
    for (unit, nudge, mut transform, mut sprite) in &mut nudged {
        let at = nudge.at(time.elapsed().saturating_sub(nudge.born));
        let (place, tint) = at.unwrap_or((nudge.home, Color::WHITE));
        if transform.translation != place {
            transform.translation = place;
        }
        if sprite.color != tint {
            sprite.color = tint;
        }
        if at.is_none() {
            commands.entity(unit).remove::<Nudge>();
        }
    }
}

/// Put every nudged unit back on its tile, at once.
pub(crate) fn settle_nudges(world: &mut World) {
    let nudged: Vec<(Entity, Vec3)> = world
        .query::<(Entity, &Nudge)>()
        .iter(world)
        .map(|(unit, nudge)| (unit, nudge.home))
        .collect();
    for (unit, home) in nudged {
        let mut unit = world.entity_mut(unit);
        unit.remove::<Nudge>();
        if let Some(mut transform) = unit.get_mut::<Transform>() {
            transform.translation = home;
        }
        if let Some(mut sprite) = unit.get_mut::<Sprite>() {
            sprite.color = Color::WHITE;
        }
    }
}

/// The color an army's ground is taken in: its accent on the page
/// (`web/src/theme/armies.ts`), so the board and the page around it are one front.
fn ground_color(army: PlayerFaction) -> Color {
    let [red, green, blue] = match army {
        PlayerFaction::OrangeStar => [0xff, 0x4f, 0x4e],
        PlayerFaction::BlueMoon => [0x70, 0x8c, 0xfe],
        PlayerFaction::GreenEarth => [0x61, 0xd0, 0x5a],
        PlayerFaction::YellowComet => [0xf0, 0xd2, 0x04],
        PlayerFaction::BlackHole => [0x74, 0x59, 0x8a],
        PlayerFaction::RedFire => [0xc2, 0x71, 0x84],
        PlayerFaction::GreySky => [0x97, 0x97, 0x97],
        PlayerFaction::BrownDesert => [0xad, 0x7e, 0x5f],
        PlayerFaction::AmberBlossom => [0xfe, 0xc0, 0x78],
        PlayerFaction::JadeSun => [0xc4, 0xd7, 0xb4],
        PlayerFaction::CobaltIce => [0x23, 0x42, 0xba],
        PlayerFaction::PinkCosmos => [0xff, 0x99, 0xcc],
        PlayerFaction::TealGalaxy => [0x6c, 0xd9, 0xd0],
        PlayerFaction::PurpleLightning => [0xa4, 0x47, 0xd3],
        PlayerFaction::AcidRain => [0x7a, 0x9d, 0x11],
        PlayerFaction::WhiteNova => [0xd4, 0xbf, 0x9f],
        PlayerFaction::AzureAsteroid => [0x84, 0xdf, 0xe8],
        PlayerFaction::NoirEclipse => [0x6e, 0x60, 0x60],
        PlayerFaction::SilverClaw => [0x8c, 0xac, 0xbc],
        PlayerFaction::UmberWilds => [0xd4, 0x77, 0x00],
    };
    Color::srgb_u8(red, green, blue)
}

/// A tile of ground an army has taken, under the units on it: white as the
/// front reaches it, then the army's color, thinning before it is let go of.
#[derive(Component, Debug, Clone, Copy)]
pub(crate) struct Ground {
    army: PlayerFaction,
    /// The board clock when it was taken.
    born: Duration,
    lasts: Duration,
    /// Whether it flashes and thins, or is one color throughout.
    moves: bool,
}

/// How long the front's white edge stands on a tile, and how long the color
/// thins before it goes.
const FRONT_EDGE: Duration = Duration::from_millis(40);
const GROUND_THINS: Duration = Duration::from_millis(70);

impl Ground {
    /// Its color `elapsed` into it, or `None` once it is let go of.
    fn color(&self, elapsed: Duration) -> Option<Color> {
        let color = ground_color(self.army);
        if elapsed >= self.lasts {
            None
        } else if !self.moves {
            Some(color.with_alpha(0.7))
        } else if elapsed < FRONT_EDGE.min(self.lasts / 3) {
            Some(Color::WHITE.with_alpha(0.9))
        } else if elapsed + GROUND_THINS.min(self.lasts / 3) >= self.lasts {
            Some(color.with_alpha(0.4))
        } else {
            Some(color.with_alpha(0.8))
        }
    }
}

/// `tile` taken by `army` at `born`, for `lasts`.
pub(crate) fn ground(
    tile: Pos,
    army: PlayerFaction,
    born: Duration,
    lasts: Duration,
    moves: bool,
    game_map: &GameMap,
) -> impl Bundle {
    let ground = Ground {
        army,
        born,
        lasts,
        moves,
    };
    let at = tile_center_world_position(tile, game_map).to_vec2();
    (
        Sprite::from_color(
            ground.color(Duration::ZERO).unwrap_or(Color::NONE),
            Vec2::splat(TILE_SIZE),
        ),
        // Where an area strike's fire lies.
        Transform::from_translation(at.extend(f32::from(DrawLayer::UNIT) - 0.35)),
        ground,
    )
}

/// Bring taken ground up to the board clock, and let go of what is due.
pub(crate) fn animate_ground(
    mut commands: Commands,
    time: Res<Time>,
    mut taken: Query<(Entity, &Ground, &mut Sprite)>,
) {
    for (entity, ground, mut sprite) in &mut taken {
        match ground.color(time.elapsed().saturating_sub(ground.born)) {
            Some(color) if sprite.color != color => sprite.color = color,
            Some(_) => {}
            None => commands.entity(entity).despawn(),
        }
    }
}

#[derive(Debug)]
pub struct EffectsPlugin;

impl Plugin for EffectsPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<EffectsEnabled>().add_systems(
            Update,
            // Placed on the view the camera settled on this frame, at its
            // prescale, and on the board as this frame's edits left it.
            (animate_board_effects, animate_nudges, animate_ground)
                .chain()
                .in_set(crate::core::frame::AnimateSet::Effects)
                .run_if(in_state(crate::core::AppState::InGame)),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The page's accents are the source of the colors: the board and the
    /// flanks beside it take ground in the same ones.
    #[test]
    fn every_army_takes_ground_in_its_accent_on_the_page() {
        let theme = include_str!("../../../../web/src/theme/armies.ts");
        for army in (0..=u8::MAX).filter_map(PlayerFaction::from_id) {
            let [red, green, blue, _] = ground_color(army).to_srgba().to_u8_array();
            let accent = format!(
                "{}: {{ accent: \"#{red:02x}{green:02x}{blue:02x}\"",
                army.country_code()
            );
            assert!(theme.contains(&accent), "{accent}");
        }
    }

    #[test]
    fn a_still_mark_lies_under_the_units_and_their_digits() {
        // The far corner of a large map, where the row offsets are greatest.
        let corner = Pos::new(60, 60);
        let mark = still_mark_depth(corner);
        assert!(mark < f32::from(DrawLayer::UNIT), "{mark}");
        // Above a walked course, whose fill lies at one depth on every row.
        assert!(still_mark_depth(Pos::new(0, 0)) > f32::from(DrawLayer::MOVE_RANGE_OVERLAY) + 0.6);
    }

    #[test]
    fn explosions_play_at_the_source_tools_lengths() {
        assert_eq!(
            explosion_length(UnitDomain::Ground),
            Duration::from_millis(500)
        );
        assert_eq!(
            explosion_length(UnitDomain::Air),
            Duration::from_millis(450)
        );
        assert_eq!(
            explosion_length(UnitDomain::Sea),
            Duration::from_millis(350)
        );
    }

    #[test]
    fn a_flipbook_steps_a_frame_every_fifty_ms_and_ends_on_its_last() {
        let effect = BoardEffect::flipbook(&SPARK, Vec2::ZERO);
        let at = |ms| effect.clone().started(Duration::from_millis(ms));
        assert_eq!(at(0).frame(), UiFrame::EffectsHit0);
        assert_eq!(at(49).frame(), UiFrame::EffectsHit0);
        assert_eq!(at(50).frame(), UiFrame::EffectsHit1);
        assert_eq!(at(149).frame(), UiFrame::EffectsHit2);
        assert!(!at(149).is_over());
        assert!(at(150).is_over());
    }

    #[test]
    fn a_quickened_flipbook_leaves_frames_out_rather_than_blending_them() {
        let effect = BoardEffect::flipbook(explosion_frames(UnitDomain::Ground), Vec2::ZERO);
        let quick = effect.clone().quickened(2);
        let at = |ms| quick.clone().started(Duration::from_millis(ms));
        let frames = explosion_frames(UnitDomain::Ground);
        assert_eq!(at(0).frame(), frames[0]);
        assert_eq!(at(49).frame(), frames[0]);
        assert_eq!(
            at(50).frame(),
            frames[2],
            "a frame shows for 50 ms, as ever"
        );
        assert_eq!(
            at(50).frame(),
            effect.started(EFFECT_FRAME * EXPLOSION_PEAK_FRAME).frame(),
            "the peak shows where the halved beat commits"
        );
        assert!(!at(249).is_over());
        assert!(at(250).is_over(), "half the explosion's length");

        // A spark of three frames shows its first and its last, each whole.
        let spark = BoardEffect::flipbook(&SPARK, Vec2::ZERO).quickened(2);
        let at = |ms| spark.clone().started(Duration::from_millis(ms));
        assert_eq!(at(50).frame(), UiFrame::EffectsHit2);
        assert!(!at(99).is_over());
        assert!(at(100).is_over());
        assert_eq!(
            quickened_length(spark_length(), 2),
            Duration::from_millis(100)
        );
    }

    #[test]
    fn the_reticle_speeds_up_toward_its_target_and_lands_on_it() {
        let travel = Duration::from_millis(300);
        let effect = BoardEffect::reticle(Vec2::ZERO, Vec2::new(32.0, 0.0), travel);
        let x = |ms| {
            effect
                .clone()
                .started(Duration::from_millis(ms))
                .position()
                .x
        };
        assert_eq!(x(0), 0.0);
        assert!(x(150) < 16.0, "eases in, so half the time is not halfway");
        assert_eq!(x(300), 32.0);
        assert!(effect.clone().started(travel).is_over());
    }

    fn map(width: u8, height: u8) -> GameMap {
        let mut map = GameMap::default();
        map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(width, height),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        map
    }

    #[test]
    fn an_effect_on_an_edge_tile_stays_on_the_drawn_map() {
        let map = map(10, 10);
        let drawn = Rect::from_center_size(Vec2::ZERO, map_visual_world_size(&map));
        for kind in [
            EffectKind::Explosion,
            EffectKind::Reticle,
            EffectKind::Spark,
        ] {
            for (x, y) in [(0, 0), (9, 0), (0, 9), (9, 9), (4, 0), (0, 4)] {
                let middle = effect_anchor(kind, Pos::new(x, y), &map);
                let sprite = Rect::from_center_half_size(middle, kind.half_size());
                assert_eq!(
                    drawn.union(sprite),
                    drawn,
                    "{kind:?} on {x},{y} at {middle}"
                );
                assert_eq!(
                    middle,
                    middle.round(),
                    "{kind:?} on {x},{y} on whole texels"
                );
            }
        }
        // Inside the map nothing moves.
        let inner = Pos::new(4, 4);
        assert_eq!(
            effect_anchor(EffectKind::Explosion, inner, &map),
            tile_center_world_position(inner, &map).to_vec2() + Vec2::new(0.0, 8.0)
        );
    }

    #[test]
    fn a_count_centers_its_digits_over_the_tile() {
        let mut map = GameMap::default();
        map.set(awbrn_map::AwbrnMap::new(
            awbrn_map::Dimensions::new(2, 2),
            awbrn_types::GraphicalTerrain::Plain,
        ));
        let center = tile_center_world_position(Pos::new(0, 0), &map).to_vec2();
        let two = count(Pos::new(0, 0), 15, Duration::from_millis(100), &map);
        assert_eq!(
            two.iter()
                .map(|(effect, _)| (effect.frame(), effect.position() - center))
                .collect::<Vec<_>>(),
            [
                (UiFrame::Health1, Vec2::new(-4.0, 4.5)),
                (UiFrame::Health5, Vec2::new(4.0, 4.5)),
            ]
        );
        let one = count(Pos::new(0, 0), 0, Duration::from_millis(100), &map);
        assert_eq!(one[0].0.frame(), UiFrame::Health0);
        assert_eq!(one[0].0.position() - center, Vec2::new(0.0, 4.5));
    }

    /// The texels each glyph of a row covers, left to right, and its frame.
    fn row(effects: &[(BoardEffect, f32)], at: u64) -> Vec<(UiFrame, Vec2)> {
        effects
            .iter()
            .map(|(effect, _)| {
                let effect = effect.clone().started(Duration::from_millis(at));
                (effect.frame(), effect.position())
            })
            .collect()
    }

    #[test]
    fn a_change_of_hp_rises_over_the_unit_and_stands_there() {
        let map = map(10, 10);
        let tile = Pos::new(4, 4);
        let center = tile_center_world_position(tile, &map).to_vec2();
        let lost = hp_change(tile, -4, HP_CHANGE_LENGTH, true, &map);
        let glyphs = [UiFrame::EffectsMinus, UiFrame::Health4];
        let at = |ms| {
            row(&lost, ms)
                .into_iter()
                .map(|(_, at)| at - center)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            row(&lost, 0).iter().map(|g| g.0).collect::<Vec<_>>(),
            glyphs
        );
        assert_eq!(at(0), [Vec2::new(-4.0, -0.5), Vec2::new(4.0, -0.5)]);
        assert!(at(75)[0].y > 2.0, "it slows as it rises: {:?}", at(75));
        assert_eq!(at(150), [Vec2::new(-4.0, 4.5), Vec2::new(4.0, 4.5)]);
        assert_eq!(at(600), at(150));

        // For less motion it stands there from the first.
        let still = hp_change(tile, 2, HP_CHANGE_LENGTH, false, &map);
        assert_eq!(row(&still, 0)[0].0, UiFrame::EffectsPlus);
        assert_eq!(row(&still, 0), row(&still, 600));
        assert_eq!(row(&still, 0)[0].1.y - center.y, 4.5);
        assert_ne!(still[0].0.tint, lost[0].0.tint);
    }

    #[test]
    fn a_change_of_hp_on_an_edge_tile_keeps_its_glyphs_apart_and_on_the_map() {
        let map = map(10, 10);
        let drawn = Rect::from_center_size(Vec2::ZERO, map_visual_world_size(&map));
        for (x, y) in [(0, 0), (9, 0), (0, 9), (9, 9)] {
            let lost = hp_change(Pos::new(x, y), -10, HP_CHANGE_LENGTH, true, &map);
            for ms in [0, 80, 400] {
                let glyphs = row(&lost, ms);
                assert_eq!(glyphs.len(), 3);
                for pair in glyphs.windows(2) {
                    assert_eq!(pair[1].1.x - pair[0].1.x, 8.0, "{x},{y}");
                }
                for (_, at) in glyphs {
                    let glyph = Rect::from_center_half_size(at, Vec2::new(4.0, 3.5));
                    assert_eq!(drawn.union(glyph), drawn, "{x},{y} at {at}");
                }
            }
        }
    }

    /// A supplied unit's mark hides no digit, its own or a neighbor's: it
    /// keeps to the top of its own tile, on the map's edge as well.
    #[test]
    fn a_supply_mark_keeps_to_the_top_of_its_own_tile() {
        let map = map(10, 10);
        for (x, y) in [(4, 4), (9, 4), (0, 0), (9, 9)] {
            let tile = Pos::new(x, y);
            let center = tile_center_world_position(tile, &map).to_vec2();
            let top =
                Rect::from_corners(center + Vec2::new(-8.0, 0.0), center + Vec2::new(8.0, 8.0));
            let mark = row(&supplied(tile, HP_CHANGE_LENGTH, &map), 0);
            let sizes = [
                (UiFrame::EffectsPlus, Vec2::new(8.0, 7.0)),
                (UiFrame::Fuel, Vec2::new(7.0, 8.0)),
            ];
            assert_eq!(mark.len(), sizes.len());
            for ((frame, at), (expected, size)) in mark.into_iter().zip(sizes) {
                assert_eq!(frame, expected);
                let glyph = Rect::from_center_size(at, size);
                assert_eq!(top.union(glyph), top, "{frame:?} on {x},{y}");
                let corner = glyph.min - center;
                assert_eq!(corner, corner.round(), "on whole texels");
            }
        }
    }

    #[test]
    fn a_nudged_unit_goes_by_whole_texels_and_comes_home() {
        let home = Vec3::new(8.5, -4.0, 6.0);
        let nudge = Nudge {
            home,
            throw: Vec2::new(-3.0, 0.0),
            hurt: true,
            born: Duration::ZERO,
            lasts: Duration::from_millis(100),
        };
        let at = |ms| nudge.at(Duration::from_millis(ms));
        assert_eq!(at(0), Some((home + Vec3::new(-3.0, 0.0, 0.0), HURT)));
        assert_eq!(
            at(50),
            Some((home + Vec3::new(-1.0, 0.0, 0.0), Color::WHITE))
        );
        assert_eq!(at(100), None);
    }

    /// Every way a nudge ends leaves the unit where it stands, untinted.
    #[test]
    fn a_nudge_cut_short_puts_the_unit_back() {
        let home = Vec3::new(8.0, 8.0, 6.0);
        let nudge = Nudge {
            home,
            throw: Vec2::new(2.0, 0.0),
            hurt: true,
            born: Duration::ZERO,
            lasts: Duration::from_millis(100),
        };
        for cut in [false, true] {
            let mut app = App::new();
            app.init_resource::<Time>()
                .add_systems(Update, animate_nudges);
            let unit = app
                .world_mut()
                .spawn((nudge, Transform::from_translation(home), Sprite::default()))
                .id();
            app.update();
            let place = |app: &App| app.world().get::<Transform>(unit).unwrap().translation;
            let tint = |app: &App| app.world().get::<Sprite>(unit).unwrap().color;
            assert_eq!(place(&app), home + Vec3::X * 2.0);
            assert_eq!(tint(&app), HURT);
            if cut {
                settle_nudges(app.world_mut());
            } else {
                (app.world_mut().resource_mut::<Time>()).advance_by(nudge.lasts);
                app.update();
            }
            assert_eq!((place(&app), tint(&app)), (home, Color::WHITE), "{cut}");
            assert!(app.world().get::<Nudge>(unit).is_none());
        }
    }
}
