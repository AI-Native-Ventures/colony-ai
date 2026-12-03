import * as React from "react";
import { useQueries } from "@tanstack/react-query";
import {
  contactWhatsAppStatus,
  type WhatsAppContact,
} from "./whatsappOutreachModels";
import {
  useWhatsAppBatchesQuery,
  useWhatsAppContactsQuery,
  useWhatsAppRelayUrl,
  useWhatsAppStatusQuery,
  retryWhatsAppQuery,
  whatsappOutreachQueryKeys,
} from "./whatsappOutreachQueries";
import { loadWhatsAppBatch } from "./whatsappOutreachApi";

function sameBatchLeadIndex(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left.size !== right.size) return false;
  const leftEntries = left.entries();
  const rightEntries = right.entries();
  while (true) {
    const leftEntry = leftEntries.next();
    const rightEntry = rightEntries.next();
    if (leftEntry.done || rightEntry.done) {
      return leftEntry.done === rightEntry.done;
    }
    if (
      leftEntry.value[0] !== rightEntry.value[0] ||
      leftEntry.value[1] !== rightEntry.value[1]
    ) {
      return false;
    }
  }
}

export function useWhatsAppLeadData() {
  const statusQuery = useWhatsAppStatusQuery();
  const relayUrl = useWhatsAppRelayUrl();
  const connected = statusQuery.data?.connected === true;
  const contactsQuery = useWhatsAppContactsQuery(connected);
  const pendingBatchesQuery = useWhatsAppBatchesQuery("pending", connected);
  const approvedBatchesQuery = useWhatsAppBatchesQuery("approved", connected);
  const batchIds = [
    ...(pendingBatchesQuery.data ?? []),
    ...(approvedBatchesQuery.data ?? []),
  ].map((batch) => batch.batchId);
  const batchDetails = useQueries({
    queries: batchIds.map((batchId) => ({
      enabled: relayUrl !== null,
      queryKey: whatsappOutreachQueryKeys.batch(relayUrl, batchId),
      queryFn: async () => {
        if (!relayUrl)
          throw new Error("The active community relay is missing.");
        return loadWhatsAppBatch(relayUrl, batchId);
      },
      staleTime: 45_000,
      retry: retryWhatsAppQuery,
    })),
  });
  const nextBatchIdByLeadId = new Map(
    batchDetails.flatMap((query) =>
      (query.data?.rows ?? [])
        .filter((row) => ["ready", "sending", "held"].includes(row.state))
        .flatMap((row) => {
          if (!row.leadId) return [];
          return query.data ? [[row.leadId, query.data.batchId] as const] : [];
        }),
    ),
  );
  const stableBatchIndex = React.useRef<{
    batchIdByLeadId: Map<string, string>;
    inBatchLeadIds: Set<string>;
  }>({
    batchIdByLeadId: new Map(),
    inBatchLeadIds: new Set(),
  });
  if (
    !sameBatchLeadIndex(
      stableBatchIndex.current.batchIdByLeadId,
      nextBatchIdByLeadId,
    )
  ) {
    stableBatchIndex.current = {
      batchIdByLeadId: nextBatchIdByLeadId,
      inBatchLeadIds: new Set(nextBatchIdByLeadId.keys()),
    };
  }
  const { batchIdByLeadId, inBatchLeadIds } = stableBatchIndex.current;

  return { statusQuery, contactsQuery, inBatchLeadIds, batchIdByLeadId };
}

export function findWhatsAppContactForLead(
  leadId: string,
  contacts: readonly WhatsAppContact[],
): WhatsAppContact | null {
  return contacts.find((contact) => contact.leadId === leadId) ?? null;
}

export function getWhatsAppLeadStatus(
  contact: WhatsAppContact | null,
  inBatch: boolean,
) {
  return contactWhatsAppStatus({
    optedOut: contact?.optedOut ?? false,
    replied: Boolean(contact?.lastInboundAt || contact?.stage === "replied"),
    sent: Boolean(
      contact &&
        contact.stage !== "not_on_whatsapp" &&
        (contact.lastContactedAt ||
          contact.lastOutboundState ||
          contact.stage !== "none"),
    ),
    inBatch,
  });
}
