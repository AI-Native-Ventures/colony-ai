//! The "hands online" heartbeat.
//!
//! Every 60 seconds the Mac publishes one signed heartbeat per agent it lends
//! to, and the relay keeps the agent's "Mac connected" flag alive for 180
//! seconds from the last one. Nothing is published unless a lending setting
//! names this device: [`Bridge::heartbeat_frames`] is empty otherwise. The same
//! tick retries any lending turn-off that did not get through.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use super::bridge::{Bridge, FramePublisher};

/// Seconds between heartbeats (contract: every 60 s).
pub(crate) const HEARTBEAT_PERIOD: Duration = Duration::from_secs(60);

/// Publishes heartbeats until `cancel` fires.
pub(crate) async fn run(
    bridge: Arc<Bridge>,
    publisher: Arc<dyn FramePublisher>,
    cancel: CancellationToken,
    nudge: Arc<Notify>,
    period: Duration,
) {
    loop {
        for frame in bridge.heartbeat_frames() {
            if let Err(error) = publisher.publish(frame).await {
                // The next tick sends another; a heartbeat is not retried
                // on its own schedule.
                eprintln!("buzz-desktop: mac hands: heartbeat not sent: {error}");
            }
        }
        bridge.retry_pending_off().await;
        tokio::select! {
            _ = cancel.cancelled() => return,
            // A lending change sends the next heartbeat now, so "Mac connected"
            // does not wait up to a minute after the owner turns it on.
            _ = nudge.notified() => {}
            _ = tokio::time::sleep(period) => {}
        }
    }
}

#[cfg(test)]
#[path = "heartbeat_tests.rs"]
mod tests;
