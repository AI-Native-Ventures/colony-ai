//! "Use this Mac" was removed. What is left of it in the relay, until the code
//! itself goes: the three kinds that carried its frames are recognised only so
//! the WebSocket path can refuse them, the owner's "Notify me" choices on old
//! waiting tasks are still read, and lending an owner turned on before the
//! removal is cleared away by [`clear_removed_lending`].

use std::sync::Arc;

use buzz_core::kind::{KIND_MAC_HANDS_HEARTBEAT, KIND_MAC_HANDS_REQUEST, KIND_MAC_HANDS_RESPONSE};
use buzz_core::observer::OBSERVER_AGENT_TAG;
use buzz_core::tenant::CommunityId;
use nostr::{Event, PublicKey};
use serde::Deserialize;
use tracing::warn;

use crate::state::AppState;

/// The refusal text for anything that tries to use the removed feature.
pub const REMOVED_MESSAGE: &str = "restricted: Use this Mac was removed";

/// Returns `true` for the three kinds that carried Mac hands frames and
/// heartbeats. The relay drops them and routes nothing.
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

/// Turns off lending an owner switched on before "Use this Mac" was removed:
/// re-publishes each agent's head (which no longer carries a Mac, whatever the
/// row says) and then clears the row. Returns how many agents were cleared.
/// A head that cannot be published leaves its row for the next pass, so a
/// stale head is never left behind a cleared row.
pub async fn clear_removed_lending(state: &Arc<AppState>) -> usize {
    let lending = match state.db.list_mac_lending_agents().await {
        Ok(rows) => rows,
        Err(error) => {
            warn!(%error, "lending rows not listed; clearing skipped");
            return 0;
        }
    };
    let mut cleared = 0;
    for row in lending {
        if !super::refresh_head_for(state, row.community, &row.agent_pubkey).await {
            continue;
        }
        match state
            .db
            .clear_mac_hands(row.community, &row.agent_pubkey)
            .await
        {
            Ok(_) => cleared += 1,
            Err(error) => warn!(%error, "lending not cleared; retried next pass"),
        }
    }
    cleared
}

#[cfg(test)]
mod tests {
    use nostr::{EventBuilder, Keys, Kind, Tag};

    use super::*;

    const CALL: &str = "6f1d3a52-8f0b-4c61-9d2e-0a7b5c4e1f33";

    fn tag(parts: [&str; 2]) -> Tag {
        Tag::parse(parts).expect("tag")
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
}

#[cfg(test)]
mod postgres_tests {
    use buzz_core::agent_placement::{Home, MacHands, PlacementHead};
    use buzz_core::kind::KIND_AGENT_PLACEMENT_HEAD;

    use super::*;
    use crate::cloud_agents::test_support::fixture;
    use crate::handlers::company_initiative::load_head;

    const DEVICE: &str = "7f3c9a52-0b1d-4e8a-9c64-2d5e1f0a8b37";

    fn mac() -> MacHands {
        MacHands {
            device_id: DEVICE.to_string(),
            device_name: "Basheer's MacBook".to_string(),
        }
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn a_notify_me_choice_needs_the_owner_and_a_real_task() {
        let f = fixture().await;
        f.flip(0, Home::Cloud).await;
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

    /// A row that still has lending on (set before the removal) is cleared, and
    /// the head published for it carries no Mac.
    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn removed_lending_is_cleared_and_the_head_says_so() {
        let f = fixture().await;
        f.flip(0, Home::Cloud).await;
        let mut conn = f.pool.acquire().await.expect("connection");
        buzz_db::cloud_agents::set_mac_hands_in(&mut conn, f.community, &f.agent, Some(&mac()))
            .await
            .expect("lend");
        drop(conn);
        sqlx::query("UPDATE cloud_agents SET mac_online = true WHERE community_id = $1")
            .bind(f.community.as_uuid())
            .execute(&f.pool)
            .await
            .expect("mark online");
        assert_eq!(f.row().await.mac_hands, Some(mac()));

        assert_eq!(clear_removed_lending(&f.state).await, 1);
        let row = f.row().await;
        assert_eq!((row.mac_hands, row.mac_online), (None, false));
        let stored = load_head(
            &f.state,
            f.community,
            KIND_AGENT_PLACEMENT_HEAD,
            &hex::encode(&f.agent),
        )
        .await
        .expect("read head")
        .expect("a head was published");
        let json: serde_json::Value = serde_json::from_str(&stored.event.content).expect("head");
        assert!(json.get("macHands").is_none() && json.get("macOnline").is_none());
        let head: PlacementHead = serde_json::from_value(json).expect("parse head");
        assert_eq!((head.mac_hands, head.mac_online), (None, false));
        assert_eq!(clear_removed_lending(&f.state).await, 0, "nothing left");
    }
}
