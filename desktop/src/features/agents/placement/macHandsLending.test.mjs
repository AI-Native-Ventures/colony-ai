import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planLendingEntries } from "./macHandsLending.ts";

const SCOUT = "a".repeat(64);
const BUILDER = "b".repeat(64);
const base = {
  generation: 3,
  status: "asleep",
  cloudReady: true,
  cloudModel: null,
  configVersion: 1,
};

describe("planLendingEntries", () => {
  it("lists a cloud agent with the Mac its head names", () => {
    const entries = planLendingEntries(
      [{ pubkey: SCOUT.toUpperCase(), name: "Scout" }],
      () => ({
        ...base,
        home: "cloud",
        macHands: { deviceId: "dev-1", deviceName: "Lerato's MacBook Pro" },
      }),
    );
    assert.deepEqual(entries, [
      {
        agent: SCOUT,
        deviceId: "dev-1",
        deviceName: "Lerato's MacBook Pro",
        agentName: "Scout",
        generation: 3,
      },
    ]);
  });

  it("lists a cloud agent with no Mac so a turn-off is seen to land", () => {
    const entries = planLendingEntries(
      [{ pubkey: SCOUT, name: "Scout" }],
      () => ({ ...base, home: "cloud" }),
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0].deviceId, null);
  });

  it("leaves out agents that work on the Mac", () => {
    const entries = planLendingEntries(
      [{ pubkey: SCOUT, name: "Scout" }],
      () => ({ ...base, home: "mac" }),
    );
    assert.deepEqual(entries, []);
  });

  it("reads a head from an older relay as no Mac", () => {
    const entries = planLendingEntries(
      [{ pubkey: SCOUT, name: "Scout" }],
      () => ({ ...base, home: "cloud", macHands: { deviceId: 7 } }),
    );
    assert.equal(entries[0].deviceId, null);
  });

  it("sorts and de-duplicates", () => {
    const entries = planLendingEntries(
      [
        { pubkey: BUILDER, name: "Builder" },
        { pubkey: SCOUT, name: "Scout" },
        { pubkey: SCOUT.toUpperCase(), name: "Scout again" },
      ],
      () => ({ ...base, home: "cloud" }),
    );
    assert.deepEqual(
      entries.map((entry) => entry.agent),
      [SCOUT, BUILDER],
    );
  });
});
