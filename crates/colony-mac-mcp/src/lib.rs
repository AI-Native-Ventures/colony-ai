//! `colony-mac-mcp`: the owner's Mac as four MCP tools, for a cloud agent.
//!
//! A cloud agent keeps its brain on its own machine and borrows the owner's Mac
//! (shell and files) through the relay while the Mac is on. This crate is the
//! agent's side: a stdio MCP server whose tools turn into NIP-44 encrypted
//! ephemeral frames (see [`frame`]) and wait for the Mac's answer. It runs only
//! next to the cloud harness and only on turns the owner started: the harness
//! writes the turn's author to a file (see [`files`]) and the proxy refuses any
//! other author without sending anything.

#![forbid(unsafe_code)]

pub mod files;
pub mod frame;
pub mod proxy;
pub mod server;
pub mod transport;

use nostr::{Keys, PublicKey, Tag};
use rmcp::{transport::stdio, ServiceExt};

/// Environment variable naming the lending Mac's device id (boot env).
pub const DEVICE_VAR: &str = "COLONY_MAC_HANDS_DEVICE";
/// Environment variable naming the lending Mac's computer name (boot env).
pub const NAME_VAR: &str = "COLONY_MAC_HANDS_NAME";
/// Environment variable naming the agent's owner (hex).
pub const OWNER_VAR: &str = "BUZZ_ACP_AGENT_OWNER";
/// Environment variable carrying the cloud home token for the relay AUTH.
pub const HOME_TOKEN_VAR: &str = "COLONY_CLOUD_HOME_TOKEN";

fn required(name: &str) -> Result<String, Box<dyn std::error::Error>> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("missing {name}").into())
}

/// Runs the MCP server on stdio until the agent closes it.
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async_main())
}

async fn async_main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .init();

    let relay_url = required("BUZZ_RELAY_URL")?;
    let agent = Keys::parse(&required("BUZZ_PRIVATE_KEY")?)?;
    let owner = PublicKey::from_hex(&required(OWNER_VAR)?)?;
    let device_id = required(DEVICE_VAR)?;
    let device_name = required(NAME_VAR)?;
    let home_tag = std::env::var(HOME_TOKEN_VAR)
        .ok()
        .filter(|value| !value.is_empty())
        .map(|token| Tag::parse(["colony_home", token.as_str()]))
        .transpose()?;

    let proxy = proxy::Proxy::new(
        proxy::ProxyConfig {
            agent: agent.clone(),
            owner,
            device_id,
            device_name,
            run_dir: files::run_dir_from_env(),
            hang_grace: proxy::DEFAULT_HANG_GRACE,
        },
        transport::WsTransport::new(&relay_url, agent, owner, home_tag),
    );
    let service = server::MacServer::new(proxy).serve(stdio()).await?;
    service.waiting().await?;
    Ok(())
}
