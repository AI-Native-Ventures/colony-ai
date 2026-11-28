import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { reduceMacHandsCalls } from "./macHandsCalls.ts";

const SCOUT = "A".repeat(64);
const scout = SCOUT.toLowerCase();

describe("reduceMacHandsCalls", () => {
  it("shows an agent while a call runs and hides it when the call ends", () => {
    let state = [];
    state = reduceMacHandsCalls(state, {
      type: "started",
      agent: SCOUT,
      summary: "Looking in Downloads",
    });
    assert.deepEqual(state, [
      { agent: scout, summary: "Looking in Downloads", running: 1 },
    ]);
    state = reduceMacHandsCalls(state, { type: "ended", agent: SCOUT });
    assert.deepEqual(state, []);
  });

  it("keeps the banner until the last queued call ends", () => {
    let state = [];
    state = reduceMacHandsCalls(state, {
      type: "started",
      agent: scout,
      summary: "Reading plan.pdf",
    });
    state = reduceMacHandsCalls(state, {
      type: "started",
      agent: scout,
      summary: "Editing notes.txt",
    });
    assert.equal(state[0].running, 2);
    assert.equal(state[0].summary, "Editing notes.txt");
    state = reduceMacHandsCalls(state, { type: "ended", agent: scout });
    assert.equal(state.length, 1);
    state = reduceMacHandsCalls(state, { type: "ended", agent: scout });
    assert.equal(state.length, 0);
  });

  it("ignores an end it never saw start and a blank agent", () => {
    assert.deepEqual(
      reduceMacHandsCalls([], { type: "ended", agent: scout }),
      [],
    );
    assert.deepEqual(
      reduceMacHandsCalls([], { type: "started", agent: " ", summary: "x" }),
      [],
    );
  });

  it("tracks agents side by side in the order they started", () => {
    const other = "b".repeat(64);
    let state = [];
    state = reduceMacHandsCalls(state, {
      type: "started",
      agent: scout,
      summary: "a",
    });
    state = reduceMacHandsCalls(state, {
      type: "started",
      agent: other,
      summary: "b",
    });
    assert.deepEqual(
      state.map((item) => item.agent),
      [scout, other],
    );
    state = reduceMacHandsCalls(state, { type: "ended", agent: scout });
    assert.deepEqual(
      state.map((item) => item.agent),
      [other],
    );
  });
});
