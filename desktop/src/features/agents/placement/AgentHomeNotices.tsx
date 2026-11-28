import { Check, CircleAlert, Laptop, X } from "lucide-react";
import * as React from "react";

import { CreditCheckout } from "@/features/credits/CreditCheckout";
import { useCommunities } from "@/features/communities/useCommunities";
import { Badge } from "@/shared/ui/badge";
import { Button } from "@/shared/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui/dialog";

import type { HomeNoticeAction } from "./homeNoticeContent";
import type { HomeNoticeKind } from "./homeNoticeModel";
import { NEW_BADGE } from "./placementCopy";

export { homeNoticeContent } from "./homeNoticeContent";
export type { HomeNoticeAction } from "./homeNoticeContent";

/**
 * One notice card above the composer. Visual language of the existing
 * conversation notices (the start watch's stalled note): an alert icon, one
 * plain sentence, small outline buttons. The sentence is the region's label;
 * each button's name is its own text, so nothing is announced twice.
 */
export function AgentHomeCard({
  actions,
  busy,
  kind,
  message,
  title,
}: {
  actions: HomeNoticeAction[];
  busy: boolean;
  kind: HomeNoticeKind;
  message: string;
  title?: string;
}) {
  if (
    kind === "needsMac" ||
    kind === "needsMacDone" ||
    kind === "needsMacCancelled"
  ) {
    return (
      <MacWaitCard
        actions={actions}
        busy={busy}
        state={kind}
        message={message}
        title={title ?? ""}
      />
    );
  }
  return (
    <div
      aria-live="polite"
      className="mx-5 mb-2 flex flex-wrap items-center gap-2 rounded-[var(--colony-radius-card,0.75rem)] bg-colony-need-bg px-3 py-2 text-sm text-colony-fg"
      data-notice={kind}
      data-testid="agent-home-card"
      role="status"
    >
      <CircleAlert
        aria-hidden="true"
        className="size-4 shrink-0 text-colony-need"
      />
      <span
        className="min-w-[12rem] flex-1"
        data-testid="agent-home-card-message"
      >
        {message}
      </span>
      {actions.map((action) => (
        <Button
          disabled={busy}
          key={action.label}
          onClick={action.onClick}
          size="sm"
          type="button"
          variant={action.primary || action.pressed ? "default" : "outline"}
        >
          {action.label}
        </Button>
      ))}
    </div>
  );
}

/**
 * "Needs your Mac" and its Done state (board 10.4): one card, an icon square, a
 * title with the New badge, one plain line and, while waiting, Notify me and
 * Cancel. The title is the region's label; each button's name is its own text.
 */
function MacWaitCard({
  actions,
  busy,
  state,
  message,
  title,
}: {
  actions: HomeNoticeAction[];
  busy: boolean;
  state: "needsMac" | "needsMacDone" | "needsMacCancelled";
  message: string;
  title: string;
}) {
  const done = state === "needsMacDone";
  const Icon = done ? Check : state === "needsMacCancelled" ? X : Laptop;
  return (
    <section
      aria-label={title}
      aria-live="polite"
      className="mx-5 mb-2 rounded-[var(--colony-radius-card,0.75rem)] bg-colony-pop px-4 py-3 text-sm text-colony-fg shadow-colony-menu"
      data-notice={state}
      data-testid="agent-home-card"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={
            done
              ? "flex size-9 shrink-0 items-center justify-center rounded-colony-control bg-colony-success-bg text-colony-success"
              : state === "needsMacCancelled"
                ? "flex size-9 shrink-0 items-center justify-center rounded-colony-control bg-colony-idle text-colony-fg-secondary"
                : "flex size-9 shrink-0 items-center justify-center rounded-colony-control bg-colony-need-bg text-colony-need"
          }
        >
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-semibold">
            <span data-testid="agent-home-card-title">{title}</span>
            <Badge
              className="h-5 px-2 text-3xs uppercase tracking-wider"
              variant="default"
            >
              {NEW_BADGE}
            </Badge>
          </p>
          <p
            className="mt-0.5 text-xs text-colony-fg-secondary"
            data-testid="agent-home-card-message"
          >
            {message}
          </p>
          {actions.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {actions.map((action) => (
                <Button
                  aria-pressed={action.pressed}
                  disabled={busy || action.disabled}
                  key={action.label}
                  onClick={action.onClick}
                  size="sm"
                  type="button"
                  variant={action.primary ? "default" : "outline"}
                >
                  {action.pressed ? (
                    <Check aria-hidden="true" className="size-3.5" />
                  ) : null}
                  {action.label}
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/** The existing credit checkout, in a dialog, for the card's Top up. */
export function TopUpDialog({
  onOpenChange,
  open,
}: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  const { activeCommunity } = useCommunities();
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent data-testid="agent-home-top-up">
        <DialogHeader>
          <DialogTitle>Top up AI credit</DialogTitle>
          <DialogDescription>
            Your cloud agents use this credit when they reply.
          </DialogDescription>
        </DialogHeader>
        {activeCommunity ? (
          <CreditCheckout communityId={activeCommunity.id} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function useTopUpDialog() {
  const [open, setOpen] = React.useState(false);
  return { open, setOpen };
}
