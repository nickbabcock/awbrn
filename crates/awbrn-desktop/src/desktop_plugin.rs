use crate::web_asset_plugin::WebMapAssetPathResolver;
use awbrn_client::sharp_view::{SharpViewCamera, SharpViewPlugin};
use awbrn_client::{
    AwbrnPlugin, BoardCamera, EventSink, MapDimensions, NewDay, PlayerRosterSnapshot,
    ProductionOptionsChanged, ReplayLoaded, TileSelected,
};
use bevy::{asset::AssetMetaCheck, prelude::*};
use std::{fs, sync::Arc};

pub struct AwbrnDesktopPlugin;

impl Plugin for AwbrnDesktopPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(
            DefaultPlugins
                .set(ImagePlugin::default_nearest())
                .set(AssetPlugin {
                    file_path: String::from("../../assets"),
                    meta_check: AssetMetaCheck::Never,
                    ..AssetPlugin::default()
                }),
        )
        .add_plugins(AwbrnPlugin::new(Arc::new(WebMapAssetPathResolver)))
        .register_required_components_with::<BoardCamera, Msaa>(|| Msaa::Off)
        .register_required_components_with::<SharpViewCamera, Msaa>(|| Msaa::Off)
        .add_plugins(SharpViewPlugin)
        .insert_resource(EventSink::<NewDay>::new(|e| {
            info!("New Day: Day {}", e.day);
        }))
        .insert_resource(EventSink::<TileSelected>::new(|e| {
            info!(
                "Tile selected at ({}, {}) - terrain: {}",
                e.x, e.y, e.terrain_type
            );
        }))
        .insert_resource(EventSink::<ProductionOptionsChanged>::new(|e| {
            info!("Production options changed: {e:?}");
        }))
        .insert_resource(EventSink::<MapDimensions>::new(|e| {
            info!("Map dimensions: {}x{}", e.width, e.height);
        }))
        .insert_resource(EventSink::<ReplayLoaded>::new(|e| {
            info!(
                "Replay loaded: game {} map {} with {} players",
                e.game_id,
                e.map_id,
                e.players.len()
            );
        }))
        .insert_resource(EventSink::<PlayerRosterSnapshot>::new(|_| {}))
        .add_systems(Update, handle_file_drop);
    }
}

fn handle_file_drop(
    mut commands: Commands,
    mut file_drop_events: MessageReader<FileDragAndDrop>,
    mut asked: Local<u32>,
) {
    for event in file_drop_events.read() {
        let FileDragAndDrop::DroppedFile { path_buf, .. } = event else {
            continue;
        };

        let data = match fs::read(path_buf) {
            Ok(data) => data,
            Err(e) => {
                error!("Failed to read file: {:?}", e);
                continue;
            }
        };

        match awbrn_client::RequestedBoard::replay(&data) {
            Ok(board) => {
                // Each file dropped is a board asked for after the last.
                *asked += 1;
                let generation = *asked;
                commands.queue(move |world: &mut World| {
                    awbrn_client::request_board(world, board, generation);
                });
            }
            Err(error) => error!("Failed to load replay: {error}"),
        }
    }
}
