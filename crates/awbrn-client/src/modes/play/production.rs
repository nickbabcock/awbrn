use super::screen_anchor;
use crate::features::event_bus::{
    EventSink, ProductionOption, ProductionOptionsChanged, ProductionSite,
};
use crate::features::input::BoardProjection;
use awbrn_map::Pos;
use awbrn_types::UnitExt;
use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

/// Every property this player could still build from, in reading order.
///
/// Walked once per observation rather than once per question: the answer only
/// changes when the board does, and both the unit cycle and the highlight ask
/// it. A site offering nothing the player can pay for is left out — what it can
/// build is not a thing they can do this turn.
#[derive(Resource, Debug, Clone, Default, PartialEq, Eq)]
pub struct BuildableSites {
    pub tiles: Vec<Pos>,
}

#[derive(SystemParam)]
pub(crate) struct BuildableSitesParams<'w> {
    observations: Option<Res<'w, awbrn_bevy::replay::RecipientObservations>>,
    viewpoint: Option<Res<'w, awbrn_bevy::replay::ReplayViewpoint>>,
    sites: ResMut<'w, BuildableSites>,
}

/// Ask the rules which of this player's properties can still build.
///
/// Everything that disqualifies a site — a tile that is not theirs, an occupied
/// one, the unit limit, the wrong phase — the reducer already refuses, so this
/// asks it rather than restating it. One session answers for the whole board.
pub(crate) fn refresh_buildable_sites(mut params: BuildableSitesParams<'_>) {
    let observations_changed = params
        .observations
        .as_ref()
        .is_some_and(DetectChanges::is_changed);
    let viewpoint_changed = params
        .viewpoint
        .as_ref()
        .is_some_and(DetectChanges::is_changed);
    if !observations_changed && !viewpoint_changed {
        return;
    }

    let tiles = scan_buildable_sites(params.observations.as_deref(), params.viewpoint.as_deref());
    // Written through the comparison so an observation that changed something
    // else does not respawn the highlight.
    if params.sites.tiles != tiles {
        params.sites.tiles = tiles;
    }
}

fn scan_buildable_sites(
    observations: Option<&awbrn_bevy::replay::RecipientObservations>,
    viewpoint: Option<&awbrn_bevy::replay::ReplayViewpoint>,
) -> Vec<Pos> {
    let (Some(observations), Some(viewpoint)) = (observations, viewpoint) else {
        return Vec::new();
    };
    let awbrn_bevy::replay::ReplayViewpoint::Player(player) = viewpoint else {
        return Vec::new();
    };
    let Some(observation) = observations.for_player(player) else {
        return Vec::new();
    };
    // The same gate the build order itself opens behind. Asking after every
    // property out of turn would be work with one answer.
    if observation.turn.active_player != *player
        || observation.turn.phase != awvm::semantic::Phase::UnitAction
    {
        return Vec::new();
    }
    let Ok(session) = awvm::session::Session::from_observation(observation) else {
        return Vec::new();
    };

    let dimensions = session.state().board.dimensions();
    let legal = session.legal();
    let mut rows = Vec::new();
    // The board walks row by row, so the sites come out in reading order.
    let mut sites = Vec::new();
    for position in dimensions.positions() {
        let Some(tile) = observation.board.get(position) else {
            continue;
        };
        if !tile.owner.is_owned_by(player) {
            continue;
        }
        let Some(cell) = dimensions.cell_index(position) else {
            continue;
        };
        rows.clear();
        legal.production_options(cell, &mut rows);
        if rows.iter().any(|row| row.affordable) {
            sites.push(position);
        }
    }
    sites
}

pub(super) fn close_production_options(sink: Option<&EventSink<ProductionOptionsChanged>>) {
    if let Some(sink) = sink {
        sink.emit(ProductionOptionsChanged {
            site: None,
            options: Vec::new(),
            anchor: None,
        });
    }
}

pub(super) fn emit_production_options(
    position: Pos,
    projection: &BoardProjection<'_>,
    observations: Option<&awbrn_bevy::replay::RecipientObservations>,
    viewpoint: Option<&awbrn_bevy::replay::ReplayViewpoint>,
    sink: Option<&EventSink<ProductionOptionsChanged>>,
) {
    let Some(sink) = sink else {
        return;
    };
    let (Some(observations), Some(viewpoint)) = (observations, viewpoint) else {
        close_production_options(Some(sink));
        return;
    };
    let awbrn_bevy::replay::ReplayViewpoint::Player(player) = viewpoint else {
        close_production_options(Some(sink));
        return;
    };
    let Some(observation) = observations.for_player(player) else {
        close_production_options(Some(sink));
        return;
    };
    let Some(tile) = observation.board.get(position) else {
        close_production_options(Some(sink));
        return;
    };
    let is_selectable_site = observation.turn.active_player == *player
        && observation.turn.phase == awvm::semantic::Phase::UnitAction
        && tile.owner.is_owned_by(player);
    if !is_selectable_site {
        close_production_options(Some(sink));
        return;
    }

    let Ok(session) = awvm::session::Session::from_observation(observation) else {
        close_production_options(Some(sink));
        return;
    };
    let Some(cell) = session.state().board.dimensions().cell_index(position) else {
        close_production_options(Some(sink));
        return;
    };
    let mut rows = Vec::new();
    session.legal().production_options(cell, &mut rows);
    let mut options: Vec<_> = rows
        .iter()
        .map(|option| ProductionOption {
            unit: option.kind,
            name: option.kind.name().to_string(),
            cost: option.cost as u32,
            affordable: option.affordable,
            lab_locked: false,
        })
        .collect();
    // The reducer lists only what can be built. For a player who owns no Lab,
    // asking it again with the Lab rule lifted finds what a Lab of their own
    // would add, priced and sited by the same rules.
    let lab_units = &observation.settings.lab_units;
    let owns_lab = observation
        .board
        .tiles()
        .any(|tile| tile.terrain == awvm::ruleset::Terrain::Lab && tile.owner.is_owned_by(player));
    if !lab_units.is_empty() && !owns_lab {
        let mut unlocked = observation.clone();
        unlocked.settings.lab_units.clear();
        if let Ok(session) = awvm::session::Session::from_observation(&unlocked) {
            let mut all = Vec::new();
            session.legal().production_options(cell, &mut all);
            options.extend(
                all.into_iter()
                    .filter(|option| lab_units.contains(&option.kind))
                    .map(|option| ProductionOption {
                        unit: option.kind,
                        name: option.kind.name().to_string(),
                        cost: option.cost as u32,
                        affordable: option.affordable,
                        lab_locked: true,
                    }),
            );
        }
    }
    if options.is_empty() {
        close_production_options(Some(sink));
        return;
    }
    sink.emit(ProductionOptionsChanged {
        site: Some(ProductionSite {
            x: position.x,
            y: position.y,
            facility: tile.terrain,
        }),
        options,
        anchor: screen_anchor(projection, position),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modes::play::test_support::*;
    use awvm::semantic::{AwbwVisibility, PlayerId, State, observe};
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    #[test]
    fn clicking_hachi_scop_city_emits_observed_options() {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/commander/hachi-scop.json"),
        )
        .unwrap();
        let mut fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let state = &mut fixture["initial_state"];
        state["board"]["tiles"][0][0]["owner"] = serde_json::json!("0");
        state["players"][0]["id"] = serde_json::json!("0");
        state["turn"]["active_player"] = serde_json::json!("0");
        state["turn"]["order"][0] = serde_json::json!("0");
        let state: State = serde_json::from_value(state.clone()).unwrap();
        let recipient = state.players[0].id().clone();
        let observation = observe(&AwbwVisibility, &state, &recipient).unwrap();

        let mut app = play_test_app();
        app.world_mut().remove_resource::<TestObservationSync>();
        set_plain_map(&mut app, 1, 1);
        let mut observations = awbrn_bevy::replay::RecipientObservations::default();
        observations.set(vec![observation]);
        app.world_mut().insert_resource(observations);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<ProductionOptionsChanged>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        click_tile(&mut app, Pos::new(0, 0));

        let received = received.lock().unwrap();
        let event = received.last().expect("production event");
        assert_eq!(
            event.site.as_ref().unwrap().facility,
            awvm::ruleset::Terrain::City
        );
        assert!(
            event.options.iter().any(
                |option| option.unit == awvm::ruleset::UnitKind::Infantry && option.cost == 500
            )
        );
    }

    /// The build list at a base beside a Lab, under a match that bans Recon
    /// and makes Infantry and Mech Lab units, for a player who alone bans Mech.
    fn base_options_with_lab_owner(lab_owner: serde_json::Value) -> Vec<ProductionOption> {
        let fixture = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../spec/fixtures/production/lab-unit-owned-lab.json"),
        )
        .unwrap();
        let mut fixture: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        let state = &mut fixture["initial_state"];
        state["board"]["tiles"][0][0]["owner"] = serde_json::json!("0");
        state["board"]["tiles"][0][1]["owner"] = lab_owner;
        state["players"][0]["id"] = serde_json::json!("0");
        state["turn"]["active_player"] = serde_json::json!("0");
        state["turn"]["order"][0] = serde_json::json!("0");
        state["settings"]["unit_bans"] = serde_json::json!(["recon"]);
        state["settings"]["player_unit_bans"] = serde_json::json!({ "0": ["mech"] });
        state["settings"]["lab_units"] = serde_json::json!(["infantry", "mech"]);
        let state: State = serde_json::from_value(state.clone()).unwrap();
        let recipient = state.players[0].id().clone();
        let observation = observe(&AwbwVisibility, &state, &recipient).unwrap();

        let mut app = play_test_app();
        app.world_mut().remove_resource::<TestObservationSync>();
        set_plain_map(&mut app, 2, 1);
        let mut observations = awbrn_bevy::replay::RecipientObservations::default();
        observations.set(vec![observation]);
        app.world_mut().insert_resource(observations);
        app.world_mut()
            .insert_resource(awbrn_bevy::replay::ReplayViewpoint::Player(PlayerId::from(
                "0",
            )));
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_by_sink = std::sync::Arc::clone(&received);
        app.world_mut()
            .insert_resource(EventSink::<ProductionOptionsChanged>::new(move |event| {
                received_by_sink.lock().unwrap().push(event);
            }));

        click_tile(&mut app, Pos::new(0, 0));

        let received = received.lock().unwrap();
        received.last().expect("production event").options.clone()
    }

    fn option_for(options: &[ProductionOption], unit: awvm::ruleset::UnitKind) -> Option<bool> {
        options
            .iter()
            .find(|option| option.unit == unit)
            .map(|option| option.lab_locked)
    }

    #[test]
    fn build_list_locks_lab_units_until_the_player_owns_a_lab() {
        use awvm::ruleset::UnitKind::{Infantry, Mech, Recon};

        let without_lab = base_options_with_lab_owner(serde_json::Value::Null);
        assert_eq!(option_for(&without_lab, Infantry), Some(true));
        assert_eq!(option_for(&without_lab, Recon), None);
        assert_eq!(option_for(&without_lab, Mech), None);

        let with_lab = base_options_with_lab_owner(serde_json::json!("0"));
        assert_eq!(option_for(&with_lab, Infantry), Some(false));
        assert_eq!(option_for(&with_lab, Recon), None);
        assert_eq!(option_for(&with_lab, Mech), None);
    }
}
