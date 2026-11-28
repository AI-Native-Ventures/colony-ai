import { AGENT_START_STALLED_AFTER_MS } from "@/features/agents/agentStartWatch";
import type { TimelineMessage } from "@/features/messages/types";

import type { AgentPlacement } from "./placementTypes";

export type HomeNoticeKind =
  | "outOfCredit"
  | "startFailure"
  | "macOff"
  | "freeAiBusy"
  | "needsMac"
  | "needsMacDone"
  | "needsMacCancelled";

const NOTICE_TAG = "colony_notice";
const FREE_AI_BUSY_VALUE = "freeAiBusy";
const NEEDS_MAC_VALUE = "needsMac";
const NEEDS_MAC_DONE_VALUE = "needsMacDone";
const NEEDS_MAC_CANCELLED_VALUE = "needsMacCancelled";
const MAC_WAIT_TAG = "mac_wait";

/** The agent's newest "Needs your Mac" notice, waiting or finished. */
export type MacWaitNotice = {
  state: "needsMac" | "needsMacDone" | "needsMacCancelled";
  /** The waiting task's id (tag `mac_wait`), or null when the notice has none. */
  waitId: string | null;
  /** The notice message's event id. Done is that same event, edited. */
  eventId: string;
  createdAt: number;
  /** What the agent needs (waiting) or what it finished (done). */
  text: string;
  need: string;
};

/**
 * The agent's newest notice of the "Needs your Mac" family. Only messages the
 * agent itself wrote count: a tag on anyone else's message must never raise
 * the card. Done is the harness editing the same notice event to carry
 * `needsMacDone`, so the newest notice turning Done is the whole transition.
 */
export function macWaitNotice(
  messages: ReadonlyArray<
    Pick<TimelineMessage, "createdAt" | "pubkey" | "tags"> & {
      id?: string;
      body?: string;
    }
  >,
  agentPubkey: string,
): MacWaitNotice | null {
  let newest: { message: (typeof messages)[number]; state: string } | null =
    null;
  for (const message of messages) {
    if (message.pubkey?.toLowerCase() !== agentPubkey.toLowerCase()) continue;
    const state = message.tags?.find((tag) => tag[0] === NOTICE_TAG)?.[1];
    if (
      state !== NEEDS_MAC_VALUE &&
      state !== NEEDS_MAC_DONE_VALUE &&
      state !== NEEDS_MAC_CANCELLED_VALUE
    ) {
      continue;
    }
    if (!newest || message.createdAt >= newest.message.createdAt) {
      newest = { message, state };
    }
  }
  if (!newest) return null;
  const text = (newest.message.body ?? "").trim();
  return {
    state: newest.state as MacWaitNotice["state"],
    waitId:
      newest.message.tags?.find((tag) => tag[0] === MAC_WAIT_TAG)?.[1] ?? null,
    eventId: newest.message.id ?? "",
    createdAt: newest.message.createdAt,
    text,
    need: text,
  };
}

/**
 * Whether the agent's newest message in the conversation is its tagged
 * "Free AI is busy" notice. The relay's head status does not change for this
 * notice, so the card follows the message: it shows until the agent says
 * something else.
 */
export function freeAiBusyShowing(
  messages: ReadonlyArray<
    Pick<TimelineMessage, "createdAt" | "pubkey" | "tags">
  >,
  agentPubkey: string,
): boolean {
  let newest: (typeof messages)[number] | null = null;
  for (const message of messages) {
    if (message.pubkey?.toLowerCase() !== agentPubkey.toLowerCase()) continue;
    if (!newest || message.createdAt >= newest.createdAt) newest = message;
  }
  return Boolean(
    newest?.tags?.some(
      (tag) => tag[0] === NOTICE_TAG && tag[1] === FREE_AI_BUSY_VALUE,
    ),
  );
}

/**
 * Which card, if any, an agent's conversation shows (plan Task 18).
 *
 * - **Out of credit**: the relay says the cloud agent has no AI credit left.
 * - **Start failure**: the relay gave up waking the cloud machine.
 * - **Mac off**: the agent works on a Mac that is not answering, and this
 *   device cannot start it. This is the way back from an agent that went quiet
 *   with its Mac closed (a guard must not hide the only recovery): the agent
 *   works on the Mac, cloud agents are available, nothing shows the agent
 *   online, a message to it has gone unanswered past the stalled window, and
 *   either this device has no copy of the agent or its own start failed.
 */
export function homeNoticeKind(input: {
  placement: AgentPlacement;
  /** The relay says this account may use cloud agents. */
  cloudAvailable: boolean;
  /** The person owns the agent. */
  owned: boolean;
  /** The agent is online (presence), whatever runs it. */
  online: boolean;
  /** This device keeps a copy of the agent. */
  hasLocalRecord: boolean;
  /** This device tried to start the agent and the conversation says it failed
   * or stalled. */
  localStartFailed: boolean;
  /** Unix seconds of the oldest message to the agent nobody answered, or null. */
  oldestUnansweredAt: number | null;
  nowSeconds: number;
  /** The agent's newest message is its "Free AI is busy" notice. */
  freeAiBusy?: boolean;
  /** The agent's newest "Needs your Mac" notice, when it wrote one. */
  macWait?: MacWaitNotice | null;
}): HomeNoticeKind | null {
  const { placement } = input;
  if (placement.home === "cloud") {
    if (placement.status === "outOfCredit") return "outOfCredit";
    if (placement.status === "failed") return "startFailure";
    if (input.macWait) return input.macWait.state;
    if (input.freeAiBusy) return "freeAiBusy";
    return null;
  }
  if (!input.cloudAvailable || !input.owned || input.online) return null;
  if (input.oldestUnansweredAt === null) return null;
  const waitedMs = (input.nowSeconds - input.oldestUnansweredAt) * 1000;
  if (waitedMs < AGENT_START_STALLED_AFTER_MS) return null;
  if (input.hasLocalRecord && !input.localStartFailed) return null;
  return "macOff";
}
