//! A tracing [`Subscriber`] that writes each event as one line, and each span
//! as one line when it's last exited, to a [`LogOutput`]. The server's Worker
//! and the browser engines both log through it, each to the console it runs
//! in. With the `log` feature, a [`Logger`] writes records of the `log` crate
//! the same way.

use std::fmt::Write;
use std::sync::{Mutex, MutexGuard, PoisonError};

use tracing::field::{Field, Visit};
use tracing::level_filters::LevelFilter;
use tracing::span::{Attributes, Id, Record};
use tracing::subscriber::Interest;
use tracing::{Event, Level, Metadata, Subscriber};

/// Where a line goes, and where the time comes from. The console and the clock
/// are only in Wasm, thus the tests give their own.
pub trait LogOutput {
    fn write(&self, level: &Level, message: &str);

    fn now_ms(&self) -> f64;
}

/// Which events and spans to write.
pub trait LogFilter {
    fn enabled(&self, target: &str, level: &Level) -> bool;

    /// The most verbose level that the filter lets through for any target.
    fn max_level(&self) -> LevelFilter;
}

/// A level lets through itself and the levels less verbose than it, for every
/// target.
impl LogFilter for Level {
    fn enabled(&self, _target: &str, level: &Level) -> bool {
        level <= self
    }

    fn max_level(&self) -> LevelFilter {
        LevelFilter::from_level(*self)
    }
}

/// The most verbose level to let through, per target: a directive applies to
/// every target that starts with its name, the longest name first, and the
/// default to the rest. This is how `EnvFilter` reads directives that name
/// only a target and a level.
#[derive(Debug, Clone, PartialEq)]
pub struct TargetFilter {
    default: LevelFilter,
    /// Longest name first, so the first match is the most specific.
    targets: Vec<(String, LevelFilter)>,
}

impl TargetFilter {
    /// The `default` level, then comma-separated directives, read as
    /// `EnvFilter` reads them: `target=level` sets a target's level, a bare
    /// level replaces the default, a bare target lets through every level,
    /// and a later directive for the same target replaces an earlier one. A
    /// level that doesn't parse skips its directive, as
    /// `EnvFilter::parse_lossy` does. Span and field directives, such as
    /// `target[span]=level`, aren't supported: one is taken as a target name
    /// that no target starts with.
    pub fn new(default: LevelFilter, directives: &str) -> Self {
        let mut filter = Self {
            default,
            targets: Vec::new(),
        };
        for directive in directives.split(',').filter(|d| !d.is_empty()) {
            let (target, level) = match directive.split_once('=') {
                Some((target, level)) => match level.parse() {
                    Ok(level) => (target, level),
                    Err(_) => continue,
                },
                None => match directive.parse() {
                    Ok(level) => {
                        filter.default = level;
                        continue;
                    }
                    Err(_) => (directive, LevelFilter::TRACE),
                },
            };
            filter.targets.retain(|(name, _)| name != target);
            filter.targets.push((target.to_owned(), level));
        }
        filter
            .targets
            .sort_by_key(|(name, _)| std::cmp::Reverse(name.len()));
        filter
    }

    /// The most verbose level that `target` lets through.
    pub fn level_for(&self, target: &str) -> LevelFilter {
        self.targets
            .iter()
            .find(|(name, _)| target.starts_with(name.as_str()))
            .map_or(self.default, |&(_, level)| level)
    }
}

impl LogFilter for TargetFilter {
    fn enabled(&self, target: &str, level: &Level) -> bool {
        self.level_for(target) >= *level
    }

    fn max_level(&self) -> LevelFilter {
        self.targets
            .iter()
            .map(|&(_, level)| level)
            .fold(self.default, LevelFilter::max)
    }
}

/// What to write, and how.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Config<F> {
    pub filter: F,

    /// Starts each line with its level and, when known, the file and line it
    /// came from: `WARN src/lib.rs:12 message`.
    pub origin: bool,

    /// Puts how long a span was entered in front of the span's name.
    pub span_durations: bool,
}

#[derive(Debug)]
pub struct LogSubscriber<F, O> {
    config: Config<F>,
    output: O,
    state: Mutex<State>,
}

/// A buffer each line is formatted into, and the spans that are open.
#[derive(Debug, Default)]
struct State {
    line: String,
    spans: Spans,
}

impl<F, O> LogSubscriber<F, O> {
    pub fn new(config: impl Into<Config<F>>, output: O) -> Self {
        Self {
            config: config.into(),
            output,
            state: Mutex::new(State::default()),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // A panic while logging leaves nothing half-written that matters.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The open spans. A span's id is its slot plus one. Spans mostly open and
/// close as a stack, so a freed slot is soon taken again, and the slots stay
/// as many as the deepest nesting: each lookup is an index, with no hashing.
#[derive(Debug, Default)]
struct Spans {
    slots: Vec<Option<SpanData>>,
    free: Vec<usize>,
}

impl Spans {
    fn insert(&mut self, span: SpanData) -> Id {
        let slot = match self.free.pop() {
            Some(slot) => {
                self.slots[slot] = Some(span);
                slot
            }
            None => {
                self.slots.push(Some(span));
                self.slots.len() - 1
            }
        };
        Id::from_u64(slot as u64 + 1)
    }

    fn get_mut(&mut self, id: &Id) -> Option<&mut SpanData> {
        self.slots.get_mut(Self::slot(id)?)?.as_mut()
    }

    fn remove(&mut self, id: &Id) {
        if let Some(slot) = Self::slot(id)
            && self.slots.get_mut(slot).and_then(Option::take).is_some()
        {
            self.free.push(slot);
        }
    }

    fn slot(id: &Id) -> Option<usize> {
        usize::try_from(id.into_u64()).ok()?.checked_sub(1)
    }
}

#[derive(Debug)]
struct SpanData {
    metadata: &'static Metadata<'static>,
    /// The span's name and fields, with fields recorded later appended.
    message: String,
    /// Handles to the span: it closes when the last is dropped.
    handles: u32,
    /// How many times it's entered: only the last exit writes it.
    depth: u32,
    entered_ms: f64,
}

/// Starts a line with `LEVEL file:line`, or `LEVEL` when the origin isn't
/// known.
fn write_origin(line: &mut String, level: &Level, file: Option<&str>, number: Option<u32>) {
    // Writing to a String can't fail.
    let _ = write!(line, "{level}");
    if let (Some(file), Some(number)) = (file, number) {
        let _ = write!(line, " {file}:{number}");
    }
}

/// Puts a space after what's already on the line.
fn separate(line: &mut String) {
    if !line.is_empty() {
        line.push(' ');
    }
}

impl<F, O> Subscriber for LogSubscriber<F, O>
where
    F: LogFilter + Send + Sync + 'static,
    O: LogOutput + Send + Sync + 'static,
{
    fn register_callsite(&self, metadata: &'static Metadata<'static>) -> Interest {
        if self.enabled(metadata) {
            Interest::always()
        } else {
            Interest::never()
        }
    }

    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        self.config
            .filter
            .enabled(metadata.target(), metadata.level())
    }

    fn max_level_hint(&self) -> Option<LevelFilter> {
        Some(self.config.filter.max_level())
    }

    /// Keeps the span until it closes, because a field can be recorded after
    /// the span is made.
    fn new_span(&self, span: &Attributes<'_>) -> Id {
        let metadata = span.metadata();
        let mut message = metadata.name().to_owned();
        span.record(&mut Fields(&mut message));
        self.state().spans.insert(SpanData {
            metadata,
            message,
            handles: 1,
            depth: 0,
            entered_ms: 0.0,
        })
    }

    fn record(&self, span: &Id, values: &Record<'_>) {
        if let Some(span) = self.state().spans.get_mut(span) {
            values.record(&mut Fields(&mut span.message));
        }
    }

    fn record_follows_from(&self, _span: &Id, _follows: &Id) {}

    fn event(&self, event: &Event<'_>) {
        let metadata = event.metadata();
        let line = &mut self.state().line;
        line.clear();
        if self.config.origin {
            write_origin(line, metadata.level(), metadata.file(), metadata.line());
        }
        event.record(&mut Fields(line));
        if line.is_empty() {
            line.push_str(metadata.name());
        }
        self.output.write(metadata.level(), line);
    }

    fn enter(&self, span: &Id) {
        if let Some(span) = self.state().spans.get_mut(span) {
            if span.depth == 0 && self.config.span_durations {
                span.entered_ms = self.output.now_ms();
            }
            span.depth += 1;
        }
    }

    fn exit(&self, span: &Id) {
        let State { line, spans } = &mut *self.state();
        let Some(span) = spans.get_mut(span) else {
            return;
        };
        span.depth = span.depth.saturating_sub(1);
        if span.depth > 0 {
            return;
        }
        let metadata = span.metadata;
        line.clear();
        if self.config.origin {
            write_origin(line, metadata.level(), metadata.file(), metadata.line());
        }
        if self.config.span_durations {
            let elapsed = self.output.now_ms() - span.entered_ms;
            separate(line);
            let _ = write!(line, "[{elapsed:5.0}ms]");
        }
        separate(line);
        line.push_str(&span.message);
        self.output.write(metadata.level(), line);
    }

    fn clone_span(&self, id: &Id) -> Id {
        if let Some(span) = self.state().spans.get_mut(id) {
            span.handles += 1;
        }
        id.clone()
    }

    fn try_close(&self, id: Id) -> bool {
        let mut state = self.state();
        let Some(span) = state.spans.get_mut(&id) else {
            return true;
        };
        span.handles = span.handles.saturating_sub(1);
        if span.handles > 0 {
            return false;
        }
        state.spans.remove(&id);
        true
    }
}

/// Appends a span's or event's fields: the message as is, the others as
/// `name=value`, each after a space.
struct Fields<'a>(&'a mut String);

impl Visit for Fields<'_> {
    fn record_str(&mut self, field: &Field, value: &str) {
        separate(self.0);
        if field.name() == "message" {
            self.0.push_str(value);
        } else {
            let _ = write!(self.0, "{}={value:?}", field.name());
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        separate(self.0);
        if field.name() == "message" {
            let _ = write!(self.0, "{value:?}");
        } else {
            let _ = write!(self.0, "{}={value:?}", field.name());
        }
    }
}

/// Writes records of the `log` crate as the subscriber writes events, through
/// the same filter.
#[cfg(feature = "log")]
#[derive(Debug)]
pub struct Logger<F, O> {
    config: Config<F>,
    output: O,
    line: Mutex<String>,
}

#[cfg(feature = "log")]
impl<F: LogFilter, O> Logger<F, O> {
    pub fn new(config: impl Into<Config<F>>, output: O) -> Self {
        Self {
            config: config.into(),
            output,
            line: Mutex::new(String::new()),
        }
    }

    /// The most verbose level the filter lets through, for `log::set_max_level`.
    pub fn max_level(&self) -> log::LevelFilter {
        match self.config.filter.max_level().into_level() {
            None => log::LevelFilter::Off,
            Some(Level::ERROR) => log::LevelFilter::Error,
            Some(Level::WARN) => log::LevelFilter::Warn,
            Some(Level::INFO) => log::LevelFilter::Info,
            Some(Level::DEBUG) => log::LevelFilter::Debug,
            Some(Level::TRACE) => log::LevelFilter::Trace,
        }
    }
}

#[cfg(feature = "log")]
fn tracing_level(level: log::Level) -> Level {
    match level {
        log::Level::Error => Level::ERROR,
        log::Level::Warn => Level::WARN,
        log::Level::Info => Level::INFO,
        log::Level::Debug => Level::DEBUG,
        log::Level::Trace => Level::TRACE,
    }
}

#[cfg(feature = "log")]
impl<F, O> log::Log for Logger<F, O>
where
    F: LogFilter + Send + Sync,
    O: LogOutput + Send + Sync,
{
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        self.config
            .filter
            .enabled(metadata.target(), &tracing_level(metadata.level()))
    }

    fn log(&self, record: &log::Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let level = tracing_level(record.level());
        let mut line = self.line.lock().unwrap_or_else(PoisonError::into_inner);
        line.clear();
        if self.config.origin {
            write_origin(&mut line, &level, record.file(), record.line());
        }
        separate(&mut line);
        let _ = write!(line, "{}", record.args());
        self.output.write(&level, &line);
    }

    fn flush(&self) {}
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tracing::subscriber::with_default;
    use tracing::{field, info, info_span, warn};

    use super::*;

    /// The lines written, with the level each was written at, and a clock the
    /// test moves.
    #[derive(Debug, Clone, Default)]
    struct TestOutput {
        lines: Arc<Mutex<Vec<(Level, String)>>>,
        clock_ms: Arc<Mutex<f64>>,
    }

    impl TestOutput {
        /// Moves the clock forward, as a span measures its duration.
        fn advance(&self, ms: f64) {
            *self.clock_ms.lock().unwrap() += ms;
        }

        fn taken(&self) -> Vec<(Level, String)> {
            std::mem::take(&mut *self.lines.lock().unwrap())
        }

        /// The lines written, each after its level.
        fn text(&self) -> Vec<String> {
            self.taken()
                .into_iter()
                .map(|(level, line)| format!("{level} {line}"))
                .collect()
        }
    }

    impl LogOutput for TestOutput {
        fn write(&self, level: &Level, message: &str) {
            self.lines
                .lock()
                .unwrap()
                .push((*level, message.to_owned()));
        }

        fn now_ms(&self) -> f64 {
            *self.clock_ms.lock().unwrap()
        }
    }

    /// A subscriber as the server's Worker has it: a most verbose level, no
    /// origin, and span durations if asked for.
    fn subscriber(
        max_level: Level,
        span_durations: bool,
    ) -> (Arc<LogSubscriber<Level, TestOutput>>, TestOutput) {
        let output = TestOutput::default();
        let config = Config {
            filter: max_level,
            origin: false,
            span_durations,
        };
        (Arc::new(LogSubscriber::new(config, output.clone())), output)
    }

    /// A subscriber as the browser has it: a filter per target, each line's
    /// origin, and span durations.
    fn browser_subscriber(
        filter: TargetFilter,
    ) -> (Arc<LogSubscriber<TargetFilter, TestOutput>>, TestOutput) {
        let output = TestOutput::default();
        let config = Config {
            filter,
            origin: true,
            span_durations: true,
        };
        (Arc::new(LogSubscriber::new(config, output.clone())), output)
    }

    /// The slots that the store holds, and the slots that it can use again.
    fn slot_counts<F, O>(subscriber: &LogSubscriber<F, O>) -> (usize, usize) {
        let spans = &subscriber.state().spans;
        (spans.slots.len(), spans.free.len())
    }

    #[test]
    fn writes_an_event_with_its_fields() {
        let (subscriber, output) = subscriber(Level::INFO, false);
        with_default(subscriber, || {
            info!(match_id = 7, "match started");
        });

        assert_eq!(output.text(), ["INFO match started match_id=7"]);
    }

    #[test]
    fn writes_the_name_of_an_event_without_fields() {
        let (subscriber, output) = subscriber(Level::INFO, false);
        with_default(subscriber, || {
            tracing::event!(name: "turn_ended", Level::INFO, {});
        });

        assert_eq!(output.text(), ["INFO turn_ended"]);
    }

    #[test]
    fn drops_an_event_that_is_too_verbose() {
        let (subscriber, output) = subscriber(Level::WARN, false);
        with_default(subscriber, || {
            info!("ignored");
            warn!("kept");
        });

        assert_eq!(output.text(), ["WARN kept"]);
    }

    #[test]
    fn writes_a_span_one_time_when_it_exits() {
        let (subscriber, output) = subscriber(Level::INFO, false);
        with_default(Arc::clone(&subscriber), || {
            let span = info_span!("handle_action", match_id = 7);
            let _guard = span.enter();
            output.advance(5.0);
        });

        assert_eq!(output.text(), ["INFO handle_action match_id=7"]);
        assert_eq!(slot_counts(&subscriber), (1, 1));
    }

    #[test]
    fn writes_a_field_that_is_recorded_after_the_span_is_made() {
        let (subscriber, output) = subscriber(Level::INFO, false);
        with_default(subscriber, || {
            let span = info_span!("handle_action", match_id = 7, result = field::Empty);
            let _guard = span.enter();
            span.record("result", "win");
        });

        assert_eq!(
            output.text(),
            ["INFO handle_action match_id=7 result=\"win\""]
        );
    }

    #[test]
    fn writes_a_span_duration_when_the_span_exits() {
        let (subscriber, output) = subscriber(Level::INFO, true);
        with_default(subscriber, || {
            let span = info_span!("handle_action", match_id = 7);
            output.advance(100.0);
            let _guard = span.enter();
            output.advance(5.0);
        });

        assert_eq!(output.text(), ["INFO [    5ms] handle_action match_id=7"]);
    }

    #[test]
    fn writes_one_duration_for_a_span_that_is_entered_again() {
        let (subscriber, output) = subscriber(Level::INFO, true);
        with_default(subscriber, || {
            let span = info_span!("work");
            let handle = span.clone();
            let outer = span.enter();
            output.advance(3.0);
            let inner = handle.enter();
            output.advance(4.0);
            drop(inner);
            output.advance(2.0);
            drop(outer);
        });

        assert_eq!(output.text(), ["INFO [    9ms] work"]);
    }

    #[test]
    fn uses_a_slot_again_after_a_span_closes() {
        let (subscriber, output) = subscriber(Level::INFO, true);
        with_default(Arc::clone(&subscriber), || {
            for _ in 0..100 {
                let span = info_span!("work");
                let _guard = span.enter();
                output.advance(1.0);
            }
        });

        assert_eq!(output.taken().len(), 100);
        assert_eq!(slot_counts(&subscriber), (1, 1));
    }

    #[test]
    fn keeps_a_span_open_until_the_last_handle_closes() {
        let (subscriber, _output) = subscriber(Level::INFO, true);
        with_default(Arc::clone(&subscriber), || {
            let span = info_span!("work");
            let handle = span.clone();
            drop(span);
            assert_eq!(slot_counts(&subscriber), (1, 0));
            drop(handle);
        });

        assert_eq!(slot_counts(&subscriber), (1, 1));
    }

    #[test]
    fn a_target_filter_takes_the_longest_then_the_last_matching_directive() {
        let filter = TargetFilter::new(
            LevelFilter::INFO,
            "wgpu=debug,wgpu=error,wgpu_hal=warn,bad=x,debug,naga",
        );
        assert_eq!(
            filter.level_for("awbrn_client::loading"),
            LevelFilter::DEBUG
        );
        assert_eq!(filter.level_for("wgpu_core::device"), LevelFilter::ERROR);
        assert_eq!(filter.level_for("wgpu_hal::vulkan"), LevelFilter::WARN);
        assert_eq!(filter.level_for("bad"), LevelFilter::DEBUG);
        assert_eq!(filter.level_for("naga::front"), LevelFilter::TRACE);
        assert_eq!(filter.max_level(), LevelFilter::TRACE);
    }

    #[test]
    fn an_event_is_one_line_with_its_level_origin_message_and_fields() {
        let (subscriber, output) = browser_subscriber(TargetFilter::new(LevelFilter::TRACE, ""));
        let line = with_default(subscriber, || {
            warn!(map = 186800, name = "cowboy", "Map loaded");
            line!() - 1
        });
        assert_eq!(
            output.taken(),
            [(
                Level::WARN,
                format!(
                    "WARN {}:{line} Map loaded map=186800 name=\"cowboy\"",
                    file!()
                )
            )]
        );
    }

    #[test]
    fn a_filtered_out_event_writes_nothing() {
        let (subscriber, output) =
            browser_subscriber(TargetFilter::new(LevelFilter::INFO, "wgpu=error"));
        with_default(subscriber, || {
            tracing::debug!("too verbose");
            warn!(target: "wgpu_core", "too verbose for wgpu");
            tracing::error!(target: "wgpu_core", "kept");
        });
        let lines = output.taken();
        assert_eq!(lines.len(), 1);
        assert!(lines[0].1.ends_with(" kept"), "{lines:?}");
    }

    #[test]
    fn a_span_is_one_line_with_its_origin_and_time_on_its_last_exit() {
        let (subscriber, output) = browser_subscriber(TargetFilter::new(LevelFilter::INFO, ""));
        let line = with_default(subscriber, || {
            let span = info_span!("open_board", map = 7, view = field::Empty);
            let line = line!() - 1;
            let handle = span.clone();
            let outer = span.enter();
            let inner = handle.enter();
            output.advance(12.0);
            span.record("view", "fog");
            drop(inner);
            drop(outer);
            line
        });
        assert_eq!(
            output.taken(),
            [(
                Level::INFO,
                format!(
                    "INFO {}:{line} [   12ms] open_board map=7 view=\"fog\"",
                    file!()
                )
            )]
        );
    }

    #[test]
    fn a_closed_spans_slot_is_used_again() {
        let (subscriber, _output) = browser_subscriber(TargetFilter::new(LevelFilter::INFO, ""));
        with_default(Arc::clone(&subscriber), || {
            for _ in 0..50 {
                let span = info_span!("step");
                let _entered = span.enter();
            }
            let span = info_span!("kept");
            let handle = span.clone();
            drop(span);
            // One handle is left, so the span is still open.
            assert_eq!(slot_counts(&subscriber), (1, 0));
            drop(handle);
        });
        assert_eq!(slot_counts(&subscriber), (1, 1));
    }

    #[test]
    fn log_records_are_filtered_and_written_as_events_are() {
        use log::Log;
        let output = TestOutput::default();
        let config = Config {
            filter: TargetFilter::new(LevelFilter::INFO, "wgpu=error"),
            origin: true,
            span_durations: true,
        };
        let logger = Logger::new(config, output.clone());
        assert_eq!(logger.max_level(), log::LevelFilter::Info);
        let record = |level, target| {
            logger.log(
                &log::Record::builder()
                    .level(level)
                    .target(target)
                    .file(Some("src/device.rs"))
                    .line(Some(12))
                    .args(format_args!("lost"))
                    .build(),
            );
        };
        record(log::Level::Warn, "wgpu_core::device");
        record(log::Level::Error, "wgpu_core::device");
        record(log::Level::Info, "awbrn");
        record(log::Level::Debug, "awbrn");
        assert_eq!(
            output.taken(),
            [
                (Level::ERROR, "ERROR src/device.rs:12 lost".to_owned()),
                (Level::INFO, "INFO src/device.rs:12 lost".to_owned()),
            ]
        );
    }
}
