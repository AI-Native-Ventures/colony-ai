import * as React from "react";
import { ArrowRight, ChevronDown, Clock3, UserRound } from "lucide-react";

import { useBusinessRecords } from "@/features/discovery/useBusinessRecords";
import { BusinessLogoMark } from "@/features/discovery/BusinessLogoMark";
import { customerActions } from "@/features/cofounder/customerActions";
import {
  useCustomerRecordAction,
  useCustomerRecords,
} from "@/features/cofounder/customerHooks";
import { useCustomerRecordCapabilities } from "@/features/cofounder/customerRecordAccess";
import { useCommunities } from "@/features/communities/useCommunities";
import { useMyRelayMembershipLookupQuery } from "@/features/community-members/hooks";
import { useProfileQuery } from "@/features/profile/hooks";
import { Button } from "@/shared/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown-menu";
import { KIND_WHATSAPP_CONTACT_UPDATE } from "@/shared/constants/kinds";
import {
  type CallBriefDialogTarget,
  useCallAssigneeNames,
  WhatsAppCallBriefDialog,
  WhatsAppCallBriefSummary,
} from "./WhatsAppCallBriefDialog";
import {
  type DesignBriefDialogTarget,
  useDesignerNames,
  WhatsAppDesignBriefDialog,
  WhatsAppDesignCardActions,
} from "./WhatsAppDesignBriefDialog";
import {
  formatWhatsAppNumber,
  type WhatsAppContact,
  type WhatsAppStage,
} from "./whatsappOutreachModels";
import {
  useWhatsAppCommand,
  useWhatsAppContactsQuery,
  useWhatsAppDraftsQuery,
  useWhatsAppStageCountsQuery,
  useWhatsAppStatusQuery,
} from "./whatsappOutreachQueries";
import { PipelineRevealList } from "./PipelineRevealList";
import { WhatsAppSendHealthBanner } from "./WhatsAppSendHealthNotice";
import { canManageWhatsAppContact } from "./whatsappContactAccess";
import {
  isWhatsAppPipelineStage,
  pipelineStageTotal,
  WHATSAPP_MANUAL_STAGES,
  WHATSAPP_PIPELINE_STAGES,
  WHATSAPP_STAGE_LABELS,
} from "./whatsappOutreachStages";
import {
  customerRecordForContact,
  customerRecordNextStep,
  resolveOutreachContactIdentity,
} from "./outreachDeskUtils";
import { MapOutreachDeskHeaderAction } from "./MapOutreachDesk";
import { WhatsAppRateLimitNotice } from "./WhatsAppRateLimitNotice";
import { isRelayHttpRateLimitError } from "@/shared/api/relayHttpRequestGate";

type Props = {
  channelIsMember: boolean;
  mapDesk?: boolean;
  onOpenChat: (waId: string) => void;
  onOpenLead: (leadId: string) => void;
};

function pipelineStage(contact: WhatsAppContact): WhatsAppStage {
  return contact.lastOutboundState === "failed" && contact.stage === "none"
    ? "contacted"
    : contact.stage;
}

function nextStep(
  contact: WhatsAppContact,
  hasDraft: boolean,
  customerStep: string | null,
  personName: string,
) {
  if (contact.deliveryFailure) return contact.deliveryFailure.summary;
  if (contact.lastOutboundState === "failed") {
    return (
      contact.lastFailureSummary ?? "Send failed. Open the chat to review it."
    );
  }
  if (contact.stage === "queued") return null;
  if (contact.stage === "contacted") {
    return contact.lastOutboundState
      ? `Waiting for a reply, ${contact.lastOutboundState}`
      : null;
  }
  if (contact.stage === "replied") {
    return hasDraft ? "Scout drafted a reply" : "Reply needed";
  }
  if (contact.stage === "wants_call" || contact.stage === "ready_to_call") {
    return `Call ${personName}`;
  }
  return customerStep;
}

function relativeContactDay(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const dayStamp = (input: Date) => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: "Africa/Johannesburg",
    }).formatToParts(input);
    const fields = Object.fromEntries(
      parts
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, Number(part.value)]),
    );
    return Date.UTC(fields.year, fields.month - 1, fields.day);
  };
  const days = Math.max(
    0,
    Math.floor((dayStamp(new Date()) - dayStamp(date)) / 86_400_000),
  );
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

function PipelineCard({
  assigneeName,
  canApprove,
  contact,
  canEdit,
  designerName,
  hasDraft,
  identity,
  customerStep,
  busy,
  onEditCallBrief,
  onMove,
  onOpenChat,
  onOpenLead,
  onRedoDesign,
}: {
  /** Who has the call, when the contact has a call brief that names a person. */
  assigneeName: string | null;
  /** Owners and admins approve a design. Nobody else does. */
  canApprove: boolean;
  contact: WhatsAppContact;
  /** Who designs this lead, when its design brief names an agent. */
  designerName: string | null;
  canEdit: boolean;
  hasDraft: boolean;
  identity: ReturnType<typeof resolveOutreachContactIdentity>;
  customerStep: string | null;
  busy: boolean;
  onEditCallBrief: (contact: WhatsAppContact) => void;
  onMove: (contact: WhatsAppContact, stage: WhatsAppStage) => void;
  onOpenChat: (waId: string) => void;
  onOpenLead: (leadId: string) => void;
  onRedoDesign: (contact: WhatsAppContact) => void;
}) {
  const effectiveStage = pipelineStage(contact);
  const isQueued = contact.stage === "queued";
  const stageLabel = contact.deliveryFailure
    ? "Not delivered"
    : contact.lastOutboundState === "failed"
      ? "Send failed"
      : isQueued
        ? "Queued"
        : WHATSAPP_STAGE_LABELS[effectiveStage];
  const primaryName = identity.displayName;
  const step = nextStep(
    contact,
    hasDraft,
    customerStep,
    identity.personName || primaryName,
  );
  const contactedOn = relativeContactDay(contact.lastContactedAt);
  const queuedLeadId = isQueued ? identity.leadId : null;
  const queueSource = `Queued from ${contact.queuedFrom ?? "Outreach queue"}`;
  // The column or pile already names the stage. The chip is kept for what the column does
  // not say: a send that failed.
  const sendFailed =
    contact.lastOutboundState === "failed" || Boolean(contact.deliveryFailure);
  const readyToCall = contact.stage === "ready_to_call";
  return (
    <article
      className="c3wa-pipeline-card"
      data-testid={`outreach-pipeline-card-${contact.waId}`}
      draggable={canEdit}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", contact.waId);
      }}
    >
      <div className="c3wa-pipeline-card-head">
        <span aria-hidden="true" className="c3wa-pipeline-logo">
          {identity.isLinked ? (
            <BusinessLogoMark
              className="c3wa-desk-logo-mark"
              logoUrl={identity.logoUrl}
              name={primaryName}
              placePhotoUrl={identity.placePhotoUrl}
              website={identity.website}
            />
          ) : (
            <UserRound size={18} />
          )}
        </span>
        <div className="c3wa-pipeline-card-copy">
          <h3 title={primaryName}>{primaryName}</h3>
          {identity.personName ? <p>{identity.personName}</p> : null}
        </div>
        {canEdit ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                aria-label={`Move ${primaryName} to another stage`}
                className="c3wa-pipeline-move-trigger"
                data-testid={`outreach-move-${contact.waId}`}
                disabled={busy}
                size="sm"
                type="button"
                variant="outline"
              >
                <span className="c3wa-sr-only">Move to</span>
                <ChevronDown aria-hidden="true" size={14} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" aria-label="Move to stage">
              {WHATSAPP_MANUAL_STAGES.map((stage) => (
                <DropdownMenuItem
                  key={stage}
                  disabled={stage === contact.stage || busy}
                  onSelect={() => onMove(contact, stage)}
                >
                  {WHATSAPP_STAGE_LABELS[stage]}
                </DropdownMenuItem>
              ))}
              {readyToCall || contact.callBrief ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={busy}
                    onSelect={() => onEditCallBrief(contact)}
                  >
                    Edit call brief
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {identity.isLinked || isQueued ? (
        <p className="c3wa-pipeline-phone">
          {formatWhatsAppNumber(contact.e164)}
        </p>
      ) : null}
      {isQueued ? (
        <p
          className="c3wa-pipeline-last-contacted is-queue-source"
          title={queueSource}
        >
          <Clock3 aria-hidden="true" size={12} />
          <span>{queueSource}</span>
        </p>
      ) : contactedOn ? (
        <p className="c3wa-pipeline-last-contacted">
          <Clock3 aria-hidden="true" size={12} />
          Last contacted {contactedOn}
        </p>
      ) : null}
      {!identity.isLinked ? (
        <span className="c3wa-contact-unlinked-chip">
          Not linked to a business
        </span>
      ) : null}
      {readyToCall ? (
        <WhatsAppCallBriefSummary
          assigneeName={assigneeName}
          brief={contact.callBrief}
          showUnassigned
        />
      ) : null}
      <WhatsAppDesignCardActions
        businessName={primaryName}
        canApprove={canApprove}
        canEdit={canEdit}
        contact={contact}
        designerName={designerName}
        onRedo={onRedoDesign}
      />
      {sendFailed || step ? (
        <div className="c3wa-pipeline-card-foot">
          {sendFailed ? (
            <span className="c3wa-pipeline-stage-chip is-failed">
              {stageLabel}
            </span>
          ) : null}
          {step ? (
            contact.stage === "wants_call" || readyToCall ? (
              <a
                className="c3wa-pipeline-next-step"
                href={`tel:+${contact.waId.replace(/\D/gu, "")}`}
              >
                <ArrowRight aria-hidden="true" size={12} />
                {step}
              </a>
            ) : (
              <span className="c3wa-pipeline-next-step">
                <ArrowRight aria-hidden="true" size={12} />
                {step}
              </span>
            )
          ) : null}
        </div>
      ) : null}
      {isQueued ? (
        queuedLeadId ? (
          <Button
            className="c3wa-pipeline-open-chat"
            onClick={() => onOpenLead(queuedLeadId)}
            size="sm"
            type="button"
            variant="ghost"
          >
            Open lead
          </Button>
        ) : null
      ) : (
        <Button
          className="c3wa-pipeline-open-chat"
          onClick={() => onOpenChat(contact.waId)}
          size="sm"
          type="button"
          variant="ghost"
        >
          Open chat
        </Button>
      )}
    </article>
  );
}

export function OutreachPipeline({
  channelIsMember,
  mapDesk = false,
  onOpenChat,
  onOpenLead,
}: Props) {
  const { activeCommunity } = useCommunities();
  const businessName = activeCommunity?.name.trim() || "This business";
  const statusQuery = useWhatsAppStatusQuery(true, true);
  const connected = statusQuery.data?.connected === true;
  const contactsQuery = useWhatsAppContactsQuery(connected, true);
  // A failed or unavailable count leaves `null`; the columns then show the loaded numbers.
  const stageCounts = useWhatsAppStageCountsQuery(connected, true).data ?? null;
  const draftsQuery = useWhatsAppDraftsQuery(connected, true);
  const business = useBusinessRecords({ createIfMissing: false });
  const customerRecords = useCustomerRecords(true);
  const customerAccess = useCustomerRecordCapabilities();
  const customerAction = useCustomerRecordAction();
  const membership = useMyRelayMembershipLookupQuery();
  const profile = useProfileQuery();
  const command = useWhatsAppCommand();
  const [searchTerm, setSearchTerm] = React.useState("");
  const [busyWaId, setBusyWaId] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState("");
  const [callBriefTarget, setCallBriefTarget] =
    React.useState<CallBriefDialogTarget | null>(null);
  const [designTarget, setDesignTarget] =
    React.useState<DesignBriefDialogTarget | null>(null);
  const role = membership.data?.membership?.role;
  const canManage =
    membership.data?.membershipRequired === false ||
    role === "owner" ||
    role === "admin";
  const canEdit = canManageWhatsAppContact({
    role,
    isOutreachMember: channelIsMember,
    isManagedAgent: Boolean(profile.data?.ownerPubkey),
    ownerPubkey: profile.data?.ownerPubkey,
  });
  const contacts = contactsQuery.data ?? [];
  const assigneeNameFor = useCallAssigneeNames(contacts);
  const designerNameFor = useDesignerNames(contacts);
  const drafts = draftsQuery.data ?? [];
  const draftIds = new Set(drafts.map((draft) => draft.waId));
  const search = searchTerm.trim().toLocaleLowerCase();
  const eligible = contacts.filter((contact) => {
    const inPipeline =
      isWhatsAppPipelineStage(pipelineStage(contact)) ||
      contact.stage === "no_thanks" ||
      contact.stage === "stopped" ||
      contact.stage === "not_on_whatsapp";
    const identity = resolveOutreachContactIdentity(contact, business.records);
    return (
      inPipeline &&
      (!search ||
        `${identity.displayName} ${contact.e164} ${contact.profileName ?? ""}`
          .toLocaleLowerCase()
          .includes(search))
    );
  });
  const pipelineContacts = eligible.filter((contact) =>
    isWhatsAppPipelineStage(pipelineStage(contact)),
  );
  const collapsedStages = ["no_thanks", "stopped", "not_on_whatsapp"] as const;
  const records = customerRecords.data ?? [];
  const stageTotal = (stage: WhatsAppStage, loadedCount: number) =>
    pipelineStageTotal({
      stage,
      loadedCount,
      searching: search.length > 0,
      counts: stageCounts,
    });
  const renderPipelineCard = (contact: WhatsAppContact) => {
    const businessIdentity = resolveOutreachContactIdentity(
      contact,
      business.records,
    );
    const record = customerRecordForContact(contact, businessIdentity, records);
    return (
      <PipelineCard
        assigneeName={assigneeNameFor(contact.callBrief)}
        canApprove={canManage}
        canEdit={canEdit}
        contact={contact}
        designerName={designerNameFor(contact.designBrief)}
        customerStep={customerRecordNextStep(record)}
        hasDraft={draftIds.has(contact.waId)}
        identity={businessIdentity}
        key={contact.waId}
        onEditCallBrief={(selectedContact) =>
          openCallBrief(selectedContact, "edit")
        }
        onMove={(selectedContact, nextStage) =>
          void move(selectedContact, nextStage)
        }
        onOpenChat={onOpenChat}
        onOpenLead={onOpenLead}
        onRedoDesign={(selectedContact) =>
          openDesignBrief(selectedContact, "redo")
        }
        busy={busyWaId === contact.waId}
      />
    );
  };

  /** Approved for Design is never a bare move: the form asks for the designer and the brief. */
  function openDesignBrief(
    contact: WhatsAppContact,
    mode: DesignBriefDialogTarget["mode"],
  ) {
    if (!canEdit) return;
    setActionError("");
    setDesignTarget({
      contact,
      mode,
      name: resolveOutreachContactIdentity(contact, business.records)
        .displayName,
    });
  }

  /** Ready to call is never a bare move: the form asks for the link, description and person. */
  function openCallBrief(contact: WhatsAppContact, mode: "ready" | "edit") {
    if (!canEdit) return;
    setActionError("");
    setCallBriefTarget({
      contact,
      mode,
      name: resolveOutreachContactIdentity(contact, business.records)
        .displayName,
    });
  }

  async function move(contact: WhatsAppContact, stage: WhatsAppStage) {
    if (!canEdit || busyWaId) return;
    if (stage === "ready_to_call") {
      openCallBrief(contact, "ready");
      return;
    }
    if (stage === "approved_for_design") {
      openDesignBrief(
        contact,
        contact.stage === "design_ready" ? "redo" : "approve",
      );
      return;
    }
    setActionError("");
    setBusyWaId(contact.waId);
    try {
      if (stage === "call_booked") {
        if (customerRecords.isPending || customerRecords.isError) {
          throw new Error(
            "Customer records must load before booking this call.",
          );
        }
        const identity = resolveOutreachContactIdentity(
          contact,
          business.records,
        );
        const record = customerRecordForContact(
          contact,
          identity,
          customerRecords.data ?? [],
        );
        if (record && customerAccess.canWrite) {
          await customerAction.mutateAsync(
            customerActions.recordMilestone(record, {
              milestoneKind: "call_booked",
              at: Math.floor(Date.now() / 1000),
            }),
          );
        }
      }
      await command(KIND_WHATSAPP_CONTACT_UPDATE, {
        v: 1,
        waId: contact.waId,
        stage,
      });
    } catch (cause) {
      setActionError(
        cause instanceof Error ? cause.message : "Could not move this contact.",
      );
    } finally {
      setBusyWaId(null);
    }
  }

  function handleDrop(
    event: React.DragEvent<HTMLElement>,
    stage: WhatsAppStage,
  ) {
    if (!canEdit || stage === "queued") return;
    event.preventDefault();
    const waId = event.dataTransfer.getData("text/plain");
    const contact = contacts.find((candidate) => candidate.waId === waId);
    if (contact) void move(contact, stage);
  }

  if (
    contactsQuery.isError &&
    !isRelayHttpRateLimitError(contactsQuery.error)
  ) {
    return (
      <div className="c3wa-root c3wa-desk-error-panel" role="alert">
        Pipeline could not be loaded.{" "}
        {contactsQuery.error instanceof Error
          ? contactsQuery.error.message
          : "Please try again."}
      </div>
    );
  }

  const pipelineSearch = (
    <label className="c3wa-pipeline-search">
      <span className="c3wa-sr-only">Search pipeline</span>
      <input
        onChange={(event) => setSearchTerm(event.currentTarget.value)}
        placeholder="Find a business"
        type="search"
        value={searchTerm}
      />
    </label>
  );

  return (
    <main
      className={`c3wa-root c3wa-desk c3wa-pipeline${mapDesk ? " is-map-desk" : ""}`}
      data-testid="outreach-desk-pipeline"
    >
      {mapDesk ? (
        <MapOutreachDeskHeaderAction>
          {pipelineSearch}
        </MapOutreachDeskHeaderAction>
      ) : (
        <header className="c3wa-desk-page-head">
          <div>
            <p className="c3wa-desk-eyebrow">{businessName} · WhatsApp</p>
            <h1>Pipeline</h1>
            <p>Move conversations forward as the work happens.</p>
          </div>
          {pipelineSearch}
        </header>
      )}
      {!mapDesk ? <WhatsAppRateLimitNotice /> : null}
      {statusQuery.data ? (
        <WhatsAppSendHealthBanner
          canManage={canManage}
          status={statusQuery.data}
        />
      ) : null}
      {actionError ? (
        <p className="c3wa-desk-error" role="alert">
          {actionError}
        </p>
      ) : null}
      {contactsQuery.isPending ? (
        <p className="c3wa-desk-empty" role="status">
          Loading pipeline…
        </p>
      ) : null}
      {stageCounts && stageCounts.totalContacts > contacts.length ? (
        <p className="c3wa-desk-empty" role="status">
          Showing the latest {contacts.length} of {stageCounts.totalContacts}{" "}
          contacts.
        </p>
      ) : null}
      <section
        className="c3wa-pipeline-columns"
        aria-label="WhatsApp pipeline stages"
      >
        {WHATSAPP_PIPELINE_STAGES.map((stage) => {
          const stageContacts = pipelineContacts.filter(
            (contact) => pipelineStage(contact) === stage,
          );
          return (
            <section
              aria-labelledby={`pipeline-heading-${stage}`}
              className="c3wa-pipeline-column"
              data-stage={stage}
              key={stage}
              onDragOver={(event) => {
                if (canEdit && stage !== "queued") event.preventDefault();
              }}
              onDrop={(event) => handleDrop(event, stage)}
            >
              <header>
                <h2 id={`pipeline-heading-${stage}`}>
                  {WHATSAPP_STAGE_LABELS[stage]}
                </h2>
                <span>{stageTotal(stage, stageContacts.length)}</span>
              </header>
              {stageContacts.length ? (
                <PipelineRevealList
                  itemKey={(contact) => contact.waId}
                  items={stageContacts}
                  resetKey={search}
                >
                  {renderPipelineCard}
                </PipelineRevealList>
              ) : (
                <p className="c3wa-pipeline-empty-stage">
                  No contacts here yet
                </p>
              )}
            </section>
          );
        })}
      </section>
      <div
        className="c3wa-pipeline-mobile-list"
        data-testid="outreach-pipeline-mobile-list"
      >
        {WHATSAPP_PIPELINE_STAGES.map((stage) => {
          const stageContacts = pipelineContacts.filter(
            (contact) => pipelineStage(contact) === stage,
          );
          return (
            <details
              className="c3wa-pipeline-mobile-stage"
              key={stage}
              open={stageContacts.length > 0}
            >
              <summary>
                <span>{WHATSAPP_STAGE_LABELS[stage]}</span>
                <b>{stageTotal(stage, stageContacts.length)}</b>
              </summary>
              <PipelineRevealList
                itemKey={(contact) => contact.waId}
                items={stageContacts}
                resetKey={search}
              >
                {renderPipelineCard}
              </PipelineRevealList>
            </details>
          );
        })}
      </div>
      <div className="c3wa-pipeline-closed-piles">
        {collapsedStages.map((stage) => {
          const stageContacts = eligible.filter(
            (contact) => contact.stage === stage,
          );
          return (
            <details key={stage}>
              <summary>
                {WHATSAPP_STAGE_LABELS[stage]}{" "}
                <span>{stageTotal(stage, stageContacts.length)}</span>
              </summary>
              <PipelineRevealList
                itemKey={(contact) => contact.waId}
                items={stageContacts}
                resetKey={search}
              >
                {(contact) => (
                  <PipelineCard
                    assigneeName={assigneeNameFor(contact.callBrief)}
                    canApprove={false}
                    canEdit={canEdit && stage === "no_thanks"}
                    contact={contact}
                    designerName={null}
                    customerStep={null}
                    hasDraft={draftIds.has(contact.waId)}
                    identity={resolveOutreachContactIdentity(
                      contact,
                      business.records,
                    )}
                    onEditCallBrief={(selectedContact) =>
                      openCallBrief(selectedContact, "edit")
                    }
                    onMove={(selectedContact, nextStage) =>
                      void move(selectedContact, nextStage)
                    }
                    onOpenChat={onOpenChat}
                    onOpenLead={onOpenLead}
                    onRedoDesign={(selectedContact) =>
                      openDesignBrief(selectedContact, "redo")
                    }
                    busy={busyWaId === contact.waId}
                  />
                )}
              </PipelineRevealList>
            </details>
          );
        })}
      </div>
      <WhatsAppCallBriefDialog
        onClose={() => setCallBriefTarget(null)}
        target={callBriefTarget}
      />
      <WhatsAppDesignBriefDialog
        onClose={() => setDesignTarget(null)}
        target={designTarget}
      />
    </main>
  );
}
