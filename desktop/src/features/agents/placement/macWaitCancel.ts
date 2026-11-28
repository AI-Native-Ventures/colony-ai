import { relayClient } from "@/shared/api/relayClient";
import { signRelayEvent } from "@/shared/api/tauri";
import type { RelayEvent } from "@/shared/api/types";
import { KIND_STREAM_MESSAGE } from "@/shared/constants/kinds";

import { CANCEL_MESSAGE_TEXT } from "./placementCopy";

/**
 * Cancel on a "Needs your Mac" card is an ordinary owner chat message (contract
 * U1): a direct reply to the notice, addressed to the agent so a sleeping
 * machine wakes, tagged with the action and the waiting task. The harness then
 * cancels the wait and edits the notice to `needsMacCancelled`. No relay route
 * is involved, so it works from any device.
 */
export function buildCancelMacWaitEvent(input: {
  channelId: string;
  noticeEventId: string;
  agent: string;
  waitId: string;
}) {
  return {
    kind: KIND_STREAM_MESSAGE,
    content: CANCEL_MESSAGE_TEXT,
    tags: [
      ["h", input.channelId],
      ["e", input.noticeEventId, "", "reply"],
      ["p", input.agent.toLowerCase()],
      ["colony_action", "cancelMacWait"],
      ["mac_wait", input.waitId],
    ],
  };
}

export type MacWaitCancellerDeps = {
  sign: (input: {
    kind: number;
    content: string;
    tags: string[][];
  }) => Promise<RelayEvent>;
  publish: (event: RelayEvent) => Promise<unknown>;
};

/** Builds the function that sends one Cancel. A failed publish propagates. */
export function createMacWaitCanceller(deps: MacWaitCancellerDeps) {
  return async function cancel(
    input: Parameters<typeof buildCancelMacWaitEvent>[0],
  ): Promise<void> {
    const event = await deps.sign(buildCancelMacWaitEvent(input));
    await deps.publish(event);
  };
}

export const cancelMacWait = createMacWaitCanceller({
  sign: signRelayEvent,
  publish: (event) =>
    relayClient.publishEvent(
      event,
      "Timed out cancelling the task.",
      "Failed to cancel the task.",
    ),
});
