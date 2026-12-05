//! The material that draws [`SharpViewFilter`]: a quad of the canvas's size
//! whose fragment shader, filter.wgsl, reads the prescaled board.

use super::{SharpViewFilter, SharpViewQuad};
use bevy::asset::{AssetEventSystems, AssetPath, embedded_asset, embedded_path};
use bevy::prelude::*;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::ShaderRef;
use bevy::sprite_render::{AlphaMode2d, Material2d, Material2dPlugin};

#[derive(Debug)]
pub(super) struct SharpViewFilterPlugin;

impl Plugin for SharpViewFilterPlugin {
    fn build(&self, app: &mut App) {
        embedded_asset!(app, "filter.wgsl");
        app.add_plugins(Material2dPlugin::<SharpViewMaterial>::default())
            .add_systems(
                PostUpdate,
                filter_material
                    .after(super::place_sharp_view)
                    .before(AssetEventSystems),
            );
    }
}

#[derive(ShaderType, Debug, Clone, Copy, Default)]
struct FilterUniform {
    offset: Vec2,
    ratio: f32,
}

#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
struct SharpViewMaterial {
    #[uniform(0)]
    filter: FilterUniform,
    #[texture(1)]
    scene: Handle<Image>,
}

impl Material2d for SharpViewMaterial {
    fn fragment_shader() -> ShaderRef {
        ShaderRef::Path(
            AssetPath::from_path_buf(embedded_path!("filter.wgsl")).with_source("embedded"),
        )
    }

    // The board is drawn opaque into its image, over the clear color.
    fn alpha_mode(&self) -> AlphaMode2d {
        AlphaMode2d::Opaque
    }
}

impl From<&SharpViewFilter> for SharpViewMaterial {
    fn from(filter: &SharpViewFilter) -> Self {
        Self {
            filter: FilterUniform {
                offset: filter.offset,
                ratio: filter.ratio,
            },
            scene: filter.image.clone(),
        }
    }
}

type FilterQuad<'a> = (
    Entity,
    &'a SharpViewFilter,
    Option<&'a MeshMaterial2d<SharpViewMaterial>>,
);

/// Gives the quad its mesh and material, and the material the filter.
fn filter_material(
    mut commands: Commands,
    quads: Query<FilterQuad, (With<SharpViewQuad>, Changed<SharpViewFilter>)>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<SharpViewMaterial>>,
) {
    for (entity, filter, material) in &quads {
        if let Some(mut material) = material.and_then(|material| materials.get_mut(&material.0)) {
            *material = filter.into();
            continue;
        }
        commands.entity(entity).insert((
            Mesh2d(meshes.add(Rectangle::new(1.0, 1.0))),
            MeshMaterial2d(materials.add(SharpViewMaterial::from(filter))),
        ));
    }
}
