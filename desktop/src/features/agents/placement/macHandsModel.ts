import type { PlacementStatus } from "./placementTypes";
import type { Home, MacHands, PlacementOp } from "./placementTypes";
import { PlacementRefusal } from "./publishPlacement";

/**
 * The Mac-lending setting of a cloud agent ("Use this Mac when it's on"): the
 * pure parts, kept out of React so the decisions are testable at the seam the
 * screen uses (plan Task 4).
 */

/** Claude Code and Codex agents run on a plan login: they never lend a Mac. */
const PLAN_HARNESSES = new Set(["claude", "codex"]);

/** Whether this agent's harness can borrow a Mac at all. */
export function harnessCanUseMac(runtimeId: string | null | undefined) {
  return !PLAN_HARNESSES.has((runtimeId ?? "").trim());
}

export type MacHandsRowState = {
  /** The row is drawn at all. */
  visible: boolean;
  /** The toggle can be used. */
  enabled: boolean;
  /** Lending is on. */
  on: boolean;
  /** The relay does not know the setting yet: say "Update needed". */
  updateNeeded: boolean;
  /** The Mac's computer name, or "your Mac" when none is known. */
  macName: string;
  /** What the heartbeat says; null while lending is off. */
  connection: "connected" | "off" | null;
};

/**
 * What the row shows. Hidden on the Mac and for plan harnesses. The Mac named
 * is the lending one when lending is on, else this device's.
 */
export function macHandsRowState(input: {
  home: Home;
  runtimeId: string | null | undefined;
  macHands: MacHands | null;
  macOnline: boolean;
  /** The relay refused `setMacHands` as unknown. */
  relayRefusedMacHands: boolean;
  /** This device's own Mac identity, when the host provides one. */
  thisDevice: MacHands | null;
}): MacHandsRowState {
  const visible = input.home === "cloud" && harnessCanUseMac(input.runtimeId);
  const on = input.macHands !== null;
  const updateNeeded = input.relayRefusedMacHands;
  // Turning lending on names this device; with none, it cannot be turned on.
  // Turning it off needs nothing from this device.
  const canChange = on || input.thisDevice !== null;
  return {
    visible,
    enabled: visible && !updateNeeded && canChange,
    on,
    updateNeeded,
    macName:
      input.macHands?.deviceName ?? input.thisDevice?.deviceName ?? "your Mac",
    connection: on ? (input.macOnline ? "connected" : "off") : null,
  };
}

export type FlipPublish = (
  agent: string,
  op: PlacementOp,
  expectedGeneration: number,
  home?: Home,
  cloudModel?: string,
  macHands?: MacHands | null,
) => Promise<void>;

export type FlipResult = {
  /**
   * `on`: lending was turned on with the move. `skipped`: nothing to lend.
   * `update_needed`: an old relay does not know the setting. `failed`: the
   * move stands but lending is still off (`error` says why).
   */
  lending: "on" | "skipped" | "update_needed" | "failed" | "off";
  error?: PlacementRefusal | Error;
};

/**
 * Moves an agent between homes (one owner action).
 *
 * To the cloud from this Mac, lending turns on for this Mac by default (spec
 * 5.1: the agent had the same shell here before, so it is not a new power).
 * That is a second command, `setMacHands`, after `setHome`: the relay accepts
 * it only for a cloud agent, and it does not bump the generation. The move is
 * the user's action and stands even when the second command fails; the caller
 * says so and the row stays there to turn lending on (a guard must not hide
 * the way back).
 *
 * Back to the Mac, lending is turned off first, so the Mac stops announcing
 * itself before the agent is back on it. A failure there propagates and the
 * agent has not moved.
 */
export async function flipHome(input: {
  agent: string;
  to: Home;
  generation: number;
  /** The relay's current lending for this agent. */
  currentMacHands: MacHands | null;
  /** The agent works on this Mac now and this device keeps its record. */
  fromThisMac: boolean;
  runtimeId: string | null | undefined;
  /** This device's Mac identity, when the host provides one. */
  device: MacHands | null;
  publish: FlipPublish;
  /** The placement after the last publish (the head is read again by it). */
  readPlacement: () => { generation: number; status: PlacementStatus | null };
}): Promise<FlipResult> {
  const { agent, to, publish } = input;
  let generation = input.generation;

  if (to === "mac" && input.currentMacHands) {
    await publish(agent, "setMacHands", generation, undefined, undefined, null);
    generation = input.readPlacement().generation;
  }

  await publish(agent, "setHome", generation, to);
  if (to === "mac") return { lending: "off" };

  if (
    !input.fromThisMac ||
    !input.device ||
    !harnessCanUseMac(input.runtimeId)
  ) {
    return { lending: "skipped" };
  }
  const after = input.readPlacement();
  // The relay kept the agent on the Mac (no key uploaded): nothing to lend yet.
  if (after.status === "notCloudReady") return { lending: "skipped" };
  try {
    await publish(
      agent,
      "setMacHands",
      after.generation,
      undefined,
      undefined,
      input.device,
    );
    return { lending: "on" };
  } catch (error) {
    if (error instanceof PlacementRefusal && error.code === "update_needed") {
      return { lending: "update_needed", error };
    }
    return {
      lending: "failed",
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

type TranscriptTool = {
  type: string;
  toolName?: string;
  title?: string;
  buzzToolName?: string | null;
  completedAt?: string | null;
  timestamp?: string;
};

/**
 * Whole minutes since the agent last used the Mac, from its newest `mac__` tool
 * step in the observer transcript; null when it never has.
 */
export function lastMacUseMinutes(
  items: readonly TranscriptTool[],
  nowMs: number,
): number | null {
  let newest: number | null = null;
  for (const item of items) {
    if (item.type !== "tool") continue;
    const onMac = [item.toolName, item.title, item.buzzToolName].some(
      (name) => typeof name === "string" && /^mac__/i.test(name.trim()),
    );
    if (!onMac) continue;
    const at = Date.parse(item.completedAt ?? item.timestamp ?? "");
    if (Number.isNaN(at)) continue;
    if (newest === null || at > newest) newest = at;
  }
  if (newest === null) return null;
  return Math.max(0, Math.floor((nowMs - newest) / 60_000));
}
