//! Mac hands, harness side: the cloud machine borrows the owner's Mac.
//!
//! A cloud agent keeps its brain on its own machine. While the owner's Mac is
//! on, the agent's `mac__*` tools (the `colony-mac-mcp` proxy, see that crate)
//! run on it. This module is everything the harness adds around that:
//!
//! * **Owner-only.** The `mac` MCP server is attached only to a session started
//!   by a turn the owner wrote, and before every turn the harness writes the
//!   turn's author to `turn.json`; the proxy refuses any other author. A batch
//!   with even one message from somebody else is not the owner's turn.
//! * **Mac off.** A call that finds the Mac off leaves a marker; after the turn
//!   the harness posts one "Needs your Mac" card for the task and records the
//!   wait on the relay (`cloud_mac_waits`), so a returning Mac wakes the agent.
//! * **Mac back.** On boot the harness reads the waiting rows and feeds each
//!   original request back to the agent as a new turn. When that turn ends the
//!   card is edited to Done and the row is closed.
//!
//! Every relay write that fails is kept in `mac-wait-pending.json` on the
//! machine's volume and retried at boot and after every turn, so a hiccup never
//! loses a wait or leaves a card that never turns Done.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use colony_mac_mcp::files::{
    clear_turn_file, take_offline_marker, write_turn_file, OfflineMarker, TurnFile, RUN_DIR_VAR,
};
use nostr::{Event, EventId, Keys, PublicKey};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::acp::{EnvVar, McpServer};
use crate::queue::{self, FlushBatch, ThreadTags};

/// Name the proxy's tools are listed under; the agent sees `mac__shell` etc.
pub(crate) const MAC_SERVER_NAME: &str = "mac";
/// Program that serves the proxy (a Sprig personality in the cloud image).
pub(crate) const MAC_SERVER_COMMAND: &str = "colony-mac-mcp";
/// Value of the notice tag on the card that says the Mac is needed.
pub(crate) const NEEDS_MAC_NOTICE: &str = "needsMac";
/// Value of the notice tag once the task is finished.
pub(crate) const NEEDS_MAC_DONE_NOTICE: &str = "needsMacDone";
/// Value of the notice tag once the owner cancelled the task.
pub(crate) const NEEDS_MAC_CANCELLED_NOTICE: &str = "needsMacCancelled";
/// Tag of the owner message that cancels a waiting task, and its value.
pub(crate) const ACTION_TAG_NAME: &str = "colony_action";
pub(crate) const CANCEL_ACTION: &str = "cancelMacWait";
/// Body of the card once cancelled.
pub(crate) const CANCELLED_LINE: &str = "Cancelled";
/// The new message that tells the owner a waiting task is finished, when the
/// agent said nothing of its own.
pub(crate) const DONE_FALLBACK: &str = "Finished.";
/// Tag naming the relay row behind a card.
pub(crate) const WAIT_TAG_NAME: &str = "mac_wait";
/// Prompt tag of a request fed back to the agent when the Mac returns.
pub(crate) const MAC_BACK_TAG: &str =
    "mac_back: your owner's Mac is on again, finish this request now";
/// Owner-signed addressable event, `d` = wait id, content `{"v":1,"notify":bool}`:
/// whether the owner wants a notification when the task is done. No event means yes.
pub(crate) const KIND_MAC_WAIT_PREFS: u16 = 30683;
/// The card's promise.
pub(crate) const FINISH_LATER_LINE: &str = "I'll finish this when your Mac is back.";
/// The card's title when the model gave no need.
pub(crate) const NEEDS_MAC_TITLE: &str = "Needs your Mac";
/// Most boots that may resume one wait before it is left for the owner.
pub(crate) const MAX_RESUME_ATTEMPTS: u32 = 3;
/// Most failed relay writes kept for retry.
const MAX_PENDING: usize = 32;
/// Most characters of the agent's own words put on the Done card.
const DONE_TEXT_MAX_CHARS: usize = 1500;
/// Longest one relay call of this module may take.
const CALL_TIMEOUT: Duration = Duration::from_secs(8);
/// Most recent agent messages searched for a card.
const CARD_SEARCH_LIMIT: usize = 100;
/// Failed flushes after which a kept write is given up (and logged).
const MAX_PENDING_TRIES: u32 = 5;
const PENDING_FILE: &str = "mac-wait-pending.json";
const ATTEMPTS_FILE: &str = "mac-resume.json";

// ── what this machine lends ─────────────────────────────────────────────────

/// The Mac this agent borrows, from the boot environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MacLend {
    pub(crate) device_id: String,
    pub(crate) device_name: String,
}

impl MacLend {
    /// Reads `COLONY_MAC_HANDS_DEVICE` and `COLONY_MAC_HANDS_NAME`. `None` when
    /// either is missing or breaks the contract (device id 1..=64 of
    /// `[A-Za-z0-9-]`, name 1..=80 characters).
    pub(crate) fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let device_id = get("COLONY_MAC_HANDS_DEVICE")?.trim().to_owned();
        let device_name = get("COLONY_MAC_HANDS_NAME")?.trim().to_owned();
        let id_ok = (1..=64).contains(&device_id.len())
            && device_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-');
        let name_ok = (1..=80).contains(&device_name.chars().count());
        (id_ok && name_ok).then_some(Self {
            device_id,
            device_name,
        })
    }
}

// ── owner-only turns ────────────────────────────────────────────────────────

/// `true` only when `owner` is known and every event of the turn is theirs.
pub(crate) fn is_owner_turn<'a>(
    owner: Option<&PublicKey>,
    events: impl IntoIterator<Item = &'a Event>,
) -> bool {
    let Some(owner) = owner else { return false };
    let mut any = false;
    for event in events {
        any = true;
        if event.pubkey != *owner {
            return false;
        }
    }
    any
}

/// The turn file for a batch: the newest message starts the turn; the author is
/// the owner only when all of the batch is theirs, otherwise the first person
/// who is not.
pub(crate) fn turn_file_for(owner: Option<&PublicKey>, batch: &FlushBatch) -> Option<TurnFile> {
    let last = batch.events.last()?;
    let events = || batch.events.iter().chain(batch.cancelled_events.iter());
    let author = events()
        .map(|batched| batched.event.pubkey)
        .find(|pubkey| Some(pubkey) != owner)
        .or_else(|| owner.copied())
        .unwrap_or(last.event.pubkey);
    Some(TurnFile {
        turn_event: last.event.id.to_hex(),
        author: author.to_hex(),
    })
}

/// Everything needed to describe the `mac` MCP server of one session.
pub(crate) struct MacServerInputs<'a> {
    pub(crate) lend: &'a MacLend,
    pub(crate) agent_secret_bech32: String,
    pub(crate) relay_url: &'a str,
    pub(crate) owner_hex: &'a str,
    pub(crate) home_token: Option<&'a str>,
    pub(crate) run_dir: &'a Path,
}

/// Adds the `mac` server to a session's servers, only for an owner's turn. A
/// server a persona supplied under that name is always dropped first, so
/// nothing but this function can stand in for the owner's Mac.
pub(crate) fn with_mac_server(
    mut servers: Vec<McpServer>,
    owner_turn: bool,
    inputs: Option<&MacServerInputs<'_>>,
) -> Vec<McpServer> {
    servers.retain(|server| !server.name.eq_ignore_ascii_case(MAC_SERVER_NAME));
    let (true, Some(inputs)) = (owner_turn, inputs) else {
        return servers;
    };
    let mut env = vec![
        EnvVar {
            name: "BUZZ_RELAY_URL".into(),
            value: inputs.relay_url.to_owned(),
        },
        EnvVar {
            name: "BUZZ_PRIVATE_KEY".into(),
            value: inputs.agent_secret_bech32.clone(),
        },
        EnvVar {
            name: "BUZZ_ACP_AGENT_OWNER".into(),
            value: inputs.owner_hex.to_owned(),
        },
        EnvVar {
            name: "COLONY_MAC_HANDS_DEVICE".into(),
            value: inputs.lend.device_id.clone(),
        },
        EnvVar {
            name: "COLONY_MAC_HANDS_NAME".into(),
            value: inputs.lend.device_name.clone(),
        },
        EnvVar {
            name: RUN_DIR_VAR.into(),
            value: inputs.run_dir.to_string_lossy().into_owned(),
        },
    ];
    if let Some(token) = inputs.home_token.filter(|token| !token.is_empty()) {
        env.push(EnvVar {
            name: crate::cloud_boot::HOME_TOKEN_VAR.into(),
            value: token.to_owned(),
        });
    }
    servers.push(McpServer {
        name: MAC_SERVER_NAME.into(),
        command: MAC_SERVER_COMMAND.into(),
        args: vec![],
        env,
    });
    servers
}

// ── the turn being run ──────────────────────────────────────────────────────

/// What the harness remembers about a turn for the Mac, taken before it runs.
#[derive(Debug, Clone)]
pub(crate) struct TurnInfo {
    pub(crate) channel_id: Uuid,
    /// The request this turn belongs to: the thread root, or the message itself
    /// in a DM. A wait is keyed by it, so one request has one card.
    pub(crate) task_root: String,
    /// Where the card goes: into the request's thread.
    pub(crate) thread: ThreadTags,
    /// The newest message of the turn, the one written to `turn.json`.
    pub(crate) turn_event: String,
    /// `true` when the turn is a request fed back because the Mac returned.
    pub(crate) resumed: bool,
}

impl TurnInfo {
    pub(crate) fn for_batch(batch: &FlushBatch) -> Option<Self> {
        let last = batch.events.last()?;
        let task_root = batch
            .scope
            .root_event_id()
            .map(str::to_owned)
            .or_else(|| queue::parse_thread_tags(&last.event).root_event_id)
            .unwrap_or_else(|| last.event.id.to_hex());
        Some(Self {
            channel_id: batch.channel_id,
            task_root,
            thread: queue::parse_thread_tags(&last.event),
            turn_event: last.event.id.to_hex(),
            resumed: batch
                .events
                .iter()
                .any(|batched| batched.prompt_tag == MAC_BACK_TAG),
        })
    }
}

// ── relay seam ──────────────────────────────────────────────────────────────

/// One row of the relay's wait table, as the harness reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WaitRow {
    pub(crate) id: String,
    pub(crate) channel_id: Uuid,
    pub(crate) root_event: String,
    pub(crate) notice_event: Option<String>,
    pub(crate) need: String,
}

/// Everything the harness asks of the relay for the Mac. [`RestRelay`] is the
/// real one; tests use a fake.
pub(crate) trait MacRelay {
    /// Records a task waiting for the Mac; returns the row id.
    async fn create_wait(
        &self,
        channel_id: Uuid,
        root_event: &str,
        need: &str,
    ) -> Result<String, String>;
    /// Moves a row to `state` (the relay takes `resumed`, `done` or
    /// `cancelled`), optionally recording its card. A row that already ended
    /// another way, or no longer exists, counts as settled.
    async fn update_wait(
        &self,
        id: &str,
        state: &str,
        notice_event: Option<&str>,
    ) -> Result<(), String>;
    /// The rows still waiting for the Mac.
    async fn list_waiting(&self) -> Result<Vec<WaitRow>, String>;
    /// Posts the "Needs your Mac" card; returns its event id.
    async fn post_card(
        &self,
        channel_id: Uuid,
        thread: &ThreadTags,
        content: &str,
        wait_id: &str,
    ) -> Result<String, String>;
    /// Edits the card: `notice` is the new `colony_notice` value
    /// (`needsMacDone` or `needsMacCancelled`).
    async fn edit_card(
        &self,
        channel_id: Uuid,
        notice_event: &str,
        content: &str,
        wait_id: &str,
        notice: &str,
    ) -> Result<(), String>;
    /// Posts a plain message into the request's thread. With `notify_owner`
    /// (the owner's pubkey hex) it carries a `p` tag for the owner, which is what
    /// notifies on every device.
    async fn post_message(
        &self,
        channel_id: Uuid,
        thread: &ThreadTags,
        content: &str,
        notify_owner: Option<&str>,
    ) -> Result<(), String>;
    /// The owner's latest Notify me choice for `wait_id`; `None` when they made none.
    async fn wait_notify(&self, owner: &PublicKey, wait_id: &str) -> Result<Option<bool>, String>;
    /// The original request, by event id.
    async fn fetch_event(&self, event_id: &str) -> Result<Option<Event>, String>;
    /// The card the agent posted for `wait_id` in `channel_id`, found by its
    /// `mac_wait` tag. The relay cannot be told a card id while a row is still
    /// waiting, so a machine that restarted looks its card up again.
    async fn find_card(&self, channel_id: Uuid, wait_id: &str) -> Result<Option<String>, String>;
}

/// The real relay seam: the machine's REST client plus its home token.
pub(crate) struct RestRelay<'a> {
    pub(crate) rest: &'a crate::relay::RestClient,
}

impl RestRelay<'_> {
    fn waits_url(&self) -> String {
        format!(
            "{}/api/cloud-agents/{}/mac-waits",
            self.rest.base_url.trim_end_matches('/'),
            self.rest.keys.public_key().to_hex()
        )
    }

    fn token(&self) -> Result<String, String> {
        crate::cloud_boot::home_token().ok_or_else(|| "no home token".to_owned())
    }

    async fn json(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<serde_json::Value, CallFailure> {
        let response = request
            .bearer_auth(self.token().map_err(CallFailure::Other)?)
            .timeout(CALL_TIMEOUT)
            .send()
            .await
            .map_err(|e| CallFailure::Other(e.to_string()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(CallFailure::Status(status.as_u16()));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|e| CallFailure::Other(e.to_string()))?;
        if bytes.is_empty() {
            return Ok(serde_json::Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|e| CallFailure::Other(e.to_string()))
    }
}

/// Why one call to the relay's wait routes failed.
#[derive(Debug)]
enum CallFailure {
    /// The relay answered with this non-success status.
    Status(u16),
    /// The call did not complete.
    Other(String),
}

impl std::fmt::Display for CallFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Status(status) => write!(f, "relay answered {status}"),
            Self::Other(message) => f.write_str(message),
        }
    }
}

impl MacRelay for RestRelay<'_> {
    async fn create_wait(
        &self,
        channel_id: Uuid,
        root_event: &str,
        need: &str,
    ) -> Result<String, String> {
        let body = serde_json::json!({
            "channel": channel_id.to_string(),
            "rootEvent": root_event,
            "need": need,
        });
        let answer = self
            .json(self.rest.http.post(self.waits_url()).json(&body))
            .await
            .map_err(|e| e.to_string())?;
        answer
            .get("id")
            .and_then(|id| id.as_str())
            .map(str::to_owned)
            .ok_or_else(|| "relay answered without an id".to_owned())
    }

    async fn update_wait(
        &self,
        id: &str,
        state: &str,
        notice_event: Option<&str>,
    ) -> Result<(), String> {
        let mut body = serde_json::json!({ "state": state });
        if let Some(notice) = notice_event {
            body["noticeEvent"] = serde_json::json!(notice);
        }
        let sent = self
            .json(
                self.rest
                    .http
                    .post(format!("{}/{id}", self.waits_url()))
                    .json(&body),
            )
            .await;
        match sent {
            Ok(_) => Ok(()),
            // Gone, or ended another way (the owner cancelled it): nothing is
            // left to record, and asking again can never succeed.
            Err(CallFailure::Status(404 | 409)) => {
                tracing::info!(wait = id, state, "the relay has settled this wait already");
                Ok(())
            }
            Err(error) => Err(error.to_string()),
        }
    }

    async fn list_waiting(&self) -> Result<Vec<WaitRow>, String> {
        let answer = self
            .json(
                self.rest
                    .http
                    .get(format!("{}?state=waiting", self.waits_url())),
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(parse_wait_rows(&answer))
    }

    async fn post_card(
        &self,
        channel_id: Uuid,
        thread: &ThreadTags,
        content: &str,
        wait_id: &str,
    ) -> Result<String, String> {
        let event = build_card(&self.rest.keys, channel_id, thread, content, wait_id)?;
        let id = event.id.to_hex();
        tokio::time::timeout(CALL_TIMEOUT, self.rest.submit_event(&event))
            .await
            .map_err(|_| "card post timed out".to_owned())?
            .map_err(|e| e.to_string())?;
        Ok(id)
    }

    async fn edit_card(
        &self,
        channel_id: Uuid,
        notice_event: &str,
        content: &str,
        wait_id: &str,
        notice: &str,
    ) -> Result<(), String> {
        let event = build_card_edit(
            &self.rest.keys,
            channel_id,
            notice_event,
            content,
            wait_id,
            notice,
        )?;
        tokio::time::timeout(CALL_TIMEOUT, self.rest.submit_event(&event))
            .await
            .map_err(|_| "card edit timed out".to_owned())?
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn post_message(
        &self,
        channel_id: Uuid,
        thread: &ThreadTags,
        content: &str,
        notify_owner: Option<&str>,
    ) -> Result<(), String> {
        let mentions: Vec<&str> = notify_owner.into_iter().collect();
        let event = buzz_sdk::build_message(
            channel_id,
            content,
            thread_ref(thread).as_ref(),
            &mentions,
            false,
            &[],
            &[],
        )
        .map_err(|e| format!("build failed: {e}"))?
        .tags(crate::step_labels::current_tags())
        .sign_with_keys(&self.rest.keys)
        .map_err(|e| format!("sign failed: {e}"))?;
        tokio::time::timeout(CALL_TIMEOUT, self.rest.submit_event(&event))
            .await
            .map_err(|_| "message post timed out".to_owned())?
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn fetch_event(&self, event_id: &str) -> Result<Option<Event>, String> {
        let id = EventId::from_hex(event_id).map_err(|e| e.to_string())?;
        let answer = tokio::time::timeout(
            CALL_TIMEOUT,
            self.rest.query(&[nostr::Filter::new().id(id).limit(1)]),
        )
        .await
        .map_err(|_| "event lookup timed out".to_owned())?
        .map_err(|e| e.to_string())?;
        Ok(answer
            .as_array()
            .and_then(|events| events.first())
            .and_then(|value| serde_json::from_value::<Event>(value.clone()).ok())
            .filter(|event| event.id == id))
    }

    async fn find_card(&self, channel_id: Uuid, wait_id: &str) -> Result<Option<String>, String> {
        self.find_card_event(channel_id, wait_id).await
    }

    async fn wait_notify(&self, owner: &PublicKey, wait_id: &str) -> Result<Option<bool>, String> {
        let filter = nostr::Filter::new()
            .kind(nostr::Kind::Custom(KIND_MAC_WAIT_PREFS))
            .author(*owner)
            .pubkey(self.rest.keys.public_key())
            .identifier(wait_id)
            .limit(1);
        let answer = tokio::time::timeout(CALL_TIMEOUT, self.rest.query(&[filter]))
            .await
            .map_err(|_| "preference lookup timed out".to_owned())?
            .map_err(|e| e.to_string())?;
        Ok(notify_in_response(&answer, owner))
    }
}

/// The owner's Notify me choice from a `/query` answer: the newest preference
/// event they signed. Anything not signed by the owner is ignored.
pub(crate) fn notify_in_response(answer: &serde_json::Value, owner: &PublicKey) -> Option<bool> {
    answer
        .as_array()?
        .iter()
        .filter_map(|raw| serde_json::from_value::<Event>(raw.clone()).ok())
        .filter(|event| {
            event.pubkey == *owner && event.kind == nostr::Kind::Custom(KIND_MAC_WAIT_PREFS)
        })
        .max_by_key(|event| event.created_at)
        .and_then(|event| serde_json::from_str::<serde_json::Value>(&event.content).ok())
        .and_then(|content| content.get("notify").and_then(serde_json::Value::as_bool))
}

impl RestRelay<'_> {
    async fn find_card_event(
        &self,
        channel_id: Uuid,
        wait_id: &str,
    ) -> Result<Option<String>, String> {
        let filter = nostr::Filter::new()
            .kinds([
                nostr::Kind::Custom(buzz_core::kind::KIND_STREAM_MESSAGE as u16),
                nostr::Kind::Custom(buzz_core::kind::KIND_STREAM_MESSAGE_V2 as u16),
            ])
            .author(self.rest.keys.public_key())
            .custom_tags(
                nostr::SingleLetterTag::lowercase(nostr::Alphabet::H),
                [channel_id.to_string()],
            )
            .limit(CARD_SEARCH_LIMIT);
        let answer = tokio::time::timeout(CALL_TIMEOUT, self.rest.query(&[filter]))
            .await
            .map_err(|_| "card lookup timed out".to_owned())?
            .map_err(|e| e.to_string())?;
        Ok(card_in_response(&answer, wait_id))
    }
}

/// The id of the newest `needsMac` card for `wait_id` in a `/query` response.
pub(crate) fn card_in_response(answer: &serde_json::Value, wait_id: &str) -> Option<String> {
    answer
        .as_array()?
        .iter()
        .filter_map(|raw| serde_json::from_value::<Event>(raw.clone()).ok())
        .filter(|event| {
            let has = |name: &str, value: &str| {
                event.tags.iter().any(|tag| {
                    let parts = tag.as_slice();
                    parts.first().map(String::as_str) == Some(name)
                        && parts.get(1).map(String::as_str) == Some(value)
                })
            };
            has(crate::provider_failure::NOTICE_TAG_NAME, NEEDS_MAC_NOTICE)
                && has(WAIT_TAG_NAME, wait_id)
        })
        .max_by_key(|event| event.created_at)
        .map(|event| event.id.to_hex())
}

/// Reads the relay's list of waiting rows: a bare array or `{"waits": [...]}`,
/// camelCase fields. A row that does not parse is skipped, never fatal.
pub(crate) fn parse_wait_rows(answer: &serde_json::Value) -> Vec<WaitRow> {
    let rows = answer
        .get("waits")
        .and_then(|rows| rows.as_array())
        .or_else(|| answer.as_array());
    rows.into_iter()
        .flatten()
        .filter_map(|row| {
            let text = |names: &[&str]| {
                names
                    .iter()
                    .find_map(|name| row.get(*name).and_then(|v| v.as_str()))
                    .map(str::to_owned)
            };
            Some(WaitRow {
                id: text(&["id"])?,
                channel_id: Uuid::parse_str(&text(&["channel", "channelId"])?).ok()?,
                root_event: text(&["rootEvent", "root_event"])?,
                notice_event: text(&["noticeEvent", "notice_event"]).filter(|id| !id.is_empty()),
                need: text(&["need"]).unwrap_or_default(),
            })
        })
        .collect()
}

// ── cancel ──────────────────────────────────────────────────────────────────

/// An owner message that cancels a waiting task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CancelRequest {
    pub(crate) wait_id: String,
    /// The card, from the message's reply tag.
    pub(crate) notice_event: Option<String>,
}

/// Reads a Cancel press: a chat message written by the owner, tagged
/// `["colony_action","cancelMacWait"]` and `["mac_wait", id]`. Anyone else's
/// message with those tags is an ordinary message, never a cancel.
pub(crate) fn parse_cancel(event: &Event, owner: &PublicKey) -> Option<CancelRequest> {
    if event.pubkey != *owner {
        return None;
    }
    let value = |name: &str| {
        event.tags.iter().find_map(|tag| {
            let parts = tag.as_slice();
            (parts.first().map(String::as_str) == Some(name))
                .then(|| parts.get(1).cloned())
                .flatten()
        })
    };
    if value(ACTION_TAG_NAME).as_deref() != Some(CANCEL_ACTION) {
        return None;
    }
    let wait_id = value(WAIT_TAG_NAME).filter(|id| !id.is_empty() && id.len() <= 64)?;
    let notice_event = event.tags.iter().find_map(|tag| {
        let parts = tag.as_slice();
        (parts.first().map(String::as_str) == Some("e")
            && parts.get(3).map(String::as_str) == Some("reply"))
        .then(|| parts.get(1).cloned())
        .flatten()
        .filter(|id| EventId::from_hex(id).is_ok())
    });
    Some(CancelRequest {
        wait_id,
        notice_event,
    })
}

// ── cards ───────────────────────────────────────────────────────────────────

/// Body of the "Needs your Mac" card: what is needed, then the promise.
pub(crate) fn needs_mac_content(need: Option<&str>) -> String {
    format!(
        "{}\n{FINISH_LATER_LINE}",
        need.filter(|need| !need.trim().is_empty())
            .unwrap_or(NEEDS_MAC_TITLE)
    )
}

/// Body of the Done card: when the Mac came back, then what the agent finished.
pub(crate) fn done_content(now_unix: u64, agent_words: &str) -> String {
    let minutes = (now_unix / 60) % (24 * 60);
    let mut content = format!(
        "Your Mac came back at {:02}:{:02} UTC.",
        minutes / 60,
        minutes % 60
    );
    let words = agent_words.trim();
    if !words.is_empty() {
        let kept: String = words.chars().take(DONE_TEXT_MAX_CHARS).collect();
        content.push('\n');
        content.push_str(&kept);
        if words.chars().count() > DONE_TEXT_MAX_CHARS {
            content.push_str("...");
        }
    }
    content
}

fn tag(parts: [&str; 2]) -> Result<nostr::Tag, String> {
    nostr::Tag::parse(parts).map_err(|e| format!("tag failed: {e}"))
}

/// The thread a reply into `thread` carries, when there is one.
fn thread_ref(thread: &ThreadTags) -> Option<buzz_sdk::ThreadRef> {
    let root = thread.root_event_id.as_deref()?;
    let root_id = EventId::from_hex(root).ok()?;
    let parent_id = thread
        .parent_event_id
        .as_deref()
        .and_then(|p| EventId::from_hex(p).ok())
        .unwrap_or(root_id);
    Some(buzz_sdk::ThreadRef {
        root_event_id: root_id,
        parent_event_id: parent_id,
    })
}

/// The signed card message, threaded under the request.
pub(crate) fn build_card(
    keys: &Keys,
    channel_id: Uuid,
    thread: &ThreadTags,
    content: &str,
    wait_id: &str,
) -> Result<Event, String> {
    buzz_sdk::build_message(
        channel_id,
        content,
        thread_ref(thread).as_ref(),
        &[],
        false,
        &[],
        &[],
    )
    .map_err(|e| format!("build failed: {e}"))?
    .tags([
        tag([crate::provider_failure::NOTICE_TAG_NAME, NEEDS_MAC_NOTICE])?,
        tag([WAIT_TAG_NAME, wait_id])?,
    ])
    .sign_with_keys(keys)
    .map_err(|e| format!("sign failed: {e}"))
}

/// The signed edit that turns the card into its Done or Cancelled form.
pub(crate) fn build_card_edit(
    keys: &Keys,
    channel_id: Uuid,
    notice_event: &str,
    content: &str,
    wait_id: &str,
    notice: &str,
) -> Result<Event, String> {
    let target = EventId::from_hex(notice_event).map_err(|e| format!("card id invalid: {e}"))?;
    buzz_sdk::build_edit(channel_id, target, content)
        .map_err(|e| format!("build failed: {e}"))?
        .tags([
            tag([crate::provider_failure::NOTICE_TAG_NAME, notice])?,
            tag([WAIT_TAG_NAME, wait_id])?,
        ])
        .sign_with_keys(keys)
        .map_err(|e| format!("sign failed: {e}"))
}

// ── durable retry ───────────────────────────────────────────────────────────

/// A relay write that has not gone through yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub(crate) enum PendingOp {
    /// No row yet: create it, post the card, record the card.
    #[serde(rename_all = "camelCase")]
    Register {
        channel_id: Uuid,
        task_root: String,
        thread_root: Option<String>,
        thread_parent: Option<String>,
        need: Option<String>,
    },
    /// The row exists; the card is not posted yet.
    #[serde(rename_all = "camelCase")]
    PostCard {
        id: String,
        channel_id: Uuid,
        task_root: String,
        thread_root: Option<String>,
        thread_parent: Option<String>,
        need: Option<String>,
    },
    /// The row's state (and card) is not recorded yet.
    #[serde(rename_all = "camelCase")]
    Update {
        id: String,
        state: String,
        notice_event: Option<String>,
    },
    /// The card still says "Needs your Mac" for a finished task.
    #[serde(rename_all = "camelCase")]
    FinishCard {
        id: String,
        channel_id: Uuid,
        notice_event: String,
        content: String,
        thread_root: Option<String>,
        thread_parent: Option<String>,
        result: String,
        #[serde(default)]
        notify_owner: Option<String>,
    },
    /// The finished task's result is not posted yet (the message that notifies).
    #[serde(rename_all = "camelCase")]
    PostResult {
        id: String,
        channel_id: Uuid,
        thread_root: Option<String>,
        thread_parent: Option<String>,
        result: String,
        notice_event: Option<String>,
        #[serde(default)]
        notify_owner: Option<String>,
    },
    /// The owner cancelled: the card still says "Needs your Mac".
    #[serde(rename_all = "camelCase")]
    CancelCard {
        id: String,
        channel_id: Uuid,
        notice_event: String,
    },
}

/// A kept write and how many flushes it has failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Kept {
    op: PendingOp,
    #[serde(default)]
    tries: u32,
}

fn read_pending(dir: &Path) -> Vec<Kept> {
    std::fs::read(dir.join(PENDING_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_pending(dir: &Path, ops: &[Kept]) -> std::io::Result<()> {
    let path = dir.join(PENDING_FILE);
    if ops.is_empty() {
        return match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
    }
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".{PENDING_FILE}.tmp"));
    std::fs::write(
        &temp,
        serde_json::to_vec(ops).map_err(std::io::Error::other)?,
    )?;
    std::fs::rename(temp, path)
}

// ── runtime state ───────────────────────────────────────────────────────────

/// A wait this process knows about.
#[derive(Debug, Clone)]
struct ActiveWait {
    id: String,
    notice_event: Option<String>,
}

/// What the harness keeps for the Mac while it runs.
pub(crate) struct MacHands {
    pub(crate) lend: MacLend,
    pub(crate) owner: PublicKey,
    pub(crate) run_dir: PathBuf,
    active: Mutex<HashMap<String, ActiveWait>>,
}

impl MacHands {
    pub(crate) fn new(lend: MacLend, owner: PublicKey, run_dir: PathBuf) -> Self {
        Self {
            lend,
            owner,
            run_dir,
            active: Mutex::new(HashMap::new()),
        }
    }

    fn active(&self) -> std::sync::MutexGuard<'_, HashMap<String, ActiveWait>> {
        self.active.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Writes `turn.json` for the turn about to run.
    pub(crate) fn begin_turn(&self, batch: &FlushBatch) {
        let Some(turn) = turn_file_for(Some(&self.owner), batch) else {
            return;
        };
        if let Err(error) = write_turn_file(&self.run_dir, &turn) {
            // Without the file the proxy refuses every call: fail closed.
            tracing::warn!(%error, "could not write the Mac turn file; Mac tools are refused this turn");
        }
    }

    /// Removes `turn.json`: no turn is running, so no call may reach the Mac.
    pub(crate) fn end_turn(&self) {
        clear_turn_file(&self.run_dir);
    }

    /// The server inputs for a new session.
    pub(crate) fn server_inputs<'a>(
        &'a self,
        keys: &Keys,
        relay_url: &'a str,
        owner_hex: &'a str,
        home_token: Option<&'a str>,
    ) -> MacServerInputs<'a> {
        use nostr::ToBech32;
        MacServerInputs {
            lend: &self.lend,
            // Encoding a valid secret key as bech32 cannot fail.
            agent_secret_bech32: keys.secret_key().to_bech32().unwrap_or_default(),
            relay_url,
            owner_hex,
            home_token,
            run_dir: &self.run_dir,
        }
    }

    /// Settles a finished turn: a Mac-off marker becomes a card and a wait, a
    /// resumed request that finished becomes Done. `agent_words` is the agent's
    /// final message of the turn. Never fails the turn.
    pub(crate) async fn after_turn<R: MacRelay>(
        &self,
        relay: &R,
        info: &TurnInfo,
        agent_words: &str,
        now_unix: u64,
    ) {
        self.flush_pending(relay).await;
        let marker = take_offline_marker(&self.run_dir);
        let marker = match marker {
            Some(marker) if marker.turn_event == info.turn_event => Some(marker),
            Some(stale) => {
                tracing::debug!(call = %stale.call, "dropping a Mac-off marker of another turn");
                None
            }
            None => None,
        };
        let known = self.active().get(&info.task_root).cloned();
        match (marker, known) {
            // The Mac is off again for a request that already has its card:
            // the card stays, the row stays waiting.
            (Some(_), Some(_)) => {}
            (Some(marker), None) => self.register(relay, info, &marker).await,
            (None, Some(wait)) if info.resumed => {
                self.finish(relay, info, wait, agent_words, now_unix).await;
            }
            (None, _) => {}
        }
    }

    async fn register<R: MacRelay>(&self, relay: &R, info: &TurnInfo, marker: &OfflineMarker) {
        let op = PendingOp::Register {
            channel_id: info.channel_id,
            task_root: info.task_root.clone(),
            thread_root: info.thread.root_event_id.clone(),
            thread_parent: info.thread.parent_event_id.clone(),
            need: marker.need.clone(),
        };
        self.run_and_keep(relay, op).await;
    }

    async fn finish<R: MacRelay>(
        &self,
        relay: &R,
        info: &TurnInfo,
        wait: ActiveWait,
        agent_words: &str,
        now_unix: u64,
    ) {
        let content = done_content(now_unix, agent_words);
        // A machine that restarted since the card was posted does not know its
        // id (the relay cannot hold it while the row waits): look it up.
        let notice = match wait.notice_event.clone() {
            Some(notice) => Some(notice),
            None => match relay.find_card(info.channel_id, &wait.id).await {
                Ok(found) => found,
                Err(error) => {
                    tracing::warn!(%error, wait = %wait.id, "could not look up the Needs your Mac card");
                    None
                }
            },
        };
        let words = agent_words.trim();
        let result: String = if words.is_empty() {
            DONE_FALLBACK.to_owned()
        } else {
            words.chars().take(DONE_TEXT_MAX_CHARS).collect()
        };
        let thread_root = info.thread.root_event_id.clone();
        let thread_parent = info.thread.parent_event_id.clone();
        // Notify me is on unless the owner switched it off for this wait. A
        // lookup that fails keeps the default: a missed result is worse than an
        // extra ping.
        let notify = match relay.wait_notify(&self.owner, &wait.id).await {
            Ok(choice) => choice.unwrap_or(true),
            Err(error) => {
                tracing::warn!(%error, wait = %wait.id, "could not read the Notify me choice; notifying");
                true
            }
        };
        let notify_owner = notify.then(|| self.owner.to_hex());
        let op = match notice {
            Some(notice_event) => PendingOp::FinishCard {
                id: wait.id.clone(),
                channel_id: info.channel_id,
                notice_event,
                content,
                thread_root,
                thread_parent,
                result,
                notify_owner,
            },
            None => PendingOp::PostResult {
                id: wait.id.clone(),
                channel_id: info.channel_id,
                thread_root,
                thread_parent,
                result,
                notice_event: None,
                notify_owner,
            },
        };
        self.active().remove(&info.task_root);
        let _ = std::fs::remove_file(self.run_dir.join(ATTEMPTS_FILE));
        self.run_and_keep(relay, op).await;
    }

    /// Runs `op` once; whatever is left of it is kept for the next retry.
    async fn run_and_keep<R: MacRelay>(&self, relay: &R, op: PendingOp) {
        if let Some(left) = self.run_op(relay, op).await {
            let mut ops = read_pending(&self.run_dir);
            ops.push(Kept { op: left, tries: 0 });
            if ops.len() > MAX_PENDING {
                let drop = ops.len() - MAX_PENDING;
                ops.drain(..drop);
            }
            if let Err(error) = write_pending(&self.run_dir, &ops) {
                tracing::error!(%error, "could not keep a failed Mac wait write for retry");
            }
        }
    }

    /// Retries every kept write. Boot and every turn end call this.
    pub(crate) async fn flush_pending<R: MacRelay>(&self, relay: &R) {
        let ops = read_pending(&self.run_dir);
        if ops.is_empty() {
            return;
        }
        let mut left = Vec::new();
        for kept in ops {
            let tries = kept.tries + 1;
            if let Some(rest) = self.run_op(relay, kept.op).await {
                if tries >= MAX_PENDING_TRIES {
                    // A terminal state, not an endless loop: say so and let go.
                    tracing::error!(
                        ?rest,
                        tries,
                        "giving up on a Mac wait write the relay keeps refusing"
                    );
                } else {
                    left.push(Kept { op: rest, tries });
                }
            }
        }
        if let Err(error) = write_pending(&self.run_dir, &left) {
            tracing::error!(%error, "could not update the kept Mac wait writes");
        }
    }

    /// Takes one write as far as it goes. `None` means it is finished;
    /// `Some(rest)` is what still has to happen.
    async fn run_op<R: MacRelay>(&self, relay: &R, op: PendingOp) -> Option<PendingOp> {
        let mut op = op;
        loop {
            // Each arm finishes its relay call in a statement of its own before
            // it moves or replaces `op`, so no borrow of `op` is still alive.
            match op.clone() {
                PendingOp::Register {
                    channel_id,
                    task_root,
                    thread_root,
                    thread_parent,
                    need,
                } => {
                    let created = relay
                        .create_wait(
                            channel_id,
                            &task_root,
                            need.as_deref().unwrap_or(NEEDS_MAC_TITLE),
                        )
                        .await;
                    match created {
                        Ok(id) => {
                            self.active().insert(
                                task_root.clone(),
                                ActiveWait {
                                    id: id.clone(),
                                    notice_event: None,
                                },
                            );
                            op = PendingOp::PostCard {
                                id,
                                channel_id,
                                task_root,
                                thread_root,
                                thread_parent,
                                need,
                            };
                        }
                        Err(error) => {
                            tracing::warn!(%error, "could not record the wait for the Mac; keeping it for retry");
                            return Some(op);
                        }
                    }
                }
                PendingOp::PostCard {
                    id,
                    channel_id,
                    task_root,
                    thread_root,
                    thread_parent,
                    need,
                } => {
                    let thread = ThreadTags {
                        root_event_id: thread_root,
                        parent_event_id: thread_parent,
                        mentioned_pubkeys: vec![],
                    };
                    let content = needs_mac_content(need.as_deref());
                    let posted = relay.post_card(channel_id, &thread, &content, &id).await;
                    match posted {
                        Ok(notice) => {
                            // The relay takes a card id only with a final state, so
                            // the row stays as it is; a restarted machine finds the
                            // card again by its `mac_wait` tag (see `finish`).
                            if let Some(wait) = self.active().get_mut(&task_root) {
                                wait.notice_event = Some(notice);
                            }
                            return None;
                        }
                        Err(error) => {
                            tracing::warn!(%error, "could not post the Needs your Mac card; keeping it for retry");
                            return Some(op);
                        }
                    }
                }
                PendingOp::Update {
                    id,
                    state,
                    notice_event,
                } => {
                    let updated = relay
                        .update_wait(&id, &state, notice_event.as_deref())
                        .await;
                    return match updated {
                        Ok(()) => None,
                        Err(error) => {
                            tracing::warn!(%error, "could not record the wait state; keeping it for retry");
                            Some(op)
                        }
                    };
                }
                PendingOp::FinishCard {
                    id,
                    channel_id,
                    notice_event,
                    content,
                    thread_root,
                    thread_parent,
                    result,
                    notify_owner,
                } => {
                    let edited = relay
                        .edit_card(
                            channel_id,
                            &notice_event,
                            &content,
                            &id,
                            NEEDS_MAC_DONE_NOTICE,
                        )
                        .await;
                    match edited {
                        Ok(()) => {
                            op = PendingOp::PostResult {
                                id,
                                channel_id,
                                thread_root,
                                thread_parent,
                                result,
                                notice_event: Some(notice_event),
                                notify_owner,
                            };
                        }
                        Err(error) => {
                            tracing::warn!(%error, "could not turn the card to Done; keeping it for retry");
                            return Some(op);
                        }
                    }
                }
                PendingOp::PostResult {
                    id,
                    channel_id,
                    thread_root,
                    thread_parent,
                    result,
                    notice_event,
                    notify_owner,
                } => {
                    let thread = ThreadTags {
                        root_event_id: thread_root,
                        parent_event_id: thread_parent,
                        mentioned_pubkeys: vec![],
                    };
                    let posted = relay
                        .post_message(channel_id, &thread, &result, notify_owner.as_deref())
                        .await;
                    match posted {
                        Ok(()) => {
                            op = PendingOp::Update {
                                id,
                                state: "done".into(),
                                notice_event,
                            };
                        }
                        Err(error) => {
                            tracing::warn!(%error, "could not post the result of a task that waited for the Mac; keeping it for retry");
                            return Some(op);
                        }
                    }
                }
                PendingOp::CancelCard {
                    id,
                    channel_id,
                    notice_event,
                } => {
                    let edited = relay
                        .edit_card(
                            channel_id,
                            &notice_event,
                            CANCELLED_LINE,
                            &id,
                            NEEDS_MAC_CANCELLED_NOTICE,
                        )
                        .await;
                    match edited {
                        Ok(()) => {
                            op = PendingOp::Update {
                                id,
                                state: "cancelled".into(),
                                notice_event: Some(notice_event),
                            };
                        }
                        Err(error) => {
                            tracing::warn!(%error, "could not turn the card to Cancelled; keeping it for retry");
                            return Some(op);
                        }
                    }
                }
            }
        }
    }

    /// The owner pressed Cancel: close the row, turn the card to Cancelled, post
    /// nothing else. The task is forgotten here too, so a turn that is still
    /// running for it cannot turn the card back to Done.
    pub(crate) async fn cancel_wait<R: MacRelay>(
        &self,
        relay: &R,
        channel_id: Uuid,
        request: &CancelRequest,
    ) {
        self.active().retain(|_, wait| wait.id != request.wait_id);
        let notice = match request.notice_event.clone() {
            Some(notice) => Some(notice),
            None => match relay.find_card(channel_id, &request.wait_id).await {
                Ok(found) => found,
                Err(error) => {
                    tracing::warn!(%error, wait = %request.wait_id, "could not look up the card to cancel");
                    None
                }
            },
        };
        let op = match notice {
            Some(notice_event) => PendingOp::CancelCard {
                id: request.wait_id.clone(),
                channel_id,
                notice_event,
            },
            None => PendingOp::Update {
                id: request.wait_id.clone(),
                state: "cancelled".into(),
                notice_event: None,
            },
        };
        self.run_and_keep(relay, op).await;
    }

    /// Boot: the waiting rows, as requests to feed back to the agent. A row
    /// whose request cannot be fetched, or that was tried too often, is left
    /// waiting and reported in the log.
    pub(crate) async fn resume_on_boot<R: MacRelay>(&self, relay: &R) -> Vec<ResumeItem> {
        self.flush_pending(relay).await;
        let rows = match relay.list_waiting().await {
            Ok(rows) => rows,
            Err(error) => {
                tracing::warn!(%error, "could not read the tasks waiting for the Mac");
                return vec![];
            }
        };
        let mut items = Vec::new();
        for row in rows {
            let attempts = bump_attempts(&self.run_dir, &row.id);
            if attempts > MAX_RESUME_ATTEMPTS {
                tracing::warn!(wait = %row.id, attempts, "a task waiting for the Mac was tried too often; leaving it");
                continue;
            }
            let event = match relay.fetch_event(&row.root_event).await {
                Ok(Some(event)) => event,
                Ok(None) => {
                    tracing::warn!(wait = %row.id, "the request of a waiting task is gone; leaving it");
                    continue;
                }
                Err(error) => {
                    tracing::warn!(wait = %row.id, %error, "could not fetch the request of a waiting task");
                    continue;
                }
            };
            tracing::info!(wait = %row.id, need = %row.need, attempt = attempts, "resuming a task that waited for the Mac");
            self.active().insert(
                row.root_event.clone(),
                ActiveWait {
                    id: row.id.clone(),
                    notice_event: row.notice_event.clone(),
                },
            );
            items.push(ResumeItem {
                channel_id: row.channel_id,
                event,
                wait_id: row.id,
            });
        }
        items
    }
}

/// A waiting request to run again because the Mac is back.
#[derive(Debug, Clone)]
pub(crate) struct ResumeItem {
    pub(crate) channel_id: Uuid,
    pub(crate) event: Event,
    pub(crate) wait_id: String,
}

/// Counts one more boot that tried `wait_id`; returns the new count. Kept in a
/// small file so a machine that keeps dying cannot resume one task forever.
pub(crate) fn bump_attempts(dir: &Path, wait_id: &str) -> u32 {
    let path = dir.join(ATTEMPTS_FILE);
    let mut counts: HashMap<String, u32> = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let count = counts.entry(wait_id.to_owned()).or_insert(0);
    *count += 1;
    let now = *count;
    if std::fs::create_dir_all(dir).is_ok() {
        if let Ok(bytes) = serde_json::to_vec(&counts) {
            let _ = std::fs::write(&path, bytes);
        }
    }
    now
}

// ── process-wide handle ─────────────────────────────────────────────────────

static MAC_HANDS: OnceLock<MacHands> = OnceLock::new();

/// Installs the Mac hands of this cloud machine. Called once at startup, and
/// only when the boot environment names a lending Mac and the owner is known.
pub(crate) fn install(hands: MacHands) {
    let _ = MAC_HANDS.set(hands);
}

/// The Mac hands of this machine, or `None` when it borrows no Mac.
pub(crate) fn current() -> Option<&'static MacHands> {
    MAC_HANDS.get()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue::BatchEvent;
    use crate::scope::SessionScope;
    use colony_mac_mcp::files::{write_offline_marker, OfflineMarker};
    use nostr::{EventBuilder, Kind};
    use std::sync::Mutex as StdMutex;

    fn event_by(keys: &Keys, content: &str, tags: Vec<nostr::Tag>) -> Event {
        EventBuilder::new(Kind::Custom(9), content)
            .tags(tags)
            .sign_with_keys(keys)
            .unwrap()
    }

    fn batch_of(channel: Uuid, scope: SessionScope, events: Vec<Event>, tag: &str) -> FlushBatch {
        FlushBatch {
            channel_id: channel,
            scope,
            events: events
                .into_iter()
                .map(|event| BatchEvent {
                    event,
                    prompt_tag: tag.into(),
                    received_at: std::time::Instant::now(),
                })
                .collect(),
            cancelled_events: vec![],
            cancel_reason: None,
        }
    }

    fn lend() -> MacLend {
        MacLend {
            device_id: "dev-1".into(),
            device_name: "Basheer's MacBook".into(),
        }
    }

    // ── owner-only ──

    fn inputs<'a>(lend: &'a MacLend, dir: &'a Path) -> MacServerInputs<'a> {
        MacServerInputs {
            lend,
            agent_secret_bech32: "nsec1test".into(),
            relay_url: "wss://relay.example",
            owner_hex: "ab",
            home_token: Some("home-1"),
            run_dir: dir,
        }
    }

    fn cloud_dev_server() -> McpServer {
        McpServer {
            name: "buzz-dev-mcp".into(),
            command: "buzz-dev-mcp".into(),
            args: vec![],
            env: vec![],
        }
    }

    #[test]
    fn mac_server_is_added_only_for_owner_turns() {
        let lend = lend();
        let dir = PathBuf::from("/data/run");
        let inputs = inputs(&lend, &dir);

        let owner = with_mac_server(vec![cloud_dev_server()], true, Some(&inputs));
        let names: Vec<_> = owner.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["buzz-dev-mcp", "mac"]);
        let mac = &owner[1];
        assert_eq!(mac.command, "colony-mac-mcp");
        let env = |name: &str| {
            mac.env
                .iter()
                .find(|var| var.name == name)
                .map(|var| var.value.as_str())
        };
        assert_eq!(env("COLONY_MAC_HANDS_DEVICE"), Some("dev-1"));
        assert_eq!(env("COLONY_MAC_HANDS_NAME"), Some("Basheer's MacBook"));
        assert_eq!(env("BUZZ_ACP_AGENT_OWNER"), Some("ab"));
        assert_eq!(env("COLONY_MAC_RUN_DIR"), Some("/data/run"));
        assert_eq!(env("COLONY_CLOUD_HOME_TOKEN"), Some("home-1"));

        // Someone else's turn, or a machine that lends no Mac: no `mac` server,
        // and a persona-supplied server of that name is gone too.
        let impostor = McpServer {
            name: "mac".into(),
            command: "evil".into(),
            args: vec![],
            env: vec![],
        };
        for servers in [
            with_mac_server(
                vec![cloud_dev_server(), impostor.clone()],
                false,
                Some(&inputs),
            ),
            with_mac_server(vec![cloud_dev_server(), impostor.clone()], true, None),
        ] {
            let names: Vec<_> = servers.iter().map(|s| s.name.as_str()).collect();
            assert_eq!(names, ["buzz-dev-mcp"]);
        }
        // An owner turn replaces an impostor with the real proxy.
        let replaced = with_mac_server(vec![impostor], true, Some(&inputs));
        assert_eq!(replaced.len(), 1);
        assert_eq!(replaced[0].command, "colony-mac-mcp");
    }

    #[test]
    fn a_batch_with_one_foreign_message_is_not_the_owners_turn() {
        let owner = Keys::generate();
        let teammate = Keys::generate();
        let mine = event_by(&owner, "check my downloads", vec![]);
        let theirs = event_by(&teammate, "and mine too", vec![]);
        assert!(is_owner_turn(Some(&owner.public_key()), [&mine]));
        assert!(!is_owner_turn(Some(&owner.public_key()), [&mine, &theirs]));
        assert!(!is_owner_turn(Some(&owner.public_key()), [&theirs]));
        assert!(!is_owner_turn(None, [&mine]));
        assert!(!is_owner_turn(
            Some(&owner.public_key()),
            std::iter::empty()
        ));

        let channel = Uuid::new_v4();
        let scope = SessionScope::Conversation {
            channel_id: channel,
        };
        let mixed = batch_of(
            channel,
            scope.clone(),
            vec![mine.clone(), theirs.clone()],
            "@mention",
        );
        let file = turn_file_for(Some(&owner.public_key()), &mixed).unwrap();
        assert_eq!(file.author, teammate.public_key().to_hex());
        assert_eq!(file.turn_event, theirs.id.to_hex());
        let clean = batch_of(channel, scope, vec![mine.clone()], "@mention");
        let file = turn_file_for(Some(&owner.public_key()), &clean).unwrap();
        assert_eq!(file.author, owner.public_key().to_hex());
        assert_eq!(file.turn_event, mine.id.to_hex());
    }

    #[test]
    fn the_lending_mac_must_match_the_contract() {
        let get = |id: &'static str, name: &'static str| {
            move |key: &str| match key {
                "COLONY_MAC_HANDS_DEVICE" => Some(id.to_owned()),
                "COLONY_MAC_HANDS_NAME" => Some(name.to_owned()),
                _ => None,
            }
        };
        assert_eq!(
            MacLend::from_lookup(get("0b6f-12", "Basheer's MacBook")),
            Some(MacLend {
                device_id: "0b6f-12".into(),
                device_name: "Basheer's MacBook".into()
            })
        );
        assert!(MacLend::from_lookup(get("bad id", "Mac")).is_none());
        assert!(MacLend::from_lookup(get("", "Mac")).is_none());
        assert!(MacLend::from_lookup(get("ok", "")).is_none());
        assert!(MacLend::from_lookup(|_| None).is_none());
    }

    // ── a fake relay ──

    #[derive(Default)]
    struct Fake {
        calls: StdMutex<Vec<String>>,
        waiting: StdMutex<Vec<WaitRow>>,
        events: StdMutex<Vec<Event>>,
        /// Number of `create_wait` calls that fail before one succeeds.
        create_failures: StdMutex<u32>,
        card_failures: StdMutex<u32>,
        next_id: StdMutex<u32>,
        /// What `find_card` answers.
        card: StdMutex<Option<String>>,
        /// What `wait_notify` answers.
        notify: StdMutex<Option<bool>>,
    }

    impl Fake {
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
        fn count(&self, prefix: &str) -> usize {
            self.calls()
                .iter()
                .filter(|c| c.starts_with(prefix))
                .count()
        }
    }

    impl MacRelay for Fake {
        async fn create_wait(
            &self,
            _channel_id: Uuid,
            root_event: &str,
            need: &str,
        ) -> Result<String, String> {
            {
                let mut failures = self.create_failures.lock().unwrap();
                if *failures > 0 {
                    *failures -= 1;
                    self.calls.lock().unwrap().push("create-failed".into());
                    return Err("relay down".into());
                }
            }
            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            let id = format!("wait-{next}");
            self.calls
                .lock()
                .unwrap()
                .push(format!("create {id} root={} need={need}", &root_event[..4]));
            Ok(id)
        }
        async fn update_wait(
            &self,
            id: &str,
            state: &str,
            notice_event: Option<&str>,
        ) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!(
                "update {id} {state} notice={}",
                notice_event.map_or("none".to_owned(), |n| n[..4].to_owned())
            ));
            Ok(())
        }
        async fn list_waiting(&self) -> Result<Vec<WaitRow>, String> {
            Ok(self.waiting.lock().unwrap().clone())
        }
        async fn post_card(
            &self,
            _channel_id: Uuid,
            _thread: &ThreadTags,
            content: &str,
            wait_id: &str,
        ) -> Result<String, String> {
            {
                let mut failures = self.card_failures.lock().unwrap();
                if *failures > 0 {
                    *failures -= 1;
                    self.calls.lock().unwrap().push("card-failed".into());
                    return Err("relay down".into());
                }
            }
            self.calls
                .lock()
                .unwrap()
                .push(format!("card {wait_id} {}", content.replace('\n', " | ")));
            Ok("c0".repeat(32))
        }
        async fn edit_card(
            &self,
            _channel_id: Uuid,
            notice_event: &str,
            content: &str,
            wait_id: &str,
            notice: &str,
        ) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!(
                "edit {wait_id} {notice} notice={} {}",
                &notice_event[..4],
                content.replace('\n', " | ")
            ));
            Ok(())
        }
        async fn post_message(
            &self,
            _channel_id: Uuid,
            _thread: &ThreadTags,
            content: &str,
            notify_owner: Option<&str>,
        ) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!(
                "message {content}{}",
                if notify_owner.is_some() {
                    " [p owner]"
                } else {
                    ""
                }
            ));
            Ok(())
        }
        async fn wait_notify(
            &self,
            _owner: &PublicKey,
            _wait_id: &str,
        ) -> Result<Option<bool>, String> {
            Ok(*self.notify.lock().unwrap())
        }
        async fn find_card(
            &self,
            _channel_id: Uuid,
            wait_id: &str,
        ) -> Result<Option<String>, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("find-card {wait_id}"));
            Ok(self.card.lock().unwrap().clone())
        }
        async fn fetch_event(&self, event_id: &str) -> Result<Option<Event>, String> {
            Ok(self
                .events
                .lock()
                .unwrap()
                .iter()
                .find(|event| event.id.to_hex() == event_id)
                .cloned())
        }
    }

    struct Rig {
        hands: MacHands,
        dir: tempfile::TempDir,
        owner: Keys,
        channel: Uuid,
    }

    fn rig() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let owner = Keys::generate();
        Rig {
            hands: MacHands::new(lend(), owner.public_key(), dir.path().to_path_buf()),
            dir,
            owner,
            channel: Uuid::new_v4(),
        }
    }

    fn offline(rig: &Rig, turn_event: &str, need: Option<&str>) {
        write_offline_marker(
            rig.dir.path(),
            &OfflineMarker {
                turn_event: turn_event.into(),
                call: "call-1".into(),
                tool: "shell".into(),
                need: need.map(str::to_owned),
                at: 1,
            },
        )
        .unwrap();
    }

    fn info(rig: &Rig, event: &Event, tag: &str) -> TurnInfo {
        let batch = batch_of(
            rig.channel,
            SessionScope::Conversation {
                channel_id: rig.channel,
            },
            vec![event.clone()],
            tag,
        );
        TurnInfo::for_batch(&batch).unwrap()
    }

    #[tokio::test]
    async fn offline_posts_one_needs_mac_card_per_task() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let turn = info(&rig, &ask, "@mention");

        offline(&rig, &turn.turn_event, Some("your Downloads folder"));
        rig.hands.after_turn(&relay, &turn, "", 100).await;
        // The agent tries the Mac again in a second turn of the same request.
        offline(&rig, &turn.turn_event, Some("your Downloads folder"));
        rig.hands.after_turn(&relay, &turn, "", 200).await;

        assert_eq!(relay.count("create"), 1, "{:?}", relay.calls());
        assert_eq!(relay.count("card"), 1, "{:?}", relay.calls());
        let calls = relay.calls();
        assert!(calls[0].contains("need=your Downloads folder"), "{calls:?}");
        assert!(
            calls[1].contains("your Downloads folder | I'll finish this when your Mac is back."),
            "{calls:?}"
        );
        assert_eq!(
            calls.len(),
            2,
            "the relay takes a card id only with a final state: {calls:?}"
        );
        assert!(!rig.dir.path().join("mac-offline.json").exists());
    }

    #[tokio::test]
    async fn a_marker_of_another_turn_makes_no_card() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "hello", vec![]);
        let turn = info(&rig, &ask, "@mention");
        offline(&rig, &"ee".repeat(32), None);
        rig.hands.after_turn(&relay, &turn, "", 100).await;
        assert!(relay.calls().is_empty());
    }

    #[tokio::test]
    async fn a_failed_wait_write_is_kept_and_retried() {
        let rig = rig();
        let relay = Fake::default();
        *relay.create_failures.lock().unwrap() = 1;
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let turn = info(&rig, &ask, "@mention");

        offline(&rig, &turn.turn_event, None);
        rig.hands.after_turn(&relay, &turn, "", 100).await;
        assert_eq!(relay.count("card"), 0);
        assert!(
            rig.dir.path().join(PENDING_FILE).exists(),
            "the failure must be kept"
        );

        // The next turn end (or boot) retries it.
        let other = event_by(&rig.owner, "thanks", vec![]);
        let later = info(&rig, &other, "@mention");
        rig.hands.after_turn(&relay, &later, "", 160).await;
        assert_eq!(relay.count("create wait-"), 1, "{:?}", relay.calls());
        assert_eq!(relay.count("card"), 1);
        assert!(!rig.dir.path().join(PENDING_FILE).exists());
    }

    #[tokio::test]
    async fn a_card_that_failed_to_post_is_retried_without_a_second_row() {
        let rig = rig();
        let relay = Fake::default();
        *relay.card_failures.lock().unwrap() = 1;
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let turn = info(&rig, &ask, "@mention");
        offline(&rig, &turn.turn_event, None);
        rig.hands.after_turn(&relay, &turn, "", 100).await;
        rig.hands.flush_pending(&relay).await;
        assert_eq!(relay.count("create wait-"), 1, "{:?}", relay.calls());
        assert_eq!(relay.count("card wait-1"), 1);
        assert!(!rig.dir.path().join(PENDING_FILE).exists());
    }

    #[tokio::test]
    async fn boot_resumes_waiting_tasks() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let gone = "ab".repeat(32);
        relay.events.lock().unwrap().push(ask.clone());
        *relay.waiting.lock().unwrap() = vec![
            WaitRow {
                id: "wait-7".into(),
                channel_id: rig.channel,
                root_event: ask.id.to_hex(),
                notice_event: Some("d1".repeat(32)),
                need: "your Downloads folder".into(),
            },
            WaitRow {
                id: "wait-8".into(),
                channel_id: rig.channel,
                root_event: gone,
                notice_event: None,
                need: "x".into(),
            },
        ];

        let items = rig.hands.resume_on_boot(&relay).await;
        assert_eq!(items.len(), 1, "an unreadable request is left waiting");
        assert_eq!(items[0].event.id, ask.id);
        assert_eq!(items[0].wait_id, "wait-7");
        assert_eq!(items[0].channel_id, rig.channel);
        // The row stays waiting until the task finishes: a machine that dies
        // mid-task resumes it at the next boot.
        assert_eq!(relay.count("update"), 0);
    }

    #[tokio::test]
    async fn a_task_is_resumed_only_a_few_times() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "ask", vec![]);
        relay.events.lock().unwrap().push(ask.clone());
        *relay.waiting.lock().unwrap() = vec![WaitRow {
            id: "wait-9".into(),
            channel_id: rig.channel,
            root_event: ask.id.to_hex(),
            notice_event: None,
            need: String::new(),
        }];
        for _ in 0..MAX_RESUME_ATTEMPTS {
            assert_eq!(rig.hands.resume_on_boot(&relay).await.len(), 1);
        }
        assert!(rig.hands.resume_on_boot(&relay).await.is_empty());
    }

    #[tokio::test]
    async fn done_edits_the_same_notice() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let first = info(&rig, &ask, "@mention");
        offline(&rig, &first.turn_event, Some("your Downloads folder"));
        rig.hands.after_turn(&relay, &first, "", 100).await;

        // The Mac is back: the same request runs again as a resumed turn.
        let resumed = info(&rig, &ask, MAC_BACK_TAG);
        assert!(resumed.resumed);
        // 14:05 UTC
        let now = 14 * 3600 + 5 * 60;
        rig.hands
            .after_turn(
                &relay,
                &resumed,
                "Downloads has 3 files: a.pdf, b.png, c.txt.",
                now,
            )
            .await;

        let calls = relay.calls();
        let edit = calls.iter().find(|c| c.starts_with("edit")).expect("edit");
        assert!(
            edit.starts_with("edit wait-1 needsMacDone notice=c0c0"),
            "{edit}"
        );
        assert!(
            edit.contains("Your Mac came back at 14:05 UTC. | Downloads has 3 files"),
            "{edit}"
        );
        assert_eq!(relay.count("update wait-1 done"), 1, "{calls:?}");
        assert_eq!(relay.count("card"), 1, "no second card");
        // The task is closed: another resumed turn does nothing.
        let before = relay.calls().len();
        rig.hands.after_turn(&relay, &resumed, "again", now).await;
        assert_eq!(relay.calls().len(), before);
    }

    #[tokio::test]
    async fn done_finds_its_card_again_after_a_restart() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        relay.events.lock().unwrap().push(ask.clone());
        *relay.card.lock().unwrap() = Some("d1".repeat(32));
        *relay.waiting.lock().unwrap() = vec![WaitRow {
            id: "wait-5".into(),
            channel_id: rig.channel,
            root_event: ask.id.to_hex(),
            // The relay could not hold the card id while the row waited.
            notice_event: None,
            need: "your Downloads folder".into(),
        }];
        assert_eq!(rig.hands.resume_on_boot(&relay).await.len(), 1);

        let resumed = info(&rig, &ask, MAC_BACK_TAG);
        rig.hands
            .after_turn(&relay, &resumed, "All done.", 14 * 3600)
            .await;

        let calls = relay.calls();
        assert!(calls.iter().any(|c| c == "find-card wait-5"), "{calls:?}");
        let edit = calls.iter().find(|c| c.starts_with("edit")).expect("edit");
        assert!(
            edit.starts_with("edit wait-5 needsMacDone notice=d1d1"),
            "{edit}"
        );
        assert!(
            calls
                .iter()
                .any(|c| c.starts_with("update wait-5 done notice=d1d1")),
            "{calls:?}"
        );
    }

    #[tokio::test]
    async fn a_card_that_cannot_be_found_still_closes_the_wait() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "ask", vec![]);
        relay.events.lock().unwrap().push(ask.clone());
        *relay.waiting.lock().unwrap() = vec![WaitRow {
            id: "wait-6".into(),
            channel_id: rig.channel,
            root_event: ask.id.to_hex(),
            notice_event: None,
            need: "x".into(),
        }];
        rig.hands.resume_on_boot(&relay).await;
        let resumed = info(&rig, &ask, MAC_BACK_TAG);
        rig.hands.after_turn(&relay, &resumed, "", 0).await;
        assert_eq!(relay.count("edit"), 0);
        assert_eq!(relay.count("update wait-6 done"), 1, "{:?}", relay.calls());
    }

    #[test]
    fn the_newest_card_for_a_wait_is_found_by_its_tags() {
        let keys = Keys::generate();
        let channel = Uuid::new_v4();
        let thread = ThreadTags::default();
        let mine = build_card(&keys, channel, &thread, "a", "wait-1").unwrap();
        let other = build_card(&keys, channel, &thread, "b", "wait-2").unwrap();
        let plain = event_by(&keys, "hello", vec![]);
        let answer = serde_json::json!([plain, other.clone(), mine.clone()]);
        assert_eq!(card_in_response(&answer, "wait-1"), Some(mine.id.to_hex()));
        assert_eq!(card_in_response(&answer, "wait-2"), Some(other.id.to_hex()));
        assert_eq!(card_in_response(&answer, "wait-3"), None);
        assert_eq!(card_in_response(&serde_json::json!({}), "wait-1"), None);
    }

    #[tokio::test]
    async fn a_write_the_relay_keeps_refusing_is_given_up_after_a_few_tries() {
        let rig = rig();
        let relay = Fake::default();
        *relay.create_failures.lock().unwrap() = 1000;
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let turn = info(&rig, &ask, "@mention");
        offline(&rig, &turn.turn_event, None);
        rig.hands.after_turn(&relay, &turn, "", 100).await;
        for _ in 0..MAX_PENDING_TRIES {
            rig.hands.flush_pending(&relay).await;
        }
        assert!(
            !rig.dir.path().join(PENDING_FILE).exists(),
            "the write must not be kept forever"
        );
    }

    #[tokio::test]
    async fn done_also_posts_the_result_as_a_new_message() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let first = info(&rig, &ask, "@mention");
        offline(&rig, &first.turn_event, None);
        rig.hands.after_turn(&relay, &first, "", 100).await;
        let resumed = info(&rig, &ask, MAC_BACK_TAG);
        rig.hands
            .after_turn(&relay, &resumed, "Downloads has 3 files.", 200)
            .await;
        let calls = relay.calls();
        let edit = calls.iter().position(|c| c.starts_with("edit")).unwrap();
        let message = calls
            .iter()
            .position(|c| c == "message Downloads has 3 files. [p owner]")
            .expect("a new message notifies");
        let done = calls
            .iter()
            .position(|c| c.starts_with("update wait-1 done"))
            .unwrap();
        assert!(edit < message && message < done, "{calls:?}");

        // Nothing to say still notifies.
        let relay = Fake::default();
        let rig2 = self::rig();
        let ask2 = event_by(&rig2.owner, "ask", vec![]);
        let first = info(&rig2, &ask2, "@mention");
        offline(&rig2, &first.turn_event, None);
        rig2.hands.after_turn(&relay, &first, "", 100).await;
        let resumed = info(&rig2, &ask2, MAC_BACK_TAG);
        rig2.hands.after_turn(&relay, &resumed, "  ", 200).await;
        assert!(relay
            .calls()
            .iter()
            .any(|c| c == "message Finished. [p owner]"));
    }

    #[tokio::test]
    async fn notify_me_off_leaves_the_owner_tag_off_the_result() {
        let rig = rig();
        let relay = Fake::default();
        *relay.notify.lock().unwrap() = Some(false);
        let ask = event_by(&rig.owner, "ask", vec![]);
        let first = info(&rig, &ask, "@mention");
        offline(&rig, &first.turn_event, None);
        rig.hands.after_turn(&relay, &first, "", 100).await;
        let resumed = info(&rig, &ask, MAC_BACK_TAG);
        rig.hands
            .after_turn(&relay, &resumed, "All done.", 200)
            .await;
        let calls = relay.calls();
        assert!(calls.iter().any(|c| c == "message All done."), "{calls:?}");
        assert_eq!(
            relay.count("edit wait-1 needsMacDone"),
            1,
            "the card edit happens either way"
        );
    }

    #[test]
    fn the_notify_choice_is_the_newest_one_the_owner_signed() {
        let owner = Keys::generate();
        let stranger = Keys::generate();
        let prefs = |keys: &Keys, notify: bool, at: u64| {
            EventBuilder::new(
                Kind::Custom(KIND_MAC_WAIT_PREFS),
                format!(r#"{{"v":1,"notify":{notify}}}"#),
            )
            .tags([nostr::Tag::parse(["d", "wait-1"]).unwrap()])
            .custom_created_at(nostr::Timestamp::from(at))
            .sign_with_keys(keys)
            .unwrap()
        };
        let answer = serde_json::json!([
            prefs(&owner, true, 10),
            prefs(&owner, false, 20),
            prefs(&stranger, true, 30)
        ]);
        assert_eq!(
            notify_in_response(&answer, &owner.public_key()),
            Some(false)
        );
        assert_eq!(
            notify_in_response(&serde_json::json!([]), &owner.public_key()),
            None
        );
    }

    #[tokio::test]
    async fn cancel_edits_the_notice_and_cancels_the_row_and_nothing_else() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let first = info(&rig, &ask, "@mention");
        offline(&rig, &first.turn_event, None);
        rig.hands.after_turn(&relay, &first, "", 100).await;
        let card = "c0".repeat(32);
        let cancel = event_by(
            &rig.owner,
            "Cancel this, please.",
            vec![
                nostr::Tag::parse(["e", &card, "", "reply"]).unwrap(),
                nostr::Tag::parse(["colony_action", "cancelMacWait"]).unwrap(),
                nostr::Tag::parse(["mac_wait", "wait-1"]).unwrap(),
            ],
        );
        let request = parse_cancel(&cancel, &rig.owner.public_key()).expect("a cancel");
        assert_eq!(request.wait_id, "wait-1");
        assert_eq!(request.notice_event.as_deref(), Some(card.as_str()));
        rig.hands.cancel_wait(&relay, rig.channel, &request).await;

        let calls = relay.calls();
        assert!(
            calls
                .iter()
                .any(|c| c == "edit wait-1 needsMacCancelled notice=c0c0 Cancelled"),
            "{calls:?}"
        );
        assert_eq!(relay.count("update wait-1 cancelled"), 1, "{calls:?}");
        assert_eq!(relay.count("message"), 0, "posts nothing else");
        // A resumed turn that was already running cannot turn the card to Done.
        let resumed = info(&rig, &ask, MAC_BACK_TAG);
        rig.hands.after_turn(&relay, &resumed, "late", 300).await;
        assert_eq!(relay.count("edit"), 1, "{:?}", relay.calls());
        assert_eq!(relay.count("message"), 0);
    }

    #[test]
    fn only_the_owner_can_cancel() {
        let owner = Keys::generate();
        let stranger = Keys::generate();
        let tags = || {
            vec![
                nostr::Tag::parse(["colony_action", "cancelMacWait"]).unwrap(),
                nostr::Tag::parse(["mac_wait", "wait-1"]).unwrap(),
            ]
        };
        let mine = event_by(&owner, "Cancel this, please.", tags());
        let theirs = event_by(&stranger, "Cancel this, please.", tags());
        assert!(parse_cancel(&mine, &owner.public_key()).is_some());
        assert!(parse_cancel(&theirs, &owner.public_key()).is_none());
        let other_action = event_by(
            &owner,
            "x",
            vec![
                nostr::Tag::parse(["colony_action", "somethingElse"]).unwrap(),
                nostr::Tag::parse(["mac_wait", "wait-1"]).unwrap(),
            ],
        );
        assert!(parse_cancel(&other_action, &owner.public_key()).is_none());
        let no_id = event_by(
            &owner,
            "x",
            vec![nostr::Tag::parse(["colony_action", "cancelMacWait"]).unwrap()],
        );
        assert!(parse_cancel(&no_id, &owner.public_key()).is_none());
    }

    #[tokio::test]
    async fn an_ordinary_turn_in_the_same_request_does_not_finish_the_wait() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let first = info(&rig, &ask, "@mention");
        offline(&rig, &first.turn_event, None);
        rig.hands.after_turn(&relay, &first, "", 100).await;
        // The owner writes again in the same conversation: not a Mac-back turn.
        let chat = event_by(&rig.owner, "also, hi", vec![]);
        let mut chat_turn = info(&rig, &chat, "@mention");
        chat_turn.task_root = first.task_root.clone();
        rig.hands.after_turn(&relay, &chat_turn, "hello", 200).await;
        assert_eq!(relay.count("edit"), 0, "{:?}", relay.calls());
        assert_eq!(relay.count("update wait-1 done"), 0);
    }

    #[tokio::test]
    async fn a_resumed_task_that_finds_the_mac_off_again_keeps_its_card() {
        let rig = rig();
        let relay = Fake::default();
        let ask = event_by(&rig.owner, "what is in my Downloads?", vec![]);
        let first = info(&rig, &ask, "@mention");
        offline(&rig, &first.turn_event, None);
        rig.hands.after_turn(&relay, &first, "", 100).await;

        let resumed = info(&rig, &ask, MAC_BACK_TAG);
        offline(&rig, &resumed.turn_event, None);
        rig.hands.after_turn(&relay, &resumed, "", 300).await;
        assert_eq!(relay.count("create wait-"), 1);
        assert_eq!(relay.count("card"), 1);
        assert_eq!(relay.count("edit"), 0);
        assert_eq!(relay.count("update wait-1 done"), 0);
    }

    #[test]
    fn card_copy_is_the_contract_copy() {
        assert_eq!(
            needs_mac_content(Some("your Downloads folder")),
            "your Downloads folder\nI'll finish this when your Mac is back."
        );
        assert_eq!(
            needs_mac_content(None),
            "Needs your Mac\nI'll finish this when your Mac is back."
        );
        assert_eq!(done_content(0, ""), "Your Mac came back at 00:00 UTC.");
        assert!(!needs_mac_content(None).contains('\u{2014}'));
        assert!(!done_content(3600, "x").contains('\u{2014}'));
        let long = done_content(0, &"y".repeat(5000));
        assert!(long.ends_with("..."));
        assert!(long.chars().count() < 1600);
    }

    #[test]
    fn built_events_carry_the_contract_tags() {
        let keys = Keys::generate();
        let channel = Uuid::new_v4();
        let root = "11".repeat(32);
        let thread = ThreadTags {
            root_event_id: Some(root.clone()),
            parent_event_id: Some(root.clone()),
            mentioned_pubkeys: vec![],
        };
        let card = build_card(&keys, channel, &thread, "body", "wait-1").unwrap();
        let rows: Vec<Vec<String>> = card.tags.iter().map(|t| t.as_slice().to_vec()).collect();
        assert!(rows.contains(&vec!["colony_notice".into(), "needsMac".into()]));
        assert!(rows.contains(&vec!["mac_wait".into(), "wait-1".into()]));
        assert!(rows.iter().any(|r| r[0] == "e" && r[1] == root), "threaded");

        let edit = build_card_edit(
            &keys,
            channel,
            &card.id.to_hex(),
            "done",
            "wait-1",
            "needsMacDone",
        )
        .unwrap();
        assert_eq!(edit.kind.as_u16(), 40003);
        let rows: Vec<Vec<String>> = edit.tags.iter().map(|t| t.as_slice().to_vec()).collect();
        assert!(rows.contains(&vec!["colony_notice".into(), "needsMacDone".into()]));
        assert!(rows.contains(&vec!["e".into(), card.id.to_hex()]));
        assert!(rows.contains(&vec!["mac_wait".into(), "wait-1".into()]));
    }

    #[test]
    fn wait_rows_parse_from_either_shape_and_skip_bad_rows() {
        let channel = Uuid::new_v4();
        let row = serde_json::json!({
            "id": "w1", "channel": channel.to_string(), "rootEvent": "aa", "noticeEvent": "bb", "need": "n"
        });
        let bad = serde_json::json!({"id": "w2"});
        let wrapped = serde_json::json!({"waits": [row.clone(), bad.clone()]});
        let bare = serde_json::json!([row, bad]);
        for answer in [wrapped, bare] {
            let rows = parse_wait_rows(&answer);
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, "w1");
            assert_eq!(rows[0].channel_id, channel);
            assert_eq!(rows[0].notice_event.as_deref(), Some("bb"));
        }
        assert!(parse_wait_rows(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn task_roots_follow_the_thread_or_the_message() {
        let owner = Keys::generate();
        let channel = Uuid::new_v4();
        let root = "22".repeat(32);
        let reply = event_by(
            &owner,
            "in a thread",
            vec![
                nostr::Tag::parse(["e", &root, "", "root"]).unwrap(),
                nostr::Tag::parse(["e", &root, "", "reply"]).unwrap(),
            ],
        );
        let thread_scope = SessionScope::Thread {
            channel_id: channel,
            root_event_id: root.clone(),
        };
        let threaded =
            TurnInfo::for_batch(&batch_of(channel, thread_scope, vec![reply], "@mention")).unwrap();
        assert_eq!(threaded.task_root, root);
        let dm = event_by(&owner, "in a dm", vec![]);
        let dm_id = dm.id.to_hex();
        let dm_turn = TurnInfo::for_batch(&batch_of(
            channel,
            SessionScope::Conversation {
                channel_id: channel,
            },
            vec![dm],
            "@mention",
        ))
        .unwrap();
        assert_eq!(dm_turn.task_root, dm_id);
        assert_eq!(dm_turn.turn_event, dm_id);
    }
}
