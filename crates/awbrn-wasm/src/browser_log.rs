//! The engines' logger in the browser.
//!
//! Bevy's `LogPlugin` stacks `tracing-subscriber` layers and filters them
//! through an `EnvFilter`, whose regex engine and Unicode tables cost each
//! build several hundred kilobytes of Wasm, to read a `RUST_LOG` that a page
//! never has. This logger keeps what the page used: Bevy's default levels per
//! target, and one console line per event, sent to the console method of its
//! level. It takes records of the `log` crate, which wgpu and naga log
//! through, the same way.

use std::fmt::Write;
use std::sync::Mutex;

use tracing::field::{Field, Visit};
use tracing::level_filters::LevelFilter;
use tracing::span::{Attributes, Id, Record};
use tracing::subscriber::Interest;
use tracing::{Event, Level, Metadata, Subscriber};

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
        let filter = LogFilter::bevy_default();
        let max_level = filter.max_level();
        let logger = ConsoleLogger::new(filter.clone(), ConsoleOutput);
        let logger_already_set = log::set_boxed_logger(Box::new(logger)).is_err();
        if !logger_already_set {
            log::set_max_level(log_level_filter(max_level));
        }
        let subscriber = ConsoleSubscriber::new(filter, ConsoleOutput);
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

/// The most verbose level to let through, per target: a directive applies to
/// every target that starts with its name, the longest name first, and the
/// default to the rest. This is how `EnvFilter` reads directives that name
/// only a target and a level.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LogFilter {
    default: LevelFilter,
    /// Longest name first, so the first match is the most specific.
    targets: Vec<(String, LevelFilter)>,
}

impl LogFilter {
    /// Bevy's default `LogPlugin` filter: its level, then its directives.
    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) fn bevy_default() -> Self {
        let bevy_log::LogPlugin { level, filter, .. } = bevy_log::LogPlugin::default();
        Self::new(LevelFilter::from_level(level), &filter)
    }

    /// The `default` level, then comma-separated `target=level` directives. A
    /// bare level replaces the default, and a directive that doesn't parse is
    /// skipped, as `EnvFilter::parse_lossy` skips it.
    pub(crate) fn new(default: LevelFilter, directives: &str) -> Self {
        let mut filter = Self {
            default,
            targets: Vec::new(),
        };
        for directive in directives.split(',').filter(|d| !d.is_empty()) {
            match directive.split_once('=') {
                Some((target, level)) => {
                    if let Ok(level) = level.parse() {
                        filter.targets.retain(|(name, _)| name != target);
                        filter.targets.push((target.to_owned(), level));
                    }
                }
                None => {
                    if let Ok(level) = directive.parse() {
                        filter.default = level;
                    }
                }
            }
        }
        filter
            .targets
            .sort_by_key(|(name, _)| std::cmp::Reverse(name.len()));
        filter
    }

    /// The most verbose level that `target` lets through.
    pub(crate) fn level_for(&self, target: &str) -> LevelFilter {
        self.targets
            .iter()
            .find(|(name, _)| target.starts_with(name.as_str()))
            .map_or(self.default, |&(_, level)| level)
    }

    pub(crate) fn enabled(&self, target: &str, level: &Level) -> bool {
        self.level_for(target) >= *level
    }

    /// The most verbose level that any target lets through.
    pub(crate) fn max_level(&self) -> LevelFilter {
        self.targets
            .iter()
            .map(|&(_, level)| level)
            .fold(self.default, LevelFilter::max)
    }
}

/// Where a line goes, and where the time comes from: the console and the
/// clock in the browser, something the tests read in their place.
pub(crate) trait LogOutput {
    fn write(&self, level: &Level, line: &str);

    fn now_ms(&self) -> f64;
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
    fn write(&self, level: &Level, line: &str) {
        match ConsoleMethod::of(level) {
            ConsoleMethod::Error => console::error(line),
            ConsoleMethod::Warn => console::warn(line),
            ConsoleMethod::Log => console::log(line),
            ConsoleMethod::Debug => console::debug(line),
        }
    }

    fn now_ms(&self) -> f64 {
        console::now()
    }
}

/// Starts a line as `LEVEL file:line `, as `tracing-wasm` did.
fn start_line(line: &mut String, level: &Level, file: Option<&str>, number: Option<u32>) {
    line.clear();
    // Writing to a String can't fail.
    let _ = write!(line, "{level} ");
    if let (Some(file), Some(number)) = (file, number) {
        let _ = write!(line, "{file}:{number} ");
    }
}

/// A [`Subscriber`] that writes each event as one line to a [`LogOutput`],
/// and each span as one line, with how long it was entered, when it's last
/// exited.
#[derive(Debug)]
pub(crate) struct ConsoleSubscriber<O> {
    filter: LogFilter,
    output: O,
    state: Mutex<State>,
}

/// A buffer each line is formatted into, and the spans that are open.
#[derive(Debug, Default)]
struct State {
    line: String,
    spans: Spans,
}

impl<O> ConsoleSubscriber<O> {
    pub(crate) fn new(filter: LogFilter, output: O) -> Self {
        Self {
            filter,
            output,
            state: Mutex::new(State::default()),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        // A panic while logging leaves nothing half-written that matters.
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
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
    /// `LEVEL file:line name fields`, with fields recorded later appended.
    line: String,
    level: Level,
    /// Handles to the span: it closes when the last is dropped.
    handles: u32,
    /// How many times it's entered: only the last exit writes it.
    depth: u32,
    entered_ms: f64,
}

impl<O: LogOutput + Send + Sync + 'static> Subscriber for ConsoleSubscriber<O> {
    fn register_callsite(&self, metadata: &'static Metadata<'static>) -> Interest {
        if self.enabled(metadata) {
            Interest::always()
        } else {
            Interest::never()
        }
    }

    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        self.filter.enabled(metadata.target(), metadata.level())
    }

    fn max_level_hint(&self) -> Option<LevelFilter> {
        Some(self.filter.max_level())
    }

    fn new_span(&self, span: &Attributes<'_>) -> Id {
        let metadata = span.metadata();
        let mut line = String::new();
        start_line(
            &mut line,
            metadata.level(),
            metadata.file(),
            metadata.line(),
        );
        line.push_str(metadata.name());
        span.record(&mut Fields(&mut line));
        self.state().spans.insert(SpanData {
            line,
            level: *metadata.level(),
            handles: 1,
            depth: 0,
            entered_ms: 0.0,
        })
    }

    fn record(&self, span: &Id, values: &Record<'_>) {
        if let Some(span) = self.state().spans.get_mut(span) {
            values.record(&mut Fields(&mut span.line));
        }
    }

    fn record_follows_from(&self, _span: &Id, _follows: &Id) {}

    fn event(&self, event: &Event<'_>) {
        let metadata = event.metadata();
        let line = &mut self.state().line;
        start_line(line, metadata.level(), metadata.file(), metadata.line());
        event.record(&mut Fields(line));
        self.output.write(metadata.level(), line);
    }

    fn enter(&self, span: &Id) {
        if let Some(span) = self.state().spans.get_mut(span) {
            if span.depth == 0 {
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
        let elapsed = self.output.now_ms() - span.entered_ms;
        line.clear();
        line.push_str(&span.line);
        let _ = write!(line, " ({elapsed:.0}ms)");
        self.output.write(&span.level, line);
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

impl Fields<'_> {
    fn separate(&mut self) {
        if !self.0.is_empty() && !self.0.ends_with(' ') {
            self.0.push(' ');
        }
    }
}

impl Visit for Fields<'_> {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.separate();
        if field.name() == "message" {
            self.0.push_str(value);
        } else {
            let _ = write!(self.0, "{}={value:?}", field.name());
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.separate();
        if field.name() == "message" {
            let _ = write!(self.0, "{value:?}");
        } else {
            let _ = write!(self.0, "{}={value:?}", field.name());
        }
    }
}

/// Writes `log` records as the subscriber writes events, through the same
/// filter.
#[derive(Debug)]
pub(crate) struct ConsoleLogger<O> {
    filter: LogFilter,
    output: O,
    line: Mutex<String>,
}

impl<O> ConsoleLogger<O> {
    pub(crate) fn new(filter: LogFilter, output: O) -> Self {
        Self {
            filter,
            output,
            line: Mutex::new(String::new()),
        }
    }
}

fn tracing_level(level: log::Level) -> Level {
    match level {
        log::Level::Error => Level::ERROR,
        log::Level::Warn => Level::WARN,
        log::Level::Info => Level::INFO,
        log::Level::Debug => Level::DEBUG,
        log::Level::Trace => Level::TRACE,
    }
}

#[cfg(target_arch = "wasm32")]
fn log_level_filter(level: LevelFilter) -> log::LevelFilter {
    match level.into_level() {
        None => log::LevelFilter::Off,
        Some(Level::ERROR) => log::LevelFilter::Error,
        Some(Level::WARN) => log::LevelFilter::Warn,
        Some(Level::INFO) => log::LevelFilter::Info,
        Some(Level::DEBUG) => log::LevelFilter::Debug,
        Some(Level::TRACE) => log::LevelFilter::Trace,
    }
}

impl<O: LogOutput + Send + Sync> log::Log for ConsoleLogger<O> {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        self.filter
            .enabled(metadata.target(), &tracing_level(metadata.level()))
    }

    fn log(&self, record: &log::Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let level = tracing_level(record.level());
        let mut line = self
            .line
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        start_line(&mut line, &level, record.file(), record.line());
        let _ = write!(line, "{}", record.args());
        self.output.write(&level, &line);
    }

    fn flush(&self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy_log::tracing_subscriber::filter::EnvFilter;
    use bevy_log::tracing_subscriber::layer::{Context, Layer, SubscriberExt};
    use bevy_log::tracing_subscriber::registry::Registry;
    use std::collections::BTreeSet;
    use std::sync::Arc;

    /// The lines written, with the level each was written at.
    #[derive(Debug, Clone, Default)]
    struct Lines(Arc<Mutex<Vec<(Level, String)>>>);

    impl Lines {
        fn taken(&self) -> Vec<(Level, String)> {
            std::mem::take(&mut *self.0.lock().unwrap())
        }
    }

    impl LogOutput for Lines {
        fn write(&self, level: &Level, line: &str) {
            self.0.lock().unwrap().push((*level, line.to_owned()));
        }

        fn now_ms(&self) -> f64 {
            // Each reading is 5ms after the last.
            5.0 * self.0.lock().unwrap().len() as f64 + 5.0
        }
    }

    fn subscriber(filter: LogFilter) -> (Arc<ConsoleSubscriber<Lines>>, Lines) {
        let lines = Lines::default();
        (
            Arc::new(ConsoleSubscriber::new(filter, lines.clone())),
            lines,
        )
    }

    /// The filter holds Bevy's default level and each of its directives.
    #[test]
    fn the_filter_is_bevys_default() {
        let bevy_log::LogPlugin { level, filter, .. } = bevy_log::LogPlugin::default();
        let ours = LogFilter::bevy_default();
        assert_eq!(ours.default, LevelFilter::from_level(level));
        let mut count = 0;
        for directive in filter.split(',').filter(|d| !d.is_empty()) {
            let (target, level) = directive.split_once('=').expect("a target=level directive");
            let level: LevelFilter = level.parse().expect("a level");
            assert_eq!(ours.level_for(target), level, "{directive}");
            count += 1;
        }
        assert_eq!(ours.targets.len(), count);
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
        let (subscriber, lines) = subscriber(LogFilter::bevy_default());
        tracing::subscriber::with_default(subscriber, emit_everywhere);
        let ours: Passed = lines
            .taken()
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

    #[test]
    fn an_event_is_one_line_with_its_level_origin_message_and_fields() {
        let (subscriber, lines) = subscriber(LogFilter::new(LevelFilter::TRACE, ""));
        let line = tracing::subscriber::with_default(subscriber, || {
            tracing::warn!(map = 186800, name = "cowboy", "Map loaded");
            line!() - 1
        });
        assert_eq!(
            lines.taken(),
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
        let (subscriber, lines) = subscriber(LogFilter::new(LevelFilter::INFO, "wgpu=error"));
        tracing::subscriber::with_default(subscriber, || {
            tracing::debug!("too verbose");
            tracing::warn!(target: "wgpu_core", "too verbose for wgpu");
            tracing::error!(target: "wgpu_core", "kept");
        });
        let lines = lines.taken();
        assert_eq!(lines.len(), 1);
        assert!(lines[0].1.ends_with(" kept"), "{lines:?}");
    }

    #[test]
    fn a_span_is_one_line_with_its_time_on_its_last_exit() {
        let (subscriber, lines) = subscriber(LogFilter::new(LevelFilter::INFO, ""));
        tracing::subscriber::with_default(subscriber, || {
            let span = tracing::info_span!("open_board", map = 7, view = tracing::field::Empty);
            let handle = span.clone();
            let outer = span.enter();
            let inner = handle.enter();
            span.record("view", "fog");
            drop(inner);
            drop(outer);
        });
        let lines = lines.taken();
        assert_eq!(lines.len(), 1, "{lines:?}");
        let (level, line) = &lines[0];
        assert_eq!(*level, Level::INFO);
        assert!(line.starts_with(&format!("INFO {}:", file!())), "{line}");
        assert!(
            line.ends_with(" open_board map=7 view=\"fog\" (0ms)"),
            "{line}"
        );
    }

    #[test]
    fn a_closed_spans_slot_is_used_again() {
        let (subscriber, _lines) = subscriber(LogFilter::new(LevelFilter::INFO, ""));
        tracing::subscriber::with_default(Arc::clone(&subscriber), || {
            for _ in 0..50 {
                let span = tracing::info_span!("step");
                let _entered = span.enter();
            }
            let span = tracing::info_span!("kept");
            let handle = span.clone();
            drop(span);
            // One handle is left, so the span is still open.
            assert_eq!(subscriber.state().spans.free.len(), 0);
            drop(handle);
        });
        let spans = &subscriber.state().spans;
        assert_eq!((spans.slots.len(), spans.free.len()), (1, 1));
    }

    #[test]
    fn log_records_are_filtered_and_written_as_events_are() {
        use log::Log;
        let lines = Lines::default();
        let logger = ConsoleLogger::new(LogFilter::bevy_default(), lines.clone());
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
            lines.taken(),
            [
                (Level::ERROR, "ERROR src/device.rs:12 lost".to_owned()),
                (Level::INFO, "INFO src/device.rs:12 lost".to_owned()),
            ]
        );
    }
}
