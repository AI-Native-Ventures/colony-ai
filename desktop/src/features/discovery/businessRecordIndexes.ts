import type { BusinessRecords } from "./businessRecordRelay";

type BusinessProspectRow = BusinessRecords["prospects"][number];
type RecordsWithProspects = Pick<BusinessRecords, "prospects">;

const prospectIndexes = new WeakMap<
  RecordsWithProspects,
  Map<string, BusinessProspectRow>
>();
const emptyProspectIndex = new Map<string, BusinessProspectRow>();

export function buildBusinessProspectIndex(
  prospects: readonly BusinessProspectRow[],
): Map<string, BusinessProspectRow> {
  const index = new Map<string, BusinessProspectRow>();
  for (const row of prospects) {
    if (!index.has(row.record.prospectId)) {
      index.set(row.record.prospectId, row);
    }
  }
  return index;
}

/** Reuses the first-match prospect index while a records snapshot is unchanged. */
export function businessProspectIndex(
  records: RecordsWithProspects | null | undefined,
): ReadonlyMap<string, BusinessProspectRow> {
  if (!records) return emptyProspectIndex;
  let index = prospectIndexes.get(records);
  if (!index) {
    index = buildBusinessProspectIndex(records.prospects);
    prospectIndexes.set(records, index);
  }
  return index;
}
