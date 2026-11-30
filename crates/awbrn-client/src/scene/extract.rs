//! The scene as flat nodes and the changes to them, for a renderer outside
//! Bevy to apply.

use super::{
    SceneAtlas, SceneFilter, SceneGlobals, SceneQuad, SceneSprite, SceneTextures, SceneTiled,
    SceneVisibility,
};
use crate::core::view::{ViewTransform, Viewport};
use bevy::ecs::entity::EntityHashMap;
use bevy::ecs::lifecycle::HookContext;
use bevy::ecs::system::SystemParam;
use bevy::ecs::world::DeferredWorld;
use bevy::prelude::*;
use serde::{Serialize, Serializer};

/// Where each value sits in a node's run of [`SceneExtract::nodes`]; node `id`
/// starts at `id * STRIDE`.
///
/// Space is y-down world units: Bevy's world y and rotation negated, so
/// rotation is clockwise radians. Frame indexes the node's [`SceneOp::Atlas`]
/// frames, and means nothing for a texture; tint is straight-alpha sRGB;
/// visible is 1 or 0, with inheritance resolved.
pub mod layout {
    pub const X: usize = 0;
    pub const Y: usize = 1;
    pub const Z: usize = 2;
    pub const ROTATION: usize = 3;
    pub const SCALE_X: usize = 4;
    pub const SCALE_Y: usize = 5;
    pub const FRAME: usize = 6;
    pub const TINT: usize = 7;
    pub const VISIBLE: usize = 11;
    pub const STRIDE: usize = 12;
}

/// What a node draws, apart from its frame and tint.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum NodeKind {
    Sprite {
        atlas: SceneAtlas,
        /// Mirrors the texels in place, leaving the anchor; flipping by a
        /// negative scale needs an anchor x of `1 - anchor[0]`.
        flip_x: bool,
        /// The point placed at the position, as a fraction of the drawn size
        /// from its top left.
        anchor: [f32; 2],
        custom_size: Option<[f32; 2]>,
        /// x, y, width and height in texels from the frame's top left.
        rect: Option<[f32; 4]>,
    },
    Quad {
        size: [f32; 2],
    },
    Tiled {
        atlas: SceneAtlas,
        rect: [f32; 4],
        size: [f32; 2],
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedGlobals {
    pub clear_color: [f32; 4],
    /// Always nearest: how atlas frames are sampled.
    pub filter: SceneFilter,
    /// Always off.
    pub msaa: bool,
    /// Device pixels per logical pixel, for snapping to device pixels.
    pub scale_factor: f32,
    /// The world point (y down) at the canvas centre.
    pub view_center: [f32; 2],
    /// Logical pixels per world unit.
    pub view_scale: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SceneOp {
    /// Each frame's x, y, width and height in texels, sent once per atlas.
    Atlas {
        atlas: SceneAtlas,
        frames: Vec<[u32; 4]>,
    },
    Spawn {
        id: u32,
        kind: NodeKind,
    },
    Kind {
        id: u32,
        kind: NodeKind,
    },
    Despawn {
        id: u32,
    },
    Texture {
        id: u32,
        width: u32,
        height: u32,
        filter: SceneFilter,
        #[serde(serialize_with = "as_bytes")]
        rgba8: Vec<u8>,
    },
    Globals(ExtractedGlobals),
}

fn atlas_frames(atlas: SceneAtlas) -> Vec<[u32; 4]> {
    use awbrn_content as content;
    let grid = |cell: UVec2, columns, rows, padding: UVec2, offset: UVec2| {
        let rows = (0..rows).flat_map(move |row| (0..columns).map(move |column| (column, row)));
        rows.map(move |(column, row)| {
            let min = offset + (cell + padding) * UVec2::new(column, row);
            [min.x, min.y, cell.x, cell.y]
        })
        .collect()
    };
    match atlas {
        SceneAtlas::Ui => (content::UI_ATLAS_FRAMES.iter())
            .map(|frame| {
                let rect = frame.rect();
                [rect.x, rect.y, rect.width, rect.height]
            })
            .collect(),
        SceneAtlas::Unit => grid(
            UVec2::new(content::UNIT_SPRITE_WIDTH, content::UNIT_SPRITE_HEIGHT),
            content::UNIT_SPRITESHEET_COLUMNS,
            content::UNIT_SPRITESHEET_ROWS,
            UVec2::new(
                content::UNIT_SPRITESHEET_PADDING_X,
                content::UNIT_SPRITESHEET_PADDING_Y,
            ),
            UVec2::new(
                content::UNIT_SPRITESHEET_OFFSET_X,
                content::UNIT_SPRITESHEET_OFFSET_Y,
            ),
        ),
        SceneAtlas::Terrain => grid(
            UVec2::new(
                content::TERRAIN_SPRITE_WIDTH,
                content::TERRAIN_SPRITE_HEIGHT,
            ),
            content::TILESHEET_COLUMNS,
            content::TILESHEET_ROWS,
            UVec2::ZERO,
            UVec2::ZERO,
        ),
        SceneAtlas::Texture(_) => Vec::new(),
    }
}

fn as_bytes<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_bytes(bytes)
}

/// The changes since the last drain, in order. A node in `changed` has new
/// values in [`SceneExtract::nodes`]; every spawned node is in it.
#[derive(Debug, Default)]
pub struct SceneDrain {
    pub ops: Vec<SceneOp>,
    pub changed: Vec<u32>,
}

/// Keeps [`SceneExtract`] up to date. Not part of [`crate::AwbrnPlugin`]; a
/// backend that is not Bevy adds it.
#[derive(Debug)]
pub struct SceneExtractPlugin;

impl Plugin for SceneExtractPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<SceneExtract>()
            .init_resource::<SceneTextures>()
            .init_resource::<SceneGlobals>()
            .init_resource::<Viewport>()
            .init_resource::<ViewTransform>()
            .add_systems(PostUpdate, extract_scene.after(TransformSystems::Propagate));
        let world = app.world_mut();
        world
            .register_component_hooks::<SceneSprite>()
            .on_insert(add_node::<SPRITE>)
            .on_remove(remove_node::<SPRITE>);
        world
            .register_component_hooks::<SceneQuad>()
            .on_insert(add_node::<QUAD>)
            .on_remove(remove_node::<QUAD>);
        world
            .register_component_hooks::<SceneTiled>()
            .on_insert(add_node::<TILED>)
            .on_remove(remove_node::<TILED>);
    }
}

const SPRITE: u8 = 1;
const QUAD: u8 = 2;
const TILED: u8 = 4;

#[derive(Debug, Clone, Copy)]
struct Slot {
    id: u32,
    /// The drawable components the entity has, so a sprite swapped for a quad
    /// keeps its id.
    kinds: u8,
}

#[derive(Resource, Debug, Default)]
pub struct SceneExtract {
    slots: EntityHashMap<Slot>,
    /// Reused only after their despawn is in `ops`.
    free: Vec<u32>,
    released: Vec<u32>,
    next: u32,
    /// What each id was last announced as.
    kinds: Vec<Option<NodeKind>>,
    nodes: Vec<f32>,
    dirty: Vec<bool>,
    changed: Vec<u32>,
    ops: Vec<SceneOp>,
    textures_sent: usize,
    atlases_sent: bool,
    globals: Option<ExtractedGlobals>,
}

impl SceneExtract {
    /// Every node's values, laid out as [`layout`]. Slots of despawned ids
    /// hold stale values.
    pub fn nodes(&self) -> &[f32] {
        &self.nodes
    }

    pub fn id(&self, entity: Entity) -> Option<u32> {
        self.slots.get(&entity).map(|slot| slot.id)
    }

    pub fn drain(&mut self) -> SceneDrain {
        let mut changed = std::mem::take(&mut self.changed);
        for &id in &changed {
            self.dirty[id as usize] = false;
        }
        changed.retain(|&id| self.kinds[id as usize].is_some());
        SceneDrain {
            ops: std::mem::take(&mut self.ops),
            changed,
        }
    }

    fn add(&mut self, entity: Entity, kind: u8) {
        let (free, next) = (&mut self.free, &mut self.next);
        let slot = self.slots.entry(entity).or_insert_with(|| Slot {
            id: free.pop().unwrap_or_else(|| {
                *next += 1;
                *next - 1
            }),
            kinds: 0,
        });
        slot.kinds |= kind;
    }

    fn remove(&mut self, entity: Entity, kind: u8) {
        let Some(slot) = self.slots.get_mut(&entity) else {
            return;
        };
        slot.kinds &= !kind;
        if slot.kinds == 0 {
            self.released.push(slot.id);
            self.slots.remove(&entity);
        }
    }

    fn write(&mut self, id: u32, offset: usize, values: &[f32]) {
        let start = id as usize * layout::STRIDE + offset;
        let slot = &mut self.nodes[start..start + values.len()];
        if slot != values {
            slot.copy_from_slice(values);
            self.mark(id);
        }
    }

    fn mark(&mut self, id: u32) {
        if !std::mem::replace(&mut self.dirty[id as usize], true) {
            self.changed.push(id);
        }
    }

    fn write_transform(&mut self, id: u32, global: &GlobalTransform) {
        let (scale, rotation, translation) = global.to_scale_rotation_translation();
        let (angle, _, _) = rotation.to_euler(EulerRot::ZYX);
        let values = [
            translation.x,
            -translation.y,
            translation.z,
            -angle,
            scale.x,
            scale.y,
        ];
        self.write(id, layout::X, &values);
    }

    fn write_visible(&mut self, entity: Entity, visible: bool) {
        if let Some(id) = self.id(entity) {
            self.write(id, layout::VISIBLE, &[f32::from(u8::from(visible))]);
        }
    }
}

fn add_node<const KIND: u8>(mut world: DeferredWorld, context: HookContext) {
    if let Some(mut extract) = world.get_resource_mut::<SceneExtract>() {
        extract.add(context.entity, KIND);
    }
}

fn remove_node<const KIND: u8>(mut world: DeferredWorld, context: HookContext) {
    if let Some(mut extract) = world.get_resource_mut::<SceneExtract>() {
        extract.remove(context.entity, KIND);
    }
}

/// The parts of the hierarchy that decide whether an entity is drawn. As in
/// Bevy, an entity without [`SceneVisibility`] is a visible root.
#[derive(SystemParam)]
struct VisibilityTree<'w, 's> {
    entities: Query<
        'w,
        's,
        (
            Option<&'static SceneVisibility>,
            Option<&'static ChildOf>,
            Option<&'static Children>,
        ),
    >,
    changed: Query<'w, 's, Entity, VisibilityChanged>,
    unshown: RemovedComponents<'w, 's, SceneVisibility>,
    orphaned: RemovedComponents<'w, 's, ChildOf>,
}

impl VisibilityTree<'_, '_> {
    fn resolve(&self, entity: Entity) -> bool {
        match self.entities.get(entity) {
            Ok((Some(SceneVisibility::Hidden), ..)) => false,
            Ok((Some(SceneVisibility::Inherited), Some(parent), _)) => {
                self.resolve(parent.parent())
            }
            _ => true,
        }
    }

    fn apply(&self, extract: &mut SceneExtract, entity: Entity, visible: bool) {
        extract.write_visible(entity, visible);
        let Ok((_, _, Some(children))) = self.entities.get(entity) else {
            return;
        };
        for &child in children {
            if let Ok((Some(SceneVisibility::Inherited), ..)) = self.entities.get(child) {
                self.apply(extract, child, visible);
            }
        }
    }

    fn update(&mut self, extract: &mut SceneExtract) {
        let changed = (self.changed.iter())
            .chain(self.unshown.read())
            .chain(self.orphaned.read());
        for entity in changed.collect::<Vec<_>>() {
            self.apply(extract, entity, self.resolve(entity));
        }
    }
}

type Drawn = Or<(With<SceneSprite>, With<SceneQuad>, With<SceneTiled>)>;
type VisibilityChanged = Or<(Changed<SceneVisibility>, Changed<ChildOf>)>;

#[derive(SystemParam)]
struct Drawables<'w, 's> {
    sprites: Query<'w, 's, (Entity, &'static SceneSprite), Changed<SceneSprite>>,
    quads: Query<'w, 's, (Entity, &'static SceneQuad), Changed<SceneQuad>>,
    tilings: Query<'w, 's, (Entity, &'static SceneTiled), Changed<SceneTiled>>,
    moved: Query<'w, 's, (Entity, &'static GlobalTransform), (Changed<GlobalTransform>, Drawn)>,
    transforms: Query<'w, 's, &'static GlobalTransform>,
}

#[derive(SystemParam)]
struct BackendGlobals<'w> {
    globals: Res<'w, SceneGlobals>,
    viewport: Res<'w, Viewport>,
    view: Res<'w, ViewTransform>,
}

impl BackendGlobals<'_> {
    fn extract(&self) -> ExtractedGlobals {
        let c = self.globals.clear_color;
        ExtractedGlobals {
            clear_color: [c.r, c.g, c.b, c.a],
            filter: SceneFilter::Nearest,
            msaa: false,
            scale_factor: self.viewport.scale_factor,
            view_center: [self.view.center.x, -self.view.center.y],
            view_scale: self.view.scale,
        }
    }
}

fn sprite_kind(sprite: &SceneSprite) -> NodeKind {
    NodeKind::Sprite {
        atlas: sprite.atlas,
        flip_x: sprite.flip_x,
        anchor: [0.5 + sprite.anchor.x, 0.5 - sprite.anchor.y],
        custom_size: sprite.custom_size.map(|size| size.to_array()),
        rect: sprite.rect.map(rect),
    }
}

fn rect(rect: Rect) -> [f32; 4] {
    [rect.min.x, rect.min.y, rect.width(), rect.height()]
}

fn extract_scene(
    mut extract: ResMut<SceneExtract>,
    drawables: Drawables,
    mut tree: VisibilityTree,
    textures: Res<SceneTextures>,
    globals: BackendGlobals,
) {
    let extract = &mut *extract;
    let len = extract.next as usize;
    extract.kinds.resize(len, None);
    extract.dirty.resize(len, false);
    extract.nodes.resize(len * layout::STRIDE, 0.0);
    for id in std::mem::take(&mut extract.released) {
        if extract.kinds[id as usize].take().is_some() {
            extract.ops.push(SceneOp::Despawn { id });
        }
        extract.free.push(id);
    }

    if !std::mem::replace(&mut extract.atlases_sent, true) {
        for atlas in [SceneAtlas::Ui, SceneAtlas::Unit, SceneAtlas::Terrain] {
            let frames = atlas_frames(atlas);
            extract.ops.push(SceneOp::Atlas { atlas, frames });
        }
    }
    for (id, texture) in textures.since(extract.textures_sent) {
        extract.ops.push(SceneOp::Texture {
            id: id.index() as u32,
            width: texture.size.x,
            height: texture.size.y,
            filter: texture.filter,
            rgba8: texture.rgba8.clone(),
        });
        extract.textures_sent += 1;
    }
    let current = globals.extract();
    if extract.globals != Some(current) {
        extract.globals = Some(current);
        extract.ops.push(SceneOp::Globals(current));
    }

    let sprites = (drawables.sprites.iter())
        .map(|(entity, sprite)| (entity, sprite_kind(sprite), sprite.frame, sprite.tint));
    let quads = drawables.quads.iter().map(|(entity, quad)| {
        let kind = NodeKind::Quad {
            size: quad.size.to_array(),
        };
        (entity, kind, 0, quad.color)
    });
    let tilings = drawables.tilings.iter().map(|(entity, tiled)| {
        let kind = NodeKind::Tiled {
            atlas: tiled.atlas,
            rect: rect(tiled.rect),
            size: tiled.size.to_array(),
        };
        (entity, kind, tiled.frame, super::Rgba::WHITE)
    });
    for (entity, kind, frame, tint) in sprites.chain(quads).chain(tilings) {
        let Some(id) = extract.id(entity) else {
            continue;
        };
        match &extract.kinds[id as usize] {
            None => {
                extract.ops.push(SceneOp::Spawn {
                    id,
                    kind: kind.clone(),
                });
                extract.mark(id);
                if let Ok(global) = drawables.transforms.get(entity) {
                    extract.write_transform(id, global);
                }
                extract.write_visible(entity, tree.resolve(entity));
            }
            Some(old) if *old != kind => extract.ops.push(SceneOp::Kind {
                id,
                kind: kind.clone(),
            }),
            Some(_) => {}
        }
        extract.kinds[id as usize] = Some(kind);
        let values = [frame as f32, tint.r, tint.g, tint.b, tint.a];
        extract.write(id, layout::FRAME, &values);
    }

    for (entity, global) in &drawables.moved {
        if let Some(id) = extract.id(entity) {
            extract.write_transform(id, global);
        }
    }

    tree.update(extract);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::{Rgba, SceneTexture};

    fn app() -> App {
        let mut app = App::new();
        app.add_plugins((TransformPlugin, SceneExtractPlugin));
        app
    }

    fn drain(app: &mut App) -> SceneDrain {
        app.update();
        app.world_mut().resource_mut::<SceneExtract>().drain()
    }

    fn spawned(drain: &SceneDrain) -> Vec<u32> {
        let ids = drain.ops.iter().filter_map(|op| match op {
            SceneOp::Spawn { id, .. } => Some(*id),
            _ => None,
        });
        ids.collect()
    }

    fn sprite() -> SceneSprite {
        SceneSprite::new(SceneAtlas::Unit, 0)
    }

    #[test]
    fn ids_are_reused_once_their_despawn_is_sent() {
        let mut app = app();
        let [a, b, _] = [(); 3].map(|_| app.world_mut().spawn(sprite()).id());
        let first = drain(&mut app);
        assert_eq!(spawned(&first), [0, 1, 2]);
        assert_eq!(first.changed.len(), 3);

        app.world_mut().despawn(b);
        let replacement = app.world_mut().spawn(sprite()).id();
        let next = drain(&mut app);
        assert_eq!(next.ops[0], SceneOp::Despawn { id: 1 });
        assert_eq!(spawned(&next), [3]);

        let reused = app.world_mut().spawn(sprite()).id();
        assert_eq!(spawned(&drain(&mut app)), [1]);
        let world = app.world();
        let extract = world.resource::<SceneExtract>();
        assert_eq!(extract.id(reused), Some(1));
        assert_eq!(extract.id(replacement), Some(3));

        // Swapped for a quad, a node keeps its id.
        app.world_mut().entity_mut(a).insert(SceneQuad {
            size: Vec2::ONE,
            color: Rgba::WHITE,
        });
        let swapped = drain(&mut app);
        assert_eq!(
            swapped.ops,
            [SceneOp::Kind {
                id: 0,
                kind: NodeKind::Quad { size: [1.0, 1.0] }
            }]
        );

        // Gone before it was drained, it is never sent.
        let fleeting = app.world_mut().spawn(sprite()).id();
        app.world_mut().despawn(fleeting);
        assert!(drain(&mut app).ops.is_empty());
    }

    #[test]
    fn only_changed_nodes_are_sent() {
        let mut app = app();
        let moved = app.world_mut().spawn(sprite()).id();
        app.world_mut().spawn(sprite());
        drain(&mut app);
        let idle = drain(&mut app);
        assert!(idle.ops.is_empty() && idle.changed.is_empty());

        app.world_mut()
            .get_mut::<Transform>(moved)
            .unwrap()
            .translation
            .y = 3.0;
        let next = drain(&mut app);
        assert_eq!(next.changed, [0]);
        let nodes = app.world().resource::<SceneExtract>().nodes();
        assert_eq!(nodes[layout::Y], -3.0);
    }

    #[test]
    fn textures_are_uploaded_once() {
        let mut app = app();
        let texture = |value| SceneTexture {
            size: UVec2::ONE,
            rgba8: vec![value; 4],
            filter: SceneFilter::Linear,
        };
        let mut textures = app.world_mut().resource_mut::<SceneTextures>();
        textures.add(texture(1));
        textures.add(texture(2));
        let uploaded = |drain: SceneDrain| -> Vec<(u32, u8)> {
            let ops = drain.ops.into_iter();
            ops.filter_map(|op| match op {
                SceneOp::Texture { id, rgba8, .. } => Some((id, rgba8[0])),
                _ => None,
            })
            .collect()
        };
        assert_eq!(uploaded(drain(&mut app)), [(0, 1), (1, 2)]);
        assert_eq!(uploaded(drain(&mut app)), []);

        let mut textures = app.world_mut().resource_mut::<SceneTextures>();
        textures.add(texture(3));
        assert_eq!(uploaded(drain(&mut app)), [(2, 3)]);
    }

    #[test]
    fn a_reused_id_is_despawned_then_spawned_in_one_drain() {
        let mut app = app();
        let [_, b] = [(); 2].map(|_| app.world_mut().spawn(sprite()).id());
        drain(&mut app);
        app.world_mut().despawn(b);
        app.update();
        app.world_mut().spawn(sprite());
        let next = drain(&mut app);
        assert_eq!(
            next.ops,
            [
                SceneOp::Despawn { id: 1 },
                SceneOp::Spawn {
                    id: 1,
                    kind: sprite_kind(&sprite())
                }
            ]
        );
        assert_eq!(next.changed, [1]);
    }

    /// Drains, and checks the extracted visibility against Bevy's.
    #[allow(clippy::disallowed_types)]
    fn shown(app: &mut App, entity: Entity) -> bool {
        drain(app);
        let extract = app.world().resource::<SceneExtract>();
        let id = extract.id(entity).unwrap() as usize;
        let extracted = extract.nodes()[id * layout::STRIDE + layout::VISIBLE] == 1.0;
        let bevy = app.world().get::<InheritedVisibility>(entity).unwrap();
        assert_eq!(extracted, bevy.get(), "extracted and Bevy visibility");
        extracted
    }

    #[test]
    fn visibility_is_resolved_as_bevy_resolves_it() {
        let mut app = crate::bevy_adapter::scene_test_app();
        app.add_plugins((
            TransformPlugin,
            bevy::camera::visibility::VisibilityPlugin,
            SceneExtractPlugin,
        ))
        .init_resource::<Assets<bevy::mesh::skinning::SkinnedMeshInverseBindposes>>();
        let world = app.world_mut();
        let hidden = world.spawn(SceneVisibility::Hidden).id();
        let root = world.spawn(SceneVisibility::Visible).id();
        let middle = world
            .spawn((SceneVisibility::Inherited, ChildOf(hidden)))
            .id();
        let child = world.spawn((sprite(), ChildOf(middle))).id();
        let pinned = (world.spawn((sprite(), SceneVisibility::Visible, ChildOf(hidden)))).id();
        let orphan = world.spawn((sprite(), ChildOf(hidden))).id();
        assert!(!shown(&mut app, child));
        assert!(shown(&mut app, pinned));

        app.world_mut().entity_mut(middle).insert(ChildOf(root));
        assert!(shown(&mut app, child));
        app.world_mut().entity_mut(middle).insert(ChildOf(hidden));
        assert!(!shown(&mut app, child));

        // Without its own visibility, the middle is a visible root.
        app.world_mut()
            .entity_mut(middle)
            .remove::<SceneVisibility>();
        assert!(shown(&mut app, child));

        assert!(!shown(&mut app, orphan));
        app.world_mut().entity_mut(orphan).remove::<ChildOf>();
        assert!(shown(&mut app, orphan));
    }
}
