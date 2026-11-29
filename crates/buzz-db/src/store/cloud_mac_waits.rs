//! Tasks that wait for the owner's Mac.
//!
//! A cloud agent that needs a file on the owner's Mac while the Mac is off
//! records the task here, through its home token, instead of failing it. The row
//! survives a lost volume or a restart. When the Mac's heartbeat returns while a
//! row is `waiting`, the relay wakes the agent, which reads the rows on boot and
//! resumes each one. The harness moves a row to `resumed` when it picks the task
//! up and to `done` (or `cancelled`) when the task ends.

use buzz_core::CommunityId;
use chrono::{DateTime, Utc};
use sqlx::postgres::PgRow;
use sqlx::Row;
use uuid::Uuid;

use crate::{Db, DbError, Result};

/// Most open (`waiting` or `resumed`) rows one agent may hold. A runaway agent
/// cannot grow the table without bound.
pub const MAX_OPEN_MAC_WAITS: i64 = 50;
/// Most rows one listing returns.
pub const MAX_LISTED_MAC_WAITS: i64 = 100;

/// Where a waiting task stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacWaitState {
    /// Needs the Mac; nothing has picked it up yet.
    Waiting,
    /// The agent woke up and took the task on.
    Resumed,
    /// The task finished.
    Done,
    /// The owner cancelled it.
    Cancelled,
}

impl MacWaitState {
    /// The stored and wire text.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Resumed => "resumed",
            Self::Done => "done",
            Self::Cancelled => "cancelled",
        }
    }

    /// Reads the stored and wire text.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "waiting" => Some(Self::Waiting),
            "resumed" => Some(Self::Resumed),
            "done" => Some(Self::Done),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }

    /// `true` while the task still needs the agent's attention.
    pub const fn is_open(self) -> bool {
        matches!(self, Self::Waiting | Self::Resumed)
    }
}

/// One waiting task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacWaitRow {
    /// Row id, the handle the harness updates it by.
    pub id: Uuid,
    /// Community the agent belongs to.
    pub community: CommunityId,
    /// Agent pubkey, 32 bytes.
    pub agent_pubkey: Vec<u8>,
    /// Channel the task came from.
    pub channel_id: Uuid,
    /// Root event of the task, 32 bytes.
    pub root_event: Vec<u8>,
    /// The "Needs your Mac" card, once the harness posted it.
    pub notice_event: Option<Vec<u8>>,
    /// One line saying what the task needs from the Mac.
    pub need: String,
    /// Where the task stands.
    pub state: MacWaitState,
    /// When the row was written.
    pub created_at: DateTime<Utc>,
    /// When the row last changed.
    pub updated_at: DateTime<Utc>,
}

/// What [`Db::create_mac_wait`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateWait {
    /// A new row.
    Created(Uuid),
    /// The task already had a waiting row; this is its id.
    Existing(Uuid),
    /// The agent holds [`MAX_OPEN_MAC_WAITS`] open rows already.
    TooMany,
}

/// What [`Db::update_mac_wait`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateWait {
    /// The row now has the asked state.
    Updated,
    /// No such row for this agent.
    NotFound,
    /// The row already ended in another state and stays there.
    Ended,
}

fn row_from(row: &PgRow) -> Result<MacWaitRow> {
    let state: String = row.try_get("state")?;
    Ok(MacWaitRow {
        id: row.try_get("id")?,
        community: CommunityId::from_uuid(row.try_get("community_id")?),
        agent_pubkey: row.try_get("agent_pubkey")?,
        channel_id: row.try_get("channel_id")?,
        root_event: row.try_get("root_event")?,
        notice_event: row.try_get("notice_event")?,
        need: row.try_get("need")?,
        state: MacWaitState::parse(&state)
            .ok_or_else(|| DbError::InvalidData(format!("unknown mac wait state {state}")))?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

impl Db {
    /// `true` when `token_hash` is the home token of the agent's current cloud
    /// machine. The token dies with every placement change, so an old machine or
    /// anyone else is refused.
    pub async fn cloud_home_token_matches(
        &self,
        community: CommunityId,
        agent: &[u8],
        token_hash: &[u8],
    ) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM cloud_agents \
             WHERE community_id = $1 AND agent_pubkey = $2 AND home = 'cloud' \
               AND home_token_hash = $3)",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .bind(token_hash)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Record that a task needs the Mac. A second call for the same task while
    /// its row is still `waiting` returns that row, so one task has one card.
    pub async fn create_mac_wait(
        &self,
        community: CommunityId,
        agent: &[u8],
        channel_id: Uuid,
        root_event: &[u8],
        need: &str,
    ) -> Result<CreateWait> {
        let created: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO cloud_mac_waits (community_id, agent_pubkey, channel_id, root_event, need) \
             SELECT $1, $2, $3, $4, $5 \
             WHERE (SELECT count(*) FROM cloud_mac_waits \
                    WHERE community_id = $1 AND agent_pubkey = $2 \
                      AND state IN ('waiting', 'resumed')) < $6 \
             ON CONFLICT (community_id, agent_pubkey, root_event) WHERE state = 'waiting' DO NOTHING \
             RETURNING id",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .bind(channel_id)
        .bind(root_event)
        .bind(need)
        .bind(MAX_OPEN_MAC_WAITS)
        .fetch_optional(&self.pool)
        .await?;
        if let Some(id) = created {
            return Ok(CreateWait::Created(id));
        }
        let existing: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM cloud_mac_waits \
             WHERE community_id = $1 AND agent_pubkey = $2 AND root_event = $3 AND state = 'waiting'",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .bind(root_event)
        .fetch_optional(&self.pool)
        .await?;
        Ok(existing.map_or(CreateWait::TooMany, CreateWait::Existing))
    }

    /// Move a waiting task to `state` (`Resumed`, `Done` or `Cancelled`), and
    /// remember the card the harness posted for it. A row that already ended in
    /// the same state is left alone and counts as updated, so a retried request
    /// is safe; one that ended in another state is [`UpdateWait::Ended`].
    pub async fn update_mac_wait(
        &self,
        community: CommunityId,
        agent: &[u8],
        id: Uuid,
        state: MacWaitState,
        notice_event: Option<&[u8]>,
    ) -> Result<UpdateWait> {
        let updated = sqlx::query(
            "UPDATE cloud_mac_waits SET state = $4, notice_event = COALESCE($5, notice_event), \
                 updated_at = now() \
             WHERE community_id = $1 AND agent_pubkey = $2 AND id = $3 \
               AND state IN ('waiting', 'resumed')",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .bind(id)
        .bind(state.as_str())
        .bind(notice_event)
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 1 {
            return Ok(UpdateWait::Updated);
        }
        let current: Option<String> = sqlx::query_scalar(
            "SELECT state FROM cloud_mac_waits \
             WHERE community_id = $1 AND agent_pubkey = $2 AND id = $3",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(match current {
            None => UpdateWait::NotFound,
            Some(current) if current == state.as_str() => UpdateWait::Updated,
            Some(_) => UpdateWait::Ended,
        })
    }

    /// The agent's tasks in `state`, oldest first, at most
    /// [`MAX_LISTED_MAC_WAITS`].
    pub async fn list_mac_waits(
        &self,
        community: CommunityId,
        agent: &[u8],
        state: MacWaitState,
    ) -> Result<Vec<MacWaitRow>> {
        let rows = sqlx::query(
            "SELECT id, community_id, agent_pubkey, channel_id, root_event, notice_event, need, \
                    state, created_at, updated_at \
             FROM cloud_mac_waits \
             WHERE community_id = $1 AND agent_pubkey = $2 AND state = $3 \
             ORDER BY created_at, id LIMIT $4",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .bind(state.as_str())
        .bind(MAX_LISTED_MAC_WAITS)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(row_from).collect()
    }

    /// `true` when the agent has a task row with this id in any state. Gates the
    /// owner's "Notify me" choice so it can only name a real task.
    pub async fn mac_wait_exists(
        &self,
        community: CommunityId,
        agent: &[u8],
        id: Uuid,
    ) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM cloud_mac_waits \
             WHERE community_id = $1 AND agent_pubkey = $2 AND id = $3)",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .bind(id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// `true` while the agent has a task waiting for its Mac. The doorbell asks
    /// this when the Mac's heartbeat returns: heartbeats alone never start a
    /// machine, only a heartbeat with a waiting row does.
    pub async fn has_waiting_mac_wait(&self, community: CommunityId, agent: &[u8]) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM cloud_mac_waits \
             WHERE community_id = $1 AND agent_pubkey = $2 AND state = 'waiting')",
        )
        .bind(community.as_uuid())
        .bind(agent)
        .fetch_one(&self.pool)
        .await?)
    }
}

#[cfg(test)]
mod postgres_tests {
    use super::*;
    use buzz_core::agent_placement::MacHands;
    use sqlx::postgres::PgPoolOptions;

    async fn fixture() -> (Db, sqlx::PgPool, CommunityId) {
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect(&crate::test_support::database_url())
            .await
            .unwrap();
        let db = Db::from_pool(pool.clone());
        let community = Uuid::new_v4();
        sqlx::query("INSERT INTO communities (id, host) VALUES ($1, $2)")
            .bind(community)
            .bind(format!("{community}.example"))
            .execute(&pool)
            .await
            .unwrap();
        (db, pool, CommunityId::from_uuid(community))
    }

    fn key(byte: u8) -> Vec<u8> {
        vec![byte; 32]
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn mac_wait_rows_round_trip() {
        let (db, _pool, community) = fixture().await;
        let agent = key(1);
        let channel = Uuid::new_v4();

        // A new task is one waiting row; asking again for the same task finds it.
        let first = db
            .create_mac_wait(community, &agent, channel, &key(7), "Photos in Downloads")
            .await
            .unwrap();
        let CreateWait::Created(id) = first else {
            panic!("expected a new row, got {first:?}");
        };
        assert_eq!(
            db.create_mac_wait(community, &agent, channel, &key(7), "Photos in Downloads")
                .await
                .unwrap(),
            CreateWait::Existing(id),
            "one task, one row"
        );
        assert!(db.has_waiting_mac_wait(community, &agent).await.unwrap());
        assert!(db.mac_wait_exists(community, &agent, id).await.unwrap());
        assert!(!db.mac_wait_exists(community, &key(2), id).await.unwrap());
        assert!(!db
            .mac_wait_exists(community, &agent, Uuid::new_v4())
            .await
            .unwrap());
        // Another agent in the same community sees nothing.
        assert!(!db.has_waiting_mac_wait(community, &key(2)).await.unwrap());

        let waiting = db
            .list_mac_waits(community, &agent, MacWaitState::Waiting)
            .await
            .unwrap();
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].id, id);
        assert_eq!(waiting[0].channel_id, channel);
        assert_eq!(waiting[0].root_event, key(7));
        assert_eq!(waiting[0].need, "Photos in Downloads");
        assert_eq!(waiting[0].notice_event, None);
        assert_eq!(waiting[0].state, MacWaitState::Waiting);

        // The agent resumes it and remembers its card.
        assert_eq!(
            db.update_mac_wait(community, &agent, id, MacWaitState::Resumed, Some(&key(9)))
                .await
                .unwrap(),
            UpdateWait::Updated
        );
        assert!(!db.has_waiting_mac_wait(community, &agent).await.unwrap());
        let resumed = db
            .list_mac_waits(community, &agent, MacWaitState::Resumed)
            .await
            .unwrap();
        assert_eq!(resumed[0].notice_event, Some(key(9)));
        assert!(db
            .list_mac_waits(community, &agent, MacWaitState::Waiting)
            .await
            .unwrap()
            .is_empty());

        // Done, then the same request again is safe; another end state is refused.
        for _ in 0..2 {
            assert_eq!(
                db.update_mac_wait(community, &agent, id, MacWaitState::Done, None)
                    .await
                    .unwrap(),
                UpdateWait::Updated
            );
        }
        assert_eq!(
            db.update_mac_wait(community, &agent, id, MacWaitState::Cancelled, None)
                .await
                .unwrap(),
            UpdateWait::Ended
        );
        assert_eq!(
            db.update_mac_wait(community, &key(2), id, MacWaitState::Done, None)
                .await
                .unwrap(),
            UpdateWait::NotFound,
            "another agent cannot touch the row"
        );

        // A finished task does not block the same root from waiting again.
        assert!(matches!(
            db.create_mac_wait(community, &agent, channel, &key(7), "Photos again")
                .await
                .unwrap(),
            CreateWait::Created(_)
        ));
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn an_agent_cannot_hold_more_open_waits_than_the_cap() {
        let (db, _pool, community) = fixture().await;
        let agent = key(1);
        let channel = Uuid::new_v4();
        for n in 0..MAX_OPEN_MAC_WAITS {
            let root = [u8::try_from(n).unwrap(); 32];
            assert!(matches!(
                db.create_mac_wait(community, &agent, channel, &root, "need")
                    .await
                    .unwrap(),
                CreateWait::Created(_)
            ));
        }
        assert_eq!(
            db.create_mac_wait(community, &agent, channel, &key(200), "one too many")
                .await
                .unwrap(),
            CreateWait::TooMany
        );
        // A task that already waits is still found at the cap.
        assert!(matches!(
            db.create_mac_wait(community, &agent, channel, &[0u8; 32], "need")
                .await
                .unwrap(),
            CreateWait::Existing(_)
        ));
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn the_home_token_check_binds_the_current_cloud_machine() {
        let (db, _pool, community) = fixture().await;
        let agent = key(1);
        db.upsert_cloud_bundle(&crate::cloud_agents::BundleRow {
            community,
            agent_pubkey: agent.clone(),
            owner_pubkey: key(0xaa),
            wrapped_dek: vec![1; 28],
            sealed_nsec: vec![2; 48],
            nonce: vec![3; 12],
            kek_id: "test-kek".to_string(),
            auth_tag: None,
            config: serde_json::json!({"name": "Scout"}),
            config_version: 1,
        })
        .await
        .unwrap();
        let hash = [5u8; 32];
        // On the Mac there is no cloud machine, so no token is current.
        assert!(!db
            .cloud_home_token_matches(community, &agent, &hash)
            .await
            .unwrap());
        assert!(db
            .set_cloud_home_cas(
                community,
                &agent,
                0,
                buzz_core::agent_placement::Home::Cloud
            )
            .await
            .is_ok());
        assert!(db
            .set_cloud_home_token(community, &agent, 1, &hash)
            .await
            .unwrap());
        assert!(db
            .cloud_home_token_matches(community, &agent, &hash)
            .await
            .unwrap());
        assert!(!db
            .cloud_home_token_matches(community, &agent, &[6u8; 32])
            .await
            .unwrap());
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn lending_keeps_the_generation_and_resets_the_online_mirror() {
        let (db, pool, community) = fixture().await;
        let agent = key(1);
        db.upsert_cloud_bundle(&crate::cloud_agents::BundleRow {
            community,
            agent_pubkey: agent.clone(),
            owner_pubkey: key(0xaa),
            wrapped_dek: vec![1; 28],
            sealed_nsec: vec![2; 48],
            nonce: vec![3; 12],
            kek_id: "test-kek".to_string(),
            auth_tag: None,
            config: serde_json::json!({"name": "Scout"}),
            config_version: 1,
        })
        .await
        .unwrap();
        let mac = MacHands {
            device_id: "dev-1".to_string(),
            device_name: "Basheer's MacBook".to_string(),
        };
        let mut conn = pool.acquire().await.unwrap();
        assert!(
            crate::cloud_agents::set_mac_hands_in(&mut conn, community, &agent, Some(&mac))
                .await
                .unwrap()
        );
        drop(conn);
        let row = db
            .get_cloud_agent(community, &agent)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.generation, 0, "lending never bumps the generation");
        assert_eq!(row.mac_hands, Some(mac.clone()));
        assert!(!row.mac_online);

        // Only the named Mac can come online, and only an edge reports a change.
        assert!(!db
            .set_mac_online(community, &agent, "other", true)
            .await
            .unwrap());
        assert!(db
            .set_mac_online(community, &agent, "dev-1", true)
            .await
            .unwrap());
        assert!(!db
            .set_mac_online(community, &agent, "dev-1", true)
            .await
            .unwrap());
        assert_eq!(
            db.list_mac_online_agents()
                .await
                .unwrap()
                .iter()
                .filter(|row| row.community == community)
                .count(),
            1
        );

        // Naming the same Mac again keeps it online; another Mac or none resets it.
        let mut conn = pool.acquire().await.unwrap();
        crate::cloud_agents::set_mac_hands_in(&mut conn, community, &agent, Some(&mac))
            .await
            .unwrap();
        drop(conn);
        assert!(
            db.get_cloud_agent(community, &agent)
                .await
                .unwrap()
                .unwrap()
                .mac_online
        );
        let other = MacHands {
            device_id: "dev-2".to_string(),
            device_name: "Studio".to_string(),
        };
        let mut conn = pool.acquire().await.unwrap();
        crate::cloud_agents::set_mac_hands_in(&mut conn, community, &agent, Some(&other))
            .await
            .unwrap();
        assert!(
            !db.get_cloud_agent(community, &agent)
                .await
                .unwrap()
                .unwrap()
                .mac_online
        );
        crate::cloud_agents::set_mac_hands_in(&mut conn, community, &agent, None)
            .await
            .unwrap();
        drop(conn);
        let off = db
            .get_cloud_agent(community, &agent)
            .await
            .unwrap()
            .unwrap();
        assert_eq!((off.mac_hands, off.mac_online), (None, false));
    }

    #[tokio::test]
    #[ignore = "requires Postgres"]
    async fn deleting_the_agent_removes_its_waiting_tasks() {
        let (db, pool, community) = fixture().await;
        let agent = key(1);
        db.upsert_cloud_bundle(&crate::cloud_agents::BundleRow {
            community,
            agent_pubkey: agent.clone(),
            owner_pubkey: key(0xaa),
            wrapped_dek: vec![1; 28],
            sealed_nsec: vec![2; 48],
            nonce: vec![3; 12],
            kek_id: "test-kek".to_string(),
            auth_tag: None,
            config: serde_json::json!({"name": "Scout"}),
            config_version: 1,
        })
        .await
        .unwrap();
        db.create_mac_wait(community, &agent, Uuid::new_v4(), &key(7), "need")
            .await
            .unwrap();
        assert!(db.delete_cloud_agent(community, &agent).await.unwrap());
        let left: i64 =
            sqlx::query_scalar("SELECT count(*) FROM cloud_mac_waits WHERE community_id = $1")
                .bind(community.as_uuid())
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
    }
}
