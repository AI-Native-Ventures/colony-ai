//! Runs the lent tools on this Mac: one local `buzz-dev-mcp` per agent, spoken
//! to over stdio with newline-delimited MCP JSON-RPC.
//!
//! The server is kept between calls so shell state (working directory,
//! exported variables) survives, exactly as it does for a Mac agent. It starts
//! on the first call and ends when lending ends or the owner presses Stop.
//!
//! `buzz-dev-mcp` runs each shell command in its own process group, so killing
//! the server's group would leave a running command behind. Stop therefore
//! walks the process tree and kills every descendant ([`descendants`]).

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// How long the server may take to answer `initialize`.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
/// `buzz-dev-mcp` caps a shell command at 20 minutes; this is that plus margin.
/// A call that is silent for longer is a hung server, not a slow command.
pub(crate) const CALL_TIMEOUT: Duration = Duration::from_secs(21 * 60);
/// The longest single JSON-RPC line read from the server. A line beyond it is
/// a broken server: it cannot be resynchronised, so the process is ended.
const MAX_LINE_BYTES: u64 = 16 * 1024 * 1024;

/// Why a call produced no result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ExecError {
    /// The owner pressed Stop; the command and its children were killed.
    Stopped,
    /// The server could not start, broke, or answered with an error.
    Failed(String),
}

/// What runs a lent tool. A trait so the bridge's rules are tested without a
/// real server.
pub(crate) trait ToolExecutor: Send + Sync + 'static {
    /// Runs `tool` for `agent`. Cancelling `cancel` kills the command.
    fn call<'a>(
        &'a self,
        agent: &'a str,
        tool: &'a str,
        arguments: Value,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<Value, ExecError>>;

    /// Ends the agent's server and everything it started.
    fn end_agent<'a>(&'a self, agent: &'a str) -> BoxFuture<'a, ()>;
}

/// How to start one agent's local tool server.
#[derive(Debug, Clone)]
pub(crate) struct SpawnPlan {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<String>,
    pub(crate) envs: Vec<(String, String)>,
    pub(crate) cwd: Option<PathBuf>,
}

type PlanFn = dyn Fn(String) -> BoxFuture<'static, Result<SpawnPlan, String>> + Send + Sync;

/// The production executor.
pub(crate) struct DevMcpExecutor {
    plan: Arc<PlanFn>,
    servers: std::sync::Mutex<HashMap<String, Arc<Mutex<Option<McpServer>>>>>,
}

impl DevMcpExecutor {
    pub(crate) fn new(
        plan: impl Fn(String) -> BoxFuture<'static, Result<SpawnPlan, String>> + Send + Sync + 'static,
    ) -> Self {
        Self {
            plan: Arc::new(plan),
            servers: std::sync::Mutex::new(HashMap::new()),
        }
    }

    fn slot(&self, agent: &str) -> Arc<Mutex<Option<McpServer>>> {
        let mut servers = self
            .servers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(servers.entry(agent.to_string()).or_default())
    }
}

impl ToolExecutor for DevMcpExecutor {
    fn call<'a>(
        &'a self,
        agent: &'a str,
        tool: &'a str,
        arguments: Value,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, Result<Value, ExecError>> {
        Box::pin(async move {
            let slot = self.slot(agent);
            // One call at a time per agent: shell state is shared.
            let mut guard = slot.lock().await;
            if cancel.is_cancelled() {
                return Err(ExecError::Stopped);
            }
            if guard.is_none() {
                let plan = (self.plan)(agent.to_string())
                    .await
                    .map_err(ExecError::Failed)?;
                let started = tokio::select! {
                    _ = cancel.cancelled() => return Err(ExecError::Stopped),
                    started = McpServer::start(&plan) => started,
                };
                *guard = Some(started.map_err(ExecError::Failed)?);
            }
            let Some(server) = guard.as_mut() else {
                return Err(ExecError::Failed("the tool server is not running".into()));
            };
            let outcome = tokio::select! {
                _ = cancel.cancelled() => Err(ExecError::Stopped),
                result = tokio::time::timeout(CALL_TIMEOUT, server.call(tool, arguments)) => {
                    match result {
                        Ok(result) => result.map_err(ExecError::Failed),
                        Err(_) => Err(ExecError::Failed("the command took too long".into())),
                    }
                }
            };
            // Anything but a clean answer leaves the server in an unknown
            // state (a half-read line, a running command): end it and its
            // children, and start fresh next time.
            if outcome.is_err() {
                if let Some(mut dead) = guard.take() {
                    dead.kill_tree().await;
                }
            }
            outcome
        })
    }

    fn end_agent<'a>(&'a self, agent: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let slot = {
                let mut servers = self
                    .servers
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                servers.remove(agent)
            };
            let Some(slot) = slot else { return };
            // A call in flight holds the lock; Stop cancels it first, so this
            // waits only as long as the kill takes.
            let mut guard = slot.lock().await;
            if let Some(mut server) = guard.take() {
                server.kill_tree().await;
            }
        })
    }
}

struct McpServer {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl McpServer {
    async fn start(plan: &SpawnPlan) -> Result<Self, String> {
        let mut command = Command::new(&plan.program);
        command
            .args(&plan.args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        if let Some(cwd) = &plan.cwd {
            command.current_dir(cwd);
        }
        for (key, value) in &plan.envs {
            command.env(key, value);
        }
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("could not start the tool server: {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "the tool server has no input".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "the tool server has no output".to_string())?;
        let mut server = Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
        };
        let handshake = tokio::time::timeout(HANDSHAKE_TIMEOUT, server.handshake()).await;
        match handshake {
            Ok(Ok(())) => Ok(server),
            Ok(Err(error)) => {
                server.kill_tree().await;
                Err(error)
            }
            Err(_) => {
                server.kill_tree().await;
                Err("the tool server did not start in time".to_string())
            }
        }
    }

    async fn handshake(&mut self) -> Result<(), String> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "colony-mac-hands", "version": "1" },
            }),
        )
        .await?;
        self.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
            .await
    }

    async fn call(&mut self, tool: &str, arguments: Value) -> Result<Value, String> {
        self.request(
            "tools/call",
            json!({ "name": tool, "arguments": arguments }),
        )
        .await
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await?;
        loop {
            let line = self.read_line().await?;
            let message: Value = match serde_json::from_slice(&line) {
                Ok(message) => message,
                Err(_) => continue,
            };
            if message.get("id").and_then(Value::as_u64) != Some(id) {
                // A notification or a log line, not our answer.
                continue;
            }
            if let Some(error) = message.get("error") {
                let text = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("the tool server refused the call");
                return Err(text.to_string());
            }
            return message
                .get("result")
                .cloned()
                .ok_or_else(|| "the tool server sent an empty answer".to_string());
        }
    }

    async fn send(&mut self, message: &Value) -> Result<(), String> {
        let mut line = message.to_string();
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|error| format!("could not reach the tool server: {error}"))?;
        self.stdin
            .flush()
            .await
            .map_err(|error| format!("could not reach the tool server: {error}"))
    }

    async fn read_line(&mut self) -> Result<Vec<u8>, String> {
        let mut buffer = Vec::new();
        let mut limited = (&mut self.stdout).take(MAX_LINE_BYTES);
        let read = limited
            .read_until(b'\n', &mut buffer)
            .await
            .map_err(|error| format!("could not read from the tool server: {error}"))?;
        if read == 0 {
            return Err("the tool server stopped".to_string());
        }
        if buffer.last() != Some(&b'\n') && read as u64 >= MAX_LINE_BYTES {
            return Err("the tool server sent an answer that is too large".to_string());
        }
        Ok(buffer)
    }

    /// Kills the server and every process it started, then reaps it.
    async fn kill_tree(&mut self) {
        if let Some(pid) = self.child.id() {
            // `ps` is a short blocking call; keep it off the async workers.
            let _ = tokio::task::spawn_blocking(move || kill_descendants(pid)).await;
        }
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await;
    }
}

/// Every process below `root` in a `(pid, parent pid)` table, any depth.
pub(crate) fn descendants(table: &[(u32, u32)], root: u32) -> Vec<u32> {
    let mut found: Vec<u32> = Vec::new();
    let mut frontier = vec![root];
    while let Some(parent) = frontier.pop() {
        for (pid, ppid) in table {
            if *ppid == parent && *pid != root && !found.contains(pid) {
                found.push(*pid);
                frontier.push(*pid);
            }
        }
    }
    found
}

/// Parses `ps -A -o pid=,ppid=` output.
pub(crate) fn parse_process_table(output: &str) -> Vec<(u32, u32)> {
    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?.parse().ok()?;
            let ppid = parts.next()?.parse().ok()?;
            Some((pid, ppid))
        })
        .collect()
}

#[cfg(unix)]
fn kill_descendants(root: u32) {
    // Two passes: a command may start another between the snapshot and the
    // kill. Kill the whole tree each time, children first is not required
    // because SIGKILL cannot be handled.
    for _ in 0..3 {
        let output = std::process::Command::new("ps")
            .args(["-A", "-o", "pid=,ppid="])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output();
        let Ok(output) = output else { break };
        let table = parse_process_table(&String::from_utf8_lossy(&output.stdout));
        let victims = descendants(&table, root);
        if victims.is_empty() {
            break;
        }
        for pid in victims {
            // SAFETY: plain kill(2) on a pid read from the process table.
            unsafe {
                libc::kill(pid as i32, libc::SIGKILL);
            }
        }
    }
    // SAFETY: the server leads its own group (`process_group(0)`).
    unsafe {
        libc::killpg(root as i32, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
fn kill_descendants(_root: u32) {}

#[cfg(test)]
#[path = "executor_tests.rs"]
mod tests;
