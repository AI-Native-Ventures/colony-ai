import { Laptop } from "lucide-react";
import * as React from "react";

import { useAgentTranscript } from "@/features/agents/ui/useObserverEvents";
import { Badge } from "@/shared/ui/badge";
import { Switch } from "@/shared/ui/switch";

import { lastMacUseMinutes } from "./macHandsModel";
import {
  MAC_CONNECTED,
  MAC_HANDS_TITLE,
  MAC_IS_OFF,
  NEW_BADGE,
  UPDATE_NEEDED,
  cloudUntilMacBackLine,
  macHandsBody,
  usedItAgoLine,
} from "./placementCopy";
import type { AgentHomeModel } from "./useAgentHome";

/** How often "Scout used it N min ago" re-reads the clock. */
const CLOCK_TICK_MS = 30_000;

/**
 * "Use this Mac when it's on": the lending row under "Where {name} works" for
 * an agent in the cloud (spec 5.1, board 10.2). Same words on the profile, the
 * Edit dialog and the phone-width profile. The relay's heartbeat says whether
 * the Mac is connected; the observer transcript says when the agent last used
 * it. Nothing here asks the person for a folder, a path or a token.
 */
export function MacHandsRow({ model }: { model: AgentHomeModel }) {
  const row = model.macHands;
  const agent = model.pubkey;
  const transcript = useAgentTranscript(row.visible && row.on, agent);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!row.visible || !row.on) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [row.visible, row.on]);
  const usedMinutes = React.useMemo(
    () => (row.on ? lastMacUseMinutes(transcript, nowMs) : null),
    [row.on, transcript, nowMs],
  );
  const titleId = React.useId();
  const bodyId = React.useId();
  if (!row.visible) return null;

  return (
    <div
      className="flex items-start gap-3 border-t border-colony-border pt-3"
      data-testid="mac-hands-row"
    >
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-colony-control bg-colony-accent-soft text-colony-accent-ink"
      >
        <Laptop className="size-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-colony-fg">
          <span id={titleId}>{MAC_HANDS_TITLE}</span>
          <Badge
            className="h-5 px-2 text-3xs uppercase tracking-wider"
            variant="default"
          >
            {NEW_BADGE}
          </Badge>
        </p>
        <p
          className="text-xs text-muted-foreground"
          data-testid="mac-hands-body"
          id={bodyId}
        >
          {macHandsBody(model.name, row.macName)}
        </p>
        {row.updateNeeded ? (
          <p
            className="flex items-center gap-2 text-xs"
            data-testid="mac-hands-update-needed"
          >
            <Badge className="h-6 px-2 text-2xs" variant="needs">
              {UPDATE_NEEDED}
            </Badge>
          </p>
        ) : null}
        {row.connection ? (
          <p
            className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
            data-testid="mac-hands-status"
          >
            <Badge
              className="h-6 px-2 text-2xs"
              data-state={row.connection}
              variant={row.connection === "connected" ? "done" : "needs"}
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-current"
              />
              {row.connection === "connected" ? MAC_CONNECTED : MAC_IS_OFF}
            </Badge>
            {row.connection === "connected" && usedMinutes !== null ? (
              <span>{usedItAgoLine(model.name, usedMinutes)}</span>
            ) : null}
            {row.connection === "off" ? (
              <span>{cloudUntilMacBackLine(model.name)}</span>
            ) : null}
          </p>
        ) : null}
      </div>
      <Switch
        aria-describedby={bodyId}
        aria-labelledby={titleId}
        checked={row.on}
        data-testid="mac-hands-toggle"
        disabled={!row.enabled || model.pending}
        onCheckedChange={(checked) => void model.setMacHands(checked)}
      />
    </div>
  );
}
