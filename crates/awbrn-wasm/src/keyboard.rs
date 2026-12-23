use bevy::input::keyboard::KeyCode;
use serde::Deserialize;

macro_rules! board_keys {
    ($($key:ident),* $(,)?) => {
        /// The keys the board reads, by their browser `KeyboardEvent.code`. The
        /// page sends no others, so a new shortcut needs its key listed here.
        #[derive(Clone, Copy, Debug, Deserialize, tsify::Tsify)]
        pub enum BoardKey {
            MetaLeft,
            MetaRight,
            $($key,)*
        }

        impl From<BoardKey> for KeyCode {
            fn from(key: BoardKey) -> Self {
                match key {
                    // Bevy's name for the Meta keys.
                    BoardKey::MetaLeft => Self::SuperLeft,
                    BoardKey::MetaRight => Self::SuperRight,
                    $(BoardKey::$key => Self::$key,)*
                }
            }
        }
    };
}

board_keys! {
    AltLeft,
    AltRight,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    ArrowUp,
    Backspace,
    ControlLeft,
    ControlRight,
    Digit0,
    Digit1,
    Digit2,
    Digit3,
    Digit4,
    Digit5,
    Digit6,
    Digit7,
    Digit8,
    Digit9,
    Enter,
    Equal,
    Escape,
    KeyA,
    KeyD,
    KeyE,
    KeyQ,
    KeyS,
    KeyW,
    KeyY,
    KeyZ,
    Minus,
    Numpad0,
    Numpad1,
    Numpad2,
    Numpad3,
    Numpad4,
    Numpad5,
    Numpad6,
    Numpad7,
    Numpad8,
    Numpad9,
    NumpadEnter,
    ShiftLeft,
    ShiftRight,
    Space,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::{IntoDeserializer, value::Error};
    use std::{fs, path::Path};

    fn check_keys_read_in(dir: &Path, read: &mut usize) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                check_keys_read_in(&path, read);
                continue;
            }
            let source = fs::read_to_string(&path).unwrap();
            for rest in source.split("KeyCode::").skip(1) {
                let end = rest.find(|c: char| !c.is_alphanumeric()).unwrap();
                let code = &rest[..end];
                // Tab walks the page's focus, so the page keeps it.
                if code == "Tab" {
                    continue;
                }
                let name = code.replace("Super", "Meta");
                let key = BoardKey::deserialize(name.as_str().into_deserializer())
                    .unwrap_or_else(|error: Error| panic!("{}: {error}", path.display()));
                assert_eq!(format!("{:?}", KeyCode::from(key)), code);
                *read += 1;
            }
        }
    }

    #[test]
    fn every_key_the_client_reads_is_a_board_key() {
        let client = Path::new(env!("CARGO_MANIFEST_DIR")).join("../awbrn-client/src");
        let mut read = 0;
        check_keys_read_in(&client, &mut read);
        assert!(read > 0);
    }
}
