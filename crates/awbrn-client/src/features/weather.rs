pub use awbrn_bevy::world::CurrentWeather;

use awbrn_types::Weather;
use bevy::prelude::*;

pub(crate) fn handle_weather_toggle(
    keyboard_input: Res<ButtonInput<KeyCode>>,
    mut current_weather: ResMut<CurrentWeather>,
) {
    if keyboard_input.just_pressed(KeyCode::Space) {
        let new_weather = match current_weather.weather() {
            Weather::Clear => Weather::Snow,
            Weather::Snow => Weather::Rain,
            Weather::Rain => Weather::Clear,
        };

        current_weather.set(new_weather);
        info!("Weather changed to: {:?}", current_weather.weather());
    }
}

#[derive(Debug)]
pub struct WeatherPlugin;

impl Plugin for WeatherPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<CurrentWeather>().add_systems(
            Update,
            // Space plays an archive in a replay.
            handle_weather_toggle.run_if(
                in_state(crate::core::AppState::InGame)
                    .and_then(not(in_state(crate::core::GameMode::Replay))),
            ),
        );
    }
}
