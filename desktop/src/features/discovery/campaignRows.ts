import type { WhatsAppContact } from "@/features/whatsapp-outreach/whatsappOutreachModels";
import type { OutreachWhatsAppStatus } from "./outreachSelection";
import { filterOutreachRows, type OutreachFilters } from "./outreachSelection";
import type { BusinessRecords } from "./businessRecordRelay";
import type { ProspectFilter } from "./CampaignHelpers";

export type CampaignProspectRow = BusinessRecords["prospects"][number];
export type CampaignFilterRow = {
  campaign: CampaignProspectRow;
  id: string;
  searchableText: string;
  hasPhone: boolean;
  whatsappStatus: OutreachWhatsAppStatus;
  stage: string;
  prospect: CampaignProspectRow["record"]["prospect"];
  contact: WhatsAppContact | null;
};

export function buildCampaignProspectRows(
  campaign: { prospectIds: readonly string[]; count: number },
  prospectsById: ReadonlyMap<string, CampaignProspectRow>,
): CampaignProspectRow[] {
  return campaign.prospectIds
    .slice(0, Math.min(campaign.count, campaign.prospectIds.length))
    .map((prospectId) => prospectsById.get(prospectId))
    .filter((row): row is CampaignProspectRow =>
      Boolean(row && row.record.status === "active"),
    );
}

export function buildCampaignFilterRows(
  campaignRows: readonly CampaignProspectRow[],
  contactsByLeadId: ReadonlyMap<string, WhatsAppContact>,
  inBatchLeadIds: ReadonlySet<string>,
  statusForContact: (
    contact: WhatsAppContact | null,
    inBatch: boolean,
  ) => OutreachWhatsAppStatus,
): CampaignFilterRow[] {
  return campaignRows.map((row) => {
    const prospect = row.record.prospect;
    const id = row.record.prospectId;
    const contact = contactsByLeadId.get(id) ?? null;
    const whatsappStatus =
      contact?.stage === "not_on_whatsapp"
        ? "no-number"
        : statusForContact(contact, inBatchLeadIds.has(id));
    return {
      campaign: row,
      id,
      searchableText: [
        prospect.party.displayName,
        prospect.location ?? "",
        prospect.vertical,
        prospect.contactName ?? "",
        prospect.phone ?? "",
      ].join(" "),
      hasPhone: Boolean(
        prospect.whatsappPhone?.trim() ||
          prospect.phone?.trim() ||
          contact?.e164,
      ),
      whatsappStatus,
      stage: prospect.qualification === "unreviewed" ? "new" : prospect.stage,
      prospect,
      contact,
    };
  });
}

export function buildVisibleCampaignRows(input: {
  rows: readonly CampaignFilterRow[];
  outreachFilters: OutreachFilters;
  query: string;
  filter: ProspectFilter;
  sort: "name" | "fit";
  matchesFilter: (
    prospect: CampaignFilterRow["prospect"],
    filter: ProspectFilter,
  ) => boolean;
  compareFit: (
    left: CampaignFilterRow["prospect"],
    right: CampaignFilterRow["prospect"],
  ) => number;
}): CampaignFilterRow[] {
  return filterOutreachRows(input.rows, input.outreachFilters, input.query)
    .filter(({ prospect }) => input.matchesFilter(prospect, input.filter))
    .sort((left, right) => {
      if (input.sort === "name") {
        return left.prospect.party.displayName.localeCompare(
          right.prospect.party.displayName,
        );
      }
      return input.compareFit(left.prospect, right.prospect);
    });
}
