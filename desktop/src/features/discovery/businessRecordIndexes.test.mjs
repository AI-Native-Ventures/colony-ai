import assert from "node:assert/strict";
import test from "node:test";

const { buildBusinessProspectIndex, businessProspectIndex } = await import(
  "./businessRecordIndexes.ts"
);

function row(prospectId, eventId) {
  return { eventId, record: { prospectId } };
}

test("prospect index preserves first-match lookup behavior", () => {
  const first = row("lead-1", "first");
  const later = row("lead-1", "later");
  const other = row("lead-2", "other");
  const index = buildBusinessProspectIndex([first, later, other]);

  assert.equal(index.size, 2);
  assert.equal(index.get("lead-1"), first);
  assert.equal(index.get("lead-2"), other);
  assert.equal(index.get("missing"), undefined);
});

test("records index is reused until the records object changes", () => {
  const first = { prospects: [row("lead-1", "first")] };
  const second = { prospects: [row("lead-1", "second")] };

  assert.equal(businessProspectIndex(first), businessProspectIndex(first));
  assert.notEqual(businessProspectIndex(first), businessProspectIndex(second));
  assert.equal(businessProspectIndex(second).get("lead-1").eventId, "second");
});
