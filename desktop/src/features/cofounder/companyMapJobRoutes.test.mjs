import assert from "node:assert/strict";
import test from "node:test";

import { COMPANY_MAP_JOBS, FUNCTION_ORDER } from "./functions.ts";
import {
  companyMapJobKey,
  companyMapWhatsAppSearch,
  companyMapWindowJobForRoute,
  companyMapWindowSearch,
  getCompanyMapJobRoute,
  hasRouteForEveryCompanyMapJob,
  isCompanyMapWindowJob,
} from "./companyMapJobRoutes.ts";

test("every job the map draws has an explicit destination", () => {
  assert.equal(hasRouteForEveryCompanyMapJob(), true);
  for (const functionId of FUNCTION_ORDER) {
    for (const jobName of COMPANY_MAP_JOBS[functionId]) {
      assert.ok(
        getCompanyMapJobRoute(functionId, jobName),
        `${functionId}:${jobName} has a route table entry`,
      );
    }
  }
});

test("the Sales jobs keep their real route targets", () => {
  assert.deepEqual(getCompanyMapJobRoute("sales", "Lead finding"), {
    kind: "app",
    to: "/discovery",
  });
  assert.deepEqual(getCompanyMapJobRoute("sales", "Outreach"), {
    kind: "whatsapp",
    tab: "needs-you",
  });
  assert.deepEqual(getCompanyMapJobRoute("sales", "Follow-ups"), {
    kind: "whatsapp",
    tab: "chats",
  });
  assert.deepEqual(getCompanyMapJobRoute("sales", "Quotes"), {
    kind: "app",
    to: "/clients",
  });
  assert.deepEqual(getCompanyMapJobRoute("sales", "Closing"), {
    kind: "whatsapp",
    tab: "pipeline",
  });
});

test("Calls is gone and no cut part has a job route", () => {
  assert.equal(getCompanyMapJobRoute("sales", "Calls"), null);
  assert.equal(companyMapWindowSearch("sales", "Calls"), undefined);
  for (const [functionId, jobName] of [
    ["operations", "Delivery"],
    ["operations", "Revisions"],
    ["customer_success", "Client chats"],
    ["customer_success", "Change requests"],
    ["finance", "Invoices"],
    ["finance", "Costs"],
    ["brand", "Website"],
  ]) {
    assert.equal(getCompanyMapJobRoute(functionId, jobName), null);
    assert.equal(
      isCompanyMapWindowJob({ functionId, jobName }),
      false,
      `${functionId}:${jobName} is not a map window root`,
    );
  }
});

test("a marked deep link only resolves for a Sales job at its own address", () => {
  assert.deepEqual(
    companyMapWindowJobForRoute("/channels/outreach", {
      mapJob: "sales:Closing",
      whatsappDeskTab: "pipeline",
    }),
    { functionId: "sales", jobName: "Closing" },
  );
  assert.deepEqual(
    companyMapWindowJobForRoute("/channels/outreach", {
      mapJob: "sales:Outreach",
      whatsappDeskTab: "needs-you",
    }),
    { functionId: "sales", jobName: "Outreach" },
  );
  assert.deepEqual(companyMapWindowJobForRoute("/lists/a-list"), {
    functionId: "sales",
    jobName: "Outreach",
  });
  assert.deepEqual(
    companyMapWindowJobForRoute("/channels/outreach", {
      whatsappDeskTab: "discussion",
    }),
    { functionId: "sales", jobName: "Outreach" },
  );
  assert.deepEqual(companyMapWindowJobForRoute("/clients"), {
    functionId: "sales",
    jobName: "Quotes",
  });
  // A job on the wrong route, or a job that no longer exists, opens nothing.
  assert.equal(
    companyMapWindowJobForRoute("/clients", { mapJob: "sales:Closing" }),
    null,
  );
  assert.equal(
    companyMapWindowJobForRoute("/clients", {
      mapJob: "operations:Client intake",
    }),
    null,
  );
  assert.equal(
    companyMapWindowJobForRoute("/channels/outreach", {
      mapJob: "customer_success:Client chats",
      whatsappDeskTab: "chats",
    }),
    null,
  );
  assert.equal(companyMapWindowJobForRoute("/clients/record/123"), null);
  // The pages these used to open are gone, so no route resolves to a job.
  for (const pathname of [
    "/money",
    "/money/invoices",
    "/work",
    "/company/access",
  ]) {
    assert.equal(companyMapWindowJobForRoute(pathname), null);
  }
});

test("persisted trails from older builds are rejected, not revived", () => {
  assert.equal(
    isCompanyMapWindowJob({ functionId: "sales", jobName: "Quotes" }),
    true,
  );
  // Roots a previous build could have saved: a no-screen card, a part-page job
  // and an Operations workflow node. None of them is a map root any more.
  for (const stale of [
    { functionId: "sales", jobName: "Calls", noScreen: true },
    { functionId: "finance", jobName: "Deposits" },
    {
      functionId: "operations",
      jobName: "Operations",
      kind: "workflow",
      playbookId: "3c2f6a0e-1b7d-4f0a-9c55-7a1d0e4b2f11",
      stepId: null,
      target: "operations",
    },
  ]) {
    assert.equal(isCompanyMapWindowJob(stale), false);
  }
});

test("a window search is only marked for a job the map still has", () => {
  assert.deepEqual(companyMapWindowSearch("sales", "Quotes"), {
    mapJob: companyMapJobKey("sales", "Quotes"),
  });
});

test("WhatsApp map searches preserve a job trail through setup", () => {
  assert.deepEqual(
    companyMapWhatsAppSearch("sales:Outreach", "needs-you", "channel"),
    { mapJob: "sales:Outreach", whatsappDeskTab: "needs-you" },
  );
  assert.deepEqual(
    companyMapWhatsAppSearch("sales:Outreach", "needs-you", "setup"),
    { mapJob: "sales:Outreach", outreachDeskTab: "needs-you" },
  );
});
