import type { BusinessRecords } from "./businessRecordRelay";
import type { TenantCommunityId } from "@/features/communities/tenantCommunity";
import { isBusinessRecordsSyncState } from "./businessRecordSync";

export const BUSINESS_RECORD_SNAPSHOT_VERSION = 2;

const DATABASE_NAME = "colony-business-records";
const DATABASE_VERSION = 1;
const OBJECT_STORE = "snapshots";
const BUSINESS_RECORD_COLLECTIONS = [
  "services",
  "prospects",
  "proposalHeads",
  "proposalVersions",
  "proposalAcceptances",
  "proposalReceipts",
  "outreachLists",
  "discoveryCampaigns",
  "qualificationObservations",
] as const;

export type BusinessRecordSnapshotScope = {
  tenantId: TenantCommunityId;
  pubkey: string;
  channelId: string;
};

type StoredSnapshot = {
  key: string;
  version: number;
  tenantId: string;
  pubkey: string;
  channelId: string;
  writtenAt: number;
  records: BusinessRecords;
};

export type BusinessRecordSnapshotEntry = {
  records: BusinessRecords;
  writtenAt: number;
};

export type BusinessRecordSnapshotStorage = {
  get(key: string): Promise<unknown | null>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validRows(value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    value.every(
      (row) =>
        isObject(row) &&
        typeof row.eventId === "string" &&
        typeof row.dTag === "string" &&
        isObject(row.record),
    )
  );
}

function validLoadedCounts(value: unknown): boolean {
  if (!isObject(value)) return false;
  return BUSINESS_RECORD_COLLECTIONS.every((collection) => {
    const count = value[collection];
    return (
      typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    );
  });
}

function isBusinessRecordsSnapshot(value: unknown): value is BusinessRecords {
  if (!isObject(value)) return false;
  if (
    typeof value.channelId !== "string" ||
    !isObject(value.truncated) ||
    Object.keys(value.truncated).length !== 0 ||
    !validLoadedCounts(value.loaded) ||
    !isBusinessRecordsSyncState(value.sync) ||
    !(
      value.role === null ||
      value.role === "owner" ||
      value.role === "admin" ||
      value.role === "member" ||
      value.role === "guest" ||
      value.role === "bot"
    ) ||
    !validRows(value.services) ||
    !validRows(value.prospects) ||
    !Array.isArray(value.proposals) ||
    !validRows(value.outreachLists) ||
    !validRows(value.discoveryCampaigns) ||
    !validRows(value.qualificationObservations)
  ) {
    return false;
  }
  return value.proposals.every(
    (proposal) =>
      isObject(proposal) &&
      typeof proposal.eventId === "string" &&
      typeof proposal.dTag === "string" &&
      isObject(proposal.head) &&
      Array.isArray(proposal.versions) &&
      proposal.versions.every(
        (version) =>
          isObject(version) &&
          typeof version.eventId === "string" &&
          isObject(version.record),
      ) &&
      (proposal.version === null || isObject(proposal.version)) &&
      (proposal.versionEventId === null ||
        typeof proposal.versionEventId === "string") &&
      (proposal.acceptance === null || isObject(proposal.acceptance)) &&
      (proposal.acceptanceEventId === null ||
        typeof proposal.acceptanceEventId === "string") &&
      (proposal.receipt === null || isObject(proposal.receipt)) &&
      (proposal.receiptEventId === null ||
        typeof proposal.receiptEventId === "string"),
  );
}

function scopeKey(scope: BusinessRecordSnapshotScope): string {
  return JSON.stringify([
    scope.tenantId,
    scope.pubkey.toLowerCase(),
    scope.channelId,
  ]);
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed."));
  });
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable."));
  }
  if (databasePromise) return databasePromise;

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(OBJECT_STORE)) {
        database.createObjectStore(OBJECT_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        databasePromise = null;
      };
      resolve(request.result);
    };
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB could not be opened."));
    request.onblocked = () => reject(new Error("IndexedDB open was blocked."));
  }).catch((error: unknown) => {
    databasePromise = null;
    throw error;
  });
  databasePromise = opening;
  return opening;
}

const indexedDbStorage: BusinessRecordSnapshotStorage = {
  async get(key) {
    const database = await openDatabase();
    const transaction = database.transaction(OBJECT_STORE, "readonly");
    const completed = transactionDone(transaction);
    const [value] = await Promise.all([
      requestValue(transaction.objectStore(OBJECT_STORE).get(key)),
      completed,
    ]);
    return value ?? null;
  },
  async put(key, value) {
    const database = await openDatabase();
    const transaction = database.transaction(OBJECT_STORE, "readwrite");
    const completed = transactionDone(transaction);
    const stored = isObject(value) ? { ...value, key } : { key, value };
    await Promise.all([
      requestValue(transaction.objectStore(OBJECT_STORE).put(stored)),
      completed,
    ]);
  },
  async delete(key) {
    const database = await openDatabase();
    const transaction = database.transaction(OBJECT_STORE, "readwrite");
    const completed = transactionDone(transaction);
    await Promise.all([
      requestValue(transaction.objectStore(OBJECT_STORE).delete(key)),
      completed,
    ]);
  },
  async clear() {
    const database = await openDatabase();
    const transaction = database.transaction(OBJECT_STORE, "readwrite");
    const completed = transactionDone(transaction);
    await Promise.all([
      requestValue(transaction.objectStore(OBJECT_STORE).clear()),
      completed,
    ]);
  },
};

export async function readBusinessRecordSnapshotEntry(
  scope: BusinessRecordSnapshotScope,
  storage: BusinessRecordSnapshotStorage = indexedDbStorage,
): Promise<BusinessRecordSnapshotEntry | null> {
  if (!scope.tenantId || !scope.pubkey || !scope.channelId) return null;
  const key = scopeKey(scope);
  try {
    const value = await storage.get(key);
    if (value === null) return null;
    if (
      !isObject(value) ||
      value.key !== key ||
      value.version !== BUSINESS_RECORD_SNAPSHOT_VERSION ||
      value.tenantId !== scope.tenantId ||
      value.pubkey !== scope.pubkey.toLowerCase() ||
      value.channelId !== scope.channelId ||
      typeof value.writtenAt !== "number" ||
      !Number.isFinite(value.writtenAt) ||
      !isBusinessRecordsSnapshot(value.records) ||
      value.records.channelId !== scope.channelId
    ) {
      await storage.delete(key).catch(() => undefined);
      return null;
    }
    return { records: value.records, writtenAt: value.writtenAt };
  } catch {
    return null;
  }
}

export async function readBusinessRecordSnapshot(
  scope: BusinessRecordSnapshotScope,
  storage: BusinessRecordSnapshotStorage = indexedDbStorage,
): Promise<BusinessRecords | null> {
  return (
    (await readBusinessRecordSnapshotEntry(scope, storage))?.records ?? null
  );
}

export async function writeBusinessRecordSnapshot(
  scope: BusinessRecordSnapshotScope,
  records: BusinessRecords,
  storage: BusinessRecordSnapshotStorage = indexedDbStorage,
): Promise<boolean> {
  if (
    !scope.tenantId ||
    !scope.pubkey ||
    !scope.channelId ||
    records.channelId !== scope.channelId ||
    Object.keys(records.truncated).length > 0 ||
    !isBusinessRecordsSnapshot(records)
  ) {
    return false;
  }
  const key = scopeKey(scope);
  const snapshot: StoredSnapshot = {
    key,
    version: BUSINESS_RECORD_SNAPSHOT_VERSION,
    tenantId: scope.tenantId,
    pubkey: scope.pubkey.toLowerCase(),
    channelId: scope.channelId,
    writtenAt: Date.now(),
    records,
  };
  try {
    await storage.put(key, snapshot);
    return true;
  } catch {
    return false;
  }
}

export async function clearBusinessRecordSnapshot(
  scope: BusinessRecordSnapshotScope,
  storage: BusinessRecordSnapshotStorage = indexedDbStorage,
): Promise<void> {
  if (!scope.tenantId || !scope.pubkey || !scope.channelId) return;
  try {
    await storage.delete(scopeKey(scope));
  } catch {
    // Storage is best effort; a failed clear must not block sign-out or a switch.
  }
}

export async function clearAllBusinessRecordSnapshots(
  storage: BusinessRecordSnapshotStorage = indexedDbStorage,
): Promise<void> {
  try {
    await storage.clear();
  } catch {
    // Storage is best effort; callers keep the existing community reset path.
  }
}
