//! The rules for answering a cloud agent's request to use this Mac.
//!
//! One [`Bridge`] lives for one (community, owner) scope. It decides, for each
//! request frame, whether to ignore it, refuse it or run it, and it owns the
//! lending state: which agents this Mac lends to, and which are being turned
//! off.
//!
//! The order of the checks is the safety argument and must not be rearranged:
//!
//! 1. the frame is for this owner, signed by the lent agent, and names this
//!    device (anything else is ignored: another Mac answers for it);
//! 2. lending is on for that agent here;
//! 3. the turn that asked was authored by the owner (looked up on the relay,
//!    never trusted from the frame);
//! 4. only then is the content decrypted and a tool run.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nostr::{Event, Keys, Kind, PublicKey};
use serde::Deserialize;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::device::MacDevice;
use super::executor::{BoxFuture, ExecError, ToolExecutor};
use super::protocol::{
    build_heartbeat, build_lending_off, build_response, decrypt_request, error_body, fit_result,
    is_hex_id, ok_body, request_tags, FrameError, KIND_MAC_HANDS_REQUEST,
    MAX_RESULT_PLAINTEXT_BYTES,
};

/// Requests one agent may have waiting or running at once.
const MAX_QUEUED_PER_AGENT: usize = 8;
/// A lending-off command that was accepted but whose head change has not been
/// seen is sent again after this long.
const OFF_RESEND_AFTER: Duration = Duration::from_secs(120);

/// Publishes a signed frame to the relay.
pub(crate) trait FramePublisher: Send + Sync + 'static {
    fn publish(&self, event: Event) -> BoxFuture<'_, Result<(), String>>;
}

/// Who wrote an event, as the relay holds it.
pub(crate) trait TurnAuthors: Send + Sync + 'static {
    /// The author pubkey (hex) of event `event_id`, or `None` when the relay
    /// has no such event. `Err` means the relay could not be asked.
    fn author_of<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, Result<Option<String>, String>>;
}

/// Tells the interface a call started or ended.
pub(crate) trait CallNotifier: Send + Sync + 'static {
    fn started(&self, agent: &str, agent_name: &str, tool: &str, summary: &str);
    fn ended(&self, agent: &str);
}

/// Saves the agents whose lending is being turned off, so a failed or
/// interrupted turn-off is retried after a restart.
pub(crate) type PersistPending = dyn Fn(&[String]) -> Result<(), String> + Send + Sync;

/// One agent's lending setting as the placement head says it, pushed by the
/// interface. `device_id` is `None` when the agent does not use a Mac.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LendingEntry {
    /// Agent pubkey, hex.
    pub agent: String,
    /// The lending Mac's device id, or `None`.
    #[serde(default)]
    pub device_id: Option<String>,
    /// The lending Mac's name.
    #[serde(default)]
    pub device_name: Option<String>,
    /// The agent's display name, for the banner and the menu bar.
    #[serde(default)]
    pub agent_name: Option<String>,
    /// The head's generation, for the compare-and-swap of a turn-off.
    #[serde(default)]
    pub generation: u64,
}

/// What became of one request frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// Not for this Mac or not well formed: no answer.
    Ignored,
    /// An answer was sent: `Ok` for a result, `Err` for a refusal or failure.
    Answered(Result<(), FrameError>),
}

/// What [`Bridge::apply_lending`] changed.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Applied {
    /// Agents this Mac no longer lends to: end their tool servers.
    pub(crate) ended: Vec<String>,
}

struct Lent {
    device_name: String,
    agent_name: String,
    generation: u64,
}

struct PendingOff {
    generation: u64,
    last_try: Option<(Instant, bool)>,
}

#[derive(Default)]
struct State {
    lent: HashMap<String, Lent>,
    pending_off: BTreeMap<String, PendingOff>,
    /// Running and waiting calls per agent, by call number, so Stop can
    /// cancel them all and a finished call removes only itself.
    active: HashMap<String, Vec<(u64, CancellationToken)>>,
    next_call: u64,
    queued: HashMap<String, usize>,
}

/// The seams a [`Bridge`] talks through.
pub(crate) struct BridgeIo {
    pub(crate) executor: Arc<dyn ToolExecutor>,
    pub(crate) publisher: Arc<dyn FramePublisher>,
    pub(crate) authors: Arc<dyn TurnAuthors>,
    pub(crate) notifier: Arc<dyn CallNotifier>,
    pub(crate) persist: Arc<PersistPending>,
}

pub(crate) struct Bridge {
    owner: Keys,
    device: MacDevice,
    executor: Arc<dyn ToolExecutor>,
    publisher: Arc<dyn FramePublisher>,
    authors: Arc<dyn TurnAuthors>,
    notifier: Arc<dyn CallNotifier>,
    persist: Arc<PersistPending>,
    state: Mutex<State>,
}

impl Bridge {
    pub(crate) fn new(
        owner: Keys,
        device: MacDevice,
        io: BridgeIo,
        pending_off: Vec<String>,
    ) -> Self {
        let state = State {
            pending_off: pending_off
                .into_iter()
                .map(|agent| {
                    (
                        agent,
                        PendingOff {
                            generation: 0,
                            last_try: None,
                        },
                    )
                })
                .collect(),
            ..State::default()
        };
        Self {
            owner,
            device,
            executor: io.executor,
            publisher: io.publisher,
            authors: io.authors,
            notifier: io.notifier,
            persist: io.persist,
            state: Mutex::new(state),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn device(&self) -> &MacDevice {
        &self.device
    }

    /// Takes the full set of lending settings the interface read from the
    /// placement heads. One call replaces the whole picture, so a setting that
    /// vanished cannot linger.
    pub(crate) fn apply_lending(&self, entries: &[LendingEntry]) -> Applied {
        let mut naming: HashMap<String, (String, String, u64)> = HashMap::new();
        for entry in entries {
            if entry.device_id.as_deref() == Some(self.device.device_id.as_str()) {
                naming.insert(
                    entry.agent.trim().to_ascii_lowercase(),
                    (
                        entry.device_name.clone().unwrap_or_default(),
                        entry.agent_name.clone().unwrap_or_default(),
                        entry.generation,
                    ),
                );
            }
        }
        let mut state = self.lock();
        let before_pending: Vec<String> = state.pending_off.keys().cloned().collect();
        // A turn-off is finished once the head no longer names this Mac.
        state
            .pending_off
            .retain(|agent, _| naming.contains_key(agent));
        for (agent, pending) in state.pending_off.iter_mut() {
            if let Some((_, _, generation)) = naming.get(agent) {
                pending.generation = *generation;
            }
        }
        let mut next: HashMap<String, Lent> = HashMap::new();
        for (agent, (device_name, agent_name, generation)) in naming {
            if state.pending_off.contains_key(&agent) {
                continue;
            }
            next.insert(
                agent,
                Lent {
                    device_name,
                    agent_name,
                    generation,
                },
            );
        }
        let ended: Vec<String> = state
            .lent
            .keys()
            .filter(|agent| !next.contains_key(*agent))
            .cloned()
            .collect();
        state.lent = next;
        let after_pending: Vec<String> = state.pending_off.keys().cloned().collect();
        drop(state);
        if before_pending != after_pending {
            self.save_pending(&after_pending);
        }
        Applied { ended }
    }

    fn save_pending(&self, pending: &[String]) {
        if let Err(error) = (self.persist)(pending) {
            eprintln!("buzz-desktop: mac hands: could not save the turn-off list: {error}");
        }
    }

    /// The signed heartbeats to send now: one per agent this Mac lends to.
    /// Empty when no setting names this device, so heartbeats exist only while
    /// lending does.
    pub(crate) fn heartbeat_frames(&self) -> Vec<Event> {
        let state = self.lock();
        let mut frames = Vec::new();
        for (agent, lent) in state.lent.iter() {
            match build_heartbeat(
                &self.owner,
                agent,
                &self.device.device_id,
                &lent.device_name,
            ) {
                Ok(event) => frames.push(event),
                Err(error) => {
                    eprintln!("buzz-desktop: mac hands: could not build a heartbeat: {error}")
                }
            }
        }
        frames
    }

    /// Whether any agent is lent to or being turned off.
    pub(crate) fn has_work(&self) -> bool {
        let state = self.lock();
        !state.lent.is_empty() || !state.pending_off.is_empty()
    }

    /// Answers one request frame. See the module docs for the check order.
    pub(crate) async fn handle_request(self: &Arc<Self>, event: Event) -> Outcome {
        if event.kind != Kind::Custom(KIND_MAC_HANDS_REQUEST) {
            return Outcome::Ignored;
        }
        let Some(tags) = request_tags(&event) else {
            return Outcome::Ignored;
        };
        let owner_hex = self.owner.public_key().to_hex();
        if tags.p != owner_hex
            || event.pubkey.to_hex() != tags.agent
            || tags.device != self.device.device_id
        {
            return Outcome::Ignored;
        }
        let Ok(agent_key) = PublicKey::from_hex(&tags.agent) else {
            return Outcome::Ignored;
        };
        let reply = |error: FrameError, message: &str| {
            let body = error_body(error, message);
            self.respond(&agent_key, &tags.call, body)
        };

        if !self.lock().lent.contains_key(&tags.agent) {
            reply(
                FrameError::LendingOff,
                "Your Mac is not lent to this agent.",
            )
            .await;
            return Outcome::Answered(Err(FrameError::LendingOff));
        }

        let Some(_slot) = QueueSlot::take(self, &tags.agent) else {
            reply(FrameError::Failed, "Your Mac is busy with other requests.").await;
            return Outcome::Answered(Err(FrameError::Failed));
        };

        // The turn that asked must be the owner's own message.
        if !is_hex_id(&tags.turn_event) {
            reply(
                FrameError::RefusedNotOwner,
                "Only your own messages can use your Mac.",
            )
            .await;
            return Outcome::Answered(Err(FrameError::RefusedNotOwner));
        }
        match self.authors.author_of(&tags.turn_event).await {
            Ok(Some(author)) if author.eq_ignore_ascii_case(&owner_hex) => {}
            Ok(_) => {
                reply(
                    FrameError::RefusedNotOwner,
                    "Only your own messages can use your Mac.",
                )
                .await;
                return Outcome::Answered(Err(FrameError::RefusedNotOwner));
            }
            Err(error) => {
                reply(
                    FrameError::Failed,
                    &format!("Could not check who asked: {error}"),
                )
                .await;
                return Outcome::Answered(Err(FrameError::Failed));
            }
        }

        let body = match decrypt_request(&self.owner, &agent_key, &event) {
            Ok(body) => body,
            Err(error) => {
                reply(FrameError::Failed, &error).await;
                return Outcome::Answered(Err(FrameError::Failed));
            }
        };

        let cancel = CancellationToken::new();
        // Lending may have been turned off while the owner check ran.
        let registered = {
            let mut state = self.lock();
            if state.lent.contains_key(&tags.agent) {
                state.next_call += 1;
                let call_number = state.next_call;
                state
                    .active
                    .entry(tags.agent.clone())
                    .or_default()
                    .push((call_number, cancel.clone()));
                Some(call_number)
            } else {
                None
            }
        };
        let Some(call_number) = registered else {
            reply(
                FrameError::LendingOff,
                "Your Mac is not lent to this agent.",
            )
            .await;
            return Outcome::Answered(Err(FrameError::LendingOff));
        };

        let summary = summarize(&body.tool, &body.arguments);
        let agent_name = self
            .lock()
            .lent
            .get(&tags.agent)
            .map(|lent| lent.agent_name.clone())
            .unwrap_or_default();
        self.notifier
            .started(&tags.agent, &agent_name, &body.tool, &summary);
        let result = self
            .executor
            .call(&tags.agent, &body.tool, body.arguments, cancel.clone())
            .await;
        self.notifier.ended(&tags.agent);
        {
            let mut state = self.lock();
            if let Some(tokens) = state.active.get_mut(&tags.agent) {
                tokens.retain(|(number, _)| *number != call_number);
                if tokens.is_empty() {
                    state.active.remove(&tags.agent);
                }
            }
        }

        match result {
            Ok(value) => match fit_result(&value, MAX_RESULT_PLAINTEXT_BYTES) {
                Ok(fitted) => {
                    self.respond(&agent_key, &tags.call, ok_body(&fitted)).await;
                    Outcome::Answered(Ok(()))
                }
                Err(error) => {
                    reply(
                        error,
                        "The result is too large to send from your Mac. Ask for less at a time.",
                    )
                    .await;
                    Outcome::Answered(Err(error))
                }
            },
            Err(ExecError::Stopped) => {
                reply(FrameError::Stopped, "You stopped this on your Mac.").await;
                Outcome::Answered(Err(FrameError::Stopped))
            }
            Err(ExecError::Failed(message)) => {
                reply(FrameError::Failed, &message).await;
                Outcome::Answered(Err(FrameError::Failed))
            }
        }
    }

    async fn respond(&self, agent: &PublicKey, call_id: &str, body: Value) {
        let event = match build_response(&self.owner, agent, &self.device.device_id, call_id, &body)
        {
            Ok(event) => event,
            Err(error) => {
                eprintln!("buzz-desktop: mac hands: could not build an answer: {error}");
                return;
            }
        };
        if let Err(error) = self.publisher.publish(event).await {
            // An answer is ephemeral: the agent's own timeout turns a lost one
            // into "Mac is off", which is honest. Nothing to retry.
            eprintln!("buzz-desktop: mac hands: could not send an answer: {error}");
        }
    }

    /// Stop: ends the running command, turns lending off for `agent` in the
    /// placement head (one `setMacHands` with null), and ends its tool server.
    /// Also serves "Don't let this agent use this Mac" when nothing is running.
    ///
    /// The turn-off is recorded durably first and retried until the head stops
    /// naming this Mac, so a failed publish is never lost.
    pub(crate) async fn stop_agent(&self, agent: &str) {
        let agent = agent.trim().to_ascii_lowercase();
        let (tokens, was_lent, pending) = {
            let mut state = self.lock();
            let tokens = state.active.remove(&agent).unwrap_or_default();
            let lent = state.lent.remove(&agent);
            let was_lent = lent.is_some();
            if let Some(lent) = lent {
                state.pending_off.insert(
                    agent.clone(),
                    PendingOff {
                        generation: lent.generation,
                        last_try: None,
                    },
                );
            }
            let pending: Vec<String> = state.pending_off.keys().cloned().collect();
            (tokens, was_lent, pending)
        };
        for (_, token) in &tokens {
            token.cancel();
        }
        if was_lent {
            self.save_pending(&pending);
        }
        self.executor.end_agent(&agent).await;
        self.retry_pending_off().await;
    }

    /// Sends the lending-off command for every agent that is due. An accepted
    /// one is not sent again until [`OFF_RESEND_AFTER`] has passed with the
    /// head still naming this Mac.
    pub(crate) async fn retry_pending_off(&self) {
        let due: Vec<(String, u64)> = {
            let state = self.lock();
            state
                .pending_off
                .iter()
                .filter(|(_, pending)| match pending.last_try {
                    None => true,
                    Some((_, false)) => true,
                    Some((at, true)) => at.elapsed() >= OFF_RESEND_AFTER,
                })
                .map(|(agent, pending)| (agent.clone(), pending.generation))
                .collect()
        };
        for (agent, generation) in due {
            let outcome = match build_lending_off(&self.owner, &agent, generation) {
                Ok(event) => self.publisher.publish(event).await,
                Err(error) => Err(error),
            };
            if let Err(error) = &outcome {
                eprintln!("buzz-desktop: mac hands: could not turn lending off: {error}");
            }
            let mut state = self.lock();
            if let Some(pending) = state.pending_off.get_mut(&agent) {
                pending.last_try = Some((Instant::now(), outcome.is_ok()));
            }
        }
    }

    /// Ends the tool servers of agents this Mac no longer lends to.
    pub(crate) async fn end_agents(&self, agents: &[String]) {
        for agent in agents {
            self.executor.end_agent(agent).await;
        }
    }

    /// Ends every tool server and cancels every running call. Used when the
    /// scope ends (community switch, sign-out, quit).
    pub(crate) async fn shutdown(&self) {
        let (agents, tokens): (Vec<String>, Vec<(u64, CancellationToken)>) = {
            let mut state = self.lock();
            let agents = state
                .lent
                .keys()
                .chain(state.active.keys())
                .cloned()
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect();
            let tokens = state
                .active
                .drain()
                .flat_map(|(_, tokens)| tokens)
                .collect();
            (agents, tokens)
        };
        for (_, token) in tokens {
            token.cancel();
        }
        for agent in agents {
            self.executor.end_agent(&agent).await;
        }
    }
}

/// Holds one of an agent's queue places and gives it back on drop.
struct QueueSlot {
    bridge: Arc<Bridge>,
    agent: String,
}

impl QueueSlot {
    fn take(bridge: &Arc<Bridge>, agent: &str) -> Option<Self> {
        let mut state = bridge.lock();
        let queued = state.queued.entry(agent.to_string()).or_insert(0);
        if *queued >= MAX_QUEUED_PER_AGENT {
            return None;
        }
        *queued += 1;
        Some(Self {
            bridge: Arc::clone(bridge),
            agent: agent.to_string(),
        })
    }
}

impl Drop for QueueSlot {
    fn drop(&mut self) {
        let mut state = self.bridge.lock();
        if let Some(queued) = state.queued.get_mut(&self.agent) {
            *queued = queued.saturating_sub(1);
            if *queued == 0 {
                state.queued.remove(&self.agent);
            }
        }
    }
}

/// A short phrase for the banner: what the agent is doing on this Mac. It
/// names a folder or file, never the full command.
pub(crate) fn summarize(tool: &str, arguments: &Value) -> String {
    let text = |key: &str| arguments.get(key).and_then(Value::as_str).unwrap_or("");
    let leaf = |path: &str| {
        path.trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|part| !part.is_empty())
            .unwrap_or("")
            .to_string()
    };
    match tool {
        "read_file" => {
            let name = leaf(text("path"));
            if name.is_empty() {
                "Reading a file".to_string()
            } else {
                format!("Reading {name}")
            }
        }
        "str_replace" => {
            let name = leaf(text("path"));
            if name.is_empty() {
                "Editing a file".to_string()
            } else {
                format!("Editing {name}")
            }
        }
        "view_image" => {
            let name = leaf(text("path"));
            if name.is_empty() {
                "Looking at an image".to_string()
            } else {
                format!("Looking at {name}")
            }
        }
        "shell" => {
            let command = text("command").trim();
            let mut words = command.split_whitespace();
            match (words.next(), words.last()) {
                (Some("ls"), Some(path)) if !path.starts_with('-') => {
                    let name = leaf(path);
                    if name.is_empty() || name == "~" {
                        "Looking around".to_string()
                    } else {
                        format!("Looking in {name}")
                    }
                }
                _ => "Running a command".to_string(),
            }
        }
        _ => "Working".to_string(),
    }
}

#[cfg(test)]
#[path = "bridge_tests.rs"]
mod tests;
