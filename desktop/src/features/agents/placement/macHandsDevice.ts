import { useQuery } from "@tanstack/react-query";

import { getMacHandsDevice } from "./macHandsHostApi";
import { readMacHands } from "./placementTypes";
import type { MacHands } from "./placementTypes";

/**
 * This device's Mac identity: the desktop host's `mac_hands_device` command
 * (`getMacHandsDevice`, plan Task 3) returns `{deviceId, deviceName}`. Null when the host has none
 * (an older app, the browser): lending cannot be turned on from this device,
 * and nothing else about the screen depends on it.
 */
export async function readMacHandsDevice(): Promise<MacHands | null> {
  try {
    return readMacHands(await getMacHandsDevice());
  } catch {
    return null;
  }
}

export const macHandsDeviceQueryKey = ["mac-hands-device"] as const;

export function useMacHandsDevice(): MacHands | null {
  return (
    useQuery({
      queryKey: macHandsDeviceQueryKey,
      queryFn: readMacHandsDevice,
      // The id never changes for an install; the name rarely does.
      staleTime: 5 * 60_000,
      retry: false,
    }).data ?? null
  );
}
