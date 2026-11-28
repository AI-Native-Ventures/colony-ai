//! The Mac hands frames: what an agent and its owner's Mac say to each other.
//!
//! One request frame (agent to owner) and one response frame (owner to agent)
//! per tool call. Both are ephemeral relay events: the relay routes them
//! between the agent and its own owner, never stores them, and cannot read
//! them, because the content is NIP-44 encrypted between the two keys. The kind
//! numbers, tag names and JSON field names are the shared contract of the
//! cloud brain / Mac hands plan; do not change them here alone.

use nostr::nips::nip44;
use nostr::{Event, EventBuilder, Keys, Kind, PublicKey, Tag};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Request frame, agent to owner. Mirrors `KIND_MAC_HANDS_REQUEST` in buzz-core.
pub const KIND_MAC_HANDS_REQUEST: u16 = 24210;
/// Response frame, owner to agent. Mirrors `KIND_MAC_HANDS_RESPONSE`.
pub const KIND_MAC_HANDS_RESPONSE: u16 = 24211;

/// Frame schema version, the `v` field of both payloads.
pub const FRAME_VERSION: u32 = 1;

/// The tools the Mac lends, in the order they are listed. Same names and
/// arguments as `buzz-dev-mcp`.
pub const TOOLS: [&str; 4] = ["shell", "read_file", "str_replace", "view_image"];

/// Why a frame could not be built or read.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    /// NIP-44 refused to encrypt or decrypt.
    #[error("frame crypto failed: {0}")]
    Crypto(String),
    /// The payload was not the JSON the contract names.
    #[error("frame payload invalid: {0}")]
    Payload(String),
    /// A tag value was not valid.
    #[error("frame tag invalid: {0}")]
    Tag(String),
    /// The event could not be signed.
    #[error("frame signing failed: {0}")]
    Sign(String),
}

/// Plain content of a request frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RequestPayload {
    /// Frame schema version.
    pub v: u32,
    /// One of [`TOOLS`].
    pub tool: String,
    /// The `buzz-dev-mcp` tool arguments, unchanged.
    pub arguments: Value,
}

/// Why the Mac did not run a call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MacError {
    /// The turn was not started by the owner.
    RefusedNotOwner,
    /// Lending is switched off for this Mac.
    LendingOff,
    /// The owner pressed Stop.
    Stopped,
    /// The result was too big for one frame.
    TooLarge,
    /// The call ran and failed in a way the tool result cannot express.
    Failed,
}

/// Plain content of a response frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResponsePayload {
    /// The call ran: `result` is the MCP `CallToolResult`.
    Ok {
        /// Frame schema version.
        v: u32,
        /// Always `true`.
        ok: bool,
        /// MCP `CallToolResult`.
        result: Value,
    },
    /// The call did not run.
    Err {
        /// Frame schema version.
        v: u32,
        /// Always `false`.
        ok: bool,
        /// Machine name of the refusal.
        error: MacError,
        /// Words for the agent.
        #[serde(default)]
        message: String,
    },
}

/// A request ready to publish, with the id its answer will carry.
#[derive(Debug, Clone)]
pub struct BuiltRequest {
    /// The signed request event.
    pub event: Event,
    /// The `call` tag value.
    pub call_id: String,
}

/// Who a request is for and which turn it belongs to.
#[derive(Debug, Clone)]
pub struct RequestRoute<'a> {
    /// The owner's public key.
    pub owner: &'a PublicKey,
    /// The lending Mac's device id.
    pub device_id: &'a str,
    /// The event id of the owner message that started the turn.
    pub turn_event: &'a str,
}

fn tag(parts: [&str; 2]) -> Result<Tag, FrameError> {
    Tag::parse(parts).map_err(|e| FrameError::Tag(e.to_string()))
}

/// Builds and signs one request frame.
pub fn build_request(
    agent: &Keys,
    route: &RequestRoute<'_>,
    call_id: &str,
    payload: &RequestPayload,
) -> Result<BuiltRequest, FrameError> {
    let plain = serde_json::to_string(payload).map_err(|e| FrameError::Payload(e.to_string()))?;
    let content = nip44::encrypt(
        agent.secret_key(),
        route.owner,
        plain,
        nip44::Version::default(),
    )
    .map_err(|e| FrameError::Crypto(e.to_string()))?;
    let tags = vec![
        tag(["p", &route.owner.to_hex()])?,
        tag(["agent", &agent.public_key().to_hex()])?,
        tag(["device", route.device_id])?,
        tag(["turn_event", route.turn_event])?,
        tag(["call", call_id])?,
    ];
    let event = EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_REQUEST), content)
        .tags(tags)
        .sign_with_keys(agent)
        .map_err(|e| FrameError::Sign(e.to_string()))?;
    Ok(BuiltRequest {
        event,
        call_id: call_id.to_owned(),
    })
}

/// Value of the first tag named `name`.
pub fn tag_value<'a>(event: &'a Event, name: &str) -> Option<&'a str> {
    event.tags.iter().find_map(|t| {
        let parts = t.as_slice();
        (parts.first().map(String::as_str) == Some(name))
            .then(|| parts.get(1).map(String::as_str))
            .flatten()
    })
}

/// Reads a response frame addressed to `agent` for `call_id` from `owner`.
///
/// `Ok(None)` means the event is not the answer (another call, another kind,
/// another author). Anything not authored by the owner is never an answer, so a
/// stranger cannot forge a Mac result.
pub fn read_response(
    agent: &Keys,
    owner: &PublicKey,
    call_id: &str,
    event: &Event,
) -> Result<Option<ResponsePayload>, FrameError> {
    if event.kind != Kind::Custom(KIND_MAC_HANDS_RESPONSE)
        || event.pubkey != *owner
        || tag_value(event, "call") != Some(call_id)
    {
        return Ok(None);
    }
    let plain = nip44::decrypt(agent.secret_key(), owner, &event.content)
        .map_err(|e| FrameError::Crypto(e.to_string()))?;
    let payload: ResponsePayload =
        serde_json::from_str(&plain).map_err(|e| FrameError::Payload(e.to_string()))?;
    Ok(Some(payload))
}

/// Builds a response frame the way the Mac does. Used by tests and by any
/// in-process host; kept here so both sides share one definition.
pub fn build_response(
    owner: &Keys,
    agent: &PublicKey,
    device_id: &str,
    call_id: &str,
    payload: &ResponsePayload,
) -> Result<Event, FrameError> {
    let plain = serde_json::to_string(payload).map_err(|e| FrameError::Payload(e.to_string()))?;
    let content = nip44::encrypt(owner.secret_key(), agent, plain, nip44::Version::default())
        .map_err(|e| FrameError::Crypto(e.to_string()))?;
    EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_RESPONSE), content)
        .tags(vec![
            tag(["p", &agent.to_hex()])?,
            tag(["device", device_id])?,
            tag(["call", call_id])?,
        ])
        .sign_with_keys(owner)
        .map_err(|e| FrameError::Sign(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_carries_the_contract_tags_and_hides_its_content() {
        let agent = Keys::generate();
        let owner = Keys::generate();
        let route = RequestRoute {
            owner: &owner.public_key(),
            device_id: "dev-1",
            turn_event: &"ab".repeat(32),
        };
        let payload = RequestPayload {
            v: FRAME_VERSION,
            tool: "shell".into(),
            arguments: serde_json::json!({"command": "ls ~/Downloads"}),
        };
        let built = build_request(&agent, &route, "call-1", &payload).expect("build");
        let event = &built.event;
        assert_eq!(event.kind, Kind::Custom(24210));
        assert_eq!(
            tag_value(event, "p"),
            Some(owner.public_key().to_hex().as_str())
        );
        assert_eq!(
            tag_value(event, "agent"),
            Some(agent.public_key().to_hex().as_str())
        );
        assert_eq!(tag_value(event, "device"), Some("dev-1"));
        assert_eq!(
            tag_value(event, "turn_event"),
            Some("ab".repeat(32).as_str())
        );
        assert_eq!(tag_value(event, "call"), Some("call-1"));
        assert!(
            !event.content.contains("Downloads"),
            "content must be encrypted"
        );
        let plain = nip44::decrypt(owner.secret_key(), &agent.public_key(), &event.content)
            .expect("owner decrypts");
        assert_eq!(
            serde_json::from_str::<RequestPayload>(&plain).unwrap(),
            payload
        );
    }

    #[test]
    fn only_the_owner_can_answer_and_only_for_the_call() {
        let agent = Keys::generate();
        let owner = Keys::generate();
        let stranger = Keys::generate();
        let ok = ResponsePayload::Ok {
            v: 1,
            ok: true,
            result: serde_json::json!({"content": [], "isError": false}),
        };
        let from_owner =
            build_response(&owner, &agent.public_key(), "dev-1", "call-1", &ok).unwrap();
        let from_stranger =
            build_response(&stranger, &agent.public_key(), "dev-1", "call-1", &ok).unwrap();
        assert!(
            read_response(&agent, &owner.public_key(), "call-1", &from_owner)
                .unwrap()
                .is_some()
        );
        assert!(
            read_response(&agent, &owner.public_key(), "call-1", &from_stranger)
                .unwrap()
                .is_none()
        );
        assert!(
            read_response(&agent, &owner.public_key(), "call-2", &from_owner)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_refusal_round_trips() {
        let agent = Keys::generate();
        let owner = Keys::generate();
        let refusal = ResponsePayload::Err {
            v: 1,
            ok: false,
            error: MacError::RefusedNotOwner,
            message: "no".into(),
        };
        let event = build_response(&owner, &agent.public_key(), "d", "c", &refusal).unwrap();
        let read = read_response(&agent, &owner.public_key(), "c", &event)
            .unwrap()
            .unwrap();
        assert_eq!(read, refusal);
    }
}
