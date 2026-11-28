//! Wire format of the Mac hands frames (plan "Shared interfaces").
//!
//! A cloud agent asks the owner's Mac to run one of the four `buzz-dev-mcp`
//! tools. The request and the answer are ephemeral relay events whose content
//! is NIP-44 encrypted between the agent key and the owner key, so the relay
//! routes them and cannot read them.

use nostr::nips::nip44::{self, Version};
use nostr::{Event, EventBuilder, Keys, Kind, PublicKey, Tag};
use serde::Deserialize;
use serde_json::{json, Value};

/// Agent -> owner: run one tool.
pub(crate) const KIND_MAC_HANDS_REQUEST: u16 = 24210;
/// Owner -> agent: the answer to one request.
pub(crate) const KIND_MAC_HANDS_RESPONSE: u16 = 24211;
/// Owner's Mac -> relay: "hands online" for one lent agent.
pub(crate) const KIND_MAC_HANDS_HEARTBEAT: u16 = 24212;
/// Owner-signed placement command.
pub(crate) const KIND_AGENT_PLACEMENT_ACTION: u16 = 47071;

/// Frame content schema version.
pub(crate) const FRAME_VERSION: u32 = 1;

/// The most JSON bytes one response frame carries (contract U6). NIP-44 holds
/// 65 535 bytes of plaintext; this leaves room for the envelope. A result that
/// does not fit is cut (shell) or refused (everything else): see [`fit_result`].
pub(crate) const MAX_RESULT_BYTES: usize = 60_000;

/// The last line of shell output that was cut to fit.
pub(crate) const TRUNCATION_LINE: &str = "[output truncated at 60000 bytes]";

/// Exact `too_large` messages (contract U6).
pub(crate) const TOO_LARGE_FILE: &str =
    "File is larger than 60 KB; read it in parts (offset and limit).";
pub(crate) const TOO_LARGE_IMAGE: &str = "Image is larger than 60 KB.";
pub(crate) const TOO_LARGE_OTHER: &str = "The result is larger than 60 KB.";

/// The tools the Mac lends. Same names and arguments as `buzz-dev-mcp`.
pub(crate) const LENT_TOOLS: [&str; 4] = ["shell", "read_file", "str_replace", "view_image"];

/// Why a call did not run or did not finish. The strings are the contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FrameError {
    /// The turn that asked was not started by the owner.
    RefusedNotOwner,
    /// Lending is off for this agent on this Mac.
    LendingOff,
    /// The owner pressed Stop while the call ran.
    Stopped,
    /// The result cannot travel in one frame.
    TooLarge,
    /// Anything else went wrong on the Mac.
    Failed,
}

impl FrameError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::RefusedNotOwner => "refused_not_owner",
            Self::LendingOff => "lending_off",
            Self::Stopped => "stopped",
            Self::TooLarge => "too_large",
            Self::Failed => "failed",
        }
    }
}

/// What the agent asked for, after decryption.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct RequestBody {
    pub(crate) v: u32,
    pub(crate) tool: String,
    #[serde(default)]
    pub(crate) arguments: Value,
}

/// The tags of a request, read once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RequestTags {
    pub(crate) p: String,
    pub(crate) agent: String,
    pub(crate) device: String,
    pub(crate) turn_event: String,
    pub(crate) call: String,
}

/// First value of the tag called `name`, if any.
pub(crate) fn tag_value<'a>(event: &'a Event, name: &str) -> Option<&'a str> {
    event.tags.iter().find_map(|tag| {
        let parts = tag.as_slice();
        if parts.first().map(String::as_str) == Some(name) {
            parts.get(1).map(String::as_str)
        } else {
            None
        }
    })
}

/// Reads the five request tags. `None` when any is missing.
pub(crate) fn request_tags(event: &Event) -> Option<RequestTags> {
    Some(RequestTags {
        p: tag_value(event, "p")?.to_ascii_lowercase(),
        agent: tag_value(event, "agent")?.to_ascii_lowercase(),
        device: tag_value(event, "device")?.to_string(),
        turn_event: tag_value(event, "turn_event")?.to_ascii_lowercase(),
        call: tag_value(event, "call")?.to_string(),
    })
}

/// `true` for a 64-character hex id.
pub(crate) fn is_hex_id(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Decrypts and reads a request body. The agent signed the event, so the key
/// pair is (owner secret, agent public).
pub(crate) fn decrypt_request(
    owner: &Keys,
    agent: &PublicKey,
    event: &Event,
) -> Result<RequestBody, String> {
    let plaintext = nip44::decrypt(owner.secret_key(), agent, &event.content)
        .map_err(|error| format!("could not decrypt the request: {error}"))?;
    let body: RequestBody = serde_json::from_str(&plaintext)
        .map_err(|error| format!("the request is not valid JSON: {error}"))?;
    if body.v != FRAME_VERSION {
        return Err(format!("unsupported frame version {}", body.v));
    }
    if !LENT_TOOLS.contains(&body.tool.as_str()) {
        return Err(format!("{} is not a tool this Mac lends", body.tool));
    }
    Ok(body)
}

/// The JSON a successful answer carries.
pub(crate) fn ok_body(result: &Value) -> Value {
    json!({ "v": FRAME_VERSION, "ok": true, "result": result })
}

/// The JSON a failed answer carries.
pub(crate) fn error_body(error: FrameError, message: &str) -> Value {
    json!({ "v": FRAME_VERSION, "ok": false, "error": error.code(), "message": message })
}

/// Builds the signed, encrypted answer to `request_event`.
pub(crate) fn build_response(
    owner: &Keys,
    agent: &PublicKey,
    device_id: &str,
    call_id: &str,
    body: &Value,
) -> Result<Event, String> {
    let plaintext = body.to_string();
    let ciphertext = nip44::encrypt(owner.secret_key(), agent, plaintext, Version::V2)
        .map_err(|error| format!("could not encrypt the answer: {error}"))?;
    EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_RESPONSE), ciphertext)
        .tags([
            Tag::public_key(*agent),
            parse_tag(["device", device_id])?,
            parse_tag(["call", call_id])?,
        ])
        .sign_with_keys(owner)
        .map_err(|error| format!("could not sign the answer: {error}"))
}

/// Builds the signed heartbeat for one lent agent.
pub(crate) fn build_heartbeat(
    owner: &Keys,
    agent_hex: &str,
    device_id: &str,
    device_name: &str,
) -> Result<Event, String> {
    EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_HEARTBEAT), "")
        .tags([
            parse_tag(["agent", agent_hex])?,
            parse_tag(["device", device_id])?,
            parse_tag(["device_name", device_name])?,
        ])
        .sign_with_keys(owner)
        .map_err(|error| format!("could not sign the heartbeat: {error}"))
}

/// Builds the signed command that turns lending off in the placement head:
/// one `setMacHands` with null, checked against `expected_generation`.
pub(crate) fn build_lending_off(
    owner: &Keys,
    agent_hex: &str,
    expected_generation: u64,
) -> Result<Event, String> {
    let content = json!({
        "schema": 1,
        "agent": agent_hex,
        "op": "setMacHands",
        "macHands": Value::Null,
        "expectedGeneration": expected_generation,
    });
    EventBuilder::new(
        Kind::Custom(KIND_AGENT_PLACEMENT_ACTION),
        content.to_string(),
    )
    .sign_with_keys(owner)
    .map_err(|error| format!("could not sign the placement command: {error}"))
}

/// Makes `result` of `tool` fit one frame, or gives the `too_large` message.
///
/// Only shell output is cut: text blocks are shortened at a character boundary
/// and the final line says so. `read_file` and `view_image` answer `too_large`
/// with their own words, so the agent reads in parts instead of getting a
/// silently partial file.
pub(crate) fn fit_result(tool: &str, result: &Value, limit: usize) -> Result<Value, &'static str> {
    if ok_body(result).to_string().len() <= limit {
        return Ok(result.clone());
    }
    match tool {
        "read_file" => return Err(TOO_LARGE_FILE),
        "view_image" => return Err(TOO_LARGE_IMAGE),
        "shell" => {}
        _ => return Err(TOO_LARGE_OTHER),
    }
    let all_text = result
        .get("content")
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks
                .iter()
                .all(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        });
    if !all_text {
        return Err(TOO_LARGE_OTHER);
    }
    let marker = format!("\n{TRUNCATION_LINE}");
    // Escaping can grow text, so shrink until the whole body fits.
    let mut budget = limit;
    for _ in 0..16 {
        budget = budget.saturating_sub(marker.len() + 256) * 3 / 4;
        let mut candidate = result.clone();
        let Some(blocks) = candidate.get_mut("content").and_then(Value::as_array_mut) else {
            return Err(TOO_LARGE_OTHER);
        };
        let mut remaining = budget;
        for block in blocks.iter_mut() {
            let Some(text) = block.get("text").and_then(Value::as_str) else {
                continue;
            };
            let take = floor_char_boundary(text, remaining.min(text.len()));
            let mut shortened = text[..take].to_string();
            if take < text.len() {
                shortened.push_str(&marker);
            }
            remaining = remaining.saturating_sub(take);
            block["text"] = Value::String(shortened);
        }
        if ok_body(&candidate).to_string().len() <= limit {
            return Ok(candidate);
        }
    }
    Err(TOO_LARGE_OTHER)
}

fn floor_char_boundary(text: &str, index: usize) -> usize {
    let mut index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn parse_tag<const N: usize>(parts: [&str; N]) -> Result<Tag, String> {
    Tag::parse(parts).map_err(|error| format!("invalid tag: {error}"))
}

#[cfg(test)]
#[path = "protocol_tests.rs"]
mod tests;
