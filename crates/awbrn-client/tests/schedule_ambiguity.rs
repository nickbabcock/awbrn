//! Systems that touch the same data and have no order between them run in
//! whichever order the schedule happens to sort them, which an unrelated edge
//! elsewhere can flip. None of the client's systems are left so: each pair
//! is ordered by the frame's phases, by an edge within a phase, or declared
//! ambiguous beside the systems, as the modes that never share a frame are.
//!
//! The pairs are Bevy's own ambiguity detection: the conflicts it finds as it
//! builds each schedule, between systems with no path between them, with one
//! of the client's in it, piped ones included. Pairs between Bevy's own
//! systems are left to Bevy. Pairs are named by system, so the tests build
//! Bevy with its debug feature.
//!
//! The client is built as the web page builds it, with each texture source:
//! the draw list's build, and the renderer's with its sharp view. The
//! renderer itself is left out, as it needs a GPU: Bevy's `RenderPlugin`,
//! the sharp view's filter material that comes with it, and the render
//! world's schedules are not checked. Nor are conflicts that pass through
//! commands, which Bevy does not count as access; the scene baselines,
//! which also run with the schedules shuffled, catch those.

use std::collections::BTreeSet;
use std::sync::Arc;

use awbrn_client::textures::TextureSource;
use awbrn_client::{AwbrnPlugin, MapAssetPathResolver};
use bevy::ecs::schedule::SystemKey;
use bevy::platform::collections::HashMap;
use bevy::prelude::*;

struct FixtureMaps;

impl MapAssetPathResolver for FixtureMaps {
    fn resolve_path(&self, map_id: u32) -> String {
        format!("maps/{map_id}.json")
    }
}

/// How the web page draws the board.
#[derive(Clone, Copy, Debug)]
enum Backend {
    /// It drains the draw list, from blank sheets.
    DrawList,
    /// Bevy's renderer draws it, from the sheets on the asset server, and
    /// through the sharp view at a fractional fit.
    Renderer,
}

/// The client as the web page runs it with `backend`, on the plugins the
/// scene baselines build in place of `DefaultPlugins`.
fn client_app(backend: Backend) -> App {
    let mut app = App::new();
    app.add_plugins((
        MinimalPlugins,
        AssetPlugin::default(),
        bevy::image::ImagePlugin::default(),
        bevy::image::TextureAtlasPlugin,
        bevy::state::app::StatesPlugin,
        bevy::input::InputPlugin,
        bevy::window::WindowPlugin {
            primary_window: None,
            exit_condition: bevy::window::ExitCondition::DontExit,
            ..default()
        },
        TransformPlugin,
        bevy::camera::visibility::VisibilityPlugin,
        bevy::mesh::MeshPlugin,
    ));
    let client = AwbrnPlugin::new(Arc::new(FixtureMaps));
    match backend {
        Backend::DrawList => app.add_plugins((
            client.with_texture_source(TextureSource::Placeholder),
            awbrn_client::draw_list::DrawListPlugin,
        )),
        Backend::Renderer => app.add_plugins((
            awbrn_client::sharp_view::SharpViewPlugin,
            client.with_texture_source(TextureSource::AssetServer),
        )),
    };
    app.finish();
    app.cleanup();
    app
}

/// Whether a system is the client's: one of ours, or a pipe with one of ours
/// in it. Bevy's own systems that are generic over our types, such as each
/// state's transitions, are Bevy's.
fn is_ours(name: &str) -> bool {
    let mut depth = 0usize;
    let outside_generics: String = name
        .chars()
        .filter(|&c| {
            match c {
                '<' => depth += 1,
                '>' => depth = depth.saturating_sub(1),
                _ => return depth == 0,
            }
            false
        })
        .collect();
    outside_generics.contains("awbrn_")
}

/// Every unordered pair of conflicting systems with one of ours in it, as
/// `Schedule | one system | the other | what they conflict on`, with
/// `awbrn_client::` left off.
fn ambiguous_pairs(app: &mut App, pairs: &mut BTreeSet<String>) {
    let world = app.world_mut();
    let labels: Vec<_> = world
        .resource::<Schedules>()
        .iter()
        .map(|(_, schedule)| schedule.label())
        .collect();
    for label in labels {
        let mut schedule = world.resource_mut::<Schedules>().remove(label).unwrap();
        schedule
            .initialize(world)
            .unwrap_or_else(|error| panic!("{label:?}: {error}"));
        // A built schedule holds its systems, not its graph.
        let names: HashMap<SystemKey, String> = schedule
            .systems()
            .unwrap()
            .map(|(key, system)| (key, system.name().to_string()))
            .collect();
        for (a, b, conflicts) in schedule.graph().conflicting_systems().iter() {
            let (a, b) = (&names[a], &names[b]);
            if !is_ours(a) && !is_ours(b) {
                continue;
            }
            let (a, b) = if a <= b { (a, b) } else { (b, a) };
            let on: Vec<String> = conflicts
                .iter()
                .map(|&id| {
                    let name = world.components().get_name(id).unwrap();
                    name.shortname().to_string()
                })
                .collect();
            let on = if on.is_empty() {
                String::from("the whole world")
            } else {
                on.join(", ")
            };
            let pair = format!("{label:?} | {a} | {b} | on {on}");
            pairs.insert(pair.replace("awbrn_client::", ""));
        }
        world.add_schedule(schedule);
    }
}

#[test]
fn every_conflict_is_ordered() {
    let mut found = BTreeSet::new();
    for backend in [Backend::DrawList, Backend::Renderer] {
        ambiguous_pairs(&mut client_app(backend), &mut found);
    }
    let pairs: Vec<&str> = found.iter().map(String::as_str).collect();
    assert!(
        pairs.is_empty(),
        "These systems conflict and have no order between them, so the schedule \
         may run them either way. Put them in the frame's phases, order them \
         within one, or, where they can never run in the same frame, say so \
         beside them with `ambiguous_with`:\n{}\n",
        pairs.join("\n")
    );
}
