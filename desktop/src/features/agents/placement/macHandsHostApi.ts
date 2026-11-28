import { invokeTauri } from "@/shared/api/tauriTransport";

/** This Mac as the lending setting names it. Made once, kept in app data. */
export type MacDevice = {
  deviceId: string;
  deviceName: string;
};

/**
 * One agent's lending setting, as the placement head says it. `deviceId` is
 * null when the agent does not use a Mac. The native host answers a cloud
 * agent's requests only for entries that name this Mac.
 */
export type MacHandsLendingEntry = {
  agent: string;
  deviceId: string | null;
  deviceName: string | null;
  agentName: string | null;
  generation: number;
};

/** Tauri events the native host emits around every lent call. */
export const MAC_HANDS_CALL_STARTED_EVENT = "mac-hands://call-started";
export const MAC_HANDS_CALL_ENDED_EVENT = "mac-hands://call-ended";

export type MacHandsCallStarted = {
  agent: string;
  tool: string;
  summary: string;
};

export type MacHandsCallEnded = {
  agent: string;
};

/** This Mac's device id and computer name. */
export function getMacHandsDevice(): Promise<MacDevice> {
  return invokeTauri<MacDevice>("mac_hands_device");
}

/**
 * Replaces the lending settings of this community's cloud agents. One call is
 * the whole picture: an agent missing from `entries` is not lent to.
 */
export async function setMacHandsLending(
  entries: readonly MacHandsLendingEntry[],
): Promise<void> {
  await invokeTauri("set_mac_hands_lending", { entries });
}

/**
 * Stop: ends what the agent is running on this Mac and turns lending off in
 * the agent's placement head.
 */
export async function stopMacHands(agent: string): Promise<void> {
  await invokeTauri("mac_hands_stop", { agent });
}
