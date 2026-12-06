import assert from "node:assert/strict";
import test from "node:test";

const {
  BUSINESS_RECORD_PAGE_SIZE,
  BUSINESS_RECORD_RETRY_DELAYS_MS,
  MAX_BUSINESS_RECORD_PAGES,
  loadBusinessRecordDeltas,
  loadBusinessRecords,
} = await import("./businessRecordRelay.ts");
const {
  BUSINESS_RECORD_DELTA_OVERLAP_SECONDS,
  assertCompleteDeltaPage,
  buildBusinessRecordDeltaFilters,
  isBusinessRecordsSyncState,
  mergeBusinessRecordEvents,
  mergeBusinessRecords,
} = await import("./businessRecordSync.ts");
const {
  REFERENCE_RELAY_OWNED_BUSINESS_HEAD_KINDS,
  referenceRelayBusinessHeadEvent,
  referenceRelayHeadEvent,
} = await import("../../testing/referenceRelayHeadTimestamp.ts");
const {
  restoreReferenceBusinessRecordEvents,
  serializeReferenceBusinessRecordEvents,
  upsertReferenceBusinessHead,
} = await import("../../testing/referenceBusinessRecordStore.ts");
const {
  businessDTag,
  KIND_DISCOVERY_CAMPAIGN_HEAD,
  KIND_OUTREACH_LIST_HEAD,
  KIND_PROPOSAL_ACCEPTANCE,
  KIND_PROPOSAL_CONVERSION_RECEIPT,
  KIND_PROPOSAL_HEAD,
  KIND_PROPOSAL_VERSION,
  KIND_PROSPECT_HEAD,
  KIND_QUALIFY_OBSERVATION_HEAD,
  KIND_SERVICE_HEAD,
} = await import("./businessRecordContract.ts");

const CHANNEL = "sales-channel";
const COMMUNITY = "tenant-community";
const SELF = "a".repeat(64);
const PAGED_KINDS = [
  KIND_SERVICE_HEAD,
  KIND_PROSPECT_HEAD,
  KIND_PROPOSAL_HEAD,
  KIND_PROPOSAL_VERSION,
  KIND_PROPOSAL_ACCEPTANCE,
  KIND_PROPOSAL_CONVERSION_RECEIPT,
  KIND_OUTREACH_LIST_HEAD,
  KIND_DISCOVERY_CAMPAIGN_HEAD,
  KIND_QUALIFY_OBSERVATION_HEAD,
];

function eventId(index) {
  return index.toString(16).padStart(64, "0");
}

function prospectId(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function prospectEvent(index, options = {}) {
  const id = options.prospectId ?? prospectId(index);
  const displayName = options.displayName ?? `Prospect ${index}`;
  return {
    id: options.eventId ?? eventId(index),
    pubkey: SELF,
    kind: KIND_PROSPECT_HEAD,
    created_at: options.createdAt ?? 10_000 - index,
    tags: [
      ["h", CHANNEL],
      ["d", businessDTag(COMMUNITY, "prospect", id)],
    ],
    content: JSON.stringify({
      schemaVersion: 1,
      prospectId: id,
      status: "active",
      prospect: {
        prospectId: id,
        party: {
          partyId: id,
          partyType: "organization",
          displayName,
          externalIds: [],
        },
        industry: "Hospitality",
        vertical: "Guesthouses",
        website: null,
        contactName: null,
        location: null,
        email: null,
        phone: null,
        evidence: [],
        lastVerifiedAt: null,
        qualification: "unreviewed",
        saved: false,
        stage: "qualified",
        lostReason: null,
      },
      activities: [],
      sourceActionEventId: "b".repeat(64),
    }),
    sig: "c".repeat(128),
  };
}

function sameSecondProspectHeads(createdAt) {
  return {
    lowerId: prospectEvent(0, {
      eventId: eventId(10),
      createdAt,
      displayName: "Lower-id head",
    }),
    higherId: prospectEvent(0, {
      eventId: eventId(20),
      createdAt,
      displayName: "Higher-id head",
    }),
  };
}

function outreachListEvent(id, createdAt, outreachStatus) {
  const listId = "123e4567-e89b-12d3-a456-426614174001";
  return {
    id,
    pubkey: SELF,
    kind: KIND_OUTREACH_LIST_HEAD,
    created_at: createdAt,
    tags: [
      ["h", CHANNEL],
      ["d", businessDTag(COMMUNITY, "outreach_list", listId)],
    ],
    content: JSON.stringify({
      schemaVersion: 1,
      listId,
      name: "Campaign follow up",
      note: null,
      status: "active",
      source: { kind: "manual", campaignId: null },
      defaultTemplate: null,
      members: [],
      ...(outreachStatus
        ? {
            outreach: {
              status: outreachStatus,
              setBy: SELF,
              setByAgent: false,
              setAt: createdAt,
            },
          }
        : {}),
      createdBy: SELF,
      createdByAgent: false,
      createdAt,
      updatedBy: SELF,
      updatedAt: createdAt,
      sourceActionEventId: eventId(42),
    }),
    sig: "c".repeat(128),
  };
}

function opaqueEvent(kind, index, createdAt = 10_000 - index) {
  return {
    id: eventId(kind * 100_000 + index),
    pubkey: SELF,
    kind,
    created_at: createdAt,
    tags: [
      ["h", CHANNEL],
      ["d", `business:${COMMUNITY}:opaque:${kind}:${index}`],
    ],
    content: "{}",
    sig: "c".repeat(128),
  };
}

function relayPage(events, filter) {
  return events
    .filter(
      (event) => filter.until === undefined || event.created_at <= filter.until,
    )
    .slice()
    .sort(
      (left, right) =>
        right.created_at - left.created_at || left.id.localeCompare(right.id),
    )
    .slice(0, filter.limit)
    .sort(
      (left, right) =>
        left.created_at - right.created_at || left.id.localeCompare(right.id),
    );
}

function loader(recordsByKind, options = {}) {
  const calls = [];
  const admissions = [];
  const attempts = new Map();
  const fetchPage = async (filter) => {
    calls.push(filter);
    const kind = filter.kinds[0];
    const attempt = (attempts.get(kind) ?? 0) + 1;
    attempts.set(kind, attempt);
    const error = options.errorFor?.(kind, attempt);
    if (error) throw error;
    return relayPage(recordsByKind.get(kind) ?? [], filter);
  };
  return {
    calls,
    admissions,
    attempts,
    dependencies: {
      fetchEvents: async (filter) => {
        admissions.push([filter]);
        return fetchPage(filter);
      },
      fetchEventsForFilters: async (filters) => {
        admissions.push([...filters]);
        const pages = await Promise.all(filters.map(fetchPage));
        return pages.flat();
      },
      getChannelMembers: async () => [{ pubkey: SELF, role: "owner" }],
      getRelaySelf: async () => SELF,
      sleep: options.sleep ?? (async () => {}),
    },
  };
}

async function load(recordsByKind, options) {
  const fake = loader(recordsByKind, options);
  const result = await loadBusinessRecords(
    CHANNEL,
    COMMUNITY,
    SELF,
    fake.dependencies,
  );
  return { ...fake, result };
}

test("loadBusinessRecords returns every one of 1,300 prospect heads", async () => {
  const prospects = Array.from({ length: 1_300 }, (_, index) =>
    prospectEvent(index),
  );
  const { calls, result } = await load(
    new Map([[KIND_PROSPECT_HEAD, prospects]]),
  );

  assert.equal(result.prospects.length, 1_300);
  assert.equal(new Set(result.prospects.map((row) => row.eventId)).size, 1_300);
  assert.equal(result.truncated.prospects, undefined);
  const prospectCalls = calls.filter(
    (filter) => filter.kinds[0] === KIND_PROSPECT_HEAD,
  );
  assert.equal(prospectCalls.length, 3);
  assert.equal(prospectCalls[0].limit, BUSINESS_RECORD_PAGE_SIZE);
  assert.equal(prospectCalls[0].until, undefined);
  assert.equal(prospectCalls[1].until, prospects[499].created_at);
});

test("2,001 prospect heads use two first-page batches and four continuations", async () => {
  const prospects = Array.from({ length: 2_001 }, (_, index) =>
    prospectEvent(index),
  );
  const { admissions, result } = await load(
    new Map([[KIND_PROSPECT_HEAD, prospects]]),
  );

  assert.equal(result.prospects.length, 2_001);
  assert.equal(result.truncated.prospects, undefined);
  assert.deepEqual(
    admissions.map((filters) => filters.length),
    [6, 3, 1, 1, 1, 1],
  );
  assert.deepEqual(
    admissions
      .slice(0, 2)
      .map((filters) => filters.map((filter) => filter.kinds[0])),
    [
      [
        KIND_SERVICE_HEAD,
        KIND_PROSPECT_HEAD,
        KIND_PROPOSAL_HEAD,
        KIND_PROPOSAL_VERSION,
        KIND_PROPOSAL_ACCEPTANCE,
        KIND_PROPOSAL_CONVERSION_RECEIPT,
      ],
      [
        KIND_OUTREACH_LIST_HEAD,
        KIND_DISCOVERY_CAMPAIGN_HEAD,
        KIND_QUALIFY_OBSERVATION_HEAD,
      ],
    ],
  );
  for (const filter of admissions.flat()) {
    assert.equal(filter.limit, BUSINESS_RECORD_PAGE_SIZE);
    assert.equal(filter.kinds.length, 1);
    assert.deepEqual(filter["#h"], [CHANNEL]);
  }
  for (const filter of admissions[1]) {
    assert.deepEqual(filter.authors, [SELF]);
  }
  for (const [filter] of admissions.slice(2)) {
    assert.equal(filter.kinds[0], KIND_PROSPECT_HEAD);
    assert.equal(typeof filter.until, "number");
  }
});

test("inclusive page edges retain same-second heads exactly once", async () => {
  const prospects = Array.from({ length: 502 }, (_, index) =>
    prospectEvent(index, {
      createdAt: index >= 497 ? 4_500 : 5_000 - index,
    }),
  );
  const { calls, result } = await load(
    new Map([[KIND_PROSPECT_HEAD, prospects]]),
  );

  assert.equal(result.prospects.length, 502);
  assert.equal(new Set(result.prospects.map((row) => row.eventId)).size, 502);
  assert.equal(
    calls.filter((filter) => filter.kinds[0] === KIND_PROSPECT_HEAD).length,
    2,
  );
});

test("a short page ends only that kind's paging loop", async () => {
  const prospects = Array.from({ length: 13 }, (_, index) =>
    prospectEvent(index),
  );
  const { calls, result } = await load(
    new Map([[KIND_PROSPECT_HEAD, prospects]]),
  );

  assert.equal(result.prospects.length, 13);
  assert.equal(
    calls.filter((filter) => filter.kinds[0] === KIND_PROSPECT_HEAD).length,
    1,
  );
});

test("the 40-page bound makes a prospect truncation visible", async () => {
  let page = 0;
  const calls = [];
  const result = await loadBusinessRecords(CHANNEL, COMMUNITY, SELF, {
    fetchEvents: async (filter) => {
      calls.push(filter);
      if (filter.kinds[0] !== KIND_PROSPECT_HEAD) return [];
      page += 1;
      return Array.from({ length: BUSINESS_RECORD_PAGE_SIZE }, (_, index) =>
        opaqueEvent(
          KIND_PROSPECT_HEAD,
          page * BUSINESS_RECORD_PAGE_SIZE + index,
          1_000_000 - page * BUSINESS_RECORD_PAGE_SIZE - index,
        ),
      );
    },
    getChannelMembers: async () => [{ pubkey: SELF, role: "owner" }],
    getRelaySelf: async () => SELF,
    sleep: async () => {},
  });

  assert.equal(page, MAX_BUSINESS_RECORD_PAGES);
  assert.equal(result.truncated.prospects, true);
  assert.equal(
    result.loaded.prospects,
    MAX_BUSINESS_RECORD_PAGES * BUSINESS_RECORD_PAGE_SIZE,
  );
  assert.equal(
    calls.filter((filter) => filter.kinds[0] === KIND_PROSPECT_HEAD).length,
    MAX_BUSINESS_RECORD_PAGES,
  );
});

test("a transport timeout retries twice then keeps the existing load error", async () => {
  const waits = [];
  const failure = new Error("Timed out while loading relay history.");
  const fake = loader(new Map(), {
    errorFor: (kind) => (kind === KIND_PROSPECT_HEAD ? failure : null),
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });

  await assert.rejects(
    loadBusinessRecords(CHANNEL, COMMUNITY, SELF, fake.dependencies),
    failure,
  );
  assert.equal(fake.attempts.get(KIND_PROSPECT_HEAD), 3);
  assert.deepEqual(waits, [...BUSINESS_RECORD_RETRY_DELAYS_MS]);
});

test("the latest prospect head wins when old and new heads land on different pages", async () => {
  const sharedId = prospectId(9_999);
  const newer = prospectEvent(0, {
    createdAt: 5_000,
    displayName: "Newest head",
    prospectId: sharedId,
  });
  const fillers = Array.from({ length: 499 }, (_, index) =>
    prospectEvent(index + 1, { createdAt: 4_999 - index }),
  );
  const older = prospectEvent(9_999, {
    createdAt: 1,
    displayName: "Old head",
    prospectId: sharedId,
  });
  const { result } = await load(
    new Map([[KIND_PROSPECT_HEAD, [newer, ...fillers, older]]]),
  );

  const current = result.prospects.find(
    ({ record }) => record.prospectId === sharedId,
  );
  assert.equal(current?.record.prospect.party.displayName, "Newest head");
});

test("full loads choose the lowest same-second prospect head in either arrival order", async () => {
  const { lowerId, higherId } = sameSecondProspectHeads(
    Math.floor(Date.now() / 1_000) + 5,
  );

  for (const events of [
    [higherId, lowerId],
    [lowerId, higherId],
  ]) {
    const { result } = await load(new Map([[KIND_PROSPECT_HEAD, events]]));
    assert.equal(result.prospects.length, 1);
    assert.equal(result.prospects[0].eventId, lowerId.id);
    assert.equal(
      result.prospects[0].record.prospect.party.displayName,
      "Lower-id head",
    );
  }
});

test("every other business record kind uses the same paged relay path", async () => {
  const recordsByKind = new Map(
    PAGED_KINDS.map((kind) => [
      kind,
      Array.from({ length: BUSINESS_RECORD_PAGE_SIZE + 1 }, (_, index) =>
        opaqueEvent(kind, index),
      ),
    ]),
  );
  const { calls } = await load(recordsByKind);

  for (const kind of PAGED_KINDS) {
    assert.equal(
      calls.filter((filter) => filter.kinds[0] === kind).length,
      2,
      `kind ${kind} should request a second inclusive page`,
    );
  }
});

test("live prospect heads insert and replace only when their timestamp wins", async () => {
  const initial = await load(
    new Map([[KIND_PROSPECT_HEAD, [prospectEvent(0)]]]),
  );
  const replacement = prospectEvent(0, {
    eventId: eventId(50_000),
    createdAt: 10_001,
    displayName: "New head",
  });
  const insertion = prospectEvent(50_001, {
    eventId: eventId(50_001),
    createdAt: 10_002,
    displayName: "Inserted head",
  });
  const merged = mergeBusinessRecordEvents(
    initial.result,
    [replacement, insertion],
    { communityId: COMMUNITY, relaySelf: SELF },
  );

  assert.equal(merged.requiresFullReload, false);
  assert.equal(merged.records.prospects.length, 2);
  assert.equal(
    merged.records.prospects.find(
      ({ record }) => record.prospectId === prospectId(0),
    )?.record.prospect.party.displayName,
    "New head",
  );
  assert.equal(
    merged.records.prospects.find(
      ({ record }) => record.prospectId === prospectId(50_001),
    )?.record.prospect.party.displayName,
    "Inserted head",
  );
});

test("live same-second prospect heads choose the lowest event id in either arrival order", async () => {
  const initial = await load(new Map());
  const { lowerId, higherId } = sameSecondProspectHeads(
    Math.floor(Date.now() / 1_000) + 5,
  );

  for (const events of [
    [higherId, lowerId],
    [lowerId, higherId],
  ]) {
    const merged = mergeBusinessRecordEvents(initial.result, events, {
      communityId: COMMUNITY,
      relaySelf: SELF,
    });
    assert.equal(merged.requiresFullReload, false);
    assert.equal(merged.records.prospects.length, 1);
    assert.equal(merged.records.prospects[0].eventId, lowerId.id);
    assert.equal(
      merged.records.prospects[0].record.prospect.party.displayName,
      "Lower-id head",
    );
  }
});

test("delta same-second prospect heads choose the lowest event id in either arrival order", async () => {
  const initial = await load(new Map());
  const createdAt =
    initial.result.sync.newestCreatedAtByKind[String(KIND_PROSPECT_HEAD)] + 1;
  const { lowerId, higherId } = sameSecondProspectHeads(createdAt);

  for (const events of [
    [higherId, lowerId],
    [lowerId, higherId],
  ]) {
    const merged = await loadBusinessRecordDeltas(initial.result, COMMUNITY, {
      getRelaySelf: async () => SELF,
      fetchEventsForFilters: async () => events,
      sleep: async () => {},
    });
    assert.equal(merged.prospects.length, 1);
    assert.equal(merged.prospects[0].eventId, lowerId.id);
    assert.equal(
      merged.prospects[0].record.prospect.party.displayName,
      "Lower-id head",
    );
  }
});

test("late full-load merges choose the lowest same-second head in either arrival order", async () => {
  const { lowerId, higherId } = sameSecondProspectHeads(
    Math.floor(Date.now() / 1_000) + 5,
  );

  for (const [cachedHead, fullLoadHead] of [
    [higherId, lowerId],
    [lowerId, higherId],
  ]) {
    const cached = await load(new Map([[KIND_PROSPECT_HEAD, [cachedHead]]]));
    const fullLoad = await load(
      new Map([[KIND_PROSPECT_HEAD, [fullLoadHead]]]),
    );
    const merged = mergeBusinessRecords(cached.result, fullLoad.result);
    assert.equal(merged.prospects.length, 1);
    assert.equal(merged.prospects[0].eventId, lowerId.id);
    assert.equal(
      merged.prospects[0].record.prospect.party.displayName,
      "Lower-id head",
    );
  }
});

test("a relay-authored outreach update advances even when its random id sorts lower", async () => {
  const priorCreatedAt = Math.floor(Date.now() / 1_000) + 10;
  const prior = outreachListEvent(eventId(90_000), priorCreatedAt, null);
  const initial = await load(new Map([[KIND_OUTREACH_LIST_HEAD, [prior]]]));
  const updated = referenceRelayBusinessHeadEvent(
    outreachListEvent(eventId(1), priorCreatedAt, "done"),
    prior,
    SELF,
  );

  const merged = mergeBusinessRecordEvents(initial.result, [updated], {
    communityId: COMMUNITY,
    relaySelf: SELF,
  });

  assert.equal(merged.requiresFullReload, false);
  assert.equal(merged.records.outreachLists.length, 1);
  assert.equal(merged.records.outreachLists[0].eventId, updated.id);
  assert.equal(merged.records.outreachLists[0].record.outreach.status, "done");
});

test("the reference relay advances and authors a replacement head", () => {
  const event = {
    created_at: 1_000,
    id: eventId(1),
    pubkey: "b".repeat(64),
  };
  assert.deepEqual(
    referenceRelayHeadEvent(event, { created_at: 1_000 }, SELF),
    { ...event, created_at: 1_001, pubkey: SELF },
  );
  assert.deepEqual(
    referenceRelayHeadEvent(event, { created_at: 999 }, null),
    event,
  );
  assert.deepEqual(referenceRelayHeadEvent(event, null, null), event);
});

test("the mock relay authors and advances every relay-owned business head kind", () => {
  for (const kind of REFERENCE_RELAY_OWNED_BUSINESS_HEAD_KINDS) {
    const initial = referenceRelayBusinessHeadEvent(
      {
        id: eventId(90_000),
        pubkey: "b".repeat(64),
        kind,
        created_at: 1_000,
        tags: [
          ["h", CHANNEL],
          ["d", `test:${kind}`],
        ],
        content: "{}",
        sig: "c".repeat(128),
      },
      null,
      SELF,
    );
    const updated = referenceRelayBusinessHeadEvent(
      {
        ...initial,
        id: eventId(1),
        pubkey: "b".repeat(64),
        created_at: 1_000,
      },
      initial,
      SELF,
    );

    assert.equal(initial.pubkey, SELF, `kind ${kind} first author`);
    assert.equal(updated.pubkey, SELF, `kind ${kind} update author`);
    assert.equal(
      updated.created_at,
      initial.created_at + 1,
      `kind ${kind} timestamp`,
    );
    assert.equal(updated.tags[1][1], `test:${kind}`, `kind ${kind} d-tag`);
  }
});

test("a same-second Qualified prospect action advances past the prior Lost head", async () => {
  const lost = prospectEvent(0, {
    eventId: eventId(10),
    createdAt: 1_000,
  });
  const lostContent = JSON.parse(lost.content);
  lostContent.prospect.stage = "lost";
  lost.content = JSON.stringify(lostContent);
  const initial = await load(new Map([[KIND_PROSPECT_HEAD, [lost]]]));
  const sameSecondUpdate = prospectEvent(0, {
    eventId: eventId(20),
    createdAt: 1_000,
  });
  const qualifiedContent = JSON.parse(sameSecondUpdate.content);
  qualifiedContent.prospect.stage = "qualified";
  sameSecondUpdate.content = JSON.stringify(qualifiedContent);

  const userAuthoredTie = mergeBusinessRecordEvents(
    initial.result,
    [sameSecondUpdate],
    { communityId: COMMUNITY, relaySelf: SELF },
  );
  assert.equal(
    userAuthoredTie.records.prospects[0].record.prospect.stage,
    "lost",
  );

  const relayedUpdate = referenceRelayBusinessHeadEvent(
    { ...sameSecondUpdate, pubkey: "b".repeat(64) },
    lost,
    SELF,
  );
  const relayMerge = mergeBusinessRecordEvents(
    initial.result,
    [relayedUpdate],
    { communityId: COMMUNITY, relaySelf: SELF },
  );
  assert.equal(relayedUpdate.created_at, lost.created_at + 1);
  assert.equal(relayedUpdate.pubkey, SELF);
  assert.equal(
    relayMerge.records.prospects[0].record.prospect.stage,
    "qualified",
  );
});

test("reference mock relay restores its current head after a page reload", () => {
  const seed = outreachListEvent(eventId(90_000), 1_000, null);
  const relayed = referenceRelayBusinessHeadEvent(
    outreachListEvent(eventId(1), 1_000, "done"),
    seed,
    SELF,
  );
  const persisted = new Map([[CHANNEL, [relayed]]]);
  const reseeded = new Map([[CHANNEL, [seed]]]);

  restoreReferenceBusinessRecordEvents(
    reseeded,
    serializeReferenceBusinessRecordEvents(persisted),
  );

  const restored = reseeded
    .get(CHANNEL)
    .find((event) => event.kind === KIND_OUTREACH_LIST_HEAD);
  assert.equal(restored.id, relayed.id);
  assert.equal(restored.created_at, seed.created_at + 1);
  assert.equal(JSON.parse(restored.content).outreach.status, "done");

  const next = referenceRelayBusinessHeadEvent(
    outreachListEvent(eventId(0), 1_000, "done"),
    restored,
    SELF,
  );
  assert.equal(next.created_at, restored.created_at + 1);
});

test("the reference relay stores the lowest same-second user-signed head", () => {
  const { lowerId, higherId } = sameSecondProspectHeads(10_000);

  for (const ordered of [
    [higherId, lowerId],
    [lowerId, higherId],
  ]) {
    const stored = [];
    const accepted = ordered.map((event) =>
      upsertReferenceBusinessHead(stored, event, true),
    );

    assert.equal(stored.length, 1);
    assert.equal(stored[0].id, lowerId.id);
    assert.deepEqual(accepted, [true, ordered[1].id === lowerId.id]);
  }
});

test("an older live prospect head cannot replace the cached head", async () => {
  const initial = await load(
    new Map([[KIND_PROSPECT_HEAD, [prospectEvent(0)]]]),
  );
  const older = prospectEvent(0, {
    eventId: eventId(1),
    createdAt: 9_999,
    displayName: "Old head",
  });
  const merged = mergeBusinessRecordEvents(initial.result, [older], {
    communityId: COMMUNITY,
    relaySelf: SELF,
  });

  assert.equal(merged.requiresFullReload, false);
  assert.equal(merged.records, initial.result);
  assert.equal(
    merged.records.prospects[0].record.prospect.party.displayName,
    "Prospect 0",
  );
});

test("a newer archived head replaces the prior active prospect head", async () => {
  const initial = await load(
    new Map([[KIND_PROSPECT_HEAD, [prospectEvent(0)]]]),
  );
  const archived = prospectEvent(0, {
    eventId: eventId(50_002),
    createdAt: 10_001,
  });
  const content = JSON.parse(archived.content);
  content.status = "archived";
  archived.content = JSON.stringify(content);
  const merged = mergeBusinessRecordEvents(initial.result, [archived], {
    communityId: COMMUNITY,
    relaySelf: SELF,
  });

  assert.equal(merged.requiresFullReload, false);
  assert.equal(merged.records.prospects.length, 1);
  assert.equal(merged.records.prospects[0].record.status, "archived");
});

test("reconnect deltas use per-kind since filters and merge one changed head", async () => {
  const initial = await load(
    new Map([[KIND_PROSPECT_HEAD, [prospectEvent(0)]]]),
  );
  const changed = prospectEvent(1, {
    eventId: eventId(50_003),
    createdAt: Math.floor(Date.now() / 1_000) + 2,
    displayName: "Delta head",
  });
  let requestedFilters = [];
  const result = await loadBusinessRecordDeltas(initial.result, COMMUNITY, {
    getRelaySelf: async () => SELF,
    fetchEventsForFilters: async (filters) => {
      requestedFilters = [...filters];
      return [changed];
    },
    sleep: async () => {},
  });

  assert.equal(requestedFilters.length, PAGED_KINDS.length);
  for (const filter of requestedFilters) {
    assert.equal(filter.limit, BUSINESS_RECORD_PAGE_SIZE);
    assert.deepEqual(filter["#h"], [CHANNEL]);
    assert.equal(
      filter.since,
      Math.max(
        0,
        initial.result.sync.newestCreatedAtByKind[String(filter.kinds[0])] -
          BUSINESS_RECORD_DELTA_OVERLAP_SECONDS,
      ),
    );
    if (
      [
        KIND_OUTREACH_LIST_HEAD,
        KIND_DISCOVERY_CAMPAIGN_HEAD,
        KIND_QUALIFY_OBSERVATION_HEAD,
      ].includes(filter.kinds[0])
    ) {
      assert.deepEqual(filter.authors, [SELF]);
    }
  }
  assert.equal(result.prospects.length, 2);
  assert.equal(
    result.prospects.find(({ record }) => record.prospectId === prospectId(1))
      ?.record.prospect.party.displayName,
    "Delta head",
  );
});

test("overlapped delta merges a head below its kind cursor", async () => {
  const initial = await load(new Map());
  const cursor =
    initial.result.sync.newestCreatedAtByKind[String(KIND_PROSPECT_HEAD)];
  const delayedHead = prospectEvent(303, {
    eventId: eventId(50_303),
    createdAt: cursor - 1,
    displayName: "Delayed head below cursor",
  });
  let requestedFilters = [];

  const result = await loadBusinessRecordDeltas(initial.result, COMMUNITY, {
    getRelaySelf: async () => SELF,
    fetchEventsForFilters: async (filters) => {
      requestedFilters = [...filters];
      return [delayedHead];
    },
    sleep: async () => {},
  });

  const prospectFilter = requestedFilters.find(
    (filter) => filter.kinds[0] === KIND_PROSPECT_HEAD,
  );
  assert.equal(
    prospectFilter.since,
    cursor - BUSINESS_RECORD_DELTA_OVERLAP_SECONDS,
  );
  assert.ok(delayedHead.created_at < cursor);
  assert.ok(delayedHead.created_at >= prospectFilter.since);
  assert.equal(
    result.prospects.find(({ record }) => record.prospectId === prospectId(303))
      ?.record.prospect.party.displayName,
    "Delayed head below cursor",
  );
});

test("delta does not request heads older than the accepted overlap window", async () => {
  const initial = await load(new Map());
  const filters = buildBusinessRecordDeltaFilters(
    CHANNEL,
    SELF,
    initial.result.sync,
    BUSINESS_RECORD_PAGE_SIZE,
  );
  const prospectFilter = filters.find(
    (filter) => filter.kinds[0] === KIND_PROSPECT_HEAD,
  );
  const cursor =
    initial.result.sync.newestCreatedAtByKind[String(KIND_PROSPECT_HEAD)];
  const outsideWindow = prospectEvent(304, {
    eventId: eventId(50_304),
    createdAt: cursor - BUSINESS_RECORD_DELTA_OVERLAP_SECONDS - 1,
  });

  assert.equal(
    prospectFilter.since,
    cursor - BUSINESS_RECORD_DELTA_OVERLAP_SECONDS,
  );
  assert.ok(outsideWindow.created_at < prospectFilter.since);
  assert.throws(
    () => assertCompleteDeltaPage([outsideWindow], filters),
    /outside the requested delta filters/,
  );
});

test("a full delta page is incomplete and must use the full-load fallback", async () => {
  const initial = await load(new Map());
  const filters = buildBusinessRecordDeltaFilters(
    CHANNEL,
    SELF,
    initial.result.sync,
    BUSINESS_RECORD_PAGE_SIZE,
  );
  const since =
    initial.result.sync.newestCreatedAtByKind[String(KIND_PROSPECT_HEAD)];
  const fullPage = Array.from(
    { length: BUSINESS_RECORD_PAGE_SIZE },
    (_, index) =>
      prospectEvent(index, {
        createdAt: since + 1,
        eventId: eventId(100_000 + index),
      }),
  );

  assert.throws(
    () => assertCompleteDeltaPage(fullPage, filters),
    /filled its page limit/,
  );
  await assert.rejects(
    loadBusinessRecordDeltas(initial.result, COMMUNITY, {
      getRelaySelf: async () => SELF,
      fetchEventsForFilters: async () => fullPage,
      sleep: async () => {},
    }),
    /filled its page limit/,
  );
});

test("delta results that violate channel or author filters are incomplete", async () => {
  const initial = await load(new Map());
  const filters = buildBusinessRecordDeltaFilters(
    CHANNEL,
    SELF,
    initial.result.sync,
    BUSINESS_RECORD_PAGE_SIZE,
  );
  const prospectFilter = filters.find(
    (filter) => filter.kinds[0] === KIND_PROSPECT_HEAD,
  );
  const wrongChannel = prospectEvent(1, {
    createdAt: (prospectFilter?.since ?? 0) + 1,
  });
  wrongChannel.tags[0] = ["h", "another-channel"];
  assert.throws(
    () => assertCompleteDeltaPage([wrongChannel], filters),
    /outside the requested delta filters/,
  );

  const outreachFilter = filters.find(
    (filter) => filter.kinds[0] === KIND_OUTREACH_LIST_HEAD,
  );
  const wrongAuthor = opaqueEvent(
    KIND_OUTREACH_LIST_HEAD,
    1,
    (outreachFilter?.since ?? 0) + 1,
  );
  wrongAuthor.pubkey = "b".repeat(64);
  assert.throws(
    () => assertCompleteDeltaPage([wrongAuthor], filters),
    /outside the requested delta filters/,
  );
});

test("snapshot sync metadata rejects missing event timestamps", async () => {
  const initial = await load(
    new Map([[KIND_PROSPECT_HEAD, [prospectEvent(0)]]]),
  );
  assert.equal(isBusinessRecordsSyncState(initial.result.sync), true);

  const corrupted = structuredClone(initial.result.sync);
  corrupted.eventIdByKindAndDTag[String(KIND_PROSPECT_HEAD)][
    "missing-event-coordinate"
  ] = "not-retained";
  assert.equal(isBusinessRecordsSyncState(corrupted), false);
});

test("a late full load cannot overwrite a newer live head", async () => {
  const original = await load(
    new Map([[KIND_PROSPECT_HEAD, [prospectEvent(0)]]]),
  );
  const live = prospectEvent(0, {
    eventId: eventId(60_000),
    createdAt: 10_001,
    displayName: "Live newer head",
  });
  const current = mergeBusinessRecordEvents(original.result, [live], {
    communityId: COMMUNITY,
    relaySelf: SELF,
  }).records;
  const delayedFull = await load(
    new Map([[KIND_PROSPECT_HEAD, [prospectEvent(0)]]]),
  );
  const guarded = mergeBusinessRecords(delayedFull.result, current);

  assert.equal(
    guarded.prospects[0].record.prospect.party.displayName,
    "Live newer head",
  );
});
