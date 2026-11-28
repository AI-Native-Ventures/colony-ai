import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCancelMacWaitEvent,
  createMacWaitCanceller,
} from "./macWaitCancel.ts";

const AGENT = "AB".repeat(32);
const NOTICE = "cd".repeat(32);
const CHANNEL = "11111111-2222-4333-8444-555555555555";

describe("Cancel is an owner chat message (contract U1)", () => {
  it("cancel_publishes_owner_message: kind 9, reply to the notice, wakes the agent, names the action and the wait", () => {
    assert.deepEqual(
      buildCancelMacWaitEvent({
        channelId: CHANNEL,
        noticeEventId: NOTICE,
        agent: AGENT,
        waitId: "w1",
      }),
      {
        kind: 9,
        content: "Cancel this, please.",
        tags: [
          ["h", CHANNEL],
          ["e", NOTICE, "", "reply"],
          ["p", "ab".repeat(32)],
          ["colony_action", "cancelMacWait"],
          ["mac_wait", "w1"],
        ],
      },
    );
  });

  it("signs and publishes that one event", async () => {
    const log = { signed: [], published: [] };
    const cancel = createMacWaitCanceller({
      sign: async (input) => {
        log.signed.push(input);
        return { id: "evt", ...input };
      },
      publish: async (event) => {
        log.published.push(event);
      },
    });
    await cancel({
      channelId: CHANNEL,
      noticeEventId: NOTICE,
      agent: AGENT,
      waitId: "w1",
    });
    assert.equal(log.signed.length, 1);
    assert.equal(log.published.length, 1);
    assert.equal(log.signed[0].kind, 9);
  });

  it("a failed publish propagates, so the card can say it did not go", async () => {
    const cancel = createMacWaitCanceller({
      sign: async (input) => ({ id: "evt", ...input }),
      publish: async () => {
        throw new Error("offline");
      },
    });
    await assert.rejects(
      cancel({
        channelId: CHANNEL,
        noticeEventId: NOTICE,
        agent: AGENT,
        waitId: "w1",
      }),
      /offline/,
    );
  });
});
