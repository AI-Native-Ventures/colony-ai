import assert from "node:assert/strict";
import test from "node:test";

const {
  BUSINESS_RECORD_SNAPSHOT_RECONCILE_AFTER_MS,
  loadBusinessRecordsByPolicy,
  refreshBusinessRecords,
  refreshBusinessRecordsIncrementally,
} = await import("./businessRecordsQueryPolicy.ts");

test("explicit refresh selects a full business-record load", async () => {
  const cached = { source: "snapshot" };
  const full = { source: "relay full load" };
  let fullLoads = 0;
  let deltaLoads = 0;

  await refreshBusinessRecords({
    channelId: "sales-channel",
    retryTenant: async () => {},
    refetchChannel: async () => {},
    requestRecordRefresh: async ({ fullLoad }) => {
      const records = await loadBusinessRecordsByPolicy({
        current: cached,
        forceFull: fullLoad,
        loadFull: async () => {
          fullLoads += 1;
          return full;
        },
        loadDelta: async () => {
          deltaLoads += 1;
          return cached;
        },
      });
      assert.equal(records, full);
    },
  });

  assert.equal(fullLoads, 1);
  assert.equal(deltaLoads, 0);
});

test("refresh retries channel setup before business records are available", async () => {
  const calls = [];

  await refreshBusinessRecords({
    channelId: null,
    retryTenant: async () => calls.push("tenant"),
    refetchChannel: async () => calls.push("channel"),
    requestRecordRefresh: async () => calls.push("records"),
  });

  assert.deepEqual(calls, ["tenant", "channel"]);
});

test("campaign background reconciliation refreshes incrementally", async () => {
  const cached = { source: "campaign cache" };
  const delta = { source: "campaign delta" };
  let fullLoads = 0;
  let deltaLoads = 0;

  await refreshBusinessRecordsIncrementally(async (options) => {
    const records = await loadBusinessRecordsByPolicy({
      current: cached,
      forceFull: options?.fullLoad,
      loadFull: async () => {
        fullLoads += 1;
        return { source: "unexpected full history" };
      },
      loadDelta: async () => {
        deltaLoads += 1;
        return delta;
      },
    });
    assert.equal(records, delta);
  });

  assert.equal(fullLoads, 0);
  assert.equal(deltaLoads, 1);
});

test("a 25-hour-old disk snapshot selects a full reconcile", async () => {
  const now = 2_000_000_000_000;
  const cached = { source: "old snapshot" };
  const full = { source: "reconciled relay load" };
  let fullLoads = 0;
  let deltaLoads = 0;

  const records = await loadBusinessRecordsByPolicy({
    current: cached,
    snapshotWrittenAt:
      now - BUSINESS_RECORD_SNAPSHOT_RECONCILE_AFTER_MS - 60 * 60_000,
    now,
    loadFull: async () => {
      fullLoads += 1;
      return full;
    },
    loadDelta: async () => {
      deltaLoads += 1;
      return cached;
    },
  });

  assert.equal(records, full);
  assert.equal(fullLoads, 1);
  assert.equal(deltaLoads, 0);
});

test("a fresh disk snapshot remains eligible for the warm delta path", async () => {
  const now = 2_000_000_000_000;
  const cached = { source: "fresh snapshot" };
  const delta = { source: "delta" };
  let fullLoads = 0;
  let deltaLoads = 0;

  const records = await loadBusinessRecordsByPolicy({
    current: cached,
    snapshotWrittenAt: now - 60_000,
    now,
    loadFull: async () => {
      fullLoads += 1;
      return { source: "unexpected full load" };
    },
    loadDelta: async (current) => {
      deltaLoads += 1;
      assert.equal(current, cached);
      return delta;
    },
  });

  assert.equal(records, delta);
  assert.equal(fullLoads, 0);
  assert.equal(deltaLoads, 1);
});
