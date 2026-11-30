//! Scene sprites, quads and visibility as Bevy sprites and visibility.

use crate::atlases::AtlasImages;
use awbrn_client::scene::{Rgba, SceneQuad, SceneSprite, SceneVisibility};
use bevy::prelude::*;
use bevy::sprite::Anchor;

pub(super) fn color(c: Rgba) -> Color {
    Color::srgba(c.r, c.g, c.b, c.a)
}

pub(super) fn sync_sprites(
    mut commands: Commands,
    sprites: Query<(Entity, &SceneSprite), Changed<SceneSprite>>,
    atlases: AtlasImages,
) {
    for (entity, sprite) in &sprites {
        let Some((image, layout)) = atlases.get(sprite.atlas) else {
            warn!("{entity} draws from {:?}, which has no image", sprite.atlas);
            continue;
        };
        commands.entity(entity).try_insert((
            Sprite {
                image: image.clone(),
                texture_atlas: layout.map(|layout| TextureAtlas {
                    layout: layout.clone(),
                    index: sprite.frame,
                }),
                color: color(sprite.tint),
                flip_x: sprite.flip_x,
                custom_size: sprite.custom_size,
                rect: sprite.rect,
                ..default()
            },
            Anchor(sprite.anchor),
        ));
    }
}

pub(super) fn sync_quads(
    mut commands: Commands,
    quads: Query<(Entity, &SceneQuad), Changed<SceneQuad>>,
) {
    for (entity, quad) in &quads {
        commands.entity(entity).try_insert((
            Sprite::from_color(color(quad.color), quad.size),
            Anchor::default(),
        ));
    }
}

pub(super) fn sync_visibility(
    mut commands: Commands,
    entities: Query<(Entity, &SceneVisibility), Changed<SceneVisibility>>,
) {
    for (entity, visibility) in &entities {
        commands.entity(entity).try_insert(match visibility {
            SceneVisibility::Inherited => Visibility::Inherited,
            SceneVisibility::Visible => Visibility::Visible,
            SceneVisibility::Hidden => Visibility::Hidden,
        });
    }
}

/// An entity that lost its scene sprite or quad, and has neither now, loses
/// its Bevy sprite. One that lost its visibility becomes a visible root:
/// removing Bevy's would leave its children's visibility stale.
pub(super) fn remove_sprites(
    mut commands: Commands,
    mut sprites: RemovedComponents<SceneSprite>,
    mut quads: RemovedComponents<SceneQuad>,
    mut visibility: RemovedComponents<SceneVisibility>,
    remaining: Query<(Has<SceneSprite>, Has<SceneQuad>, Has<SceneVisibility>)>,
) {
    for entity in sprites.read().chain(quads.read()) {
        if let Ok((false, false, _)) = remaining.get(entity) {
            commands.entity(entity).try_remove::<(Sprite, Anchor)>();
        }
    }
    for entity in visibility.read() {
        if let Ok((_, _, false)) = remaining.get(entity) {
            commands.entity(entity).try_insert(Visibility::Visible);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::atlases::UnitAtlasResource;
    use crate::scene_test_app;
    use awbrn_client::scene::extract::{SceneExtract, SceneExtractPlugin, layout};
    use awbrn_client::scene::{SceneAtlas, SceneFilter, SceneTexture, SceneTextures};

    #[test]
    fn converts_to_the_same_bevy_color() {
        let rgba = Rgba::new(0.18, 0.82, 0.9, 0.28);
        assert_eq!(color(rgba), Color::srgba(0.18, 0.82, 0.9, 0.28));
        assert_eq!(
            color(Rgba::rgb_u8(0x0a, 0x11, 0x28)),
            Color::srgb_u8(0x0a, 0x11, 0x28)
        );
        assert_eq!(
            color(Rgba::WHITE.with_alpha(0.5)),
            Color::srgba(1.0, 1.0, 1.0, 0.5)
        );
    }

    #[test]
    fn converts_to_the_same_texels() {
        for rgba in [
            Rgba::new(0.18, 0.82, 0.9, 0.28),
            Rgba::new(-0.5, 1.5, 0.5, 0.998),
            Rgba::rgb_u8(0x0a, 0x11, 0x28).with_alpha(1.0 - 0.1f32.powf(2.2)),
        ] {
            assert_eq!(
                rgba.to_rgba8(),
                color(rgba).to_srgba().to_u8_array(),
                "{rgba:?}"
            );
        }
    }

    #[test]
    fn a_scene_sprite_becomes_an_atlas_sprite() {
        let mut app = scene_test_app();
        let entity = app
            .world_mut()
            .spawn(SceneSprite {
                tint: Rgba::new(0.5, 0.25, 1.0, 0.75),
                flip_x: true,
                anchor: Vec2::new(-0.25, 0.0),
                custom_size: Some(Vec2::splat(10.0)),
                rect: Some(Rect::new(0.0, 1.0, 2.0, 2.0)),
                ..SceneSprite::new(SceneAtlas::Unit, 3)
            })
            .id();
        app.update();

        let atlas = app.world().resource::<UnitAtlasResource>();
        let (texture, layout) = (atlas.texture.clone(), atlas.layout.clone());
        let entity = app.world().entity(entity);
        let sprite = entity.get::<Sprite>().unwrap();
        assert_eq!(sprite.image, texture);
        assert_eq!(
            sprite.texture_atlas,
            Some(TextureAtlas { layout, index: 3 })
        );
        assert_eq!(sprite.color, Color::srgba(0.5, 0.25, 1.0, 0.75));
        assert!(sprite.flip_x);
        assert_eq!(sprite.custom_size, Some(Vec2::splat(10.0)));
        assert_eq!(sprite.rect, Some(Rect::new(0.0, 1.0, 2.0, 2.0)));
        assert_eq!(entity.get::<Anchor>(), Some(&Anchor(Vec2::new(-0.25, 0.0))));
        assert_eq!(entity.get::<Visibility>(), Some(&Visibility::Inherited));
    }

    #[test]
    fn only_a_changed_scene_sprite_is_written() {
        let mut app = scene_test_app();
        let entity = app
            .world_mut()
            .spawn(SceneSprite::new(SceneAtlas::Ui, 0))
            .id();
        app.update();
        app.world_mut().get_mut::<Sprite>(entity).unwrap().flip_x = true;
        app.update();
        assert!(app.world().get::<Sprite>(entity).unwrap().flip_x);

        app.world_mut()
            .get_mut::<SceneSprite>(entity)
            .unwrap()
            .frame = 2;
        app.update();
        let sprite = app.world().get::<Sprite>(entity).unwrap();
        assert_eq!(sprite.texture_atlas.as_ref().unwrap().index, 2);
        assert!(!sprite.flip_x);
    }

    #[test]
    fn a_scene_texture_becomes_an_image() {
        let mut app = scene_test_app();
        let id = app
            .world_mut()
            .resource_mut::<SceneTextures>()
            .add(SceneTexture {
                size: UVec2::new(2, 1),
                rgba8: vec![1, 2, 3, 4, 5, 6, 7, 8],
                filter: SceneFilter::Linear,
            });
        let entity = app
            .world_mut()
            .spawn(SceneSprite {
                custom_size: Some(Vec2::splat(16.0)),
                ..SceneSprite::new(SceneAtlas::Texture(id), 0)
            })
            .id();
        app.update();

        let sprite = app.world().get::<Sprite>(entity).unwrap();
        assert_eq!(sprite.texture_atlas, None);
        assert_eq!(sprite.custom_size, Some(Vec2::splat(16.0)));
        let image = app
            .world()
            .resource::<Assets<Image>>()
            .get(&sprite.image)
            .unwrap();
        assert_eq!(image.size(), UVec2::new(2, 1));
        assert_eq!(image.data.as_deref(), Some(&[1, 2, 3, 4, 5, 6, 7, 8][..]));
        assert_eq!(
            image.texture_descriptor.format,
            bevy::render::render_resource::TextureFormat::Rgba8UnormSrgb
        );
        assert!(matches!(
            &image.sampler,
            bevy::image::ImageSampler::Descriptor(d)
                if d.mag_filter == bevy::image::ImageFilterMode::Linear
        ));
    }

    #[test]
    fn a_scene_quad_becomes_a_plain_sprite() {
        let mut app = scene_test_app();
        let entity = app
            .world_mut()
            .spawn(SceneQuad {
                size: Vec2::new(16.0, 2.0),
                color: Rgba::new(0.1, 0.2, 0.3, 0.4),
            })
            .id();
        app.update();

        let sprite = app.world().get::<Sprite>(entity).unwrap();
        assert_eq!(sprite.image, Handle::default());
        assert_eq!(sprite.texture_atlas, None);
        assert_eq!(sprite.custom_size, Some(Vec2::new(16.0, 2.0)));
        assert_eq!(sprite.color, Color::srgba(0.1, 0.2, 0.3, 0.4));
    }

    #[test]
    fn scene_visibility_becomes_bevy_visibility() {
        let mut app = scene_test_app();
        let entity = app.world_mut().spawn(SceneVisibility::Hidden).id();
        app.update();
        assert_eq!(
            app.world().get::<Visibility>(entity),
            Some(&Visibility::Hidden)
        );

        *app.world_mut().get_mut::<SceneVisibility>(entity).unwrap() = SceneVisibility::Visible;
        app.update();
        assert_eq!(
            app.world().get::<Visibility>(entity),
            Some(&Visibility::Visible)
        );

        *app.world_mut().get_mut::<SceneVisibility>(entity).unwrap() = SceneVisibility::Inherited;
        app.update();
        app.world_mut()
            .entity_mut(entity)
            .remove::<SceneVisibility>();
        app.update();
        assert_eq!(
            app.world().get::<Visibility>(entity),
            Some(&Visibility::Visible)
        );
    }

    /// The editor hides a tile under a landing on the frame its sprite first
    /// appears, and the sprite must not bring it back.
    #[test]
    fn a_sprite_hidden_on_its_first_frame_stays_hidden() {
        let mut app = scene_test_app();
        let entity = app
            .world_mut()
            .spawn((
                SceneSprite::new(SceneAtlas::Terrain, 1),
                SceneVisibility::Hidden,
            ))
            .id();
        app.update();
        let entity = app.world().entity(entity);
        assert!(entity.contains::<Sprite>());
        assert_eq!(entity.get::<Visibility>(), Some(&Visibility::Hidden));
    }

    #[test]
    fn a_parent_that_loses_its_visibility_shows_its_children() {
        let mut app = scene_test_app();
        app.add_plugins(bevy::camera::visibility::VisibilityPlugin)
            .init_resource::<Assets<bevy::mesh::skinning::SkinnedMeshInverseBindposes>>();
        let parent = app.world_mut().spawn(SceneVisibility::Hidden).id();
        let child = app
            .world_mut()
            .spawn((SceneVisibility::Inherited, ChildOf(parent)))
            .id();
        app.update();
        assert!(!app.world().get::<InheritedVisibility>(child).unwrap().get());

        app.world_mut()
            .entity_mut(parent)
            .remove::<SceneVisibility>();
        app.update();
        assert!(app.world().get::<InheritedVisibility>(child).unwrap().get());
    }

    #[test]
    fn removing_the_scene_sprite_removes_the_sprite() {
        let mut app = scene_test_app();
        let entity = app
            .world_mut()
            .spawn(SceneSprite::new(SceneAtlas::Terrain, 1))
            .id();
        let despawned = app
            .world_mut()
            .spawn(SceneSprite::new(SceneAtlas::Terrain, 1))
            .id();
        app.update();

        app.world_mut().entity_mut(entity).remove::<SceneSprite>();
        app.world_mut().despawn(despawned);
        app.update();
        let entity = app.world().entity(entity);
        assert!(!entity.contains::<Sprite>());
        assert!(!entity.contains::<Anchor>());
    }

    #[test]
    fn a_quad_replaces_a_sprite() {
        let mut app = scene_test_app();
        let entity = app
            .world_mut()
            .spawn(SceneSprite::new(SceneAtlas::Ui, 1))
            .id();
        app.update();

        app.world_mut().entity_mut(entity).insert(SceneQuad {
            size: Vec2::ONE,
            color: Rgba::WHITE,
        });
        app.update();
        let entity = app.world().entity(entity);
        assert!(!entity.contains::<SceneSprite>());
        let sprite = entity.get::<Sprite>().unwrap();
        assert_eq!(sprite.custom_size, Some(Vec2::ONE));
        assert_eq!(sprite.texture_atlas, None);
    }

    /// Drains, and checks the extracted visibility against Bevy's.
    fn shown(app: &mut App, entity: Entity) -> bool {
        app.update();
        app.world_mut().resource_mut::<SceneExtract>().drain();
        let extract = app.world().resource::<SceneExtract>();
        let id = extract.id(entity).unwrap() as usize;
        let extracted = extract.nodes()[id * layout::STRIDE + layout::VISIBLE] == 1.0;
        let bevy = app.world().get::<InheritedVisibility>(entity).unwrap();
        assert_eq!(extracted, bevy.get(), "extracted and Bevy visibility");
        extracted
    }

    #[test]
    fn extracted_visibility_is_resolved_as_bevy_resolves_it() {
        let mut app = scene_test_app();
        app.add_plugins((
            TransformPlugin,
            bevy::camera::visibility::VisibilityPlugin,
            SceneExtractPlugin,
        ))
        .init_resource::<Assets<bevy::mesh::skinning::SkinnedMeshInverseBindposes>>();
        let sprite = || SceneSprite::new(SceneAtlas::Unit, 0);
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
