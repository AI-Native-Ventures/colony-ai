import assert from "node:assert/strict";
import test from "node:test";

const {
  clearAllBusinessRecordSnapshots,
  readBusinessRecordSnapshot,
  readBusinessRecordSnapshotEntry,
  writeBusinessRecordSnapshot,
} = await import("./businessRecordSnapshotStore.ts");
const { loadBusinessRecords } = await import("./businessRecordRelay.ts");

const CHANNEL = "snapshot-sales-channel";
const TENANT = "snapshot-tenant";
const SELF = "a".repeat(64);
const SCOPE = { tenantId: TENANT, pubkey: SELF, channelId: CHANNEL };

function memoryStorage() {
  const values = new Map();
  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
    async clear() {
      values.clear();
    },
  };
}

async function completeRecords() {
  return loadBusinessRecords(CHANNEL, TENANT, SELF, {
    fetchEvents: async () => [],
    getChannelMembers: async () => [{ pubkey: SELF, role: "owner" }],
    getRelaySelf: async () => SELF,
    sleep: async () => {},
  });
}

test("snapshot writes and reads are scoped to tenant, signer, and channel", async () => {
  const storage = memoryStorage();
  const records = await completeRecords();

  assert.equal(
    await writeBusinessRecordSnapshot(SCOPE, records, storage),
    true,
  );
  assert.deepEqual(await readBusinessRecordSnapshot(SCOPE, storage), records);
  assert.equal(
    await readBusinessRecordSnapshot(
      { ...SCOPE, tenantId: "different-tenant" },
      storage,
    ),
    null,
  );
  assert.equal(
    await readBusinessRecordSnapshot(
      { ...SCOPE, pubkey: "b".repeat(64) },
      storage,
    ),
    null,
  );
  assert.equal(
    await readBusinessRecordSnapshot(
      { ...SCOPE, channelId: "different-channel" },
      storage,
    ),
    null,
  );
});

test("snapshot entries retain their durable write time for age checks", async () => {
  const storage = memoryStorage();
  const records = await completeRecords();
  const beforeWrite = Date.now();

  assert.equal(
    await writeBusinessRecordSnapshot(SCOPE, records, storage),
    true,
  );

  const entry = await readBusinessRecordSnapshotEntry(SCOPE, storage);
  assert.deepEqual(entry?.records, records);
  assert.ok(entry.writtenAt >= beforeWrite);
  assert.ok(entry.writtenAt <= Date.now());
});

test("truncated records are never persisted as a complete snapshot", async () => {
  const storage = memoryStorage();
  const records = await completeRecords();
  records.truncated.prospects = true;

  assert.equal(
    await writeBusinessRecordSnapshot(SCOPE, records, storage),
    false,
  );
  assert.equal(storage.values.size, 0);
});

test("an old snapshot format is discarded and treated as a cache miss", async () => {
  const storage = memoryStorage();
  const records = await completeRecords();
  await writeBusinessRecordSnapshot(SCOPE, records, storage);
  const [key, value] = storage.values.entries().next().value;
  storage.values.set(key, { ...value, version: value.version + 1 });

  assert.equal(await readBusinessRecordSnapshot(SCOPE, storage), null);
  assert.equal(storage.values.has(key), false);
});

test("snapshots from the old same-second head winner rule are discarded", async () => {
  const storage = memoryStorage();
  const records = await completeRecords();
  assert.notEqual(records.sync.version, 1);
  await writeBusinessRecordSnapshot(SCOPE, records, storage);
  const [key, value] = storage.values.entries().next().value;
  value.records.sync.version = 1;
  storage.values.set(key, value);

  assert.equal(await readBusinessRecordSnapshot(SCOPE, storage), null);
  assert.equal(storage.values.has(key), false);
});

test("a corrupt snapshot is discarded without surfacing a storage error", async () => {
  const storage = memoryStorage();
  storage.values.set(JSON.stringify([TENANT, SELF, CHANNEL]), {
    key: JSON.stringify([TENANT, SELF, CHANNEL]),
    version: 1,
    tenantId: TENANT,
    pubkey: SELF,
    channelId: CHANNEL,
    records: { channelId: CHANNEL, prospects: "not-an-array" },
  });

  assert.equal(await readBusinessRecordSnapshot(SCOPE, storage), null);
  assert.equal(storage.values.size, 0);
});

test("snapshots with dangling delta metadata are discarded", async () => {
  const storage = memoryStorage();
  const records = await completeRecords();
  await writeBusinessRecordSnapshot(SCOPE, records, storage);
  const [key, value] = storage.values.entries().next().value;
  value.records.sync.eventIdByKindAndDTag["30644"].orphan = "missing-event";

  assert.equal(await readBusinessRecordSnapshot(SCOPE, storage), null);
  assert.equal(storage.values.has(key), false);
});

test("unreadable storage falls back as a silent cache miss", async () => {
  const broken = {
    async get() {
      throw new Error("disk unavailable");
    },
    async put() {
      throw new Error("disk unavailable");
    },
    async delete() {
      throw new Error("disk unavailable");
    },
    async clear() {
      throw new Error("disk unavailable");
    },
  };

  assert.equal(await readBusinessRecordSnapshot(SCOPE, broken), null);
  assert.equal(
    await writeBusinessRecordSnapshot(SCOPE, await completeRecords(), broken),
    false,
  );
  await assert.doesNotReject(clearAllBusinessRecordSnapshots(broken));
});

test("sign-out and context reset can clear every persisted snapshot", async () => {
  const storage = memoryStorage();
  await writeBusinessRecordSnapshot(SCOPE, await completeRecords(), storage);
  await writeBusinessRecordSnapshot(
    { ...SCOPE, pubkey: "b".repeat(64) },
    await completeRecords(),
    storage,
  );

  await clearAllBusinessRecordSnapshots(storage);

  assert.equal(storage.values.size, 0);
});
