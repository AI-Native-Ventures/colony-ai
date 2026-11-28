import * as React from "react";

import { useManagedAgentsQuery } from "@/features/agents/hooks";

import { setMacHandsLending } from "./macHandsHostApi";
import { planLendingEntries } from "./macHandsLending";
import {
  getPlacement,
  getPlacementsVersion,
  subscribePlacementsVersion,
} from "./placementStore";

/** First wait before telling the host again after a failed push. */
const RETRY_BASE_MS = 2_000;
/** Longest wait between pushes after repeated failures. */
const RETRY_MAX_MS = 60_000;

/**
 * Tells the native Mac hands host which of this community's cloud agents lend
 * this Mac, so it can answer their requests and send the "hands online"
 * heartbeat. Mounted once in the app shell, which remounts on a community
 * switch: leaving a community pushes an empty picture.
 *
 * A push that fails is repeated with a growing wait, never in a tight loop.
 */
export function useMacHandsLendingSync(): void {
  const managedAgents = useManagedAgentsQuery();
  const placementsVersion = React.useSyncExternalStore(
    subscribePlacementsVersion,
    getPlacementsVersion,
  );
  // The placement store is not React state: its version is the dependency.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  const entries = React.useMemo(
    () =>
      planLendingEntries(
        (managedAgents.data ?? []).map((agent) => ({
          pubkey: agent.pubkey,
          name: agent.name,
        })),
        getPlacement,
      ),
    [managedAgents.data, placementsVersion],
  );
  const key = JSON.stringify(entries);
  const lastPushed = React.useRef<string | null>(null);
  const [retry, setRetry] = React.useState(0);
  const failures = React.useRef(0);

  // `retry` re-runs a failed push.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  React.useEffect(() => {
    // Nothing is lent and nothing ever was: no need to wake the host.
    if (lastPushed.current === null && entries.length === 0) return;
    if (lastPushed.current === key) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void setMacHandsLending(entries).then(
      () => {
        failures.current = 0;
        if (!disposed) lastPushed.current = key;
      },
      (error) => {
        console.warn(
          "[mac-hands] could not update the lending settings",
          error,
        );
        if (disposed) return;
        failures.current += 1;
        const wait = Math.min(
          RETRY_BASE_MS * 2 ** (failures.current - 1),
          RETRY_MAX_MS,
        );
        timer = setTimeout(() => setRetry((count) => count + 1), wait);
      },
    );
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [key, entries, retry]);

  React.useEffect(
    () => () => {
      // The community was left (the shell remounts): nothing is lent here now.
      if (lastPushed.current === null) return;
      void setMacHandsLending([]).catch((error) => {
        console.warn("[mac-hands] could not clear the lending settings", error);
      });
    },
    [],
  );
}
