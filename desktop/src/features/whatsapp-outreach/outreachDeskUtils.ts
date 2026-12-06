import type { BusinessRecords } from "@/features/discovery/businessRecordRelay";
import { businessProspectIndex } from "@/features/discovery/businessRecordIndexes";
import type { CustomerRecordView } from "@/features/cofounder/customerRecords";
import {
  formatWhatsAppNumber,
  isWhatsAppPhoneLikeName,
  type WhatsAppContact,
} from "./whatsappOutreachModels";

export type OutreachContactIdentity = Readonly<{
  displayName: string;
  businessName: string | null;
  personName: string | null;
  location: string | null;
  website: string | null;
  logoUrl: string | null;
  placePhotoUrl: string | null;
  phone: string;
  partyId: string | null;
  leadId: string | null;
  isLinked: boolean;
}>;

export function resolveOutreachContactIdentity(
  contact: WhatsAppContact,
  businessRecords: BusinessRecords | null | undefined,
): OutreachContactIdentity {
  const lead =
    contact.leadId && businessRecords
      ? businessProspectIndex(businessRecords).get(contact.leadId)?.record
          .prospect
      : undefined;
  const rawLinkedBusinessName =
    lead?.party.displayName ?? (contact.leadId ? contact.businessName : null);
  const linkedBusinessName = rawLinkedBusinessName?.trim()
    ? isWhatsAppPhoneLikeName(rawLinkedBusinessName)
      ? null
      : rawLinkedBusinessName
    : null;
  const linkedWebsite =
    lead?.website ?? (contact.leadId ? contact.website : null);
  const isLinked = Boolean(
    lead || (contact.leadId && rawLinkedBusinessName?.trim()),
  );
  const displayName =
    contact.label?.trim() ||
    linkedBusinessName ||
    formatWhatsAppNumber(contact.e164);
  return {
    displayName,
    businessName: linkedBusinessName,
    personName: lead?.contactName ?? contact.profileName,
    location: lead?.location ?? null,
    website: linkedWebsite,
    logoUrl: lead?.logoUrl ?? null,
    placePhotoUrl: lead?.placePhotoUrl ?? null,
    phone: formatWhatsAppNumber(contact.e164),
    partyId: lead?.party.partyId ?? null,
    leadId: contact.leadId,
    isLinked,
  };
}

/**
 * A resolver that keeps each contact's identity until that contact (or the business records)
 * changes. A contact that was not touched keeps its object when the list is updated, so
 * changing one contact redoes one identity, not thousands.
 */
export function createOutreachIdentityResolver() {
  let records: BusinessRecords | null | undefined;
  let cache = new WeakMap<WhatsAppContact, OutreachContactIdentity>();
  return (
    contact: WhatsAppContact,
    businessRecords: BusinessRecords | null | undefined,
  ): OutreachContactIdentity => {
    if (businessRecords !== records) {
      records = businessRecords;
      cache = new WeakMap();
    }
    let identity = cache.get(contact);
    if (!identity) {
      identity = resolveOutreachContactIdentity(contact, businessRecords);
      cache.set(contact, identity);
    }
    return identity;
  };
}

/** Customer records by party and by lead, first record first, as a linear search finds them. */
export type CustomerRecordIndex = Readonly<{
  byParty: ReadonlyMap<string, CustomerRecordView>;
  byLead: ReadonlyMap<string, CustomerRecordView>;
}>;

export function buildCustomerRecordIndex(
  records: readonly CustomerRecordView[],
): CustomerRecordIndex {
  const byParty = new Map<string, CustomerRecordView>();
  const byLead = new Map<string, CustomerRecordView>();
  for (const record of records) {
    if (record.partyId && !byParty.has(record.partyId)) {
      byParty.set(record.partyId, record);
    }
    if (record.leadId && !byLead.has(record.leadId)) {
      byLead.set(record.leadId, record);
    }
  }
  return { byParty, byLead };
}

/** `customerRecordForContact` without a search per contact. The same answer. */
export function customerRecordFromIndex(
  contact: WhatsAppContact,
  identity: OutreachContactIdentity,
  index: CustomerRecordIndex,
): CustomerRecordView | null {
  const matchedByParty = identity.partyId
    ? index.byParty.get(identity.partyId)
    : undefined;
  if (matchedByParty) return matchedByParty;
  return (
    (contact.leadId ? index.byLead.get(contact.leadId) : undefined) ?? null
  );
}

export function customerRecordForContact(
  contact: WhatsAppContact,
  identity: OutreachContactIdentity,
  records: readonly CustomerRecordView[],
): CustomerRecordView | null {
  const matchedByParty = identity.partyId
    ? records.find((record) => record.partyId === identity.partyId)
    : null;
  if (matchedByParty) return matchedByParty;
  return contact.leadId
    ? (records.find((record) => record.leadId === contact.leadId) ?? null)
    : null;
}

export function customerRecordNextStep(
  record: CustomerRecordView | null,
): string | null {
  const entry = record?.timeline.at(-1);
  if (!entry) return null;
  return entry.title || entry.detail || null;
}
