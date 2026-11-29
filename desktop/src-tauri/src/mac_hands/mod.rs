//! Mac hands: the owner's Mac lends its shell and files to a cloud agent.
//!
//! The agent's brain runs on its own cloud machine. While Colony is open here
//! and the agent's lending setting names this Mac, a request frame from the
//! agent (kind 24210) runs one `buzz-dev-mcp` tool on this Mac and the answer
//! (kind 24211) goes back, both NIP-44 encrypted end to end. A heartbeat (kind
//! 24212) tells the relay the hands are online.
//!
//! Layout:
//! - `protocol`: wire format, pure.
//! - `device`: this Mac's id and name.
//! - `bridge`: the rules (which frames to ignore, refuse or run; Stop).
//! - `executor`: the local tool server and its process tree.
//! - `heartbeat`: the 60 second tick.
//! - this file: the host that owns a relay session and wires the above to the
//!   app (commands, Tauri events, menu bar).
//!
//! The interface pushes the lending settings it read from the placement heads
//! through [`set_mac_hands_lending`]; the host never reads heads itself.

mod bridge;
pub mod device;
mod executor;
mod heartbeat;
mod pending;
mod protocol;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use nostr::{Event, Keys};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

use crate::app_state::AppState;
use crate::native_relay_client::{self, RelaySession, Subscription};
use crate::relay_operation_pacer::RelayOperationPacer;

pub use bridge::LendingEntry;
pub use device::MacDevice;

use bridge::{Bridge, BridgeIo, CallNotifier, FramePublisher, TurnAuthors};
use executor::{BoxFuture, DevMcpExecutor, SpawnPlan};
use pending::PendingFile;
use protocol::KIND_MAC_HANDS_REQUEST;

/// Tauri event: a lent call started. Payload `{agent, tool, summary}`.
pub const CALL_STARTED_EVENT: &str = "mac-hands://call-started";
/// Tauri event: a lent call ended. Payload `{agent}`.
pub const CALL_ENDED_EVENT: &str = "mac-hands://call-ended";

/// How long the owner check may wait for the relay.
const TURN_LOOKUP_TIMEOUT: Duration = Duration::from_secs(10);

/// The running host for the active community, if any lending exists.
#[derive(Default)]
pub struct MacHandsHost {
    running: Mutex<Option<Running>>,
}

struct Running {
    app: AppHandle,
    /// `(relay url, owner pubkey hex)` this host is bound to.
    scope: (String, String),
    bridge: Arc<Bridge>,
    cancel: CancellationToken,
    nudge: Arc<Notify>,
    session: Arc<RelaySession>,
}

impl Running {
    async fn stop(self) {
        self.cancel.cancel();
        self.bridge.shutdown().await;
        self.session.shutdown();
        clear_menu_bar(&self.app);
    }
}

impl MacHandsHost {
    async fn apply(&self, app: &AppHandle, entries: Vec<LendingEntry>) -> Result<(), String> {
        let state = app.state::<AppState>();
        let keys = match state.signing_keys() {
            Ok(keys) => keys,
            Err(error) => {
                // No identity to sign with: nothing can be lent.
                self.shutdown().await;
                return Err(error);
            }
        };
        let relay_url = crate::relay::relay_ws_url_with_override(&state);
        let scope = (relay_url.clone(), keys.public_key().to_hex());
        let device = load_device(app).await?;

        let mut running = self.running.lock().await;
        if running
            .as_ref()
            .is_some_and(|current| current.scope != scope)
        {
            if let Some(old) = running.take() {
                old.stop().await;
            }
        }

        if let Some(current) = running.as_ref() {
            let applied = current.bridge.apply_lending(&entries);
            current.bridge.end_agents(&applied.ended).await;
            current.nudge.notify_one();
            if !current.bridge.has_work() {
                if let Some(done) = running.take() {
                    done.stop().await;
                }
            }
            return Ok(());
        }

        let dir = app_data_dir(app)?;
        let pending_file = PendingFile::new(&dir, &relay_url);
        let owed = pending_file.load();
        let save_file = pending_file.clone();
        let persist: Arc<bridge::PersistPending> =
            Arc::new(move |agents: &[String]| save_file.save(agents));

        // A session is opened only when there is something to do: heartbeats
        // and answers exist only while some setting names this Mac.
        if !entries
            .iter()
            .any(|entry| entry.device_id.as_deref() == Some(device.device_id.as_str()))
        {
            return Ok(());
        }

        let (session, events) = native_relay_client::start_private_session(
            relay_url.clone(),
            keys.clone(),
            Arc::new(RelayOperationPacer::default()),
        )
        .await;
        let owner_hex = keys.public_key().to_hex();
        session
            .set_subscriptions(vec![Subscription {
                id: format!("mac-hands:{owner_hex}"),
                filter: json!({
                    "kinds": [KIND_MAC_HANDS_REQUEST],
                    "#p": [owner_hex],
                    "limit": 0,
                }),
            }])
            .await;

        let publisher: Arc<dyn FramePublisher> = Arc::new(AppPublisher {
            app: app.clone(),
            keys: keys.clone(),
        });
        let bridge = Arc::new(Bridge::new(
            keys.clone(),
            device.clone(),
            BridgeIo {
                executor: Arc::new(DevMcpExecutor::new(plan_factory(
                    app.clone(),
                    relay_url.clone(),
                ))),
                publisher: Arc::clone(&publisher),
                authors: Arc::new(SessionAuthors {
                    session: Arc::clone(&session),
                }),
                notifier: Arc::new(AppNotifier::new(app.clone())),
                persist,
            },
            owed,
        ));
        bridge.apply_lending(&entries);

        let cancel = CancellationToken::new();
        let nudge = Arc::new(Notify::new());
        tauri::async_runtime::spawn(heartbeat::run(
            Arc::clone(&bridge),
            publisher,
            cancel.clone(),
            Arc::clone(&nudge),
            heartbeat::HEARTBEAT_PERIOD,
        ));
        tauri::async_runtime::spawn(receive_loop(Arc::clone(&bridge), events, cancel.clone()));
        *running = Some(Running {
            app: app.clone(),
            scope,
            bridge,
            cancel,
            nudge,
            session,
        });
        Ok(())
    }

    /// Stops the host and everything it started.
    pub async fn shutdown(&self) {
        if let Some(running) = self.running.lock().await.take() {
            running.stop().await;
        }
    }

    async fn stop_agent(&self, agent: &str) {
        let bridge = self
            .running
            .lock()
            .await
            .as_ref()
            .map(|running| Arc::clone(&running.bridge));
        if let Some(bridge) = bridge {
            bridge.stop_agent(agent).await;
        }
    }
}

async fn receive_loop(
    bridge: Arc<Bridge>,
    mut events: tokio::sync::mpsc::Receiver<native_relay_client::MatchedEvent>,
    cancel: CancellationToken,
) {
    loop {
        let matched = tokio::select! {
            _ = cancel.cancelled() => return,
            matched = events.recv() => matched,
        };
        let Some(matched) = matched else { return };
        let bridge = Arc::clone(&bridge);
        let event: Event = *matched.event;
        // One task per request: calls for one agent queue inside the
        // executor, calls for different agents run side by side.
        tauri::async_runtime::spawn(async move {
            bridge.handle_request(event).await;
        });
    }
}

fn app_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|error| format!("could not find the app data folder: {error}"))
}

async fn load_device(app: &AppHandle) -> Result<MacDevice, String> {
    let dir = app_data_dir(app)?;
    tokio::task::spawn_blocking(move || device::load_or_create(&dir, device::system_computer_name))
        .await
        .map_err(|error| format!("spawn_blocking failed: {error}"))?
}

/// How to start `buzz-dev-mcp` for one agent: the agent's own key and relay in
/// its environment (so `colony` works in its shell, as on a Mac agent), the
/// agent's usual working folder, and a `PATH` that finds the owner's tools.
fn plan_factory(
    app: AppHandle,
    relay_url: String,
) -> impl Fn(String) -> BoxFuture<'static, Result<SpawnPlan, String>> + Send + Sync + 'static {
    move |agent: String| {
        let app = app.clone();
        let relay_url = relay_url.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || build_plan(&app, &agent, &relay_url))
                .await
                .map_err(|error| format!("spawn_blocking failed: {error}"))?
        })
    }
}

fn build_plan(app: &AppHandle, agent: &str, relay_url: &str) -> Result<SpawnPlan, String> {
    let program = crate::managed_agents::resolve_command("buzz-dev-mcp")
        .ok_or_else(|| "The tool server is not installed on this Mac.".to_string())?;
    let mut envs: Vec<(String, String)> = Vec::new();
    if let Some(path) = tool_path() {
        envs.push(("PATH".to_string(), path));
    }
    envs.push(("BUZZ_RELAY_URL".to_string(), relay_url.to_string()));
    // The agent's own key lets `colony` run as the agent, exactly as it does
    // when the agent works on this Mac. An agent made on another computer has
    // no record here and gets the tools without a key.
    if let Ok(records) = crate::managed_agents::load_managed_agents(app) {
        if let Some(record) = records
            .iter()
            .find(|record| record.pubkey.eq_ignore_ascii_case(agent))
        {
            if !record.private_key_nsec.is_empty() {
                envs.push((
                    "BUZZ_PRIVATE_KEY".to_string(),
                    record.private_key_nsec.clone(),
                ));
            }
        }
    }
    Ok(SpawnPlan {
        program,
        args: Vec::new(),
        envs,
        cwd: crate::managed_agents::default_agent_workdir(),
    })
}

/// `PATH` for the tool server: the owner's login shell `PATH` (a launched app
/// has a minimal one), plus the bundled tools next to the app.
fn tool_path() -> Option<String> {
    let mut entries: Vec<std::path::PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        entries.push(home.join(".local").join("bin"));
    }
    if let Some(parent) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(std::path::Path::to_path_buf))
    {
        entries.push(parent);
    }
    match crate::managed_agents::login_shell_path() {
        Some(shell) => entries.extend(std::env::split_paths(&shell)),
        None => {
            if let Some(inherited) = std::env::var_os("PATH") {
                entries.extend(std::env::split_paths(&inherited));
            }
        }
    }
    std::env::join_paths(entries)
        .ok()
        .map(|joined| joined.to_string_lossy().into_owned())
}

// ── Adapters from the bridge's seams to the app ─────────────────────────────

struct AppPublisher {
    app: AppHandle,
    keys: Keys,
}

impl FramePublisher for AppPublisher {
    fn publish(&self, event: Event) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let response =
                crate::relay::submit_signed_event_with_keys(&event, &state, &self.keys, None)
                    .await?;
            if response.accepted {
                Ok(())
            } else {
                Err(response.message)
            }
        })
    }
}

struct SessionAuthors {
    session: Arc<RelaySession>,
}

impl TurnAuthors for SessionAuthors {
    fn author_of<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, Result<Option<String>, String>> {
        Box::pin(async move {
            let events = self
                .session
                .fetch_events(
                    json!({ "ids": [event_id], "limit": 1 }),
                    TURN_LOOKUP_TIMEOUT,
                )
                .await?;
            Ok(events
                .into_iter()
                .find(|event| event.id.to_hex().eq_ignore_ascii_case(event_id))
                .map(|event| event.pubkey.to_hex()))
        })
    }
}

/// Tells the webview (banner) and the menu bar that a call is running.
struct AppNotifier {
    app: AppHandle,
    running: std::sync::Mutex<HashMap<String, usize>>,
}

impl AppNotifier {
    fn new(app: AppHandle) -> Self {
        Self {
            app,
            running: std::sync::Mutex::new(HashMap::new()),
        }
    }
}

impl CallNotifier for AppNotifier {
    fn started(&self, agent: &str, agent_name: &str, tool: &str, summary: &str) {
        {
            let mut running = self
                .running
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *running.entry(agent.to_string()).or_insert(0) += 1;
        }
        let _ = self.app.emit(
            CALL_STARTED_EVENT,
            json!({ "agent": agent, "tool": tool, "summary": summary }),
        );
        if let Err(error) = show_in_menu_bar(&self.app, agent, agent_name, summary) {
            eprintln!("buzz-desktop: mac hands: menu bar not updated: {error}");
        }
    }

    fn ended(&self, agent: &str) {
        let idle = {
            let mut running = self
                .running
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(count) = running.get_mut(agent) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    running.remove(agent);
                }
            }
            running.is_empty()
        };
        let _ = self.app.emit(CALL_ENDED_EVENT, json!({ "agent": agent }));
        if idle {
            clear_menu_bar(&self.app);
        }
    }
}

// The menu bar exists on macOS only.

#[cfg(target_os = "macos")]
fn show_in_menu_bar(
    app: &AppHandle,
    agent: &str,
    agent_name: &str,
    summary: &str,
) -> Result<(), String> {
    crate::tray_menu::set_mac_hands_activity(
        app,
        crate::tray_menu::MacHandsTray {
            agent: agent.to_string(),
            agent_name: if agent_name.trim().is_empty() {
                "Your agent".to_string()
            } else {
                agent_name.to_string()
            },
            summary: summary.to_string(),
        },
    )
}

#[cfg(not(target_os = "macos"))]
fn show_in_menu_bar(
    _app: &AppHandle,
    _agent: &str,
    _agent_name: &str,
    _summary: &str,
) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "macos")]
fn clear_menu_bar(app: &AppHandle) {
    crate::tray_menu::clear_mac_hands_activity(app);
}

#[cfg(not(target_os = "macos"))]
fn clear_menu_bar(_app: &AppHandle) {}

// ── Tauri commands ──────────────────────────────────────────────────────────

/// This Mac's device id and computer name. The id is made once and kept.
#[tauri::command]
pub async fn mac_hands_device(app: AppHandle) -> Result<MacDevice, String> {
    load_device(&app).await
}

/// Replaces the lending settings of this community's agents: one entry per
/// agent, naming the Mac that lends to it (or none). Pushed by the interface
/// each time a placement head changes and with an empty list when the
/// community is left.
#[tauri::command]
pub async fn set_mac_hands_lending(
    app: AppHandle,
    host: State<'_, MacHandsHost>,
    entries: Vec<LendingEntry>,
) -> Result<(), String> {
    host.apply(&app, entries).await
}

/// Stop: ends what the agent is running on this Mac and turns lending off.
#[tauri::command]
pub async fn mac_hands_stop(host: State<'_, MacHandsHost>, agent: String) -> Result<(), String> {
    host.stop_agent(&agent).await;
    Ok(())
}

/// The menu bar's "Stop" and "Don't let ... use this Mac" items.
#[cfg(target_os = "macos")]
pub(crate) fn stop_from_menu<R: tauri::Runtime>(app: &AppHandle<R>, agent: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let host = app.state::<MacHandsHost>();
        host.stop_agent(&agent).await;
    });
}

#[cfg(test)]
mod test_support;
