//! Fakes and helpers shared by the Mac hands tests.
//!
//! The fakes stand in for the four seams of the bridge (executor, publisher,
//! turn lookup, notifier). Everything else in a test is the production code:
//! the real [`Bridge`], the real frame encryption, the real heartbeat loop.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use nostr::nips::nip44::{self, Version};
use nostr::{Event, EventBuilder, Keys, Kind, Tag};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::bridge::{Bridge, BridgeIo, CallNotifier, FramePublisher, LendingEntry, TurnAuthors};
use super::device::MacDevice;
use super::executor::{BoxFuture, ExecError, ToolExecutor};
use super::protocol::{KIND_MAC_HANDS_REQUEST, KIND_MAC_HANDS_RESPONSE};

pub(crate) const THIS_DEVICE: &str = "device-this-mac";

#[derive(Clone, Copy)]
pub(crate) enum Behavior {
    /// Answers every call at once.
    Echo,
    /// Holds the call until it is cancelled, like a long command.
    WaitForCancel,
    /// Answers with an image block too big for one frame.
    BigImage,
}

pub(crate) struct FakeExecutor {
    pub(crate) behavior: Behavior,
    pub(crate) calls: Mutex<Vec<(String, String, Value)>>,
    pub(crate) ended_agents: Mutex<Vec<String>>,
}

impl ToolExecutor for FakeExecutor {
    fn call<'a>(
        &'a self,
        agent: &'a str,
        tool: &'a str,
        arguments: Value,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<Value, ExecError>> {
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push((agent.to_string(), tool.to_string(), arguments));
            match self.behavior {
                Behavior::Echo => Ok(json!({ "content": [{ "type": "text", "text": "done" }] })),
                Behavior::WaitForCancel => {
                    cancel.cancelled().await;
                    Err(ExecError::Stopped)
                }
                Behavior::BigImage => Ok(json!({
                    "content": [{ "type": "image", "data": "A".repeat(200_000), "mimeType": "image/png" }]
                })),
            }
        })
    }

    fn end_agent<'a>(&'a self, agent: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.ended_agents.lock().unwrap().push(agent.to_string());
        })
    }
}

#[derive(Default)]
pub(crate) struct RecordingPublisher {
    pub(crate) events: Mutex<Vec<Event>>,
    pub(crate) fail: AtomicBool,
}

impl RecordingPublisher {
    pub(crate) fn of_kind(&self, kind: u16) -> Vec<Event> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.kind == Kind::Custom(kind))
            .cloned()
            .collect()
    }
}

impl FramePublisher for RecordingPublisher {
    fn publish(&self, event: Event) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if self.fail.load(Ordering::SeqCst) {
                return Err("relay unreachable".to_string());
            }
            self.events.lock().unwrap().push(event);
            Ok(())
        })
    }
}

#[derive(Default)]
pub(crate) struct MapAuthors {
    pub(crate) authors: Mutex<HashMap<String, String>>,
    pub(crate) fail: AtomicBool,
}

impl TurnAuthors for MapAuthors {
    fn author_of<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, Result<Option<String>, String>> {
        Box::pin(async move {
            if self.fail.load(Ordering::SeqCst) {
                return Err("relay unreachable".to_string());
            }
            Ok(self.authors.lock().unwrap().get(event_id).cloned())
        })
    }
}

#[derive(Default)]
pub(crate) struct RecordingNotifier {
    pub(crate) started: Mutex<Vec<(String, String, String)>>,
    pub(crate) ended: Mutex<Vec<String>>,
}

impl CallNotifier for RecordingNotifier {
    fn started(&self, agent: &str, _agent_name: &str, tool: &str, summary: &str) {
        self.started.lock().unwrap().push((
            agent.to_string(),
            tool.to_string(),
            summary.to_string(),
        ));
    }

    fn ended(&self, agent: &str) {
        self.ended.lock().unwrap().push(agent.to_string());
    }
}

pub(crate) struct Rig {
    pub(crate) owner: Keys,
    pub(crate) agent: Keys,
    pub(crate) bridge: Arc<Bridge>,
    pub(crate) executor: Arc<FakeExecutor>,
    pub(crate) publisher: Arc<RecordingPublisher>,
    pub(crate) authors: Arc<MapAuthors>,
    pub(crate) notifier: Arc<RecordingNotifier>,
    pub(crate) saved: Arc<Mutex<Vec<Vec<String>>>>,
}

impl Rig {
    pub(crate) fn new(behavior: Behavior) -> Self {
        let owner = Keys::generate();
        let agent = Keys::generate();
        let executor = Arc::new(FakeExecutor {
            behavior,
            calls: Mutex::new(Vec::new()),
            ended_agents: Mutex::new(Vec::new()),
        });
        let publisher = Arc::new(RecordingPublisher::default());
        let authors = Arc::new(MapAuthors::default());
        let notifier = Arc::new(RecordingNotifier::default());
        let saved: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let saved_for_bridge = Arc::clone(&saved);
        let bridge = Arc::new(Bridge::new(
            owner.clone(),
            MacDevice {
                device_id: THIS_DEVICE.to_string(),
                device_name: "Lerato's MacBook Pro".to_string(),
            },
            BridgeIo {
                executor: executor.clone(),
                publisher: publisher.clone(),
                authors: authors.clone(),
                notifier: notifier.clone(),
                persist: Arc::new(move |agents: &[String]| {
                    saved_for_bridge.lock().unwrap().push(agents.to_vec());
                    Ok(())
                }),
            },
            Vec::new(),
        ));
        Self {
            owner,
            agent,
            bridge,
            executor,
            publisher,
            authors,
            notifier,
            saved,
        }
    }

    pub(crate) fn agent_hex(&self) -> String {
        self.agent.public_key().to_hex()
    }

    pub(crate) fn entry(&self, device: Option<&str>, generation: u64) -> LendingEntry {
        LendingEntry {
            agent: self.agent_hex(),
            device_id: device.map(str::to_string),
            device_name: device.map(|_| "Lerato's MacBook Pro".to_string()),
            agent_name: Some("Scout".to_string()),
            generation,
        }
    }

    /// Lending on for this Mac at generation 3.
    pub(crate) fn lend(&self) {
        self.bridge
            .apply_lending(&[self.entry(Some(THIS_DEVICE), 3)]);
    }

    /// A message the owner wrote, as the relay would hold it.
    pub(crate) fn owner_turn(&self) -> String {
        self.turn_by(&self.owner)
    }

    /// A message somebody else wrote.
    pub(crate) fn turn_by(&self, author: &Keys) -> String {
        let note = EventBuilder::text_note(format!("hello {}", uuid::Uuid::new_v4()))
            .sign_with_keys(author)
            .unwrap();
        let id = note.id.to_hex();
        self.authors
            .authors
            .lock()
            .unwrap()
            .insert(id.clone(), author.public_key().to_hex());
        id
    }

    /// A request frame the lent agent signs.
    pub(crate) fn request(&self, device: &str, turn_event: &str, tool: &str, args: Value) -> Event {
        self.request_signed_by(&self.agent, device, turn_event, tool, args)
    }

    pub(crate) fn request_signed_by(
        &self,
        signer: &Keys,
        device: &str,
        turn_event: &str,
        tool: &str,
        args: Value,
    ) -> Event {
        let body = json!({ "v": 1, "tool": tool, "arguments": args });
        let ciphertext = nip44::encrypt(
            signer.secret_key(),
            &self.owner.public_key(),
            body.to_string(),
            Version::V2,
        )
        .unwrap();
        EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_REQUEST), ciphertext)
            .tags([
                Tag::public_key(self.owner.public_key()),
                Tag::parse(["agent", self.agent_hex().as_str()]).unwrap(),
                Tag::parse(["device", device]).unwrap(),
                Tag::parse(["turn_event", turn_event]).unwrap(),
                Tag::parse(["call", uuid::Uuid::new_v4().to_string().as_str()]).unwrap(),
            ])
            .sign_with_keys(signer)
            .unwrap()
    }

    /// What the agent would read: the answers the Mac published, decrypted
    /// with the agent's key.
    pub(crate) fn answers(&self) -> Vec<Value> {
        self.publisher
            .of_kind(KIND_MAC_HANDS_RESPONSE)
            .iter()
            .map(|event| {
                let plaintext = nip44::decrypt(
                    self.agent.secret_key(),
                    &self.owner.public_key(),
                    &event.content,
                )
                .unwrap();
                serde_json::from_str(&plaintext).unwrap()
            })
            .collect()
    }
}
