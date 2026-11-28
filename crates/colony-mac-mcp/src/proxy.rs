//! The proxy's rules: who may use the Mac, how long a call may take, what
//! "the Mac is off" looks like. The MCP wiring lives in `server.rs`; the relay
//! in `transport.rs`.

use std::path::PathBuf;
use std::time::Duration;

use nostr::{Keys, PublicKey};
use rmcp::model::{CallToolResult, Content};
use serde_json::{Map, Value};
use tokio::sync::Mutex;

use crate::files::{clean_need, read_turn_file, write_offline_marker, OfflineMarker};
use crate::frame::{
    build_request, BuiltRequest, MacError, RequestPayload, RequestRoute, ResponsePayload,
    FRAME_VERSION, TOOLS,
};
use crate::transport::{Transport, TransportError, RELAY_OFFLINE_WORD};

/// Default `shell` timeout, the same as `buzz-dev-mcp`.
const SHELL_DEFAULT_MS: u64 = 120_000;
/// Longest `shell` timeout, the same as `buzz-dev-mcp`.
const SHELL_MAX_MS: u64 = 1_200_000;
/// Extra time on top of a `shell` call for the round trip through the relay.
const SHELL_SLACK: Duration = Duration::from_secs(15);
/// How long every other tool may take, round trip included.
const QUICK_WAIT: Duration = Duration::from_secs(60);
/// Most bytes of JSON one frame carries. NIP-44 holds 65535 bytes of plaintext;
/// frames stay under this so the envelope always fits.
pub const MAX_FRAME_BYTES: usize = 60_000;
/// What the agent is told when a file is too big for one frame.
pub const READ_FILE_TOO_LARGE: &str =
    "File is larger than 60 KB; read it in parts (offset and limit).";
/// What the agent is told when an image is too big for one frame.
pub const VIEW_IMAGE_TOO_LARGE: &str = "Image is larger than 60 KB.";

/// Who the proxy works for and where it keeps its files.
pub struct ProxyConfig {
    /// The agent's own key (signs requests, decrypts answers).
    pub agent: Keys,
    /// The owner: the only person whose turns may use the Mac.
    pub owner: PublicKey,
    /// The lending Mac's device id.
    pub device_id: String,
    /// The lending Mac's name, for the words the agent sees.
    pub device_name: String,
    /// Run directory holding `turn.json` and the offline marker.
    pub run_dir: PathBuf,
    /// Extra time the proxy gives a transport past the wait before it ends the
    /// call itself. A transport that hangs must not hang the turn.
    pub hang_grace: Duration,
}

/// Default for [`ProxyConfig::hang_grace`].
pub const DEFAULT_HANG_GRACE: Duration = Duration::from_secs(5);

/// The proxy: turns a `mac__*` tool call into a frame and back.
pub struct Proxy<T: Transport> {
    config: ProxyConfig,
    transport: T,
    /// Calls are serialized per agent: the Mac runs one at a time.
    gate: Mutex<()>,
}

fn text_error(code: &str, words: &str) -> CallToolResult {
    CallToolResult::error(vec![Content::text(format!("{code}: {words}"))])
}

impl<T: Transport> Proxy<T> {
    /// A proxy for `config` over `transport`.
    pub fn new(config: ProxyConfig, transport: T) -> Self {
        Self {
            config,
            transport,
            gate: Mutex::new(()),
        }
    }

    /// The lending Mac's name.
    pub fn device_name(&self) -> &str {
        &self.config.device_name
    }

    /// How long a call may wait for the Mac, round trip included. A `shell`
    /// call waits for its own timeout (capped at 20 minutes) plus slack; a Mac
    /// that falls asleep mid-call therefore ends the call as offline instead of
    /// hanging the turn.
    pub fn wait_for(tool: &str, arguments: &Map<String, Value>) -> Duration {
        if tool == "shell" {
            let ms = arguments
                .get("timeout_ms")
                .and_then(Value::as_u64)
                .unwrap_or(SHELL_DEFAULT_MS)
                .min(SHELL_MAX_MS);
            Duration::from_millis(ms) + SHELL_SLACK
        } else {
            QUICK_WAIT
        }
    }

    /// Runs one tool call on the owner's Mac.
    pub async fn call(&self, tool: &str, mut arguments: Map<String, Value>) -> CallToolResult {
        self.call_with_wait(tool, &mut arguments, None).await
    }

    /// [`Proxy::call`] with the wait fixed by the caller (tests).
    pub async fn call_with_wait(
        &self,
        tool: &str,
        arguments: &mut Map<String, Value>,
        wait_override: Option<Duration>,
    ) -> CallToolResult {
        if !TOOLS.contains(&tool) {
            return text_error("failed", &format!("unknown tool {tool}"));
        }
        // The owner check comes first and sends nothing: a turn that was not
        // started by the owner never reaches the relay, let alone the Mac.
        let Some(turn) = read_turn_file(&self.config.run_dir) else {
            return text_error(
                "refused_not_owner",
                "no turn is running, so the Mac cannot be used. Use the cloud computer tools.",
            );
        };
        if turn.author != self.config.owner.to_hex() {
            return text_error(
                "refused_not_owner",
                "only your owner's own messages can use their Mac. Use the cloud computer tools.",
            );
        }

        let need = arguments
            .remove("need")
            .and_then(|value| value.as_str().and_then(clean_need));
        let arguments = Value::Object(std::mem::take(arguments));
        if arguments.to_string().len() > MAX_FRAME_BYTES {
            return text_error(
                "too_large",
                "The arguments are larger than 60 KB; send less in one call.",
            );
        }
        let wait = wait_override
            .unwrap_or_else(|| Self::wait_for(tool, arguments.as_object().unwrap_or(&Map::new())));

        let _one_at_a_time = self.gate.lock().await;
        let call_id = uuid::Uuid::new_v4().to_string();
        let route = RequestRoute {
            owner: &self.config.owner,
            device_id: &self.config.device_id,
            turn_event: &turn.turn_event,
        };
        let payload = RequestPayload {
            v: FRAME_VERSION,
            tool: tool.to_owned(),
            arguments,
        };
        let request: BuiltRequest =
            match build_request(&self.config.agent, &route, &call_id, &payload) {
                Ok(request) => request,
                Err(error) => return text_error("failed", &error.to_string()),
            };

        let answer = match tokio::time::timeout(
            wait + self.config.hang_grace,
            self.transport.round_trip(request, wait),
        )
        .await
        {
            Ok(answer) => answer,
            Err(_) => Err(TransportError::Timeout),
        };
        match answer {
            Ok(ResponsePayload::Ok { result, .. })
                if result.to_string().len() > MAX_FRAME_BYTES =>
            {
                text_error(
                    "too_large",
                    match tool {
                        "read_file" => READ_FILE_TOO_LARGE,
                        "view_image" => VIEW_IMAGE_TOO_LARGE,
                        _ => "The result is larger than 60 KB; ask for less.",
                    },
                )
            }
            Ok(ResponsePayload::Ok { result, .. }) => {
                serde_json::from_value::<CallToolResult>(result).unwrap_or_else(|_| {
                    text_error(
                        "failed",
                        "the Mac answered with a result that cannot be read.",
                    )
                })
            }
            Ok(ResponsePayload::Err { error, message, .. }) => {
                let (code, words) = match error {
                    MacError::RefusedNotOwner => (
                        "refused_not_owner",
                        "the Mac refused: this turn was not started by your owner.",
                    ),
                    MacError::LendingOff => (
                        "lending_off",
                        "your owner has switched off \"Use this Mac when it's on\". Use the cloud computer tools.",
                    ),
                    MacError::Stopped => (
                        "stopped",
                        "your owner pressed Stop on their Mac. Do not use the Mac again unless they turn it back on.",
                    ),
                    MacError::TooLarge => (
                        "too_large",
                        match tool {
                            "read_file" => READ_FILE_TOO_LARGE,
                            "view_image" => VIEW_IMAGE_TOO_LARGE,
                            _ => "The result is larger than 60 KB; ask for less.",
                        },
                    ),
                    MacError::Failed => ("failed", "the call failed on the Mac."),
                };
                // The Mac's own words for a refusal win; ours are the fallback.
                let words = if message.trim().is_empty() {
                    words.to_owned()
                } else {
                    message.trim().to_owned()
                };
                text_error(code, &words)
            }
            Err(TransportError::Timeout) => self.offline(tool, &call_id, &turn.turn_event, need),
            Err(TransportError::Rejected(words)) if words.contains(RELAY_OFFLINE_WORD) => {
                self.offline(tool, &call_id, &turn.turn_event, need)
            }
            Err(TransportError::Rejected(words)) => {
                text_error("failed", &format!("the relay refused the call ({words})."))
            }
            Err(TransportError::Failed(words)) => {
                text_error("failed", &format!("the call could not be sent ({words})."))
            }
        }
    }

    /// The Mac gave no answer: record it for the harness and tell the agent.
    fn offline(
        &self,
        tool: &str,
        call_id: &str,
        turn_event: &str,
        need: Option<String>,
    ) -> CallToolResult {
        let marker = OfflineMarker {
            turn_event: turn_event.to_owned(),
            call: call_id.to_owned(),
            tool: tool.to_owned(),
            need,
            at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or_default(),
        };
        if let Err(error) = write_offline_marker(&self.config.run_dir, &marker) {
            // The call still ends as offline. Without the marker the harness
            // cannot post the card, which is logged, never swallowed silently.
            tracing::error!(%error, "could not record the offline marker");
        }
        text_error(
            "mac_offline",
            &format!(
                "{} is off or Colony is closed on it, so this call did not run. Do not try the Mac again in this turn. Colony has saved the task and will wake you when the Mac is back. Tell your owner in one short sentence what you need from the Mac, and do what the cloud computer can do meanwhile.",
                self.config.device_name
            ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::{take_offline_marker, write_turn_file, TurnFile};
    use crate::frame::{build_response, RequestPayload};
    use nostr::nips::nip44;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};

    /// What the fake Mac does with a request.
    enum Behaviour {
        Answer(ResponsePayload),
        Reject(String),
        Hang,
    }

    struct Fake {
        behaviour: Behaviour,
        calls: Arc<AtomicUsize>,
        seen: Arc<StdMutex<Vec<RequestPayload>>>,
        owner: Keys,
    }

    impl Transport for Fake {
        async fn round_trip(
            &self,
            request: BuiltRequest,
            _wait: Duration,
        ) -> Result<ResponsePayload, TransportError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let plain = nip44::decrypt(
                self.owner.secret_key(),
                &request.event.pubkey,
                &request.event.content,
            )
            .unwrap();
            self.seen
                .lock()
                .unwrap()
                .push(serde_json::from_str(&plain).unwrap());
            match &self.behaviour {
                Behaviour::Answer(payload) => Ok(payload.clone()),
                Behaviour::Reject(words) => Err(TransportError::Rejected(words.clone())),
                Behaviour::Hang => std::future::pending().await,
            }
        }
    }

    struct Rig {
        proxy: Proxy<Fake>,
        dir: tempfile::TempDir,
        owner: Keys,
        calls: Arc<AtomicUsize>,
        seen: Arc<StdMutex<Vec<RequestPayload>>>,
    }

    fn rig(behaviour: Behaviour) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let owner = Keys::generate();
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let proxy = Proxy::new(
            ProxyConfig {
                agent: Keys::generate(),
                owner: owner.public_key(),
                device_id: "dev-1".into(),
                device_name: "Basheer's MacBook".into(),
                run_dir: dir.path().to_path_buf(),
                hang_grace: Duration::from_millis(20),
            },
            Fake {
                behaviour,
                calls: calls.clone(),
                seen: seen.clone(),
                owner: owner.clone(),
            },
        );
        Rig {
            proxy,
            dir,
            owner,
            calls,
            seen,
        }
    }

    fn rig_for_calls() -> Rig {
        rig(Behaviour::Answer(ok_payload()))
    }

    fn start_turn(rig: &Rig, author: &PublicKey) {
        write_turn_file(
            rig.dir.path(),
            &TurnFile {
                turn_event: "ab".repeat(32),
                author: author.to_hex(),
            },
        )
        .unwrap();
    }

    fn args(value: serde_json::Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    fn first_text(result: &CallToolResult) -> String {
        serde_json::to_value(&result.content[0]).unwrap()["text"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn ok_payload() -> ResponsePayload {
        ResponsePayload::Ok {
            v: 1,
            ok: true,
            result: serde_json::json!({"content":[{"type":"text","text":"Downloads: a.pdf"}],"isError":false}),
        }
    }

    #[tokio::test]
    async fn proxy_refuses_when_turn_author_is_not_owner() {
        let rig = rig(Behaviour::Answer(ok_payload()));
        start_turn(&rig, &Keys::generate().public_key());
        let result = rig
            .proxy
            .call("shell", args(serde_json::json!({"command": "ls ~"})))
            .await;
        assert_eq!(result.is_error, Some(true));
        assert!(first_text(&result).starts_with("refused_not_owner"));
        assert_eq!(
            rig.calls.load(Ordering::SeqCst),
            0,
            "nothing may reach the relay"
        );
    }

    #[tokio::test]
    async fn proxy_refuses_when_no_turn_is_running() {
        let rig = rig(Behaviour::Answer(ok_payload()));
        let result = rig
            .proxy
            .call("shell", args(serde_json::json!({"command": "ls ~"})))
            .await;
        assert!(first_text(&result).starts_with("refused_not_owner"));
        assert_eq!(rig.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn an_owner_turn_reaches_the_mac_and_the_need_stays_in_the_cloud() {
        let rig = rig(Behaviour::Answer(ok_payload()));
        start_turn(&rig, &rig.owner.public_key());
        let result = rig
            .proxy
            .call(
                "shell",
                args(serde_json::json!({"command": "ls ~/Downloads", "need": "your Downloads folder"})),
            )
            .await;
        assert_eq!(result.is_error, Some(false));
        assert_eq!(first_text(&result), "Downloads: a.pdf");
        let seen = rig.seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].tool, "shell");
        assert_eq!(
            seen[0].arguments,
            serde_json::json!({"command": "ls ~/Downloads"})
        );
    }

    #[tokio::test]
    async fn a_call_without_response_times_out_as_offline() {
        let rig = rig(Behaviour::Hang);
        start_turn(&rig, &rig.owner.public_key());
        let mut arguments =
            args(serde_json::json!({"command": "ls ~", "need": "your Downloads folder"}));
        let result = rig
            .proxy
            .call_with_wait("shell", &mut arguments, Some(Duration::from_millis(10)))
            .await;
        assert_eq!(result.is_error, Some(true));
        let text = first_text(&result);
        assert!(text.starts_with("mac_offline"), "{text}");
        assert!(text.contains("Basheer's MacBook"));
        let marker = take_offline_marker(rig.dir.path()).expect("marker written");
        assert_eq!(marker.turn_event, "ab".repeat(32));
        assert_eq!(marker.tool, "shell");
        assert_eq!(marker.need.as_deref(), Some("your Downloads folder"));
    }

    #[tokio::test]
    async fn a_relay_that_says_the_mac_is_off_ends_the_call_at_once() {
        let rig = rig(Behaviour::Reject("blocked: mac_offline".into()));
        start_turn(&rig, &rig.owner.public_key());
        let result = rig
            .proxy
            .call("read_file", args(serde_json::json!({"path": "~/a.txt"})))
            .await;
        assert!(first_text(&result).starts_with("mac_offline"));
        assert!(take_offline_marker(rig.dir.path()).is_some());
    }

    #[tokio::test]
    async fn other_relay_refusals_are_failures_not_offline() {
        let rig = rig(Behaviour::Reject("rate-limited: slow down".into()));
        start_turn(&rig, &rig.owner.public_key());
        let result = rig
            .proxy
            .call("read_file", args(serde_json::json!({"path": "~/a.txt"})))
            .await;
        assert!(first_text(&result).starts_with("failed"));
        assert!(take_offline_marker(rig.dir.path()).is_none());
    }

    #[tokio::test]
    async fn the_macs_own_refusals_keep_their_names_and_leave_no_wait() {
        for (error, name) in [
            (MacError::LendingOff, "lending_off"),
            (MacError::Stopped, "stopped"),
            (MacError::TooLarge, "too_large"),
            (MacError::RefusedNotOwner, "refused_not_owner"),
        ] {
            let rig = rig(Behaviour::Answer(ResponsePayload::Err {
                v: 1,
                ok: false,
                error,
                message: String::new(),
            }));
            start_turn(&rig, &rig.owner.public_key());
            let result = rig
                .proxy
                .call("shell", args(serde_json::json!({"command": "ls"})))
                .await;
            assert!(first_text(&result).starts_with(name), "{name}");
            assert!(take_offline_marker(rig.dir.path()).is_none(), "{name}");
        }
    }

    #[tokio::test]
    async fn no_refusal_names_the_old_product() {
        let rig = rig(Behaviour::Hang);
        let mut arguments = args(serde_json::json!({"command": "ls"}));
        let no_turn = rig.proxy.call("shell", arguments.clone()).await;
        start_turn(&rig, &rig.owner.public_key());
        let offline = rig
            .proxy
            .call_with_wait("shell", &mut arguments, Some(Duration::from_millis(5)))
            .await;
        for result in [no_turn, offline] {
            assert!(
                !first_text(&result).to_ascii_lowercase().contains("buzz"),
                "{}",
                first_text(&result)
            );
        }
    }

    #[tokio::test]
    async fn too_large_uses_the_contract_words_per_tool() {
        for (tool, call_args, words) in [
            (
                "read_file",
                serde_json::json!({"path": "~/big.txt"}),
                "File is larger than 60 KB; read it in parts (offset and limit).",
            ),
            (
                "view_image",
                serde_json::json!({"source": "~/big.png"}),
                "Image is larger than 60 KB.",
            ),
        ] {
            let rig = rig(Behaviour::Answer(ResponsePayload::Err {
                v: 1,
                ok: false,
                error: MacError::TooLarge,
                message: String::new(),
            }));
            start_turn(&rig, &rig.owner.public_key());
            let result = rig.proxy.call(tool, args(call_args)).await;
            assert_eq!(first_text(&result), format!("too_large: {words}"));
        }
        // A frame bigger than the cap is refused here, whatever the Mac said.
        let huge = ResponsePayload::Ok {
            v: 1,
            ok: true,
            result: serde_json::json!({"content":[{"type":"text","text":"x".repeat(MAX_FRAME_BYTES)}]}),
        };
        let rig = rig(Behaviour::Answer(huge));
        start_turn(&rig, &rig.owner.public_key());
        let result = rig
            .proxy
            .call("read_file", args(serde_json::json!({"path": "~/big.txt"})))
            .await;
        assert_eq!(
            first_text(&result),
            "too_large: File is larger than 60 KB; read it in parts (offset and limit)."
        );
        // And an oversized request never leaves the machine.
        let rig = rig_for_calls();
        start_turn(&rig, &rig.owner.public_key());
        let result = rig
            .proxy
            .call(
                "shell",
                args(serde_json::json!({"command": "x".repeat(MAX_FRAME_BYTES + 1)})),
            )
            .await;
        assert!(first_text(&result).starts_with("too_large"));
        assert_eq!(rig.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn an_unknown_tool_never_leaves_the_machine() {
        let rig = rig(Behaviour::Answer(ok_payload()));
        start_turn(&rig, &rig.owner.public_key());
        let result = rig.proxy.call("rm_rf", args(serde_json::json!({}))).await;
        assert!(first_text(&result).starts_with("failed"));
        assert_eq!(rig.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_shell_call_waits_for_its_own_timeout_capped_at_twenty_minutes() {
        let none = Map::new();
        assert_eq!(
            Proxy::<Fake>::wait_for("shell", &none),
            Duration::from_secs(135)
        );
        let long = args(serde_json::json!({"timeout_ms": 99_999_999u64}));
        assert_eq!(
            Proxy::<Fake>::wait_for("shell", &long),
            Duration::from_secs(1215)
        );
        assert_eq!(
            Proxy::<Fake>::wait_for("read_file", &none),
            Duration::from_secs(60)
        );
    }

    #[test]
    fn the_response_builder_matches_what_the_proxy_reads() {
        // Guards the contract the desktop host builds against: an owner-signed
        // frame for this agent and call decodes to the same payload.
        let owner = Keys::generate();
        let agent = Keys::generate();
        let event =
            build_response(&owner, &agent.public_key(), "dev-1", "c1", &ok_payload()).unwrap();
        let read = crate::frame::read_response(&agent, &owner.public_key(), "c1", &event)
            .unwrap()
            .unwrap();
        assert_eq!(read, ok_payload());
    }
}
