import {
  hasOnlyKeys,
  isObject,
  isValidRelayHead,
  oneTagValue,
  parseJson,
  pick,
  readNumber,
} from "@/features/cofounder/cofounderRecords";
import type { RelayEvent } from "@/shared/api/types";
import { KIND_AGENT_PLACEMENT_HEAD } from "@/shared/constants/kinds";
import { normalizePubkey } from "@/shared/lib/pubkey";

export {
  KIND_AGENT_PLACEMENT_ACTION,
  KIND_AGENT_PLACEMENT_HEAD,
} from "@/shared/constants/kinds";

/** Where an agent works. */
export type Home = "mac" | "cloud";

/**
 * The cloud model value that means "free AI first": OpenCode's free model,
 * then the free models on the Colony gateway. The default for new cloud
 * agents. Mirrors the relay's `colony-free`.
 */
export const CLOUD_MODEL_FREE = "colony-free";

/**
 * A cloud model value that names one of OpenCode's free models, as
 * `opencode/<id>`. The relay lists them from OpenCode's own model list.
 */
export const CLOUD_MODEL_OPENCODE_PREFIX = "opencode/";

/** The relay's word for what a cloud agent is doing. `null` on the Mac. */
export type PlacementStatus =
  | "asleep"
  | "waking"
  | "working"
  | "failed"
  | "outOfCredit"
  | "notCloudReady";

/** The commands an owner can send for an agent. */
export type PlacementOp =
  | "setHome"
  | "retryWake"
  | "setCloudModel"
  | "setMacHands";

/**
 * The Mac an agent in the cloud may borrow (plan, Shared interfaces).
 * `deviceId` is 1 to 64 of letters, digits and "-"; `deviceName` is the Mac's
 * computer name, 1 to 80 characters.
 */
export type MacHands = {
  deviceId: string;
  deviceName: string;
};

const MAC_DEVICE_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const MAC_DEVICE_NAME_MAX = 80;

/** A `MacHands` value, or null when `value` is not exactly one. */
export function readMacHands(value: unknown): MacHands | null {
  if (!isObject(value) || !hasOnlyKeys(value, ["deviceId", "deviceName"])) {
    return null;
  }
  const deviceId = pick(value, "deviceId");
  const deviceName = pick(value, "deviceName");
  if (
    typeof deviceId !== "string" ||
    !MAC_DEVICE_ID_PATTERN.test(deviceId) ||
    typeof deviceName !== "string" ||
    deviceName.length === 0 ||
    deviceName.length > MAC_DEVICE_NAME_MAX
  ) {
    return null;
  }
  return { deviceId, deviceName };
}

export type AgentPlacement = {
  home: Home;
  /** Compare-and-swap counter. Absence of a head is generation 0. */
  generation: number;
  status: PlacementStatus | null;
  /** The relay holds this agent's key and config, so it can run in the cloud. */
  cloudReady: boolean;
  cloudModel: string | null;
  /** Config snapshot version the relay holds. 0 when none. */
  configVersion: number;
  /** The Mac this cloud agent may borrow, or null when lending is off. */
  macHands: MacHands | null;
  /** The lending Mac's heartbeat is current (relay `macOnline`). */
  macOnline: boolean;
};

/** An agent no placement head exists for: it works on the Mac. */
export const MAC_PLACEMENT: AgentPlacement = Object.freeze({
  home: "mac",
  generation: 0,
  status: null,
  cloudReady: false,
  cloudModel: null,
  configVersion: 0,
  macHands: null,
  macOnline: false,
});

export type ParsedPlacementHead = {
  agent: string;
  owner: string;
  placement: AgentPlacement;
};

const STATUSES = new Set<PlacementStatus>([
  "asleep",
  "waking",
  "working",
  "failed",
  "outOfCredit",
  "notCloudReady",
]);
const PUBKEY_PATTERN = /^[0-9a-f]{64}$/i;
const HEAD_KEYS = [
  "schema",
  "agent",
  "owner",
  "home",
  "generation",
  "cloudReady",
  "configVersion",
  "cloudModel",
  "status",
  "updatedAt",
  "macHands",
  "macOnline",
] as const;

/** The `d` tag of an agent's placement head: its pubkey, lowercased. */
export function placementDTag(agentPubkey: string): string {
  return normalizePubkey(agentPubkey);
}

/**
 * Reads one relay-signed placement head (kind 30682). Anything that is not
 * exactly the contract, or not signed by the relay, is ignored: a head the
 * desktop cannot vouch for must never move an agent between homes.
 */
export function parsePlacementHead(
  event: RelayEvent,
  relaySelfPubkey: string,
): ParsedPlacementHead | null {
  if (!isValidRelayHead(event, relaySelfPubkey, KIND_AGENT_PLACEMENT_HEAD)) {
    return null;
  }
  const content = parseJson(event.content);
  if (!isObject(content) || !hasOnlyKeys(content, HEAD_KEYS)) return null;

  const agent = pick(content, "agent");
  const owner = pick(content, "owner");
  const home = pick(content, "home");
  const generation = readNumber(content, "generation");
  const configVersion = readNumber(content, "configVersion");
  const updatedAt = readNumber(content, "updatedAt");
  const cloudReady = pick(content, "cloudReady");
  const cloudModel = pick(content, "cloudModel") ?? null;
  const status = pick(content, "status") ?? null;
  // Both are absent on an old relay's head: lending off, Mac not online.
  const rawMacHands = pick(content, "macHands") ?? null;
  const macHands = rawMacHands === null ? null : readMacHands(rawMacHands);
  const rawMacOnline = pick(content, "macOnline") ?? false;
  if (
    (rawMacHands !== null && macHands === null) ||
    typeof rawMacOnline !== "boolean"
  ) {
    return null;
  }
  if (
    pick(content, "schema") !== 1 ||
    typeof agent !== "string" ||
    !PUBKEY_PATTERN.test(agent) ||
    typeof owner !== "string" ||
    !PUBKEY_PATTERN.test(owner) ||
    (home !== "mac" && home !== "cloud") ||
    generation === null ||
    configVersion === null ||
    updatedAt === null ||
    typeof cloudReady !== "boolean" ||
    (cloudModel !== null && typeof cloudModel !== "string") ||
    (status !== null &&
      (typeof status !== "string" || !STATUSES.has(status as PlacementStatus)))
  ) {
    return null;
  }
  if (oneTagValue(event, "d") !== placementDTag(agent)) return null;
  return {
    agent: normalizePubkey(agent),
    owner: normalizePubkey(owner),
    placement: {
      home,
      generation,
      status: status as PlacementStatus | null,
      cloudReady,
      cloudModel,
      configVersion,
      macHands,
      macOnline: rawMacOnline,
    },
  };
}

/**
 * The newest placement per agent among `events`. Newest means the highest
 * generation: the relay orders placements by generation, not by the clock.
 * `setMacHands` does not bump the generation, so among heads of one generation
 * the later `created_at` wins (the head is rewritten in place, and the Mac
 * heartbeat state rides on it).
 */
export function pickNewestPlacements(
  events: readonly RelayEvent[],
  relaySelfPubkey: string,
): Map<string, AgentPlacement> {
  const newest = new Map<string, AgentPlacement>();
  const newestAt = new Map<string, number>();
  for (const event of events) {
    const parsed = parsePlacementHead(event, relaySelfPubkey);
    if (!parsed) continue;
    const known = newest.get(parsed.agent);
    const generation = parsed.placement.generation;
    const newer =
      !known ||
      generation > known.generation ||
      (generation === known.generation &&
        event.created_at >= (newestAt.get(parsed.agent) ?? 0));
    if (newer) {
      newest.set(parsed.agent, parsed.placement);
      newestAt.set(parsed.agent, event.created_at);
    }
  }
  return newest;
}
