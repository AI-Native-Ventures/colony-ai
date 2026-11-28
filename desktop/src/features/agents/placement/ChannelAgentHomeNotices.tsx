import { useQuery } from "@tanstack/react-query";
import * as React from "react";

import { useChannelAgentStartWatches } from "@/features/agents/agentStartWatch";
import { useAgentWorking } from "@/features/agents/agentWorkingSignal";
import { useAgentTranscript } from "@/features/agents/ui/useObserverEvents";
import { StepChipView } from "@/features/messages/ui/MessageStepChips";
import { useKnownAgentPubkeys } from "@/features/agents/useKnownAgentPubkeys";
import { findUnansweredMentions } from "@/features/agents/unansweredMentions";
import { usePresenceQuery } from "@/features/presence/hooks";
import { useIdentityQuery } from "@/shared/api/hooks";
import { relayClient } from "@/shared/api/relayClient";
import type { TimelineMessage } from "@/features/messages/types";
import type { Channel } from "@/shared/api/types";
import { normalizePubkey } from "@/shared/lib/pubkey";

import {
  AgentHomeCard,
  TopUpDialog,
  homeNoticeContent,
  useTopUpDialog,
} from "./AgentHomeNotices";
import {
  freeAiBusyShowing,
  homeNoticeKind,
  macWaitNotice,
} from "./homeNoticeModel";
import { cancelMacWait } from "./macWaitCancel";
import { useMacWaitNotify } from "./macWaitNotify";
import { CANCEL_FAILED_MESSAGE } from "./placementCopy";
import { usePlacement } from "./placementQueries";
import { liveStepChip } from "./stepChips";
import { useAgentHome } from "./useAgentHome";

/** How far back a message to an agent can be and still be "waiting". */
const LOOKBACK_SECONDS = 15 * 60;

/**
 * The cloud agent card for a direct message with an agent: Mac off, out of AI
 * credit, or could not start (plan Task 18). Mounted above the composer.
 */
export function ChannelAgentHomeNotices({
  channel,
  currentPubkey,
  messages,
}: {
  channel: Channel | null;
  currentPubkey: string | undefined;
  messages: ReadonlyArray<TimelineMessage>;
}) {
  const knownAgents = useKnownAgentPubkeys();
  const agentPubkey = React.useMemo(() => {
    if (channel?.channelType !== "dm") return null;
    const me = currentPubkey ? normalizePubkey(currentPubkey) : null;
    const others = channel.participantPubkeys
      .map(normalizePubkey)
      .filter((pubkey) => pubkey !== me);
    if (others.length !== 1) return null;
    return knownAgents.has(others[0]) ? others[0] : null;
  }, [channel, currentPubkey, knownAgents]);
  if (!agentPubkey || !channel) return null;
  return (
    <>
      <LiveStepForAgent agentPubkey={agentPubkey} channelId={channel.id} />
      <HomeNoticeForAgent
        agentPubkey={agentPubkey}
        channelId={channel.id}
        currentPubkey={currentPubkey}
        messages={messages}
      />
    </>
  );
}

/**
 * The step a cloud agent's running turn is on, as a chip with a pulsing dot
 * (board 10.5), built from the owner's observer frames. It goes when the turn
 * ends, so the reply's own chips take over.
 */
function LiveStepForAgent({
  agentPubkey,
  channelId,
}: {
  agentPubkey: string;
  channelId: string;
}) {
  const placement = usePlacement(agentPubkey);
  const inCloud = placement.home === "cloud";
  const working = useAgentWorking(agentPubkey, channelId).working;
  const transcript = useAgentTranscript(inCloud && working, agentPubkey);
  const chip = React.useMemo(
    () => (inCloud && working ? liveStepChip(transcript, channelId) : null),
    [channelId, inCloud, transcript, working],
  );
  if (!chip) return null;
  return (
    <div className="mx-5 mb-2" data-testid="live-step">
      <StepChipView
        chip={chip}
        live
        macName={placement.macHands?.deviceName ?? null}
      />
    </div>
  );
}

function HomeNoticeForAgent({
  agentPubkey,
  channelId,
  currentPubkey,
  messages,
}: {
  agentPubkey: string;
  channelId: string;
  currentPubkey: string | undefined;
  messages: ReadonlyArray<TimelineMessage>;
}) {
  const model = useAgentHome(agentPubkey);
  const identity = useIdentityQuery().data?.pubkey ?? currentPubkey;
  const topUp = useTopUpDialog();
  const watches = useChannelAgentStartWatches(channelId);
  const presence = usePresenceQuery([agentPubkey], { enabled: model.owned });
  const online = (presence.data?.[agentPubkey] ?? "offline") !== "offline";

  // Only a Mac placed agent can be "Mac off": look for a message it never
  // answered, and only while nothing shows it online.
  const watchUnanswered =
    model.owned &&
    model.cloudAvailable &&
    model.placement.home === "mac" &&
    !online &&
    Boolean(identity);
  const unanswered = useQuery({
    enabled: watchUnanswered,
    queryKey: ["agent-home-unanswered", agentPubkey, identity],
    queryFn: async () => {
      const found = await findUnansweredMentions({
        agentPubkey,
        senderPubkey: identity as string,
        nowSeconds: Math.floor(Date.now() / 1000),
        lookbackSeconds: LOOKBACK_SECONDS,
        fetchEvents: (filter) => relayClient.fetchEvents(filter),
      });
      return found[0]?.createdAt ?? null;
    },
    refetchInterval: 15_000,
    retry: false,
  });

  const [now, setNow] = React.useState(() => Math.floor(Date.now() / 1000));
  React.useEffect(() => {
    if (!watchUnanswered) return;
    const timer = window.setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      5_000,
    );
    return () => window.clearInterval(timer);
  }, [watchUnanswered]);

  // The "Needs your Mac" card follows the agent's newest notice of that kind.
  // Done and Cancelled show until the person writes next. Cancel is an owner
  // message; the card changes when the harness edits the notice.
  const wait = React.useMemo(
    () => macWaitNotice(messages, agentPubkey),
    [messages, agentPubkey],
  );
  const waitKey = wait ? (wait.waitId ?? wait.eventId) : null;
  const notifyPrefs = useMacWaitNotify(wait?.waitId ?? null, agentPubkey);
  const [cancel, setCancel] = React.useState<{
    key: string;
    error: boolean;
    sent: boolean;
  } | null>(null);
  const [endSeenAt, setEndSeenAt] = React.useState<{
    key: string;
    at: number;
  } | null>(null);
  const ended = wait !== null && wait.state !== "needsMac";
  React.useEffect(() => {
    if (!ended || !waitKey) return;
    setEndSeenAt((seen) =>
      seen?.key === waitKey
        ? seen
        : { key: waitKey, at: Math.floor(Date.now() / 1000) },
    );
  }, [ended, waitKey]);
  const ownerWroteAfterEnd =
    ended &&
    endSeenAt?.key === waitKey &&
    messages.some(
      (message) =>
        !message.pending &&
        message.pubkey?.toLowerCase() === identity?.toLowerCase() &&
        message.createdAt > endSeenAt.at,
    );
  const macWait = wait && !ownerWroteAfterEnd ? wait : null;
  const cancelState = cancel?.key === waitKey ? cancel : null;
  const sendCancel = () => {
    if (!wait?.waitId || !waitKey || cancelState?.sent) return;
    setCancel({ key: waitKey, error: false, sent: true });
    cancelMacWait({
      channelId,
      noticeEventId: wait.eventId,
      agent: agentPubkey,
      waitId: wait.waitId,
    }).catch(() => setCancel({ key: waitKey, error: true, sent: false }));
  };

  const kind = homeNoticeKind({
    macWait,
    placement: model.placement,
    cloudAvailable: model.cloudAvailable,
    owned: model.owned,
    online,
    hasLocalRecord: model.hasLocalRecord,
    localStartFailed: watches.some(
      (watch) =>
        normalizePubkey(watch.pubkey) === agentPubkey &&
        watch.phase === "stalled",
    ),
    oldestUnansweredAt: watchUnanswered ? (unanswered.data ?? null) : null,
    nowSeconds: now,
    freeAiBusy: freeAiBusyShowing(messages, agentPubkey),
  });
  if (!kind) return null;
  const { message, actions, title } = homeNoticeContent(
    kind,
    model.name,
    {
      moveToCloud: () => void model.choose("cloud"),
      moveToMac: () => void model.choose("mac"),
      retry: () => void model.retryWake(),
      topUp: () => topUp.setOpen(true),
      cancelWait: sendCancel,
      notifyMe: notifyPrefs.toggle,
    },
    macWait
      ? {
          text: macWait.text,
          cancelling: cancelState?.sent ?? false,
          canCancel: macWait.waitId !== null,
          notifyOn: notifyPrefs.notify,
        }
      : undefined,
  );
  return (
    <>
      <AgentHomeCard
        actions={actions}
        busy={model.pending}
        kind={kind}
        message={
          (cancelState?.error ? CANCEL_FAILED_MESSAGE : null) ??
          model.message ??
          message
        }
        title={title}
      />
      <TopUpDialog onOpenChange={topUp.setOpen} open={topUp.open} />
    </>
  );
}
