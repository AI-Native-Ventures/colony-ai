import * as React from "react";

import {
  useAcpRuntimesQuery,
  useManagedAgentsQuery,
  useRelayAgentsQuery,
} from "@/features/agents/hooks";
import { useIdentityQuery } from "@/shared/api/hooks";
import { normalizePubkey } from "@/shared/lib/pubkey";

import { useCloudCapabilities } from "./cloudQueries";
import { useMacHandsDevice } from "./macHandsDevice";
import { flipHome, macHandsRowState } from "./macHandsModel";
import type { FlipPublish, MacHandsRowState } from "./macHandsModel";
import {
  capMessage,
  cloudModelLabel,
  cloudSetupLabel,
  macHandsLendingFailedMessage,
  notCloudReadyMessage,
  statusLabel,
} from "./placementCopy";
import { usePlacement } from "./placementQueries";
import {
  getPlacement,
  noteRelayRefusedMacHands,
  relayRefusedMacHands,
} from "./placementStore";
import { classifyPlacementError, publishPlacement } from "./publishPlacement";
import type { AgentPlacement, Home } from "./placementTypes";

/** What the switch for one agent needs to draw itself and to act. */
export type AgentHomeModel = {
  /** The person owns this agent and the switch applies to it. */
  show: boolean;
  owned: boolean;
  /** The agent's pubkey, lowercased; empty when none. */
  pubkey: string;
  /** This device keeps a copy of the agent. */
  hasLocalRecord: boolean;
  /** The relay says this account may use cloud agents. */
  cloudAvailable: boolean;
  name: string;
  placement: AgentPlacement;
  /** The harness this agent uses on the Mac, e.g. "Claude Code". */
  macLabel: string | null;
  /** What the cloud runs it with, e.g. "Colony credits · DeepSeek V4.1 Flash". */
  cloudLabel: string;
  /** The cloud models the relay offers, and the one in use. */
  cloudModels: { id: string; label: string }[];
  cloudModelId: string | null;
  /** The relay holds no key for this agent: it must be opened on its Mac. */
  notCloudReady: boolean;
  status: string | null;
  pending: boolean;
  /** A plain sentence about the last attempt, or null. */
  message: string | null;
  /** "Use this Mac when it's on": what the row shows. */
  macHands: MacHandsRowState;
  /** Turns lending on for this Mac, or off. */
  setMacHands: (on: boolean) => Promise<void>;
  choose: (home: Home) => Promise<void>;
  chooseModel: (model: string) => Promise<void>;
  retryWake: () => Promise<void>;
};

/**
 * Where one agent works and how to move it (spec 5.5). The agent's owner only:
 * an agent of this Mac, or one the relay lists as owned by this account. The
 * switch is offered while the relay says this account may use cloud agents, and
 * stays for an agent already in the cloud so it can always be moved back.
 */
export function useAgentHome(
  pubkey: string | null | undefined,
): AgentHomeModel {
  const key = pubkey ? normalizePubkey(pubkey) : "";
  const placement = usePlacement(key);
  const { capabilities, available } = useCloudCapabilities();
  const identity = useIdentityQuery().data?.pubkey;
  const managed = useManagedAgentsQuery().data?.find(
    (candidate) => normalizePubkey(candidate.pubkey) === key,
  );
  const relayAgent = useRelayAgentsQuery().data?.find(
    (candidate) => normalizePubkey(candidate.pubkey) === key,
  );
  const runtimes = useAcpRuntimesQuery().data;
  const device = useMacHandsDevice();

  const localHere = managed?.backend.type === "local";
  const me = identity ? normalizePubkey(identity) : null;
  const ownedElsewhere =
    Boolean(me) &&
    relayAgent?.ownerPubkey != null &&
    normalizePubkey(relayAgent.ownerPubkey) === me;
  const owned = Boolean(key) && (localHere || ownedElsewhere);
  const name = managed?.name ?? relayAgent?.name ?? "this agent";

  const [pending, setPending] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  // A message belongs to the agent it was about.
  React.useEffect(() => {
    void key;
    setMessage(null);
  }, [key]);

  const macLabel = React.useMemo(() => {
    if (!managed) return null;
    const runtimeId = managed.runningRuntimeId ?? managed.runtime;
    return runtimes?.find((runtime) => runtime.id === runtimeId)?.label ?? null;
  }, [managed, runtimes]);

  const cloudModelId = placement.cloudModel ?? capabilities.defaultModel;
  const cloudModels = React.useMemo(
    () =>
      capabilities.models.map((id) => ({
        id,
        label: cloudModelLabel(id),
      })),
    [capabilities.models],
  );
  const cloudLabel = cloudSetupLabel(cloudModelId);
  const notCloudReady =
    placement.status === "notCloudReady" ||
    (!placement.cloudReady && !localHere);

  const runtimeId = managed?.runningRuntimeId ?? managed?.runtime ?? null;
  const macHands = macHandsRowState({
    home: placement.home,
    runtimeId,
    macHands: placement.macHands,
    macOnline: placement.macOnline,
    relayRefusedMacHands: relayRefusedMacHands(),
    thisDevice: device,
  });

  // An old relay refuses the Mac commands as unknown: remember it, so the row
  // says "Update needed" instead of failing on every try.
  const publish: FlipPublish = async (...args) => {
    try {
      await publishPlacement(...args);
    } catch (error) {
      const refusal = classifyPlacementError(error);
      if (refusal.code === "update_needed") noteRelayRefusedMacHands();
      throw refusal;
    }
  };

  async function run(work: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setMessage(null);
    try {
      await work();
    } catch (error) {
      const refusal = classifyPlacementError(error);
      if (refusal.code === "cloud_limit" && refusal.limit !== null) {
        setMessage(capMessage(refusal.limit));
      } else if (refusal.code === "generation_conflict") {
        setMessage(`${name} was just moved. This is where ${name} works now.`);
      } else if (refusal.code === "not_cloud_ready") {
        setMessage(notCloudReadyMessage(name));
      } else if (refusal.code === "not_allowed") {
        setMessage("Cloud agents are not available for this account.");
      } else if (refusal.code === "update_needed") {
        // The row says so; no relay text for the person to read.
        setMessage(null);
      } else {
        setMessage(refusal.message);
      }
    } finally {
      setPending(false);
    }
  }

  return {
    show: owned && (available || placement.home === "cloud"),
    owned,
    pubkey: key,
    hasLocalRecord: localHere,
    cloudAvailable: available,
    name,
    placement,
    macLabel,
    cloudLabel,
    cloudModels,
    cloudModelId,
    notCloudReady,
    status: statusLabel(placement.status),
    pending,
    message,
    macHands,
    setMacHands: (on) =>
      run(async () => {
        if (on === (placement.macHands !== null)) return;
        if (on && !device) return;
        await publish(
          key,
          "setMacHands",
          placement.generation,
          undefined,
          undefined,
          on ? device : null,
        );
      }),
    choose: (home) =>
      run(async () => {
        if (home === placement.home) return;
        const result = await flipHome({
          agent: key,
          to: home,
          generation: placement.generation,
          currentMacHands: placement.macHands,
          fromThisMac: localHere && placement.home === "mac",
          runtimeId,
          device,
          publish,
          readPlacement: () => getPlacement(key),
        });
        // The relay keeps the home when it holds no key for the agent and says
        // so in the head; say it here too.
        if (home === "cloud" && getPlacement(key).status === "notCloudReady") {
          setMessage(notCloudReadyMessage(name));
        } else if (result.lending === "failed") {
          setMessage(macHandsLendingFailedMessage(name));
        }
      }),
    chooseModel: (model) =>
      run(async () => {
        await publishPlacement(
          key,
          "setCloudModel",
          placement.generation,
          undefined,
          model,
        );
      }),
    retryWake: () =>
      run(async () => {
        await publishPlacement(key, "retryWake", placement.generation);
      }),
  };
}
