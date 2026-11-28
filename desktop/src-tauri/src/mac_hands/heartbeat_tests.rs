use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use super::super::protocol::{tag_value, KIND_MAC_HANDS_HEARTBEAT};
use super::super::test_support::{Behavior, Rig, THIS_DEVICE};
use super::*;

fn start(rig: &Rig) -> (CancellationToken, Arc<Notify>, tokio::task::JoinHandle<()>) {
    let cancel = CancellationToken::new();
    let nudge = Arc::new(Notify::new());
    let handle = tokio::spawn(run(
        Arc::clone(&rig.bridge),
        rig.publisher.clone(),
        cancel.clone(),
        Arc::clone(&nudge),
        HEARTBEAT_PERIOD,
    ));
    (cancel, nudge, handle)
}

fn heartbeats(rig: &Rig) -> usize {
    rig.publisher.of_kind(KIND_MAC_HANDS_HEARTBEAT).len()
}

#[tokio::test(start_paused = true)]
async fn heartbeat_runs_only_while_lending_names_this_device() {
    let rig = Rig::new(Behavior::Echo);
    let (cancel, _nudge, handle) = start(&rig);

    // No setting at all, then a setting for another Mac, then one with no Mac:
    // three minutes of silence.
    rig.bridge.apply_lending(&[]);
    rig.bridge
        .apply_lending(&[rig.entry(Some("device-another-mac"), 1)]);
    rig.bridge.apply_lending(&[rig.entry(None, 1)]);
    tokio::time::sleep(Duration::from_secs(180)).await;
    assert_eq!(heartbeats(&rig), 0, "nothing names this Mac");

    // A setting naming this Mac: one heartbeat a minute, signed by the owner,
    // naming the agent, the device and the computer name.
    rig.lend();
    tokio::time::sleep(Duration::from_secs(130)).await;
    let beats = rig.publisher.of_kind(KIND_MAC_HANDS_HEARTBEAT);
    assert!(
        beats.len() >= 2,
        "expected a heartbeat each minute, got {}",
        beats.len()
    );
    let first = &beats[0];
    assert_eq!(first.pubkey, rig.owner.public_key());
    assert_eq!(tag_value(first, "agent"), Some(rig.agent_hex().as_str()));
    assert_eq!(tag_value(first, "device"), Some(THIS_DEVICE));
    assert_eq!(
        tag_value(first, "device_name"),
        Some("Lerato's MacBook Pro")
    );

    // Lending turned off in the head: the beat stops.
    rig.bridge.apply_lending(&[rig.entry(None, 2)]);
    let before = heartbeats(&rig);
    tokio::time::sleep(Duration::from_secs(300)).await;
    assert_eq!(heartbeats(&rig), before, "no heartbeat after lending ends");

    cancel.cancel();
    handle.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_lending_change_sends_a_heartbeat_at_once() {
    let rig = Rig::new(Behavior::Echo);
    let (cancel, nudge, handle) = start(&rig);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(heartbeats(&rig), 0);

    rig.lend();
    nudge.notify_one();
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(heartbeats(&rig), 1, "no waiting for the next minute");

    cancel.cancel();
    handle.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_tick_finishes_a_turn_off_that_did_not_get_through() {
    use super::super::protocol::KIND_AGENT_PLACEMENT_ACTION;
    use std::sync::atomic::Ordering;

    let rig = Rig::new(Behavior::Echo);
    rig.lend();
    rig.publisher.fail.store(true, Ordering::SeqCst);
    rig.bridge.stop_agent(&rig.agent_hex()).await;
    assert!(rig
        .publisher
        .of_kind(KIND_AGENT_PLACEMENT_ACTION)
        .is_empty());

    rig.publisher.fail.store(false, Ordering::SeqCst);
    let (cancel, _nudge, handle) = start(&rig);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(rig.publisher.of_kind(KIND_AGENT_PLACEMENT_ACTION).len(), 1);

    cancel.cancel();
    handle.await.unwrap();
}
