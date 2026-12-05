pub use awbrn_bevy::world::CurrentWeather;

use bevy::prelude::*;

/// The weather the board is drawn in, which only the board being shown sets:
/// no key changes it.
#[derive(Debug)]
pub struct WeatherPlugin;

impl Plugin for WeatherPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<CurrentWeather>();
    }
}
