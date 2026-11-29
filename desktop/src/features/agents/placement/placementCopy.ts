import {
  CLOUD_MODEL_FREE,
  CLOUD_MODEL_OPENCODE_PREFIX,
  type Home,
  type PlacementStatus,
} from "./placementTypes";

/**
 * The exact words of the cloud agent switch and its cards (plan, Global
 * Constraints). One place, so the header, the settings section and the cards
 * cannot drift apart.
 */
export const HOME_LABELS: Record<Home, string> = {
  mac: "This Mac",
  cloud: "Cloud",
};

export function workingOnLabel(home: Home): string {
  return `Working on: ${HOME_LABELS[home]}`;
}

/** The status badge text. `notCloudReady` has no badge: it has its own line. */
export const STATUS_LABELS: Record<
  Exclude<PlacementStatus, "notCloudReady">,
  string
> = {
  asleep: "Asleep",
  waking: "Waking",
  working: "Working",
  failed: "Could not start",
  outOfCredit: "Out of AI credit",
};

export function statusLabel(
  status: PlacementStatus | null | undefined,
): string | null {
  if (!status || status === "notCloudReady") return null;
  return STATUS_LABELS[status];
}

export function settingsTitle(name: string): string {
  return `Where ${name} works`;
}

export function notCloudReadyMessage(name: string): string {
  return `Open Colony on your Mac once to make ${name} cloud-ready.`;
}

export function macOffMessage(name: string): string {
  return `${name}'s Mac is off. Move ${name} to the cloud?`;
}
export const MAC_OFF_ACTION = "Move to the cloud";

export const OUT_OF_CREDIT_MESSAGE = "Out of AI credit.";
export const FREE_AI_BUSY_MESSAGE = "Free AI is busy right now.";
export const TOP_UP_ACTION = "Top up";
export const MOVE_TO_MAC_ACTION = "Move to This Mac";

export function startFailureMessage(name: string): string {
  return `${name} could not start in the cloud.`;
}
export const TRY_AGAIN_ACTION = "Try again";

export function capMessage(limit: number): string {
  return `You can have ${limit} agents in the cloud during the beta.`;
}

/** The line under the cloud choice: what a cloud agent is doing right now. */
export function cloudStatusLine(
  status: PlacementStatus | null | undefined,
): string | null {
  switch (status) {
    case "asleep":
      return "Wakes when you message";
    case "waking":
      return "Starting up";
    case "working":
      return "Answering now";
    case "failed":
      return "Try again, or move back to This Mac";
    case "outOfCredit":
      return "Top up to keep going";
    default:
      return null;
  }
}

const BRAND_WORDS: Record<string, string> = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  gpt: "GPT",
  mimo: "MiMo",
  vl: "VL",
};

function isOpenCodeModel(modelId: string): boolean {
  return modelId.startsWith(CLOUD_MODEL_OPENCODE_PREFIX);
}

/** "deepseek-v4.1-flash" reads as "DeepSeek V4.1 Flash". */
function prettyModelName(name: string): string {
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (BRAND_WORDS[lower]) return BRAND_WORDS[lower];
      if (/^v\d/.test(lower)) return `V${word.slice(1)}`;
      if (/^\d+b$/.test(lower)) return word.toUpperCase();
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

/**
 * The name of one OpenCode free model: "opencode/big-pickle" is "Big Pickle",
 * "opencode/deepseek-v4.1-flash-free" is "DeepSeek V4.1 Flash". The trailing
 * "free" is dropped: the label already says it is free.
 */
function openCodeModelName(modelId: string): string {
  const id = modelId.slice(CLOUD_MODEL_OPENCODE_PREFIX.length);
  return prettyModelName(id.replace(/-free$/, ""));
}

/**
 * "deepseek/deepseek-v4.1-flash" reads as "DeepSeek V4.1 Flash";
 * `colony-free` as "Free (OpenCode first)"; "opencode/big-pickle" as
 * "OpenCode · Big Pickle".
 */
export function cloudModelLabel(modelId: string): string {
  if (modelId === CLOUD_MODEL_FREE) return "Free (OpenCode first)";
  if (isOpenCodeModel(modelId)) {
    return `OpenCode · ${openCodeModelName(modelId)}`;
  }
  return prettyModelName(modelId.split("/").pop() ?? modelId);
}

/**
 * What the cloud runs an agent with, e.g. "Colony credits · DeepSeek V4.1
 * Flash", or "Free AI · OpenCode · Big Pickle" for a named OpenCode model.
 */
export function cloudSetupLabel(modelId: string | null): string {
  if (modelId === CLOUD_MODEL_FREE) return "Free AI";
  if (modelId && isOpenCodeModel(modelId)) {
    return `Free AI · OpenCode · ${openCodeModelName(modelId)}`;
  }
  return modelId
    ? `Colony credits · ${cloudModelLabel(modelId)}`
    : "Colony credits";
}

/**
 * Cloud brain, Mac hands: the exact words (plan, Global Constraints). `name` is
 * the agent's name, `mac` the Mac's computer name.
 */
export const MAC_HANDS_TITLE = "Use this Mac when it's on";
export const NEW_BADGE = "New";

export function macHandsBody(name: string, mac: string): string {
  return `${name} can open your files and programs on ${mac} while Colony is open on it. Only your messages can make it.`;
}

export const MAC_CONNECTED = "Mac connected";
export const MAC_IS_OFF = "Mac is off";
/** The old relay does not know the lending setting yet. */
export const UPDATE_NEEDED = "Update needed";

export function usedItAgoLine(name: string, minutes: number): string {
  return `${name} used it ${minutes} min ago`;
}

export function cloudUntilMacBackLine(name: string): string {
  return `${name} works on its cloud computer until your Mac is back`;
}

/** The flip worked but lending could not be turned on in the same step. */
export function macHandsLendingFailedMessage(name: string): string {
  return `${name} moved to the cloud, but "${MAC_HANDS_TITLE}" is still off. You can turn it on below.`;
}

export const NEEDS_MAC_TITLE = "Needs your Mac";
export const NEEDS_MAC_PROMISE = "I'll finish this when your Mac is back.";
export const CANCEL_ACTION = "Cancel";
export const NOTIFY_ME_ACTION = "Notify me";
export const DONE_TITLE = "Done";
export const CANCELLED_TITLE = "Cancelled";
/** The one line the owner's Cancel message says (contract U1). */
export const CANCEL_MESSAGE_TEXT = "Cancel this, please.";
export const CANCEL_FAILED_MESSAGE = "Could not cancel. Try again.";

export function macBackAtLine(time: string): string {
  return `Your Mac came back at ${time}.`;
}

/** The step label for a tool that ran on the lending Mac. */
export function stepOnMac(mac: string): string {
  return `on ${mac}`;
}
export const STEP_ON_YOUR_MAC = "on your Mac";
/** The step label for any other tool of a cloud agent. */
export function stepInTheCloud(): string {
  return "in the cloud";
}
