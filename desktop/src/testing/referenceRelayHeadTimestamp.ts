import {
  KIND_DISCOVERY_CAMPAIGN_HEAD,
  KIND_OUTREACH_LIST_HEAD,
  KIND_PARTY_HEAD,
  KIND_PROPOSAL_HEAD,
  KIND_PROSPECT_HEAD,
  KIND_QUALIFY_OBSERVATION_HEAD,
  KIND_SERVICE_HEAD,
} from "@/features/discovery/businessRecordContract";

/** Match relay_head_event's strictly increasing timestamp for replaceable heads. */
export function referenceRelayHeadTimestamp(
  sourceCreatedAt: number,
  previousCreatedAt: number | undefined,
): number {
  return previousCreatedAt === undefined
    ? sourceCreatedAt
    : Math.max(sourceCreatedAt, previousCreatedAt + 1);
}

type ReferenceRelayEvent = {
  created_at: number;
  pubkey: string;
};

export const REFERENCE_RELAY_OWNED_BUSINESS_HEAD_KINDS = [
  KIND_PARTY_HEAD,
  KIND_SERVICE_HEAD,
  KIND_PROSPECT_HEAD,
  KIND_PROPOSAL_HEAD,
  KIND_OUTREACH_LIST_HEAD,
  KIND_DISCOVERY_CAMPAIGN_HEAD,
  KIND_QUALIFY_OBSERVATION_HEAD,
] as const;

export function isReferenceRelayOwnedBusinessHeadKind(kind: number): boolean {
  return (
    REFERENCE_RELAY_OWNED_BUSINESS_HEAD_KINDS as readonly number[]
  ).includes(kind);
}

/** Apply the reference relay's author and timestamp to a replacement head. */
export function referenceRelayHeadEvent<Event extends ReferenceRelayEvent>(
  event: Event,
  previous: Pick<ReferenceRelayEvent, "created_at"> | null,
  relayPubkey: string | null,
): Event {
  return {
    ...event,
    created_at: referenceRelayHeadTimestamp(
      event.created_at,
      previous?.created_at,
    ),
    pubkey: relayPubkey ?? event.pubkey,
  } as Event;
}

/** Apply relay author and monotonic timestamp rules to a business head. */
export function referenceRelayBusinessHeadEvent<
  Event extends ReferenceRelayEvent & { kind: number },
>(
  event: Event,
  previous: Pick<ReferenceRelayEvent, "created_at"> | null,
  relayPubkey: string | null,
): Event {
  if (!isReferenceRelayOwnedBusinessHeadKind(event.kind)) {
    throw new Error(
      `Unsupported relay-owned business head kind: ${event.kind}`,
    );
  }
  return referenceRelayHeadEvent(event, previous, relayPubkey);
}
