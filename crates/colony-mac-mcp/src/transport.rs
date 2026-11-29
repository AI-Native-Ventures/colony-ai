//! How a request frame reaches the Mac and its answer comes back.
//!
//! The proxy talks to a [`Transport`], so its rules (owner check, offline,
//! timeouts) are tested with a fake. [`WsTransport`] is the real one: one
//! authenticated relay connection per call, subscribed to the answer before the
//! request is published (frames are ephemeral, so a late subscription would
//! miss it).

use std::future::Future;
use std::time::Duration;

use buzz_ws_client::{NostrWsConnection, RelayMessage, WsClientError};
use nostr::{Keys, PublicKey, Tag};
use serde_json::json;

use crate::frame::{read_response, BuiltRequest, ResponsePayload, KIND_MAC_HANDS_RESPONSE};

/// Longest to wait for the relay to confirm the subscription.
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(10);
/// Relay words that mean the Mac has no heartbeat: the relay refused the
/// request at once instead of routing it.
pub const RELAY_OFFLINE_WORD: &str = "mac_offline";

/// Why a round trip gave no answer frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    /// No answer arrived in time: the Mac is off, asleep, or stopped answering.
    Timeout,
    /// The relay refused the request frame; carries its words.
    Rejected(String),
    /// The connection or the frame failed.
    Failed(String),
}

/// Sends one request and waits for its answer.
pub trait Transport: Send + Sync {
    /// Publishes `request` and returns the owner's answer, or why there is none.
    fn round_trip(
        &self,
        request: BuiltRequest,
        wait: Duration,
    ) -> impl Future<Output = Result<ResponsePayload, TransportError>> + Send;
}

/// The real transport: a relay WebSocket.
pub struct WsTransport {
    relay_url: String,
    agent: Keys,
    owner: PublicKey,
    home_tag: Option<Tag>,
}

impl WsTransport {
    /// `home_tag` is the cloud machine's `colony_home` AUTH tag; without it the
    /// relay refuses a cloud agent's connection.
    pub fn new(relay_url: &str, agent: Keys, owner: PublicKey, home_tag: Option<Tag>) -> Self {
        Self {
            relay_url: normalize_ws_url(relay_url),
            agent,
            owner,
            home_tag,
        }
    }
}

/// The WebSocket form of a relay address (`http` becomes `ws`, `https` `wss`).
pub fn normalize_ws_url(url: &str) -> String {
    let url = url.trim();
    if let Some(rest) = url.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = url.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        url.to_owned()
    }
}

fn failed(error: WsClientError) -> TransportError {
    match error {
        WsClientError::Timeout => TransportError::Timeout,
        other => TransportError::Failed(other.to_string()),
    }
}

impl Transport for WsTransport {
    async fn round_trip(
        &self,
        request: BuiltRequest,
        wait: Duration,
    ) -> Result<ResponsePayload, TransportError> {
        let deadline = tokio::time::Instant::now() + wait;
        let mut conn = NostrWsConnection::connect_authenticated(
            &self.relay_url,
            &self.agent,
            self.home_tag.as_ref(),
        )
        .await
        .map_err(failed)?;

        let sub_id = format!("mac-{}", request.call_id);
        let since = nostr::Timestamp::now().as_secs().saturating_sub(5);
        conn.send_raw(&json!([
            "REQ",
            sub_id,
            {
                "kinds": [KIND_MAC_HANDS_RESPONSE],
                "authors": [self.owner.to_hex()],
                "#p": [self.agent.public_key().to_hex()],
                "since": since,
            }
        ]))
        .await
        .map_err(failed)?;
        loop {
            match conn.next_event(SUBSCRIBE_TIMEOUT).await.map_err(failed)? {
                RelayMessage::Eose { subscription_id } if subscription_id == sub_id => break,
                RelayMessage::Closed { message, .. } => {
                    return Err(TransportError::Failed(format!(
                        "subscription closed: {message}"
                    )))
                }
                _ => {}
            }
        }

        let ok = conn
            .send_event(request.event.clone())
            .await
            .map_err(failed)?;
        if !ok.accepted {
            return Err(TransportError::Rejected(ok.message));
        }

        loop {
            let remaining = deadline
                .checked_duration_since(tokio::time::Instant::now())
                .unwrap_or(Duration::ZERO);
            if remaining.is_zero() {
                return Err(TransportError::Timeout);
            }
            match conn.next_event(remaining).await.map_err(failed)? {
                RelayMessage::Event {
                    subscription_id,
                    event,
                } if subscription_id == sub_id => {
                    match read_response(&self.agent, &self.owner, &request.call_id, &event) {
                        Ok(Some(payload)) => {
                            let _ = conn.disconnect().await;
                            return Ok(payload);
                        }
                        Ok(None) => {}
                        Err(error) => return Err(TransportError::Failed(error.to_string())),
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_relay_addresses_become_websocket_addresses() {
        assert_eq!(
            normalize_ws_url("https://relay.example"),
            "wss://relay.example"
        );
        assert_eq!(
            normalize_ws_url("http://127.0.0.1:3000"),
            "ws://127.0.0.1:3000"
        );
        assert_eq!(
            normalize_ws_url("wss://relay.example"),
            "wss://relay.example"
        );
    }
}
