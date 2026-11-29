use nostr::Keys;
use serde_json::json;

use super::*;

#[test]
fn the_kinds_are_the_contract_numbers() {
    assert_eq!(KIND_MAC_HANDS_REQUEST, 24210);
    assert_eq!(KIND_MAC_HANDS_RESPONSE, 24211);
    assert_eq!(KIND_MAC_HANDS_HEARTBEAT, 24212);
    assert_eq!(KIND_AGENT_PLACEMENT_ACTION, 47071);
}

#[test]
fn the_error_codes_are_the_contract_strings() {
    assert_eq!(FrameError::RefusedNotOwner.code(), "refused_not_owner");
    assert_eq!(FrameError::LendingOff.code(), "lending_off");
    assert_eq!(FrameError::Stopped.code(), "stopped");
    assert_eq!(FrameError::TooLarge.code(), "too_large");
    assert_eq!(FrameError::Failed.code(), "failed");
}

#[test]
fn a_response_can_only_be_read_by_the_agent_it_names() {
    let owner = Keys::generate();
    let agent = Keys::generate();
    let stranger = Keys::generate();
    // A plaintext marker with `-`, which base64 never contains, so the
    // ciphertext cannot hold it by chance (a 2-letter "hi" did, about 1 run in 20).
    let body = ok_body(&json!({ "content": [{ "type": "text", "text": "mac-hands-secret" }] }));
    let event = build_response(&owner, &agent.public_key(), "dev-1", "call-1", &body).unwrap();

    assert_eq!(event.kind, Kind::Custom(KIND_MAC_HANDS_RESPONSE));
    assert_eq!(
        tag_value(&event, "p"),
        Some(agent.public_key().to_hex().as_str())
    );
    assert_eq!(tag_value(&event, "device"), Some("dev-1"));
    assert_eq!(tag_value(&event, "call"), Some("call-1"));
    assert!(
        !event.content.contains("mac-hands-secret"),
        "the relay must not see the content"
    );
    let read = nip44::decrypt(agent.secret_key(), &owner.public_key(), &event.content).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&read).unwrap(), body);
    assert!(nip44::decrypt(stranger.secret_key(), &owner.public_key(), &event.content).is_err());
}

#[test]
fn a_request_decrypts_with_the_owner_key_and_is_checked() {
    let owner = Keys::generate();
    let agent = Keys::generate();
    let make = |plaintext: &str| {
        let cipher = nip44::encrypt(
            agent.secret_key(),
            &owner.public_key(),
            plaintext,
            Version::V2,
        )
        .unwrap();
        EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_REQUEST), cipher)
            .sign_with_keys(&agent)
            .unwrap()
    };

    let good = make(r#"{"v":1,"tool":"read_file","arguments":{"path":"/a"}}"#);
    let body = decrypt_request(&owner, &agent.public_key(), &good).unwrap();
    assert_eq!(body.tool, "read_file");
    assert_eq!(body.arguments, json!({ "path": "/a" }));

    for bad in [
        r#"{"v":2,"tool":"shell","arguments":{}}"#,
        r#"{"v":1,"tool":"delete_everything","arguments":{}}"#,
        "not json",
    ] {
        assert!(
            decrypt_request(&owner, &agent.public_key(), &make(bad)).is_err(),
            "{bad} must be refused"
        );
    }
}

#[test]
fn the_heartbeat_carries_the_contract_tags() {
    let owner = Keys::generate();
    let agent_hex = Keys::generate().public_key().to_hex();
    let event = build_heartbeat(&owner, &agent_hex, "dev-1", "Lerato's MacBook Pro").unwrap();
    assert_eq!(event.kind, Kind::Custom(KIND_MAC_HANDS_HEARTBEAT));
    assert_eq!(event.pubkey, owner.public_key());
    assert_eq!(tag_value(&event, "agent"), Some(agent_hex.as_str()));
    assert_eq!(tag_value(&event, "device"), Some("dev-1"));
    assert_eq!(
        tag_value(&event, "device_name"),
        Some("Lerato's MacBook Pro")
    );
    assert!(event.content.is_empty());
}

#[test]
fn the_lending_off_command_is_one_set_mac_hands_null_with_a_cas() {
    let owner = Keys::generate();
    let agent_hex = Keys::generate().public_key().to_hex();
    let event = build_lending_off(&owner, &agent_hex, 7).unwrap();
    assert_eq!(event.kind, Kind::Custom(KIND_AGENT_PLACEMENT_ACTION));
    let content: Value = serde_json::from_str(&event.content).unwrap();
    assert_eq!(
        content,
        json!({
            "schema": 1,
            "agent": agent_hex,
            "op": "setMacHands",
            "macHands": null,
            "expectedGeneration": 7,
        })
    );
}

#[test]
fn request_tags_need_all_five() {
    let owner = Keys::generate();
    let agent = Keys::generate();
    let full = EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_REQUEST), "x")
        .tags([
            Tag::public_key(owner.public_key()),
            Tag::parse(["agent", "AA"]).unwrap(),
            Tag::parse(["device", "dev-1"]).unwrap(),
            Tag::parse(["turn_event", "BB"]).unwrap(),
            Tag::parse(["call", "c1"]).unwrap(),
        ])
        .sign_with_keys(&agent)
        .unwrap();
    let tags = request_tags(&full).unwrap();
    assert_eq!(tags.agent, "aa");
    assert_eq!(tags.turn_event, "bb");
    assert_eq!(tags.device, "dev-1");
    assert_eq!(tags.call, "c1");

    let missing = EventBuilder::new(Kind::Custom(KIND_MAC_HANDS_REQUEST), "x")
        .tags([Tag::parse(["agent", "aa"]).unwrap()])
        .sign_with_keys(&agent)
        .unwrap();
    assert!(request_tags(&missing).is_none());
}

#[test]
fn a_small_result_is_sent_as_it_is() {
    let result = json!({ "content": [{ "type": "text", "text": "ok" }] });
    assert_eq!(
        fit_result("shell", &result, MAX_RESULT_BYTES).unwrap(),
        result
    );
}

#[test]
fn long_shell_output_is_cut_with_the_contract_last_line_and_fits() {
    let text = "é".repeat(100_000);
    let result = json!({ "content": [{ "type": "text", "text": text }] });
    let fitted = fit_result("shell", &result, MAX_RESULT_BYTES).unwrap();
    assert!(ok_body(&fitted).to_string().len() <= MAX_RESULT_BYTES);
    let cut = fitted["content"][0]["text"].as_str().unwrap();
    assert!(cut.ends_with("\n[output truncated at 60000 bytes]"));
    assert!(cut.starts_with('é'));
}

#[test]
fn a_big_file_or_image_is_refused_with_the_contract_words() {
    let text = json!({ "content": [{ "type": "text", "text": "x".repeat(100_000) }] });
    assert_eq!(
        fit_result("read_file", &text, MAX_RESULT_BYTES),
        Err("File is larger than 60 KB; read it in parts (offset and limit).")
    );
    let image = json!({ "content": [{ "type": "image", "data": "A".repeat(100_000) }] });
    assert_eq!(
        fit_result("view_image", &image, MAX_RESULT_BYTES),
        Err("Image is larger than 60 KB.")
    );
}

#[test]
fn shell_output_that_is_not_text_is_refused_not_cut() {
    let image = json!({ "content": [{ "type": "image", "data": "A".repeat(100_000) }] });
    assert!(fit_result("shell", &image, MAX_RESULT_BYTES).is_err());
}
