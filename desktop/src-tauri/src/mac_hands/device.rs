//! This Mac's identity for Mac hands: a random id made once, and the
//! computer's name.
//!
//! Two Macs signed in to one owner key must not both answer a frame, so every
//! lending setting names one device id and every other device ignores frames
//! for it. The id lives in app data (`mac-device.json`) and never changes; the
//! name is re-read each launch so a renamed Mac shows its new name.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

const DEVICE_FILE_NAME: &str = "mac-device.json";
const MAX_NAME_CHARS: usize = 80;

/// What the settings screen and the relay show for this Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacDevice {
    /// Random UUID v4, `[A-Za-z0-9-]`, 36 characters.
    pub device_id: String,
    /// The Mac's computer name, 1 to 80 characters.
    pub device_name: String,
}

/// Where the id file lives.
pub(crate) fn device_file(dir: &Path) -> std::path::PathBuf {
    dir.join(DEVICE_FILE_NAME)
}

/// Reads the id file, making it first when it is missing or unreadable, and
/// refreshes the stored name from `name_source`.
///
/// A broken file is replaced, not trusted: a new id only means the owner turns
/// lending on again for this Mac, which is safer than guessing.
pub(crate) fn load_or_create(
    dir: &Path,
    name_source: impl FnOnce() -> Option<String>,
) -> Result<MacDevice, String> {
    let path = device_file(dir);
    let stored = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<MacDevice>(&text).ok())
        .filter(|device| valid_device_id(&device.device_id));
    let name = clean_name(name_source())
        .or_else(|| stored.as_ref().map(|device| device.device_name.clone()))
        .unwrap_or_else(|| "This Mac".to_string());
    let device = MacDevice {
        device_id: stored
            .as_ref()
            .map(|device| device.device_id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        device_name: name,
    };
    if stored.as_ref() != Some(&device) {
        fs::create_dir_all(dir)
            .map_err(|error| format!("could not create the app data folder: {error}"))?;
        let json = serde_json::to_string(&device)
            .map_err(|error| format!("could not encode the device file: {error}"))?;
        let temp = path.with_extension("json.tmp");
        fs::write(&temp, json)
            .map_err(|error| format!("could not write the device file: {error}"))?;
        fs::rename(&temp, &path)
            .map_err(|error| format!("could not replace the device file: {error}"))?;
    }
    Ok(device)
}

/// `1..=64` characters of `[A-Za-z0-9-]`, the relay's rule for a device id.
pub(crate) fn valid_device_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn clean_name(name: Option<String>) -> Option<String> {
    let name = name?;
    let trimmed: String = name.trim().chars().take(MAX_NAME_CHARS).collect();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// The computer's name: `scutil --get ComputerName` on a Mac, then the host
/// name.
pub(crate) fn system_computer_name() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(name) = run_for_name("scutil", &["--get", "ComputerName"]) {
            return Some(name);
        }
    }
    run_for_name("hostname", &[]).or_else(|| std::env::var("HOSTNAME").ok())
}

fn run_for_name(program: &str, args: &[&str]) -> Option<String> {
    let output = std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("colony-mac-device-{}-{}", std::process::id(), tag));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn the_id_is_made_once_and_kept() {
        let dir = temp_dir("kept");
        let first = load_or_create(&dir, || Some("Lerato's MacBook Pro".into())).unwrap();
        assert!(valid_device_id(&first.device_id));
        assert_eq!(first.device_name, "Lerato's MacBook Pro");
        let second = load_or_create(&dir, || Some("Lerato's MacBook Pro".into())).unwrap();
        assert_eq!(first, second);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_renamed_mac_keeps_its_id() {
        let dir = temp_dir("renamed");
        let first = load_or_create(&dir, || Some("Old name".into())).unwrap();
        let second = load_or_create(&dir, || Some("New name".into())).unwrap();
        assert_eq!(first.device_id, second.device_id);
        assert_eq!(second.device_name, "New name");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreadable_name_keeps_the_stored_one() {
        let dir = temp_dir("noname");
        let first = load_or_create(&dir, || Some("Kept".into())).unwrap();
        let second = load_or_create(&dir, || None).unwrap();
        assert_eq!(first, second);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_file_is_replaced_with_a_valid_one() {
        let dir = temp_dir("broken");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            device_file(&dir),
            "{\"deviceId\":\"bad id!\",\"deviceName\":\"x\"}",
        )
        .unwrap();
        let device = load_or_create(&dir, || Some("Mac".into())).unwrap();
        assert!(valid_device_id(&device.device_id));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_name_is_trimmed_and_capped() {
        let long = format!("  {}  ", "n".repeat(200));
        let name = clean_name(Some(long)).unwrap();
        assert_eq!(name.chars().count(), 80);
        assert_eq!(clean_name(Some("   ".into())), None);
    }

    #[test]
    fn the_file_uses_the_contract_field_names() {
        let dir = temp_dir("shape");
        load_or_create(&dir, || Some("Mac".into())).unwrap();
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(device_file(&dir)).unwrap()).unwrap();
        assert!(json.get("deviceId").is_some());
        assert_eq!(json["deviceName"], "Mac");
        let _ = fs::remove_dir_all(&dir);
    }
}
