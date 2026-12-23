use crate::{
    errors::{self, ReplayError, ReplayErrorKind},
    game_models::AwbwGame,
    turn_models::Action,
};
use phpserz::{PhpParser, PhpToken};
use rawzip::{ZipSliceArchive, ZipVerification, path::ZipFilePath};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Read};

// Per ZIP entry, across all gzip members. Supported fixtures are below 24 MiB.
const MAX_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Serialize, PartialEq, Clone)]
pub struct AwbwReplay {
    pub games: Vec<AwbwGame>,
    pub turns: Vec<Action>,
    /// Where each turn's actions begin in `turns`, one for each turn the
    /// archive holds, in order, as `games` holds the state each began from.
    /// A turn can end without an `End` action, as one a player's clock ran
    /// out on does, and this is how the next is found. Empty where it is
    /// not known.
    pub turn_starts: Vec<usize>,
}

#[derive(Debug)]
struct ZipFileEntry {
    wayfinder: rawzip::ZipArchiveEntryWayfinder,
    file_name_range: (usize, usize),
}

#[derive(Debug)]
pub struct ReplayFile<R> {
    zip: ZipSliceArchive<R>,
    file_entries: Vec<ZipFileEntry>,
    file_name_data: Vec<u8>,
}

impl<R: AsRef<[u8]>> ReplayFile<R> {
    pub fn open(data: R) -> Result<Self, errors::ReplayError> {
        let zip = rawzip::ZipArchive::from_slice(data)?;
        let mut files = Vec::new();
        let mut entries = zip.entries();
        let mut file_name_data = Vec::new();
        while let Some(entry) = entries.next_entry()? {
            if entry.is_dir() {
                continue;
            }

            if entry.compression_method() != rawzip::CompressionMethod::DEFLATE {
                continue;
            }

            let start = file_name_data.len();
            file_name_data.extend_from_slice(entry.file_path().as_bytes());
            let end = file_name_data.len();
            files.push(ZipFileEntry {
                wayfinder: entry.wayfinder(),
                file_name_range: (start, end),
            })
        }

        Ok(ReplayFile {
            zip,
            file_entries: files,
            file_name_data,
        })
    }

    pub fn iter(&self) -> ReplayFileIterator<'_, R> {
        ReplayFileIterator {
            file: self,
            index: 0,
        }
    }
}

#[derive(Debug)]
pub struct ReplayFileIterator<'a, R: AsRef<[u8]>> {
    file: &'a ReplayFile<R>,
    index: usize,
}

impl<'a, R: AsRef<[u8]>> Iterator for ReplayFileIterator<'a, R> {
    type Item = ReplayFileEntry<'a, R>;

    fn next(&mut self) -> Option<Self::Item> {
        let entry = self.file.file_entries.get(self.index)?;
        let file_name = &self.file.file_name_data[entry.file_name_range.0..entry.file_name_range.1];
        self.index += 1;
        Some(ReplayFileEntry {
            wayfinder: entry.wayfinder,
            file: self.file,
            file_name,
        })
    }
}

#[derive(Debug)]
pub struct ReplayFileEntry<'a, R: AsRef<[u8]>> {
    wayfinder: rawzip::ZipArchiveEntryWayfinder,
    file_name: &'a [u8],
    file: &'a ReplayFile<R>,
}

impl<'a, R: AsRef<[u8]>> ReplayFileEntry<'a, R> {
    pub fn file_path(&self) -> ZipFilePath<rawzip::path::RawPath<'a>> {
        ZipFilePath::from_bytes(self.file_name)
    }

    pub fn uncompressed_size_hint(&self) -> u64 {
        self.wayfinder.uncompressed_size_hint()
    }

    pub fn get_reader(&self) -> Result<impl Read, errors::ReplayError> {
        let entry = self.file.zip.get_entry(self.wayfinder)?;
        let reader = flate2::bufread::DeflateDecoder::new(entry.data());

        // Use flate2 to verify the CRC as it delegates to CRC implementations
        // that can take advantage of hardware acceleration when available.
        Ok(VerifyingReader {
            reader: flate2::CrcReader::new(reader),
            verifier: entry.claim_verifier(),
        })
    }
}

struct VerifyingReader<'a> {
    reader: flate2::CrcReader<flate2::bufread::DeflateDecoder<&'a [u8]>>,
    verifier: rawzip::ZipVerification,
}

impl Read for VerifyingReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.reader.read(buf)?;
        if n == 0 {
            self.verifier
                .valid(ZipVerification {
                    crc: self.reader.crc().sum(),
                    uncompressed_size: self.reader.get_ref().total_out(),
                })
                .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        }
        Ok(n)
    }
}

#[derive(Debug)]
pub struct GameKind;
#[derive(Debug)]
pub struct TurnKind;

#[derive(Debug)]
pub enum ReplayEntriesKind<R> {
    Game(ReplayEntries<GameKind, R>),
    Turn(ReplayEntries<TurnKind, R>),
}

impl<R: BufRead> ReplayEntriesKind<R> {
    /// Use the record prefix to identify game or turn data.
    pub fn classify(mut reader: R) -> Result<Self, errors::ReplayError> {
        let buf = reader.fill_buf()?;
        let mut decoder = flate2::bufread::MultiGzDecoder::new(buf);
        let mut peek_data = [0u8; 2];
        decoder.read_exact(&mut peek_data)?;
        if peek_data == *b"p:" {
            Ok(ReplayEntriesKind::Turn(ReplayEntries {
                reader,
                data: Vec::new(),
                position: 0,
                marker: std::marker::PhantomData,
            }))
        } else {
            Ok(ReplayEntriesKind::Game(ReplayEntries {
                reader,
                data: Vec::new(),
                position: 0,
                marker: std::marker::PhantomData,
            }))
        }
    }
}

#[derive(Debug)]
pub struct ReplayEntries<T, R> {
    reader: R,
    data: Vec<u8>,
    position: usize,
    marker: std::marker::PhantomData<T>,
}

impl<T, R: BufRead> ReplayEntries<T, R> {
    /// Move to the next PHP record, and return false when there are no more.
    /// Record boundaries can differ from gzip member boundaries.
    fn has_next(&mut self) -> Result<bool, errors::ReplayError> {
        loop {
            while self
                .data
                .get(self.position)
                .is_some_and(u8::is_ascii_whitespace)
            {
                self.position += 1;
            }
            if self.position < self.data.len() {
                break;
            }
            if self.reader.fill_buf()?.is_empty() {
                return Ok(false);
            }

            let reader = flate2::bufread::MultiGzDecoder::new(&mut self.reader);
            self.data.clear();
            reader
                .take((MAX_DECOMPRESSED_BYTES + 1) as u64)
                .read_to_end(&mut self.data)?;
            if self.data.len() > MAX_DECOMPRESSED_BYTES {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "decompressed replay exceeds the 128 MiB limit",
                )
                .into());
            }
            self.position = 0;
        }
        Ok(true)
    }
}

impl<R: BufRead> ReplayEntries<GameKind, R> {
    /// Read the next game with `read`, which must read one whole PHP value.
    /// The game comes with the bytes it was read from.
    pub fn next_game<T>(
        &mut self,
        read: impl FnOnce(&mut phpserz::PhpDeserializer<'_>) -> Result<T, errors::ReplayError>,
    ) -> Result<Option<(T, &[u8])>, errors::ReplayError> {
        if !self.has_next()? {
            return Ok(None);
        }
        let mut deser = phpserz::PhpDeserializer::new(&self.data[self.position..]);
        let game = read(&mut deser)?;
        let start = self.position;
        self.position += deser.into_parser().position();
        Ok(Some((game, &self.data[start..self.position])))
    }
}

impl<R: BufRead> ReplayEntries<TurnKind, R> {
    /// Read the next turn.
    pub fn next_turn(&mut self) -> Result<Option<TurnContent<'_>>, errors::ReplayError> {
        if !self.has_next()? {
            return Ok(None);
        }
        let (turn, len) = TurnContent::read(&self.data[self.position..])?;
        self.position += len;
        Ok(Some(turn))
    }
}

#[derive(Debug, Default, Clone)]
pub struct ReplayParser {
    debug: bool,
}

impl ReplayParser {
    pub fn new() -> Self {
        ReplayParser::default()
    }

    pub fn with_debug(mut self, debug: bool) -> Self {
        self.debug = debug;
        self
    }

    pub fn parse(&self, data: &[u8]) -> Result<AwbwReplay, errors::ReplayError> {
        let file = ReplayFile::open(data)?;

        let mut games = Vec::new();
        let mut turns = Vec::new();
        let mut turn_starts = Vec::new();

        for (file_entry_index, file_entry) in file.iter().enumerate() {
            let reader = std::io::BufReader::new(file_entry.get_reader()?);

            match ReplayEntriesKind::classify(reader)? {
                ReplayEntriesKind::Game(mut entries) => {
                    let mut game_index = 0;
                    while let Some((game, _)) = entries
                        .next_game(|deser| self.parse_game(deser))
                        .map_err(|error| {
                            error.with_context(errors::DeserializationContext {
                                file_entry_index,
                                entry_kind: errors::EntryKind::Game { game_index },
                            })
                        })?
                    {
                        games.push(game);
                        game_index += 1;
                    }
                }
                ReplayEntriesKind::Turn(mut entries) => {
                    let mut turn_index = 0;
                    while let Some(turn) = entries.next_turn().map_err(|error| {
                        error.with_context(errors::DeserializationContext {
                            file_entry_index,
                            entry_kind: errors::EntryKind::Turn {
                                turn_index,
                                player_id: 0,
                                day: 0,
                                action_index: None,
                            },
                        })
                    })? {
                        let player_id = turn.player_id();
                        let day = turn.day();
                        turn_starts.push(turns.len());

                        for element in turn.actions() {
                            let action = self.parse_action(
                                &element,
                                errors::DeserializationContext {
                                    file_entry_index,
                                    entry_kind: errors::EntryKind::Turn {
                                        turn_index,
                                        player_id,
                                        day,
                                        action_index: Some(turns.len()),
                                    },
                                },
                            )?;
                            turns.push(action);
                        }
                        turn_index += 1;
                    }
                }
            }
        }

        Ok(AwbwReplay {
            games,
            turns,
            turn_starts,
        })
    }

    fn parse_game(
        &self,
        deser: &mut phpserz::PhpDeserializer<'_>,
    ) -> Result<AwbwGame, ReplayError> {
        if !self.debug {
            return Ok(AwbwGame::deserialize(deser)?);
        }
        let mut track = serde_path_to_error::Track::new();
        let path_deser = serde_path_to_error::Deserializer::new(deser, &mut track);
        AwbwGame::deserialize(path_deser).map_err(|error| ReplayError {
            kind: ReplayErrorKind::Php {
                error,
                path: Some(track.path()),
                context: None,
            },
        })
    }

    fn parse_action(
        &self,
        element: &ActionData<'_>,
        context: errors::DeserializationContext,
    ) -> Result<Action, ReplayError> {
        if element.data() == b"Array" {
            return Err(ReplayError {
                kind: ReplayErrorKind::MissingActionData { context },
            });
        }
        let mut deser = element.deserializer();
        let mut track = serde_path_to_error::Track::new();
        let result = if self.debug {
            let path_deser = serde_path_to_error::Deserializer::new(&mut deser, &mut track);
            Action::deserialize(path_deser)
        } else {
            Action::deserialize(&mut deser)
        };
        result.map_err(|error| ReplayError {
            kind: ReplayErrorKind::Json {
                error,
                path: self.debug.then(|| track.path()),
                context: Some(context),
            },
        })
    }
}

#[derive(Debug)]
pub struct TurnContent<'a> {
    player_id: u32,
    day: u32,
    actions: Vec<&'a [u8]>,
}

impl<'a> TurnContent<'a> {
    /// Read the turn at the start of `data`, with its length.
    fn read(data: &'a [u8]) -> Result<(Self, usize), ReplayError> {
        let invalid = || ReplayError {
            kind: ReplayErrorKind::InvalidTurnData { context: None },
        };
        let (player_id, day, content) = Self::read_header(data).ok_or_else(invalid)?;

        // The content is an array of the player and the day again, and the
        // array of the actions, each of them a string.
        let mut parser = PhpParser::new(content);
        let expect = |parser: &mut PhpParser<'a>, token| {
            if parser.read_token()? == token {
                Ok(())
            } else {
                Err(invalid())
            }
        };
        expect(&mut parser, PhpToken::Array { elements: 3 })?;
        for index in 0..2 {
            expect(&mut parser, PhpToken::Integer(index))?;
            let PhpToken::Integer(_) = parser.read_token()? else {
                return Err(invalid());
            };
        }
        expect(&mut parser, PhpToken::Integer(2))?;
        let PhpToken::Array { elements } = parser.read_token()? else {
            return Err(invalid());
        };
        let mut actions = Vec::new();
        for index in 0..elements {
            expect(&mut parser, PhpToken::Integer(index.into()))?;
            let PhpToken::String(action) = parser.read_token()? else {
                return Err(invalid());
            };
            actions.push(action.as_bytes());
        }
        expect(&mut parser, PhpToken::End)?;
        expect(&mut parser, PhpToken::End)?;

        let turn = TurnContent {
            player_id,
            day,
            actions,
        };
        Ok((turn, data.len() - content.len() + parser.position()))
    }

    /// Read the player and the day before a turn's content.
    fn read_header(data: &[u8]) -> Option<(u32, u32, &[u8])> {
        let (player_kind, data) = data.split_first_chunk::<2>()?;
        if player_kind != b"p:" {
            return None;
        }

        let player_id = data.iter().position(|&b| b == b'd')?;
        let (player_id, data) = data.split_at(player_id);
        let player_id = std::str::from_utf8(player_id.strip_suffix(b";")?).ok()?;
        let player_id = player_id.parse::<u32>().ok()?;

        let mut parser = PhpParser::new(data);

        let PhpToken::Float(day) = parser.read_token().ok()? else {
            return None;
        };

        let (array_kind, data) = data[parser.position()..].split_first_chunk::<2>()?;
        if array_kind != b"a:" {
            return None;
        }

        Some((player_id, day as u32, data))
    }

    pub fn player_id(&self) -> u32 {
        self.player_id
    }

    pub fn day(&self) -> u32 {
        self.day
    }

    pub fn actions(&self) -> impl Iterator<Item = ActionData<'a>> {
        self.actions.iter().map(|data| ActionData { data })
    }
}

#[derive(Debug)]
pub struct ActionData<'a> {
    data: &'a [u8],
}

impl<'a> ActionData<'a> {
    pub fn data(&self) -> &[u8] {
        self.data
    }

    pub fn deserializer(&self) -> serde_json::Deserializer<serde_json::de::SliceRead<'a>> {
        serde_json::Deserializer::from_slice(self.data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn gzip_members(members: &[&[u8]]) -> Vec<u8> {
        let mut data = Vec::new();
        for member in members {
            let mut encoder = flate2::write::GzEncoder::new(&mut data, flate2::Compression::fast());
            encoder.write_all(member).unwrap();
            encoder.finish().unwrap();
        }
        data
    }

    /// The bytes of the next game record.
    fn next_game<'a>(
        entries: &'a mut ReplayEntries<GameKind, &[u8]>,
    ) -> Result<Option<&'a [u8]>, ReplayError> {
        let record = entries.next_game(|deser| {
            serde::de::IgnoredAny::deserialize(deser)?;
            Ok(())
        })?;
        Ok(record.map(|((), data)| data))
    }

    #[test]
    fn packed_gzip_members_yield_all_game_records() {
        let first = b"O:4:\"Game\":1:{s:3:\"day\";i:1;}";
        let second = b"O:4:\"Game\":1:{s:3:\"day\";i:2;}";
        let third = b"O:4:\"Game\":1:{s:3:\"day\";i:3;}";
        let packed = [first.as_slice(), b"\n", second.as_slice(), b"\n"].concat();
        let data = gzip_members(&[&packed, b"", third]);
        let ReplayEntriesKind::Game(mut entries) =
            ReplayEntriesKind::classify(data.as_slice()).unwrap()
        else {
            panic!("expected game records");
        };
        for expected in [first, second, third] {
            assert_eq!(next_game(&mut entries).unwrap().unwrap(), expected);
        }
        assert!(next_game(&mut entries).unwrap().is_none());
    }

    #[test]
    fn packed_gzip_members_yield_all_turn_records() {
        let first = b"p:1;d:1;a:a:3:{i:0;i:1;i:1;i:1;i:2;a:1:{i:0;s:4:\"p:2;\";}}";
        let second = b"p:2;d:1;a:a:3:{i:0;i:2;i:1;i:1;i:2;a:1:{i:0;s:2:\"bb\";}}";
        let third = b"p:1;d:2;a:a:3:{i:0;i:1;i:1;i:2;i:2;a:1:{i:0;s:2:\"cc\";}}";
        let packed = [first.as_slice(), b"\n", second.as_slice(), b"\n"].concat();
        let data = gzip_members(&[&packed, third]);
        let ReplayEntriesKind::Turn(mut entries) =
            ReplayEntriesKind::classify(data.as_slice()).unwrap()
        else {
            panic!("expected turn records");
        };
        for (player, day, action) in [(1, 1, b"p:2;".as_slice()), (2, 1, b"bb"), (1, 2, b"cc")] {
            let turn = entries.next_turn().unwrap().unwrap();
            assert_eq!((turn.player_id(), turn.day()), (player, day));
            let actions = turn.actions().map(|action| action.data).collect::<Vec<_>>();
            assert_eq!(actions, [action]);
        }
        assert!(entries.next_turn().unwrap().is_none());
    }

    #[test]
    fn gzip_members_can_split_game_records() {
        let first = b"O:4:\"Game\":1:{s:3:\"day\";i:1;}";
        let second = b"O:4:\"Game\":1:{s:3:\"day\";i:2;}";
        let packed = [first.as_slice(), b"\n", second.as_slice()].concat();
        for split in 0..=packed.len() {
            let data = gzip_members(&[&packed[..split], &packed[split..]]);
            let ReplayEntriesKind::Game(mut entries) =
                ReplayEntriesKind::classify(data.as_slice()).unwrap()
            else {
                panic!("expected game records");
            };
            for expected in [first.as_slice(), second.as_slice()] {
                assert_eq!(
                    next_game(&mut entries).unwrap().unwrap(),
                    expected,
                    "gzip member boundary at {split}"
                );
            }
            assert!(next_game(&mut entries).unwrap().is_none());
        }
    }

    #[test]
    fn gzip_members_can_split_turn_records() {
        let first = b"p:1;d:1;a:a:3:{i:0;i:1;i:1;i:1;i:2;a:1:{i:0;s:4:\"p:2;\";}}";
        let second = b"p:2;d:1;a:a:3:{i:0;i:2;i:1;i:1;i:2;a:1:{i:0;s:2:\"bb\";}}";
        let packed = [first.as_slice(), b"\n", second.as_slice()].concat();
        for split in 0..=packed.len() {
            let data = gzip_members(&[&packed[..split], &packed[split..]]);
            let ReplayEntriesKind::Turn(mut entries) =
                ReplayEntriesKind::classify(data.as_slice()).unwrap()
            else {
                panic!("expected turn records");
            };
            for expected in [(1, b"p:2;".as_slice()), (2, b"bb")] {
                let turn = entries.next_turn().unwrap().unwrap();
                assert_eq!(
                    (turn.player_id(), turn.actions[0]),
                    expected,
                    "gzip member boundary at {split}"
                );
            }
            assert!(entries.next_turn().unwrap().is_none());
        }
    }

    #[test]
    fn packed_gzip_members_reject_invalid_trailing_records() {
        let first = b"O:4:\"Game\":1:{s:3:\"day\";i:1;}";
        let packed = [first.as_slice(), b"\nO:4:\"Game\":1:{"].concat();
        let data = gzip_members(&[&packed]);
        let ReplayEntriesKind::Game(mut entries) =
            ReplayEntriesKind::classify(data.as_slice()).unwrap()
        else {
            panic!("expected game records");
        };
        assert_eq!(next_game(&mut entries).unwrap().unwrap(), first);
        next_game(&mut entries).unwrap_err();
    }

    fn padded_game_stream(size: usize) -> Vec<u8> {
        let record = b"O:4:\"Game\":1:{s:3:\"day\";i:1;}";
        let mut data = gzip_members(&[record]);
        // Put padding in another member to verify that the limit spans members.
        let mut encoder = flate2::write::GzEncoder::new(&mut data, flate2::Compression::fast());
        std::io::copy(
            &mut std::io::repeat(b' ').take((size - record.len()) as u64),
            &mut encoder,
        )
        .unwrap();
        encoder.finish().unwrap();
        data
    }

    #[test]
    fn decompressed_streams_at_or_below_the_limit_are_complete() {
        for size in [MAX_DECOMPRESSED_BYTES - 1, MAX_DECOMPRESSED_BYTES] {
            let data = padded_game_stream(size);
            let ReplayEntriesKind::Game(mut entries) =
                ReplayEntriesKind::classify(data.as_slice()).unwrap()
            else {
                panic!("expected game records");
            };
            assert_eq!(
                next_game(&mut entries).unwrap().unwrap(),
                b"O:4:\"Game\":1:{s:3:\"day\";i:1;}"
            );
            assert_eq!(entries.data.len(), size);
            assert!(next_game(&mut entries).unwrap().is_none());
        }
    }

    #[test]
    fn oversized_decompressed_streams_fail_before_yielding_records() {
        let data = padded_game_stream(MAX_DECOMPRESSED_BYTES + 2);
        let ReplayEntriesKind::Game(mut entries) =
            ReplayEntriesKind::classify(data.as_slice()).unwrap()
        else {
            panic!("expected game records");
        };
        let error = next_game(&mut entries).unwrap_err();
        let ReplayErrorKind::Io(error) = error.kind else {
            panic!("expected an IO error");
        };
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(entries.data.len(), MAX_DECOMPRESSED_BYTES + 1);
    }

    #[test]
    fn array_placeholder_reports_missing_action_data() {
        for debug in [false, true] {
            let error = ReplayParser::new()
                .with_debug(debug)
                .parse_action(
                    &ActionData { data: b"Array" },
                    errors::DeserializationContext {
                        file_entry_index: 1,
                        entry_kind: errors::EntryKind::Turn {
                            turn_index: 12,
                            player_id: 1957720,
                            day: 7,
                            action_index: Some(185),
                        },
                    },
                )
                .unwrap_err();
            assert!(matches!(
                error.kind,
                ReplayErrorKind::MissingActionData { .. }
            ));
            assert_eq!(
                error.to_string(),
                "Missing action data at file[1] turn[12] (player=1957720, day=7) action[185]: the archive contains a PHP Array placeholder"
            );
        }
    }

    #[test]
    fn test_turn_header() {
        let data = b"p:3189812;d:11;a:HELLO_WORLD";
        let header = TurnContent::read_header(data).unwrap();
        assert_eq!(header, (3189812, 11, b"HELLO_WORLD".as_slice()));
    }

    #[test]
    fn a_turn_header_with_no_player_is_refused() {
        for data in [b"p:d:1;a:".as_slice(), b"p:;d:1;a:", b"p:12d:1;a:"] {
            assert_eq!(TurnContent::read_header(data), None, "{data:?}");
        }
    }

    #[test]
    fn test_turn_actions_with_multiple_entries() {
        let data =
            b"p:3189394;d:1;a:a:3:{i:0;i:3189394;i:1;i:1;i:2;a:3:{i:0;s:2:\"aa\";i:1;s:2:\"bb\";i:2;s:2:\"cc\";}}";
        let (turn, len) = TurnContent::read(data).unwrap();
        assert_eq!(len, data.len());
        let actions = turn
            .actions()
            .map(|action| action.data().to_vec())
            .collect::<Vec<_>>();

        assert_eq!(
            actions,
            vec![b"aa".to_vec(), b"bb".to_vec(), b"cc".to_vec()]
        );
    }

    #[test]
    fn turn_content_of_another_shape_is_refused() {
        for content in [
            b"a:2:{i:0;i:1;i:1;i:1;}".as_slice(),
            b"a:3:{i:0;i:1;i:1;a:0:{}i:2;a:0:{}}",
            b"a:3:{i:0;i:1;i:2;i:1;i:1;a:0:{}}",
            b"a:3:{i:0;i:1;i:1;i:1;i:2;i:3;}",
            b"a:3:{i:0;i:1;i:1;i:1;i:2;a:1:{i:0;i:1;}}",
            b"a:3:{i:0;i:1;i:1;i:1;i:2;a:1:{i:1;s:2:\"aa\";}}",
            b"a:3:{i:0;i:1;i:1;i:1;i:2;a:0:{i:0;s:2:\"aa\";}}",
        ] {
            let data = [b"p:1;d:1;a:".as_slice(), content].concat();
            let error = TurnContent::read(&data).unwrap_err();
            assert!(
                matches!(error.kind, ReplayErrorKind::InvalidTurnData { .. }),
                "{error}"
            );
        }
    }

    /// A zip of `contents`, deflated.
    fn zip(contents: &[u8]) -> Vec<u8> {
        let mut encoder =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(contents).unwrap();
        let deflated = encoder.finish().unwrap();
        let mut crc = flate2::Crc::new();
        crc.update(contents);

        // The version, flags, method, time, checksum and sizes of the one
        // file, which has a name of one byte.
        let mut header = vec![20, 0, 0, 0, 8, 0, 0, 0, 0, 0];
        header.extend_from_slice(&crc.sum().to_le_bytes());
        header.extend_from_slice(&(deflated.len() as u32).to_le_bytes());
        header.extend_from_slice(&(contents.len() as u32).to_le_bytes());
        header.extend_from_slice(&[1, 0, 0, 0]);

        let mut data = [b"PK\x03\x04", header.as_slice(), b"a", &deflated].concat();
        let directory = data.len() as u32;
        data.extend_from_slice(b"PK\x01\x02\x14\0");
        data.extend_from_slice(&header);
        data.extend_from_slice(&[0; 14]);
        data.push(b'a');
        let len = data.len() as u32 - directory;
        data.extend_from_slice(b"PK\x05\x06\0\0\0\0\x01\0\x01\0");
        data.extend_from_slice(&len.to_le_bytes());
        data.extend_from_slice(&directory.to_le_bytes());
        data.extend_from_slice(&[0, 0]);
        data
    }

    /// The error of a record that cannot be read names the record.
    #[test]
    fn a_record_that_cannot_be_read_is_named() {
        let turn = b"p:1;d:1;a:a:3:{i:0;i:1;i:1;i:1;i:2;a:0:{}}";
        for (records, words) in [
            (b"O:4:\"Game\":1:{".to_vec(), "PHP error at file[0] game[0]"),
            (
                [turn.as_slice(), b"\np:1;d:2;a:a:2:{}"].concat(),
                "Invalid turn data at file[0] turn[1]",
            ),
            (
                [turn.as_slice(), b"\np:1;d:2;a:a:3:{i:0;"].concat(),
                "PHP error at file[0] turn[1]",
            ),
        ] {
            for debug in [false, true] {
                let error = ReplayParser::new()
                    .with_debug(debug)
                    .parse(&zip(&gzip_members(&[&records])))
                    .unwrap_err()
                    .to_string();
                assert!(error.starts_with(words), "{error}");
            }
        }
    }
}
