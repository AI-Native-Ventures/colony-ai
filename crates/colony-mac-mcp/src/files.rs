//! The two small files the harness and the proxy share on a cloud machine.
//!
//! * `turn.json`: written by the harness (`buzz-acp`) before each turn with the
//!   event that started it and who wrote it. The proxy reads it on every call
//!   and refuses a call whose author is not the agent's owner.
//! * `mac-offline.json`: written by the proxy when a call finds the Mac off,
//!   read and removed by the harness after the turn so it can post the
//!   "Needs your Mac" card and record the wait durably.
//!
//! Both live in the run directory (`/data/run`, or `COLONY_MAC_RUN_DIR`). Writes
//! are atomic (temp file, then rename), so a reader never sees half a file.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Variable that overrides the run directory (tests and unusual images).
pub const RUN_DIR_VAR: &str = "COLONY_MAC_RUN_DIR";
/// Where a cloud machine keeps the files.
pub const DEFAULT_RUN_DIR: &str = "/data/run";
/// Name of the turn context file.
pub const TURN_FILE: &str = "turn.json";
/// Name of the offline marker file.
pub const OFFLINE_FILE: &str = "mac-offline.json";
/// Longest `need` kept, in characters.
pub const NEED_MAX_CHARS: usize = 200;

/// The run directory named by the environment.
pub fn run_dir_from_env() -> PathBuf {
    std::env::var(RUN_DIR_VAR)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map_or_else(|| PathBuf::from(DEFAULT_RUN_DIR), PathBuf::from)
}

/// The turn the agent is working on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnFile {
    /// Event id (hex) of the message that started the turn.
    pub turn_event: String,
    /// Pubkey (hex) of the person who wrote it. When a turn answers several
    /// messages from different people this is a person who is not the owner, so
    /// the turn never counts as the owner's.
    pub author: String,
}

/// A call that found the Mac off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineMarker {
    /// The turn's start event, copied from the turn file.
    pub turn_event: String,
    /// The `call` id of the frame that went unanswered (or was refused).
    pub call: String,
    /// Tool that was called.
    pub tool: String,
    /// One line, written by the model: what it needs from the Mac.
    pub need: Option<String>,
    /// Unix seconds.
    pub at: u64,
}

fn write_atomic(dir: &Path, name: &str, body: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let target = dir.join(name);
    let temp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    {
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(body)?;
        file.sync_all()?;
    }
    std::fs::rename(&temp, &target)
}

/// Writes the turn file.
pub fn write_turn_file(dir: &Path, turn: &TurnFile) -> std::io::Result<()> {
    let body = serde_json::to_vec(turn).map_err(std::io::Error::other)?;
    write_atomic(dir, TURN_FILE, &body)
}

/// Removes the turn file, so a call outside any turn is refused.
pub fn clear_turn_file(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(TURN_FILE));
}

/// Reads the turn file. `None` for a missing or unreadable file: the caller
/// refuses (fails closed).
pub fn read_turn_file(dir: &Path) -> Option<TurnFile> {
    let bytes = std::fs::read(dir.join(TURN_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Writes the offline marker (latest call wins).
pub fn write_offline_marker(dir: &Path, marker: &OfflineMarker) -> std::io::Result<()> {
    let body = serde_json::to_vec(marker).map_err(std::io::Error::other)?;
    write_atomic(dir, OFFLINE_FILE, &body)
}

/// Reads and removes the offline marker. A damaged file is removed and ignored.
pub fn take_offline_marker(dir: &Path) -> Option<OfflineMarker> {
    let path = dir.join(OFFLINE_FILE);
    let bytes = std::fs::read(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    serde_json::from_slice(&bytes).ok()
}

/// A model-written need, held to one short line.
pub fn clean_need(raw: &str) -> Option<String> {
    let line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return None;
    }
    Some(line.chars().take(NEED_MAX_CHARS).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_turn_file_round_trips_and_a_missing_one_reads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_turn_file(dir.path()).is_none());
        let turn = TurnFile {
            turn_event: "ab".repeat(32),
            author: "cd".repeat(32),
        };
        write_turn_file(dir.path(), &turn).unwrap();
        assert_eq!(read_turn_file(dir.path()), Some(turn));
        clear_turn_file(dir.path());
        assert!(read_turn_file(dir.path()).is_none());
    }

    #[test]
    fn the_offline_marker_is_taken_once() {
        let dir = tempfile::tempdir().unwrap();
        let marker = OfflineMarker {
            turn_event: "ab".repeat(32),
            call: "c1".into(),
            tool: "shell".into(),
            need: Some("your Downloads folder".into()),
            at: 7,
        };
        write_offline_marker(dir.path(), &marker).unwrap();
        assert_eq!(take_offline_marker(dir.path()), Some(marker));
        assert_eq!(take_offline_marker(dir.path()), None);
    }

    #[test]
    fn a_need_is_one_short_line() {
        assert_eq!(clean_need("  \n "), None);
        assert_eq!(
            clean_need("open my\nDownloads   folder").as_deref(),
            Some("open my Downloads folder")
        );
        assert_eq!(
            clean_need(&"x".repeat(500)).unwrap().chars().count(),
            NEED_MAX_CHARS
        );
    }
}
