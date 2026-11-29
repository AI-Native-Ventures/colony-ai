import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  flipHome,
  lastMacUseMinutes,
  macHandsRowState,
} from "./macHandsModel.ts";
import { PlacementRefusal } from "./publishPlacement.ts";

const AGENT = "a".repeat(64);
const DEVICE = {
  deviceId: "11111111-2222-4333-8444-555555555555",
  deviceName: "Lerato's MacBook Pro",
};

function harness(overrides = {}) {
  const calls = [];
  let generation = overrides.generation ?? 4;
  const input = {
    agent: AGENT,
    to: "cloud",
    generation,
    currentMacHands: null,
    fromThisMac: true,
    runtimeId: "buzz-agent",
    device: DEVICE,
    publish: async (agent, op, expectedGeneration, home, model, macHands) => {
      calls.push({ agent, op, expectedGeneration, home, model, macHands });
      // setHome bumps the generation; setMacHands does not.
      if (op === "setHome") generation += 1;
      if (overrides.failOp === op) throw overrides.failWith;
    },
    readPlacement: () => ({
      generation,
      status: overrides.statusAfterHome ?? "asleep",
    }),
    ...overrides.input,
  };
  return { calls, input, getGeneration: () => generation };
}

describe("flip from this Mac", () => {
  it("flip_from_this_mac_turns_lending_on: setHome, then setMacHands for this device on the new generation", async () => {
    const { calls, input } = harness();
    const result = await flipHome(input);
    assert.deepEqual(
      calls.map((call) => [call.op, call.expectedGeneration]),
      [
        ["setHome", 4],
        ["setMacHands", 5],
      ],
    );
    assert.equal(calls[0].home, "cloud");
    assert.deepEqual(calls[1].macHands, DEVICE);
    assert.equal(result.lending, "on");
  });

  it("does not lend when the relay kept the agent on the Mac (not cloud ready)", async () => {
    const { calls, input } = harness({ statusAfterHome: "notCloudReady" });
    const result = await flipHome(input);
    assert.deepEqual(
      calls.map((call) => call.op),
      ["setHome"],
    );
    assert.equal(result.lending, "skipped");
  });

  it("does not lend for an agent that is moved from another device", async () => {
    const { calls, input } = harness({ input: { fromThisMac: false } });
    await flipHome(input);
    assert.deepEqual(
      calls.map((call) => call.op),
      ["setHome"],
    );
  });

  it("does not lend when this device has no Mac identity", async () => {
    const { calls, input } = harness({ input: { device: null } });
    const result = await flipHome(input);
    assert.deepEqual(
      calls.map((call) => call.op),
      ["setHome"],
    );
    assert.equal(result.lending, "skipped");
  });

  it("plan_agents_in_the_cloud_get_lending: a Claude Code or Codex agent moved from this Mac lends it too", async () => {
    for (const runtimeId of ["claude", "codex"]) {
      const { calls, input } = harness({ input: { runtimeId } });
      const result = await flipHome(input);
      assert.deepEqual(
        calls.map((call) => call.op),
        ["setHome", "setMacHands"],
        runtimeId,
      );
      assert.equal(result.lending, "on", runtimeId);
    }
  });

  it("the move stands when lending fails: the failure is reported, not thrown", async () => {
    const failure = new PlacementRefusal("other", "boom");
    const { calls, input } = harness({
      failOp: "setMacHands",
      failWith: failure,
    });
    const result = await flipHome(input);
    assert.equal(calls.length, 2);
    assert.equal(result.lending, "failed");
    assert.equal(result.error, failure);
  });

  it("old_relay_shows_update_needed: an old relay refusing setMacHands is reported as update needed", async () => {
    const { input } = harness({
      failOp: "setMacHands",
      failWith: new PlacementRefusal("update_needed", "unknown variant"),
    });
    const result = await flipHome(input);
    assert.equal(result.lending, "update_needed");
  });

  it("a refused setHome stops everything", async () => {
    const refusal = new PlacementRefusal("cloud_limit", "cap", 2);
    const { calls, input } = harness({ failOp: "setHome", failWith: refusal });
    await assert.rejects(flipHome(input), refusal);
    assert.equal(calls.length, 1);
  });

  it("moving back to the Mac turns lending off first, so the heartbeat stops", async () => {
    const { calls, input } = harness({
      input: { to: "mac", currentMacHands: DEVICE, fromThisMac: false },
    });
    await flipHome(input);
    assert.deepEqual(
      calls.map((call) => [call.op, call.macHands ?? null]),
      [
        ["setMacHands", null],
        ["setHome", null],
      ],
    );
  });

  it("moving back to the Mac with lending already off sends only setHome", async () => {
    const { calls, input } = harness({ input: { to: "mac" } });
    await flipHome(input);
    assert.deepEqual(
      calls.map((call) => call.op),
      ["setHome"],
    );
  });
});

describe("the Where Scout works row", () => {
  const base = {
    home: "cloud",
    runtimeId: "buzz-agent",
    macHands: DEVICE,
    macOnline: true,
    relayRefusedMacHands: false,
    thisDevice: DEVICE,
  };

  it("plan_agents_in_the_cloud_show_the_row: shown for Claude Code and Codex agents in the cloud, not on the Mac", () => {
    assert.equal(
      macHandsRowState({ ...base, runtimeId: "claude" }).visible,
      true,
    );
    assert.equal(
      macHandsRowState({ ...base, runtimeId: "codex" }).visible,
      true,
    );
    assert.equal(macHandsRowState({ ...base, home: "mac" }).visible, false);
    assert.equal(macHandsRowState(base).visible, true);
    assert.equal(macHandsRowState({ ...base, runtimeId: null }).visible, true);
  });

  it("names the lending Mac and reads connected or off from the heartbeat", () => {
    const on = macHandsRowState(base);
    assert.equal(on.enabled, true);
    assert.equal(on.on, true);
    assert.equal(on.macName, "Lerato's MacBook Pro");
    assert.equal(on.connection, "connected");
    assert.equal(
      macHandsRowState({ ...base, macOnline: false }).connection,
      "off",
    );
  });

  it("off means no connection line; the name falls back to this Mac's", () => {
    const off = macHandsRowState({ ...base, macHands: null });
    assert.equal(off.on, false);
    assert.equal(off.connection, null);
    assert.equal(off.macName, "Lerato's MacBook Pro");
    assert.equal(
      macHandsRowState({ ...base, macHands: null, thisDevice: null }).macName,
      "your Mac",
    );
  });

  it("old_relay_shows_update_needed: a relay that refused the op disables the row", () => {
    const state = macHandsRowState({ ...base, relayRefusedMacHands: true });
    assert.equal(state.visible, true);
    assert.equal(state.enabled, false);
    assert.equal(state.updateNeeded, true);
  });

  it("with no Mac identity on this device the toggle cannot be turned on", () => {
    const state = macHandsRowState({
      ...base,
      macHands: null,
      thisDevice: null,
    });
    assert.equal(state.enabled, false);
    assert.equal(state.updateNeeded, false);
  });

  it("another Mac's lending can be turned off here but is named, not renamed", () => {
    const other = {
      deviceId: "99999999-2222-4333-8444-555555555555",
      deviceName: "Studio",
    };
    const state = macHandsRowState({ ...base, macHands: other });
    assert.equal(state.macName, "Studio");
    assert.equal(state.enabled, true);
  });
});

describe("Scout used it N min ago", () => {
  const NOW = Date.parse("2026-11-28T19:00:00Z");
  const tool = (name, completedAt) => ({
    type: "tool",
    toolName: name,
    title: name,
    buzzToolName: null,
    startedAt: completedAt,
    completedAt,
    timestamp: completedAt,
  });

  it("is the newest mac__ tool call, in whole minutes", () => {
    const items = [
      tool("mac__shell", "2026-11-28T18:50:00Z"),
      tool("shell", "2026-11-28T18:59:00Z"),
      tool("mac__read_file", "2026-11-28T18:58:00Z"),
    ];
    assert.equal(lastMacUseMinutes(items, NOW), 2);
  });

  it("is null when nothing used the Mac", () => {
    assert.equal(
      lastMacUseMinutes([tool("shell", "2026-11-28T18:59:00Z")], NOW),
      null,
    );
    assert.equal(lastMacUseMinutes([], NOW), null);
  });

  it("never reads below zero when clocks disagree", () => {
    assert.equal(
      lastMacUseMinutes([tool("mac__shell", "2026-11-28T19:05:00Z")], NOW),
      0,
    );
  });
});
