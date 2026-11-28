import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CANCEL_ACTION,
  DONE_TITLE,
  MAC_CONNECTED,
  MAC_HANDS_TITLE,
  MAC_IS_OFF,
  NEEDS_MAC_PROMISE,
  NEEDS_MAC_TITLE,
  CANCELLED_TITLE,
  NOTIFY_ME_ACTION,
  CANCEL_FAILED_MESSAGE,
  UPDATE_NEEDED,
  cloudUntilMacBackLine,
  macBackAtLine,
  macHandsBody,
  macHandsLendingFailedMessage,
  stepInTheCloud,
  stepOnMac,
  usedItAgoLine,
} from "./placementCopy.ts";

const EM_DASH = String.fromCharCode(0x2014);

describe("cloud brain, Mac hands copy (plan, Global Constraints)", () => {
  it("is the exact copy", () => {
    assert.equal(MAC_HANDS_TITLE, "Use this Mac when it's on");
    assert.equal(
      macHandsBody("Scout", "Lerato's MacBook Pro"),
      "Scout can open your files and programs on Lerato's MacBook Pro while Colony is open on it. Only your messages can make it.",
    );
    assert.equal(MAC_CONNECTED, "Mac connected");
    assert.equal(MAC_IS_OFF, "Mac is off");
    assert.equal(usedItAgoLine("Scout", 2), "Scout used it 2 min ago");
    assert.equal(
      cloudUntilMacBackLine("Scout"),
      "Scout works on its cloud computer until your Mac is back",
    );
    assert.equal(NEEDS_MAC_TITLE, "Needs your Mac");
    assert.equal(NEEDS_MAC_PROMISE, "I'll finish this when your Mac is back.");
    assert.equal(NOTIFY_ME_ACTION, "Notify me");
    assert.equal(CANCELLED_TITLE, "Cancelled");
    assert.equal(CANCEL_ACTION, "Cancel");
    assert.equal(DONE_TITLE, "Done");
    assert.equal(macBackAtLine("19:04"), "Your Mac came back at 19:04.");
    assert.equal(stepOnMac("Lerato's MacBook Pro"), "on Lerato's MacBook Pro");
    assert.equal(stepInTheCloud(), "in the cloud");
    assert.equal(UPDATE_NEEDED, "Update needed");
  });

  it("has no em dashes", () => {
    const all = [
      MAC_HANDS_TITLE,
      macHandsBody("Scout", "Mac"),
      MAC_CONNECTED,
      MAC_IS_OFF,
      usedItAgoLine("Scout", 1),
      cloudUntilMacBackLine("Scout"),
      NEEDS_MAC_TITLE,
      NEEDS_MAC_PROMISE,
      CANCELLED_TITLE,
      CANCEL_FAILED_MESSAGE,
      macBackAtLine("19:04"),
      UPDATE_NEEDED,
      macHandsLendingFailedMessage("Scout"),
    ];
    for (const text of all) assert.equal(text.includes(EM_DASH), false, text);
  });
});
