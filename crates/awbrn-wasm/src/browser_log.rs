//! The engines' logger in the browser.
//!
//! Bevy's `LogPlugin` stacks `tracing-subscriber` layers and filters them
//! through an `EnvFilter`, whose regex engine and Unicode tables cost each
//! build several hundred kilobytes of Wasm, to read a `RUST_LOG` that a page
//! never has. This logger keeps what the page used: Bevy's default levels per
//! target, and one console line per event, sent to the console method of its
//! level. It takes records of the `log` crate, which wgpu and naga log
//! through, the same way. The subscriber is the one the server's Worker logs
//! through, from `awbrn-console-log`.

use awbrn_console_log::TargetFilter;
#[cfg(target_arch = "wasm32")]
use awbrn_console_log::{Config, LogOutput, LogSubscriber, Logger};
use tracing::Level;
use tracing::level_filters::LevelFilter;

/// Adds the logger to Bevy's default plugins where `LogPlugin` would be, unless
/// the build has `LogPlugin` after all.
#[cfg(target_arch = "wasm32")]
pub(crate) fn add_to(plugins: bevy::app::PluginGroupBuilder) -> bevy::app::PluginGroupBuilder {
    if plugins.contains::<bevy_log::LogPlugin>() {
        plugins
    } else {
        plugins.add_before::<bevy::app::TaskPoolPlugin>(BrowserLogPlugin)
    }
}

/// Sends tracing events and `log` records to the browser's console, filtered
/// as Bevy's `LogPlugin` filters them by default.
#[cfg(target_arch = "wasm32")]
#[derive(Debug)]
struct BrowserLogPlugin;

#[cfg(target_arch = "wasm32")]
impl bevy::app::Plugin for BrowserLogPlugin {
    fn build(&self, _app: &mut bevy::app::App) {
        let config = Config {
            filter: bevy_default_filter(),
            origin: true,
            span_durations: true,
        };
        let logger = Logger::new(config.clone(), ConsoleOutput);
        let max_level = logger.max_level();
        let logger_already_set = log::set_boxed_logger(Box::new(logger)).is_err();
        if !logger_already_set {
            log::set_max_level(max_level);
        }
        let subscriber = LogSubscriber::new(config, ConsoleOutput);
        let subscriber_already_set = tracing::subscriber::set_global_default(subscriber).is_err();
        match (logger_already_set, subscriber_already_set) {
            (true, true) => tracing::error!(
                "Could not set global logger and tracing subscriber as they are already set."
            ),
            (true, false) => tracing::error!("Could not set global logger as it is already set."),
            (false, true) => {
                tracing::error!("Could not set global tracing subscriber as it is already set.");
            }
            (false, false) => (),
        }
    }
}

/// Bevy's default `LogPlugin` filter: its level, then its directives.
pub(crate) fn bevy_default_filter() -> TargetFilter {
    let bevy_log::LogPlugin { level, filter, .. } = bevy_log::LogPlugin::default();
    TargetFilter::new(LevelFilter::from_level(level), &filter)
}

/// The console method a line of each level goes to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConsoleMethod {
    Error,
    Warn,
    Log,
    Debug,
}

impl ConsoleMethod {
    pub(crate) fn of(level: &Level) -> Self {
        match *level {
            Level::ERROR => Self::Error,
            Level::WARN => Self::Warn,
            Level::INFO => Self::Log,
            Level::DEBUG | Level::TRACE => Self::Debug,
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod console {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_namespace = console, js_name = error)]
        pub(super) fn error(line: &str);
        #[wasm_bindgen(js_namespace = console, js_name = warn)]
        pub(super) fn warn(line: &str);
        #[wasm_bindgen(js_namespace = console, js_name = log)]
        pub(super) fn log(line: &str);
        #[wasm_bindgen(js_namespace = console, js_name = debug)]
        pub(super) fn debug(line: &str);
        #[wasm_bindgen(js_namespace = performance, js_name = now)]
        pub(super) fn now() -> f64;
    }
}

/// The console of the page or worker the engine runs in.
#[cfg(target_arch = "wasm32")]
#[derive(Debug, Clone, Copy)]
struct ConsoleOutput;

#[cfg(target_arch = "wasm32")]
impl LogOutput for ConsoleOutput {
    fn write(&self, level: &Level, message: &str) {
        match ConsoleMethod::of(level) {
            ConsoleMethod::Error => console::error(message),
            ConsoleMethod::Warn => console::warn(message),
            ConsoleMethod::Log => console::log(message),
            ConsoleMethod::Debug => console::debug(message),
        }
    }

    fn now_ms(&self) -> f64 {
        console::now()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awbrn_console_log::{Config, LogOutput, LogSubscriber};
    use bevy_log::tracing_subscriber::filter::EnvFilter;
    use bevy_log::tracing_subscriber::layer::{Context, Layer, SubscriberExt};
    use bevy_log::tracing_subscriber::registry::Registry;
    use std::collections::BTreeSet;
    use std::sync::{Arc, Mutex};
    use tracing::{Event, Subscriber};

    /// The lines written, with the level each was written at.
    #[derive(Debug, Clone, Default)]
    struct Lines(Arc<Mutex<Vec<(Level, String)>>>);

    impl LogOutput for Lines {
        fn write(&self, level: &Level, message: &str) {
            self.0.lock().unwrap().push((*level, message.to_owned()));
        }

        fn now_ms(&self) -> f64 {
            0.0
        }
    }

    /// The filter holds Bevy's default level and each of its directives.
    #[test]
    fn the_filter_is_bevys_default() {
        let bevy_log::LogPlugin { level, filter, .. } = bevy_log::LogPlugin::default();
        let ours = bevy_default_filter();
        assert_eq!(
            ours.level_for("a_target_no_directive_names"),
            LevelFilter::from_level(level)
        );
        let mut count = 0;
        for directive in filter.split(',').filter(|d| !d.is_empty()) {
            let (target, level) = directive.split_once('=').expect("a target=level directive");
            let level: LevelFilter = level.parse().expect("a level");
            assert_eq!(ours.level_for(target), level, "{directive}");
            count += 1;
        }
        assert!(count > 0);
    }

    /// Bevy's filter, as `LogPlugin` builds it, lets through the same events
    /// as this logger, target by target and level by level.
    #[test]
    fn the_logger_lets_through_what_bevys_filter_does() {
        let bevy_log::LogPlugin { level, filter, .. } = bevy_log::LogPlugin::default();
        let bevys = {
            let passed = Arc::new(Mutex::new(Passed::new()));
            let env = EnvFilter::builder().parse_lossy(format!("{level},{filter}"));
            let subscriber = Registry::default()
                .with(env)
                .with(Record(Arc::clone(&passed)));
            tracing::subscriber::with_default(subscriber, emit_everywhere);
            passed.lock().unwrap().clone()
        };
        let lines = Lines::default();
        let config = Config {
            filter: bevy_default_filter(),
            origin: true,
            span_durations: true,
        };
        let subscriber = LogSubscriber::new(config, lines.clone());
        tracing::subscriber::with_default(subscriber, emit_everywhere);
        let ours: Passed = std::mem::take(&mut *lines.0.lock().unwrap())
            .into_iter()
            .map(|(level, line)| (target_of(&line), level))
            .collect();
        assert_eq!(ours, bevys);
        // Not vacuous: some events pass and some don't.
        assert!(bevys.contains(&("wgpu_core::device", Level::ERROR)));
        assert!(!bevys.contains(&("wgpu_core::device", Level::WARN)));
        assert!(bevys.contains(&("naga::front", Level::WARN)));
        assert!(bevys.contains(&("awbrn_client::loading", Level::INFO)));
        assert!(!bevys.contains(&("awbrn_client::loading", Level::DEBUG)));
    }

    type Passed = BTreeSet<(&'static str, Level)>;

    const TARGETS: [&str; 12] = [
        "awbrn_client::loading",
        "awbrn_wasm",
        "bevy_render::renderer",
        "wgpu",
        "wgpu_core::device",
        "wgpu_hal::vulkan",
        "naga",
        "naga::front",
        "calloop::sources",
        "calloop::loop_logic",
        "symphonia_format_ogg::demuxer",
        "log",
    ];

    /// The target an event of [`emit_everywhere`] names in its message.
    fn target_of(line: &str) -> &'static str {
        let named = line.rsplit(' ').next().unwrap();
        TARGETS.into_iter().find(|&target| target == named).unwrap()
    }

    /// Emits an event at every level from each of [`TARGETS`], with the
    /// target as its message.
    fn emit_everywhere() {
        macro_rules! every_level {
            ($($target:literal),*) => {$(
                tracing::event!(target: $target, Level::TRACE, "{}", $target);
                tracing::event!(target: $target, Level::DEBUG, "{}", $target);
                tracing::event!(target: $target, Level::INFO, "{}", $target);
                tracing::event!(target: $target, Level::WARN, "{}", $target);
                tracing::event!(target: $target, Level::ERROR, "{}", $target);
            )*};
        }
        every_level!(
            "awbrn_client::loading",
            "awbrn_wasm",
            "bevy_render::renderer",
            "wgpu",
            "wgpu_core::device",
            "wgpu_hal::vulkan",
            "naga",
            "naga::front",
            "calloop::sources",
            "calloop::loop_logic",
            "symphonia_format_ogg::demuxer",
            "log"
        );
    }

    /// Records the target and level of each event that reaches it.
    struct Record(Arc<Mutex<Passed>>);

    impl<S: Subscriber> Layer<S> for Record {
        fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
            let metadata = event.metadata();
            self.0
                .lock()
                .unwrap()
                .insert((metadata.target(), *metadata.level()));
        }
    }

    #[test]
    fn each_level_goes_to_its_console_method() {
        assert_eq!(ConsoleMethod::of(&Level::ERROR), ConsoleMethod::Error);
        assert_eq!(ConsoleMethod::of(&Level::WARN), ConsoleMethod::Warn);
        assert_eq!(ConsoleMethod::of(&Level::INFO), ConsoleMethod::Log);
        assert_eq!(ConsoleMethod::of(&Level::DEBUG), ConsoleMethod::Debug);
        assert_eq!(ConsoleMethod::of(&Level::TRACE), ConsoleMethod::Debug);
    }
}
