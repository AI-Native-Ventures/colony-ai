import assert from "node:assert/strict";
import test from "node:test";

const { buildWhatsAppContactIndexes } = await import(
  "./whatsappContactIndexes.ts"
);

function contact(overrides = {}) {
  return {
    leadId: null,
    waId: "27825550000",
    e164: "+27825550000",
    ...overrides,
  };
}

test("contact indexes preserve first-match behavior for lead, WhatsApp id, and phone", () => {
  const first = contact({ leadId: "lead-1" });
  const duplicate = contact({ leadId: "lead-1", waId: "27825550000" });
  const byPhone = contact({
    leadId: "lead-2",
    waId: "27825550001",
    e164: "+27825550002",
  });
  const indexes = buildWhatsAppContactIndexes([first, duplicate, byPhone]);

  assert.equal(indexes.byLeadId.get("lead-1"), first);
  assert.equal(indexes.byWaId.get("27825550000"), first);
  assert.equal(indexes.byNumberDigits.get("27825550000"), first);
  assert.equal(indexes.byNumberDigits.get("27825550002"), byPhone);
  assert.equal(indexes.byLeadId.get("missing"), undefined);
});

test("number index resolves an earlier phone match before a later WhatsApp id match", () => {
  const earlierPhone = contact({
    leadId: "phone-owner",
    waId: "27825550010",
    e164: "+27825550099",
  });
  const laterWhatsAppId = contact({
    leadId: "wa-owner",
    waId: "27825550099",
    e164: "+27825550011",
  });
  const indexes = buildWhatsAppContactIndexes([earlierPhone, laterWhatsAppId]);

  assert.equal(indexes.byNumberDigits.get("27825550099"), earlierPhone);
});

test("contact indexes preserve matches for empty ids and numbers", () => {
  const empty = contact({ leadId: "", waId: "", e164: "" });
  const indexes = buildWhatsAppContactIndexes([empty]);

  assert.equal(indexes.byLeadId.get(""), empty);
  assert.equal(indexes.byWaId.get(""), empty);
  assert.equal(indexes.byNumberDigits.get(""), empty);
});
