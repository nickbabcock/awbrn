//! The Worker's logging settings, for the subscriber that it shares with the
//! browser engines in `awbrn-console-log`.

use tracing::Level;

pub use awbrn_console_log::LogOutput;

/// Writes each event and span as a line of its fields, no more verbose than a
/// level, with no origin in front.
pub type LogSubscriber<O> = awbrn_console_log::LogSubscriber<Level, O>;

/// How the subscriber writes its output.
#[derive(Debug, Clone, Copy)]
pub struct LoggingConfig {
    /// The most verbose level to write.
    pub max_level: Level,

    /// Puts how long a span was entered in front of the span line.
    ///
    /// Keep this off in a cloudflare worker. A worker stops the clock until the
    /// next I/O operation, thus each span shows a duration of zero.
    pub span_durations: bool,
}

impl From<LoggingConfig> for awbrn_console_log::Config<Level> {
    fn from(config: LoggingConfig) -> Self {
        Self {
            filter: config.max_level,
            origin: false,
            span_durations: config.span_durations,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tracing::subscriber::with_default;
    use tracing::{info, info_span};

    use super::*;

    #[derive(Debug, Clone, Default)]
    struct Lines(Arc<Mutex<Vec<String>>>);

    impl LogOutput for Lines {
        fn write(&self, level: &Level, message: &str) {
            self.0.lock().unwrap().push(format!("{level} {message}"));
        }

        fn now_ms(&self) -> f64 {
            // Each reading is 5ms after the last line.
            5.0 * self.0.lock().unwrap().len() as f64
        }
    }

    /// The Worker's lines hold only the fields, and the span duration in front
    /// when it's on.
    #[test]
    fn writes_lines_as_the_worker_did() {
        let lines = Lines::default();
        let config = LoggingConfig {
            max_level: Level::INFO,
            span_durations: true,
        };
        let subscriber = LogSubscriber::new(config, lines.clone());
        with_default(subscriber, || {
            tracing::debug!("ignored");
            let span = info_span!("handle_action", match_id = 7);
            let guard = span.enter();
            info!(player = 2, "turn ended");
            drop(guard);
        });

        assert_eq!(
            *lines.0.lock().unwrap(),
            [
                "INFO turn ended player=2",
                "INFO [    5ms] handle_action match_id=7",
            ]
        );
    }
}
