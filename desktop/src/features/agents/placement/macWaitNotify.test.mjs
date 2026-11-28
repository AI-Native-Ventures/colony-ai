import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildMacWaitPrefsEvent,
  createMacWaitNotifyPublisher,
  readMacWaitNotify,
} from "./macWaitNotify.ts";

const AGENT = "AB".repeat(32);
const OWNER = "c".repeat(64);
const STRANGER = "d".repeat(64);
const prefs = (notify, createdAt, pubkey = OWNER, waitId = "w1") => ({
  kind: 30683,
  pubkey,
  created_at: createdAt,
  content: JSON.stringify({ v: 1, notify }),
  tags: [
    ["d", waitId],
    ["p", "ab".repeat(32)],
    ["agent", "ab".repeat(32)],
  ],
});

describe("Notify me prefs (contract U7a)", () => {
  it("notify_prefs_event: kind 30683, d = wait id, p and agent tags, v 1 content", () => {
    assert.deepEqual(
      buildMacWaitPrefsEvent({ waitId: "w1", agent: AGENT, notify: false }),
      {
        kind: 30683,
        content: '{"v":1,"notify":false}',
        tags: [
          ["d", "w1"],
          ["p", "ab".repeat(32)],
          ["agent", "ab".repeat(32)],
        ],
      },
    );
  });

  it("no event means notify on", () => {
    assert.equal(readMacWaitNotify([], OWNER, "w1"), true);
  });

  it("the newest owner event for that wait wins, on every device", () => {
    assert.equal(
      readMacWaitNotify([prefs(false, 5), prefs(true, 9)], OWNER, "w1"),
      true,
    );
    assert.equal(
      readMacWaitNotify([prefs(true, 5), prefs(false, 9)], OWNER, "w1"),
      false,
    );
  });

  it("ignores another author, another wait, and malformed content", () => {
    assert.equal(
      readMacWaitNotify([prefs(false, 9, STRANGER)], OWNER, "w1"),
      true,
    );
    assert.equal(
      readMacWaitNotify([prefs(false, 9, OWNER, "w2")], OWNER, "w1"),
      true,
    );
    const bad = { ...prefs(false, 9), content: "nope" };
    assert.equal(readMacWaitNotify([bad, prefs(false, 3)], OWNER, "w1"), false);
    const wrong = { ...prefs(false, 9), content: '{"v":2,"notify":false}' };
    assert.equal(readMacWaitNotify([wrong], OWNER, "w1"), true);
  });

  it("the publisher signs and publishes the flipped value", async () => {
    const log = { signed: [], published: [] };
    const publish = createMacWaitNotifyPublisher({
      sign: async (input) => {
        log.signed.push(input);
        return { id: "e", ...input };
      },
      publish: async (event) => {
        log.published.push(event);
      },
    });
    await publish({ waitId: "w1", agent: AGENT, notify: false });
    assert.equal(log.published.length, 1);
    assert.equal(log.signed[0].kind, 30683);
    assert.equal(JSON.parse(log.signed[0].content).notify, false);
  });
});
