import type { WhatsAppContact } from "./whatsappOutreachModels";

export type WhatsAppContactIndexes = Readonly<{
  byLeadId: ReadonlyMap<string, WhatsAppContact>;
  byWaId: ReadonlyMap<string, WhatsAppContact>;
  byNumberDigits: ReadonlyMap<string, WhatsAppContact>;
}>;

export function buildWhatsAppContactIndexes(
  contacts: readonly WhatsAppContact[],
): WhatsAppContactIndexes {
  const byLeadId = new Map<string, WhatsAppContact>();
  const byWaId = new Map<string, WhatsAppContact>();
  const byNumberDigits = new Map<string, WhatsAppContact>();
  const setFirst = (
    index: Map<string, WhatsAppContact>,
    key: string | null,
    contact: WhatsAppContact,
  ) => {
    if (key !== null && !index.has(key)) index.set(key, contact);
  };

  for (const contact of contacts) {
    setFirst(byLeadId, contact.leadId, contact);
    setFirst(byWaId, contact.waId, contact);
    setFirst(byNumberDigits, contact.e164.replace(/\D/gu, ""), contact);
    setFirst(byNumberDigits, contact.waId, contact);
  }

  return { byLeadId, byWaId, byNumberDigits };
}
