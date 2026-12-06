import type { RelayEvent } from "@/shared/api/types";
import {
  businessRecordHeadWins,
  firstTag,
  KIND_PROPOSAL_CONVERSION_RECEIPT,
} from "@/features/discovery/businessRecordContract";
import { isReferenceRelayOwnedBusinessHeadKind } from "./referenceRelayHeadTimestamp";

export function isReferenceBusinessCoordinateReplaceableKind(
  kind: number,
): boolean {
  return (
    isReferenceRelayOwnedBusinessHeadKind(kind) ||
    kind === KIND_PROPOSAL_CONVERSION_RECEIPT
  );
}

/** Applies the relay's replaceable-head winner rule to the reference store. */
export function upsertReferenceBusinessHead(
  events: RelayEvent[],
  event: RelayEvent,
  replaceCoordinate: boolean,
): boolean {
  const dTag = firstTag(event, "d");
  if (replaceCoordinate && dTag) {
    const index = events.findIndex(
      (candidate) =>
        candidate.kind === event.kind && firstTag(candidate, "d") === dTag,
    );
    if (index >= 0) {
      const previous = events[index];
      if (
        !businessRecordHeadWins(
          event.created_at,
          event.id,
          previous.created_at,
          previous.id,
        )
      ) {
        return false;
      }
      events[index] = event;
      return true;
    }
    events.push(event);
    return true;
  }

  if (events.some((candidate) => candidate.id === event.id)) return false;
  events.push(event);
  return true;
}

function isRelayEvent(value: unknown): value is RelayEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const event = value as Record<string, unknown>;
  return (
    typeof event.id === "string" &&
    typeof event.pubkey === "string" &&
    Number.isSafeInteger(event.kind) &&
    Number.isSafeInteger(event.created_at) &&
    Array.isArray(event.tags) &&
    event.tags.every(
      (tag) =>
        Array.isArray(tag) && tag.every((part) => typeof part === "string"),
    ) &&
    typeof event.content === "string" &&
    typeof event.sig === "string"
  );
}

/** Serialize the mock relay's business records for reuse after a page reload. */
export function serializeReferenceBusinessRecordEvents(
  eventsByChannel: ReadonlyMap<string, readonly RelayEvent[]>,
): string {
  return JSON.stringify([...eventsByChannel.entries()]);
}

/** Restore relay events over the static fixture, keeping the newest head per d-tag. */
export function restoreReferenceBusinessRecordEvents(
  eventsByChannel: Map<string, RelayEvent[]>,
  serialized: string | null,
): void {
  if (!serialized) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;

  for (const entry of parsed) {
    if (
      !Array.isArray(entry) ||
      typeof entry[0] !== "string" ||
      !Array.isArray(entry[1])
    ) {
      continue;
    }
    const channelId = entry[0];
    const events = eventsByChannel.get(channelId) ?? [];
    eventsByChannel.set(channelId, events);
    for (const event of entry[1]) {
      if (!isRelayEvent(event)) continue;
      upsertReferenceBusinessHead(
        events,
        event,
        isReferenceBusinessCoordinateReplaceableKind(event.kind),
      );
    }
  }
}
