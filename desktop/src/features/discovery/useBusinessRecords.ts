import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";

import {
  channelsQueryKey,
  upsertCachedChannel,
  useChannelsQuery,
} from "@/features/channels/hooks";
import { useCommunities } from "@/features/communities/useCommunities";
import { useTenantCommunityId } from "@/features/communities/useTenantCommunityId";
import { getRelaySelf } from "@/features/moderation/lib/relaySelf";
import { useIdentityQuery } from "@/shared/api/hooks";
import { relayClient } from "@/shared/api/relayClient";
import type { Channel, RelayEvent } from "@/shared/api/types";
import { BUSINESS_RECORD_QUERY_KINDS } from "./businessRecordContract";
import {
  BUSINESS_RECORDS_QUERY_POLICY,
  loadBusinessRecordsByPolicy,
  refreshBusinessRecords,
  refreshBusinessRecordsIncrementally,
} from "./businessRecordsQueryPolicy";
import {
  loadBusinessRecordDeltas,
  loadBusinessRecords,
  resolveBusinessChannel,
  type BusinessRecords,
} from "./businessRecordRelay";
import {
  clearBusinessRecordSnapshot,
  readBusinessRecordSnapshotEntry,
  writeBusinessRecordSnapshot,
  type BusinessRecordSnapshotScope,
} from "./businessRecordSnapshotStore";
import {
  mergeBusinessRecordEvents,
  mergeBusinessRecords,
} from "./businessRecordSync";
import { SalesChannelSetupError } from "./salesChannel";
import { ensureBusinessChannel } from "./salesChannelRuntime";

const BUSINESS_CHANNEL_STALE_MS = 30_000;
const BUSINESS_RECORD_EVENT_BATCH_MS = 50;
const MAX_PENDING_BUSINESS_RECORD_EVENTS = 2_000;

export function useBusinessRecords(
  options: { createIfMissing?: boolean } = {},
) {
  const createIfMissing = options.createIfMissing ?? true;
  const queryClient = useQueryClient();
  const { activeCommunity } = useCommunities();
  const activeCommunityId = activeCommunity?.id ?? null;
  const activeCommunityRelayUrl = activeCommunity?.relayUrl ?? null;
  // Record coordinates are namespaced by the relay's tenant id. The local
  // community id above only keys caches; it is never used in a d-tag.
  const tenant = useTenantCommunityId(activeCommunityRelayUrl);
  const identity = useIdentityQuery();
  const channels = useChannelsQuery({ enabled: Boolean(activeCommunity) });
  const channelQuery = useQuery({
    queryKey: [
      "w10-business-channel",
      createIfMissing ? "ensure" : "read-only",
      activeCommunityRelayUrl ?? "unavailable",
      activeCommunityId ?? "unavailable",
    ],
    enabled: channels.isSuccess && Boolean(activeCommunity),
    staleTime: BUSINESS_CHANNEL_STALE_MS,
    // A failed setup is final until the person taps Retry; a plain read error
    // still gets the one automatic retry.
    retry: (failureCount, error) =>
      !(error instanceof SalesChannelSetupError) && failureCount < 1,
    queryFn: async () => {
      if (!activeCommunity) return null;
      if (!createIfMissing) {
        return resolveBusinessChannel(channels.data ?? []);
      }
      const outcome = await ensureBusinessChannel({
        community: activeCommunity,
        channels: channels.data ?? [],
      });
      if (outcome.status !== "ready") return null;
      const created = outcome.created;
      if (created) {
        queryClient.setQueryData<Channel[]>(channelsQueryKey, (current) =>
          upsertCachedChannel(current, created),
        );
      }
      return outcome.channelId;
    },
  });
  const channelId = channelQuery.data ?? null;
  const pubkey = identity.data?.pubkey ?? null;
  const recordsKey = React.useMemo(
    () => [
      "w10-business-records",
      activeCommunityRelayUrl ?? "unavailable",
      activeCommunityId ?? "unavailable",
      pubkey ?? "unavailable",
      channelId ?? "unavailable",
    ],
    [activeCommunityId, activeCommunityRelayUrl, channelId, pubkey],
  );
  const snapshotScope = React.useMemo<BusinessRecordSnapshotScope | null>(
    () =>
      tenant.tenantId && pubkey && channelId
        ? { tenantId: tenant.tenantId, pubkey, channelId }
        : null,
    [channelId, pubkey, tenant.tenantId],
  );
  const snapshotScopeKey = snapshotScope
    ? JSON.stringify([
        snapshotScope.tenantId,
        snapshotScope.pubkey.toLowerCase(),
        snapshotScope.channelId,
      ])
    : null;
  const snapshotHydratedScopeRef = React.useRef<string | null>(null);
  const previousSnapshotScopeRef = React.useRef<{
    scope: BusinessRecordSnapshotScope;
    key: string;
    queryKey: readonly unknown[];
  } | null>(null);
  const pendingRefreshRef = React.useRef(false);
  const refreshFlightRef = React.useRef<Promise<void> | null>(null);
  const fullLoadRequestedRef = React.useRef(false);
  const pendingLiveEventsRef = React.useRef<RelayEvent[]>([]);
  const liveEventTimerRef = React.useRef<number | null>(null);
  const persistedSnapshotQueryRef = React.useRef<{
    scopeKey: string;
    dataUpdatedAt: number;
  } | null>(null);

  const requestRecordRefresh = React.useCallback(
    (options: { fullLoad?: boolean } = {}): Promise<void> => {
      if (options.fullLoad) fullLoadRequestedRef.current = true;
      if (!queryClient.getQueryData<BusinessRecords>(recordsKey)) {
        pendingRefreshRef.current = !options.fullLoad;
        if (!options.fullLoad) return Promise.resolve();
      }
      const currentFlight = refreshFlightRef.current;
      if (currentFlight) {
        if (!fullLoadRequestedRef.current) return currentFlight;
        return currentFlight.then(() => requestRecordRefresh());
      }
      pendingRefreshRef.current = false;
      const refreshFlight = queryClient
        .refetchQueries({ queryKey: recordsKey, exact: true })
        .finally(() => {
          refreshFlightRef.current = null;
        });
      refreshFlightRef.current = refreshFlight;
      return refreshFlight.then(() =>
        fullLoadRequestedRef.current ? requestRecordRefresh() : undefined,
      );
    },
    [queryClient, recordsKey],
  );

  React.useEffect(() => {
    const previous = previousSnapshotScopeRef.current;
    if (previous && previous.key !== snapshotScopeKey) {
      void clearBusinessRecordSnapshot(previous.scope);
      queryClient.removeQueries({ queryKey: previous.queryKey, exact: true });
    }
    previousSnapshotScopeRef.current =
      snapshotScope && snapshotScopeKey
        ? { scope: snapshotScope, key: snapshotScopeKey, queryKey: recordsKey }
        : null;
  }, [queryClient, recordsKey, snapshotScope, snapshotScopeKey]);

  const recordsQuery = useQuery<BusinessRecords>({
    queryKey: recordsKey,
    enabled: Boolean(snapshotScope),
    ...BUSINESS_RECORDS_QUERY_POLICY,
    queryFn: async ({ signal }) => {
      if (!snapshotScope) {
        throw new Error("Business records are not available yet.");
      }
      const forceFull = fullLoadRequestedRef.current;
      fullLoadRequestedRef.current = false;
      const loadFull = async (startingData?: BusinessRecords) => {
        const full = await loadBusinessRecords(
          snapshotScope.channelId,
          snapshotScope.tenantId,
          snapshotScope.pubkey,
          { signal },
        );
        const latest = queryClient.getQueryData<BusinessRecords>(recordsKey);
        return latest && latest !== startingData
          ? mergeBusinessRecords(full, latest)
          : full;
      };
      const loadDeltaOrFullFallback = async (startingData: BusinessRecords) => {
        try {
          const delta = await loadBusinessRecordDeltas(
            startingData,
            snapshotScope.tenantId,
            { signal },
          );
          const latest = queryClient.getQueryData<BusinessRecords>(recordsKey);
          return latest && latest !== startingData
            ? mergeBusinessRecords(delta, latest)
            : delta;
        } catch (deltaError) {
          if (signal?.aborted) throw deltaError;
          const reason =
            deltaError instanceof Error
              ? deltaError.message
              : String(deltaError);
          console.warn(
            `Business records: delta failed, full reload: ${reason}`,
          );
          return loadFull(startingData);
        }
      };
      const startingData =
        queryClient.getQueryData<BusinessRecords>(recordsKey);
      if (startingData) {
        if (forceFull) console.debug("Business records: full reload requested");
        return loadBusinessRecordsByPolicy({
          current: startingData,
          forceFull,
          loadFull: () => loadFull(startingData),
          loadDelta: loadDeltaOrFullFallback,
        });
      }

      const diskSnapshot = await readBusinessRecordSnapshotEntry(snapshotScope);
      if (diskSnapshot) {
        const records = await loadBusinessRecordsByPolicy({
          current: diskSnapshot.records,
          forceFull,
          snapshotWrittenAt: diskSnapshot.writtenAt,
          loadFull: () => loadFull(diskSnapshot.records),
          loadDelta: async (snapshot) => snapshot,
        });
        if (records === diskSnapshot.records) {
          snapshotHydratedScopeRef.current = snapshotScopeKey;
        }
        const latest = queryClient.getQueryData<BusinessRecords>(recordsKey);
        return latest && latest !== diskSnapshot.records
          ? mergeBusinessRecords(records, latest)
          : records;
      }
      console.debug("Business records: no cached or stored records, full load");
      return loadFull();
    },
  });

  const flushLiveEvents = React.useCallback(async () => {
    liveEventTimerRef.current = null;
    const events = [...pendingLiveEventsRef.current];
    if (events.length === 0 || !snapshotScope) return;
    const cached = queryClient.getQueryData<BusinessRecords>(recordsKey);
    if (!cached) {
      pendingRefreshRef.current = true;
      return;
    }
    try {
      const relaySelf = await getRelaySelf();
      if (!relaySelf) {
        await requestRecordRefresh();
        return;
      }
      const current = queryClient.getQueryData<BusinessRecords>(recordsKey);
      if (!current) {
        pendingRefreshRef.current = true;
        return;
      }
      const merged = mergeBusinessRecordEvents(current, events, {
        communityId: snapshotScope.tenantId,
        relaySelf,
      });
      if (merged.requiresFullReload) {
        pendingLiveEventsRef.current.splice(0, events.length);
        await requestRecordRefresh();
        return;
      }
      if (merged.records !== current) {
        queryClient.setQueryData<BusinessRecords>(recordsKey, (latest) =>
          latest && latest !== current
            ? mergeBusinessRecords(merged.records, latest)
            : merged.records,
        );
      }
      pendingLiveEventsRef.current.splice(0, events.length);
    } catch {
      pendingLiveEventsRef.current.splice(0, events.length);
      await requestRecordRefresh();
    }
    if (pendingLiveEventsRef.current.length > 0) {
      liveEventTimerRef.current = window.setTimeout(
        () => void flushLiveEvents(),
        BUSINESS_RECORD_EVENT_BATCH_MS,
      );
    }
  }, [queryClient, recordsKey, requestRecordRefresh, snapshotScope]);

  const queueLiveEvent = React.useCallback(
    (event: RelayEvent) => {
      if (
        pendingLiveEventsRef.current.length >=
        MAX_PENDING_BUSINESS_RECORD_EVENTS
      ) {
        pendingLiveEventsRef.current = [];
        if (liveEventTimerRef.current !== null) {
          window.clearTimeout(liveEventTimerRef.current);
          liveEventTimerRef.current = null;
        }
        void requestRecordRefresh();
        return;
      }
      pendingLiveEventsRef.current.push(event);
      if (liveEventTimerRef.current === null) {
        liveEventTimerRef.current = window.setTimeout(
          () => void flushLiveEvents(),
          BUSINESS_RECORD_EVENT_BATCH_MS,
        );
      }
    },
    [flushLiveEvents, requestRecordRefresh],
  );

  React.useEffect(() => {
    if (
      snapshotHydratedScopeRef.current === snapshotScopeKey &&
      recordsQuery.data
    ) {
      snapshotHydratedScopeRef.current = null;
      void requestRecordRefresh();
    }
    if (pendingRefreshRef.current && recordsQuery.data) {
      void requestRecordRefresh();
    }
    if (pendingLiveEventsRef.current.length > 0 && snapshotScope) {
      void flushLiveEvents();
    }
  }, [
    flushLiveEvents,
    recordsQuery.data,
    requestRecordRefresh,
    snapshotScope,
    snapshotScopeKey,
  ]);

  React.useEffect(() => {
    const records = recordsQuery.data;
    const dataUpdatedAt = recordsQuery.dataUpdatedAt;
    if (!records || !snapshotScope || !snapshotScopeKey || dataUpdatedAt <= 0) {
      return;
    }
    if (
      persistedSnapshotQueryRef.current?.scopeKey === snapshotScopeKey &&
      persistedSnapshotQueryRef.current.dataUpdatedAt === dataUpdatedAt
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void writeBusinessRecordSnapshot(snapshotScope, records).then(
        (written) => {
          if (written) {
            persistedSnapshotQueryRef.current = {
              scopeKey: snapshotScopeKey,
              dataUpdatedAt,
            };
          }
        },
      );
    }, 500);
    return () => window.clearTimeout(timer);
  }, [
    recordsQuery.dataUpdatedAt,
    recordsQuery.data,
    snapshotScope,
    snapshotScopeKey,
  ]);

  React.useEffect(() => {
    if (!recordsQuery.data) return;
    const staleInMs = Math.max(
      0,
      recordsQuery.dataUpdatedAt + BUSINESS_CHANNEL_STALE_MS - Date.now(),
    );
    const timer = window.setTimeout(
      () => void requestRecordRefresh(),
      staleInMs,
    );
    return () => window.clearTimeout(timer);
  }, [recordsQuery.dataUpdatedAt, recordsQuery.data, requestRecordRefresh]);

  React.useEffect(() => {
    if (!channelId || !activeCommunityId || !snapshotScope) return;
    let disposed = false;
    let dispose: (() => Promise<void>) | null = null;
    void relayClient
      .subscribeLive(
        {
          kinds: [...BUSINESS_RECORD_QUERY_KINDS],
          limit: 0,
          "#h": [channelId],
        },
        queueLiveEvent,
        (readiness) => {
          if (readiness === "eose") void requestRecordRefresh();
        },
      )
      .then((unsubscribe) => {
        if (disposed) {
          void unsubscribe();
        } else {
          dispose = unsubscribe;
        }
      })
      .catch((error: unknown) => {
        console.error("Could not subscribe to W10 business records", error);
      });
    const stopReconnects =
      relayClient.subscribeToReconnects(requestRecordRefresh);
    return () => {
      disposed = true;
      stopReconnects();
      if (dispose) void dispose();
      pendingLiveEventsRef.current = [];
      pendingRefreshRef.current = false;
      if (liveEventTimerRef.current !== null) {
        window.clearTimeout(liveEventTimerRef.current);
        liveEventTimerRef.current = null;
      }
    };
  }, [
    activeCommunityId,
    channelId,
    queueLiveEvent,
    requestRecordRefresh,
    snapshotScope,
  ]);

  const { retry: retryTenant } = tenant;
  const refreshIncremental = React.useCallback(
    () => refreshBusinessRecordsIncrementally(requestRecordRefresh),
    [requestRecordRefresh],
  );
  const refresh = React.useCallback(async () => {
    await refreshBusinessRecords({
      retryTenant,
      channelId,
      refetchChannel: () => channelQuery.refetch(),
      requestRecordRefresh,
    });
  }, [channelId, channelQuery, requestRecordRefresh, retryTenant]);

  return {
    communityId: tenant.tenantId,
    tenantLoading: tenant.pending,
    tenantError: tenant.error,
    channelId,
    channelLoading:
      Boolean(activeCommunity) &&
      (channels.isPending ||
        (channels.isSuccess && channelQuery.isPending) ||
        identity.isPending),
    needsBusinessChannel: channelQuery.isSuccess && channelId === null,
    channelError: channelQuery.error ?? channels.error ?? identity.error,
    records: recordsQuery.data ?? null,
    recordsLoading: recordsQuery.isPending,
    recordsError: recordsQuery.error,
    role: recordsQuery.data?.role ?? null,
    pubkey,
    refresh,
    refreshIncremental,
  };
}
