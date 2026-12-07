//! The draw list applied frame by frame to a model backend, which must show
//! what Bevy draws.

use super::*;
use awbrn_bevy::world::Faction;
use awbrn_client::core::coords::TILE_SIZE;
use awbrn_client::draw_list::{
    DrawChange, DrawFlags, DrawFrame, DrawGlobals, DrawList, DrawListPlugin, DrawNode, DrawView,
    NODE_STRIDE, NodeId, TextureFilter, TextureId, update_draw_list_now,
};
use awbrn_client::textures::TextureKey;
use awbrn_client::visuals::animation::UnitPathAnimation;
use awbrn_client::visuals::units::DrawnSpent;
use awbrn_content::get_unit_animation_frames;
use awbrn_map::Dimensions;
use awbrn_types::GraphicalMovement;
use bevy::image::ImageFilterMode;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

#[derive(Debug, Clone, PartialEq)]
enum Texture {
    Key(TextureKey, TextureFilter),
    Pixels {
        width: u32,
        height: u32,
        filter: TextureFilter,
        hash: u64,
    },
}

/// A backend that knows only what the draw list told it.
#[derive(Resource, Debug, Default, PartialEq)]
pub struct Model {
    nodes: HashMap<NodeId, DrawNode>,
    textures: HashMap<TextureId, Texture>,
    view: Option<DrawView>,
    globals: Option<DrawGlobals>,
}

impl Model {
    fn apply(&mut self, frame: &DrawFrame) {
        for change in frame.changes {
            match change {
                DrawChange::Reset => *self = Model::default(),
                DrawChange::TextureKey { id, key, filter } => {
                    let texture = Texture::Key(*key, *filter);
                    assert!(self.textures.insert(*id, texture).is_none());
                }
                DrawChange::TexturePixels {
                    id,
                    width,
                    height,
                    filter,
                    rgba8,
                } => {
                    assert_eq!(rgba8.len(), (width * height * 4) as usize);
                    let texture = Texture::Pixels {
                        width: *width,
                        height: *height,
                        filter: *filter,
                        hash: fnv1a(rgba8),
                    };
                    self.textures.insert(*id, texture);
                }
                DrawChange::TextureRemove { id } => {
                    assert!(self.textures.remove(id).is_some(), "{id:?} never sent");
                }
                DrawChange::Remove { id } => {
                    assert!(self.nodes.remove(id).is_some(), "{id:?} never sent");
                }
                DrawChange::View(view) => self.view = Some(*view),
                DrawChange::Globals(globals) => self.globals = Some(*globals),
            }
        }
        for (id, node) in frame.upserts() {
            self.nodes.insert(id, *node);
        }
        for (id, node) in &self.nodes {
            let texture = node.texture;
            let known = texture == TextureId::WHITE || self.textures.contains_key(&texture);
            assert!(known, "{id:?} draws {texture:?}, never sent");
        }
    }

    fn texture(&self, id: TextureId) -> Option<&Texture> {
        self.textures.get(&id)
    }
}

/// Also checks, every frame, that the model matches a fresh draw list.
#[derive(Resource)]
pub struct FreshEveryFrame;

/// The last frame's changes, for tests that look at one frame.
#[derive(Resource, Default)]
pub struct LastFrame {
    changes: Vec<DrawChange>,
    changed: usize,
}

/// Every frame drained while present, as the web applier's fixture holds it.
#[derive(Resource, Default)]
struct Recording(Vec<Value>);

pub fn add_model(app: &mut App) {
    app.add_plugins(DrawListPlugin)
        .init_resource::<Model>()
        .init_resource::<LastFrame>()
        .add_systems(Last, apply_frame);
}

fn apply_frame(world: &mut World) {
    world.resource_scope(|world, mut model: Mut<Model>| {
        let recording = world.contains_resource::<Recording>();
        let mut list = world.resource_mut::<DrawList>();
        let frame = list.drain();
        model.apply(&frame);
        let recorded = recording.then(|| record_frame(&frame));
        let last = LastFrame {
            changes: frame.changes.to_vec(),
            changed: frame.changed.len(),
        };
        world.insert_resource(last);
        if let Some(recorded) = recorded {
            world.resource_mut::<Recording>().0.push(recorded);
        }
        if world.contains_resource::<FreshEveryFrame>() {
            assert_fresh(world, &model);
        }
    });
}

/// The world drawn by a list of its own, so the live list and the model
/// keep seeing the same frames.
fn fresh(world: &mut World) -> (Model, DrawList) {
    let live = world.remove_resource::<DrawList>().unwrap();
    world.insert_resource(live.empty_like());
    update_draw_list_now(world).unwrap();
    let mut list = world.remove_resource::<DrawList>().unwrap();
    world.insert_resource(live);
    let mut model = Model::default();
    model.apply(&list.drain());
    (model, list)
}

/// Each sprite drawn the same, from the same texture, under the same view, by
/// the model and by a fresh list.
fn assert_fresh(world: &mut World, model: &Model) {
    let (fresh, fresh_list) = fresh(world);
    let mut drawn = world.query_filtered::<Entity, With<Sprite>>();
    let entities: Vec<_> = drawn.iter(world).collect();
    assert_eq!(
        model.nodes.len(),
        fresh.nodes.len(),
        "nodes against a fresh list"
    );
    let live = world.resource::<DrawList>();
    for entity in entities {
        let key = path(world, entity);
        let old = model.nodes[&live.id(entity).unwrap()];
        let new = fresh.nodes[&fresh_list.id(entity).unwrap()];
        let textures = (model.texture(old.texture), fresh.texture(new.texture));
        assert_eq!(
            textures.0, textures.1,
            "{key}: texture against a fresh list"
        );
        let unnamed = |node: DrawNode| DrawNode {
            texture: TextureId::WHITE,
            ..node
        };
        assert_eq!(
            unnamed(old),
            unnamed(new),
            "{key}: node against a fresh list"
        );
    }
    assert_eq!(model.view, fresh.view);
    assert_eq!(model.globals, fresh.globals);
}

/// What the model shows, node by node in no particular order, as words.
pub fn shown(app: &App) -> Vec<Vec<u32>> {
    let model = app.world().resource::<Model>();
    let mut shown: Vec<_> = (model.nodes.values())
        .filter(|node| node.flags.contains(DrawFlags::VISIBLE))
        .map(words)
        .collect();
    shown.sort_unstable();
    shown
}

/// The node the model was told `entity` draws as.
pub fn node(app: &App, entity: Entity) -> DrawNode {
    let world = app.world();
    let id = world
        .resource::<DrawList>()
        .id(entity)
        .expect("a drawn entity");
    world.resource::<Model>().nodes[&id]
}

/// The model's nodes, against what each drawn entity shows, in the
/// snapshot's terms where the two carry the same thing; and the model
/// against a fresh draw list.
pub fn check(app: &mut App) {
    let default_filter = filter_of(
        app.get_added_plugins::<ImagePlugin>()[0]
            .default_sampler
            .mag_filter,
    );
    (app.world_mut()).resource_scope(|world, model: Mut<Model>| assert_fresh(world, &model));
    let world = app.world_mut();
    let mut drawn = world.query_filtered::<Entity, With<Sprite>>();
    let entities: Vec<_> = drawn.iter(world).collect();
    let world = app.world();
    let model = world.resource::<Model>();
    assert_eq!(model.nodes.len(), entities.len(), "a node per sprite");
    let list = world.resource::<DrawList>();
    for entity in entities {
        let key = path(world, entity);
        let id = list.id(entity).unwrap_or_else(|| panic!("{key}: no id"));
        let node = &model.nodes[&id];
        assert_eq!(
            model_line(model, node),
            bevy_line(world, entity, default_filter),
            "{key}: model against Bevy"
        );
        let global = world.get::<GlobalTransform>(entity).unwrap();
        assert_eq!(node.z, global.translation().z, "{key}: z");
        // A node at its texture's own size is placed by a unit square.
        let size = match node.size {
            [0.0, 0.0] => Vec2::ONE,
            size => Vec2::from_array(size),
        };
        let anchor = world.get::<Anchor>(entity).copied().unwrap_or_default();
        let expected = bevy_corners(global, size, anchor);
        for (corner, expected) in corners(node, size).into_iter().zip(expected) {
            let close = corner.distance(expected) <= 1e-3 * expected.length().max(1.0);
            assert!(close, "{key}: corner {corner} against Bevy's {expected}");
        }
    }
    // Units walking, and units standing in an idle frame, whose art never
    // reaches the columns their frames hang over the tile to their left. A
    // spent unit is always in its first idle frame.
    let (walking, standing) = {
        let world = app.world_mut();
        let mut walkers = world.query_filtered::<Entity, With<UnitPathAnimation>>();
        let walking: Vec<_> = walkers.iter(world).collect();
        let mut units = world.query_filtered::<
            (Entity, &Unit, &Faction, &Sprite, Has<DrawnSpent>),
            Without<UnitPathAnimation>,
        >();
        let standing: Vec<_> = units
            .iter(world)
            .filter(|(_, unit, faction, sprite, spent)| {
                if *spent {
                    return true;
                }
                let idle = get_unit_animation_frames(GraphicalMovement::Idle, unit.0, faction.0);
                let start = usize::from(idle.start_index());
                let index = sprite.texture_atlas.as_ref().map(|atlas| atlas.index);
                index.is_some_and(|index| (start..start + idle.frame_count()).contains(&index))
            })
            .map(|(entity, ..)| entity)
            .collect();
        (walking, standing)
    };
    let world = app.world();
    let model = world.resource::<Model>();
    let list = world.resource::<DrawList>();
    let ids = |entities: Vec<Entity>| -> Vec<NodeId> {
        entities
            .into_iter()
            .filter_map(|entity| list.id(entity))
            .collect()
    };
    assert_one_order(model, &ids(walking), &ids(standing));

    // Bevy's camera looks at what the view puts at the canvas's middle.
    let (camera, projection) = {
        let world = app.world_mut();
        let mut cameras = world.query_filtered::<(&GlobalTransform, &Projection), With<Camera>>();
        let (global, projection) = cameras.single(world).unwrap();
        (global.translation(), projection.clone())
    };
    let Projection::Orthographic(projection) = projection else {
        panic!("an orthographic camera");
    };
    let world = app.world();
    let model = world.resource::<Model>();
    for texture in model.textures.values() {
        if let Texture::Key(key, filter) = texture {
            let handle = world.resource::<KeyedTextures>().get(*key);
            let image = world.resource::<Assets<Image>>().get(handle).unwrap();
            assert_eq!(
                *filter,
                sampler_filter(&image.sampler, default_filter),
                "{key:?} samples as its image does"
            );
        }
    }
    let viewport = world.resource::<Viewport>();
    let sent = model.view.expect("a view is sent");
    // The draw list speaks in device pixels.
    let scale = 1.0 / projection.scale;
    assert_eq!(sent.scale, scale * viewport.scale_factor);
    let origin =
        (viewport.center() + Vec2::new(-camera.x, camera.y) * scale) * viewport.scale_factor;
    assert_eq!(sent.origin, origin.round().as_ivec2().to_array());
    let clear = world.resource::<ClearColor>().0.to_srgba().to_f32_array();
    assert_eq!(model.globals.map(|g| g.clear_color), Some(clear));
}

/// Panics if two shown nodes overlap at one depth and the order they are drawn
/// in could change what shows. Bevy, like the draw list, draws nodes of equal
/// depth in no set order, so there the color is chance's: it can change from
/// one frame to the next, and between Bevy and Pixi.
///
/// Flat colors that match stack the same either way. Units of a row share a
/// depth, and their frames are wider than a tile, hanging over the tile to
/// their left; the art of an idle frame never reaches there, so a unit in
/// `standing` is taken at its own tile's columns, and never overlaps its
/// neighbors. A unit in `walking` can, and must then sit over every standing
/// unit it overlaps but those of the rows below, half a row and more above.
fn assert_one_order(model: &Model, walking: &[NodeId], standing: &[NodeId]) {
    // Units are drawn from the unit sheet, or the spent one.
    let units: Vec<_> = model
        .textures
        .iter()
        .filter_map(|(id, texture)| match texture {
            Texture::Key(TextureKey::Units | TextureKey::UnitsSpent, _) => Some(*id),
            _ => None,
        })
        .collect();
    let mut shown: Vec<_> = model
        .nodes
        .iter()
        .filter(|(_, node)| node.flags.contains(DrawFlags::VISIBLE) && node.tint[3] > 0.0)
        .map(|(id, node)| {
            let size = match node.size {
                [0.0, 0.0] => Vec2::ONE,
                size => Vec2::from_array(size),
            };
            let [first, rest @ ..] = corners(node, size);
            let mut bounds = rest
                .into_iter()
                .fold(Rect::from_corners(first, first), |r, c| r.union_point(c));
            if standing.contains(id) {
                // The art's columns: the frame's right 16 of 23, or its left
                // ones when it is flipped.
                let overhang = bounds.width() * (1.0 - TILE_SIZE / size.x);
                if node.flags.contains(DrawFlags::FLIP_X) {
                    bounds.max.x -= overhang;
                } else {
                    bounds.min.x += overhang;
                }
            }
            (*id, node, bounds)
        })
        .collect();
    shown.sort_by(|a, b| a.1.z.total_cmp(&b.1.z));
    let flat = |node: &DrawNode| model.texture(node.texture).is_none();
    let unit = |node: &DrawNode| units.contains(&node.texture);
    let overlap = |a: Rect, b: Rect| {
        let overlap = a.intersect(b);
        overlap.width() > 1e-3 && overlap.height() > 1e-3
    };
    for (i, (a, an, ab)) in shown.iter().enumerate() {
        for (b, bn, bb) in &shown[i + 1..] {
            if !overlap(*ab, *bb) {
                continue;
            }
            let line =
                |id: &NodeId, node: &DrawNode| format!("{id:?} ({})", model_line(model, node));
            if an.z == bn.z {
                if flat(an) && flat(bn) && an.tint == bn.tint {
                    continue;
                }
                panic!(
                    "{} and {} overlap at depth {}",
                    line(a, an),
                    line(b, bn),
                    an.z
                );
            }
            // Sorted by depth, so `b` is the higher of the two.
            if unit(an) && unit(bn) && walking.contains(a) && !walking.contains(b) {
                assert!(
                    bn.z - an.z >= 0.0005,
                    "walking {} under {}, in its row",
                    line(a, an),
                    line(b, bn)
                );
            }
        }
    }
}

fn filter_of(mode: ImageFilterMode) -> TextureFilter {
    match mode {
        ImageFilterMode::Nearest => TextureFilter::Nearest,
        ImageFilterMode::Linear => TextureFilter::Linear,
    }
}

fn sampler_filter(sampler: &ImageSampler, default_filter: TextureFilter) -> TextureFilter {
    match sampler {
        ImageSampler::Default => default_filter,
        ImageSampler::Descriptor(d) => filter_of(d.mag_filter),
    }
}

fn texture_name(width: u32, height: u32, filter: TextureFilter, hash: u64) -> String {
    format!("texture:{width}x{height}:{filter:?}:{hash:016x}")
}

fn shown_text(shown: bool) -> &'static str {
    if shown { "shown" } else { "hidden" }
}

/// The corners of the quad a node draws, back in Bevy's y-up world.
fn corners(node: &DrawNode, size: Vec2) -> [Vec2; 4] {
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

/// The same corners as Bevy places them: top left, top right, bottom left,
/// bottom right.
fn bevy_corners(global: &GlobalTransform, size: Vec2, anchor: Anchor) -> [Vec2; 4] {
    [(0.0, 1.0), (1.0, 1.0), (0.0, 0.0), (1.0, 0.0)].map(|(u, v)| {
        let local = (Vec2::new(u, v) - 0.5 - anchor.0) * size;
        global.transform_point(local.extend(0.0)).truncate()
    })
}

fn size_text(size: Option<Vec2>) -> String {
    match size {
        Some(size) => format!(
            "size=({})",
            [size.x, size.y].map(|v| round_to(v, 1e-3)).join(",")
        ),
        None => "size=own".to_string(),
    }
}

/// What Bevy draws for `entity`, resolved as Bevy's sprite renderer does.
fn bevy_line(world: &World, entity: Entity, default_filter: TextureFilter) -> String {
    let sprite = world.get::<Sprite>(entity).unwrap();
    let keyed = (world.resource::<KeyedTextures>()).key(sprite.image.id());
    let path = (world.resource::<AssetServer>()).get_path(sprite.image.id());
    let made = sprite.image != Handle::default() && keyed.is_none() && path.is_none();
    // The draw list hides an image loaded by path without a key, a sheet not
    // loaded yet, a made image it cannot send, and a quad with no area.
    let mut drawable = true;
    let image = match world.resource::<Assets<Image>>().get(&sprite.image) {
        _ if keyed.is_none() && path.is_some() => {
            drawable = false;
            "blank".to_string()
        }
        None if keyed.is_some() => {
            drawable = false;
            "blank".to_string()
        }
        Some(image) if made => {
            let filter = sampler_filter(&image.sampler, default_filter);
            let descriptor = &image.texture_descriptor;
            let texels = (image.width() * image.height()) as usize;
            drawable &= descriptor.format == wgpu_types::TextureFormat::Rgba8UnormSrgb
                && descriptor.size.depth_or_array_layers == 1
                && descriptor.mip_level_count == 1
                && image
                    .data
                    .as_ref()
                    .is_some_and(|data| data.len() == texels * 4);
            let data = image.data.as_deref().unwrap_or_default();
            match drawable {
                true => texture_name(image.width(), image.height(), filter, fnv1a(data)),
                false => "blank".to_string(),
            }
        }
        None if made => {
            drawable = false;
            "blank".to_string()
        }
        _ => image_name(world, &sprite.image),
    };
    // Bevy's sprite material holds the index to the atlas's last frame, and
    // reads the rect from the frame's corner.
    let layouts = world.resource::<Assets<TextureAtlasLayout>>();
    let frame = (sprite.texture_atlas.as_ref()).and_then(|atlas| {
        let frames = &layouts.get(&atlas.layout)?.textures;
        let last = frames.len().checked_sub(1)?;
        Some(frames[atlas.index.min(last)].as_rect())
    });
    let source = match (frame, sprite.rect) {
        (Some(frame), Some(rect)) => Some(Rect {
            min: rect.min + frame.min,
            max: rect.max + frame.min,
        }),
        (frame, rect) => rect.or(frame),
    };
    let quad = sprite.custom_size.or(source.map(|rect| rect.size()));
    drawable &= !quad.is_some_and(|quad| quad.x == 0.0 || quad.y == 0.0)
        && !source.is_some_and(|rect| rect.width() <= 0.0 || rect.height() <= 0.0);
    let tiled = match (&sprite.image_mode, sprite.custom_size) {
        (
            SpriteImageMode::Tiled {
                tile_x,
                tile_y,
                stretch_value,
            },
            Some(_),
        ) if *tile_x || *tile_y => format!(" tiled=({tile_x},{tile_y},{})", round(*stretch_value)),
        _ => String::new(),
    };
    let opaque = sprite.alpha_mode == bevy::sprite::SpriteAlphaMode::Opaque;
    let anchor = world.get::<Anchor>(entity).copied().unwrap_or_default();
    let shown = world.get::<InheritedVisibility>(entity).unwrap().get() && drawable;
    // As the wire has them: all zero is the whole texture, 0×0 its own size.
    let source = source.map(|r| [r.min.x, r.min.y, r.width(), r.height()]);
    let source = source.filter(|source| *source != [0.0; 4]);
    let quad = quad.filter(|quad| *quad != Vec2::ZERO);
    format!(
        "{image}{} {}{}{} {}{tiled}{} anchor={} {}",
        source.map_or(String::new(), |[x, y, w, h]| format!("[{x},{y},{w},{h}]")),
        color(sprite.color),
        if sprite.flip_x { " flip_x" } else { "" },
        if sprite.flip_y { " flip_y" } else { "" },
        size_text(quad),
        if opaque { " opaque" } else { "" },
        vec2(anchor.0),
        shown_text(shown),
    )
}

/// The same, from what the model holds.
fn model_line(model: &Model, node: &DrawNode) -> String {
    let image = match model.texture(node.texture) {
        None => "blank".to_string(),
        Some(Texture::Key(key, _)) => key.path().to_string(),
        Some(Texture::Pixels {
            width,
            height,
            filter,
            hash,
        }) => texture_name(*width, *height, *filter, *hash),
    };
    let [x, y, w, h] = node.source;
    let source = (node.source != [0.0; 4]).then(|| format!("[{x},{y},{w},{h}]"));
    let size = Vec2::from_array(node.size);
    let tiled = (node.flags.contains(DrawFlags::TILE_X) || node.flags.contains(DrawFlags::TILE_Y))
        .then(|| {
            format!(
                " tiled=({},{},{})",
                node.flags.contains(DrawFlags::TILE_X),
                node.flags.contains(DrawFlags::TILE_Y),
                round(node.tile_stretch)
            )
        });
    let [r, g, b, a] = node.tint;
    let anchor = Vec2::new(node.anchor[0] - 0.5, 0.5 - node.anchor[1]);
    format!(
        "{image}{} {}{}{} {}{}{} anchor={} {}",
        source.unwrap_or_default(),
        color(Color::srgba(r, g, b, a)),
        if node.flags.contains(DrawFlags::FLIP_X) {
            " flip_x"
        } else {
            ""
        },
        if node.flags.contains(DrawFlags::FLIP_Y) {
            " flip_y"
        } else {
            ""
        },
        size_text((size != Vec2::ZERO).then_some(size)),
        tiled.unwrap_or_default(),
        if node.flags.contains(DrawFlags::OPAQUE) {
            " opaque"
        } else {
            ""
        },
        vec2(anchor),
        shown_text(node.flags.contains(DrawFlags::VISIBLE)),
    )
}

/// A walk, an aimed reticle and editor brushes, checked against a fresh draw
/// list after every frame.
#[test]
fn the_draw_list_keeps_up_frame_by_frame() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(FreshEveryFrame);
    set_replay_viewpoint(app.world_mut(), None, true);
    navigate(&mut app, ReplayTarget::Jump(794));
    navigate(&mut app, ReplayTarget::Action(1));
    frames(&mut app, 20);
    check(&mut app);

    let mut app = attack_aim_app();
    app.insert_resource(FreshEveryFrame);
    hover(&mut app, Some(Pos::new(3, 1)));
    frames(&mut app, 10);
    check(&mut app);

    let mut app = editor_app();
    app.insert_resource(FreshEveryFrame);
    edit(
        &mut app,
        [EditorCommand::SetBrush {
            brush: Brush::Terrain {
                terrain: AwbwTerrain::Mountain,
            },
        }],
    );
    hover(&mut app, Some(Pos::new(3, 4)));
    edit(
        &mut app,
        [EditorCommand::Paint {
            position: Tile::new(3, 4),
        }],
    );
    hover(&mut app, Some(Pos::new(5, 5)));
    frames(&mut app, 2);
    check(&mut app);
}

/// An image loaded by path rather than by key is hidden and never sent,
/// with a fresh draw list checked every frame.
#[test]
fn an_image_loaded_by_path_is_hidden() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(FreshEveryFrame);
    let image: Handle<Image> = app
        .world()
        .resource::<AssetServer>()
        .load("textures/zzz.png");
    let sprite = app.world_mut().spawn(Sprite::from_image(image)).id();
    frames(&mut app, 1);
    let changes = &app.world().resource::<LastFrame>().changes;
    let textures = changes.iter().filter(|change| {
        matches!(
            change,
            DrawChange::TextureKey { .. }
                | DrawChange::TexturePixels { .. }
                | DrawChange::TextureRemove { .. }
        )
    });
    assert_eq!(textures.count(), 0, "{changes:?}");
    let list = app.world().resource::<DrawList>();
    let node = app.world().resource::<Model>().nodes[&list.id(sprite).unwrap()];
    assert_eq!(
        (node.texture, node.flags),
        (TextureId::WHITE, DrawFlags::empty())
    );
    check(&mut app);
}

/// Sprites the draw list hides print as the wire carries them.
#[test]
fn hidden_sprites_print_as_the_wire_does() {
    let mut app = replay_app(D_DAY);
    let unreadable = Image::new(
        wgpu_types::Extent3d::default(),
        wgpu_types::TextureDimension::D2,
        vec![0; 16],
        wgpu_types::TextureFormat::Rgba32Float,
        bevy::asset::RenderAssetUsages::default(),
    );
    let unreadable = app
        .world_mut()
        .resource_mut::<Assets<Image>>()
        .add(unreadable);
    let empty_crop = Sprite {
        rect: Some(Rect::new(0.0, 0.0, 0.0, 0.0)),
        ..default()
    };
    app.world_mut().spawn(Sprite::from_image(unreadable));
    app.world_mut().spawn(Sprite::sized(Vec2::ZERO));
    app.world_mut().spawn(empty_crop);
    frames(&mut app, 1);
    check(&mut app);
}

/// A sprite drawn at its texture's own size is placed as Bevy places it.
#[test]
fn a_sprite_at_its_own_size_is_placed_too() {
    let mut app = replay_app(D_DAY);
    let image = (app.world().resource::<KeyedTextures>())
        .get(TextureKey::Units)
        .clone();
    app.world_mut().spawn((
        Sprite::from_image(image),
        Transform::from_xyz(3.0, -5.0, 7.0).with_rotation(Quat::from_rotation_z(0.3)),
    ));
    frames(&mut app, 1);
    check(&mut app);
}

/// With the clock stopped, a pan moves the board and nothing on it.
#[test]
fn a_pan_changes_only_the_view() {
    let mut app = replay_app(D_DAY);
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::ZERO));
    // Close enough in that the map overflows the view and has room to pan.
    app.world_mut().write_message(CameraCommand::ZoomTo {
        scale: 4.0,
        tile: None,
    });
    frames(&mut app, 2);
    let before = app.world().resource::<Model>().view;
    app.world_mut().write_message(CameraCommand::CenterOn {
        tile: Pos::new(8, 6),
        ease: false,
    });
    app.update();
    let last = app.world().resource::<LastFrame>();
    assert_eq!(last.changed, 0);
    let [DrawChange::View(view)] = last.changes[..] else {
        panic!("one view change, not {:?}", last.changes);
    };
    assert_ne!(Some(view), before);
    check(&mut app);
}

/// The node's words as they lie in memory: f32 by their bits, then the two
/// u32.
fn words(node: &DrawNode) -> Vec<u32> {
    let floats = (node.transform.iter())
        .chain([&node.z])
        .chain(&node.size)
        .chain(&node.anchor)
        .chain(&node.source)
        .chain(&node.tint)
        .chain([&node.tile_stretch]);
    let words: Vec<u32> = (floats.map(|v| v.to_bits()))
        .chain([node.texture.0, node.flags.bits()])
        .collect();
    assert_eq!(words.len(), NODE_STRIDE);
    words
}

/// A drained frame: its changes as the wasm export serializes them, and each
/// changed node's words in `changed` order.
fn record_frame(frame: &DrawFrame) -> Value {
    json!({
        "changes": frame.changes,
        "changed": frame.changed,
        "nodes": frame.upserts().map(|(_, node)| words(node)).collect::<Vec<_>>(),
    })
}

/// `fixture` with its node ids as the nodes first appear rather than the
/// slots the list happened to give them.
///
/// Which slot a node takes follows the order the world is queried in, which
/// says nothing of what is drawn: the list draws by z and then id. Each
/// frame's new nodes, ordered by their words, take the lowest ids free, as
/// the slots of removed nodes are freed for them; every id the fixture
/// names is then renumbered, and each frame lists its nodes by id. Nothing
/// comes of what is not a fixture, such as a file missing or malformed.
fn canonical(fixture: &Value) -> Option<Value> {
    let mut fixture = fixture.clone();
    let id = |value: &Value| value.as_u64();
    let mut ids: HashMap<u64, u64> = HashMap::new();
    let mut free = BTreeSet::new();
    let mut next = 0;
    for frame in fixture.get_mut("frames")?.as_array_mut()? {
        let changed: Vec<u64> = (frame.get("changed")?.as_array()?.iter())
            .map(id)
            .collect::<Option<_>>()?;
        let nodes = frame.get("nodes")?.as_array()?.clone();
        if nodes.len() != changed.len() {
            return None;
        }
        for change in frame.get_mut("changes")?.as_array_mut()? {
            if change.get("type")? == "remove" {
                let canonical = ids.remove(&id(change.get("id")?)?)?;
                free.insert(canonical);
                change["id"] = json!(canonical);
            }
        }
        let mut fresh: Vec<(u64, &Value)> = (changed.iter().zip(&nodes))
            .filter(|(id, _)| !ids.contains_key(id))
            .map(|(id, words)| (*id, words))
            .collect();
        fresh.sort_by_key(|(_, words)| words.to_string());
        for (raw, _) in fresh {
            let canonical = free.pop_first().unwrap_or_else(|| {
                next += 1;
                next - 1
            });
            ids.insert(raw, canonical);
        }
        let mut pairs: Vec<(u64, Value)> = (changed.iter().zip(nodes))
            .map(|(raw, words)| (ids[raw], words))
            .collect();
        pairs.sort_by_key(|(id, _)| *id);
        frame["changed"] = json!(pairs.iter().map(|(id, _)| *id).collect::<Vec<_>>());
        frame["nodes"] = json!(
            pairs
                .into_iter()
                .map(|(_, words)| words)
                .collect::<Vec<_>>()
        );
        // A run of removals is listed by id, as the nodes are.
        let changes = frame.get_mut("changes")?.as_array_mut()?;
        for run in changes.chunk_by_mut(|a, b| a["type"] == "remove" && b["type"] == "remove") {
            run.sort_by_key(|change| change["id"].as_u64());
        }
    }
    let model = fixture.get_mut("model")?;
    let nodes: BTreeMap<u64, Value> = (model.get("nodes")?.as_object()?.iter())
        .map(|(raw, words)| Some((*ids.get(&raw.parse::<u64>().ok()?)?, words.clone())))
        .collect::<Option<_>>()?;
    model["nodes"] = json!(nodes);
    Some(fixture)
}

/// What the model holds, keyed by id, for the web applier to end on.
fn record_model(model: &Model) -> Value {
    let nodes: BTreeMap<_, _> = (model.nodes.iter())
        .map(|(id, node)| (id.0, words(node)))
        .collect();
    let textures: BTreeMap<_, _> = (model.textures.iter())
        .map(|(id, texture)| {
            let texture = match texture {
                Texture::Key(key, filter) => json!({ "key": key, "filter": filter }),
                Texture::Pixels {
                    width,
                    height,
                    filter,
                    hash,
                } => json!({
                    "width": width,
                    "height": height,
                    "filter": filter,
                    "hash": format!("{hash:016x}"),
                }),
            };
            (id.0, texture)
        })
        .collect();
    json!({
        "nodes": nodes,
        "textures": textures,
        "view": model.view,
        "globals": model.globals,
    })
}

/// JSON with a line per change and per node, so a regenerated fixture diffs
/// readably: arrays of scalars and short values stay on one line.
fn print_json(value: &Value, indent: usize, out: &mut String) {
    let compact = value.to_string();
    let scalars = |items: &[Value]| !items.iter().any(|v| v.is_array() || v.is_object());
    let inline = match value {
        Value::Array(items) => scalars(items) || compact.len() <= 100,
        Value::Object(_) => compact.len() <= 100,
        _ => true,
    };
    if inline {
        out.push_str(&compact);
        return;
    }
    let pad = "  ".repeat(indent + 1);
    let (open, close, entries): (_, _, Vec<(Option<&String>, &Value)>) = match value {
        Value::Array(items) => ('[', ']', items.iter().map(|v| (None, v)).collect()),
        Value::Object(map) => ('{', '}', map.iter().map(|(k, v)| (Some(k), v)).collect()),
        _ => unreachable!(),
    };
    out.push(open);
    for (i, (key, value)) in entries.into_iter().enumerate() {
        out.push_str(if i == 0 { "\n" } else { ",\n" });
        out.push_str(&pad);
        if let Some(key) = key {
            out.push_str(&Value::from(key.as_str()).to_string());
            out.push_str(": ");
        }
        print_json(value, indent + 1, out);
    }
    out.push('\n');
    out.push_str(&"  ".repeat(indent));
    out.push(close);
}

/// Equal but for a few ulps in a float, which libm leaves to the platform.
fn close(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| close(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len() && (a.iter()).all(|(key, a)| b.get(key).is_some_and(|b| close(a, b)))
        }
        (Value::Number(a), Value::Number(b)) => match (a.as_u64(), b.as_u64()) {
            // A node word: past ids, flags and bytes, an f32 by its bits.
            (Some(a), Some(b)) => a == b || (a.min(b) >= 1 << 23 && a.abs_diff(b) <= 4),
            _ => {
                let (a, b) = (a.as_f64().unwrap(), b.as_f64().unwrap());
                (a - b).abs() <= 1e-6 * a.abs().max(1.0)
            }
        },
        _ => a == b,
    }
}

fn made_image(width: u32, height: u32, rgba8: Vec<u8>) -> Image {
    Image::new(
        wgpu_types::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        wgpu_types::TextureDimension::D2,
        rgba8,
        wgpu_types::TextureFormat::Rgba8UnormSrgb,
        bevy::asset::RenderAssetUsages::default(),
    )
}

/// The fixture the web applier replays: a backend attaching to a small
/// editor board, then made textures, a pan, a unit painted and erased, and a
/// texture remade and another dropped, frame by frame, ending on what this
/// model holds.
///
/// Fails when stale; `AWBRN_UPDATE_FIXTURES=1` rewrites it.
#[test]
fn the_web_applier_fixture_is_up_to_date() {
    let mut app = scene_app();
    let map = AwbwMap::new(Dimensions::new(4, 3), AwbwTerrain::Plain);
    ask(&mut app, RequestedBoard::Editor(map));
    load(&mut app);

    // A backend attaching late is sent the whole scene.
    app.world_mut()
        .resource_mut::<DrawList>()
        .request_snapshot();
    app.init_resource::<Recording>();
    frames(&mut app, 1);

    // Partial alpha, for the applier's premultiply to have work.
    let lasting = made_image(
        2,
        2,
        vec![
            255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 255, 255, 255, 64,
        ],
    );
    let fleeting = made_image(1, 1, vec![10, 20, 30, 255]);
    let mut images = app.world_mut().resource_mut::<Assets<Image>>();
    let (lasting, fleeting) = (images.add(lasting), images.add(fleeting));
    let stretched = Sprite {
        image: lasting.clone(),
        custom_size: Some(Vec2::new(8.0, 4.0)),
        flip_x: true,
        ..default()
    };
    app.world_mut()
        .spawn((stretched, Transform::from_xyz(-4.0, 2.0, 50.0)));
    let own_size = app
        .world_mut()
        .spawn((
            Sprite::from_image(fleeting.clone()),
            Transform::from_xyz(6.0, -3.0, 51.0),
        ))
        .id();
    hover(&mut app, Some(Pos::new(1, 1)));
    let infantry = Brush::Unit {
        unit: awbrn_types::Unit::Infantry,
        faction: FactionCode::new(PlayerFaction::OrangeStar),
        hp: VisualHp::new(10),
    };
    edit(&mut app, [EditorCommand::SetBrush { brush: infantry }]);
    edit(
        &mut app,
        [EditorCommand::Paint {
            position: Tile::new(1, 1),
        }],
    );
    app.world_mut().write_message(CameraCommand::CenterOn {
        tile: Pos::new(3, 2),
        ease: false,
    });
    app.update();

    // One texture remade under its id, the other gone.
    let mut images = app.world_mut().resource_mut::<Assets<Image>>();
    images.get_mut(&lasting).unwrap().data.as_mut().unwrap()[0] = 128;
    images.remove(&fleeting);
    frames(&mut app, 1);
    app.world_mut().despawn(own_size);
    edit(
        &mut app,
        [
            EditorCommand::SetBrush {
                brush: Brush::EraseUnit,
            },
            EditorCommand::Paint {
                position: Tile::new(1, 1),
            },
        ],
    );
    frames(&mut app, 1);
    check(&mut app);

    let frames = app.world_mut().remove_resource::<Recording>().unwrap().0;
    let kinds: Vec<_> = (frames.iter())
        .flat_map(|frame| frame["changes"].as_array().unwrap())
        .map(|change| change["type"].as_str().unwrap())
        .collect();
    for kind in [
        "reset",
        "textureKey",
        "texturePixels",
        "textureRemove",
        "remove",
        "view",
        "globals",
    ] {
        assert!(kinds.contains(&kind), "no {kind} change in {kinds:?}");
    }
    let fixture = canonical(&json!({
        "layout": DrawNode::layout(),
        "frames": frames,
        "model": record_model(app.world().resource::<Model>()),
    }))
    .expect("the fixture as recorded");
    let mut text = String::new();
    print_json(&fixture, 0, &mut text);
    text.push('\n');

    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/test/fixtures/draw_list/editor.json");
    if std::env::var_os("AWBRN_UPDATE_FIXTURES").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        return;
    }
    // Compared as JSON, so line endings and formatting do not matter.
    let current: Value = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    assert!(
        canonical(&current).is_some_and(|current| close(&current, &fixture)),
        "{} is stale: rerun with AWBRN_UPDATE_FIXTURES=1 and commit it",
        path.display()
    );
}
