//! Mac hands, the relay's part: routing the encrypted tool-call frames between a
//! cloud agent and its owner's Mac, and knowing whether that Mac is on.
//!
//! Three ephemeral kinds (see `buzz-core`'s `kind.rs`):
//!
//! - `KIND_MAC_HANDS_REQUEST` (agent to owner) and `KIND_MAC_HANDS_RESPONSE`
//!   (owner to agent) carry one NIP-44 encrypted tool call and its answer. The
//!   relay checks who may send one to whom, forwards it to the live
//!   subscriptions and never stores or reads it.
//! - `KIND_MAC_HANDS_HEARTBEAT` is the owner's Mac saying "I am lending my hands
//!   to this agent". Only the relay reads it: it keeps a Redis key with a 180
//!   second expiry, moves the "Mac connected" mirror in the placement head when
//!   the Mac comes or goes, and rings the doorbell when a task is waiting for the
//!   Mac.
//!
//! Heartbeats alone never start a machine: the doorbell rings only when the
//! heartbeat arrives while a `waiting` row exists.

use std::sync::Arc;

use buzz_core::agent_placement::is_valid_mac_device_id;
use buzz_core::kind::{KIND_MAC_HANDS_HEARTBEAT, KIND_MAC_HANDS_REQUEST, KIND_MAC_HANDS_RESPONSE};
use buzz_core::observer::{content_looks_like_nip44, OBSERVER_AGENT_TAG};
use buzz_core::tenant::{CommunityId, TenantContext};
use buzz_core::verification::verify_event;
use buzz_core::StoredEvent;
use buzz_pubsub::EventTopic;
use nostr::{Event, PublicKey};
use serde::{Deserialize, Serialize};
use tracing::{debug, warn};

use super::doorbell::{self, WakeOutcome};
use super::presence::{PresenceSource, PubsubPresence};
use crate::connection::ConnectionState;
use crate::handlers::event::fan_out_event_to_local_subscribers;
use crate::protocol::RelayMessage;
use crate::state::AppState;

/// Seconds a heartbeat keeps the Mac "connected" in Redis. The Mac beats every
/// 60 seconds, so one missed beat does not make it flap.
pub const HEARTBEAT_TTL_SECS: u64 = 180;
/// Frames and heartbeats older or newer than this many seconds are refused.
pub const FRESHNESS_SECS: u64 = 300;
/// Tag naming the lending Mac's device id.
pub const DEVICE_TAG: &str = "device";
/// Tag carrying the human name of the lending Mac (heartbeat only).
pub const DEVICE_NAME_TAG: &str = "device_name";
/// Tag carrying the call id that pairs a response with its request.
pub const CALL_TAG: &str = "call";
/// Tag naming the chat event that started the turn (request only).
pub const TURN_EVENT_TAG: &str = "turn_event";
/// Longest device name a heartbeat may carry, in characters.
const MAX_DEVICE_NAME_CHARS: usize = buzz_core::agent_placement::MAX_MAC_DEVICE_NAME_CHARS;
/// A heartbeat has no content worth reading; refuse a large one.
const MAX_HEARTBEAT_CONTENT_BYTES: usize = 1024;

/// What the relay remembers about the last heartbeat of an agent's Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Beat {
    /// The Mac's device id.
    pub device_id: String,
    /// The Mac's computer name.
    pub device_name: String,
    /// When the relay heard it, in Unix seconds.
    pub at: i64,
}

/// The Redis key of an agent's heartbeat: `machands:{community}:{agent}`.
pub fn heartbeat_key(community: CommunityId, agent: &[u8]) -> String {
    format!("machands:{community}:{}", hex::encode(agent))
}

/// Where the relay keeps "is this agent's Mac on". A trait so tests need no
/// Redis, like [`PresenceSource`].
#[async_trait::async_trait]
pub trait MacHeartbeats: Send + Sync {
    /// Stores `beat` for [`HEARTBEAT_TTL_SECS`] seconds.
    async fn record(&self, community: CommunityId, agent: &[u8], beat: &Beat)
        -> Result<(), String>;

    /// The current heartbeat. An error means the answer is unknown, and callers
    /// must not treat it as "the Mac is off".
    async fn current(&self, community: CommunityId, agent: &[u8]) -> Result<Option<Beat>, String>;
}

/// Heartbeats kept in the relay's Redis.
pub struct RedisHeartbeats {
    pool: deadpool_redis::Pool,
}

impl RedisHeartbeats {
    /// Keeps heartbeats in `pool`'s Redis.
    pub fn new(pool: deadpool_redis::Pool) -> Self {
        Self { pool }
    }
}

#[async_trait::async_trait]
impl MacHeartbeats for RedisHeartbeats {
    async fn record(
        &self,
        community: CommunityId,
        agent: &[u8],
        beat: &Beat,
    ) -> Result<(), String> {
        let value = serde_json::to_string(beat).map_err(|error| error.to_string())?;
        let mut conn = self
            .pool
            .get()
            .await
            .map_err(|error| format!("redis unavailable: {error}"))?;
        redis::cmd("SET")
            .arg(heartbeat_key(community, agent))
            .arg(value)
            .arg("EX")
            .arg(HEARTBEAT_TTL_SECS)
            .query_async::<()>(&mut conn)
            .await
            .map_err(|error| format!("heartbeat not stored: {error}"))
    }

    async fn current(&self, community: CommunityId, agent: &[u8]) -> Result<Option<Beat>, String> {
        let mut conn = self
            .pool
            .get()
            .await
            .map_err(|error| format!("redis unavailable: {error}"))?;
        let value: Option<String> = redis::cmd("GET")
            .arg(heartbeat_key(community, agent))
            .query_async(&mut conn)
            .await
            .map_err(|error| format!("heartbeat unreadable: {error}"))?;
        // A value this relay did not write counts as no heartbeat.
        Ok(value.and_then(|text| serde_json::from_str(&text).ok()))
    }
}

/// A fixed set of heartbeats, for tests.
#[cfg(test)]
#[derive(Default)]
pub struct FakeHeartbeats {
    beats: std::sync::Mutex<std::collections::HashMap<(CommunityId, Vec<u8>), Beat>>,
}

#[cfg(test)]
impl FakeHeartbeats {
    /// The heartbeat expired.
    pub fn expire(&self, community: CommunityId, agent: &[u8]) {
        self.beats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&(community, agent.to_vec()));
    }

    /// Whether a heartbeat is stored.
    pub fn has(&self, community: CommunityId, agent: &[u8]) -> bool {
        self.beats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(&(community, agent.to_vec()))
    }
}

#[cfg(test)]
#[async_trait::async_trait]
impl MacHeartbeats for FakeHeartbeats {
    async fn record(
        &self,
        community: CommunityId,
        agent: &[u8],
        beat: &Beat,
    ) -> Result<(), String> {
        self.beats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert((community, agent.to_vec()), beat.clone());
        Ok(())
    }

    async fn current(&self, community: CommunityId, agent: &[u8]) -> Result<Option<Beat>, String> {
        Ok(self
            .beats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&(community, agent.to_vec()))
            .cloned())
    }
}

/// Which way a tool-call frame travels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// The agent asks its owner's Mac to run a tool.
    Request,
    /// The owner's Mac answers.
    Response,
}

/// Where a tool-call frame is going, as the relay reads it from the cleartext
/// tags. The content stays sealed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    /// The agent the call belongs to.
    pub agent: PublicKey,
    /// The agent's owner: the `p` tag of a request, the signer of a response.
    pub owner: PublicKey,
    /// Which way it travels.
    pub direction: Direction,
}

/// Returns `true` for the three Mac hands kinds.
pub fn is_mac_hands_kind(kind: u32) -> bool {
    matches!(
        kind,
        KIND_MAC_HANDS_REQUEST | KIND_MAC_HANDS_RESPONSE | KIND_MAC_HANDS_HEARTBEAT
    )
}

/// The single value of tag `name`, or a refusal naming the problem.
fn single_tag<'a>(event: &'a Event, name: &str) -> Result<&'a str, String> {
    let mut values = event
        .tags
        .iter()
        .filter(|tag| tag.kind().to_string() == name)
        .filter_map(|tag| tag.content());
    let Some(value) = values.next() else {
        return Err(format!("invalid: mac hands frame missing {name} tag"));
    };
    if values.next().is_some() {
        return Err(format!("invalid: mac hands frame has multiple {name} tags"));
    }
    Ok(value)
}

fn pubkey_tag(event: &Event, name: &str) -> Result<PublicKey, String> {
    PublicKey::from_hex(single_tag(event, name)?)
        .map_err(|_| format!("invalid: mac hands {name} tag must be a hex pubkey"))
}

/// `true` for 64 lowercase hex characters.
fn is_hex_event_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Checks the shape of a request or response and returns where it goes.
///
/// A request is signed by the agent and addressed (`p`) to someone else; a
/// response is signed by someone else and addressed to the agent. Anything
/// else, including a request from the owner or a response from the agent, is
/// refused, so a frame can only ever travel between an agent and the party that
/// the owner check then confirms is its owner.
pub fn mac_route(event: &Event) -> Result<Route, String> {
    let kind = u32::from(event.kind.as_u16());
    let direction = match kind {
        KIND_MAC_HANDS_REQUEST => Direction::Request,
        KIND_MAC_HANDS_RESPONSE => Direction::Response,
        _ => return Err("invalid: not a mac hands call frame".into()),
    };
    if !content_looks_like_nip44(&event.content) {
        return Err("invalid: mac hands content must be NIP-44 encrypted".into());
    }
    let recipient = pubkey_tag(event, "p")?;
    let agent = pubkey_tag(event, OBSERVER_AGENT_TAG)?;
    let device = single_tag(event, DEVICE_TAG)?;
    if !is_valid_mac_device_id(device) {
        return Err("invalid: mac hands device tag is not a device id".into());
    }
    let call = single_tag(event, CALL_TAG)?;
    if uuid::Uuid::parse_str(call).is_err() {
        return Err("invalid: mac hands call tag must be a UUID".into());
    }
    let owner = match direction {
        Direction::Request => {
            if !is_hex_event_id(single_tag(event, TURN_EVENT_TAG)?) {
                return Err("invalid: mac hands turn_event tag must be an event id".into());
            }
            if event.pubkey != agent || recipient == agent {
                return Err(
                    "invalid: a mac hands request must be signed by the agent and addressed to its owner"
                        .into(),
                );
            }
            recipient
        }
        Direction::Response => {
            if recipient != agent || event.pubkey == agent {
                return Err(
                    "invalid: a mac hands response must be signed by the owner and addressed to the agent"
                        .into(),
                );
            }
            event.pubkey
        }
    };
    Ok(Route {
        agent,
        owner,
        direction,
    })
}

/// A heartbeat, as the relay reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeartbeatTags {
    /// The agent the Mac lends to.
    pub agent: PublicKey,
    /// The Mac's device id.
    pub device_id: String,
    /// The Mac's computer name.
    pub device_name: String,
}

/// Checks the shape of a heartbeat. The signer is the owner; whether the signer
/// really is that agent's owner is a database question the caller asks.
pub fn heartbeat_tags(event: &Event) -> Result<HeartbeatTags, String> {
    if u32::from(event.kind.as_u16()) != KIND_MAC_HANDS_HEARTBEAT {
        return Err("invalid: not a mac hands heartbeat".into());
    }
    if event.content.len() > MAX_HEARTBEAT_CONTENT_BYTES {
        return Err("invalid: mac hands heartbeat content is too large".into());
    }
    let agent = pubkey_tag(event, OBSERVER_AGENT_TAG)?;
    if agent == event.pubkey {
        return Err("invalid: a mac hands heartbeat comes from the owner, not the agent".into());
    }
    let device_id = single_tag(event, DEVICE_TAG)?;
    if !is_valid_mac_device_id(device_id) {
        return Err("invalid: mac hands device tag is not a device id".into());
    }
    let device_name = single_tag(event, DEVICE_NAME_TAG)?;
    let name_chars = device_name.chars().count();
    if name_chars == 0
        || name_chars > MAX_DEVICE_NAME_CHARS
        || device_name.chars().any(char::is_control)
    {
        return Err("invalid: mac hands device_name tag is not a name".into());
    }
    Ok(HeartbeatTags {
        agent,
        device_id: device_id.to_owned(),
        device_name: device_name.to_owned(),
    })
}

/// The owner's "Notify me" choice for one waiting task, as the relay reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitPrefs {
    /// The agent the task belongs to.
    pub agent: PublicKey,
    /// The waiting task (`d` tag).
    pub wait_id: uuid::Uuid,
    /// Whether the result should notify the owner.
    pub notify: bool,
}

/// Longest `KIND_MAC_WAIT_PREFS` content the relay reads, in bytes.
const MAX_WAIT_PREFS_CONTENT_BYTES: usize = 256;

/// Checks the shape of a `KIND_MAC_WAIT_PREFS` event: `d` = wait id, `p` and
/// `agent` both name the agent, content `{"v":1,"notify":bool}`. Whether the
/// signer owns the agent and the task exists are database questions the caller
/// asks.
pub fn wait_prefs(event: &Event) -> Result<WaitPrefs, String> {
    if u32::from(event.kind.as_u16()) != buzz_core::kind::KIND_MAC_WAIT_PREFS {
        return Err("not a Notify me choice".into());
    }
    let wait_id = uuid::Uuid::parse_str(single_tag(event, "d")?)
        .map_err(|_| "Notify me d tag must be the task id".to_owned())?;
    let agent = pubkey_tag(event, OBSERVER_AGENT_TAG)?;
    if pubkey_tag(event, "p")? != agent {
        return Err("Notify me p tag must be the agent".into());
    }
    if agent == event.pubkey {
        return Err("Notify me comes from the owner, not the agent".into());
    }
    if event.content.len() > MAX_WAIT_PREFS_CONTENT_BYTES {
        return Err("Notify me content is too large".into());
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Content {
        v: u32,
        notify: bool,
    }
    let content: Content = serde_json::from_str(&event.content)
        .map_err(|_| "Notify me content must be {\"v\":1,\"notify\":true|false}".to_owned())?;
    if content.v != 1 {
        return Err("Notify me content has an unknown version".into());
    }
    Ok(WaitPrefs {
        agent,
        wait_id,
        notify: content.notify,
    })
}

/// Why a Notify me choice was refused after its shape was accepted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrefsRefusal {
    /// The signer is not the agent's owner.
    NotOwner,
    /// The agent has no such task.
    UnknownTask,
    /// A database error: the answer is unknown.
    Unavailable(String),
}

/// Checks that `signer` owns the agent and that the task exists. A choice can
/// only name a real task of an agent the signer owns, so nobody can fill the
/// store with made-up ids or set another owner's choices.
pub async fn authorize_wait_prefs(
    db: &buzz_db::Db,
    community: CommunityId,
    signer: &[u8],
    prefs: &WaitPrefs,
) -> Result<(), PrefsRefusal> {
    let agent = prefs.agent.to_bytes().to_vec();
    let is_owner = db
        .is_agent_owner(community, &agent, signer)
        .await
        .map_err(|error| PrefsRefusal::Unavailable(error.to_string()))?;
    if !is_owner {
        return Err(PrefsRefusal::NotOwner);
    }
    let known = db
        .mac_wait_exists(community, &agent, prefs.wait_id)
        .await
        .map_err(|error| PrefsRefusal::Unavailable(error.to_string()))?;
    if known {
        Ok(())
    } else {
        Err(PrefsRefusal::UnknownTask)
    }
}

/// Why a heartbeat changed nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ignored {
    /// The agent has no cloud row.
    NoAgent,
    /// The signer is not the agent's owner.
    NotOwner,
    /// Lending is off, or it names another Mac.
    NotLending,
}

/// What one heartbeat did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeartbeatOutcome {
    /// Nothing: the heartbeat is not for a Mac this agent borrows.
    Ignored(Ignored),
    /// The heartbeat was recorded.
    Recorded {
        /// The Mac was off and is on now (the head was re-published).
        came_online: bool,
        /// The doorbell's answer, when a task was waiting for the Mac.
        wake: Option<WakeOutcome>,
    },
}

/// Handles one verified heartbeat from `signer` for `agent`.
///
/// Only the Mac the placement names counts: another Mac signed in to the same
/// owner key is ignored, and so is any heartbeat while lending is off.
pub async fn on_heartbeat(
    state: &Arc<AppState>,
    beats: &dyn MacHeartbeats,
    presence: &dyn PresenceSource,
    tenant: &TenantContext,
    signer: &[u8],
    agent: &[u8],
    tags: &HeartbeatTags,
) -> Result<HeartbeatOutcome, String> {
    let community = tenant.community();
    let Some(row) = state
        .db
        .get_cloud_agent(community, agent)
        .await
        .map_err(|error| format!("agent unreadable: {error}"))?
    else {
        return Ok(HeartbeatOutcome::Ignored(Ignored::NoAgent));
    };
    if row.owner_pubkey != signer {
        return Ok(HeartbeatOutcome::Ignored(Ignored::NotOwner));
    }
    if row
        .mac_hands
        .as_ref()
        .is_none_or(|mac| mac.device_id != tags.device_id)
    {
        return Ok(HeartbeatOutcome::Ignored(Ignored::NotLending));
    }

    let beat = Beat {
        device_id: tags.device_id.clone(),
        device_name: tags.device_name.clone(),
        at: chrono::Utc::now().timestamp(),
    };
    beats.record(community, agent, &beat).await?;

    // The head says "connected" only on the edge. If it cannot be published the
    // mirror goes back, so the next heartbeat is the retry and the head never
    // claims a Mac that was not announced.
    let came_online = state
        .db
        .set_mac_online(community, agent, &tags.device_id, true)
        .await
        .map_err(|error| format!("mac status not stored: {error}"))?;
    if came_online && !super::refresh_head_for(state, community, agent).await {
        if let Err(error) = state
            .db
            .set_mac_online(community, agent, &tags.device_id, false)
            .await
        {
            warn!(%error, "mac status not rolled back; the sweep will correct it");
        }
        return Err("placement head not published; the next heartbeat retries".to_owned());
    }

    let wake = if state
        .db
        .has_waiting_mac_wait(community, agent)
        .await
        .map_err(|error| format!("waiting tasks unreadable: {error}"))?
    {
        Some(doorbell::ring_mac_back(state, presence, tenant, agent).await)
    } else {
        None
    };
    Ok(HeartbeatOutcome::Recorded { came_online, wake })
}

/// Marks every Mac whose heartbeat expired as gone and re-publishes the head.
/// Returns how many went offline. An unreadable heartbeat is never a reason to
/// call a Mac gone.
pub async fn sweep(state: &Arc<AppState>, beats: &dyn MacHeartbeats) -> usize {
    let online = match state.db.list_mac_online_agents().await {
        Ok(rows) => rows,
        Err(error) => {
            warn!(%error, "connected Macs not listed; sweep skipped");
            return 0;
        }
    };
    let mut gone = 0;
    for row in online {
        match beats.current(row.community, &row.agent_pubkey).await {
            Ok(Some(beat)) if beat.device_id == row.device_id => continue,
            Ok(_) => {}
            Err(error) => {
                warn!(%error, "heartbeat unknown; Mac left connected this pass");
                continue;
            }
        }
        match state
            .db
            .set_mac_online(row.community, &row.agent_pubkey, &row.device_id, false)
            .await
        {
            Ok(true) => {}
            Ok(false) => continue,
            Err(error) => {
                warn!(%error, "Mac not marked gone; retried next pass");
                continue;
            }
        }
        if super::refresh_head_for(state, row.community, &row.agent_pubkey).await {
            gone += 1;
        } else if let Err(error) = state
            .db
            .set_mac_online(row.community, &row.agent_pubkey, &row.device_id, true)
            .await
        {
            warn!(%error, "Mac status not rolled back; retried next pass");
        }
    }
    gone
}

/// Reads whether `owner` owns `agent`, through the same short cache the
/// observer frames use.
async fn owns(
    state: &AppState,
    community: CommunityId,
    agent: &PublicKey,
    owner: &PublicKey,
) -> Result<bool, String> {
    let agent_bytes = agent.to_bytes().to_vec();
    let owner_bytes = owner.to_bytes().to_vec();
    let cache_key = (community, agent_bytes.clone(), owner_bytes.clone());
    if let Some(cached) = state.observer_owner_cache.get(&cache_key) {
        return Ok(cached);
    }
    let is_owner = state
        .db
        .is_agent_owner(community, &agent_bytes, &owner_bytes)
        .await
        .map_err(|error| error.to_string())?;
    state.observer_owner_cache.insert(cache_key, is_owner);
    Ok(is_owner)
}

fn within_freshness(event: &Event) -> bool {
    let now = chrono::Utc::now().timestamp();
    let at = i64::try_from(event.created_at.as_secs()).unwrap_or(i64::MAX);
    (at - now).unsigned_abs() <= FRESHNESS_SECS
}

/// Handles an EVENT of one of the three Mac hands kinds, after the caller
/// checked that the event's signer is the authenticated connection and that the
/// connection may write. Always answers the sender with exactly one `OK`.
pub async fn handle_event(event: Event, conn: Arc<ConnectionState>, state: Arc<AppState>) {
    let event_id = event.id.to_hex();
    let verify_copy = event.clone();
    match tokio::task::spawn_blocking(move || verify_event(&verify_copy)).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            conn.send(RelayMessage::ok(
                &event_id,
                false,
                &format!("invalid: {error}"),
            ));
            return;
        }
        Err(_) => {
            conn.send(RelayMessage::ok(&event_id, false, "error: internal error"));
            return;
        }
    }
    if !within_freshness(&event) {
        conn.send(RelayMessage::ok(
            &event_id,
            false,
            "invalid: mac hands frame timestamp outside the 5 minute freshness window",
        ));
        return;
    }
    let result = if u32::from(event.kind.as_u16()) == KIND_MAC_HANDS_HEARTBEAT {
        route_heartbeat(&event, &conn, &state).await
    } else {
        route_frame(&event, &conn, &state).await
    };
    match result {
        Ok(()) => conn.send(RelayMessage::ok(&event_id, true, "")),
        Err(message) => conn.send(RelayMessage::ok(&event_id, false, &message)),
    };
}

async fn route_frame(
    event: &Event,
    conn: &Arc<ConnectionState>,
    state: &Arc<AppState>,
) -> Result<(), String> {
    let route = mac_route(event)?;
    let community = conn.tenant.community();
    let is_owner = owns(state, community, &route.agent, &route.owner)
        .await
        .map_err(|error| {
            warn!(event_id = %event.id.to_hex(), "mac hands owner check failed: {error}");
            "error: internal server error".to_owned()
        })?;
    if !is_owner {
        return Err("restricted: mac hands frame is not authorized for this agent owner".into());
    }

    // Ephemeral: published for other pods and fanned out to local subscribers
    // (p-gated, so only the addressed party's subscription matches). Never stored.
    state.mark_local_event(community, &event.id);
    if let Err(error) = state
        .pubsub
        .publish_event(&conn.tenant, EventTopic::Global, event)
        .await
    {
        state
            .local_event_ids
            .invalidate(&(community, event.id.to_bytes()));
        warn!(event_id = %event.id.to_hex(), "mac hands publish failed: {error}");
    }
    debug!(
        event_id = %event.id.to_hex(),
        agent = %route.agent.to_hex(),
        owner = %route.owner.to_hex(),
        direction = ?route.direction,
        "mac hands frame fan-out"
    );
    fan_out_event_to_local_subscribers(state, community, &StoredEvent::new(event.clone(), None))
        .await;
    Ok(())
}

async fn route_heartbeat(
    event: &Event,
    conn: &Arc<ConnectionState>,
    state: &Arc<AppState>,
) -> Result<(), String> {
    let tags = heartbeat_tags(event)?;
    let community = conn.tenant.community();
    let is_owner = owns(state, community, &tags.agent, &event.pubkey)
        .await
        .map_err(|error| {
            warn!(event_id = %event.id.to_hex(), "mac hands owner check failed: {error}");
            "error: internal server error".to_owned()
        })?;
    if !is_owner {
        return Err("restricted: mac hands heartbeat is not from this agent's owner".into());
    }
    let beats = RedisHeartbeats::new(state.redis_pool.clone());
    let presence = PubsubPresence::new(Arc::clone(&state.pubsub));
    match on_heartbeat(
        state,
        &beats,
        &presence,
        &conn.tenant,
        &event.pubkey.to_bytes(),
        &tags.agent.to_bytes(),
        &tags,
    )
    .await
    {
        Ok(outcome) => {
            debug!(?outcome, "mac hands heartbeat");
            Ok(())
        }
        Err(error) => {
            warn!(%error, "mac hands heartbeat not handled");
            Err("error: heartbeat not stored".to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::AtomicU8;

    use buzz_core::observer::encrypt_observer_payload;
    use nostr::{EventBuilder, Keys, Kind, Tag};
    use tokio::sync::{mpsc, Mutex};
    use tokio_util::sync::CancellationToken;
    use uuid::Uuid;

    use super::*;

    const CALL: &str = "6f1d3a52-8f0b-4c61-9d2e-0a7b5c4e1f33";
    const DEVICE: &str = "7f3c9a52-0b1d-4e8a-9c64-2d5e1f0a8b37";

    fn sealed(from: &Keys, to: &PublicKey) -> String {
        encrypt_observer_payload(from, to, &serde_json::json!({"v": 1, "tool": "shell"}))
            .expect("encrypt")
    }

    fn tag(parts: [&str; 2]) -> Tag {
        Tag::parse(parts).expect("tag")
    }

    fn request(signer: &Keys, to: &PublicKey, agent: &PublicKey) -> Event {
        EventBuilder::new(
            Kind::Custom(KIND_MAC_HANDS_REQUEST as u16),
            sealed(signer, to),
        )
        .tags([
            tag(["p", &to.to_hex()]),
            tag([OBSERVER_AGENT_TAG, &agent.to_hex()]),
            tag([DEVICE_TAG, DEVICE]),
            tag([TURN_EVENT_TAG, &"ab".repeat(32)]),
            tag([CALL_TAG, CALL]),
        ])
        .sign_with_keys(signer)
        .expect("sign")
    }

    fn response(signer: &Keys, to: &PublicKey, agent: &PublicKey) -> Event {
        EventBuilder::new(
            Kind::Custom(KIND_MAC_HANDS_RESPONSE as u16),
            sealed(signer, to),
        )
        .tags([
            tag(["p", &to.to_hex()]),
            tag([OBSERVER_AGENT_TAG, &agent.to_hex()]),
            tag([DEVICE_TAG, DEVICE]),
            tag([CALL_TAG, CALL]),
        ])
        .sign_with_keys(signer)
        .expect("sign")
    }

    fn heartbeat(signer: &Keys, agent: &PublicKey, device: &str, name: &str) -> Event {
        EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_HEARTBEAT as u16), "")
            .tags([
                tag([OBSERVER_AGENT_TAG, &agent.to_hex()]),
                tag([DEVICE_TAG, device]),
                tag([DEVICE_NAME_TAG, name]),
            ])
            .sign_with_keys(signer)
            .expect("sign")
    }

    fn connection(
        community: CommunityId,
        who: &Keys,
    ) -> (
        Arc<ConnectionState>,
        mpsc::Receiver<axum::extract::ws::Message>,
    ) {
        let (send_tx, send_rx) = mpsc::channel(4);
        let (ctrl_tx, _ctrl_rx) = mpsc::channel(1);
        let conn = Arc::new(ConnectionState {
            conn_id: Uuid::new_v4(),
            tenant: TenantContext::resolved(community, "mac-hands.example"),
            remote_addr: "127.0.0.1:1234".parse().expect("socket addr"),
            auth_state: std::sync::Mutex::new(crate::connection::AuthState::Authenticated(
                buzz_auth::AuthContext {
                    pubkey: who.public_key(),
                    scopes: vec![],
                    channel_ids: None,
                    auth_method: buzz_auth::AuthMethod::Nip42,
                    agent_owner_pubkey: None,
                },
            )),
            subscriptions: Arc::new(Mutex::new(HashMap::new())),
            send_tx,
            ctrl_tx,
            cancel: CancellationToken::new(),
            backpressure_count: Arc::new(AtomicU8::new(0)),
            grace_limit: 3,
        });
        (conn, send_rx)
    }

    fn answer(rx: &mut mpsc::Receiver<axum::extract::ws::Message>) -> (bool, String) {
        let axum::extract::ws::Message::Text(text) = rx.try_recv().expect("an OK was sent") else {
            panic!("expected a text relay message");
        };
        let frame: serde_json::Value = serde_json::from_str(&text).expect("relay frame JSON");
        assert_eq!(frame[0], "OK");
        (
            frame[2].as_bool().expect("accepted flag"),
            frame[3].as_str().expect("message").to_owned(),
        )
    }

    #[test]
    fn the_heartbeat_key_has_the_contract_shape() {
        let community = CommunityId::from_uuid(Uuid::nil());
        let key = heartbeat_key(community, &[0xab; 32]);
        assert_eq!(key, format!("machands:{community}:{}", "ab".repeat(32)));
    }

    #[test]
    fn the_stored_beat_has_the_contract_fields() {
        let beat = Beat {
            device_id: DEVICE.to_string(),
            device_name: "Basheer's MacBook".to_string(),
            at: 1_764_072_000,
        };
        let json = serde_json::to_value(&beat).expect("serialize");
        assert_eq!(
            json,
            serde_json::json!({
                "device_id": DEVICE,
                "device_name": "Basheer's MacBook",
                "at": 1_764_072_000
            })
        );
    }

    #[test]
    fn only_the_three_kinds_are_mac_hands_kinds() {
        for kind in [24210u32, 24211, 24212] {
            assert!(is_mac_hands_kind(kind));
        }
        for kind in [24200u32, 24209, 24213, 9, 30682] {
            assert!(!is_mac_hands_kind(kind), "kind {kind}");
        }
    }

    /// The relay never forwards a frame unless the owner check passes, and a
    /// frame only ever travels agent to owner (request) or owner to agent
    /// (response). Both guards live in this one test so removing either fails it.
    #[tokio::test]
    async fn mac_frames_only_route_between_agent_and_owner() {
        let agent = Keys::generate();
        let owner = Keys::generate();
        let stranger = Keys::generate();

        // The two legal shapes.
        let ask = request(&agent, &owner.public_key(), &agent.public_key());
        let route = mac_route(&ask).expect("agent to owner request");
        assert_eq!(route.agent, agent.public_key());
        assert_eq!(route.owner, owner.public_key());
        assert_eq!(route.direction, Direction::Request);
        let reply = response(&owner, &agent.public_key(), &agent.public_key());
        let route = mac_route(&reply).expect("owner to agent response");
        assert_eq!(route.agent, agent.public_key());
        assert_eq!(route.owner, owner.public_key());
        assert_eq!(route.direction, Direction::Response);

        // A request signed by the owner, a response signed by the agent, a call
        // the agent addresses to itself, and a stranger signing for the agent
        // are all refused by the route itself.
        for (name, event) in [
            (
                "request signed by the owner",
                request(&owner, &agent.public_key(), &agent.public_key()),
            ),
            (
                "response signed by the agent",
                response(&agent, &agent.public_key(), &agent.public_key()),
            ),
            (
                "agent addresses a request to itself",
                request(&agent, &agent.public_key(), &agent.public_key()),
            ),
            (
                "stranger signs a request for the agent",
                request(&stranger, &owner.public_key(), &agent.public_key()),
            ),
            (
                "stranger signs a response for the agent",
                response(&stranger, &owner.public_key(), &agent.public_key()),
            ),
        ] {
            assert!(mac_route(&event).is_err(), "{name} must not route");
        }

        // The route cannot tell who the owner is: an agent can address a request
        // to anyone. The owner check refuses it, and nothing is forwarded.
        let community = CommunityId::from_uuid(Uuid::new_v4());
        let state = crate::state::tests::test_state().await;
        state.observer_owner_cache.insert(
            (
                community,
                agent.public_key().to_bytes().to_vec(),
                stranger.public_key().to_bytes().to_vec(),
            ),
            false,
        );
        state.observer_owner_cache.insert(
            (
                community,
                agent.public_key().to_bytes().to_vec(),
                owner.public_key().to_bytes().to_vec(),
            ),
            true,
        );
        let to_stranger = request(&agent, &stranger.public_key(), &agent.public_key());
        let (conn, mut rx) = connection(community, &agent);
        handle_event(to_stranger, conn, Arc::clone(&state)).await;
        let (accepted, message) = answer(&mut rx);
        assert!(!accepted);
        assert_eq!(
            message,
            "restricted: mac hands frame is not authorized for this agent owner"
        );

        // A response from someone who is not the owner is refused the same way.
        let forged = response(&stranger, &agent.public_key(), &agent.public_key());
        let (conn, mut rx) = connection(community, &stranger);
        handle_event(forged, conn, Arc::clone(&state)).await;
        let (accepted, message) = answer(&mut rx);
        assert!(!accepted);
        assert_eq!(
            message,
            "restricted: mac hands frame is not authorized for this agent owner"
        );

        // The owner's heartbeat for someone else's agent is refused too.
        let someone_elses = heartbeat(&stranger, &agent.public_key(), DEVICE, "Mac");
        let (conn, mut rx) = connection(community, &stranger);
        handle_event(someone_elses, conn, Arc::clone(&state)).await;
        let (accepted, message) = answer(&mut rx);
        assert!(!accepted);
        assert_eq!(
            message,
            "restricted: mac hands heartbeat is not from this agent's owner"
        );
    }

    #[test]
    fn a_frame_needs_every_tag_and_sealed_content() {
        let agent = Keys::generate();
        let owner = Keys::generate();
        let sealed_text = sealed(&agent, &owner.public_key());
        let build = |tags: Vec<Tag>, content: &str| {
            EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_REQUEST as u16), content)
                .tags(tags)
                .sign_with_keys(&agent)
                .expect("sign")
        };
        let full = || {
            vec![
                tag(["p", &owner.public_key().to_hex()]),
                tag([OBSERVER_AGENT_TAG, &agent.public_key().to_hex()]),
                tag([DEVICE_TAG, DEVICE]),
                tag([TURN_EVENT_TAG, &"ab".repeat(32)]),
                tag([CALL_TAG, CALL]),
            ]
        };
        assert!(mac_route(&build(full(), &sealed_text)).is_ok());
        assert!(
            mac_route(&build(full(), "not encrypted")).is_err(),
            "plaintext is refused"
        );
        for missing in [
            "p",
            OBSERVER_AGENT_TAG,
            DEVICE_TAG,
            TURN_EVENT_TAG,
            CALL_TAG,
        ] {
            let tags: Vec<Tag> = full()
                .into_iter()
                .filter(|t| t.kind().to_string() != missing)
                .collect();
            assert!(
                mac_route(&build(tags, &sealed_text)).is_err(),
                "a request without {missing} must not route"
            );
        }
        let mut doubled = full();
        doubled.push(tag([DEVICE_TAG, "other-device"]));
        assert!(mac_route(&build(doubled, &sealed_text)).is_err());
        for (name, bad) in [
            (DEVICE_TAG, "has space"),
            (CALL_TAG, "not-a-uuid"),
            (TURN_EVENT_TAG, "short"),
        ] {
            let tags: Vec<Tag> = full()
                .into_iter()
                .map(|t| {
                    if t.kind().to_string() == name {
                        tag([name, bad])
                    } else {
                        t
                    }
                })
                .collect();
            assert!(
                mac_route(&build(tags, &sealed_text)).is_err(),
                "{name}={bad:?} must not route"
            );
        }
    }

    fn prefs_event(signer: &Keys, agent: &PublicKey, p: &PublicKey, content: &str) -> Event {
        EventBuilder::new(
            Kind::Custom(buzz_core::kind::KIND_MAC_WAIT_PREFS as u16),
            content,
        )
        .tags([
            tag(["d", CALL]),
            tag(["p", &p.to_hex()]),
            tag([OBSERVER_AGENT_TAG, &agent.to_hex()]),
        ])
        .sign_with_keys(signer)
        .expect("sign")
    }

    #[test]
    fn a_notify_me_choice_names_the_task_the_agent_and_a_boolean() {
        let owner = Keys::generate();
        let agent = Keys::generate();
        let ok = |content: &str| {
            wait_prefs(&prefs_event(
                &owner,
                &agent.public_key(),
                &agent.public_key(),
                content,
            ))
        };
        let on = ok(r#"{"v":1,"notify":true}"#).expect("on");
        assert_eq!(on.agent, agent.public_key());
        assert_eq!(on.wait_id.to_string(), CALL);
        assert!(on.notify);
        assert!(!ok(r#"{"v":1,"notify":false}"#).expect("off").notify);
        for bad in [
            "",
            "{}",
            r#"{"v":2,"notify":true}"#,
            r#"{"v":1,"notify":"yes"}"#,
            r#"{"v":1,"notify":true,"extra":1}"#,
        ] {
            assert!(ok(bad).is_err(), "{bad:?}");
        }
        // `p` must be the agent, and the agent cannot set its own choice.
        let stranger = Keys::generate();
        assert!(wait_prefs(&prefs_event(
            &owner,
            &agent.public_key(),
            &stranger.public_key(),
            r#"{"v":1,"notify":true}"#
        ))
        .is_err());
        assert!(wait_prefs(&prefs_event(
            &agent,
            &agent.public_key(),
            &agent.public_key(),
            r#"{"v":1,"notify":true}"#
        ))
        .is_err());
    }

    #[test]
    fn a_heartbeat_names_the_agent_the_device_and_the_mac() {
        let owner = Keys::generate();
        let agent = Keys::generate();
        let tags = heartbeat_tags(&heartbeat(
            &owner,
            &agent.public_key(),
            DEVICE,
            "Basheer's MacBook",
        ))
        .expect("heartbeat");
        assert_eq!(
            tags,
            HeartbeatTags {
                agent: agent.public_key(),
                device_id: DEVICE.to_string(),
                device_name: "Basheer's MacBook".to_string(),
            }
        );
        for (device, name) in [
            ("has space", "Mac"),
            ("", "Mac"),
            (DEVICE, ""),
            (DEVICE, &"n".repeat(81)),
            (DEVICE, "bad\nname"),
        ] {
            assert!(
                heartbeat_tags(&heartbeat(&owner, &agent.public_key(), device, name)).is_err(),
                "{device:?} / {name:?}"
            );
        }
        // The agent cannot lend itself.
        assert!(heartbeat_tags(&heartbeat(&agent, &agent.public_key(), DEVICE, "Mac")).is_err());
    }
}

#[cfg(test)]
mod postgres_tests {
    use buzz_core::agent_placement::{Home, MacHands, PlacementHead, PlacementStatus};
    use buzz_core::kind::KIND_AGENT_PLACEMENT_HEAD;

    use super::*;
    use crate::cloud_agents::presence::FakePresence;
    use crate::cloud_agents::test_support::{fixture, Fixture};
    use crate::handlers::company_initiative::load_head;

    const DEVICE: &str = "7f3c9a52-0b1d-4e8a-9c64-2d5e1f0a8b37";

    fn mac() -> MacHands {
        MacHands {
            device_id: DEVICE.to_string(),
            device_name: "Basheer's MacBook".to_string(),
        }
    }

    fn tags(f: &Fixture, device: &str) -> HeartbeatTags {
        HeartbeatTags {
            agent: PublicKey::from_slice(&f.agent).expect("agent key"),
            device_id: device.to_string(),
            device_name: "Basheer's MacBook".to_string(),
        }
    }

    async fn tenant_of(f: &Fixture) -> TenantContext {
        let host = f
            .state
            .db
            .lookup_community_host(f.community)
            .await
            .expect("host lookup")
            .expect("host");
        TenantContext::resolved(f.community, host)
    }

    /// A cloud agent whose owner lends `mac()`.
    async fn lending_agent() -> Fixture {
        let f = fixture().await;
        f.flip(0, Home::Cloud).await;
        let mut conn = f.pool.acquire().await.expect("connection");
        buzz_db::cloud_agents::set_mac_hands_in(&mut conn, f.community, &f.agent, Some(&mac()))
            .await
            .expect("lend");
        f
    }

    async fn beat(
        f: &Fixture,
        beats: &FakeHeartbeats,
        presence: &FakePresence,
        signer: &[u8],
        device: &str,
    ) -> HeartbeatOutcome {
        on_heartbeat(
            &f.state,
            beats,
            presence,
            &tenant_of(f).await,
            signer,
            &f.agent,
            &tags(f, device),
        )
        .await
        .expect("heartbeat handled")
    }

    async fn published_head(f: &Fixture) -> PlacementHead {
        let stored = load_head(
            &f.state,
            f.community,
            KIND_AGENT_PLACEMENT_HEAD,
            &hex::encode(&f.agent),
        )
        .await
        .expect("read head")
        .expect("a head was published");
        serde_json::from_str(&stored.event.content).expect("parse head")
    }

    async fn starts(f: &Fixture) -> usize {
        f.journal()
            .await
            .iter()
            .filter(|(op, ..)| op == "start")
            .count()
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn a_notify_me_choice_needs_the_owner_and_a_real_task() {
        let f = lending_agent().await;
        let wait = match f
            .state
            .db
            .create_mac_wait(
                f.community,
                &f.agent,
                uuid::Uuid::new_v4(),
                &[7u8; 32],
                "need",
            )
            .await
            .expect("wait row")
        {
            buzz_db::cloud_mac_waits::CreateWait::Created(id) => id,
            other => panic!("expected a new row, got {other:?}"),
        };
        // The owner as the users table knows it.
        sqlx::query("INSERT INTO users (community_id, pubkey) VALUES ($1, $2)")
            .bind(f.community.as_uuid())
            .bind(&f.owner)
            .execute(&f.pool)
            .await
            .expect("owner user");
        sqlx::query(
            "INSERT INTO users (community_id, pubkey, agent_owner_pubkey) VALUES ($1, $2, $3)",
        )
        .bind(f.community.as_uuid())
        .bind(&f.agent)
        .bind(&f.owner)
        .execute(&f.pool)
        .await
        .expect("agent user");
        let prefs = |wait_id| WaitPrefs {
            agent: PublicKey::from_slice(&f.agent).expect("agent key"),
            wait_id,
            notify: false,
        };
        let db = &f.state.db;
        assert_eq!(
            authorize_wait_prefs(db, f.community, &f.owner, &prefs(wait)).await,
            Ok(())
        );
        assert_eq!(
            authorize_wait_prefs(db, f.community, &[9u8; 32], &prefs(wait)).await,
            Err(PrefsRefusal::NotOwner),
            "only the owner sets the choice"
        );
        assert_eq!(
            authorize_wait_prefs(db, f.community, &f.owner, &prefs(uuid::Uuid::new_v4())).await,
            Err(PrefsRefusal::UnknownTask),
            "a made-up task id is refused"
        );
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn heartbeat_without_waits_does_not_wake() {
        let f = lending_agent().await;
        let beats = FakeHeartbeats::default();
        let presence = FakePresence::default();
        for _ in 0..3 {
            let outcome = beat(&f, &beats, &presence, &f.owner, DEVICE).await;
            assert!(
                matches!(outcome, HeartbeatOutcome::Recorded { wake: None, .. }),
                "{outcome:?}"
            );
        }
        assert_eq!(
            starts(&f).await,
            0,
            "heartbeats alone never start a machine"
        );
        assert_eq!(f.row().await.status, Some(PlacementStatus::Asleep));
        assert!(beats.has(f.community, &f.agent));
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn heartbeat_with_a_waiting_row_wakes_once() {
        let f = lending_agent().await;
        f.state
            .db
            .create_mac_wait(
                f.community,
                &f.agent,
                uuid::Uuid::new_v4(),
                &[7u8; 32],
                "Photos in Downloads",
            )
            .await
            .expect("wait row");
        let beats = FakeHeartbeats::default();
        let presence = FakePresence::default();
        let first = beat(&f, &beats, &presence, &f.owner, DEVICE).await;
        assert!(
            matches!(
                first,
                HeartbeatOutcome::Recorded {
                    wake: Some(WakeOutcome::Woke),
                    ..
                }
            ),
            "{first:?}"
        );
        assert_eq!(f.row().await.status, Some(PlacementStatus::Waking));
        let second = beat(&f, &beats, &presence, &f.owner, DEVICE).await;
        assert!(
            matches!(
                second,
                HeartbeatOutcome::Recorded {
                    wake: Some(WakeOutcome::Debounced),
                    ..
                }
            ),
            "{second:?}"
        );
        assert_eq!(starts(&f).await, 1, "one wake for one waiting task");

        // Once the agent is connected there is nothing to ring.
        presence.set(&f.agent, true);
        let third = beat(&f, &beats, &presence, &f.owner, DEVICE).await;
        assert!(
            matches!(
                third,
                HeartbeatOutcome::Recorded {
                    wake: Some(WakeOutcome::Present),
                    ..
                }
            ),
            "{third:?}"
        );
        assert_eq!(starts(&f).await, 1);
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn only_the_named_mac_of_the_owner_counts() {
        let f = lending_agent().await;
        f.state
            .db
            .create_mac_wait(
                f.community,
                &f.agent,
                uuid::Uuid::new_v4(),
                &[7u8; 32],
                "need",
            )
            .await
            .expect("wait row");
        let beats = FakeHeartbeats::default();
        let presence = FakePresence::default();
        // A second Mac on the same owner key.
        assert_eq!(
            beat(&f, &beats, &presence, &f.owner, "other-mac").await,
            HeartbeatOutcome::Ignored(Ignored::NotLending)
        );
        // Someone who is not the owner.
        assert_eq!(
            beat(&f, &beats, &presence, &[9u8; 32], DEVICE).await,
            HeartbeatOutcome::Ignored(Ignored::NotOwner)
        );
        assert!(!beats.has(f.community, &f.agent), "nothing was recorded");
        assert_eq!(starts(&f).await, 0, "and nothing was woken");
        assert!(!f.row().await.mac_online);
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn head_follows_the_mac_coming_and_going() {
        let f = lending_agent().await;
        let beats = FakeHeartbeats::default();
        let presence = FakePresence::default();

        let first = beat(&f, &beats, &presence, &f.owner, DEVICE).await;
        assert!(
            matches!(
                first,
                HeartbeatOutcome::Recorded {
                    came_online: true,
                    ..
                }
            ),
            "{first:?}"
        );
        let head = published_head(&f).await;
        assert!(head.mac_online, "the head says the Mac is connected");
        assert_eq!(head.mac_hands, Some(mac()));

        // Later beats change nothing and publish nothing new.
        let stored_before = load_head(
            &f.state,
            f.community,
            KIND_AGENT_PLACEMENT_HEAD,
            &hex::encode(&f.agent),
        )
        .await
        .expect("read head")
        .expect("head")
        .event
        .id;
        let again = beat(&f, &beats, &presence, &f.owner, DEVICE).await;
        assert!(
            matches!(
                again,
                HeartbeatOutcome::Recorded {
                    came_online: false,
                    ..
                }
            ),
            "{again:?}"
        );
        let stored_after = load_head(
            &f.state,
            f.community,
            KIND_AGENT_PLACEMENT_HEAD,
            &hex::encode(&f.agent),
        )
        .await
        .expect("read head")
        .expect("head")
        .event
        .id;
        assert_eq!(
            stored_before, stored_after,
            "a repeat beat is not a head change"
        );

        // While the heartbeat is current the sweep leaves the Mac connected.
        assert_eq!(sweep(&f.state, &beats).await, 0);
        assert!(published_head(&f).await.mac_online);

        // The heartbeat expires: the next sweep says the Mac is gone.
        beats.expire(f.community, &f.agent);
        assert_eq!(sweep(&f.state, &beats).await, 1);
        assert!(!published_head(&f).await.mac_online);
        assert!(!f.row().await.mac_online);
        assert_eq!(sweep(&f.state, &beats).await, 0, "nothing left to sweep");
    }

    #[tokio::test]
    #[ignore = "requires Postgres and Redis"]
    async fn heartbeat_sets_the_redis_key_with_expiry() {
        let redis_url = std::env::var("REDIS_URL").expect("test Redis URL required");
        let pool = deadpool_redis::Config::from_url(redis_url)
            .create_pool(Some(deadpool_redis::Runtime::Tokio1))
            .expect("redis pool");
        let beats = RedisHeartbeats::new(pool.clone());
        let community = CommunityId::from_uuid(uuid::Uuid::new_v4());
        let agent = [0x5au8; 32];
        let beat = Beat {
            device_id: DEVICE.to_string(),
            device_name: "Basheer's MacBook".to_string(),
            at: 1_764_072_000,
        };
        beats
            .record(community, &agent, &beat)
            .await
            .expect("record");

        let key = heartbeat_key(community, &agent);
        let mut conn = pool.get().await.expect("connection");
        let raw: String = redis::cmd("GET")
            .arg(&key)
            .query_async(&mut conn)
            .await
            .expect("get");
        let stored: serde_json::Value = serde_json::from_str(&raw).expect("json");
        assert_eq!(stored["device_id"], DEVICE);
        assert_eq!(stored["device_name"], "Basheer's MacBook");
        assert_eq!(stored["at"], 1_764_072_000);
        let ttl: i64 = redis::cmd("TTL")
            .arg(&key)
            .query_async(&mut conn)
            .await
            .expect("ttl");
        assert!(
            ttl > 0 && ttl <= HEARTBEAT_TTL_SECS as i64,
            "the key expires within {HEARTBEAT_TTL_SECS} s, got {ttl}"
        );
        assert_eq!(
            beats.current(community, &agent).await.expect("current"),
            Some(beat)
        );
        let _: () = redis::cmd("DEL")
            .arg(&key)
            .query_async(&mut conn)
            .await
            .expect("cleanup");
        assert_eq!(beats.current(community, &agent).await.expect("gone"), None);
    }
}
