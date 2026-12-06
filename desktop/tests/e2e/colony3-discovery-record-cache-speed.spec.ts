import { expect, test, type Page } from "@playwright/test";

import { BUSINESS_RECORD_SYNC_KINDS } from "../../src/features/discovery/businessRecordSync";
import {
  KIND_DISCOVERY_CAMPAIGN_HEAD,
  KIND_PROSPECT_HEAD,
} from "../../src/features/discovery/businessRecordContract";
import { referenceSalesRecordEvents } from "../../src/testing/e2eReferenceWorkspace";
import { MOCK_TENANT_COMMUNITY_ID } from "../../src/testing/e2eTenant";
import { installMockBridge } from "../helpers/bridge";
import { fixture, seedCofounderTheme } from "./cofounder-map-fixtures";

const CAMPAIGN_ID = "1e1a7000-0000-4000-9000-000000009001";
const CAMPAIGN_NAME = "All prospects, South Africa";
const CAMPAIGN_PROSPECT_COUNT = 2_000;
const REFERENCE_PROSPECT_COUNT = 6_500;
const PROSPECT_PAGE_SIZE = 500;
const MOCK_BUSINESS_RECORD_RTT_MS = 400;
const COLD_LOAD_TIMEOUT_MS = 30_000;
const CAMPAIGN_SEARCH_RENDER_BUDGET_MS = 100;
const CACHED_CAMPAIGN_OPEN_BUDGET_MS = 1_000;
const SNAPSHOT_RESTART_BUDGET_MS = 1_000;
const PERFORMANCE_QUERY = "olive house 1993";
const BUSINESS_RECORD_HISTORY_KINDS = new Set(
  BUSINESS_RECORD_SYNC_KINDS.map(({ kind }) => kind),
);

function prospectIds(leadCount: number): string[] {
  return referenceSalesRecordEvents("a".repeat(64), MOCK_TENANT_COMMUNITY_ID, {
    leadCount,
  })
    .filter((event) => event.kind === KIND_PROSPECT_HEAD)
    .map((event) => {
      const content = JSON.parse(event.content) as { prospectId: string };
      return content.prospectId;
    });
}

async function installCampaignFixture(page: Page) {
  const campaignProspectIds = prospectIds(CAMPAIGN_PROSPECT_COUNT);
  await page.addInitScript(() => {
    const testWindow = window as Window & {
      __BUZZ_E2E_CAPTURE_RELAY_CONTROL_FRAMES__?: boolean;
      __BUZZ_E2E_RELAY_CONTROL_FRAMES__?: Array<{
        at: number;
        frame: unknown[];
      }>;
      __BUZZ_E2E_DISCOVERY_LONG_TASKS__?: Array<{
        duration: number;
        startTime: number;
      }>;
    };
    testWindow.__BUZZ_E2E_CAPTURE_RELAY_CONTROL_FRAMES__ = true;
    testWindow.__BUZZ_E2E_RELAY_CONTROL_FRAMES__ = [];
    testWindow.__BUZZ_E2E_DISCOVERY_LONG_TASKS__ = [];
    if (typeof PerformanceObserver === "undefined") return;
    new PerformanceObserver((list) => {
      testWindow.__BUZZ_E2E_DISCOVERY_LONG_TASKS__?.push(
        ...list.getEntries().map((entry) => ({
          duration: entry.duration,
          startTime: entry.startTime,
        })),
      );
    }).observe({ type: "longtask", buffered: true });
  });
  await page.addInitScript(
    ({ campaignId, prospectIds }) => {
      const campaign = {
        id: campaignId,
        name: "All prospects, South Africa",
        audience: "businesses",
        industryId: "home-living",
        industryName: "Home & Living",
        verticalId: "home-furnishings-retailers",
        verticalName: "Home furnishings retailers",
        location: "South Africa",
        target: prospectIds.length,
        count: prospectIds.length,
        budgetUsd: 0,
        criteria: "",
        status: "complete",
        prospectIds,
        created: false,
        runBy: { name: "Aya", pubkey: "a".repeat(64) },
        postedInSales: true,
        simulated: true,
      };
      const listeners = new Set<(next: typeof campaign | null) => void>();
      const recordProviderTiming = (operation: string, startedAt: number) => {
        const trace = (
          window as Window & {
            __BUZZ_E2E_DISCOVERY_OPEN_TRACE__?: {
              providerEvents: Array<{
                at: number;
                durationMs: number;
                operation: string;
              }>;
            };
          }
        ).__BUZZ_E2E_DISCOVERY_OPEN_TRACE__;
        if (trace) {
          trace.providerEvents.push({
            at: performance.now(),
            durationMs: performance.now() - startedAt,
            operation,
          });
        }
      };
      const provider = {
        getCurrent: () => {
          const startedAt = performance.now();
          const current = campaign;
          recordProviderTiming("getCurrent", startedAt);
          return current;
        },
        getCampaigns: () => [campaign],
        select: async () => {
          const startedAt = performance.now();
          for (const listener of listeners) listener(campaign);
          recordProviderTiming("select", startedAt);
        },
        subscribe: (listener: (next: typeof campaign | null) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        start: async () => campaign,
        getContinuation: () => null,
        continueCampaign: async () => undefined,
        pause: async () => undefined,
        resume: async () => undefined,
        cancel: async () => undefined,
        retry: async () => undefined,
      };
      (
        window as Window & {
          __BUZZ_E2E_W10_DISCOVERY_PROVIDER__?: typeof provider;
        }
      ).__BUZZ_E2E_W10_DISCOVERY_PROVIDER__ = provider;
    },
    { campaignId: CAMPAIGN_ID, prospectIds: campaignProspectIds },
  );
  await seedCofounderTheme(page, "light");
  await page.emulateMedia({ colorScheme: "light" });
  await installMockBridge(
    page,
    {
      ...fixture(),
      referenceWorkspace: true,
      referenceWorkspaceDiscoveryStandIn: false,
      referenceWorkspaceLeadCount: REFERENCE_PROSPECT_COUNT,
      referenceBusinessRecordReadDelayMs: MOCK_BUSINESS_RECORD_RTT_MS,
      referenceWorkspaceOutreachReady: true,
    },
    { previewFeatureOverrides: { map_home: true } },
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  const loadStartedAt = Date.now();
  await page.goto("/#/campaign");
  await expect(page.getByTestId("map-shell-bar")).toBeVisible({
    timeout: 15_000,
  });
  // The cold load is deliberately slow (15 history requests at 400 ms each,
  // about 7 s). Give it its own budget so the result does not depend on the
  // project's default expect timeout (5 s in essential, 15 s in integration).
  await expect(page.getByTestId("w10-campaign-page")).toBeVisible({
    timeout: COLD_LOAD_TIMEOUT_MS,
  });
  await expect(page.locator(".c3l-match-count")).toHaveText(
    `${CAMPAIGN_PROSPECT_COUNT} of ${CAMPAIGN_PROSPECT_COUNT} match`,
    { timeout: COLD_LOAD_TIMEOUT_MS },
  );
  return {
    campaignProspectIds,
    coldLoadMs: Date.now() - loadStartedAt,
  };
}

async function capturedBusinessRequests(page: Page) {
  return page.evaluate(
    ({ kindValues, campaignHeadKind }) => {
      const testWindow = window as Window & {
        __BUZZ_E2E_RELAY_FRAMES__?: Array<{ at: number; frame: unknown[] }>;
      };
      let fullHistoryRequests = 0;
      let deltaRequests = 0;
      let campaignHeadViews = 0;
      const fullHistoryFilters: unknown[] = [];
      const requestTimeline: string[] = [];
      for (const { at, frame } of testWindow.__BUZZ_E2E_RELAY_FRAMES__ ?? []) {
        if (frame[0] !== "REQ") continue;
        const filters = frame.slice(2).filter((candidate) => {
          if (typeof candidate !== "object" || candidate === null) return false;
          const filter = candidate as { kinds?: unknown; limit?: unknown };
          return (
            filter.limit === 500 &&
            Array.isArray(filter.kinds) &&
            filter.kinds.length === 1 &&
            kindValues.includes(filter.kinds[0] as number)
          );
        }) as Array<{ kinds: number[]; since?: unknown; until?: unknown }>;
        if (filters.length === 0) continue;
        const kindList = filters.map((filter) => filter.kinds[0]).join(",");
        if (filters.every((filter) => typeof filter.since === "number")) {
          deltaRequests += 1;
          requestTimeline.push(`${Math.round(at)} delta ${kindList}`);
          continue;
        }
        // CampaignRelaySync reads the current campaign heads (one filter, no
        // paging cursor) each time a business route mounts. That is a small
        // view of one page, not a history load; the full loader asks for
        // campaign heads together with the other relay-signed kinds.
        const [onlyFilter] = filters;
        if (
          frame.length === 3 &&
          filters.length === 1 &&
          onlyFilter?.kinds[0] === campaignHeadKind &&
          onlyFilter.since === undefined &&
          onlyFilter.until === undefined
        ) {
          campaignHeadViews += 1;
          requestTimeline.push(`${Math.round(at)} view ${kindList}`);
          continue;
        }
        fullHistoryRequests += 1;
        fullHistoryFilters.push(frame.slice(2));
        requestTimeline.push(`${Math.round(at)} full ${kindList}`);
      }
      return {
        fullHistoryRequests,
        deltaRequests,
        campaignHeadViews,
        fullHistoryFilters,
        requestTimeline,
      };
    },
    {
      kindValues: [...BUSINESS_RECORD_HISTORY_KINDS],
      campaignHeadKind: KIND_DISCOVERY_CAMPAIGN_HEAD,
    },
  );
}

async function openDiagnosticRequests(page: Page, startedAt: number) {
  return page.evaluate((openStartedAt) => {
    const testWindow = window as Window & {
      __BUZZ_E2E_RELAY_FRAMES__?: Array<{ at: number; frame: unknown[] }>;
      __BUZZ_E2E_RELAY_CONTROL_FRAMES__?: Array<{
        at: number;
        frame: unknown[];
      }>;
      __BUZZ_E2E_DISCOVERY_OPEN_TRACE__?: {
        campaignClickDispatchedAt: number | null;
        campaignRowsReadyAt: number | null;
        domEvents: Array<{
          at: number;
          hash: string;
          hasCampaignPage: boolean;
          hasMatchCount: boolean;
          matchCount: string | null;
        }>;
        providerEvents: Array<{
          at: number;
          durationMs: number;
          operation: string;
        }>;
        queryEvents: Array<{
          at: number;
          fetchStatus: string;
          queryKey: unknown[];
          status: string;
        }>;
      };
      __BUZZ_E2E_QUERY_CLIENT__?: {
        getQueryCache?: () => {
          findAll: (filters: { queryKey: string[] }) => Array<{
            queryKey: unknown[];
            state: {
              data?: { prospects?: unknown[] };
              fetchStatus: string;
              status: string;
            };
          }>;
        };
      };
      __BUZZ_E2E_DISCOVERY_LONG_TASKS__?: Array<{
        duration: number;
        startTime: number;
      }>;
    };
    const openedAt = performance.timeOrigin + openStartedAt;
    const controlFrames = testWindow.__BUZZ_E2E_RELAY_CONTROL_FRAMES__ ?? [];
    const requests = (testWindow.__BUZZ_E2E_RELAY_FRAMES__ ?? [])
      .filter(({ at, frame }) => at >= openedAt && frame[0] === "REQ")
      .map(({ at, frame }) => {
        const reply = controlFrames.find(
          ({ at: replyAt, frame: candidate }) =>
            replyAt >= at &&
            candidate[1] === frame[1] &&
            ["EOSE", "CLOSED", "NOTICE"].includes(candidate[0] as string),
        );
        return {
          afterOpenMs: Math.round(at - openedAt),
          filters: frame.slice(2),
          replyAfterOpenMs: reply ? Math.round(reply.at - openedAt) : null,
          roundTripMs: reply ? Math.round(reply.at - at) : null,
        };
      });
    const cachedBusinessRecords =
      testWindow.__BUZZ_E2E_QUERY_CLIENT__
        ?.getQueryCache?.()
        .findAll({ queryKey: ["w10-business-records"] })
        .map(({ queryKey, state }) => ({
          queryKey,
          fetchStatus: state.fetchStatus,
          prospectCount: state.data?.prospects?.length ?? null,
          status: state.status,
        })) ?? [];
    const longTasks = (testWindow.__BUZZ_E2E_DISCOVERY_LONG_TASKS__ ?? [])
      .filter(({ startTime }) => startTime >= openStartedAt)
      .map(({ duration, startTime }) => ({
        afterOpenMs: Math.round(startTime - openStartedAt),
        durationMs: Math.round(duration),
      }));
    const trace = testWindow.__BUZZ_E2E_DISCOVERY_OPEN_TRACE__;
    const campaignClickDispatchedAt = trace?.campaignClickDispatchedAt ?? null;
    const campaignRowsReadyAt = trace?.campaignRowsReadyAt ?? null;
    const clickToRowsReadyMs =
      campaignClickDispatchedAt !== null && campaignRowsReadyAt !== null
        ? Math.round(campaignRowsReadyAt - campaignClickDispatchedAt)
        : null;
    return {
      cachedBusinessRecords,
      campaignClickDispatchedAt,
      campaignRowsReadyAt,
      clickToRowsReadyMs,
      domEvents: trace?.domEvents ?? [],
      longTasks,
      providerEvents: trace?.providerEvents ?? [],
      queryEvents: trace?.queryEvents ?? [],
      requests,
    };
  }, startedAt);
}

async function beginCachedOpenTrace(
  page: Page,
  expectedMatchCount: string,
): Promise<number> {
  return page.evaluate((readyText) => {
    const testWindow = window as Window & {
      __BUZZ_E2E_DISCOVERY_OPEN_TRACE__?: {
        campaignClickDispatchedAt: number | null;
        campaignRowsReadyAt: number | null;
        domEvents: Array<{
          at: number;
          hash: string;
          hasCampaignPage: boolean;
          hasMatchCount: boolean;
          matchCount: string | null;
        }>;
        providerEvents: Array<{
          at: number;
          durationMs: number;
          operation: string;
        }>;
        queryEvents: Array<{
          at: number;
          fetchStatus: string;
          queryKey: unknown[];
          status: string;
        }>;
      };
      __BUZZ_E2E_QUERY_CLIENT__?: {
        getQueryCache?: () => {
          subscribe?: (
            listener: (event: {
              query?: {
                queryKey: unknown[];
                state: { fetchStatus: string; status: string };
              };
            }) => void,
          ) => () => void;
        };
      };
    };
    const startedAt = performance.now();
    const trace = {
      campaignClickDispatchedAt: null as number | null,
      campaignRowsReadyAt: null as number | null,
      domEvents: [] as Array<{
        at: number;
        hash: string;
        hasCampaignPage: boolean;
        hasMatchCount: boolean;
        matchCount: string | null;
      }>,
      providerEvents: [] as Array<{
        at: number;
        durationMs: number;
        operation: string;
      }>,
      queryEvents: [] as Array<{
        at: number;
        fetchStatus: string;
        queryKey: unknown[];
        status: string;
      }>,
    };
    testWindow.__BUZZ_E2E_DISCOVERY_OPEN_TRACE__ = trace;
    const recordDom = () => {
      const pageRoot = document.querySelector(
        '[data-testid="w10-campaign-page"]',
      );
      const matchCount = document.querySelector(".c3l-match-count");
      const last = trace.domEvents[trace.domEvents.length - 1];
      const next = {
        at: performance.now(),
        hash: window.location.hash,
        hasCampaignPage: Boolean(pageRoot),
        hasMatchCount: Boolean(matchCount),
        matchCount: matchCount?.textContent?.trim() ?? null,
      };
      if (
        trace.campaignClickDispatchedAt !== null &&
        trace.campaignRowsReadyAt === null &&
        next.hasCampaignPage &&
        next.matchCount === readyText
      ) {
        trace.campaignRowsReadyAt = next.at;
      }
      if (
        !last ||
        last.hash !== next.hash ||
        last.hasCampaignPage !== next.hasCampaignPage ||
        last.hasMatchCount !== next.hasMatchCount ||
        last.matchCount !== next.matchCount
      ) {
        trace.domEvents.push(next);
      }
    };
    document.addEventListener(
      "click",
      (event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-testid="discovery-campaign-row"]')
        ) {
          trace.campaignClickDispatchedAt = performance.now();
          trace.campaignRowsReadyAt = null;
        }
      },
      true,
    );
    recordDom();
    new MutationObserver(recordDom).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    testWindow.__BUZZ_E2E_QUERY_CLIENT__
      ?.getQueryCache?.()
      ?.subscribe?.((event) => {
        const query = event.query;
        if (!query) return;
        trace.queryEvents.push({
          at: performance.now(),
          fetchStatus: query.state.fetchStatus,
          queryKey: query.queryKey,
          status: query.state.status,
        });
        if (trace.queryEvents.length > 300) trace.queryEvents.shift();
      });
    return startedAt;
  }, expectedMatchCount);
}

async function hasCompleteStoredSnapshot(page: Page): Promise<boolean> {
  return page.evaluate(
    (expectedProspects) =>
      new Promise<boolean>((resolve) => {
        const request = indexedDB.open("colony-business-records", 1);
        request.onerror = () => resolve(false);
        request.onsuccess = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains("snapshots")) {
            database.close();
            resolve(false);
            return;
          }
          const read = database
            .transaction("snapshots", "readonly")
            .objectStore("snapshots")
            .getAll();
          read.onerror = () => {
            database.close();
            resolve(false);
          };
          read.onsuccess = () => {
            const complete = read.result.some(
              (snapshot) =>
                snapshot?.version === 1 &&
                snapshot.records?.prospects?.length === expectedProspects &&
                Object.keys(snapshot.records?.truncated ?? {}).length === 0,
            );
            database.close();
            resolve(complete);
          };
        };
      }),
    REFERENCE_PROSPECT_COUNT,
  );
}

async function clickCampaignsList(page: Page) {
  await page.evaluate(() => {
    window.location.hash = "/discovery";
  });
  await expect(page.getByTestId("w10-discovery-page")).toBeVisible();
  await page
    .getByRole("button", { name: /^Campaigns( · [\d,]+ running)?$/ })
    .click();
  return page.getByTestId("discovery-campaigns-page");
}

test("persists discovery records, merges live changes, and opens cached campaigns quickly", async ({
  page,
}) => {
  test.setTimeout(90_000);
  // Diagnostics for the request-count asserts: why a full load ran.
  const pageNotes: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    const businessNote = text.startsWith("Business records:");
    const problem = message.type() === "warning" || message.type() === "error";
    if ((businessNote || problem) && pageNotes.length < 30) {
      pageNotes.push(`${Date.now()} ${text.slice(0, 300)}`);
    }
  });
  const { campaignProspectIds, coldLoadMs } =
    await installCampaignFixture(page);
  const coldRequests = await capturedBusinessRequests(page);
  const coldDoneAt = Date.now();
  const prospectPages =
    1 +
    Math.ceil(
      (REFERENCE_PROSPECT_COUNT - PROSPECT_PAGE_SIZE) /
        (PROSPECT_PAGE_SIZE - 1),
    );
  // A grouped initial read and relay-owned read precede serial inclusive pages.
  const baselineRoundTrips = prospectPages + 1;
  const baselineRoundTripMs = baselineRoundTrips * MOCK_BUSINESS_RECORD_RTT_MS;
  // At this size, cold wait is dominated by relay round trips and the roughly
  // 13 MB JSON transfer, not by the table's in-memory row scans.
  console.log(
    `discovery cold baseline: measured=${coldLoadMs}ms modeled-relay=${baselineRoundTrips}x${MOCK_BUSINESS_RECORD_RTT_MS}ms=${baselineRoundTripMs}ms; repeated full loads also transfer the complete JSON payload`,
  );
  expect(coldRequests.fullHistoryRequests).toBe(baselineRoundTrips);
  expect(coldLoadMs).toBeGreaterThanOrEqual(baselineRoundTripMs * 0.8);

  const beforeCachedOpen = await capturedBusinessRequests(page);
  const navigationAt = Date.now();
  const campaignList = await clickCampaignsList(page);
  const campaignRow = campaignList
    .getByTestId("discovery-campaign-row")
    .filter({ hasText: CAMPAIGN_NAME });
  const cachedOpenTimeOrigin = await page.evaluate(
    () => performance.timeOrigin,
  );
  const cachedOpenStartedAt = await beginCachedOpenTrace(
    page,
    `${CAMPAIGN_PROSPECT_COUNT} of ${CAMPAIGN_PROSPECT_COUNT} match`,
  );
  await campaignRow.click();
  const testClickResolvedMs = await page.evaluate(
    (startedAt) => performance.now() - startedAt,
    cachedOpenStartedAt,
  );
  await expect(page.getByTestId("w10-campaign-page")).toBeVisible();
  const campaignPageVisibleMs = await page.evaluate(
    (startedAt) => performance.now() - startedAt,
    cachedOpenStartedAt,
  );
  await expect(page.locator(".c3l-match-count")).toHaveText(
    `${CAMPAIGN_PROSPECT_COUNT} of ${CAMPAIGN_PROSPECT_COUNT} match`,
  );
  const afterCachedOpen = await capturedBusinessRequests(page);
  const openDiagnostics = await openDiagnosticRequests(
    page,
    cachedOpenStartedAt,
  );
  const cachedOpenMs = openDiagnostics.clickToRowsReadyMs;
  console.log("discovery cached-open trace", {
    testClickResolvedMs: Math.round(testClickResolvedMs),
    traceStartToPageVisibleMs: Math.round(campaignPageVisibleMs),
    traceStartToRowsReadyMs: Math.round(
      await page.evaluate(
        (startedAt) => performance.now() - startedAt,
        cachedOpenStartedAt,
      ),
    ),
    clickToRowsReadyMs: cachedOpenMs,
    businessCache: openDiagnostics.cachedBusinessRecords,
    domEvents: openDiagnostics.domEvents,
    providerEvents: openDiagnostics.providerEvents,
    queryEvents: openDiagnostics.queryEvents,
    relayRequests: openDiagnostics.requests,
    longTasks: openDiagnostics.longTasks,
  });
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(
    cachedOpenTimeOrigin,
  );
  expect(cachedOpenMs).not.toBeNull();
  expect(cachedOpenMs ?? Infinity).toBeLessThan(CACHED_CAMPAIGN_OPEN_BUDGET_MS);
  const cachedOpenFull = afterCachedOpen.fullHistoryFilters.slice(
    beforeCachedOpen.fullHistoryRequests,
  );
  const cachedOpenFullText = JSON.stringify(cachedOpenFull);
  const timelineText = afterCachedOpen.requestTimeline.join("; ");
  const pageNotesText = pageNotes.join(" | ");
  expect(
    afterCachedOpen.fullHistoryRequests,
    `full-history REQs during cached open: ${cachedOpenFullText}; marks: cold-done=${coldDoneAt} navigation=${navigationAt}; timeline: ${timelineText}; page notes: ${pageNotesText}`,
  ).toBe(beforeCachedOpen.fullHistoryRequests);

  await expect
    .poll(() => hasCompleteStoredSnapshot(page), { timeout: 5_000 })
    .toBe(true);
  const restartStartedAt = Date.now();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("w10-campaign-page")).toBeVisible();
  await expect(page.locator(".c3l-match-count")).toHaveText(
    `${CAMPAIGN_PROSPECT_COUNT} of ${CAMPAIGN_PROSPECT_COUNT} match`,
  );
  const restartMs = Date.now() - restartStartedAt;
  const afterRestart = await capturedBusinessRequests(page);
  console.log(
    `discovery snapshot restart: measured=${restartMs}ms full-collection-REQs=${afterRestart.fullHistoryRequests} delta-REQs=${afterRestart.deltaRequests}`,
  );
  expect(restartMs).toBeLessThan(SNAPSHOT_RESTART_BUDGET_MS);
  const restartFullText = JSON.stringify(afterRestart.fullHistoryFilters);
  expect(
    afterRestart.fullHistoryRequests,
    `full-history REQs after restart: ${restartFullText}`,
  ).toBe(0);

  const searchStartedAt = await page.evaluate(() => performance.now());
  await page.getByLabel("Search prospects").fill(PERFORMANCE_QUERY);
  await expect(page.locator(".c3l-match-count")).toHaveText("1 of 2000 match");
  const searchMs = await page.evaluate(
    (startedAt) => performance.now() - startedAt,
    searchStartedAt,
  );
  expect(searchMs).toBeLessThan(CAMPAIGN_SEARCH_RENDER_BUDGET_MS);

  await expect
    .poll(
      () =>
        page.evaluate((kind) => {
          const testWindow = window as Window & {
            __BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?: (input: {
              channelName: string;
              kind: number;
            }) => boolean;
          };
          return testWindow.__BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?.({
            channelName: "Sales",
            kind,
          });
        }, KIND_PROSPECT_HEAD),
      { timeout: 5_000 },
    )
    .toBe(true);

  const targetProspectId = campaignProspectIds[0];
  const targetEvent = referenceSalesRecordEvents(
    "a".repeat(64),
    MOCK_TENANT_COMMUNITY_ID,
    { leadCount: CAMPAIGN_PROSPECT_COUNT },
  ).find((event) => {
    if (event.kind !== KIND_PROSPECT_HEAD) return false;
    return (
      (JSON.parse(event.content) as { prospectId?: string }).prospectId ===
      targetProspectId
    );
  });
  expect(targetEvent).toBeDefined();
  const updatedContent = JSON.parse(targetEvent?.content ?? "{}") as {
    prospect: { party: { displayName: string } };
  };
  updatedContent.prospect.party.displayName = "Live cache update proof";
  const targetDTag = targetEvent?.tags.find((tag) => tag[0] === "d")?.[1];
  const targetChannelId = targetEvent?.tags.find((tag) => tag[0] === "h")?.[1];
  expect(targetDTag).toBeTruthy();
  expect(targetChannelId).toBeTruthy();
  const beforeLiveUpdate = await capturedBusinessRequests(page);
  const liveUpdateStartedAt = await page.evaluate(() => performance.now());
  await page.evaluate(
    (input) => {
      const testWindow = window as Window & {
        __BUZZ_E2E_EMIT_MOCK_BUSINESS_RECORD_EVENT__?: (event: {
          channelId: string;
          kind: number;
          dTag: string;
          content: string;
          createdAt: number;
        }) => unknown;
      };
      testWindow.__BUZZ_E2E_EMIT_MOCK_BUSINESS_RECORD_EVENT__?.(input);
    },
    {
      channelId: targetChannelId as string,
      kind: KIND_PROSPECT_HEAD,
      dTag: targetDTag as string,
      content: JSON.stringify(updatedContent),
      createdAt: Math.floor(Date.now() / 1_000) + 1,
    },
  );
  await page.getByLabel("Search prospects").fill("Live cache update proof");
  await expect(page.locator(".c3l-match-count")).toHaveText("1 of 2000 match");
  await expect(
    page.getByRole("link", { name: /Live cache update proof/ }),
  ).toBeVisible();
  const liveUpdateMs = await page.evaluate(
    (startedAt) => performance.now() - startedAt,
    liveUpdateStartedAt,
  );
  const afterLiveUpdate = await capturedBusinessRequests(page);
  const liveFullHistoryRequests =
    afterLiveUpdate.fullHistoryRequests - beforeLiveUpdate.fullHistoryRequests;
  const liveDeltaRequests =
    afterLiveUpdate.deltaRequests - beforeLiveUpdate.deltaRequests;
  expect(liveFullHistoryRequests).toBe(0);

  const beforeStaleRefresh = afterLiveUpdate.deltaRequests;
  await expect
    .poll(async () => (await capturedBusinessRequests(page)).deltaRequests, {
      timeout: 35_000,
      intervals: [250, 500, 1_000],
    })
    .toBeGreaterThan(beforeStaleRefresh);
  await page.waitForTimeout(MOCK_BUSINESS_RECORD_RTT_MS + 100);

  const beforeStaleOpen = await capturedBusinessRequests(page);
  const reopenList = await clickCampaignsList(page);
  const reopenRow = reopenList
    .getByTestId("discovery-campaign-row")
    .filter({ hasText: CAMPAIGN_NAME });
  const staleOpenStartedAt = await beginCachedOpenTrace(
    page,
    `${CAMPAIGN_PROSPECT_COUNT} of ${CAMPAIGN_PROSPECT_COUNT} match`,
  );
  await reopenRow.click();
  await expect(page.locator(".c3l-match-count")).toHaveText(
    `${CAMPAIGN_PROSPECT_COUNT} of ${CAMPAIGN_PROSPECT_COUNT} match`,
  );
  const staleOpenDiagnostics = await openDiagnosticRequests(
    page,
    staleOpenStartedAt,
  );
  const staleOpenMs = staleOpenDiagnostics.clickToRowsReadyMs;
  const afterStaleOpen = await capturedBusinessRequests(page);
  const staleDeltaRequests =
    afterStaleOpen.deltaRequests - beforeStaleOpen.deltaRequests;
  expect(staleOpenMs).not.toBeNull();
  expect(staleOpenMs ?? Infinity).toBeLessThan(CACHED_CAMPAIGN_OPEN_BUDGET_MS);
  const staleOpenFull = afterStaleOpen.fullHistoryFilters.slice(
    beforeStaleOpen.fullHistoryRequests,
  );
  const staleOpenFullText = JSON.stringify(staleOpenFull);
  expect(
    afterStaleOpen.fullHistoryRequests,
    `full-history REQs during stale open: ${staleOpenFullText}`,
  ).toBe(beforeStaleOpen.fullHistoryRequests);
  expect(staleDeltaRequests).toBeLessThanOrEqual(1);

  console.log(
    `discovery cache timing: cold-load=${coldLoadMs}ms baseline=${baselineRoundTrips}x${MOCK_BUSINESS_RECORD_RTT_MS}ms=${baselineRoundTripMs}ms full-REQs-cold/restart=${coldRequests.fullHistoryRequests}/${afterRestart.fullHistoryRequests} delta-REQs-restart/live/stale=${afterRestart.deltaRequests}/${liveDeltaRequests}/${staleDeltaRequests} click-to-ready=${cachedOpenMs}ms stale-click-to-ready=${staleOpenMs}ms snapshot-restart=${restartMs}ms search=${searchMs}ms live-update=${liveUpdateMs}ms live-full-REQs=${liveFullHistoryRequests}`,
  );
});
