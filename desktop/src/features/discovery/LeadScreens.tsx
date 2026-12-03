import { Link, useNavigate } from "@tanstack/react-router";

import {
  BusinessTabs,
  formatZar,
  W10Button,
  W10Heading,
  W10Page,
} from "./BusinessCommon";
import { STAGES, type LeadContext } from "./leadShared";
import { groupPipelineProspects } from "./pipelineRows";

export { LeadDetailScreen } from "./LeadDetailScreen";
export { LeadsScreen } from "./LeadsScreen";

export function PipelineScreen(context: LeadContext) {
  const navigate = useNavigate();
  const pipeline = groupPipelineProspects(context.records.prospects);

  return (
    <W10Page wide testId="w10-pipeline-page">
      <W10Heading
        actions={
          <W10Button
            onClick={() => void navigate({ to: "/discovery" })}
            variant="primary"
          >
            Find prospects
          </W10Button>
        }
        sameDeskActions
        title="Pipeline"
      />
      <BusinessTabs active="pipeline" />
      <section aria-label="Pipeline summary" className="w10-metrics">
        <Metric
          label="Open opportunities"
          value={pipeline.openProspects.length.toString()}
        />
        <Metric
          label="New clients"
          value={pipeline.newClientsCount.toString()}
        />
        <Metric
          label="Monthly opportunity"
          value={formatZar(pipeline.potentialValueMinor)}
          note="Potential service value"
        />
      </section>
      <div className="w10-pipeline-board">
        {STAGES.map((item) => {
          const cards = pipeline.byStage.get(item.value) ?? [];
          return (
            <section
              aria-label={item.label}
              className="w10-pipeline-column"
              key={item.value}
            >
              <h2>
                {item.label}
                <small>{cards.length}</small>
              </h2>
              {cards.map((row) => {
                const prospect = row.record.prospect;
                return (
                  <Link
                    className="w10-opportunity-card"
                    key={row.eventId}
                    params={{ prospectId: row.record.prospectId }}
                    to="/sales/lead/$prospectId"
                  >
                    <strong>{prospect.party.displayName}</strong>
                    <p className="w10-opportunity-value">
                      {formatZar(prospect.potentialMonthlyValueMinor)}
                    </p>
                    <small>{prospect.contactName ?? ""}</small>
                  </Link>
                );
              })}
            </section>
          );
        })}
      </div>
    </W10Page>
  );
}

function Metric({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className="w10-metric">
      <small>{label}</small>
      <strong>{value}</strong>
      {note ? <span>{note}</span> : null}
    </div>
  );
}
