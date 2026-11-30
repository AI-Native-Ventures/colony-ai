import * as React from "react";
import { ExternalLink, Palette, Plus, X } from "lucide-react";

import { useCommunities } from "@/features/communities/useCommunities";
import { KIND_WHATSAPP_CONTACT_UPDATE } from "@/shared/constants/kinds";
import { Button } from "@/shared/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui/dialog";
import {
  DESIGN_LINK_MAX_CHARS,
  DESIGN_MAX_LINKS,
  DESIGN_NOTE_MAX_CHARS,
  designBriefChange,
  designBriefDraftFor,
  normalizeDesignLink,
  designCardState,
  designerLabel,
  storedDesignBriefChange,
  type DesignAction,
  type DesignBriefDraft,
  type WhatsAppDesigner,
  type WhatsAppDesignBrief,
} from "./whatsappDesignBrief";
import { readLastDesigner, writeLastDesigner } from "./whatsappDesignerPick";
import type { WhatsAppContact } from "./whatsappOutreachModels";
import {
  useWhatsAppCommand,
  useWhatsAppDesignersQuery,
} from "./whatsappOutreachQueries";

export type DesignBriefDialogTarget = Readonly<{
  contact: WhatsAppContact;
  /** The business as the screen names it. */
  name: string;
  /** `approve` moves the lead to Approved for Design. `redo` asks for a new design. */
  mode: "approve" | "redo";
}>;

function linkLabel(link: string): string {
  return link.replace(/^https?:\/\//u, "").replace(/\/$/u, "");
}

/**
 * Who designs each lead, by name. The list of agents is only read while a loaded contact names
 * one, so a business that never designs never asks for it.
 */
export function useDesignerNames(contacts: readonly WhatsAppContact[]) {
  const anyDesigner = contacts.some((contact) => contact.designBrief?.designer);
  const designers = useWhatsAppDesignersQuery(anyDesigner).data;
  return React.useCallback(
    (brief: WhatsAppDesignBrief | null | undefined): string | null => {
      const designer = brief?.designer;
      if (!designer) return null;
      const match = designers?.find((row) => row.pubkey === designer);
      return match ? designerLabel(match) : "the designer";
    },
    [designers],
  );
}

function ExternalAnchor({ href, label }: { href: string; label: string }) {
  return (
    <a
      className="c3wa-call-brief-link"
      href={href}
      rel="noreferrer noopener"
      target="_blank"
    >
      <span>{label}</span>
      <ExternalLink aria-hidden="true" size={12} />
      <span className="c3wa-sr-only">Opens in your browser</span>
    </a>
  );
}

/** The design brief as a person reads it: who designs, what they were told, and the results. */
export function WhatsAppDesignBriefSummary({
  brief,
  designerName,
  statusLine,
}: {
  brief: WhatsAppDesignBrief | null;
  designerName: string | null;
  /** The one-line status, when the surface does not show it elsewhere. */
  statusLine?: string | null;
}) {
  if (!brief) return null;
  return (
    <div className="c3wa-call-brief" data-testid="whatsapp-design-brief">
      {designerName ? (
        <p className="c3wa-call-brief-assignee">
          <Palette aria-hidden="true" size={14} />
          Designer: {designerName}
        </p>
      ) : null}
      {statusLine ? (
        <p className="c3wa-design-status-line">{statusLine}</p>
      ) : null}
      {brief.note ? <p className="c3wa-call-brief-note">{brief.note}</p> : null}
      {brief.links.map((link) => (
        <ExternalAnchor href={link} key={link} label={linkLabel(link)} />
      ))}
      {brief.canvasUrl ? (
        <ExternalAnchor href={brief.canvasUrl} label="Open design" />
      ) : null}
      {brief.siteUrl ? (
        <ExternalAnchor href={brief.siteUrl} label={linkLabel(brief.siteUrl)} />
      ) : null}
    </div>
  );
}

/**
 * The one-line status of a lead in the design flow and what a person can do next. Approve and
 * Try again send their command here; Redo opens the form that the surface hosts.
 */
export function WhatsAppDesignCardActions({
  businessName,
  canApprove,
  canEdit,
  contact,
  designerName,
  onRedo,
  onBusyChange,
  showLine = true,
  showLinks = true,
}: {
  /** The business as the screen names it, for the screen reader label of each button. */
  businessName: string;
  canApprove: boolean;
  canEdit: boolean;
  contact: WhatsAppContact;
  designerName: string | null;
  /** Opens the form again, with the stored brief filled in. */
  onRedo: (contact: WhatsAppContact) => void;
  onBusyChange?: (busy: boolean) => void;
  showLine?: boolean;
  /** Leave out Open design and Open site when the surface already lists those links. */
  showLinks?: boolean;
}) {
  const command = useWhatsAppCommand();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const state = designCardState(contact, { designerName, canApprove, canEdit });
  if (!state) return null;

  async function send(payload: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    onBusyChange?.(true);
    setError("");
    try {
      await command(KIND_WHATSAPP_CONTACT_UPDATE, {
        v: 1,
        waId: contact.waId,
        ...payload,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this.");
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  function run(action: DesignAction) {
    if (action === "approve" || action === "approve_again") {
      void send({ designApprove: true });
      return;
    }
    if (action === "try_again") {
      const stored = storedDesignBriefChange(contact.designBrief);
      // A brief without a designer cannot be sent again: ask for one.
      if (!stored) {
        onRedo(contact);
        return;
      }
      void send({ stage: "approved_for_design", designBrief: stored });
      return;
    }
    if (action === "redo") onRedo(contact);
  }

  const buttons = state.actions.map((action) => {
    if (action === "open_design" || action === "open_site") {
      if (!showLinks) return null;
      const href =
        action === "open_design"
          ? contact.designBrief?.canvasUrl
          : contact.designBrief?.siteUrl;
      if (!href) return null;
      return (
        <a
          aria-label={`${action === "open_design" ? "Open design" : "Open site"} for ${businessName}`}
          className="c3wa-design-open"
          data-testid={`outreach-design-${action === "open_design" ? "open" : "site"}-${contact.waId}`}
          href={href}
          key={action}
          rel="noreferrer noopener"
          target="_blank"
        >
          {action === "open_design" ? "Open design" : "Open site"}
          <ExternalLink aria-hidden="true" size={12} />
        </a>
      );
    }
    const label =
      action === "approve"
        ? "Approve"
        : action === "redo"
          ? "Redo"
          : "Try again";
    return (
      <Button
        aria-label={`${label} ${businessName}`}
        data-testid={`outreach-design-${action.replace("_", "-")}-${contact.waId}`}
        disabled={busy}
        key={action}
        onClick={() => run(action)}
        size="sm"
        type="button"
        variant={action === "redo" ? "outline" : "default"}
      >
        {busy && action !== "redo" ? "Saving…" : label}
      </Button>
    );
  });

  return (
    <div
      className={`c3wa-design-card is-${state.phase}`}
      data-testid={`outreach-design-state-${contact.waId}`}
    >
      {showLine && state.line ? (
        <p
          className="c3wa-design-status-line"
          role={state.phase.endsWith("failed") ? "alert" : undefined}
        >
          {state.line}
        </p>
      ) : null}
      {buttons.some(Boolean) ? (
        <div className="c3wa-design-actions">{buttons}</div>
      ) : null}
      {error ? (
        <p className="c3wa-desk-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function DesignBriefForm({
  target,
  onClose,
}: {
  target: DesignBriefDialogTarget;
  onClose: () => void;
}) {
  const command = useWhatsAppCommand();
  const { activeCommunity } = useCommunities();
  const communityId = activeCommunity?.id ?? null;
  const designersQuery = useWhatsAppDesignersQuery(true);
  const stored = target.contact.designBrief;
  const [draft, setDraft] = React.useState<DesignBriefDraft>(() =>
    designBriefDraftFor(stored, readLastDesigner(communityId)),
  );
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  // A link that is not a web address is told on its own row, not at the top of the form.
  const [linkError, setLinkError] = React.useState<{
    row: number;
    reason: string;
  } | null>(null);
  const fieldId = React.useId();
  const redo = target.mode === "redo";
  const designers: readonly WhatsAppDesigner[] = designersQuery.data ?? [];
  const noAgents = designersQuery.isSuccess && designers.length === 0;
  // A remembered or stored designer stays selectable even when the list does not name them
  // (still loading, failed, or the agent left Outreach), so saving never drops them by accident.
  const picked = draft.designer;
  const pickedIsListed =
    picked !== "" && designers.some((designer) => designer.pubkey === picked);
  // Each link row keeps its own id, so removing one never moves what is typed in another.
  const nextRowId = React.useRef(0);
  const newRow = React.useCallback(
    (value: string) => ({ id: nextRowId.current++, value }),
    [],
  );
  const [linkRows, setLinkRows] = React.useState<
    readonly { id: number; value: string }[]
  >(() =>
    (draft.links.length > 0 ? draft.links : [""]).map((value) => newRow(value)),
  );

  function setLinks(rows: readonly { id: number; value: string }[]) {
    setLinkRows(rows);
    setDraft((current) => ({
      ...current,
      links: rows.map((row) => row.value),
    }));
    setError("");
    setLinkError(null);
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const result = designBriefChange(draft);
    if (!result.ok) {
      if (result.field === "links" && result.row !== undefined) {
        setLinkError({ row: result.row, reason: result.reason });
        setError("");
      } else {
        setError(result.reason);
      }
      return;
    }
    setBusy(true);
    setError("");
    try {
      // The stage and the whole brief are one request, so the lead never moves without them.
      await command(KIND_WHATSAPP_CONTACT_UPDATE, {
        v: 1,
        waId: target.contact.waId,
        stage: "approved_for_design",
        designBrief: result.change,
      });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save this design.",
      );
      setBusy(false);
      return;
    }
    writeLastDesigner(communityId, result.change.designer);
    onClose();
  }

  return (
    <form
      className="c3wa-root c3wa-call-brief-form"
      data-testid="whatsapp-design-brief-form"
      noValidate
      onSubmit={(event) => void save(event)}
    >
      <DialogHeader>
        <DialogTitle>
          {redo ? "Redo design" : "Approved for Design"}
        </DialogTitle>
        <DialogDescription>
          {redo
            ? `A new design for ${target.name}. The old one is replaced.`
            : `What the designer needs to make a site for ${target.name}.`}
        </DialogDescription>
      </DialogHeader>
      <div className="c3wa-call-brief-field">
        <label htmlFor={`${fieldId}-designer`}>Designer</label>
        <select
          aria-describedby={
            noAgents || designersQuery.isError
              ? `${fieldId}-designer-hint`
              : undefined
          }
          aria-required="true"
          data-testid="whatsapp-design-brief-designer"
          id={`${fieldId}-designer`}
          onChange={(event) => {
            const designer = event.currentTarget.value;
            setDraft((current) => ({ ...current, designer }));
            setError("");
          }}
          value={draft.designer}
        >
          <option value="">Pick a designer</option>
          {picked && !pickedIsListed ? (
            <option value={picked}>The designer</option>
          ) : null}
          {designers.map((designer) => (
            <option key={designer.pubkey} value={designer.pubkey}>
              {designerLabel(designer)}
            </option>
          ))}
        </select>
        {designersQuery.isPending ? (
          <p role="status">Loading designers…</p>
        ) : null}
        {noAgents ? (
          <p id={`${fieldId}-designer-hint`}>
            Add an agent to Outreach to design
          </p>
        ) : null}
        {designersQuery.isError ? (
          <p id={`${fieldId}-designer-hint`}>
            Designers could not be loaded.{" "}
            <button
              className="c3wa-call-brief-retry"
              onClick={() => void designersQuery.refetch()}
              type="button"
            >
              Try again
            </button>
          </p>
        ) : null}
      </div>
      <div className="c3wa-call-brief-field">
        <label htmlFor={`${fieldId}-note`}>What you found</label>
        <textarea
          data-testid="whatsapp-design-brief-note"
          id={`${fieldId}-note`}
          maxLength={DESIGN_NOTE_MAX_CHARS}
          onChange={(event) => {
            const note = event.currentTarget.value;
            setDraft((current) => ({ ...current, note }));
            setError("");
          }}
          placeholder="What did you see on Google?"
          rows={4}
          value={draft.note}
        />
      </div>
      <fieldset className="c3wa-call-brief-field c3wa-design-links">
        <legend>Links</legend>
        {linkRows.map((row, index) => (
          <React.Fragment key={row.id}>
            <div className="c3wa-design-link-row">
              <input
                aria-label={`Link ${index + 1}`}
                autoCapitalize="none"
                autoCorrect="off"
                data-testid={`whatsapp-design-brief-link-${index}`}
                aria-describedby={
                  linkError?.row === index
                    ? `${fieldId}-link-error-${row.id}`
                    : undefined
                }
                aria-invalid={linkError?.row === index ? true : undefined}
                inputMode="url"
                maxLength={DESIGN_LINK_MAX_CHARS}
                onBlur={(event) => {
                  // Show the address the way it will be sent, with https:// added.
                  const result = normalizeDesignLink(event.currentTarget.value);
                  if (result.ok && result.link && result.link !== row.value) {
                    const link = result.link;
                    setLinks(
                      linkRows.map((other) =>
                        other.id === row.id ? { ...other, value: link } : other,
                      ),
                    );
                  }
                }}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setLinks(
                    linkRows.map((other) =>
                      other.id === row.id ? { ...other, value } : other,
                    ),
                  );
                }}
                placeholder="Facebook, Instagram, TikTok or their site"
                spellCheck={false}
                type="text"
                value={row.value}
              />
              {linkRows.length > 1 || row.value ? (
                <Button
                  aria-label={`Remove link ${index + 1}`}
                  onClick={() =>
                    setLinks(
                      linkRows.length > 1
                        ? linkRows.filter((other) => other.id !== row.id)
                        : [newRow("")],
                    )
                  }
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <X aria-hidden="true" size={14} />
                </Button>
              ) : null}
            </div>
            {linkError?.row === index ? (
              <p
                className="c3wa-design-link-error"
                id={`${fieldId}-link-error-${row.id}`}
                role="alert"
              >
                {linkError.reason}
              </p>
            ) : null}
          </React.Fragment>
        ))}
        {linkRows.length < DESIGN_MAX_LINKS ? (
          <Button
            className="c3wa-design-add-link"
            data-testid="whatsapp-design-brief-add-link"
            onClick={() => setLinks([...linkRows, newRow("")])}
            size="sm"
            type="button"
            variant="ghost"
          >
            <Plus aria-hidden="true" size={14} />
            Add a link
          </Button>
        ) : null}
      </fieldset>
      {error ? (
        <p className="c3wa-desk-error" role="alert">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button
          disabled={busy}
          onClick={onClose}
          type="button"
          variant="outline"
        >
          Cancel
        </Button>
        <Button
          data-testid="whatsapp-design-brief-save"
          disabled={busy || noAgents}
          type="submit"
        >
          {busy ? "Saving…" : redo ? "Redo design" : "Approve for design"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * The form a person fills when a lead is approved for design, and again to redo a design. The
 * stage and the brief are sent as one request, so the lead never moves without them.
 */
export function WhatsAppDesignBriefDialog({
  target,
  onClose,
}: {
  target: DesignBriefDialogTarget | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open={target !== null}
    >
      <DialogContent
        className="max-w-lg"
        data-testid="whatsapp-design-brief-dialog"
      >
        {target ? (
          <DesignBriefForm
            key={`${target.contact.waId}:${target.mode}`}
            onClose={onClose}
            target={target}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
