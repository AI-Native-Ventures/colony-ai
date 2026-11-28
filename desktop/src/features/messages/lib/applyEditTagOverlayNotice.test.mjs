import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyEditTagOverlay } from "./applyEditTagOverlay.mjs";

const original = [
  ["h", "channel-1"],
  ["colony_notice", "needsMac"],
  ["mac_wait", "w1"],
];

describe("colony_notice edits (needs_mac_card_then_done)", () => {
  it("an edit that carries a notice replaces the original's notice, so Needs your Mac turns Done", () => {
    const tags = applyEditTagOverlay(original, [
      ["colony_notice", "needsMacDone"],
    ]);
    assert.deepEqual(
      tags.filter((tag) => tag[0] === "colony_notice"),
      [["colony_notice", "needsMacDone"]],
    );
    // The wait id and the channel stay the original's.
    assert.deepEqual(
      tags.filter((tag) => tag[0] === "mac_wait"),
      [["mac_wait", "w1"]],
    );
    assert.deepEqual(
      tags.filter((tag) => tag[0] === "h"),
      [["h", "channel-1"]],
    );
  });

  it("an edit can move a waiting card to Cancelled", () => {
    const tags = applyEditTagOverlay(original, [
      ["colony_notice", "needsMacCancelled"],
    ]);
    assert.deepEqual(
      tags.filter((tag) => tag[0] === "colony_notice"),
      [["colony_notice", "needsMacCancelled"]],
    );
  });

  it("an edit with no notice leaves the original's notice alone", () => {
    const tags = applyEditTagOverlay(original, [
      ["emoji", "x", "https://e/x.png"],
    ]);
    assert.deepEqual(
      tags.filter((tag) => tag[0] === "colony_notice"),
      [["colony_notice", "needsMac"]],
    );
  });

  it("an edit can never add a notice to a message that had none", () => {
    // The relay only lets the author edit; a notice still needs the original
    // to have been one, so a plain reply cannot be turned into a card.
    const tags = applyEditTagOverlay(
      [["h", "channel-1"]],
      [["colony_notice", "needsMacDone"]],
    );
    assert.equal(
      tags.some((tag) => tag[0] === "colony_notice"),
      false,
    );
  });

  it("only the Mac notice values are taken from an edit", () => {
    const tags = applyEditTagOverlay(original, [
      ["colony_notice", "somethingElse"],
    ]);
    assert.deepEqual(
      tags.filter((tag) => tag[0] === "colony_notice"),
      [["colony_notice", "needsMac"]],
    );
  });
});
