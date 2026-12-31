//! A lesson: a position the page writes, played on a live board with no
//! server behind it.
//!
//! The rules run here, and each order reaches the board through the
//! [`LiveFeed`] as the player's seat would be shown it, so a lesson moves,
//! pans and fogs as a match does. What a lesson teaches, and when it is
//! done, is the page's: it reads the [`LessonReport`]s and gives the orders
//! of the other armies.

mod setup;

use std::collections::VecDeque;
use std::time::Duration;

use awbrn_ai::{Agent, EASY, REFUSAL_LIMIT, StrategicAgent};
use awbrn_game::GameCommand;
use awbrn_map::{Pos, Tile, ValidatedMapDocument};
use awvm::query::reachable;
use awvm::semantic::{
    AwbwVisibility, Match, Observation, ObservedEvent, Outcome, PlayerId, State, UnitId, observe,
    observe_transition,
};
use awvm::session::Session;
use bevy::platform::cell::SyncCell;
use bevy::prelude::*;
use serde::Serialize;

pub use setup::{LessonArmy, LessonCapture, LessonCargo, LessonSetup, LessonUnit};

use super::PendingCommandRejected;
use super::feed::LiveFeed;
use crate::features::event_bus::EventSink;
use crate::loading::{BoardLoading, LiveMatch, LiveMatchPlayer, request_board};
use crate::modes::planner::{PlannerLuck, ordered};
use crate::modes::replay::presentation::ReplayAdvanceLock;

/// How long the board rests before each order the player does not give, for
/// the player to see what the last one did.
const PAUSE: Duration = Duration::from_millis(450);

/// How a lesson stands, told each time its board comes to rest.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub struct LessonReport {
    /// How many orders have been played, which `returnLesson` goes back to.
    pub position: usize,
    /// The board as the player sees it: an enemy's HP is out of 10.
    pub observation: Box<Observation>,
    /// What the player saw happen since the last report.
    pub events: Vec<ObservedEvent>,
    /// More orders of a script or of the CPU are to come.
    pub is_playing: bool,
    pub is_player_turn: bool,
    /// How the match ended for the player, once it has.
    pub outcome: Option<LessonOutcome>,
    /// Why a scripted order could not be given. The orders after it are
    /// dropped.
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(target_family = "wasm", derive(tsify::Tsify))]
#[serde(rename_all = "camelCase")]
pub enum LessonOutcome {
    Won,
    Lost,
    Draw,
}

/// The lesson on the board the host numbered `ticket`.
#[derive(Resource)]
pub(crate) struct Lesson {
    ticket: u32,
    map: ValidatedMapDocument,
    players: Vec<LiveMatchPlayer>,
    viewer: PlayerId,
    /// The position before each order, and the one the match stands at.
    history: Vec<State>,
    luck: PlannerLuck,
    script: VecDeque<Scripted>,
    /// The CPU, while it plays a turn.
    cpu: Option<Cpu>,
    /// What the page is still to be told.
    news: Option<News>,
    rested: Duration,
}

/// What the page has the active army do.
enum Scripted {
    Order(GameCommand),
    CpuTurn,
}

struct Cpu {
    player: PlayerId,
    agent: SyncCell<StrategicAgent>,
}

#[derive(Default)]
struct News {
    events: Vec<ObservedEvent>,
    error: Option<String>,
}

/// Open a lesson as the board the host numbers `ticket`. A setup that makes
/// no position is refused, and the board on screen stays.
///
/// The view stays where it is when the board on screen is a lesson on the
/// same ground, seen from the same army.
pub fn open_lesson(world: &mut World, setup: LessonSetup, ticket: u32) -> Result<(), String> {
    let setup::Opening {
        state,
        viewer,
        players,
    } = setup::open(&setup)?;
    let keep_view = current(world).is_ok_and(|lesson| {
        lesson.viewer == viewer
            && lesson.map.to_document().terrain == setup.map.to_document().terrain
    });
    let lesson = Lesson {
        ticket,
        map: setup.map,
        players,
        viewer,
        history: vec![state],
        luck: setup.luck,
        script: VecDeque::new(),
        cpu: None,
        news: None,
        rested: Duration::ZERO,
    };
    show(world, lesson, keep_view)
}

/// Put the lesson back as it stood after `position` orders, as the board the
/// host numbers `ticket`.
pub fn return_lesson(world: &mut World, position: usize, ticket: u32) -> Result<(), String> {
    let played = current(world)?.position();
    if position > played {
        return Err(format!("the lesson has {played} orders, not {position}"));
    }
    let mut lesson = world
        .remove_resource::<Lesson>()
        .expect("the current lesson");
    lesson.ticket = ticket;
    lesson.history.truncate(position + 1);
    show(world, lesson, true)
}

/// The player's order. One the lesson does not take gives the board's
/// selection back.
pub fn order_lesson(world: &mut World, order: &GameCommand) -> Result<(), String> {
    let taken = give(world, |lesson, feed| {
        if lesson.is_playing() || !lesson.is_player_turn() {
            return Err("it is not the player's turn".to_string());
        }
        lesson.order(order, feed)
    });
    if taken.is_err() {
        world.write_message(PendingCommandRejected);
    }
    taken
}

/// Play `orders` for whichever army has the turn, one after another as the
/// board comes to rest, behind those still to be played.
pub fn play_lesson(world: &mut World, orders: Vec<GameCommand>) -> Result<(), String> {
    give(world, |lesson, _| {
        lesson
            .script
            .extend(orders.into_iter().map(Scripted::Order));
        Ok(())
    })
}

/// Have the Easy CPU play a turn for the army that has it once the orders
/// before are played.
pub fn play_lesson_cpu(world: &mut World) -> Result<(), String> {
    give(world, |lesson, _| {
        lesson.script.push_back(Scripted::CpuTurn);
        Ok(())
    })
}

/// The lesson on the board asked for last.
fn current(world: &World) -> Result<&Lesson, String> {
    world
        .get_resource::<Lesson>()
        .filter(|lesson| world.resource::<BoardLoading>().is_asked(lesson.ticket))
        .ok_or_else(|| "no lesson is open".to_string())
}

fn give(
    world: &mut World,
    change: impl FnOnce(&mut Lesson, &mut LiveFeed) -> Result<(), String>,
) -> Result<(), String> {
    current(world)?;
    world.resource_scope(|world, mut lesson: Mut<Lesson>| {
        change(&mut lesson, &mut world.resource_mut::<LiveFeed>())
    })
}

/// Lay `lesson` on the board as it stands, with nothing more to play.
fn show(world: &mut World, mut lesson: Lesson, keep_view: bool) -> Result<(), String> {
    lesson.script.clear();
    lesson.cpu = None;
    lesson.news = Some(News::default());
    let board = LiveMatch {
        map: lesson.map.clone(),
        players: lesson.players.clone(),
        observation: lesson.seen_by(&lesson.viewer)?,
        match_id: lesson.match_id(),
        index: lesson.position() as u32,
        keep_view,
    };
    request_board(world, board.into(), lesson.ticket);
    world.insert_resource(lesson);
    Ok(())
}

impl Lesson {
    fn state(&self) -> &State {
        self.history.last().expect("a lesson has a first position")
    }

    fn position(&self) -> usize {
        self.history.len() - 1
    }

    /// The feed's name for the lesson, new with each board: a position gone
    /// back to is numbered before the moves the last board played.
    fn match_id(&self) -> String {
        format!("lesson-{}", self.ticket)
    }

    fn seen_by(&self, player: &PlayerId) -> Result<Observation, String> {
        observe(&AwbwVisibility, self.state(), player).map_err(|error| error.to_string())
    }

    fn is_playing(&self) -> bool {
        self.cpu.is_some() || !self.script.is_empty()
    }

    fn is_player_turn(&self) -> bool {
        self.state().turn.active_player == self.viewer
    }

    fn is_over(&self) -> bool {
        matches!(self.state().match_state, Match::Finished { .. })
    }

    /// Run the active army's `order` through the rules, and hand the board
    /// what the player sees of it.
    fn order(&mut self, order: &GameCommand, feed: &mut LiveFeed) -> Result<(), String> {
        let prior = self.state();
        let (next, events) = ordered(prior, order, self.luck).map_err(|error| error.to_string())?;
        let transition = observe_transition(&AwbwVisibility, prior, &next, &events, &self.viewer)
            .map_err(|error| error.to_string())?;
        self.history.push(next);
        let news = self.news.get_or_insert_default();
        news.events.extend(transition.events.iter().cloned());
        feed.offer(&self.match_id(), self.position() as u32, transition);
        Ok(())
    }

    /// Give the next order of the CPU's turn, or of the script.
    fn play_next(&mut self, feed: &mut LiveFeed) {
        let played = if self.is_over() {
            Err("the match is over".to_string())
        } else if let Some(cpu) = self.cpu.take() {
            self.play_cpu(cpu, feed)
        } else {
            match self.script.pop_front() {
                None => return,
                Some(Scripted::CpuTurn) => self.seat_cpu().and_then(|cpu| self.play_cpu(cpu, feed)),
                Some(Scripted::Order(order)) => {
                    self.order(&order, feed)
                        .or_else(|error| match self.way_round(order) {
                            Some(order) => self.order(&order, feed),
                            None => Err(error),
                        })
                }
            }
        };
        if let Err(error) = played {
            self.script.clear();
            self.news.get_or_insert_default().error = Some(error);
        }
    }

    /// A move by the best path open now: a script cannot know where the
    /// player's units will stand.
    fn way_round(&self, mut order: GameCommand) -> Option<GameCommand> {
        let GameCommand::MoveUnit { unit_id, path, .. } = &mut order else {
            return None;
        };
        let stop = Pos::from(*path.last()?);
        let unit = u32::try_from(unit_id.0).ok().map(UnitId::new)?;
        let field = reachable(self.state(), unit).ok()?;
        *path = field.path_to(stop)?.into_iter().map(Tile::from).collect();
        Some(order)
    }

    fn seat_cpu(&self) -> Result<Cpu, String> {
        let player = self.state().turn.active_player.clone();
        let seed = EASY.turn_seed(0, 0, self.state().turn.day);
        let mut agent = StrategicAgent::with_config(seed, EASY.config);
        agent.start_match();
        agent.start_turn(&self.seen_by(&player)?);
        Ok(Cpu {
            player,
            agent: SyncCell::new(agent),
        })
    }

    /// Give the CPU's next order. In fog it can choose one the board
    /// refuses, and chooses again.
    fn play_cpu(&mut self, mut cpu: Cpu, feed: &mut LiveFeed) -> Result<(), String> {
        let view = self.seen_by(&cpu.player)?;
        let agent = cpu.agent.get();
        for _ in 0..REFUSAL_LIMIT {
            let Some(play) = agent.act(&view, EASY.node_budget()) else {
                break;
            };
            let taken = play
                .command(&Session::new(self.state().clone()))
                .and_then(|command| awbrn_game::game_command(&command, self.state()).ok())
                .is_some_and(|command| self.order(&command, feed).is_ok());
            if taken {
                if self.state().turn.active_player == cpu.player && !self.is_over() {
                    agent.refresh(&self.seen_by(&cpu.player)?);
                    self.cpu = Some(cpu);
                }
                return Ok(());
            }
            agent.reject(&view);
        }
        self.order(&GameCommand::EndTurn, feed)
    }

    fn report(&self, news: News) -> Result<LessonReport, String> {
        let state = self.state();
        let team = state
            .players
            .iter()
            .find(|player| *player.id() == self.viewer)
            .map(|player| &player.team);
        let outcome = match &state.match_state {
            Match::Active { .. } => None,
            Match::Finished { outcome } => Some(match outcome {
                Outcome::Victory { winners, .. } if winners.iter().any(|w| Some(w) == team) => {
                    LessonOutcome::Won
                }
                Outcome::Victory { .. } => LessonOutcome::Lost,
                Outcome::Draw { .. } | Outcome::Cancelled { .. } => LessonOutcome::Draw,
            }),
        };
        Ok(LessonReport {
            position: self.position(),
            observation: Box::new(self.seen_by(&self.viewer)?),
            events: news.events,
            is_playing: self.is_playing(),
            is_player_turn: self.is_player_turn(),
            outcome,
            error: news.error,
        })
    }
}

/// Tell the page how the lesson stands once the board has shown its last
/// order, and give the next one a moment later.
pub(crate) fn run_lesson(
    mut lesson: ResMut<Lesson>,
    mut feed: ResMut<LiveFeed>,
    lock: Res<ReplayAdvanceLock>,
    loading: Res<BoardLoading>,
    time: Res<Time>,
    sink: Option<Res<EventSink<LessonReport>>>,
) {
    if !loading.is_asked(lesson.ticket) {
        return;
    }
    let shown = feed.stands_at() == Some(lesson.position() as u32);
    if loading.is_loading() || lock.is_active() || !shown {
        lesson.rested = Duration::ZERO;
        return;
    }
    if let Some(news) = lesson.news.take()
        && let Some(sink) = sink
        && let Ok(report) = lesson.report(news)
    {
        sink.emit(report);
    }
    if !lesson.is_playing() {
        return;
    }
    lesson.rested += time.delta();
    if lesson.rested >= PAUSE {
        lesson.rested = Duration::ZERO;
        lesson.play_next(&mut feed);
    }
}
