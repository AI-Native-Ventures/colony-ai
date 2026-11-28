//! The durable list of agents whose lending is being turned off.
//!
//! Stop turns lending off with one `setMacHands` command. If that publish
//! fails, or the app quits before the head changes, the list is how the turn-off
//! is still owed after a restart (AGENTS.md review rule 1: a caught failure
//! leaves a durable retry record). It is one file for every community, keyed by
//! relay, because an agent's lending lives in the community it is placed in.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

const PENDING_FILE_NAME: &str = "mac-hands-pending-off.json";

/// The pending list of one relay.
#[derive(Debug, Clone)]
pub(crate) struct PendingFile {
    path: PathBuf,
    relay_key: String,
}

impl PendingFile {
    pub(crate) fn new(dir: &std::path::Path, relay_url: &str) -> Self {
        Self {
            path: dir.join(PENDING_FILE_NAME),
            relay_key: relay_url.trim().trim_end_matches('/').to_ascii_lowercase(),
        }
    }

    fn read_all(&self) -> BTreeMap<String, Vec<String>> {
        fs::read_to_string(&self.path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    /// The agents owed a turn-off on this relay. A missing or broken file is
    /// an empty list: the head still names this Mac and the next push from the
    /// interface shows it, but a turn-off the owner asked for is then lost, so
    /// a broken file is reported by the caller's log, not silently trusted.
    pub(crate) fn load(&self) -> Vec<String> {
        self.read_all().remove(&self.relay_key).unwrap_or_default()
    }

    /// Replaces this relay's list, keeping every other relay's, atomically.
    pub(crate) fn save(&self, agents: &[String]) -> Result<(), String> {
        let mut all = self.read_all();
        if agents.is_empty() {
            all.remove(&self.relay_key);
        } else {
            all.insert(self.relay_key.clone(), agents.to_vec());
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("could not create the app data folder: {error}"))?;
        }
        let json = serde_json::to_string(&all)
            .map_err(|error| format!("could not encode the turn-off list: {error}"))?;
        let temp = self.path.with_extension("json.tmp");
        fs::write(&temp, json).map_err(|error| format!("could not write the list: {error}"))?;
        fs::rename(&temp, &self.path)
            .map_err(|error| format!("could not replace the list: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("colony-mac-pending-{}-{}", std::process::id(), tag));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn the_list_survives_a_restart() {
        let dir = temp_dir("restart");
        let file = PendingFile::new(&dir, "wss://relay.example/");
        file.save(&["aa".to_string()]).unwrap();
        let again = PendingFile::new(&dir, "WSS://relay.example");
        assert_eq!(again.load(), vec!["aa".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn relays_do_not_share_a_list() {
        let dir = temp_dir("relays");
        PendingFile::new(&dir, "wss://a.example")
            .save(&["aa".to_string()])
            .unwrap();
        PendingFile::new(&dir, "wss://b.example")
            .save(&["bb".to_string()])
            .unwrap();
        assert_eq!(
            PendingFile::new(&dir, "wss://a.example").load(),
            vec!["aa".to_string()]
        );
        PendingFile::new(&dir, "wss://a.example").save(&[]).unwrap();
        assert!(PendingFile::new(&dir, "wss://a.example").load().is_empty());
        assert_eq!(
            PendingFile::new(&dir, "wss://b.example").load(),
            vec!["bb".to_string()]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_file_reads_as_empty() {
        let dir = temp_dir("broken");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(PENDING_FILE_NAME), "nope").unwrap();
        assert!(PendingFile::new(&dir, "wss://a.example").load().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
