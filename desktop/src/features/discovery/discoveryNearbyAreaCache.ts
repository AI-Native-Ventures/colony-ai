import type { DiscoveryLocation } from "./discoveryLocation";

/**
 * Caps memory used by the derived nearest-place orderings. Sized above the
 * number of distinct places a busy owner searches, so opening Discovery with
 * dozens of campaigns reuses one ordering per place instead of rescanning
 * every South African place for each campaign.
 */
export const MAX_CACHED_NEARBY_AREA_SELECTIONS = 64;

/**
 * Orderings are keyed by the place's value, not its object identity: every
 * stored campaign carries its own copy of the chosen place, so an identity key
 * missed for each campaign and froze the app while Discovery opened.
 */
const nearbyAreasBySelection = new Map<string, readonly DiscoveryLocation[]>();

function selectionKey(selection: DiscoveryLocation): string {
  return JSON.stringify([
    selection.countryCode ?? null,
    selection.label ?? null,
    selection.region ?? null,
    selection.kind ?? null,
    selection.latitude ?? null,
    selection.longitude ?? null,
  ]);
}

export function cachedNearbyAreas(
  selection: DiscoveryLocation,
): readonly DiscoveryLocation[] | null {
  const key = selectionKey(selection);
  const areas = nearbyAreasBySelection.get(key);
  if (!areas) return null;
  nearbyAreasBySelection.delete(key);
  nearbyAreasBySelection.set(key, areas);
  return areas;
}

export function cacheNearbyAreas(
  selection: DiscoveryLocation,
  areas: readonly DiscoveryLocation[],
): void {
  const key = selectionKey(selection);
  nearbyAreasBySelection.delete(key);
  nearbyAreasBySelection.set(key, areas);
  while (nearbyAreasBySelection.size > MAX_CACHED_NEARBY_AREA_SELECTIONS) {
    const oldest = nearbyAreasBySelection.keys().next().value;
    if (oldest === undefined) return;
    nearbyAreasBySelection.delete(oldest);
  }
}

/** Drops derived ordering when the active community changes. */
export function resetDiscoveryNearbyAreaCache(): void {
  nearbyAreasBySelection.clear();
}
