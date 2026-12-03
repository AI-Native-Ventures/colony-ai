export const BUSINESS_RECORDS_QUERY_POLICY = {
  staleTime: 30_000,
  gcTime: 30 * 60_000,
} as const;

export const BUSINESS_RECORD_SNAPSHOT_RECONCILE_AFTER_MS = 24 * 60 * 60_000;

export function isBusinessRecordSnapshotStale(
  writtenAt: number,
  now = Date.now(),
): boolean {
  return (
    !Number.isFinite(writtenAt) ||
    now - writtenAt >= BUSINESS_RECORD_SNAPSHOT_RECONCILE_AFTER_MS
  );
}

type BusinessRecordsLoadPolicy<T> = {
  current: T | null;
  forceFull?: boolean;
  snapshotWrittenAt?: number;
  now?: number;
  loadFull: () => Promise<T>;
  loadDelta: (current: T) => Promise<T>;
};

export async function refreshBusinessRecords(input: {
  channelId: string | null;
  retryTenant: () => Promise<unknown>;
  refetchChannel: () => Promise<unknown>;
  requestRecordRefresh: (options: { fullLoad: true }) => Promise<void>;
}): Promise<void> {
  await input.retryTenant();
  if (!input.channelId) {
    await input.refetchChannel();
    return;
  }
  await input.requestRecordRefresh({ fullLoad: true });
}

export async function refreshBusinessRecordsIncrementally(
  requestRecordRefresh: (options?: { fullLoad?: boolean }) => Promise<void>,
): Promise<void> {
  await requestRecordRefresh();
}

/** Selects the production full-load or incremental-load path for a query. */
export function loadBusinessRecordsByPolicy<T>(
  input: BusinessRecordsLoadPolicy<T>,
): Promise<T> {
  const staleSnapshot =
    input.snapshotWrittenAt !== undefined &&
    isBusinessRecordSnapshotStale(input.snapshotWrittenAt, input.now);
  if (!input.current || input.forceFull || staleSnapshot) {
    return input.loadFull();
  }
  return input.loadDelta(input.current);
}
