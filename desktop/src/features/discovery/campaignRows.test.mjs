import assert from "node:assert/strict";
import test from "node:test";

const {
  buildCampaignFilterRows,
  buildCampaignProspectRows,
  buildVisibleCampaignRows,
} = await import("./campaignRows.ts");

function row(prospectId, overrides = {}) {
  const prospect = {
    party: { displayName: prospectId },
    location: null,
    vertical: "Guesthouses",
    contactName: null,
    phone: null,
    whatsappPhone: null,
    qualification: "unreviewed",
    stage: "qualified",
    fitScore: 50,
    discoveryTags: [],
    ...overrides.prospect,
  };
  return {
    eventId: `event-${prospectId}`,
    record: {
      prospectId,
      status: "active",
      prospect,
      ...overrides.record,
    },
  };
}

test("campaign row builder preserves campaign order, cap, and active-only behavior", () => {
  const first = row("first");
  const inactive = row("inactive", { record: { status: "archived" } });
  const third = row("third");
  const index = new Map([
    ["first", first],
    ["inactive", inactive],
    ["third", third],
  ]);

  assert.deepEqual(
    buildCampaignProspectRows(
      { prospectIds: ["third", "first", "inactive", "missing"], count: 3 },
      index,
    ),
    [third, first],
  );
});

test("campaign filter rows use indexed contacts and keep derived row fields", () => {
  const campaignRow = row("lead-1", {
    prospect: {
      party: { displayName: "Jacaranda Stay" },
      phone: "082 555 0000",
    },
  });
  const contact = { stage: "replied", e164: "+27825550000" };
  const rows = buildCampaignFilterRows(
    [campaignRow],
    new Map([["lead-1", contact]]),
    new Set(["lead-1"]),
    (_contact, inBatch) => (inBatch ? "in-batch" : "sent"),
  );

  assert.deepEqual(rows[0], {
    campaign: campaignRow,
    id: "lead-1",
    searchableText: "Jacaranda Stay  Guesthouses  082 555 0000",
    hasPhone: true,
    whatsappStatus: "in-batch",
    stage: "new",
    prospect: campaignRow.record.prospect,
    contact,
  });
});

test("campaign filter rows retain the no-number special case", () => {
  const campaignRow = row("lead-1");
  const contact = { stage: "not_on_whatsapp", e164: "" };
  const rows = buildCampaignFilterRows(
    [campaignRow],
    new Map([["lead-1", contact]]),
    new Set(),
    () => "sent",
  );

  assert.equal(rows[0].whatsappStatus, "no-number");
});

test("visible campaign rows apply filters and the requested sort", () => {
  const rows = [
    {
      id: "b",
      searchableText: "Beta Guesthouse",
      hasPhone: true,
      whatsappStatus: "not-contacted",
      stage: "new",
      prospect: { party: { displayName: "Beta" }, fitScore: 70 },
    },
    {
      id: "a",
      searchableText: "Alpha Guesthouse",
      hasPhone: true,
      whatsappStatus: "not-contacted",
      stage: "new",
      prospect: { party: { displayName: "Alpha" }, fitScore: 90 },
    },
  ];
  const build = (sort) =>
    buildVisibleCampaignRows({
      rows,
      outreachFilters: {
        hasPhone: true,
        whatsappStatuses: new Set(["not-contacted"]),
        stages: new Set(["new"]),
      },
      query: "guesthouse",
      filter: "all",
      sort,
      matchesFilter: () => true,
      compareFit: (left, right) => right.fitScore - left.fitScore,
    });

  assert.deepEqual(
    build("name").map(({ id }) => id),
    ["a", "b"],
  );
  assert.deepEqual(
    build("fit").map(({ id }) => id),
    ["a", "b"],
  );
  assert.deepEqual(
    buildVisibleCampaignRows({
      rows,
      outreachFilters: {
        hasPhone: true,
        whatsappStatuses: new Set(),
        stages: new Set(),
      },
      query: "absent",
      filter: "all",
      sort: "fit",
      matchesFilter: () => true,
      compareFit: () => 0,
    }),
    [],
  );
});
