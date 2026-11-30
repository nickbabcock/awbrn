pub mod animation;
pub(crate) mod course_arrow;
pub mod fog_overlay;
pub mod map;
pub(crate) mod outline;
pub mod units;

use bevy::prelude::*;

pub use units::{OverlayKind, OverlayVisual, UnitOverlayRegistry};

#[derive(Debug)]
pub struct RenderPlugin;

impl Plugin for RenderPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((
            units::UnitRenderingPlugin,
            map::MapVisualsPlugin,
            animation::AnimationPlugin,
            fog_overlay::FogOverlayPlugin,
        ));
    }
}
