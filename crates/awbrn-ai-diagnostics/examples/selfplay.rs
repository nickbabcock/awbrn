//! Self-play data for the fit of the position value (`fit_value.py`).
//!
//! Usage: `selfplay <map-directory> <maps,..> <output.pos> <first-game> <games>`
//!
//! The greedy policy of planner-v10 plays itself without fog, with the noise of
//! a sampled turn. In some turns of one game in [`LINED`], it also plays on from
//! other sampled turns, as the race does, and their positions get the result.
//!
//! The file has `f32` values. For each position between two turns: map, game,
//! turn, whether it is of a line, the result for the mover, and the features.

use std::fs::File;
use std::io::{BufWriter, Write};

use anyhow::{Context, Result};
use awbrn_ai::planner::{PlannerConfig, Playout};
use awbrn_ai::position_value::{FEATURES, features};
use awbrn_ai::replay_score::ReplayReader;
use awbrn_ai::rng::Rng;
use awbrn_map::{AwbrnMap, AwbwMap};
use awvm::ruleset::CommanderKind;
use awvm::semantic::{Commander, Match, Outcome, PlayerIdx, State};
use awvm::session::Session;

const DAYS: u64 = 35;
/// One in this many games has turns with lines.
const LINED: u64 = 24;
/// The share of these turns, in thousandths, and the lines of each.
const CHECKED: u64 = 400;
const LINES: usize = 6;
/// The turns of one playout. A game that is still open then has the label
/// `tanh(value / OPEN)`, from the mean value of the last two turns.
const PLIES: usize = 16;
const OPEN: f64 = 60_000.0;
/// A playout with a mean value of two turns above this is over.
const DECIDED: f64 = 90_000.0;

struct Position {
    mover: PlayerIdx,
    turn: usize,
    features: [f32; FEATURES],
}

/// Write `positions` with `label`, a result from the view of a seat.
fn write(
    out: &mut impl Write,
    [map, game]: [f32; 2],
    line: bool,
    label: (PlayerIdx, f64),
    positions: &[Position],
) -> Result<()> {
    for position in positions {
        let sign = if label.0 == position.mover { 1.0 } else { -1.0 };
        let line = f32::from(u8::from(line));
        let result = (sign * label.1) as f32;
        let head = [map, game, position.turn as f32, line, result];
        for value in head.into_iter().chain(position.features) {
            out.write_all(&value.to_le_bytes())?;
        }
    }
    Ok(())
}

fn active(state: &State) -> bool {
    matches!(state.match_state, Match::Active { .. })
}

fn mover(state: &State) -> Option<PlayerIdx> {
    state
        .players
        .seat(&state.turn.active_player)
        .filter(|_| active(state))
}

fn position(reader: &mut ReplayReader, session: &Session, turn: usize) -> Option<Position> {
    Some(Position {
        mover: mover(session.state())?,
        turn,
        features: features(reader, session)?,
    })
}

fn winner(state: &State) -> Option<PlayerIdx> {
    let Match::Finished {
        outcome: Outcome::Victory { winners, .. },
    } = &state.match_state
    else {
        return None;
    };
    state
        .players
        .seats()
        .find(|(_, player)| winners.contains(&player.team))
        .map(|(seat, _)| seat)
}

fn start(directory: &str, map: u32, seed: u64, rng: &mut Rng) -> Result<State> {
    let map = AwbwMap::parse_json(&std::fs::read(format!("{directory}/{map}.json"))?)?;
    let factions = map.slot_factions(2);
    let mut state = awbrn_ai::board::try_state_from_map(
        AwbrnMap::from_map(&map),
        &[factions[0], factions[1]],
        false,
        seed,
    )
    .map_err(|error| anyhow::anyhow!("{error}"))?;
    let any = rng.below(2) == 0;
    let seats: Vec<_> = state.players.seats().map(|(seat, _)| seat).collect();
    for seat in seats {
        let id = if any {
            CommanderKind::ALL[rng.below(CommanderKind::COUNT as u64) as usize]
        } else {
            CommanderKind::Andy
        };
        state.player_mut(seat).commanders = vec![Commander {
            id,
            active: true,
            power_charge: 0,
            power_uses: 0,
        }];
    }
    state.settings.day_limit = Some(DAYS);
    Ok(state)
}

/// Play `line` on, and give its positions the result.
fn write_line(
    names: [f32; 2],
    mut line: Session,
    reader: &mut ReplayReader,
    playout: &mut Playout,
    rng: &mut Rng,
    out: &mut impl Write,
) -> Result<()> {
    let (mut rows, mut trace) = (Vec::new(), Vec::new());
    let later = 4 + rng.below(6) as usize;
    for turn in 0..PLIES {
        let Some(mover) = mover(line.state()) else {
            break;
        };
        trace.push((mover, reader.value_in(&line, mover)));
        if turn > 0 && recent(&trace, mover).abs() > DECIDED {
            break;
        }
        if turn < 4 || turn == later {
            rows.extend(position(reader, &line, turn));
        }
        playout.turn(&mut line, None, rng).context("a turn fails")?;
    }
    let Some((first, _)) = trace.first() else {
        return Ok(());
    };
    let value = recent(&trace, *first);
    let label = match winner(line.state()) {
        Some(winner) => (winner, 1.0),
        None if !active(line.state()) => (*first, 0.0),
        None if value.abs() > DECIDED => (*first, value.signum()),
        None => (*first, (value / OPEN).tanh()),
    };
    write(out, names, true, label, &rows)
}

/// The mean value of the last two turns for `seat`.
fn recent(trace: &[(PlayerIdx, f64)], seat: PlayerIdx) -> f64 {
    let last = &trace[trace.len().saturating_sub(2)..];
    last.iter()
        .map(|(mover, value)| if *mover == seat { *value } else { -value })
        .sum::<f64>()
        / last.len() as f64
}

/// Play a game of sampled turns, and write its positions and its lines.
fn play(
    names: [f32; 2],
    state: State,
    lines: bool,
    rng: &mut Rng,
    out: &mut impl Write,
) -> Result<()> {
    let noise = PlannerConfig::V10.duel.map(|duel| duel.search.noise);
    let mut reader = PlannerConfig::V10.reader();
    let mut playout = Playout::new(&PlannerConfig::V10, rng.next_u64());
    let mut session = Session::new(state);
    let mut positions = Vec::new();
    while active(session.state()) {
        positions.extend(position(&mut reader, &session, positions.len()));
        if lines && rng.below(1000) < CHECKED {
            for _ in 0..LINES {
                let mut line = Session::new(session.state().clone());
                playout
                    .turn(&mut line, noise, rng)
                    .context("a turn fails")?;
                write_line(names, line, &mut reader, &mut playout, rng, out)?;
            }
        }
        playout
            .turn(&mut session, noise, rng)
            .context("a turn fails")?;
    }
    let first = positions.first().context("a position")?.mover;
    let label = winner(session.state()).map_or((first, 0.0), |seat| (seat, 1.0));
    write(out, names, false, label, &positions)
}

fn main() -> Result<()> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let [directory, maps, output, first, games] = arguments.as_slice() else {
        anyhow::bail!("see the usage in the module documentation");
    };
    let maps = maps
        .split(',')
        .map(str::parse)
        .collect::<Result<Vec<u32>, _>>()?;
    let mut out = BufWriter::new(File::create(output)?);
    let (first, games): (u64, u64) = (first.parse()?, games.parse()?);
    for game in first..first + games {
        let seed = Rng::mix(0x5e1f_91a7 ^ game);
        let mut rng = Rng::from_seed(seed);
        let map = maps[rng.below(maps.len() as u64) as usize];
        let state = start(directory, map, seed, &mut rng).with_context(|| format!("map {map}"))?;
        let names = [map as f32, game as f32];
        play(names, state, game % LINED == 0, &mut rng, &mut out)
            .with_context(|| format!("map {map}, game {game}"))?;
    }
    out.flush()?;
    Ok(())
}
