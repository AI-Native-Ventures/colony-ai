import type { TenantCommunityId } from "@/features/communities/tenantCommunity";
import type { RelayEvent } from "@/shared/api/types";
import {
  KIND_DISCOVERY_CAMPAIGN_HEAD,
  KIND_OUTREACH_LIST_HEAD,
  KIND_PROPOSAL_ACCEPTANCE,
  KIND_PROPOSAL_CONVERSION_RECEIPT,
  KIND_PROPOSAL_HEAD,
  KIND_PROPOSAL_VERSION,
  KIND_PROSPECT_HEAD,
  KIND_QUALIFY_OBSERVATION_HEAD,
  KIND_SERVICE_HEAD,
  businessRecordHeadWins,
  firstTag,
  tryParseContent,
  type ProposalAcceptance,
  type ProposalConversionReceipt,
  type ProposalHead,
  type ProposalVersion,
  type ProspectHead,
  type ServiceHead,
} from "./businessRecordContract";
import type { BusinessRecords } from "./businessRecordRelay";
import {
  parseDiscoveryCampaignHead,
  parseOutreachListHead,
} from "./outreachRecords";
import { parseQualifyObservationHead } from "./qualifyRecords";

// Invalidate snapshots created under the previous higher-id tie-break rule.
export const BUSINESS_RECORD_SYNC_VERSION = 2;

export const BUSINESS_RECORD_SYNC_KINDS = [
  { kind: KIND_SERVICE_HEAD, relayAuthored: false },
  { kind: KIND_PROSPECT_HEAD, relayAuthored: false },
  { kind: KIND_PROPOSAL_HEAD, relayAuthored: false },
  { kind: KIND_PROPOSAL_VERSION, relayAuthored: false },
  { kind: KIND_PROPOSAL_ACCEPTANCE, relayAuthored: false },
  { kind: KIND_PROPOSAL_CONVERSION_RECEIPT, relayAuthored: false },
  { kind: KIND_OUTREACH_LIST_HEAD, relayAuthored: true },
  { kind: KIND_DISCOVERY_CAMPAIGN_HEAD, relayAuthored: true },
  { kind: KIND_QUALIFY_OBSERVATION_HEAD, relayAuthored: true },
] as const;

/**
 * Relay-signed heads can advance a per-kind cursor ahead of wall time. Re-read
 * the prior ten minutes so another d-tag created in that interval is not
 * hidden below the high-water cursor. Older gaps are bounded by full loads on
 * explicit refresh and daily snapshot reconciliation.
 */
export const BUSINESS_RECORD_DELTA_OVERLAP_SECONDS = 600;

export type BusinessRecordSyncState = {
  version: typeof BUSINESS_RECORD_SYNC_VERSION;
  newestCreatedAtByKind: Record<string, number>;
  eventIdByKindAndDTag: Record<string, Record<string, string>>;
  createdAtByEventId: Record<string, number>;
};

export type BusinessRecordSyncMetadata = {
  kind: number;
  eventId: string;
  dTag: string;
  createdAt: number;
};

export class IncompleteBusinessRecordDeltaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteBusinessRecordDeltaError";
  }
}

export function isBusinessRecordsSyncState(
  value: unknown,
): value is BusinessRecordSyncState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const state = value as Record<string, unknown>;
  if (
    state.version !== BUSINESS_RECORD_SYNC_VERSION ||
    typeof state.newestCreatedAtByKind !== "object" ||
    state.newestCreatedAtByKind === null ||
    Array.isArray(state.newestCreatedAtByKind) ||
    typeof state.eventIdByKindAndDTag !== "object" ||
    state.eventIdByKindAndDTag === null ||
    Array.isArray(state.eventIdByKindAndDTag) ||
    typeof state.createdAtByEventId !== "object" ||
    state.createdAtByEventId === null ||
    Array.isArray(state.createdAtByEventId)
  ) {
    return false;
  }
  const cursors = state.newestCreatedAtByKind as Record<string, unknown>;
  const byKind = state.eventIdByKindAndDTag as Record<string, unknown>;
  const createdAtById = state.createdAtByEventId as Record<string, unknown>;
  if (
    !BUSINESS_RECORD_SYNC_KINDS.every(({ kind }) => {
      const cursor = cursors[String(kind)];
      const coordinates = byKind[String(kind)];
      return (
        typeof cursor === "number" &&
        Number.isFinite(cursor) &&
        typeof coordinates === "object" &&
        coordinates !== null &&
        !Array.isArray(coordinates) &&
        Object.values(coordinates as Record<string, unknown>).every(
          (eventId) =>
            typeof eventId === "string" &&
            eventId.length > 0 &&
            typeof createdAtById[eventId] === "number" &&
            Number.isFinite(createdAtById[eventId]),
        )
      );
    })
  ) {
    return false;
  }
  return Object.values(createdAtById).every(
    (createdAt) => typeof createdAt === "number" && Number.isFinite(createdAt),
  );
}

function winsByTimestamp(
  candidateId: string,
  currentId: string | undefined,
  createdAtByEventId: Record<string, number>,
): boolean {
  if (!currentId) return true;
  const candidateAt = createdAtByEventId[candidateId];
  const currentAt = createdAtByEventId[currentId];
  if (candidateAt === undefined || currentAt === undefined) {
    throw new IncompleteBusinessRecordDeltaError(
      "A record event is missing its creation timestamp.",
    );
  }
  return businessRecordHeadWins(candidateAt, candidateId, currentAt, currentId);
}

export function createBusinessRecordSyncState(
  startedAt: number,
  eventsByKind: readonly { kind: number; events: readonly RelayEvent[] }[],
  retainedEvents: readonly RelayEvent[],
): BusinessRecordSyncState {
  const newestCreatedAtByKind: Record<string, number> = {};
  for (const { kind } of BUSINESS_RECORD_SYNC_KINDS) {
    const events =
      eventsByKind.find((entry) => entry.kind === kind)?.events ?? [];
    newestCreatedAtByKind[String(kind)] = events.reduce(
      (newest, event) => Math.max(newest, event.created_at),
      startedAt,
    );
  }

  const createdAtByEventId: Record<string, number> = {};
  const eventIdByKindAndDTag: Record<string, Record<string, string>> = {};
  for (const event of retainedEvents) {
    const dTag = firstTag(event, "d");
    if (!dTag || !Number.isFinite(event.created_at)) continue;
    createdAtByEventId[event.id] = event.created_at;
    const kindKey = String(event.kind);
    let byDTag = eventIdByKindAndDTag[kindKey];
    if (!byDTag) {
      byDTag = {};
      eventIdByKindAndDTag[kindKey] = byDTag;
    }
    const previousId = byDTag[dTag];
    if (winsByTimestamp(event.id, previousId, createdAtByEventId)) {
      byDTag[dTag] = event.id;
    }
  }
  for (const { kind } of BUSINESS_RECORD_SYNC_KINDS) {
    eventIdByKindAndDTag[String(kind)] ??= {};
  }
  return {
    version: BUSINESS_RECORD_SYNC_VERSION,
    newestCreatedAtByKind,
    eventIdByKindAndDTag,
    createdAtByEventId,
  };
}

export function buildBusinessRecordDeltaFilters(
  channelId: string,
  relaySelf: string,
  sync: BusinessRecordSyncState,
  limit: number,
) {
  if (!isBusinessRecordsSyncState(sync)) {
    throw new IncompleteBusinessRecordDeltaError(
      "The business-record cache has no complete delta cursor.",
    );
  }
  return BUSINESS_RECORD_SYNC_KINDS.map(({ kind, relayAuthored }) => {
    const cursor = sync.newestCreatedAtByKind[String(kind)];
    if (!Number.isFinite(cursor)) {
      throw new IncompleteBusinessRecordDeltaError(
        `Business-record kind ${kind} has no delta cursor.`,
      );
    }
    // `since` is inclusive Unix seconds. Clamp at zero for cursors near epoch.
    const since = Math.max(0, cursor - BUSINESS_RECORD_DELTA_OVERLAP_SECONDS);
    return {
      kinds: [kind],
      limit,
      since,
      "#h": [channelId],
      ...(relayAuthored ? { authors: [relaySelf] } : {}),
    };
  });
}

function mergeSyncStates(
  current: BusinessRecordSyncState,
  incoming: BusinessRecordSyncState,
): BusinessRecordSyncState {
  const createdAtByEventId = {
    ...current.createdAtByEventId,
    ...incoming.createdAtByEventId,
  };
  const newestCreatedAtByKind = { ...current.newestCreatedAtByKind };
  const eventIdByKindAndDTag: Record<string, Record<string, string>> = {};
  for (const { kind } of BUSINESS_RECORD_SYNC_KINDS) {
    const kindKey = String(kind);
    newestCreatedAtByKind[kindKey] = Math.max(
      current.newestCreatedAtByKind[kindKey] ?? 0,
      incoming.newestCreatedAtByKind[kindKey] ?? 0,
    );
    const byDTag: Record<string, string> = {
      ...current.eventIdByKindAndDTag[kindKey],
    };
    for (const [dTag, eventId] of Object.entries(
      incoming.eventIdByKindAndDTag[kindKey] ?? {},
    )) {
      if (winsByTimestamp(eventId, byDTag[dTag], createdAtByEventId)) {
        byDTag[dTag] = eventId;
      }
    }
    eventIdByKindAndDTag[kindKey] = byDTag;
  }
  return {
    version: BUSINESS_RECORD_SYNC_VERSION,
    newestCreatedAtByKind,
    eventIdByKindAndDTag,
    createdAtByEventId,
  };
}

type DTaggedRow = { eventId: string; dTag: string };

function mergeDTaggedRows<T extends DTaggedRow>(
  current: readonly T[],
  incoming: readonly T[],
  sync: BusinessRecordSyncState,
): T[] {
  const rows = new Map(current.map((row) => [row.dTag, row]));
  for (const row of incoming) {
    const prior = rows.get(row.dTag);
    if (
      !prior ||
      winsByTimestamp(row.eventId, prior.eventId, sync.createdAtByEventId)
    ) {
      rows.set(row.dTag, row);
    }
  }
  return [...rows.values()];
}

function mergeProposalRows(
  current: BusinessRecords["proposals"],
  incoming: BusinessRecords["proposals"],
  sync: BusinessRecordSyncState,
): BusinessRecords["proposals"] {
  const rows = new Map(current.map((proposal) => [proposal.dTag, proposal]));
  for (const candidate of incoming) {
    const prior = rows.get(candidate.dTag);
    if (!prior) {
      rows.set(candidate.dTag, candidate);
      continue;
    }
    const head = winsByTimestamp(
      candidate.eventId,
      prior.eventId,
      sync.createdAtByEventId,
    )
      ? candidate.head
      : prior.head;
    const eventId = winsByTimestamp(
      candidate.eventId,
      prior.eventId,
      sync.createdAtByEventId,
    )
      ? candidate.eventId
      : prior.eventId;
    const versionsById = new Map(
      [...prior.versions, ...candidate.versions].map((version) => [
        version.eventId,
        version,
      ]),
    );
    const versions = [...versionsById.values()].sort(
      (left, right) => left.record.revision - right.record.revision,
    );
    const version =
      versions.find((item) => item.eventId === head.currentVersionEventId)
        ?.record ?? null;
    const versionEventId = version ? head.currentVersionEventId : null;
    const matchingAcceptance = [prior, candidate].filter(
      (proposal) =>
        proposal.acceptance?.proposalVersionEventId ===
        head.currentVersionEventId,
    );
    const acceptanceSource = matchingAcceptance.reduce<
      (typeof matchingAcceptance)[number] | null
    >((best, proposal) => {
      if (!proposal.acceptanceEventId) return best;
      if (!best?.acceptanceEventId) return proposal;
      return winsByTimestamp(
        proposal.acceptanceEventId,
        best.acceptanceEventId,
        sync.createdAtByEventId,
      )
        ? proposal
        : best;
    }, null);
    const matchingReceipt = [prior, candidate].filter(
      (proposal) =>
        proposal.receipt?.proposalVersionEventId === head.currentVersionEventId,
    );
    const receiptSource = matchingReceipt.reduce<
      (typeof matchingReceipt)[number] | null
    >((best, proposal) => {
      if (!proposal.receiptEventId) return best;
      if (!best?.receiptEventId) return proposal;
      return winsByTimestamp(
        proposal.receiptEventId,
        best.receiptEventId,
        sync.createdAtByEventId,
      )
        ? proposal
        : best;
    }, null);
    rows.set(candidate.dTag, {
      ...prior,
      eventId,
      head,
      versions,
      version,
      versionEventId,
      acceptance: acceptanceSource?.acceptance ?? null,
      acceptanceEventId: acceptanceSource?.acceptanceEventId ?? null,
      receipt: receiptSource?.receipt ?? null,
      receiptEventId: receiptSource?.receiptEventId ?? null,
    });
  }
  return [...rows.values()];
}

export function mergeBusinessRecords(
  current: BusinessRecords,
  incoming: BusinessRecords,
): BusinessRecords {
  const sync = mergeSyncStates(current.sync, incoming.sync);
  return {
    ...incoming,
    sync,
    loaded: Object.fromEntries(
      Object.keys(incoming.loaded).map((collection) => [
        collection,
        Math.max(
          current.loaded[collection as keyof BusinessRecords["loaded"]] ?? 0,
          incoming.loaded[collection as keyof BusinessRecords["loaded"]] ?? 0,
        ),
      ]),
    ) as BusinessRecords["loaded"],
    truncated: { ...current.truncated, ...incoming.truncated },
    services: mergeDTaggedRows(current.services, incoming.services, sync),
    prospects: mergeDTaggedRows(current.prospects, incoming.prospects, sync),
    proposals: mergeProposalRows(current.proposals, incoming.proposals, sync),
    outreachLists: mergeDTaggedRows(
      current.outreachLists,
      incoming.outreachLists,
      sync,
    ),
    discoveryCampaigns: mergeDTaggedRows(
      current.discoveryCampaigns,
      incoming.discoveryCampaigns,
      sync,
    ),
    qualificationObservations: mergeDTaggedRows(
      current.qualificationObservations,
      incoming.qualificationObservations,
      sync,
    ),
  };
}

type BusinessRecordEventContext = {
  communityId: TenantCommunityId;
  relaySelf: string;
};

export type BusinessRecordEventMerge = {
  records: BusinessRecords;
  requiresFullReload: boolean;
};

function rowWins(
  records: BusinessRecords,
  kind: number,
  dTag: string,
  event: RelayEvent,
): boolean {
  const currentId = records.sync.eventIdByKindAndDTag[String(kind)]?.[dTag];
  if (!currentId) return true;
  const currentAt = records.sync.createdAtByEventId[currentId];
  if (currentAt === undefined) {
    throw new IncompleteBusinessRecordDeltaError(
      "A cached business-record head has no creation timestamp.",
    );
  }
  return businessRecordHeadWins(
    event.created_at,
    event.id,
    currentAt,
    currentId,
  );
}

function rememberEvent(
  sync: BusinessRecordSyncState,
  event: RelayEvent,
  dTag: string,
): BusinessRecordSyncState {
  const createdAtByEventId = {
    ...sync.createdAtByEventId,
    [event.id]: event.created_at,
  };
  const kindKey = String(event.kind);
  const byDTag = {
    ...sync.eventIdByKindAndDTag[kindKey],
  };
  const previousId = byDTag[dTag];
  if (winsByTimestamp(event.id, previousId, createdAtByEventId)) {
    byDTag[dTag] = event.id;
  }
  return {
    version: BUSINESS_RECORD_SYNC_VERSION,
    newestCreatedAtByKind: {
      ...sync.newestCreatedAtByKind,
      [kindKey]: Math.max(
        sync.newestCreatedAtByKind[kindKey] ?? 0,
        event.created_at,
      ),
    },
    eventIdByKindAndDTag: { ...sync.eventIdByKindAndDTag, [kindKey]: byDTag },
    createdAtByEventId,
  };
}

function upsertRow<T extends DTaggedRow>(
  rows: readonly T[],
  kind: number,
  row: T,
  records: BusinessRecords,
  event: RelayEvent,
): T[] {
  const index = rows.findIndex((candidate) => candidate.dTag === row.dTag);
  if (index < 0) return [...rows, row];
  if (!rowWins(records, kind, row.dTag, event)) return [...rows];
  const next = [...rows];
  next[index] = row;
  return next;
}

function eventPriority(kind: number): number {
  if (kind === KIND_PROPOSAL_HEAD) return 0;
  if (kind === KIND_PROPOSAL_VERSION) return 1;
  if (
    kind === KIND_PROPOSAL_ACCEPTANCE ||
    kind === KIND_PROPOSAL_CONVERSION_RECEIPT
  ) {
    return 2;
  }
  return 3;
}

function proposalWithCurrentVersion(
  proposal: BusinessRecords["proposals"][number],
): BusinessRecords["proposals"][number] {
  const version =
    proposal.versions.find(
      (item) => item.eventId === proposal.head.currentVersionEventId,
    )?.record ?? null;
  return {
    ...proposal,
    version,
    versionEventId: version ? proposal.head.currentVersionEventId : null,
    ...(proposal.acceptance?.proposalVersionEventId ===
    proposal.head.currentVersionEventId
      ? {}
      : { acceptance: null, acceptanceEventId: null }),
    ...(proposal.receipt?.proposalVersionEventId ===
    proposal.head.currentVersionEventId
      ? {}
      : { receipt: null, receiptEventId: null }),
  };
}

export function mergeBusinessRecordEvents(
  initial: BusinessRecords,
  inputEvents: readonly RelayEvent[],
  context: BusinessRecordEventContext,
): BusinessRecordEventMerge {
  if (!isBusinessRecordsSyncState(initial.sync)) {
    return { records: initial, requiresFullReload: true };
  }
  const events = [...inputEvents].sort(
    (left, right) =>
      eventPriority(left.kind) - eventPriority(right.kind) ||
      left.created_at - right.created_at ||
      left.id.localeCompare(right.id),
  );
  let records = initial;
  for (const event of events) {
    if (!BUSINESS_RECORD_SYNC_KINDS.some(({ kind }) => kind === event.kind)) {
      continue;
    }
    const dTag = firstTag(event, "d");
    if (!dTag || firstTag(event, "h") !== initial.channelId) {
      return { records: initial, requiresFullReload: true };
    }
    const previousEventId =
      records.sync.eventIdByKindAndDTag[String(event.kind)]?.[dTag];
    if (previousEventId && !rowWins(records, event.kind, dTag, event)) {
      continue;
    }
    if (
      (event.kind === KIND_OUTREACH_LIST_HEAD ||
        event.kind === KIND_DISCOVERY_CAMPAIGN_HEAD ||
        event.kind === KIND_QUALIFY_OBSERVATION_HEAD) &&
      event.pubkey.toLowerCase() !== context.relaySelf.toLowerCase()
    ) {
      continue;
    }
    let patch: Partial<BusinessRecords> | null = null;
    switch (event.kind) {
      case KIND_SERVICE_HEAD: {
        const record = tryParseContent<ServiceHead>(event);
        if (!record || typeof record.serviceId !== "string") break;
        patch = {
          services: upsertRow(
            records.services,
            event.kind,
            { eventId: event.id, dTag, record },
            records,
            event,
          ),
        };
        break;
      }
      case KIND_PROSPECT_HEAD: {
        const record = tryParseContent<ProspectHead>(event);
        if (
          !record ||
          typeof record.prospectId !== "string" ||
          record.prospect?.prospectId !== record.prospectId
        ) {
          break;
        }
        patch = {
          prospects: upsertRow(
            records.prospects,
            event.kind,
            { eventId: event.id, dTag, record },
            records,
            event,
          ),
        };
        break;
      }
      case KIND_PROPOSAL_HEAD: {
        const record = tryParseContent<ProposalHead>(event);
        if (!record || typeof record.proposalId !== "string") break;
        const index = records.proposals.findIndex((row) => row.dTag === dTag);
        const prior = index >= 0 ? records.proposals[index] : null;
        if (prior && !rowWins(records, event.kind, dTag, event)) break;
        const row = proposalWithCurrentVersion({
          ...(prior ?? {
            versions: [],
            version: null,
            versionEventId: null,
            acceptance: null,
            acceptanceEventId: null,
            receipt: null,
            receiptEventId: null,
          }),
          eventId: event.id,
          dTag,
          head: record,
        });
        const proposals = [...records.proposals];
        if (index < 0) proposals.push(row);
        else proposals[index] = row;
        patch = { proposals };
        break;
      }
      case KIND_PROPOSAL_VERSION: {
        const record = tryParseContent<ProposalVersion>(event);
        if (!record || typeof record.proposalId !== "string") break;
        const index = records.proposals.findIndex(
          (row) => row.head.proposalId === record.proposalId,
        );
        if (index < 0) break;
        const proposal = records.proposals[index];
        const versions = new Map(
          proposal.versions.map((version) => [version.eventId, version]),
        );
        versions.set(event.id, { eventId: event.id, record });
        const proposals = [...records.proposals];
        proposals[index] = proposalWithCurrentVersion({
          ...proposal,
          versions: [...versions.values()].sort(
            (left, right) => left.record.revision - right.record.revision,
          ),
        });
        patch = { proposals };
        break;
      }
      case KIND_PROPOSAL_ACCEPTANCE: {
        const record = tryParseContent<ProposalAcceptance>(event);
        if (!record || typeof record.proposalId !== "string") break;
        const index = records.proposals.findIndex(
          (row) => row.head.proposalId === record.proposalId,
        );
        if (index < 0) break;
        const proposal = records.proposals[index];
        if (
          proposal.head.currentVersionEventId !== record.proposalVersionEventId
        ) {
          return { records: initial, requiresFullReload: true };
        }
        const priorId = proposal.acceptanceEventId ?? undefined;
        if (
          priorId &&
          !winsByTimestamp(event.id, priorId, {
            ...records.sync.createdAtByEventId,
            [event.id]: event.created_at,
          })
        ) {
          break;
        }
        const proposals = [...records.proposals];
        proposals[index] = {
          ...proposal,
          acceptance: record,
          acceptanceEventId: event.id,
        };
        patch = { proposals };
        break;
      }
      case KIND_PROPOSAL_CONVERSION_RECEIPT: {
        const record = tryParseContent<ProposalConversionReceipt>(event);
        if (!record || typeof record.proposalId !== "string") break;
        const index = records.proposals.findIndex(
          (row) => row.head.proposalId === record.proposalId,
        );
        if (index < 0) break;
        const proposal = records.proposals[index];
        if (
          proposal.head.currentVersionEventId !== record.proposalVersionEventId
        ) {
          return { records: initial, requiresFullReload: true };
        }
        const priorId = proposal.receiptEventId ?? undefined;
        if (
          priorId &&
          !winsByTimestamp(event.id, priorId, {
            ...records.sync.createdAtByEventId,
            [event.id]: event.created_at,
          })
        ) {
          break;
        }
        const proposals = [...records.proposals];
        proposals[index] = {
          ...proposal,
          receipt: record,
          receiptEventId: event.id,
        };
        patch = { proposals };
        break;
      }
      case KIND_OUTREACH_LIST_HEAD: {
        const parsed = parseOutreachListHead(
          event,
          context.communityId,
          records.channelId,
        );
        if (!parsed) break;
        patch = {
          outreachLists: upsertRow(
            records.outreachLists,
            event.kind,
            parsed,
            records,
            event,
          ),
        };
        break;
      }
      case KIND_DISCOVERY_CAMPAIGN_HEAD: {
        const parsed = parseDiscoveryCampaignHead(
          event,
          context.communityId,
          records.channelId,
        );
        if (!parsed) break;
        patch = {
          discoveryCampaigns: upsertRow(
            records.discoveryCampaigns,
            event.kind,
            parsed,
            records,
            event,
          ),
        };
        break;
      }
      case KIND_QUALIFY_OBSERVATION_HEAD: {
        const parsed = parseQualifyObservationHead(
          event,
          context.communityId,
          records.channelId,
        );
        if (!parsed) break;
        patch = {
          qualificationObservations: upsertRow(
            records.qualificationObservations,
            event.kind,
            parsed,
            records,
            event,
          ),
        };
        break;
      }
    }
    if (!patch) return { records: initial, requiresFullReload: true };
    records = {
      ...records,
      ...patch,
      sync: rememberEvent(records.sync, event, dTag),
    };
  }
  return { records, requiresFullReload: false };
}

export function assertCompleteDeltaPage(
  events: readonly RelayEvent[],
  filters: readonly {
    kinds: number[];
    limit: number;
    since?: number;
    authors?: string[];
    "#h"?: string[];
  }[],
): void {
  const counts = new Map<number, number>();
  for (const event of events) {
    if (!Number.isFinite(event.created_at)) {
      throw new IncompleteBusinessRecordDeltaError(
        "A delta event has no valid creation timestamp.",
      );
    }
    const filter = filters.find(
      (candidate) => candidate.kinds[0] === event.kind,
    );
    if (
      !filter ||
      event.created_at < (filter.since ?? 0) ||
      (filter.authors &&
        !filter.authors.some(
          (author) => author.toLowerCase() === event.pubkey.toLowerCase(),
        )) ||
      (filter["#h"] &&
        !filter["#h"].some((channelId) => firstTag(event, "h") === channelId))
    ) {
      throw new IncompleteBusinessRecordDeltaError(
        "The relay returned an event outside the requested delta filters.",
      );
    }
    const count = (counts.get(event.kind) ?? 0) + 1;
    counts.set(event.kind, count);
    if (count >= filter.limit) {
      throw new IncompleteBusinessRecordDeltaError(
        `The relay delta for kind ${event.kind} filled its page limit.`,
      );
    }
  }
}
