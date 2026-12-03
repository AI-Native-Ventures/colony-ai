import type { ProspectStage } from "./businessRecordContract";
import type { BusinessRecords } from "./businessRecordRelay";

type ProspectRow = BusinessRecords["prospects"][number];

export type PipelineProspectGroups = Readonly<{
  prospects: ProspectRow[];
  openProspects: ProspectRow[];
  newClientsCount: number;
  potentialValueMinor: number;
  byStage: ReadonlyMap<ProspectStage, readonly ProspectRow[]>;
}>;

export function groupPipelineProspects(
  rows: readonly ProspectRow[],
): PipelineProspectGroups {
  const prospects: ProspectRow[] = [];
  const openProspects: ProspectRow[] = [];
  const byStage = new Map<ProspectStage, ProspectRow[]>();
  let newClientsCount = 0;
  let potentialValueMinor = 0;

  for (const row of rows) {
    const prospect = row.record.prospect;
    if (
      row.record.status !== "active" ||
      prospect.qualification !== "qualified"
    ) {
      continue;
    }
    prospects.push(row);
    const stageRows = byStage.get(prospect.stage) ?? [];
    stageRows.push(row);
    byStage.set(prospect.stage, stageRows);

    if (prospect.stage === "won") newClientsCount += 1;
    if (prospect.stage !== "won" && prospect.stage !== "lost") {
      openProspects.push(row);
      potentialValueMinor += prospect.potentialMonthlyValueMinor ?? 0;
    }
  }

  return {
    prospects,
    openProspects,
    newClientsCount,
    potentialValueMinor,
    byStage,
  };
}
