//! Several numbers per company: list what Meta shows for a WhatsApp account, add numbers one by
//! one, and remove a single number. Contract: `docs/whatsapp-outreach.md`.
//!
//! Every step names its number. One number's failure rolls back only that number's row, and
//! removing one number deletes only that row.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Value};
use uuid::Uuid;
use zeroize::Zeroizing;

use buzz_core::TenantContext;
use buzz_db::whatsapp::WhatsappConnection;

use super::channel;
use super::connect::{
    apply_phone_info, clean_access_token, clean_app_secret, clean_meta_id,
    clear_override_best_effort, normalize_quality, open_access_token, open_secrets, status_view,
    sync_waba_templates, wire_number, ConnectError, WireError, WireInput,
};
use super::graph::{GraphError, RemotePhoneNumber};
use crate::state::AppState;

/// Most numbers one add request may name.
pub const MAX_NUMBERS_PER_ADD: usize = 20;

/// Code of a per number refusal: the company already has the number.
pub const NUMBER_ALREADY_CONNECTED: &str = "whatsapp_number_already_connected";

/// What the owner submits to list the numbers of a WhatsApp account.
pub struct AvailableInput {
    /// Account to list. `None` lists every account that already has a number in Colony.
    pub waba_id: Option<String>,
    /// Key to use for the listing. `None` uses the stored key of an existing number.
    pub access_token: Option<Zeroizing<String>>,
}

/// Validate the body of `numbers/available`.
pub fn validate_available_input(
    waba_id: Option<&str>,
    access_token: Option<&str>,
) -> Result<AvailableInput, ConnectError> {
    let waba_id = non_empty(waba_id)
        .map(|waba| clean_meta_id(waba, "wabaId"))
        .transpose()?;
    let access_token = non_empty(access_token)
        .map(clean_access_token)
        .transpose()?;
    Ok(AvailableInput {
        waba_id,
        access_token,
    })
}

/// What the owner submits to add numbers of one WhatsApp account.
pub struct AddNumbersInput {
    /// Account the numbers belong to.
    pub waba_id: String,
    /// Meta phone number ids to add, without repeats.
    pub phone_number_ids: Vec<String>,
    /// Key for the account. `None` reuses an existing number's key.
    pub access_token: Option<Zeroizing<String>>,
    /// App secret. `None` reuses an existing number's secret.
    pub app_secret: Option<Zeroizing<String>>,
}

impl std::fmt::Debug for AddNumbersInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AddNumbersInput")
            .field("waba_id", &self.waba_id)
            .field("phone_number_ids", &self.phone_number_ids)
            .field("secrets", &"[REDACTED]")
            .finish()
    }
}

/// Validate the body of `numbers/add`.
pub fn validate_add_input(
    waba_id: &str,
    phone_number_ids: &[String],
    access_token: Option<&str>,
    app_secret: Option<&str>,
) -> Result<AddNumbersInput, ConnectError> {
    if phone_number_ids.is_empty() || phone_number_ids.len() > MAX_NUMBERS_PER_ADD {
        return Err(ConnectError::Invalid(format!(
            "phoneNumberIds needs 1 through {MAX_NUMBERS_PER_ADD} numbers"
        )));
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::with_capacity(phone_number_ids.len());
    for id in phone_number_ids {
        let id = clean_meta_id(id, "phoneNumberIds")?;
        if seen.insert(id.clone()) {
            ids.push(id);
        }
    }
    Ok(AddNumbersInput {
        waba_id: clean_meta_id(waba_id, "wabaId")?,
        phone_number_ids: ids,
        access_token: non_empty(access_token)
            .map(clean_access_token)
            .transpose()?,
        app_secret: non_empty(app_secret).map(clean_app_secret).transpose()?,
    })
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// How a Graph refusal of a WhatsApp account listing reads to the owner. A dead key is a key
/// problem; any other refusal means the system user cannot see that account.
pub fn graph_error_for_waba(error: GraphError) -> ConnectError {
    match error {
        GraphError::Unavailable(_) => ConnectError::GraphUnavailable,
        GraphError::Rejected {
            http_status, code, ..
        } if http_status == 401 || matches!(code, Some(190 | 102)) => ConnectError::TokenRejected,
        GraphError::Rejected { .. } => ConnectError::WabaNotVisible,
    }
}

/// Whether a number can send through the Cloud API now.
pub fn number_is_ready(number: &RemotePhoneNumber) -> bool {
    let is = |value: &Option<String>, expected: &str| {
        value
            .as_deref()
            .is_some_and(|value| value.trim().eq_ignore_ascii_case(expected))
    };
    is(&number.platform_type, "CLOUD_API") && is(&number.status, "CONNECTED")
}

/// One number of the `numbers/available` answer.
pub fn available_number_view(number: &RemotePhoneNumber, connection_id: Option<Uuid>) -> Value {
    json!({
        "phoneNumberId": number.id,
        "displayPhoneNumber": number.display_phone_number,
        "verifiedName": number.verified_name,
        "quality": normalize_quality(number.quality_rating.as_deref()),
        "status": number.status,
        "ready": number_is_ready(number),
        "connectionId": connection_id.map(|id| id.to_string()),
    })
}

fn account_view(
    waba_id: &str,
    numbers: &[RemotePhoneNumber],
    connections: &[WhatsappConnection],
) -> Value {
    json!({
        "wabaId": waba_id,
        "numbers": numbers
            .iter()
            .map(|number| {
                let connected = connections
                    .iter()
                    .find(|connection| connection.phone_number_id == number.id)
                    .map(|connection| connection.id);
                available_number_view(number, connected)
            })
            .collect::<Vec<_>>(),
    })
}

/// The stored key of a number of `waba_id`, else of the oldest number.
fn stored_connection<'a>(
    connections: &'a [WhatsappConnection],
    waba_id: &str,
) -> Option<&'a WhatsappConnection> {
    connections
        .iter()
        .find(|connection| connection.waba_id == waba_id)
        .or_else(|| connections.first())
}

/// List the numbers Meta shows for a WhatsApp account, or for every account that already has a
/// number in Colony.
pub async fn available_numbers(
    state: &Arc<AppState>,
    tenant: &TenantContext,
    input: AvailableInput,
) -> Result<Value, ConnectError> {
    let community = tenant.community();
    let Some(kek) = state.config.accounts.account_kek() else {
        return Err(ConnectError::NotConfigured);
    };
    let connections = state
        .db
        .whatsapp_list_connections(community)
        .await
        .map_err(|error| ConnectError::Internal(error.to_string()))?;
    let mut accounts = Vec::new();
    match input.waba_id {
        Some(waba_id) => {
            let token = match input.access_token {
                Some(token) => token,
                None => {
                    let source = stored_connection(&connections, &waba_id).ok_or_else(|| {
                        ConnectError::Invalid(
                            "accessToken is needed when no number is connected yet".into(),
                        )
                    })?;
                    open_access_token(kek, *community.as_uuid(), source)
                        .map_err(ConnectError::Internal)?
                }
            };
            let numbers = state
                .whatsapp_graph
                .list_phone_numbers(&token, &waba_id)
                .await
                .map_err(graph_error_for_waba)?;
            accounts.push(account_view(&waba_id, &numbers, &connections));
        }
        None => {
            let mut seen = HashSet::new();
            let mut last_error = None;
            for connection in &connections {
                if !seen.insert(connection.waba_id.clone()) {
                    continue;
                }
                let token = open_access_token(kek, *community.as_uuid(), connection)
                    .map_err(ConnectError::Internal)?;
                match state
                    .whatsapp_graph
                    .list_phone_numbers(&token, &connection.waba_id)
                    .await
                {
                    Ok(numbers) => {
                        accounts.push(account_view(&connection.waba_id, &numbers, &connections));
                    }
                    Err(error) => {
                        tracing::warn!(
                            waba = %connection.waba_id,
                            "whatsapp number listing failed: {error}"
                        );
                        last_error = Some(graph_error_for_waba(error));
                    }
                }
            }
            if accounts.is_empty() {
                if let Some(error) = last_error {
                    return Err(error);
                }
            }
        }
    }
    Ok(json!({ "accounts": accounts }))
}

/// A refusal of one number of an add request, with its stable code.
struct NumberFailure {
    code: &'static str,
    message: String,
}

impl From<ConnectError> for NumberFailure {
    fn from(error: ConnectError) -> Self {
        Self {
            code: error.code(),
            message: error.message(),
        }
    }
}

fn already_connected() -> NumberFailure {
    NumberFailure {
        code: NUMBER_ALREADY_CONNECTED,
        message: "That number is already in Colony.".to_string(),
    }
}

/// Add numbers of one WhatsApp account. Each number is its own step: it is looked up at Meta,
/// stored, pointed at its own webhook URL, and the app is subscribed to the account once. A
/// number that fails is rolled back alone and reported in its own result; the others are kept.
pub async fn add_numbers(
    state: &Arc<AppState>,
    tenant: &TenantContext,
    actor: &nostr::PublicKey,
    input: AddNumbersInput,
) -> Result<Value, ConnectError> {
    let community = tenant.community();
    let Some(kek) = state.config.accounts.account_kek() else {
        return Err(ConnectError::NotConfigured);
    };
    let connections = state
        .db
        .whatsapp_list_connections(community)
        .await
        .map_err(|error| ConnectError::Internal(error.to_string()))?;
    // Without a key or secret in the request, an existing number's own are reused. They are
    // sealed again for each new number, under that number's own connection id.
    let (token, app_secret): (Zeroizing<String>, Zeroizing<String>) =
        match (input.access_token, input.app_secret) {
            (Some(token), Some(secret)) => (token, secret),
            (token, secret) => {
                let source = stored_connection(&connections, &input.waba_id).ok_or_else(|| {
                    ConnectError::Invalid(
                        "accessToken and appSecret are needed for the first number".into(),
                    )
                })?;
                let (stored_token, stored_secret) = open_secrets(kek, *community.as_uuid(), source)
                    .map_err(ConnectError::Internal)?;
                (
                    token.unwrap_or(stored_token),
                    secret.unwrap_or(stored_secret),
                )
            }
        };

    let mut results = Vec::with_capacity(input.phone_number_ids.len());
    let mut subscribed = false;
    let mut added = 0usize;
    for phone_number_id in &input.phone_number_ids {
        let outcome = add_one(
            state,
            tenant,
            actor,
            kek,
            &WireInput {
                token: &token,
                app_secret: &app_secret,
                phone_number_id,
                waba_id: &input.waba_id,
            },
            !subscribed,
        )
        .await;
        match outcome {
            Ok((connection_id, subscribed_now)) => {
                added += 1;
                subscribed |= subscribed_now;
                results.push(json!({
                    "phoneNumberId": phone_number_id,
                    "ok": true,
                    "connectionId": connection_id.to_string(),
                }));
            }
            Err(failure) => results.push(json!({
                "phoneNumberId": phone_number_id,
                "ok": false,
                "code": failure.code,
                "message": failure.message,
            })),
        }
    }

    if added > 0 {
        let actor_bytes = actor.to_bytes();
        if let Err(error) = channel::ensure_outreach_channel(state, tenant, &actor_bytes).await {
            tracing::error!("whatsapp outreach channel setup failed: {error}");
        }
        if let Err(error) = sync_waba_templates(state, tenant, &input.waba_id, &token).await {
            tracing::warn!("whatsapp template sync after adding numbers failed: {error}");
            let _ = state
                .db
                .whatsapp_set_issue(community, "template_sync", &error, chrono::Utc::now())
                .await;
        }
        let text = if added == 1 {
            "WhatsApp number connected.".to_string()
        } else {
            format!("{added} WhatsApp numbers connected.")
        };
        channel::post_notice(state, tenant, "connected", &text).await;
    }
    Ok(json!({ "results": results }))
}

/// One step of an add request. Returns the new connection id and whether the app was subscribed
/// to the account in this step.
async fn add_one(
    state: &Arc<AppState>,
    tenant: &TenantContext,
    actor: &nostr::PublicKey,
    kek: &[u8; 32],
    wire: &WireInput<'_>,
    subscribe: bool,
) -> Result<(Uuid, bool), NumberFailure> {
    let community = tenant.community();
    let existing = state
        .db
        .whatsapp_get_connection_by_phone(community, wire.phone_number_id)
        .await
        .map_err(|error| ConnectError::Internal(error.to_string()))?;
    if existing.is_some() {
        return Err(already_connected());
    }
    let info = state
        .whatsapp_graph
        .get_phone_info(wire.token, wire.phone_number_id)
        .await
        .map_err(|error| match error {
            GraphError::Unavailable(_) => ConnectError::GraphUnavailable,
            GraphError::Rejected { .. } => ConnectError::TokenRejected,
        })?;
    let connection_id = wire_number(state, tenant, actor, kek, wire, &info, subscribe)
        .await
        .map_err(|error| match error {
            WireError::AlreadyConnected => already_connected(),
            other => NumberFailure::from(ConnectError::from(other)),
        })?;
    apply_phone_info(state, tenant, connection_id, &info).await;
    Ok((connection_id, subscribe))
}

/// Remove ONE number: clear its webhook override and delete only its row. Contacts that talked
/// to it lose their number and message history stays.
pub async fn remove_number(
    state: &Arc<AppState>,
    tenant: &TenantContext,
    connection_id: Uuid,
) -> Result<Value, ConnectError> {
    let community = tenant.community();
    let connection = state
        .db
        .whatsapp_get_connection_by_id(community, connection_id)
        .await
        .map_err(|error| ConnectError::Internal(error.to_string()))?
        .ok_or(ConnectError::NumberNotFound)?;
    clear_override_best_effort(state, community, &connection).await;
    let removed = state
        .db
        .whatsapp_remove_connection(community, connection_id)
        .await
        .map_err(|error| ConnectError::Internal(error.to_string()))?;
    if !removed {
        return Err(ConnectError::NumberNotFound);
    }
    channel::post_notice(
        state,
        tenant,
        "disconnected",
        "A WhatsApp number was removed.",
    )
    .await;
    status_view(state, tenant)
        .await
        .map_err(ConnectError::Internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn number(platform: Option<&str>, status: Option<&str>) -> RemotePhoneNumber {
        RemotePhoneNumber {
            id: "1".into(),
            platform_type: platform.map(str::to_owned),
            status: status.map(str::to_owned),
            ..RemotePhoneNumber::default()
        }
    }

    #[test]
    fn only_a_connected_cloud_api_number_is_ready() {
        assert!(number_is_ready(&number(
            Some("CLOUD_API"),
            Some("CONNECTED")
        )));
        assert!(number_is_ready(&number(
            Some("cloud_api"),
            Some("connected")
        )));
        assert!(!number_is_ready(&number(
            Some("NOT_APPLICABLE"),
            Some("CONNECTED")
        )));
        assert!(!number_is_ready(&number(
            Some("CLOUD_API"),
            Some("PENDING")
        )));
        assert!(!number_is_ready(&number(None, None)));
    }

    #[test]
    fn available_numbers_never_show_unknown_quality() {
        let mut remote = number(Some("CLOUD_API"), Some("CONNECTED"));
        remote.quality_rating = Some("UNKNOWN".into());
        assert_eq!(available_number_view(&remote, None)["quality"], Value::Null);
        remote.quality_rating = Some("red".into());
        assert_eq!(available_number_view(&remote, None)["quality"], "RED");
        let id = Uuid::new_v4();
        let view = available_number_view(&remote, Some(id));
        assert_eq!(view["connectionId"], id.to_string());
        assert_eq!(view["ready"], true);
        assert_eq!(view["phoneNumberId"], "1");
    }

    #[test]
    fn a_refused_account_reads_as_not_visible_and_a_dead_key_as_a_key_problem() {
        let rejected = |http_status, code| GraphError::Rejected {
            http_status,
            code,
            message: String::new(),
        };
        assert_eq!(
            graph_error_for_waba(rejected(400, Some(100))),
            ConnectError::WabaNotVisible
        );
        assert_eq!(
            graph_error_for_waba(rejected(403, Some(200))),
            ConnectError::WabaNotVisible
        );
        assert_eq!(
            graph_error_for_waba(rejected(400, Some(190))),
            ConnectError::TokenRejected
        );
        assert_eq!(
            graph_error_for_waba(rejected(401, None)),
            ConnectError::TokenRejected
        );
        assert_eq!(
            graph_error_for_waba(GraphError::Unavailable("timeout".into())),
            ConnectError::GraphUnavailable
        );
        assert_eq!(
            ConnectError::WabaNotVisible.code(),
            "whatsapp_waba_not_visible"
        );
    }

    #[test]
    fn the_add_body_is_checked_and_repeats_are_dropped() {
        let ids = vec!["111".to_string(), " 222 ".to_string(), "111".to_string()];
        let input = validate_add_input("999", &ids, None, None).expect("valid");
        assert_eq!(input.phone_number_ids, vec!["111", "222"]);
        assert!(input.access_token.is_none() && input.app_secret.is_none());
        assert!(validate_add_input("999", &[], None, None).is_err());
        assert!(validate_add_input("abc", &ids, None, None).is_err());
        assert!(validate_add_input("999", &["12a".to_string()], None, None).is_err());
        let many: Vec<String> = (0..=MAX_NUMBERS_PER_ADD).map(|n| n.to_string()).collect();
        assert!(validate_add_input("999", &many, None, None).is_err());
        let with_secrets =
            validate_add_input("999", &ids, Some(" EAAB-key "), Some(" shh ")).expect("valid");
        assert_eq!(
            with_secrets.access_token.as_deref().map(String::as_str),
            Some("EAAB-key")
        );
        let shown = format!("{with_secrets:?}");
        assert!(!shown.contains("EAAB-key") && !shown.contains("shh"));
        // An empty key or secret is "not given", never a stored blank.
        let blank = validate_add_input("999", &ids, Some("  "), Some("")).expect("valid");
        assert!(blank.access_token.is_none() && blank.app_secret.is_none());
    }

    #[test]
    fn the_available_body_takes_an_optional_account() {
        let all = validate_available_input(None, None).expect("valid");
        assert!(all.waba_id.is_none() && all.access_token.is_none());
        let one = validate_available_input(Some("123"), Some("EAAB-key")).expect("valid");
        assert_eq!(one.waba_id.as_deref(), Some("123"));
        assert!(validate_available_input(Some("12x"), None).is_err());
    }
}
