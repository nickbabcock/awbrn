//! The draw list applied frame by frame to a model backend, which must show
//! what Bevy draws.

use super::*;
use awbrn_client::draw_list::{
    DrawChange, DrawFlags, DrawFrame, DrawGlobals, DrawList, DrawListPlugin, DrawNode, DrawView,
    NodeId, TextureFilter, TextureId, update_draw_list_now,
};
use awbrn_client::textures::TextureKey;
use bevy::image::ImageFilterMode;
use std::collections::HashMap;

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

pub fn add_model(app: &mut App) {
    app.add_plugins(DrawListPlugin)
        .init_resource::<Model>()
        .init_resource::<LastFrame>()
        .add_systems(Last, apply_frame);
}

fn apply_frame(world: &mut World) {
    world.resource_scope(|world, mut model: Mut<Model>| {
        let mut list = world.resource_mut::<DrawList>();
        let frame = list.drain();
        model.apply(&frame);
        let last = LastFrame {
            changes: frame.changes.to_vec(),
            changed: frame.changed.len(),
        };
        world.insert_resource(last);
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
    assert_eq!(sent.scale, 1.0 / projection.scale);
    let origin = viewport.center() + Vec2::new(-camera.x, camera.y) * sent.scale;
    assert!((Vec2::from_array(sent.origin) - origin).length() < 1e-3);
    assert_eq!(sent.scale_factor, viewport.scale_factor);
    let clear = world.resource::<ClearColor>().0.to_srgba().to_f32_array();
    assert_eq!(model.globals.map(|g| g.clear_color), Some(clear));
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
            position: Pos::new(3, 4),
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
    frames(&mut app, 2);
    let before = app.world().resource::<Model>().view;
    app.world_mut().write_message(CameraCommand::CenterOn {
        tile: Pos::new(3, 3),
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
