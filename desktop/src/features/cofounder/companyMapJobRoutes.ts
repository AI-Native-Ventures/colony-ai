import type { FunctionId } from "./cofounderRecords";
import { COMPANY_MAP_JOBS, FUNCTION_ORDER } from "./functions";

/**
 * Where a Sales job goes. Only Sales has jobs on the company map; the other
 * four parts open the chat with their head instead (see
 * `companyMapPartClickAction`).
 */
export type CompanyMapJobRoute =
  | {
      kind: "app";
      to: "/discovery" | "/leads" | "/clients";
    }
  | { kind: "whatsapp"; tab: CompanyMapWhatsAppTab };

export type CompanyMapWhatsAppTab = "needs-you" | "chats" | "pipeline";

/** A screen-backed job that can open in the persistent map canvas window. */
export type CompanyMapStaticWindowJob = {
  functionId: Extract<FunctionId, "sales">;
  jobName: string;
};

/** A supported map-window root. */
export type CompanyMapWindowJob = CompanyMapStaticWindowJob;

const ROUTES: Record<string, CompanyMapJobRoute> = {
  "sales:Lead finding": { kind: "app", to: "/discovery" },
  "sales:Outreach": { kind: "whatsapp", tab: "needs-you" },
  "sales:Follow-ups": { kind: "whatsapp", tab: "chats" },
  "sales:Quotes": { kind: "app", to: "/clients" },
  "sales:Closing": { kind: "whatsapp", tab: "pipeline" },
};

const MAP_WINDOW_JOBS: readonly CompanyMapStaticWindowJob[] = [
  { functionId: "sales", jobName: "Lead finding" },
  { functionId: "sales", jobName: "Outreach" },
  { functionId: "sales", jobName: "Follow-ups" },
  { functionId: "sales", jobName: "Quotes" },
  { functionId: "sales", jobName: "Closing" },
];

/** Resolve a Sales job to its screen or the Outreach desk, or null if unknown. */
export function getCompanyMapJobRoute(
  functionId: FunctionId,
  jobName: string,
): CompanyMapJobRoute | null {
  return ROUTES[`${functionId}:${jobName}`] ?? null;
}

export function companyMapJobKey(
  functionId: FunctionId,
  jobName: string,
): string {
  return `${functionId}:${jobName}`;
}

/**
 * A map-origin marker disambiguates shared routes. Unmarked deep links still
 * resolve to the documented default map job for that route.
 */
export function companyMapWindowSearch(
  functionId: FunctionId,
  jobName: string,
): { mapJob: string } | undefined {
  const key = companyMapJobKey(functionId, jobName);
  return Object.hasOwn(ROUTES, key) ? { mapJob: key } : undefined;
}

/** Builds the map-job trail search for a channel desk or its setup fallback. */
export function companyMapWhatsAppSearch(
  mapJob: string | undefined,
  tab: CompanyMapWhatsAppTab,
  target: "channel",
): { mapJob: string | undefined; whatsappDeskTab: CompanyMapWhatsAppTab };
export function companyMapWhatsAppSearch(
  mapJob: string | undefined,
  tab: CompanyMapWhatsAppTab,
  target: "setup",
): { mapJob: string | undefined; outreachDeskTab: CompanyMapWhatsAppTab };
export function companyMapWhatsAppSearch(
  mapJob: string | undefined,
  tab: CompanyMapWhatsAppTab,
  target: "channel" | "setup",
) {
  return target === "channel"
    ? { mapJob, whatsappDeskTab: tab }
    : { mapJob, outreachDeskTab: tab };
}

function windowJobFromKey(value: unknown): CompanyMapWindowJob | null {
  if (typeof value !== "string") return null;
  return (
    MAP_WINDOW_JOBS.find(
      (job) => companyMapJobKey(job.functionId, job.jobName) === value,
    ) ?? null
  );
}

/** Confirms a persisted trail root is one of the supported map jobs. */
export function isCompanyMapWindowJob(
  value: unknown,
): value is CompanyMapWindowJob {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { functionId?: unknown; jobName?: unknown };
  return MAP_WINDOW_JOBS.some(
    (job) =>
      job.functionId === candidate.functionId &&
      job.jobName === candidate.jobName,
  );
}

function windowJobMatchesRoute(
  job: CompanyMapWindowJob,
  pathname: string,
  search: Record<string, unknown>,
): boolean {
  if (
    job.jobName === "Outreach" &&
    (pathname === "/leads" ||
      pathname === "/lists" ||
      pathname.startsWith("/lists/") ||
      (pathname.startsWith("/channels/") &&
        (search.whatsappDeskTab === "needs-you" ||
          search.whatsappDeskTab === "pipeline" ||
          search.whatsappDeskTab === "chats" ||
          search.whatsappDeskTab === "discussion")))
  ) {
    return true;
  }
  const route = getCompanyMapJobRoute(job.functionId, job.jobName);
  if (!route) return false;
  if (route.kind === "app") return pathname === route.to;
  return (
    pathname.startsWith("/channels/") && search.whatsappDeskTab === route.tab
  );
}

function defaultWindowJobForRoute(
  pathname: string,
  search: Record<string, unknown>,
): CompanyMapWindowJob | null {
  if (pathname === "/discovery") {
    return { functionId: "sales", jobName: "Lead finding" };
  }
  if (
    pathname === "/leads" ||
    pathname === "/lists" ||
    pathname.startsWith("/lists/")
  ) {
    return { functionId: "sales", jobName: "Outreach" };
  }
  if (pathname === "/clients") {
    return { functionId: "sales", jobName: "Quotes" };
  }
  if (pathname.startsWith("/channels/") && search.whatsappDeskTab === "chats") {
    return { functionId: "sales", jobName: "Follow-ups" };
  }
  if (
    pathname.startsWith("/channels/") &&
    (search.whatsappDeskTab === "needs-you" ||
      search.whatsappDeskTab === "discussion")
  ) {
    return { functionId: "sales", jobName: "Outreach" };
  }
  if (
    pathname.startsWith("/channels/") &&
    search.whatsappDeskTab === "pipeline"
  ) {
    return { functionId: "sales", jobName: "Closing" };
  }
  return null;
}

/** Resolve a supported map-window job from a real route and its search state. */
export function companyMapWindowJobForRoute(
  pathname: string,
  search: Record<string, unknown> = {},
): CompanyMapWindowJob | null {
  if (typeof search.mapJob === "string") {
    const markedJob = windowJobFromKey(search.mapJob);
    return markedJob && windowJobMatchesRoute(markedJob, pathname, search)
      ? markedJob
      : null;
  }
  return defaultWindowJobForRoute(pathname, search);
}

/** Every job the map draws has a destination in the route table. */
export function hasRouteForEveryCompanyMapJob(): boolean {
  return FUNCTION_ORDER.every((functionId) =>
    COMPANY_MAP_JOBS[functionId].every((jobName) =>
      Object.hasOwn(ROUTES, companyMapJobKey(functionId, jobName)),
    ),
  );
}
