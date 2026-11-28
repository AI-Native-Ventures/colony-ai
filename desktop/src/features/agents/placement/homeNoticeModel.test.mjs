import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  freeAiBusyShowing,
  homeNoticeKind,
  macWaitNotice,
} from "./homeNoticeModel.ts";
import { homeNoticeContent } from "./homeNoticeContent.ts";

const NOW = 1_800_000_000;
const placement = (home, status = null) => ({
  home,
  generation: 2,
  status,
  cloudReady: true,
  cloudModel: null,
  configVersion: 1,
});
const base = {
  placement: placement("mac"),
  cloudAvailable: true,
  owned: true,
  online: false,
  hasLocalRecord: false,
  localStartFailed: false,
  oldestUnansweredAt: NOW - 61,
  nowSeconds: NOW,
};
const kind = (overrides = {}) => homeNoticeKind({ ...base, ...overrides });

describe("home notice card", () => {
  it("mac_off_card: offline Mac, a message unanswered past the stalled window, no local copy", () => {
    assert.equal(kind(), "macOff");
  });

  it("mac_off_card: not before the stalled window", () => {
    assert.equal(kind({ oldestUnansweredAt: NOW - 59 }), null);
    assert.equal(kind({ oldestUnansweredAt: NOW - 60 }), "macOff");
  });

  it("mac_off_card: nothing unanswered, no card", () => {
    assert.equal(kind({ oldestUnansweredAt: null }), null);
  });

  it("mac_off_card: an agent that is online needs no rescue", () => {
    assert.equal(kind({ online: true }), null);
  });

  it("mac_off_card: only when cloud agents are available and the person owns the agent", () => {
    assert.equal(kind({ cloudAvailable: false }), null);
    assert.equal(kind({ owned: false }), null);
  });

  it("mac_off_card: this device owns a copy that is starting, so wait for it", () => {
    assert.equal(kind({ hasLocalRecord: true }), null);
  });

  it("mac_off_card: this device owns a copy whose start failed, so offer the cloud", () => {
    assert.equal(
      kind({ hasLocalRecord: true, localStartFailed: true }),
      "macOff",
    );
  });

  it("out of credit and start failure follow the relay's status, in the cloud only", () => {
    assert.equal(
      kind({ placement: placement("cloud", "outOfCredit") }),
      "outOfCredit",
    );
    assert.equal(
      kind({ placement: placement("cloud", "failed") }),
      "startFailure",
    );
    assert.equal(kind({ placement: placement("cloud", "asleep") }), null);
    assert.equal(kind({ placement: placement("cloud", "working") }), null);
    // A Mac placed agent never shows a cloud failure.
    assert.equal(
      kind({ placement: placement("mac", "failed"), oldestUnansweredAt: null }),
      null,
    );
  });

  it("a cloud agent never shows the Mac off card", () => {
    assert.equal(kind({ placement: placement("cloud", "asleep") }), null);
  });
});

const AGENT = "aa".repeat(32);
const msg = (id, createdAt, pubkey, tags = []) => ({
  id,
  createdAt,
  pubkey,
  tags,
});
const busyTags = [["colony_notice", "freeAiBusy"]];

describe("free AI busy card", () => {
  it("a cloud agent whose latest message is the freeAiBusy notice shows the card", () => {
    assert.equal(
      kind({
        placement: placement("cloud", "asleep"),
        freeAiBusy: true,
      }),
      "freeAiBusy",
    );
  });

  it("start failure and out of credit still win over free AI busy", () => {
    assert.equal(
      kind({ placement: placement("cloud", "failed"), freeAiBusy: true }),
      "startFailure",
    );
    assert.equal(
      kind({ placement: placement("cloud", "outOfCredit"), freeAiBusy: true }),
      "outOfCredit",
    );
  });

  it("never on the Mac, and not unless the notice is showing", () => {
    assert.equal(
      kind({
        placement: placement("mac"),
        freeAiBusy: true,
        oldestUnansweredAt: null,
      }),
      null,
    );
    assert.equal(kind({ placement: placement("cloud", "asleep") }), null);
  });

  it("shows only while the agent's newest message is the tagged notice", () => {
    const messages = [
      msg("1", 10, "bb".repeat(32)),
      msg("2", 20, AGENT, busyTags),
    ];
    assert.equal(freeAiBusyShowing(messages, AGENT), true);
    // The agent answered afterwards: the card goes away.
    assert.equal(
      freeAiBusyShowing([...messages, msg("3", 30, AGENT)], AGENT),
      false,
    );
    // Another sender's tagged message is not this agent's notice.
    assert.equal(
      freeAiBusyShowing([msg("4", 40, "bb".repeat(32), busyTags)], AGENT),
      false,
    );
    // Other notice kinds and untagged messages do not count.
    assert.equal(
      freeAiBusyShowing(
        [msg("5", 50, AGENT, [["colony_notice", "outOfCredit"]])],
        AGENT,
      ),
      false,
    );
    assert.equal(freeAiBusyShowing([], AGENT), false);
  });

  it("the card says Free AI is busy right now. with Top up and Move to This Mac", () => {
    const calls = [];
    const content = homeNoticeContent("freeAiBusy", "Scout", {
      moveToCloud: () => calls.push("cloud"),
      moveToMac: () => calls.push("mac"),
      retry: () => calls.push("retry"),
      topUp: () => calls.push("topUp"),
    });
    assert.equal(content.message, "Free AI is busy right now.");
    assert.deepEqual(
      content.actions.map((action) => action.label),
      ["Top up", "Move to This Mac"],
    );
    for (const action of content.actions) action.onClick();
    assert.deepEqual(calls, ["topUp", "mac"]);
  });

  it("the other cards keep their words", () => {
    const handlers = {
      moveToCloud: () => {},
      moveToMac: () => {},
      retry: () => {},
      topUp: () => {},
    };
    assert.equal(
      homeNoticeContent("outOfCredit", "Scout", handlers).message,
      "Out of AI credit.",
    );
    assert.equal(
      homeNoticeContent("startFailure", "Scout", handlers).message,
      "Scout could not start in the cloud.",
    );
  });
});

describe("Needs your Mac card, then Done", () => {
  const AGENT = "c".repeat(64);
  const OWNER = "d".repeat(64);
  const msg = (id, createdAt, pubkey, tags = [], body = "") => ({
    id,
    createdAt,
    pubkey,
    tags,
    body,
  });
  const needs = (id = "e1", waitId = "w1", createdAt = NOW - 100) =>
    msg(
      id,
      createdAt,
      AGENT,
      [
        ["colony_notice", "needsMac"],
        ["mac_wait", waitId],
      ],
      "Acme proposal v3.docx, as a PDF.",
    );
  const done = (id = "e1", waitId = "w1", createdAt = NOW - 100) =>
    msg(
      id,
      createdAt,
      AGENT,
      [
        ["colony_notice", "needsMacDone"],
        ["mac_wait", waitId],
      ],
      "Your Mac came back at 19:04. Scout sent the proposal.",
    );

  it("needs_mac_card_then_done: the notice message is the card, and the edit turns it Done", () => {
    const waiting = macWaitNotice([needs()], AGENT);
    assert.equal(waiting?.state, "needsMac");
    assert.equal(waiting?.waitId, "w1");
    assert.equal(waiting?.need, "Acme proposal v3.docx, as a PDF.");

    const finished = macWaitNotice([done()], AGENT);
    assert.equal(finished?.state, "needsMacDone");
    assert.equal(finished?.eventId, "e1");
    assert.equal(
      finished?.text,
      "Your Mac came back at 19:04. Scout sent the proposal.",
    );
  });

  it("the card kinds map from the notice, ahead of the Free AI card", () => {
    const cloudBase = { ...base, placement: placement("cloud", "asleep") };
    assert.equal(
      homeNoticeKind({
        ...cloudBase,
        macWait: macWaitNotice([needs()], AGENT),
      }),
      "needsMac",
    );
    assert.equal(
      homeNoticeKind({ ...cloudBase, macWait: macWaitNotice([done()], AGENT) }),
      "needsMacDone",
    );
    assert.equal(
      homeNoticeKind({
        ...cloudBase,
        placement: placement("cloud", "outOfCredit"),
        macWait: macWaitNotice([needs()], AGENT),
      }),
      "outOfCredit",
    );
    // An agent on the Mac has no cloud card, whatever an old message says.
    assert.equal(
      homeNoticeKind({
        ...base,
        macWait: macWaitNotice([needs()], AGENT),
        oldestUnansweredAt: null,
      }),
      null,
    );
  });

  it("only the agent's own newest notice counts; a stranger's tagged message is ignored", () => {
    const forged = msg("f1", NOW - 1, OWNER, [
      ["colony_notice", "needsMac"],
      ["mac_wait", "w9"],
    ]);
    assert.equal(macWaitNotice([forged], AGENT), null);
    const older = needs("e1", "w1", NOW - 500);
    const newer = done("e2", "w2", NOW - 50);
    assert.equal(macWaitNotice([newer, older], AGENT)?.waitId, "w2");
  });

  it("a notice without a wait id is still shown (the card must not hide a real wait)", () => {
    const bare = msg(
      "e3",
      NOW - 5,
      AGENT,
      [["colony_notice", "needsMac"]],
      "A file.",
    );
    assert.equal(macWaitNotice([bare], AGENT)?.waitId, null);
  });

  it("the card's words and actions: Needs your Mac with Notify me and Cancel, Done and Cancelled with none", () => {
    const calls = [];
    const handlers = {
      moveToCloud: () => {},
      moveToMac: () => {},
      retry: () => {},
      topUp: () => {},
      cancelWait: () => calls.push("cancel"),
      notifyMe: () => calls.push("notify"),
    };
    const waiting = homeNoticeContent("needsMac", "Scout", handlers, {
      text: "Acme proposal v3.docx, as a PDF.",
      cancelling: false,
      canCancel: true,
      notifyOn: true,
    });
    assert.equal(waiting.title, "Needs your Mac");
    assert.equal(
      waiting.message,
      "Acme proposal v3.docx, as a PDF. I'll finish this when your Mac is back.",
    );
    assert.deepEqual(
      waiting.actions.map((a) => [a.label, a.pressed ?? null]),
      [
        ["Notify me", true],
        ["Cancel", null],
      ],
    );
    waiting.actions[0].onClick();
    waiting.actions[1].onClick();
    assert.deepEqual(calls, ["notify", "cancel"]);
    const off = homeNoticeContent("needsMac", "Scout", handlers, {
      text: "x",
      canCancel: true,
      notifyOn: false,
    });
    assert.equal(off.actions[0].pressed, false);

    // A notice with no wait id can neither be cancelled nor have prefs.
    const noId = homeNoticeContent("needsMac", "Scout", handlers, {
      text: "A file.",
      cancelling: false,
      canCancel: false,
      notifyOn: true,
    });
    assert.deepEqual(noId.actions, []);

    const finished = homeNoticeContent("needsMacDone", "Scout", handlers, {
      text: "Your Mac came back at 19:04. Scout sent the proposal.",
    });
    assert.equal(finished.title, "Done");
    assert.equal(
      finished.message,
      "Your Mac came back at 19:04. Scout sent the proposal.",
    );
    assert.deepEqual(finished.actions, []);

    const cancelled = homeNoticeContent(
      "needsMacCancelled",
      "Scout",
      handlers,
      {
        text: "Acme proposal v3.docx, as a PDF.",
      },
    );
    assert.equal(cancelled.title, "Cancelled");
    assert.equal(cancelled.message, "Acme proposal v3.docx, as a PDF.");
    assert.deepEqual(cancelled.actions, []);
  });

  it("a cancelled notice is a card of its own kind, and an edit can move a waiting card to it", () => {
    const cancelled = macWaitNotice(
      [
        msg(
          "e1",
          NOW - 100,
          AGENT,
          [
            ["colony_notice", "needsMacCancelled"],
            ["mac_wait", "w1"],
          ],
          "Acme proposal.",
        ),
      ],
      AGENT,
    );
    assert.equal(cancelled?.state, "needsMacCancelled");
    assert.equal(
      homeNoticeKind({
        ...base,
        placement: placement("cloud", "asleep"),
        macWait: cancelled,
      }),
      "needsMacCancelled",
    );
  });

  it("the promise is not said twice when the notice already carries it", () => {
    const content = homeNoticeContent(
      "needsMac",
      "Scout",
      {
        moveToCloud() {},
        moveToMac() {},
        retry() {},
        topUp() {},
        cancelWait() {},
      },
      {
        text: "A file. I'll finish this when your Mac is back.",
        cancelling: false,
        canCancel: true,
      },
    );
    assert.equal(
      content.message,
      "A file. I'll finish this when your Mac is back.",
    );
  });
});
