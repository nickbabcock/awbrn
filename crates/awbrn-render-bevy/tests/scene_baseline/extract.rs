//! The extractor's output, applied each frame to a model backend, against
//! what Bevy draws.

use super::*;
use awbrn_client::scene::extract::{
    ExtractedGlobals, NodeKind, SceneExtract, SceneExtractPlugin, SceneOp, layout,
};
use awbrn_client::scene::{
    SceneAtlas, SceneFilter, SceneGlobals, SceneQuad, SceneSprite, SceneTiled,
};
use bevy::image::ImageFilterMode;
use bevy::math::Affine2;
use std::collections::HashMap;

struct Node {
    kind: NodeKind,
    values: [f32; layout::STRIDE],
}

/// A backend that knows only what the drains told it.
#[derive(Default)]
struct Model {
    nodes: HashMap<u32, Node>,
    textures: HashMap<u32, (UVec2, Vec<u8>, SceneFilter)>,
    atlases: HashMap<SceneAtlas, Vec<[u32; 4]>>,
    globals: Option<ExtractedGlobals>,
}

impl Model {
    /// The number of nodes whose values changed.
    fn apply(&mut self, app: &mut App) -> usize {
        let mut extract = app.world_mut().resource_mut::<SceneExtract>();
        let drain = extract.drain();
        for op in drain.ops {
            match op {
                SceneOp::Atlas { atlas, frames } => {
                    assert!(self.atlases.insert(atlas, frames).is_none());
                }
                SceneOp::Spawn { id, kind } => {
                    let values = [f32::NAN; layout::STRIDE];
                    let old = self.nodes.insert(id, Node { kind, values });
                    assert!(old.is_none(), "{id} spawned while live");
                }
                SceneOp::Kind { id, kind } => self.nodes.get_mut(&id).unwrap().kind = kind,
                SceneOp::Despawn { id } => {
                    assert!(self.nodes.remove(&id).is_some(), "{id} despawned twice");
                }
                SceneOp::Texture {
                    id,
                    width,
                    height,
                    filter,
                    rgba8,
                } => {
                    let texture = (UVec2::new(width, height), rgba8, filter);
                    assert!(self.textures.insert(id, texture).is_none());
                }
                SceneOp::Globals(globals) => self.globals = Some(globals),
            }
        }
        let nodes = extract.nodes();
        for &id in &drain.changed {
            let start = id as usize * layout::STRIDE;
            let node = self.nodes.get_mut(&id).expect("a changed node is live");
            node.values
                .copy_from_slice(&nodes[start..start + layout::STRIDE]);
        }
        drain.changed.len()
    }
}

struct Run {
    app: App,
    model: Model,
}

impl Run {
    fn new(app: App) -> Self {
        let mut run = Self {
            app,
            model: Model::default(),
        };
        run.check();
        run
    }

    fn check(&mut self) -> usize {
        let changed = self.model.apply(&mut self.app);
        check(&mut self.app, &self.model);
        changed
    }

    fn frames(&mut self, count: usize) {
        for _ in 0..count {
            self.app.update();
            self.check();
        }
    }
}

fn extract_app() -> App {
    scene_app_with(SceneExtractPlugin)
}

fn assert_close(at: &str, what: &str, model: &[f32], bevy: &[f32]) {
    let close = model
        .iter()
        .zip(bevy)
        .all(|(m, b)| (m - b).abs() <= 1e-4 * b.abs().max(1.0));
    assert!(
        close && model.len() == bevy.len(),
        "{at}: {what} {model:?} != {bevy:?}"
    );
}

/// Every node the model holds against the entity Bevy draws for it.
fn check(app: &mut App, model: &Model) {
    let world = app.world_mut();
    let mut nodes = world.query_filtered::<Entity, Or<(
        With<SceneSprite>,
        With<SceneQuad>,
        With<SceneTiled>,
        With<Sprite>,
        With<Mesh2d>,
    )>>();
    let entities: Vec<_> = nodes.iter(world).collect();
    let world = app.world();
    assert_eq!(entities.len(), model.nodes.len(), "a node per entity");
    let extract = world.resource::<SceneExtract>();
    for entity in entities {
        let at = path(world, entity);
        let id = extract.id(entity).unwrap_or_else(|| panic!("{at}: no id"));
        let node = model
            .nodes
            .get(&id)
            .unwrap_or_else(|| panic!("{at}: no node"));
        check_node(world, model, entity, node, &at);
    }

    let globals = model.globals.expect("globals are sent");
    let c = world.resource::<SceneGlobals>().clear_color;
    assert_eq!(globals.clear_color, [c.r, c.g, c.b, c.a]);
    assert_eq!(
        world.resource::<ClearColor>().0,
        Color::srgba(c.r, c.g, c.b, c.a)
    );
    let view = world.resource::<ViewTransform>();
    assert_eq!(globals.view_center, [view.center.x, -view.center.y]);
    assert_eq!(globals.view_scale, view.scale);
    assert_eq!(
        globals.scale_factor,
        world.resource::<Viewport>().scale_factor
    );
}

fn check_node(world: &World, model: &Model, entity: Entity, node: &Node, at: &str) {
    use layout::*;
    let v = &node.values;
    let global = world.get::<GlobalTransform>(entity).unwrap();
    let (scale, rotation, translation) = global.to_scale_rotation_translation();
    let (z, y, x) = rotation.to_euler(EulerRot::ZYX);
    assert_close(
        at,
        "position",
        &[v[X], -v[Y], v[Z]],
        &translation.to_array(),
    );
    assert_close(at, "rotation", &[-v[ROTATION], 0.0, 0.0], &[z, y, x]);
    assert_close(at, "scale", &v[SCALE_X..=SCALE_Y], &[scale.x, scale.y]);
    let shown = world.get::<InheritedVisibility>(entity).unwrap().get();
    assert_eq!(v[VISIBLE], f32::from(u8::from(shown)), "{at}: visibility");

    let frame = v[FRAME] as usize;
    assert_eq!(frame as f32, v[FRAME], "{at}: frame");
    let tint = Color::srgba(v[TINT], v[TINT + 1], v[TINT + 2], v[TINT + 3]);
    match &node.kind {
        NodeKind::Sprite {
            atlas,
            flip_x,
            anchor,
            custom_size,
            rect,
        } => {
            let sprite = world.get::<Sprite>(entity).expect("a sprite");
            check_atlas(world, model, sprite, *atlas, frame, at);
            assert_eq!(sprite.color, tint, "{at}: tint");
            assert_eq!(sprite.flip_x, *flip_x, "{at}: flip");
            assert_eq!(sprite.custom_size.map(|size| size.to_array()), *custom_size);
            let bevy_rect = sprite
                .rect
                .map(|r| [r.min.x, r.min.y, r.width(), r.height()]);
            assert_eq!(bevy_rect, *rect, "{at}: rect");
            let bevy_anchor = world.get::<Anchor>(entity).copied().unwrap_or_default();
            let anchor = [anchor[0] - 0.5, 0.5 - anchor[1]];
            assert_close(at, "anchor", &anchor, &bevy_anchor.0.to_array());
        }
        NodeKind::Quad { size } => {
            let sprite = world.get::<Sprite>(entity).expect("a sprite");
            assert_eq!(sprite.image, Handle::default(), "{at}: quad image");
            assert_eq!(sprite.texture_atlas, None, "{at}: quad atlas");
            assert_eq!(sprite.custom_size, Some(Vec2::from_array(*size)));
            assert_eq!(sprite.color, tint, "{at}: quad colour");
            assert_eq!(world.get::<Anchor>(entity), Some(&Anchor::default()));
        }
        NodeKind::Tiled { atlas, rect, size } => {
            assert_eq!(*atlas, SceneAtlas::Terrain, "{at}: tiled atlas");
            assert_eq!(tint.to_srgba(), Srgba::WHITE, "{at}: tiled tint");
            check_tiled(world, entity, frame, *rect, Vec2::from_array(*size), at);
        }
    }
}

fn check_atlas(
    world: &World,
    model: &Model,
    sprite: &Sprite,
    atlas: SceneAtlas,
    frame: usize,
    at: &str,
) {
    let path = match atlas {
        SceneAtlas::Ui => "textures/ui.png",
        SceneAtlas::Unit => "textures/units.png",
        SceneAtlas::Terrain => "textures/tiles.png",
        SceneAtlas::Texture(id) => {
            assert_eq!(sprite.texture_atlas, None, "{at}: texture atlas");
            let (size, data, filter) = &model.textures[&(id.index() as u32)];
            let image = world.resource::<Assets<Image>>().get(&sprite.image);
            let image = image.expect("a texture image");
            assert_eq!(image.size(), *size, "{at}: texture size");
            assert_eq!(image.data.as_deref(), Some(data.as_slice()), "{at}: texels");
            let ImageSampler::Descriptor(sampler) = &image.sampler else {
                panic!("{at}: a texture sets its sampler");
            };
            let filter = match filter {
                SceneFilter::Nearest => ImageFilterMode::Nearest,
                SceneFilter::Linear => ImageFilterMode::Linear,
            };
            assert_eq!(sampler.mag_filter, filter, "{at}: texture filter");
            return;
        }
    };
    assert_eq!(image_name(world, &sprite.image), path, "{at}: atlas");
    let bevy_atlas = sprite.texture_atlas.as_ref().expect("an atlas");
    assert_eq!(bevy_atlas.index, frame, "{at}: atlas frame");
    let layouts = world.resource::<Assets<TextureAtlasLayout>>();
    let bevy_frames = &layouts.get(&bevy_atlas.layout).unwrap().textures;
    let frames = &model.atlases[&atlas];
    assert_eq!(frames.len(), bevy_frames.len(), "{at}: atlas frames");
    let r = bevy_frames[frame];
    let bevy_rect = [r.min.x, r.min.y, r.width(), r.height()];
    assert_eq!(frames[frame], bevy_rect, "{at}: frame rect");
}

/// The mesh spans `size`, repeating `rect` of the terrain frame.
fn check_tiled(world: &World, entity: Entity, frame: usize, rect: [f32; 4], size: Vec2, at: &str) {
    let mesh = world.get::<Mesh2d>(entity).expect("a mesh");
    let mesh = world.resource::<Assets<Mesh>>().get(&mesh.0).unwrap();
    let Some(VertexAttributeValues::Float32x3(points)) = mesh.attribute(Mesh::ATTRIBUTE_POSITION)
    else {
        panic!("{at}: a mesh has positions");
    };
    let max = (points.iter()).fold(Vec2::ZERO, |max, p| max.max(Vec2::new(p[0], p[1])));
    assert_eq!(max * 2.0, size, "{at}: tiled size");

    let material = world.get::<MeshMaterial2d<ColorMaterial>>(entity).unwrap();
    let material = world
        .resource::<Assets<ColorMaterial>>()
        .get(material)
        .unwrap();
    assert_eq!(material.color.to_linear(), LinearRgba::WHITE);
    let [x, y, width, height] = rect.map(|v| v as u32);
    let repeats = size / Vec2::new(width as f32, height as f32);
    assert_eq!(
        material.uv_transform,
        Affine2::from_scale(repeats),
        "{at}: uv"
    );
    let tile = material.texture.as_ref().unwrap();
    let tile = world.resource::<Assets<Image>>().get(tile).unwrap();
    assert_eq!(tile.size(), UVec2::new(width, height), "{at}: tile size");

    let columns = awbrn_content::TILESHEET_COLUMNS as usize;
    let (frame_w, frame_h) = (
        awbrn_content::TERRAIN_SPRITE_WIDTH,
        awbrn_content::TERRAIN_SPRITE_HEIGHT,
    );
    let left = (frame % columns) as u32 * frame_w + x;
    let top = (frame / columns) as u32 * frame_h + y;
    let sheet = terrain_sheet();
    let sheet_width = sheet.size().x as usize;
    let data = sheet.data.as_deref().unwrap();
    let expected: Vec<u8> = (top..top + height)
        .flat_map(|row| {
            let start = (row as usize * sheet_width + left as usize) * 4;
            data[start..start + width as usize * 4].to_vec()
        })
        .collect();
    assert_eq!(
        tile.data.as_deref(),
        Some(expected.as_slice()),
        "{at}: tile texels"
    );
}

#[test]
fn a_model_backend_draws_a_replay() {
    let mut run = Run::new(load_replay(extract_app(), D_DAY));
    set_replay_viewpoint(run.app.world_mut(), None, true);
    run.frames(10);
    hover(&mut run.app, Some(Pos::new(3, 4)));
    run.check();

    navigate(&mut run.app, ReplayTarget::Jump(129));
    navigate(&mut run.app, ReplayTarget::Action(1));
    run.check();
    // The walk.
    run.frames(40);

    // Fog off and on again.
    set_replay_viewpoint(run.app.world_mut(), None, false);
    run.app.update();
    assert!(run.check() > 0, "lifting the fog changes nodes");
    run.frames(2);
    set_replay_viewpoint(run.app.world_mut(), None, true);
    run.app.update();
    assert!(run.check() > 0, "fog changes nodes");
    run.frames(2);

    // Blinking status corners and a tapped unit.
    run.app.insert_resource(ReducedMotion(false));
    navigate(&mut run.app, ReplayTarget::Jump(340));
    run.frames(70);
    tap(&mut run.app, Pos::new(15, 6));
    run.check();
}

#[test]
fn a_model_backend_draws_a_planner() {
    let mut run = Run::new(load_planner(extract_app(), PlayerFaction::RedFire, false));
    run.frames(2);
    tap(&mut run.app, Pos::new(13, 21));
    run.check();
    tap(&mut run.app, Pos::new(12, 19));
    run.check();
    hover(&mut run.app, Some(Pos::new(12, 18)));
    run.check();
    run.frames(5);
}

#[test]
fn a_model_backend_draws_the_editor() {
    let mut run = Run::new(load_editor(extract_app()));
    let orange_star = FactionCode::new(PlayerFaction::OrangeStar);
    edit(
        &mut run.app,
        [
            EditorCommand::SetBrush {
                brush: Brush::Property {
                    property: PropertyKind::HQ,
                    faction: Some(orange_star),
                },
            },
            EditorCommand::Paint {
                position: Pos::new(1, 1),
            },
            EditorCommand::FocusTiles {
                tiles: vec![EditorTile { x: 7, y: 5 }],
                center: false,
            },
            EditorCommand::SetBrush {
                brush: Brush::Terrain {
                    terrain: AwbwTerrain::Mountain,
                },
            },
        ],
    );
    run.check();
    hover(&mut run.app, Some(Pos::new(3, 4)));
    run.check();
    edit(
        &mut run.app,
        [EditorCommand::SetBrush {
            brush: Brush::Unit {
                unit: awbrn_types::Unit::Tank,
                faction: orange_star,
                hp: VisualHp::new(10),
            },
        }],
    );
    run.frames(1);
    hover(&mut run.app, Some(Pos::new(6, 6)));
    run.check();
    assert!(!run.model.textures.is_empty(), "the marks upload textures");

    edit(
        &mut run.app,
        [EditorCommand::Resize {
            width: 12,
            height: 8,
            anchor: ResizeAnchor::Center,
        }],
    );
    run.check();
    run.frames(2);
}
