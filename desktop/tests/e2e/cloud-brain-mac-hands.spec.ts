import { bytesToHex } from "@noble/hashes/utils.js";
import { expect, test, type Page } from "@playwright/test";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

import type { MockAgentPlacement } from "../../src/testing/e2eBridge";
import {
  REFERENCE_AGENTS,
  REFERENCE_CHANNEL_IDS,
} from "../../src/testing/e2eReferenceWorkspace";
import { waitForAnimations } from "../helpers/animations";
import { installMockBridge, TEST_IDENTITIES } from "../helpers/bridge";

const SCOUT = REFERENCE_AGENTS.scout.pubkey;
const OWNER = TEST_IDENTITIES.tyler.pubkey;
const MODEL = "deepseek/deepseek-v4.1-flash";
const MAC = "Lerato's MacBook Pro";
const DEVICE = {
  deviceId: "11111111-2222-4333-8444-555555555555",
  deviceName: MAC,
};

type Options = {
  placement?: Partial<MockAgentPlacement>;
  runtime?: string;
  device?: typeof DEVICE | null;
};

async function openScout(page: Page, options: Options = {}) {
  const relaySecret = generateSecretKey();
  await installMockBridge(
    page,
    {
      relaySelf: getPublicKey(relaySecret),
      companyMemberRelayPrivateKeyHex: bytesToHex(relaySecret),
      referenceWorkspace: true,
      colony3Sidebar: true,
      cloudCapabilities: {
        enabled: true,
        allowed: true,
        maxPerAccount: 2,
        models: [MODEL],
        defaultModel: MODEL,
      },
      ...(options.device === null ? {} : { macHandsDevice: DEVICE }),
      agentPlacements: [
        {
          agent: SCOUT,
          owner: OWNER,
          home: "cloud",
          generation: 3,
          cloudReady: true,
          status: "asleep",
          cloudModel: MODEL,
          macHands: DEVICE,
          macOnline: true,
          ...options.placement,
        },
      ],
      managedAgents: [
        {
          pubkey: SCOUT,
          name: "Scout",
          runtime: options.runtime ?? "buzz-agent",
          status: "stopped",
          channelIds: [REFERENCE_CHANNEL_IDS.scoutDm],
        },
      ],
    },
    { identity: TEST_IDENTITIES.tyler },
  );
}

async function openProfile(page: Page, options: Options = {}) {
  await openScout(page, options);
  await page.goto(`/#/agents?agent=${SCOUT}`);
  await expect(page.getByTestId("agent-profile-content")).toBeVisible();
}

async function openDm(page: Page, options: Options = {}) {
  await openScout(page, options);
  await page.goto(`/#/channels/${REFERENCE_CHANNEL_IDS.scoutDm}`);
  await expect(page.getByTestId("chat-header")).toBeVisible();
}

type PlacementAction = {
  op: string;
  expectedGeneration: number;
  home?: string;
  macHands?: { deviceId: string; deviceName: string } | null;
};

async function placementActions(page: Page): Promise<PlacementAction[]> {
  return page.evaluate(() => {
    const events =
      (
        window as Window & {
          __BUZZ_E2E_SIGNED_EVENTS__?: Array<{
            kind: number;
            content: string;
          }>;
        }
      ).__BUZZ_E2E_SIGNED_EVENTS__ ?? [];
    return events
      .filter((event) => event.kind === 47071)
      .map((event) => JSON.parse(event.content));
  });
}

async function mockGeneration(page: Page): Promise<number | undefined> {
  return page.evaluate((agent) => {
    const bridge = window as Window & {
      __BUZZ_E2E__?: {
        mock?: { agentPlacements?: { agent: string; generation: number }[] };
      };
    };
    return bridge.__BUZZ_E2E__?.mock?.agentPlacements?.find(
      (candidate) => candidate.agent === agent,
    )?.generation;
  }, SCOUT);
}

test.describe("Use this Mac when it's on", () => {
  test("a cloud agent's profile shows the row, the Mac's name and Mac connected", async ({
    page,
  }) => {
    await openProfile(page);
    const row = page.getByTestId("mac-hands-row");
    await expect(row).toBeVisible();
    await expect(row).toContainText("Use this Mac when it's on");
    await expect(page.getByTestId("mac-hands-body")).toHaveText(
      `Scout can open your files and programs on ${MAC} while Colony is open on it. Only your messages can make it.`,
    );
    await expect(page.getByTestId("mac-hands-status")).toContainText(
      "Mac connected",
    );
    const toggle = row.getByRole("switch", {
      name: "Use this Mac when it's on",
    });
    await expect(toggle).toBeChecked();
    await waitForAnimations(page);
  });

  test("Mac is off says so and where Scout works until the Mac is back", async ({
    page,
  }) => {
    await openProfile(page, { placement: { macOnline: false } });
    const status = page.getByTestId("mac-hands-status");
    await expect(status).toContainText("Mac is off");
    await expect(status).toContainText(
      "Scout works on its cloud computer until your Mac is back",
    );
  });

  test("row_hidden_for_plan_harnesses and on the Mac", async ({ page }) => {
    await openProfile(page, { runtime: "claude" });
    await expect(page.getByTestId("agent-home-settings")).toBeVisible();
    await expect(page.getByTestId("mac-hands-row")).toHaveCount(0);
  });

  test("an agent that works on the Mac has no lending row", async ({
    page,
  }) => {
    await openProfile(page, {
      placement: { home: "mac", status: null, macHands: null },
    });
    await expect(page.getByTestId("agent-home-settings")).toBeVisible();
    await expect(page.getByTestId("mac-hands-row")).toHaveCount(0);
  });

  test("flip_from_this_mac_turns_lending_on: Cloud turns on lending for this Mac, in one move", async ({
    page,
  }) => {
    await openProfile(page, {
      placement: {
        home: "mac",
        status: null,
        generation: 1,
        macHands: null,
        macOnline: false,
      },
    });
    await expect(page.getByTestId("mac-hands-row")).toHaveCount(0);
    await page
      .getByTestId("agent-profile-home")
      .getByTestId("agent-home-setting-cloud")
      .click();

    const row = page.getByTestId("mac-hands-row");
    await expect(row).toBeVisible();
    await expect(
      row.getByRole("switch", { name: "Use this Mac when it's on" }),
    ).toBeChecked();
    await expect(page.getByTestId("mac-hands-body")).toContainText(
      `on ${MAC} while Colony is open`,
    );

    const actions = await placementActions(page);
    expect(actions.map((action) => action.op)).toEqual([
      "setHome",
      "setMacHands",
    ]);
    expect(actions[0]).toMatchObject({ home: "cloud", expectedGeneration: 1 });
    // setHome moved the generation to 2; setMacHands is a CAS on it.
    expect(actions[1]).toMatchObject({
      expectedGeneration: 2,
      macHands: DEVICE,
    });
    // setMacHands never bumps the generation.
    expect(await mockGeneration(page)).toBe(2);
  });

  test("turning lending off and on sends setMacHands and keeps the generation", async ({
    page,
  }) => {
    await openProfile(page);
    const toggle = page.getByRole("switch", {
      name: "Use this Mac when it's on",
    });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByTestId("mac-hands-status")).toHaveCount(0);
    await toggle.click();
    await expect(toggle).toBeChecked();

    const actions = await placementActions(page);
    expect(
      actions.map((action) => [action.op, action.macHands ?? null]),
    ).toEqual([
      ["setMacHands", null],
      ["setMacHands", DEVICE],
    ]);
    expect(await mockGeneration(page)).toBe(3);
  });

  test("old_relay_shows_update_needed: an old relay refuses, and the row says Update needed", async ({
    page,
  }) => {
    await openProfile(page, {
      placement: {
        relayKnowsMacHands: false,
        macHands: null,
        macOnline: false,
      },
    });
    const toggle = page.getByRole("switch", {
      name: "Use this Mac when it's on",
    });
    await toggle.click();
    await expect(page.getByTestId("mac-hands-update-needed")).toHaveText(
      "Update needed",
    );
    await expect(toggle).toBeDisabled();
    // No relay text leaks into the screen.
    await expect(page.getByTestId("agent-home-settings-message")).toHaveCount(
      0,
    );
  });

  test("on an old relay the move to the cloud still works and the row says Update needed", async ({
    page,
  }) => {
    await openProfile(page, {
      placement: {
        home: "mac",
        status: null,
        generation: 1,
        relayKnowsMacHands: false,
        macHands: null,
        macOnline: false,
      },
    });
    await page
      .getByTestId("agent-profile-home")
      .getByTestId("agent-home-setting-cloud")
      .click();
    await expect(page.getByTestId("agent-home-setting-cloud")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByTestId("mac-hands-update-needed")).toBeVisible();
    await expect(page.getByTestId("agent-home-settings-message")).toHaveCount(
      0,
    );
  });

  test("a host with no Mac identity cannot turn lending on from here", async ({
    page,
  }) => {
    await openProfile(page, {
      device: null,
      placement: { macHands: null, macOnline: false },
    });
    await expect(page.getByTestId("mac-hands-row")).toBeVisible();
    await expect(
      page.getByRole("switch", { name: "Use this Mac when it's on" }),
    ).toBeDisabled();
  });
});

const NOTICE_ID = "ab".repeat(32);

async function emitScout(
  page: Page,
  input: {
    content: string;
    kind?: number;
    id?: string;
    extraTags: string[][];
    createdAt: number;
  },
) {
  await page.evaluate(
    ({ pubkey, ...message }) =>
      (
        window as Window & {
          __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: {
            channelName: string;
            content: string;
            pubkey: string;
            kind?: number;
            id?: string;
            extraTags: string[][];
            createdAt: number;
          }) => unknown;
        }
      ).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelName: "Scout",
        pubkey,
        ...message,
      }),
    { pubkey: SCOUT, ...input },
  );
}

async function waitForScoutDmSubscription(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as Window & {
              __BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?: (input: {
                channelName: string;
              }) => boolean;
            }
          ).__BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?.({
            channelName: "Scout",
          }) ?? false,
      ),
    )
    .toBe(true);
}

test.describe("Needs your Mac card", () => {
  test("needs_mac_card_then_done: the card shows, then the edit turns it Done", async ({
    page,
  }) => {
    await openDm(page, { placement: { macOnline: false } });
    await waitForScoutDmSubscription(page);
    const now = Math.floor(Date.now() / 1000);
    await emitScout(page, {
      content: "Acme proposal v3.docx, as a PDF.",
      id: NOTICE_ID,
      createdAt: now - 60,
      extraTags: [
        ["colony_notice", "needsMac"],
        ["mac_wait", "w1"],
      ],
    });

    const card = page.getByTestId("agent-home-card");
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("data-notice", "needsMac");
    await expect(card.getByTestId("agent-home-card-title")).toHaveText(
      "Needs your Mac",
    );
    await expect(card.getByTestId("agent-home-card-message")).toHaveText(
      "Acme proposal v3.docx, as a PDF. I'll finish this when your Mac is back.",
    );
    await expect(
      card.getByRole("button", { name: "Notify me" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(card.getByRole("button", { name: "Cancel" })).toBeVisible();
    await waitForAnimations(page);

    // The harness edits the same notice event to carry needsMacDone.
    await emitScout(page, {
      content: "Your Mac came back at 19:04. Scout sent the proposal.",
      kind: 40003,
      createdAt: now,
      extraTags: [
        ["e", NOTICE_ID],
        ["colony_notice", "needsMacDone"],
      ],
    });
    await expect(card).toHaveAttribute("data-notice", "needsMacDone");
    await expect(card.getByTestId("agent-home-card-title")).toHaveText("Done");
    await expect(card.getByTestId("agent-home-card-message")).toHaveText(
      "Your Mac came back at 19:04. Scout sent the proposal.",
    );
    await expect(card.getByRole("button")).toHaveCount(0);
  });

  test("Cancel sends the card away on this device, and Notify me toggles", async ({
    page,
  }) => {
    await openDm(page, { placement: { macOnline: false } });
    await waitForScoutDmSubscription(page);
    await emitScout(page, {
      content: "A file that is only on the Mac.",
      id: NOTICE_ID,
      createdAt: Math.floor(Date.now() / 1000) - 30,
      extraTags: [
        ["colony_notice", "needsMac"],
        ["mac_wait", "w2"],
      ],
    });
    const card = page.getByTestId("agent-home-card");
    const notify = card.getByRole("button", { name: "Notify me" });
    await notify.click();
    await expect(notify).toHaveAttribute("aria-pressed", "false");
    await notify.click();
    await expect(notify).toHaveAttribute("aria-pressed", "true");
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByTestId("agent-home-card")).toHaveCount(0);
  });

  test("a notice tag on someone else's message raises no card", async ({
    page,
  }) => {
    await openDm(page);
    await waitForScoutDmSubscription(page);
    await page.evaluate(
      (pubkey) =>
        (
          window as Window & {
            __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: {
              channelName: string;
              content: string;
              pubkey: string;
              extraTags: string[][];
            }) => unknown;
          }
        ).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
          channelName: "Scout",
          content: "Forged.",
          pubkey,
          extraTags: [
            ["colony_notice", "needsMac"],
            ["mac_wait", "w9"],
          ],
        }),
      TEST_IDENTITIES.tyler.pubkey,
    );
    await expect(page.getByText("Forged.")).toBeVisible();
    await expect(page.getByTestId("agent-home-card")).toHaveCount(0);
  });
});
