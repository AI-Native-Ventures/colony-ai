import { normalizePubkey } from "@/shared/lib/pubkey";

import type { MacHandsLendingEntry } from "./macHandsHostApi";
import type { AgentPlacement } from "./placementTypes";

type AgentRef = { pubkey: string; name: string };

/**
 * The lending setting inside a placement, read tolerantly: the relay adds
 * `macHands` to the head in step with this code, and an older head simply has
 * none, which means "no Mac".
 */
function macHandsOf(
  placement: AgentPlacement,
): { deviceId: string; deviceName: string | null } | null {
  const raw = (
    placement as AgentPlacement & {
      macHands?: { deviceId?: unknown; deviceName?: unknown } | null;
    }
  ).macHands;
  if (!raw || typeof raw.deviceId !== "string" || raw.deviceId === "") {
    return null;
  }
  return {
    deviceId: raw.deviceId,
    deviceName: typeof raw.deviceName === "string" ? raw.deviceName : null,
  };
}

/**
 * The lending settings to hand the native host: one entry per cloud agent of
 * this Mac. An agent that works on the Mac is not listed (nothing to lend), and
 * an agent in the cloud without a Mac is listed with no device so the host can
 * tell a turn-off has landed. Sorted, so equal pictures compare equal.
 */
export function planLendingEntries(
  agents: readonly AgentRef[],
  placementOf: (pubkey: string) => AgentPlacement,
): MacHandsLendingEntry[] {
  const entries: MacHandsLendingEntry[] = [];
  const seen = new Set<string>();
  for (const agent of agents) {
    const pubkey = normalizePubkey(agent.pubkey);
    if (!pubkey || seen.has(pubkey)) continue;
    seen.add(pubkey);
    const placement = placementOf(pubkey);
    if (placement.home !== "cloud") continue;
    const macHands = macHandsOf(placement);
    entries.push({
      agent: pubkey,
      deviceId: macHands?.deviceId ?? null,
      deviceName: macHands?.deviceName ?? null,
      agentName: agent.name,
      generation: placement.generation,
    });
  }
  return entries.sort((a, b) => a.agent.localeCompare(b.agent));
}
