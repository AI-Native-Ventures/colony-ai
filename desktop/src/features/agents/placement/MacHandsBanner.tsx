import { listen } from "@tauri-apps/api/event";
import * as React from "react";

import { useManagedAgentsQuery } from "@/features/agents/hooks";
import { UserAvatar } from "@/shared/ui/UserAvatar";

import {
  MAC_HANDS_CALL_ENDED_EVENT,
  MAC_HANDS_CALL_STARTED_EVENT,
  stopMacHands,
} from "./macHandsHostApi";
import type { MacHandsCallEnded, MacHandsCallStarted } from "./macHandsHostApi";
import { reduceMacHandsCalls } from "./macHandsCalls";
import type { MacHandsActivity, MacHandsCallEvent } from "./macHandsCalls";

/**
 * Follows the native host's call events: which cloud agents are using this Mac
 * right now, oldest first.
 */
export function useMacHandsActivity(): MacHandsActivity[] {
  const [activity, dispatch] = React.useReducer(
    (state: MacHandsActivity[], event: MacHandsCallEvent) =>
      reduceMacHandsCalls(state, event),
    [],
  );

  React.useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    void (async () => {
      try {
        const started = await listen<MacHandsCallStarted>(
          MAC_HANDS_CALL_STARTED_EVENT,
          (event) =>
            dispatch({
              type: "started",
              agent: event.payload.agent,
              summary: event.payload.summary,
            }),
        );
        const ended = await listen<MacHandsCallEnded>(
          MAC_HANDS_CALL_ENDED_EVENT,
          (event) => dispatch({ type: "ended", agent: event.payload.agent }),
        );
        if (disposed) {
          started();
          ended();
          return;
        }
        unlisteners.push(started, ended);
      } catch {
        // Not running inside the desktop app (a plain browser): nothing lends
        // a Mac there, so there is nothing to show.
      }
    })();
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, []);

  return activity;
}

/**
 * "Scout is using this Mac" with a Stop button, shown while a cloud agent runs
 * something on this Mac. Always visible while a call runs; Stop ends the
 * command and turns lending off for that agent.
 */
export function MacHandsBanner() {
  const activity = useMacHandsActivity();
  const managedAgents = useManagedAgentsQuery();
  const [stopping, setStopping] = React.useState<string | null>(null);
  const current = activity[0];

  const agentName = React.useMemo(() => {
    if (!current) return "";
    const match = (managedAgents.data ?? []).find(
      (agent) => agent.pubkey.toLowerCase() === current.agent,
    );
    return match?.name ?? "Your agent";
  }, [current, managedAgents.data]);

  if (!current) return null;

  const onStop = async () => {
    setStopping(current.agent);
    try {
      await stopMacHands(current.agent);
    } catch (error) {
      console.warn("[mac-hands] could not stop the agent", error);
    } finally {
      setStopping(null);
    }
  };

  return (
    <div
      className="pointer-events-none fixed inset-x-0 top-20 z-50 flex justify-center px-4"
      data-testid="mac-hands-banner"
    >
      <div
        className="pointer-events-auto flex h-[3.25rem] max-w-full items-center gap-3 rounded-2xl bg-foreground py-0 pl-3.5 pr-2 text-background shadow-lg"
        role="status"
      >
        <UserAvatar
          avatarUrl={null}
          displayName={agentName}
          pubkey={current.agent}
          shape="squircle"
          size="sm"
        />
        <span className="shrink-0 text-sm font-extrabold">
          {`${agentName} is using this Mac`}
        </span>
        <span
          className="min-w-0 truncate text-sm font-medium opacity-75"
          data-testid="mac-hands-banner-summary"
        >
          {current.summary}
        </span>
        <button
          className="h-9 shrink-0 rounded-lg bg-background px-4 text-sm font-extrabold text-foreground disabled:opacity-60"
          data-testid="mac-hands-banner-stop"
          disabled={stopping === current.agent}
          onClick={() => void onStop()}
          type="button"
        >
          Stop
        </button>
      </div>
    </div>
  );
}
