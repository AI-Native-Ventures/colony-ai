import assert from "node:assert/strict";
import test from "node:test";

const { groupPipelineProspects } = await import("./pipelineRows.ts");

function row(prospectId, status, qualification, stage, value = 0) {
  return {
    eventId: `event-${prospectId}`,
    record: {
      prospectId,
      status,
      prospect: {
        qualification,
        stage,
        potentialMonthlyValueMinor: value,
      },
    },
  };
}

test("pipeline grouping computes the same qualified cards and summaries in one pass", () => {
  const won = row("won", "active", "qualified", "won", 500);
  const open = row("open", "active", "qualified", "proposal", 300);
  const lost = row("lost", "active", "qualified", "lost", 100);
  const unqualified = row("new", "active", "unreviewed", "qualified", 900);
  const archived = row("archived", "archived", "qualified", "proposal", 800);
  const result = groupPipelineProspects([
    won,
    open,
    lost,
    unqualified,
    archived,
  ]);

  assert.deepEqual(result.prospects, [won, open, lost]);
  assert.deepEqual(result.openProspects, [open]);
  assert.equal(result.newClientsCount, 1);
  assert.equal(result.potentialValueMinor, 300);
  assert.deepEqual(result.byStage.get("won"), [won]);
  assert.deepEqual(result.byStage.get("proposal"), [open]);
});
