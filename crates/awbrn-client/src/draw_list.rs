//! What Bevy would draw, kept as a list of nodes that per-frame changes bring
//! up to date, for a renderer that is not Bevy.
//!
//! Space is y-down world units: Bevy's world with y negated, still centered
//! on the map. Nodes never move with the camera; the backend places the whole
//! board by [`DrawView`], so a pan is one change.
//!
//! Each frame the backend applies the [`DrawChange`]s in order, then reads
//! every id in [`DrawFrame::changed`] from [`DrawFrame::nodes`], creating a
//! node for an id it does not hold. A node only names textures registered in
//! its frame or before. The backend draws without antialiasing. The view's
//! origin already sits on a whole device pixel; nodes keep their fractional
//! geometry, as rounding each would make walks and the reticle step.
//!
//! Colors on the wire are straight-alpha sRGB. To look as Bevy does, the
//! backend decodes them and the texels to linear light, tints and blends
//! there, and encodes the result; the fog and the editor marks rely on it.
//!
//! A texture sheet is registered by its [`TextureKey`] once its image exists,
//! and the backend brings its own pixels; an image made in memory is sent as
//! pixels; an image loaded by path without a key is hidden.
//!
//! The web applier replays frames that `tests/scene_baseline/draw_list.rs`
//! drains into `web/test/fixtures/draw_list`, and must end on the same model.
//!
//! Left for later: as in Bevy, atlas layouts are read when a sprite changes,
//! not when they do.

use crate::core::view::{Prescale, PrescaledTarget, ViewTransform, Viewport, canvas_origin};
use crate::textures::{KeyedTextures, TextureKey};
use bevy::asset::AssetEventSystems;
use bevy::camera::visibility::VisibilitySystems;
use bevy::ecs::entity::EntityHashMap;
use bevy::ecs::system::{RegisteredSystemError, SystemParam};
use bevy::image::{ImageFilterMode, ImageSampler};
use bevy::platform::collections::HashMap;
use bevy::prelude::*;
use bevy::sprite::{Anchor, SpriteAlphaMode};
use serde::{Serialize, Serializer};
use std::mem::offset_of;
use std::sync::Arc;
use wgpu_types::{TextureDimension, TextureFormat};

/// Keeps [`DrawList`] up to date. [`crate::AwbrnPlugin`] leaves it out; a
/// backend that is not Bevy adds it and drains the list every frame.
#[derive(Debug, Default)]
pub struct DrawListPlugin;

/// Where [`DrawList`] is brought up to date, once transforms, visibility and
/// image events are settled.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct DrawListSystems;

impl Plugin for DrawListPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<DrawList>()
            .init_resource::<ViewTransform>()
            .init_resource::<Viewport>()
            .init_resource::<Prescale>()
            .init_resource::<ClearColor>()
            .add_observer(remove_node)
            .configure_sets(
                PostUpdate,
                DrawListSystems
                    .after(TransformSystems::Propagate)
                    .after(VisibilitySystems::VisibilityPropagate)
                    .after(AssetEventSystems),
            )
            .add_systems(PostUpdate, update_draw_list.in_set(DrawListSystems));
    }

    fn finish(&self, app: &mut App) {
        let plugins = app.get_added_plugins::<ImagePlugin>();
        if let Some(images) = plugins.first() {
            let filter = images.default_sampler.mag_filter.into();
            app.world_mut().resource_mut::<DrawList>().default_filter = filter;
        }
    }
}

/// A node's index in [`DrawFrame::nodes`].
#[repr(transparent)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct NodeId(pub u32);

impl NodeId {
    fn index(self) -> usize {
        self.0 as usize
    }
}

/// A texture registered by a [`DrawChange`].
#[repr(transparent)]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct TextureId(pub u32);

impl TextureId {
    /// One white texel, never registered.
    pub const WHITE: Self = Self(0);

    /// The id `key`'s sheet always has, whatever was drawn first. Each is
    /// set here, so reordering [`TextureKey::ALL`] renumbers nothing. Images
    /// made in memory take the ids after the sheets' (see [`Self::SHEETS`]).
    pub const fn keyed(key: TextureKey) -> Self {
        match key {
            TextureKey::Tiles => Self(1),
            TextureKey::Units => Self(2),
            TextureKey::UnitsSpent => Self(3),
            TextureKey::Ui => Self(4),
        }
    }

    /// How many ids the sheets keep, from 1: the highest of
    /// [`Self::keyed`].
    pub const SHEETS: u32 = 4;

    fn index(self) -> usize {
        self.0 as usize - 1
    }
}

bitflags::bitflags! {
    #[repr(transparent)]
    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
    pub struct DrawFlags: u32 {
        const VISIBLE = 1;
        /// Mirrors the texels within the node, which stays where it is: in
        /// Pixi, a negated scale x with an anchor x of `1 - anchor[0]`.
        const FLIP_X = 1 << 1;
        const FLIP_Y = 1 << 2;
        /// Repeats `source` across `size` along x.
        const TILE_X = 1 << 3;
        const TILE_Y = 1 << 4;
        /// Draws every texel at full alpha.
        const OPAQUE = 1 << 5;
    }
}

/// Words in a [`DrawNode`].
pub const NODE_STRIDE: usize = 22;

const _: () = assert!(size_of::<DrawNode>() == NODE_STRIDE * 4);

/// One drawn sprite, as 4-byte words in field order: f32 but for the last two,
/// which are u32, so one buffer reads as a `Float32Array` and a `Uint32Array`.
/// [`DrawNode::layout`] describes it for a backend to check.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct DrawNode {
    /// Words 0-5: the affine map (a, b, c, d, tx, ty) from the node's own
    /// y-down space, where the anchor sits at the origin, to the world: x' =
    /// a x + c y + tx and y' = b x + d y + ty, as Pixi's `Matrix`.
    pub transform: [f32; 6],
    /// Word 6: higher draws on top; equal z in no set order, as in Bevy.
    pub z: f32,
    /// Words 7-8: the size drawn; 0×0 is the texture's own.
    pub size: [f32; 2],
    /// Words 9-10: the point at the origin, as a fraction of `size` from the
    /// top left.
    pub anchor: [f32; 2],
    /// Words 11-14: the texels drawn, as x, y, width and height from the
    /// texture's top left; all zero is the whole texture.
    pub source: [f32; 4],
    /// Words 15-18: straight-alpha sRGB, multiplied into the texels.
    pub tint: [f32; 4],
    /// Word 19: a tile's size as a multiple of `source`, under
    /// [`DrawFlags::TILE_X`] or [`DrawFlags::TILE_Y`].
    pub tile_stretch: f32,
    /// Word 20.
    pub texture: TextureId,
    /// Word 21.
    pub flags: DrawFlags,
}

/// How a [`DrawNode`] lies in memory, for a backend to read rather than
/// assume.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct NodeLayout {
    pub stride: usize,
    pub fields: Vec<NodeField>,
    pub flags: Vec<NodeFlag>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct NodeField {
    pub name: &'static str,
    /// The first word, from the node's start.
    pub word: usize,
    pub words: usize,
    pub scalar: Scalar,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub enum Scalar {
    F32,
    U32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct NodeFlag {
    pub name: &'static str,
    pub bits: u32,
}

/// A field type as words on the wire.
trait Wire {
    const SCALAR: Scalar;
    const WORDS: usize;
}

impl<const N: usize> Wire for [f32; N] {
    const SCALAR: Scalar = Scalar::F32;
    const WORDS: usize = N;
}

impl Wire for f32 {
    const SCALAR: Scalar = Scalar::F32;
    const WORDS: usize = 1;
}

impl Wire for TextureId {
    const SCALAR: Scalar = Scalar::U32;
    const WORDS: usize = 1;
}

impl Wire for DrawFlags {
    const SCALAR: Scalar = Scalar::U32;
    const WORDS: usize = 1;
}

fn field<T: Wire>(name: &'static str, offset: usize, _: fn(&DrawNode) -> &T) -> NodeField {
    NodeField {
        name,
        word: offset / 4,
        words: T::WORDS,
        scalar: T::SCALAR,
    }
}

impl DrawNode {
    pub fn layout() -> NodeLayout {
        macro_rules! fields {
            ($($name:ident),*) => {
                vec![$(field(
                    stringify!($name),
                    offset_of!(DrawNode, $name),
                    |node| &node.$name,
                )),*]
            };
        }
        let flags = DrawFlags::all().iter_names();
        NodeLayout {
            stride: NODE_STRIDE,
            fields: fields!(
                transform,
                z,
                size,
                anchor,
                source,
                tint,
                tile_stretch,
                texture,
                flags
            ),
            flags: (flags.map(|(name, flag)| NodeFlag {
                name,
                bits: flag.bits(),
            }))
            .collect(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub enum TextureFilter {
    Nearest,
    /// Bevy's own default.
    #[default]
    Linear,
}

impl From<ImageFilterMode> for TextureFilter {
    fn from(mode: ImageFilterMode) -> Self {
        match mode {
            ImageFilterMode::Nearest => Self::Nearest,
            ImageFilterMode::Linear => Self::Linear,
        }
    }
}

/// Where the board sits on the canvas, in the canvas's device pixels.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct DrawView {
    /// Device pixels from the canvas's top left to world (0, 0): whole, so
    /// texels land on pixels as they do in Bevy.
    pub origin: [i32; 2],
    /// Device pixels per world unit.
    pub scale: f32,
    /// Where the board is drawn first when it is resampled, then filtered
    /// onto the canvas in linear light (see [`Prescale`]); absent, it is
    /// drawn straight onto the canvas.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(target_family = "wasm", tsify(optional))]
    pub prescaled: Option<DrawTarget>,
}

impl DrawView {
    /// The board as `view` places it on `viewport`, drawn into the target
    /// `prescale` asks for: the very target Bevy draws into.
    pub fn new(view: &ViewTransform, viewport: &Viewport, prescale: Prescale) -> Self {
        let origin = canvas_origin(view, viewport);
        Self {
            origin: [origin.x as i32, origin.y as i32],
            scale: view.scale * viewport.scale_factor,
            prescaled: (prescale.target(view, viewport))
                .map(|target| DrawTarget::new(target, prescale)),
        }
    }
}

/// A target of its own a resampled board is drawn into: see
/// [`PrescaledTarget`], which this is.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct DrawTarget {
    /// The target's size in its pixels.
    pub width: u32,
    pub height: u32,
    /// Target pixels per world unit.
    pub scale: f32,
    /// Target pixels from its top left to world (0, 0), y down: whole.
    pub origin: [i32; 2],
    /// Target pixels per canvas device pixel.
    pub ratio: f32,
    /// Canvas device pixels from the canvas's top left to the target's.
    pub offset: [f32; 2],
}

impl DrawTarget {
    fn new(target: PrescaledTarget, prescale: Prescale) -> Self {
        Self {
            width: target.size.x,
            height: target.size.y,
            scale: prescale.0 as f32,
            origin: [target.origin.x as i32, target.origin.y as i32],
            ratio: target.ratio,
            offset: target.offset.to_array(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub struct DrawGlobals {
    /// Straight-alpha sRGB.
    pub clear_color: [f32; 4],
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
pub enum DrawChange {
    /// Drop every node and texture: what follows is the whole scene.
    Reset,
    /// A texture sheet, whose pixels the backend loads itself.
    TextureKey {
        id: TextureId,
        key: TextureKey,
        filter: TextureFilter,
    },
    /// A texture made in memory, or remade under the same id: sRGB RGBA8
    /// rows, top first.
    TexturePixels {
        id: TextureId,
        width: u32,
        height: u32,
        filter: TextureFilter,
        #[serde(serialize_with = "as_bytes")]
        #[cfg_attr(target_family = "wasm", tsify(type = "Uint8Array"))]
        rgba8: Arc<[u8]>,
    },
    /// The texture is gone; the nodes that drew it change in this frame.
    TextureRemove {
        id: TextureId,
    },
    /// The node is gone. A later [`DrawFrame::changed`] may bring its id
    /// back as a new node.
    Remove {
        id: NodeId,
    },
    View(DrawView),
    Globals(DrawGlobals),
}

fn as_bytes<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_bytes(bytes)
}

/// What changed since the last drain.
#[derive(Debug)]
pub struct DrawFrame<'a> {
    pub changes: &'a [DrawChange],
    /// Nodes to create or update from `nodes`.
    pub changed: &'a [NodeId],
    /// Every node, by [`NodeId`]. Ids not live hold stale values.
    pub nodes: &'a [DrawNode],
}

impl DrawFrame<'_> {
    pub fn upserts(&self) -> impl Iterator<Item = (NodeId, &DrawNode)> {
        (self.changed.iter()).map(|&id| (id, &self.nodes[id.index()]))
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
enum Slot {
    #[default]
    Free,
    /// Live, and not yet drained.
    Unsent,
    Sent,
}

#[derive(Debug)]
struct Texture {
    image: AssetId<Image>,
    /// None for an image made in memory.
    key: Option<TextureKey>,
    /// What the backend was last sent for it, while it holds it.
    registration: Option<DrawChange>,
}

/// The nodes and the changes to them that a drain has not taken yet.
#[derive(Resource, Debug, Default)]
pub struct DrawList {
    ids: EntityHashMap<NodeId>,
    slots: Vec<Slot>,
    free: Vec<NodeId>,
    /// What the backend holds for each sent node that is not dirty.
    nodes: Vec<DrawNode>,
    /// Written since the last drain. A removal clears it, so a slot reused
    /// before a drain sends nothing of the old node.
    dirty: Vec<bool>,
    changed: Vec<NodeId>,
    drained: Vec<NodeId>,
    changes: Vec<DrawChange>,
    drained_changes: Vec<DrawChange>,
    /// Texture id `n` is `textures[n - 1]`: the keyed sheets first, each at
    /// its own place whether drawn yet or not (see [`TextureId::keyed`]),
    /// then the images made in memory.
    textures: Vec<Option<Texture>>,
    by_image: HashMap<AssetId<Image>, TextureId>,
    default_filter: TextureFilter,
    view: Option<DrawView>,
    globals: Option<DrawGlobals>,
    /// Whether an update has written every sprite once.
    encoded: bool,
    snapshot: bool,
    warned: Vec<&'static str>,
}

impl DrawList {
    /// The node drawing `entity`.
    pub fn id(&self, entity: Entity) -> Option<NodeId> {
        self.ids.get(&entity).copied()
    }

    pub fn drain(&mut self) -> DrawFrame<'_> {
        if std::mem::take(&mut self.snapshot) {
            self.fill_snapshot();
        }
        std::mem::swap(&mut self.changes, &mut self.drained_changes);
        self.changes.clear();
        std::mem::swap(&mut self.changed, &mut self.drained);
        self.changed.clear();
        let (slots, dirty) = (&mut self.slots, &mut self.dirty);
        self.drained.retain(|&id| {
            if !std::mem::take(&mut dirty[id.index()]) {
                return false;
            }
            slots[id.index()] = Slot::Sent;
            true
        });
        DrawFrame {
            changes: &self.drained_changes,
            changed: &self.drained,
            nodes: &self.nodes,
        }
    }

    /// Makes the next drain a [`DrawChange::Reset`] and the whole scene as
    /// last brought up to date, for a backend that lost what came before.
    ///
    /// The page asks for none: Pixi keeps every texture's source, and loads
    /// them again itself after a lost context. It is kept for a backend that
    /// cannot, and the web applier's fixture is recorded from one, so the
    /// applier is held to a whole scene arriving over one it holds.
    pub fn request_snapshot(&mut self) {
        self.snapshot = true;
    }

    /// A list with this one's settings that has sent nothing.
    #[doc(hidden)]
    pub fn empty_like(&self) -> Self {
        Self {
            default_filter: self.default_filter,
            ..default()
        }
    }

    fn fill_snapshot(&mut self) {
        self.changes.clear();
        self.changes.push(DrawChange::Reset);
        let registrations = (self.textures.iter().flatten()).filter_map(|t| t.registration.clone());
        self.changes.extend(registrations);
        self.changes.extend(self.view.map(DrawChange::View));
        self.changes.extend(self.globals.map(DrawChange::Globals));
        self.changed.clear();
        for (index, slot) in self.slots.iter().enumerate() {
            self.dirty[index] = *slot != Slot::Free;
            if self.dirty[index] {
                self.changed.push(NodeId(index as u32));
            }
        }
    }

    fn add(&mut self, entity: Entity) -> NodeId {
        let id = self.free.pop().unwrap_or_else(|| {
            self.slots.push(Slot::Free);
            self.nodes.push(DrawNode::default());
            self.dirty.push(false);
            NodeId(self.slots.len() as u32 - 1)
        });
        self.slots[id.index()] = Slot::Unsent;
        self.ids.insert(entity, id);
        id
    }

    fn remove(&mut self, entity: Entity) {
        let Some(id) = self.ids.remove(&entity) else {
            return;
        };
        if std::mem::take(&mut self.slots[id.index()]) == Slot::Sent {
            self.changes.push(DrawChange::Remove { id });
        }
        self.dirty[id.index()] = false;
        self.free.push(id);
    }

    /// Sends `node` unless the backend already holds exactly it.
    fn write(&mut self, id: NodeId, node: DrawNode) {
        let i = id.index();
        let held = self.slots[i] == Slot::Sent && !self.dirty[i] && self.nodes[i] == node;
        if held {
            return;
        }
        self.rewrite(id, node);
    }

    /// Write `node` even when the backend holds it as it is, because what it
    /// draws from has changed under it.
    fn rewrite(&mut self, id: NodeId, node: DrawNode) {
        let i = id.index();
        self.nodes[i] = node;
        if !std::mem::replace(&mut self.dirty[i], true) {
            self.changed.push(id);
        }
    }

    fn warn_once(&mut self, kind: &'static str) {
        if !self.warned.contains(&kind) {
            self.warned.push(kind);
            warn!("The draw list passes on {kind} as best it can");
        }
    }

    /// The texture `image` draws from, registered with the backend, or
    /// `None` while it cannot be.
    fn texture(&mut self, image: &Handle<Image>, sources: &TextureSources) -> Option<TextureId> {
        if *image == Handle::default() {
            return Some(TextureId::WHITE);
        }
        let image = image.id();
        let id = match self.by_image.get(&image) {
            Some(&id) => id,
            None => {
                let key = sources.keyed.as_ref().and_then(|keyed| keyed.key(image));
                if key.is_none() && sources.server.get_path(image).is_some() {
                    self.warn_once("an image loaded by path rather than by key");
                    return None;
                }
                let texture = Texture {
                    image,
                    key,
                    registration: None,
                };
                // The sheets' places are kept for them, so an id does not
                // hang on which sprite happened to be drawn first.
                let sheets = TextureId::SHEETS as usize;
                if self.textures.len() < sheets {
                    self.textures.resize_with(sheets, || None);
                }
                let id = match key {
                    Some(key) => TextureId::keyed(key),
                    None => {
                        self.textures.push(None);
                        TextureId(self.textures.len() as u32)
                    }
                };
                // A sheet's image is set once. Were another to take its id,
                // the old image going would take the id from the new one.
                debug_assert!(
                    (self.textures[id.index()].as_ref()).is_none_or(|held| held.image == image),
                    "the {key:?} sheet's id already holds another image",
                );
                self.textures[id.index()] = Some(texture);
                self.by_image.insert(image, id);
                id
            }
        };
        self.send_texture(id, sources).then_some(id)
    }

    /// Registers `id` unless the backend holds it; false while it cannot.
    fn send_texture(&mut self, id: TextureId, sources: &TextureSources) -> bool {
        if self.entry(id).registration.is_some() {
            return true;
        }
        let Some(change) = self.texture_change(id, sources) else {
            return false;
        };
        self.changes.push(change.clone());
        self.entry_mut(id).registration = Some(change);
        true
    }

    /// The texture handed out as `id`.
    fn entry(&self, id: TextureId) -> &Texture {
        self.textures[id.index()]
            .as_ref()
            .expect("an id handed out has its texture")
    }

    fn entry_mut(&mut self, id: TextureId) -> &mut Texture {
        self.textures[id.index()]
            .as_mut()
            .expect("an id handed out has its texture")
    }

    fn texture_change(&mut self, id: TextureId, sources: &TextureSources) -> Option<DrawChange> {
        let texture = self.entry(id);
        let (image, key) = (sources.images.get(texture.image), texture.key);
        let Some(image) = image else {
            // A sheet still loading is not worth a warning.
            if key.is_none() {
                self.warn_once("an image that is not made yet");
            }
            return None;
        };
        if let Some(key) = key {
            let filter = self.filter(&key.sampler());
            return Some(DrawChange::TextureKey { id, key, filter });
        }
        let descriptor = &image.texture_descriptor;
        let (width, height) = (image.width(), image.height());
        let readable = descriptor.format == TextureFormat::Rgba8UnormSrgb
            && descriptor.dimension == TextureDimension::D2
            && descriptor.size.depth_or_array_layers == 1
            && descriptor.mip_level_count == 1;
        let rgba8 = image
            .data
            .as_ref()
            .filter(|data| readable && data.len() == width as usize * height as usize * 4);
        let Some(rgba8) = rgba8 else {
            self.warn_once("an image that is not one sRGB RGBA8 level in memory");
            return None;
        };
        Some(DrawChange::TexturePixels {
            id,
            width,
            height,
            filter: self.filter(&image.sampler),
            rgba8: Arc::from(rgba8.as_slice()),
        })
    }

    fn filter(&self, sampler: &ImageSampler) -> TextureFilter {
        match sampler {
            ImageSampler::Default => self.default_filter,
            ImageSampler::Descriptor(sampler) => sampler.mag_filter.into(),
        }
    }

    /// Follows an image as it appears, changes and goes. Returns the image
    /// when the nodes drawing it must be written again: as it comes to be
    /// drawn or stops, and as a made image is remade at another size, which
    /// a backend places each node by.
    fn image_event(
        &mut self,
        event: &AssetEvent<Image>,
        sources: &TextureSources,
    ) -> Option<AssetId<Image>> {
        let (AssetEvent::Added { id }
        | AssetEvent::Modified { id }
        | AssetEvent::LoadedWithDependencies { id }
        | AssetEvent::Removed { id }) = *event
        else {
            return None;
        };
        let &texture = self.by_image.get(&id)?;
        let entry = self.entry(texture);
        let (sent, made) = (entry.registration.is_some(), entry.key.is_none());
        let sent_size = pixel_size(entry.registration.as_ref());
        let change = match event {
            AssetEvent::Removed { .. } => None,
            AssetEvent::Modified { .. } if made => self.texture_change(texture, sources),
            _ if sent => return None,
            _ => self.texture_change(texture, sources),
        };
        match &change {
            Some(change) => self.changes.push(change.clone()),
            None if sent => self.changes.push(DrawChange::TextureRemove { id: texture }),
            None => return None,
        }
        let resized = sent_size
            .zip(pixel_size(change.as_ref()))
            .is_some_and(|(before, after)| before != after);
        let now = change.is_some();
        self.entry_mut(texture).registration = change;
        (now != sent || resized).then_some(id)
    }

    fn node(
        &mut self,
        (sprite, anchor, global, visibility): (
            &Sprite,
            &Anchor,
            &GlobalTransform,
            &InheritedVisibility,
        ),
        sources: &TextureSources,
    ) -> DrawNode {
        let affine = global.affine();
        let (x, y, t) = (
            affine.matrix3.x_axis,
            affine.matrix3.y_axis,
            affine.translation,
        );
        let source = self.source_rect(sprite, &sources.layouts);
        let quad = (sprite.custom_size).or(source.map(|rect| rect.size()));
        let size = quad.unwrap_or(Vec2::ZERO);
        let texture = self.texture(&sprite.image, sources);
        let mut flags = DrawFlags::empty();
        // Bevy draws a quad with no area for these.
        let degenerate = quad.is_some_and(|quad| quad.cmpeq(Vec2::ZERO).any())
            || source.is_some_and(|rect| rect.is_empty());
        flags.set(
            DrawFlags::VISIBLE,
            visibility.get() && texture.is_some() && !degenerate,
        );
        flags.set(DrawFlags::FLIP_X, sprite.flip_x);
        flags.set(DrawFlags::FLIP_Y, sprite.flip_y);
        let mut tile_stretch = 1.0;
        // Bevy fits an image mode to a custom size, and has none without.
        match (&sprite.image_mode, sprite.custom_size) {
            (_, None) | (SpriteImageMode::Auto, _) => {}
            (
                SpriteImageMode::Tiled {
                    tile_x,
                    tile_y,
                    stretch_value,
                },
                Some(_),
            ) => {
                flags.set(DrawFlags::TILE_X, *tile_x);
                flags.set(DrawFlags::TILE_Y, *tile_y);
                tile_stretch = *stretch_value;
            }
            (SpriteImageMode::Scale(_), _) => self.warn_once("a scaled image mode"),
            (SpriteImageMode::Sliced(_), _) => self.warn_once("a sliced image mode"),
        }
        match sprite.alpha_mode {
            SpriteAlphaMode::Blend => {}
            SpriteAlphaMode::Opaque => flags.insert(DrawFlags::OPAQUE),
            SpriteAlphaMode::Mask(_) => self.warn_once("a masked alpha mode"),
        }
        let source = source.map_or([0.0; 4], |r| [r.min.x, r.min.y, r.width(), r.height()]);
        DrawNode {
            transform: [x.x, -x.y, -y.x, y.y, t.x, -t.y],
            z: t.z,
            size: size.to_array(),
            anchor: [0.5 + anchor.0.x, 0.5 - anchor.0.y],
            source,
            tint: sprite.color.to_srgba().to_f32_array(),
            tile_stretch,
            texture: texture.unwrap_or(TextureId::WHITE),
            flags,
        }
    }

    /// The texels a sprite draws, as Bevy picks them: the atlas frame, its
    /// index held to the last, with the sprite's rect read from its corner.
    fn source_rect(
        &mut self,
        sprite: &Sprite,
        layouts: &Assets<TextureAtlasLayout>,
    ) -> Option<Rect> {
        let layout = (sprite.texture_atlas.as_ref())
            .and_then(|atlas| Some((atlas.index, layouts.get(&atlas.layout)?)));
        let frame = match layout {
            Some((index, layout)) => match layout.textures.len().checked_sub(1) {
                Some(last) => Some(layout.textures[index.min(last)].as_rect()),
                None => {
                    self.warn_once("an empty atlas");
                    None
                }
            },
            None => None,
        };
        match (frame, sprite.rect) {
            (Some(frame), Some(rect)) => Some(Rect {
                min: rect.min + frame.min,
                max: rect.max + frame.min,
            }),
            (frame, rect) => rect.or(frame),
        }
    }
}

/// The size of a made image as it was sent.
fn pixel_size(change: Option<&DrawChange>) -> Option<(u32, u32)> {
    match change? {
        DrawChange::TexturePixels { width, height, .. } => Some((*width, *height)),
        _ => None,
    }
}

/// A sprite without every part a node is made from leaves the list until it
/// has them again.
fn remove_node(
    remove: On<Remove<(Sprite, Anchor, GlobalTransform, InheritedVisibility)>>,
    mut list: ResMut<DrawList>,
) {
    list.remove(remove.entity);
}

#[derive(SystemParam)]
struct TextureSources<'w> {
    server: Res<'w, AssetServer>,
    keyed: Option<Res<'w, KeyedTextures>>,
    images: Res<'w, Assets<Image>>,
    layouts: Res<'w, Assets<TextureAtlasLayout>>,
}

#[derive(SystemParam)]
struct Board<'w> {
    view: Res<'w, ViewTransform>,
    viewport: Res<'w, Viewport>,
    prescale: Res<'w, Prescale>,
    clear_color: Res<'w, ClearColor>,
}

type NodeItem<'a> = (
    Entity,
    &'a Sprite,
    &'a Anchor,
    &'a GlobalTransform,
    &'a InheritedVisibility,
);

type NodeChanged = Or<(
    Changed<Sprite>,
    Changed<Anchor>,
    Changed<GlobalTransform>,
    Changed<InheritedVisibility>,
)>;

/// Brings the list up to date outside the schedule.
#[doc(hidden)]
pub fn update_draw_list_now(world: &mut World) -> Result<(), RegisteredSystemError> {
    world.run_system_cached(update_draw_list)
}

fn update_draw_list(
    mut list: ResMut<DrawList>,
    changed: Query<NodeItem, NodeChanged>,
    all: Query<NodeItem>,
    sources: TextureSources,
    mut image_events: MessageReader<AssetEvent<Image>>,
    board: Board,
) {
    let list = &mut *list;
    let everything = !std::mem::replace(&mut list.encoded, true);
    let stale: Vec<_> = (image_events.read())
        .filter_map(|event| list.image_event(event, &sources))
        .collect();

    let current = DrawView::new(&board.view, &board.viewport, *board.prescale);
    if list.view != Some(current) {
        list.view = Some(current);
        list.changes.push(DrawChange::View(current));
    }
    let current = DrawGlobals {
        clear_color: board.clear_color.0.to_srgba().to_f32_array(),
    };
    if list.globals != Some(current) {
        list.globals = Some(current);
        list.changes.push(DrawChange::Globals(current));
    }

    let mut write = |(entity, sprite, anchor, global, visibility): NodeItem, again: bool| {
        let id = list.id(entity).unwrap_or_else(|| list.add(entity));
        let node = list.node((sprite, anchor, global, visibility), &sources);
        if again {
            list.rewrite(id, node);
        } else {
            list.write(id, node);
        }
    };
    if everything {
        all.iter().for_each(|item| write(item, false));
        return;
    }
    changed.iter().for_each(|item| write(item, false));
    if !stale.is_empty() {
        (all.iter())
            .filter(|(_, sprite, ..)| stale.contains(&sprite.image.id()))
            .for_each(|item| write(item, true));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::asset::RenderAssetUsages;
    use bevy::image::ImageSamplerDescriptor;
    use wgpu_types::Extent3d;

    fn app() -> App {
        app_with(ImagePlugin::default())
    }

    fn app_with(images: ImagePlugin) -> App {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            images,
            bevy::image::TextureAtlasPlugin,
            TransformPlugin,
            bevy::camera::visibility::VisibilityPlugin,
            bevy::mesh::MeshPlugin,
            DrawListPlugin,
        ));
        app.finish();
        app.cleanup();
        app
    }

    struct Drained {
        changes: Vec<DrawChange>,
        upserts: Vec<(NodeId, DrawNode)>,
    }

    fn drain(app: &mut App) -> Drained {
        app.update();
        let mut list = app.world_mut().resource_mut::<DrawList>();
        let frame = list.drain();
        let upserts = frame.upserts().map(|(id, node)| (id, *node)).collect();
        Drained {
            changes: frame.changes.to_vec(),
            upserts,
        }
    }

    fn ids(drained: &Drained) -> Vec<u32> {
        drained.upserts.iter().map(|(id, _)| id.0).collect()
    }

    fn removed(drained: &Drained) -> Vec<u32> {
        let removes = drained.changes.iter().filter_map(|change| match change {
            DrawChange::Remove { id } => Some(id.0),
            _ => None,
        });
        removes.collect()
    }

    fn id(app: &App, entity: Entity) -> u32 {
        app.world().resource::<DrawList>().id(entity).unwrap().0
    }

    #[test]
    fn ids_are_dense_and_reused_after_removal() {
        let mut app = app();
        let [a, b, c] = [(); 3].map(|_| app.world_mut().spawn(Sprite::default()).id());
        let first = drain(&mut app);
        assert_eq!(ids(&first), [0, 1, 2]);
        assert_eq!(drain(&mut app).upserts, []);

        app.world_mut().despawn(b);
        let reuse = app.world_mut().spawn(Sprite::default()).id();
        let next = drain(&mut app);
        assert_eq!(removed(&next), [1]);
        assert_eq!(ids(&next), [1]);
        assert_eq!(id(&app, reuse), 1);

        // Dropping only the sprite removes the node.
        app.world_mut().entity_mut(a).remove::<Sprite>();
        let next = drain(&mut app);
        assert_eq!((removed(&next), ids(&next)), (vec![0], vec![]));

        // A node gone before any drain saw it is never sent.
        let fleeting = app.world_mut().spawn(Sprite::default()).id();
        app.update();
        app.world_mut().despawn(fleeting);
        let next = drain(&mut app);
        assert_eq!((removed(&next), ids(&next)), (vec![], vec![]));
        assert_eq!(id(&app, c), 2);
    }

    #[test]
    fn a_slot_reused_before_a_drain_sends_nothing_stale() {
        let mut app = app();
        let old = app.world_mut().spawn(Sprite::default()).id();
        drain(&mut app);
        app.world_mut()
            .get_mut::<Transform>(old)
            .unwrap()
            .translation
            .x = 1.0;
        app.update();
        app.world_mut().despawn(old);
        let new = app.world_mut().spawn(Sprite::default()).id();
        let mut list = app.world_mut().resource_mut::<DrawList>();
        let frame = list.drain();
        assert_eq!(frame.changes, [DrawChange::Remove { id: NodeId(0) }]);
        assert!(frame.changed.is_empty(), "{:?}", frame.changed);

        let next = drain(&mut app);
        assert_eq!(ids(&next), [id(&app, new)]);
        assert_eq!(next.upserts[0].1.transform[4], 0.0);
    }

    /// The corners of the quad a node draws, back in Bevy's y-up world.
    fn corners(node: &DrawNode) -> [Vec2; 4] {
        let size = Vec2::from_array(node.size);
        let anchor = Vec2::from_array(node.anchor);
        let [a, b, c, d, tx, ty] = node.transform;
        [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)].map(|(u, v)| {
            let local = (Vec2::new(u, v) - anchor) * size;
            let world = Vec2::new(
                a * local.x + c * local.y + tx,
                b * local.x + d * local.y + ty,
            );
            Vec2::new(world.x, -world.y)
        })
    }

    /// The same corners as Bevy places them.
    fn bevy_corners(global: &GlobalTransform, size: Vec2, anchor: Anchor) -> [Vec2; 4] {
        [(0.0, 1.0), (1.0, 1.0), (0.0, 0.0), (1.0, 0.0)].map(|(u, v)| {
            let local = (Vec2::new(u, v) - 0.5 - anchor.0) * size;
            global.transform_point(local.extend(0.0)).truncate()
        })
    }

    #[test]
    fn a_node_under_a_stretched_parent_keeps_its_shear() {
        let mut app = app();
        let parent = (app.world_mut())
            .spawn(Transform::from_scale(Vec3::new(3.0, 1.0, 1.0)))
            .id();
        let child = app
            .world_mut()
            .spawn((
                Sprite::sized(Vec2::new(10.0, 4.0)),
                Anchor::BOTTOM_LEFT,
                Transform::from_xyz(5.0, 7.0, 1.0).with_rotation(Quat::from_rotation_z(0.6)),
                ChildOf(parent),
            ))
            .id();
        let node = drain(&mut app).upserts[0].1;
        let global = app.world().get::<GlobalTransform>(child).unwrap();
        let expected = bevy_corners(global, Vec2::new(10.0, 4.0), Anchor::BOTTOM_LEFT);
        for (corner, expected) in corners(&node).iter().zip(expected) {
            assert!(corner.distance(expected) < 1e-4, "{corner} != {expected}");
        }
    }

    #[test]
    fn a_sprite_tiles_only_at_a_custom_size() {
        let mut app = app();
        let tiled = SpriteImageMode::Tiled {
            tile_x: true,
            tile_y: true,
            stretch_value: 1.0,
        };
        let [free, sized] = [None, Some(Vec2::splat(64.0))].map(|custom_size| {
            let sprite = Sprite {
                image_mode: tiled.clone(),
                custom_size,
                ..default()
            };
            app.world_mut().spawn(sprite).id()
        });
        drain(&mut app);
        let list = app.world().resource::<DrawList>();
        let tiles = |entity| {
            let node = list.nodes[list.id(entity).unwrap().0 as usize];
            node.flags & (DrawFlags::TILE_X | DrawFlags::TILE_Y)
        };
        assert_eq!(tiles(free), DrawFlags::empty());
        assert_eq!(tiles(sized), DrawFlags::TILE_X | DrawFlags::TILE_Y);
    }

    #[test]
    fn an_atlas_index_past_the_end_draws_the_last_frame() {
        let mut app = app();
        let mut layouts = app.world_mut().resource_mut::<Assets<TextureAtlasLayout>>();
        let grid = layouts.add(TextureAtlasLayout::from_grid(
            UVec2::new(16, 32),
            4,
            2,
            None,
            None,
        ));
        let empty = layouts.add(TextureAtlasLayout::new_empty(UVec2::new(64, 64)));
        for (layout, index) in [(grid, 99), (empty, 0)] {
            let atlas = TextureAtlas { layout, index };
            app.world_mut().spawn(Sprite {
                texture_atlas: Some(atlas),
                ..default()
            });
        }
        let sources: Vec<_> = (drain(&mut app).upserts.iter())
            .map(|(_, node)| node.source)
            .collect();
        assert_eq!(sources, [[48.0, 32.0, 16.0, 32.0], [0.0; 4]]);
    }

    #[test]
    fn a_sprite_from_before_the_plugin_is_drawn() {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            ImagePlugin::default(),
            bevy::image::TextureAtlasPlugin,
            TransformPlugin,
            bevy::camera::visibility::VisibilityPlugin,
            bevy::mesh::MeshPlugin,
        ));
        app.world_mut().spawn(Sprite::default());
        app.add_plugins(DrawListPlugin);
        app.finish();
        app.cleanup();
        assert_eq!(drain(&mut app).upserts.len(), 1);
    }

    #[test]
    fn a_change_that_draws_the_same_sends_nothing() {
        let mut app = app();
        let entity = app.world_mut().spawn(Sprite::default()).id();
        drain(&mut app);
        app.world_mut()
            .get_mut::<Sprite>(entity)
            .unwrap()
            .set_changed();
        app.world_mut()
            .get_mut::<Transform>(entity)
            .unwrap()
            .set_changed();
        assert_eq!(drain(&mut app).upserts, []);
    }

    #[test]
    fn a_snapshot_is_whole_without_another_update() {
        let mut app = app();
        let kept = app.world_mut().spawn(Sprite::default()).id();
        let gone = app.world_mut().spawn(Sprite::default()).id();
        drain(&mut app);
        app.world_mut().despawn(gone);
        let mut list = app.world_mut().resource_mut::<DrawList>();
        list.request_snapshot();
        let frame = list.drain();
        assert_eq!(frame.changes.first(), Some(&DrawChange::Reset));
        assert!(
            !frame
                .changes
                .iter()
                .any(|c| matches!(c, DrawChange::Remove { .. }))
        );
        let upserts: Vec<_> = frame.upserts().map(|(id, _)| id.0).collect();
        assert_eq!(upserts, [id(&app, kept)]);
    }

    #[test]
    fn an_empty_crop_draws_nothing() {
        let mut app = app();
        app.world_mut().spawn(Sprite {
            rect: Some(Rect::new(0.0, 0.0, 0.0, 0.0)),
            ..default()
        });
        let node = drain(&mut app).upserts[0].1;
        assert!(!node.flags.contains(DrawFlags::VISIBLE));
    }

    #[test]
    fn a_sprite_missing_a_part_is_removed_until_it_is_whole() {
        let mut app = app();
        let entity = app.world_mut().spawn(Sprite::default()).id();
        drain(&mut app);
        let parts: [fn(&mut EntityWorldMut); 3] = [
            |e| {
                e.remove::<Anchor>();
            },
            |e| {
                e.remove::<GlobalTransform>();
            },
            |e| {
                e.remove::<InheritedVisibility>();
            },
        ];
        let restores: [fn(&mut EntityWorldMut); 3] = [
            |e| {
                e.insert(Anchor::default());
            },
            |e| {
                e.insert(GlobalTransform::default());
            },
            |e| {
                e.insert(InheritedVisibility::VISIBLE);
            },
        ];
        for (remove, restore) in parts.into_iter().zip(restores) {
            let held = id(&app, entity);
            remove(&mut app.world_mut().entity_mut(entity));
            let gone = drain(&mut app);
            assert_eq!(removed(&gone), [held]);
            assert_eq!(gone.upserts, []);
            restore(&mut app.world_mut().entity_mut(entity));
            assert_eq!(ids(&drain(&mut app)), [id(&app, entity)]);
        }
    }

    #[test]
    fn a_zero_size_draws_nothing() {
        let mut app = app();
        for custom_size in [None, Some(Vec2::ZERO)] {
            app.world_mut().spawn(Sprite {
                custom_size,
                ..default()
            });
        }
        let shown: Vec<_> = (drain(&mut app).upserts.iter())
            .map(|(_, node)| node.flags.contains(DrawFlags::VISIBLE))
            .collect();
        assert_eq!(shown, [true, false]);
    }

    #[test]
    fn an_image_of_more_than_one_level_or_layer_is_hidden() {
        let mut app = app();
        let mut mipped = texel(vec![1; 4], TextureFormat::Rgba8UnormSrgb);
        mipped.texture_descriptor.mip_level_count = 2;
        let layered = Image::new(
            Extent3d {
                depth_or_array_layers: 2,
                ..default()
            },
            TextureDimension::D2,
            vec![1; 8],
            TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::default(),
        );
        for image in [mipped, layered] {
            let handle = app.world_mut().resource_mut::<Assets<Image>>().add(image);
            app.world_mut().spawn(Sprite::from_image(handle));
        }
        let drained = drain(&mut app);
        assert_eq!(textures(&drained), []);
        let shown = |(_, node): &(NodeId, DrawNode)| node.flags.contains(DrawFlags::VISIBLE);
        assert!(!drained.upserts.iter().any(shown));
    }

    #[test]
    fn a_snapshot_never_removes_what_it_has_not_sent() {
        let mut app = app();
        let gone = app.world_mut().spawn(Sprite::default()).id();
        drain(&mut app);
        app.world_mut()
            .resource_mut::<DrawList>()
            .request_snapshot();
        app.update();
        app.world_mut().despawn(gone);
        assert!(removed(&drain(&mut app)).is_empty());
    }

    #[test]
    fn a_node_carries_its_sprite_in_y_down_space() {
        let mut app = app();
        let mut layouts = app.world_mut().resource_mut::<Assets<TextureAtlasLayout>>();
        let layout = layouts.add(TextureAtlasLayout::from_grid(
            UVec2::new(16, 32),
            4,
            2,
            None,
            None,
        ));
        app.world_mut().spawn((
            Sprite {
                texture_atlas: Some(TextureAtlas { layout, index: 5 }),
                rect: Some(Rect::new(0.0, 16.0, 16.0, 32.0)),
                color: Color::srgba(1.0, 0.5, 0.25, 0.5),
                flip_x: true,
                custom_size: Some(Vec2::new(32.0, 16.0)),
                image_mode: SpriteImageMode::Tiled {
                    tile_x: true,
                    tile_y: false,
                    stretch_value: 2.0,
                },
                alpha_mode: SpriteAlphaMode::Opaque,
                ..default()
            },
            Anchor::TOP_LEFT,
            Transform::from_xyz(3.0, 4.0, 5.0)
                .with_rotation(Quat::from_rotation_z(0.5))
                .with_scale(Vec3::new(2.0, 3.0, 1.0)),
        ));
        let (_, node) = drain(&mut app).upserts[0];
        let (sin, cos) = 0.5f32.sin_cos();
        let transform = [2.0 * cos, -2.0 * sin, 3.0 * sin, 3.0 * cos, 3.0, -4.0];
        for (got, expected) in node.transform.iter().zip(transform) {
            assert!((got - expected).abs() < 1e-6, "{:?}", node.transform);
        }
        assert_eq!(node.z, 5.0);
        assert_eq!(node.size, [32.0, 16.0]);
        assert_eq!(node.anchor, [0.0, 0.0]);
        assert_eq!(node.source, [16.0, 48.0, 16.0, 16.0]);
        assert_eq!(node.tint, [1.0, 0.5, 0.25, 0.5]);
        assert_eq!(node.tile_stretch, 2.0);
        assert_eq!(node.texture, TextureId::WHITE);
        let flags = DrawFlags::VISIBLE | DrawFlags::FLIP_X | DrawFlags::TILE_X | DrawFlags::OPAQUE;
        assert_eq!(node.flags, flags);
    }

    #[test]
    fn the_layout_is_what_a_backend_reads() {
        let layout = DrawNode::layout();
        let fields: Vec<_> = (layout.fields.iter())
            .map(|f| (f.name, f.word, f.words, f.scalar))
            .collect();
        use Scalar::{F32, U32};
        assert_eq!(
            fields,
            [
                ("transform", 0, 6, F32),
                ("z", 6, 1, F32),
                ("size", 7, 2, F32),
                ("anchor", 9, 2, F32),
                ("source", 11, 4, F32),
                ("tint", 15, 4, F32),
                ("tile_stretch", 19, 1, F32),
                ("texture", 20, 1, U32),
                ("flags", 21, 1, U32),
            ]
        );
        assert_eq!(layout.stride, 22);
        let flags: Vec<_> = layout.flags.iter().map(|f| (f.name, f.bits)).collect();
        assert_eq!(
            flags,
            [
                ("VISIBLE", 1),
                ("FLIP_X", 2),
                ("FLIP_Y", 4),
                ("TILE_X", 8),
                ("TILE_Y", 16),
                ("OPAQUE", 32)
            ]
        );
    }

    fn textures(drained: &Drained) -> Vec<(u32, String)> {
        let textures = drained.changes.iter().filter_map(|change| match change {
            DrawChange::TextureKey { id, key, .. } => Some((id.0, key.path().to_string())),
            DrawChange::TexturePixels { id, rgba8, .. } => Some((id.0, format!("{rgba8:?}"))),
            _ => None,
        });
        textures.collect()
    }

    /// Keyed images reserved but not yet made.
    fn reserve_keyed(app: &mut App) {
        let images = app.world().resource::<Assets<Image>>();
        let keyed = KeyedTextures::from_fn(|_| images.reserve_handle());
        app.insert_resource(keyed);
    }

    fn keyed(app: &App, key: TextureKey) -> Handle<Image> {
        app.world().resource::<KeyedTextures>().get(key).clone()
    }

    fn make_keyed(app: &mut App, key: TextureKey) {
        let handle = keyed(app, key);
        let image = Image {
            sampler: key.sampler(),
            ..default()
        };
        let mut images = app.world_mut().resource_mut::<Assets<Image>>();
        images.insert(&handle, image).unwrap();
    }

    /// The id the first image made in memory is given, after the sheets'.
    const MADE: TextureId = TextureId(1 + TextureId::SHEETS);

    #[test]
    fn the_sheets_ids_are_one_each_and_fill_their_range() {
        let mut ids: Vec<u32> = TextureKey::ALL.map(|key| TextureId::keyed(key).0).into();
        ids.sort();
        let all: Vec<u32> = (1..=TextureId::SHEETS).collect();
        assert_eq!(ids, all);
    }

    #[test]
    fn a_sheets_id_is_its_own_whatever_is_drawn_first() {
        let mut app = app();
        reserve_keyed(&mut app);
        for key in [TextureKey::Ui, TextureKey::Tiles] {
            make_keyed(&mut app, key);
            let image = keyed(&app, key);
            app.world_mut().spawn(Sprite::from_image(image));
        }
        let mut sent = textures(&drain(&mut app));
        sent.sort();
        assert_eq!(
            sent,
            [
                (1, "textures/tiles.png".to_string()),
                (4, "textures/ui.png".to_string())
            ]
        );
        assert_eq!(TextureId::keyed(TextureKey::Tiles), TextureId(1));
        assert_eq!(TextureId::keyed(TextureKey::Ui), TextureId(4));
    }

    #[test]
    fn a_sheet_is_sent_by_key_once_its_image_exists() {
        let mut app = app();
        reserve_keyed(&mut app);
        let units = keyed(&app, TextureKey::Units);
        app.world_mut().spawn(Sprite::from_image(units.clone()));
        let waiting = drain(&mut app);
        assert_eq!(textures(&waiting), []);
        assert_eq!(waiting.upserts[0].1.flags, DrawFlags::empty());

        make_keyed(&mut app, TextureKey::Units);
        let made = drain(&mut app);
        let key = DrawChange::TextureKey {
            id: TextureId::keyed(TextureKey::Units),
            key: TextureKey::Units,
            filter: TextureFilter::Nearest,
        };
        assert_eq!(made.changes, [key]);
        let node = made.upserts[0].1;
        assert_eq!(
            (node.texture, node.flags),
            (TextureId::keyed(TextureKey::Units), DrawFlags::VISIBLE)
        );

        // Its pixels are the backend's, so a change to them sends nothing.
        app.world_mut().spawn(Sprite::from_image(units.clone()));
        let mut images = app.world_mut().resource_mut::<Assets<Image>>();
        images.get_mut(&units).unwrap().data = Some(vec![9; 4]);
        let next = drain(&mut app);
        assert_eq!(textures(&next), []);
        assert_eq!(
            next.upserts[0].1.texture,
            TextureId::keyed(TextureKey::Units)
        );
    }

    /// Loads a manifest as one white texel.
    #[derive(TypePath)]
    struct BlankImages;

    impl bevy::asset::AssetLoader for BlankImages {
        type Asset = Image;
        type Settings = ();
        type Error = std::io::Error;

        async fn load(
            &self,
            _: &mut dyn bevy::asset::io::Reader,
            _: &(),
            _: &mut bevy::asset::LoadContext<'_>,
        ) -> Result<Image, Self::Error> {
            Ok(Image::default())
        }

        fn extensions(&self) -> &[&str] {
            &["toml"]
        }
    }

    #[test]
    fn an_image_loaded_by_path_without_a_key_is_hidden() {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin {
                file_path: ".".to_string(),
                ..default()
            },
            ImagePlugin::default(),
            bevy::image::TextureAtlasPlugin,
            TransformPlugin,
            DrawListPlugin,
        ))
        .register_asset_loader(BlankImages);
        reserve_keyed(&mut app);
        let image = app.world().resource::<AssetServer>().load("Cargo.toml");
        app.world_mut().spawn(Sprite::from_image(image.clone()));
        // Only a loaded image could be sent as pixels.
        for _ in 0..1000 {
            if app.world().resource::<Assets<Image>>().contains(&image) {
                break;
            }
            app.update();
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(app.world().resource::<Assets<Image>>().contains(&image));
        let drained = drain(&mut app);
        assert_eq!(textures(&drained), []);
        let node = drained.upserts[0].1;
        assert_eq!(
            (node.texture, node.flags),
            (TextureId::WHITE, DrawFlags::empty())
        );
    }

    #[test]
    fn a_made_image_is_sent_as_pixels() {
        let mut app = app();
        let mut image = Image::new(
            Extent3d {
                width: 1,
                height: 2,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            vec![1, 2, 3, 4, 5, 6, 7, 8],
            TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::default(),
        );
        image.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor::linear());
        let handle = app.world_mut().resource_mut::<Assets<Image>>().add(image);
        app.world_mut().spawn(Sprite::from_image(handle.clone()));
        let sent = drain(&mut app);
        let pixels = DrawChange::TexturePixels {
            id: MADE,
            width: 1,
            height: 2,
            filter: TextureFilter::Linear,
            rgba8: Arc::from([1, 2, 3, 4, 5, 6, 7, 8]),
        };
        assert!(sent.changes.contains(&pixels));
        assert_eq!(sent.upserts[0].1.texture, MADE);

        // Remade in place, it is sent again under its id, and the node
        // drawing it is as it was.
        let mut images = app.world_mut().resource_mut::<Assets<Image>>();
        images.get_mut(&handle).unwrap().data = Some(vec![9; 8]);
        let next = drain(&mut app);
        assert_eq!(textures(&next), [(MADE.0, format!("{:?}", vec![9u8; 8]))]);
        assert_eq!(next.upserts, []);

        // Remade at another size, the node is written again too: a backend
        // places it by the image's size.
        let mut images = app.world_mut().resource_mut::<Assets<Image>>();
        images
            .insert(
                &handle,
                Image::new(
                    Extent3d {
                        width: 2,
                        height: 2,
                        depth_or_array_layers: 1,
                    },
                    TextureDimension::D2,
                    vec![5; 16],
                    TextureFormat::Rgba8UnormSrgb,
                    RenderAssetUsages::default(),
                ),
            )
            .unwrap();
        let resized = drain(&mut app);
        assert_eq!(
            textures(&resized),
            [(MADE.0, format!("{:?}", vec![5u8; 16]))]
        );
        assert_eq!(ids(&resized), [0]);
    }

    /// One texel of `format`.
    fn texel(bytes: Vec<u8>, format: TextureFormat) -> Image {
        Image::new(
            Extent3d::default(),
            TextureDimension::D2,
            bytes,
            format,
            RenderAssetUsages::default(),
        )
    }

    #[test]
    fn a_made_image_is_drawn_while_it_exists() {
        let mut app = app();
        let handle = app.world().resource::<Assets<Image>>().reserve_handle();
        app.world_mut().spawn(Sprite::from_image(handle.clone()));
        let reserved = drain(&mut app);
        assert_eq!(textures(&reserved), []);
        let node = reserved.upserts[0].1;
        assert_eq!(
            (node.texture, node.flags),
            (TextureId::WHITE, DrawFlags::empty())
        );

        let image = texel(vec![7; 4], TextureFormat::Rgba8UnormSrgb);
        let mut images = app.world_mut().resource_mut::<Assets<Image>>();
        images.insert(&handle, image).unwrap();
        let made = drain(&mut app);
        assert_eq!(textures(&made), [(MADE.0, format!("{:?}", vec![7u8; 4]))]);
        let node = made.upserts[0].1;
        assert_eq!((node.texture, node.flags), (MADE, DrawFlags::VISIBLE));

        app.world_mut()
            .resource_mut::<Assets<Image>>()
            .remove(&handle);
        let gone = drain(&mut app);
        assert_eq!(gone.changes, [DrawChange::TextureRemove { id: MADE }]);
        let node = gone.upserts[0].1;
        assert_eq!(
            (node.texture, node.flags),
            (TextureId::WHITE, DrawFlags::empty())
        );
    }

    #[test]
    fn an_image_the_backend_cannot_read_is_hidden() {
        let mut app = app();
        let image = texel(vec![0; 16], TextureFormat::Rgba32Float);
        let handle = app.world_mut().resource_mut::<Assets<Image>>().add(image);
        app.world_mut().spawn(Sprite::from_image(handle));
        let drained = drain(&mut app);
        assert_eq!(textures(&drained), []);
        assert!(!drained.upserts[0].1.flags.contains(DrawFlags::VISIBLE));
    }

    #[test]
    fn a_hidden_parent_hides_its_children() {
        let mut app = app();
        let parent = app.world_mut().spawn(Visibility::Visible).id();
        let child = (app.world_mut())
            .spawn((Sprite::default(), ChildOf(parent)))
            .id();
        assert!(
            drain(&mut app).upserts[0]
                .1
                .flags
                .contains(DrawFlags::VISIBLE)
        );

        app.world_mut()
            .entity_mut(parent)
            .insert(Visibility::Hidden);
        let next = drain(&mut app);
        assert_eq!(ids(&next), [id(&app, child)]);
        assert!(!next.upserts[0].1.flags.contains(DrawFlags::VISIBLE));
    }

    #[test]
    fn the_view_and_globals_are_sent_apart_when_they_change() {
        let mut app = app();
        app.world_mut().spawn(Sprite::default());
        app.insert_resource(Viewport::from_physical(200, 100, 2.0));
        let first = drain(&mut app);
        // In device pixels: the canvas is 200 across, and 2 logical pixels
        // per world unit are 4 device pixels.
        let view = DrawView {
            origin: [100, 50],
            scale: 4.0,
            prescaled: None,
        };
        assert_eq!(crate::core::view::DEFAULT_CAMERA_SCALE, 2.0);
        assert!(first.changes.contains(&DrawChange::View(view)));
        assert!(matches!(first.changes[..], [_, DrawChange::Globals(_)]));

        app.world_mut().resource_mut::<ViewTransform>().center = Vec2::new(5.0, 5.0);
        let panned = drain(&mut app);
        let view = DrawView {
            origin: [80, 70],
            ..view
        };
        assert_eq!(panned.changes, [DrawChange::View(view)]);
        assert_eq!(panned.upserts, []);

        app.insert_resource(ClearColor(Color::BLACK));
        let cleared = drain(&mut app);
        let globals = DrawGlobals {
            clear_color: [0.0, 0.0, 0.0, 1.0],
        };
        assert_eq!(cleared.changes, [DrawChange::Globals(globals)]);

        app.insert_resource(Prescale(1));
        let prescaled = drain(&mut app);
        // A target pixel per world unit, a quarter of a device pixel's: world
        // (0, 0) at (20, 17.5) target pixels, rounded up to the whole (20,
        // 18), so the target starts half a pixel above the canvas.
        let view = DrawView {
            prescaled: Some(DrawTarget {
                width: 50,
                height: 26,
                scale: 1.0,
                origin: [20, 18],
                ratio: 0.25,
                offset: [0.0, -2.0],
            }),
            ..view
        };
        assert_eq!(prescaled.changes, [DrawChange::View(view)]);
    }

    /// A renderer outside Bevy draws a resampled board into the very target
    /// Bevy's sharp view draws into, at a fractional pixel ratio where the
    /// camera rests between device pixels.
    #[test]
    fn a_resampled_board_is_sent_the_target_bevy_draws_into() {
        let mut app = app();
        let viewport = Viewport::from_physical(919, 600, 1.25);
        let view = ViewTransform {
            center: Vec2::new(-0.3, 0.7),
            scale: 1.53 / 1.25,
        };
        let prescale = Prescale::for_scale(view.scale, &viewport);
        assert_eq!(prescale, Prescale(1));
        app.insert_resource(viewport)
            .insert_resource(view)
            .insert_resource(prescale);
        let sent = drain(&mut app)
            .changes
            .iter()
            .find_map(|change| match change {
                DrawChange::View(view) => Some(*view),
                _ => None,
            })
            .expect("a view is sent");

        let bevy = prescale.target(&view, &viewport).unwrap();
        let target = sent.prescaled.expect("a target");
        assert_eq!([target.width, target.height], bevy.size.to_array());
        assert_eq!(target.origin.map(|at| at as f32), bevy.origin.to_array());
        assert_eq!(target.offset, bevy.offset.to_array());
        assert_eq!(target.ratio, bevy.ratio);
        assert_eq!(target.scale, 1.0);
        // World (0, 0), 459.96 and 301.07 device pixels in, is the whole
        // pixel (460, 301) the camera snaps to.
        assert_eq!(sent.origin, [460, 301]);
        assert!((sent.scale - 1.53).abs() < 1e-6);
        // The target covers the canvas, a texel to a target pixel. Its right
        // edge falls on 301 + 459 / 1.53 = 601 target pixels exactly, which
        // f32 rounds just under and f64 just over: worked out apart, the web
        // made a target 602 wide where Bevy's is 601.
        assert_eq!(
            target,
            DrawTarget {
                width: 601,
                height: 393,
                scale: 1.0,
                origin: [301, 197],
                ratio: target.ratio,
                offset: target.offset,
            }
        );
    }

    #[test]
    fn a_texture_samples_as_the_image_plugin_says_unless_it_says_otherwise() {
        use TextureFilter::{Linear, Nearest};
        for (images, expected) in [
            (
                ImagePlugin::default_linear(),
                [Nearest, Nearest, Nearest, Nearest, Linear],
            ),
            (ImagePlugin::default_nearest(), [Nearest; 5]),
        ] {
            let mut app = app_with(images);
            reserve_keyed(&mut app);
            for key in TextureKey::ALL {
                make_keyed(&mut app, key);
                let image = keyed(&app, key);
                app.world_mut().spawn(Sprite::from_image(image));
            }
            let made = texel(vec![0; 4], TextureFormat::Rgba8UnormSrgb);
            let made = app.world_mut().resource_mut::<Assets<Image>>().add(made);
            app.world_mut().spawn(Sprite::from_image(made));
            let filters: Vec<_> = (drain(&mut app).changes.iter())
                .filter_map(|change| match change {
                    DrawChange::TextureKey { filter, .. }
                    | DrawChange::TexturePixels { filter, .. } => Some(*filter),
                    _ => None,
                })
                .collect();
            assert_eq!(filters, expected);
        }
    }

    #[test]
    fn a_snapshot_drops_what_the_new_backend_never_held() {
        let mut app = app();
        let gone = app.world_mut().spawn(Sprite::default()).id();
        drain(&mut app);
        app.world_mut().despawn(gone);
        app.world_mut()
            .resource_mut::<DrawList>()
            .request_snapshot();
        assert!(removed(&drain(&mut app)).is_empty());
    }

    #[test]
    fn a_snapshot_sends_everything_again() {
        let mut app = app();
        reserve_keyed(&mut app);
        make_keyed(&mut app, TextureKey::Ui);
        let image = keyed(&app, TextureKey::Ui);
        app.world_mut().spawn(Sprite::from_image(image));
        app.world_mut().spawn(Sprite::default());
        let sorted = |drained: Drained| {
            let mut changes: Vec<_> = drained.changes.iter().map(|c| format!("{c:?}")).collect();
            changes.sort();
            (changes, drained.upserts)
        };
        let first = sorted(drain(&mut app));
        app.world_mut()
            .resource_mut::<DrawList>()
            .request_snapshot();
        let mut again = drain(&mut app);
        assert_eq!(again.changes.remove(0), DrawChange::Reset);
        assert_eq!(sorted(again), first);
    }
}
