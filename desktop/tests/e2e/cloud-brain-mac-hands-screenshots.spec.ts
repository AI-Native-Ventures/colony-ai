import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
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

/**
 * Proof screenshots for "Use this Mac when it's on" (boards 10.2 profile, 10.4
 * chat): the profile row with the Mac connected and off, the Needs your Mac
 * card and its Done state. Phone and
 * desktop width, written to `test-results/screenshots/cloud-brain-mac-hands`.
 * The PR posts them with `scripts/post-screenshots.sh`.
 */
const SCOUT = REFERENCE_AGENTS.scout.pubkey;
const OWNER = TEST_IDENTITIES.tyler.pubkey;
const MODEL = "deepseek/deepseek-v4.1-flash";
const MAC = "Lerato's MacBook Pro";
const DEVICE = {
  deviceId: "11111111-2222-4333-8444-555555555555",
  deviceName: MAC,
};
const OUT = resolve("test-results/screenshots/cloud-brain-mac-hands");
const NOTICE_ID = "ab".repeat(32);

const WIDTHS = [
  { name: "390", width: 390, height: 844 },
  { name: "1440", width: 1440, height: 900 },
] as const;

async function open(
  page: Page,
  placement: Partial<MockAgentPlacement>,
  route: "profile" | "dm",
) {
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
      macHandsDevice: DEVICE,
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
          ...placement,
        },
      ],
      managedAgents: [
        {
          pubkey: SCOUT,
          name: "Scout",
          runtime: "buzz-agent",
          status: "stopped",
          channelIds: [REFERENCE_CHANNEL_IDS.scoutDm],
        },
      ],
    },
    { identity: TEST_IDENTITIES.tyler },
  );
  if (route === "profile") {
    await page.goto(`/#/agents?agent=${SCOUT}`);
    await expect(page.getByTestId("agent-profile-content")).toBeVisible();
  } else {
    await page.goto(`/#/channels/${REFERENCE_CHANNEL_IDS.scoutDm}`);
    await expect(page.getByTestId("chat-header")).toBeVisible();
  }
}

async function shot(page: Page, name: string, locator?: string) {
  await mkdir(OUT, { recursive: true });
  await waitForAnimations(page);
  const path = resolve(OUT, `${name}.png`);
  if (locator) {
    await page.getByTestId(locator).screenshot({ path });
  } else {
    await page.screenshot({ path });
  }
}

async function seedTool(
  page: Page,
  tools: { seq: number; title: string; command: string; agoMs: number }[],
) {
  await page.evaluate(
    ({ agentPubkey, channelId, items }) => {
      const events = items.flatMap((item) => {
        const at = new Date(Date.now() - item.agoMs).toISOString();
        const frame = (update: Record<string, unknown>, offset: number) => ({
          seq: item.seq * 10 + offset,
          timestamp: at,
          kind: "acp_read",
          agentIndex: 0,
          channelId,
          sessionId: "sess-1",
          turnId: "turn-proof",
          payload: {
            method: "session/update",
            params: { sessionId: "sess-1", update },
          },
        });
        const base = {
          toolCallId: `call-${item.seq}`,
          title: item.title,
          kind: "other",
          rawInput: { command: item.command },
        };
        return [
          frame(
            { sessionUpdate: "tool_call", status: "executing", ...base },
            1,
          ),
          frame(
            {
              sessionUpdate: "tool_call_update",
              status: "completed",
              content: { type: "text", text: "ok" },
              ...base,
            },
            2,
          ),
        ];
      });
      (
        window as Window & {
          __BUZZ_E2E_SEED_OBSERVER_EVENTS__?: (input: {
            agentPubkey: string;
            events: unknown[];
          }) => void;
        }
      ).__BUZZ_E2E_SEED_OBSERVER_EVENTS__?.({ agentPubkey, events });
    },
    {
      agentPubkey: SCOUT,
      channelId: REFERENCE_CHANNEL_IDS.scoutDm,
      items: tools,
    },
  );
}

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
  await page.evaluate(
    ({ pubkey, ...message }) =>
      (
        window as Window & {
          __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: unknown) => unknown;
        }
      ).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelName: "Scout",
        pubkey,
        ...message,
      }),
    { pubkey: SCOUT, ...input },
  );
}

for (const size of WIDTHS) {
  test.describe(`cloud brain, Mac hands at ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test("profile: Mac connected, used 2 min ago", async ({ page }) => {
      await open(page, {}, "profile");
      await seedTool(page, [
        {
          seq: 1,
          title: "mac__shell",
          command: "ls ~/Downloads",
          agoMs: 125_000,
        },
      ]);
      await expect(page.getByTestId("mac-hands-status")).toContainText(
        "Scout used it 2 min ago",
      );
      await shot(page, `${size.name}-profile-connected`, "agent-profile-home");
    });

    test("profile: Mac is off", async ({ page }) => {
      await open(page, { macOnline: false }, "profile");
      await expect(page.getByTestId("mac-hands-status")).toContainText(
        "Mac is off",
      );
      await shot(page, `${size.name}-profile-mac-off`, "agent-profile-home");
    });

    test("profile: update needed on an old relay", async ({ page }) => {
      await open(
        page,
        { relayKnowsMacHands: false, macHands: null, macOnline: false },
        "profile",
      );
      await page
        .getByRole("switch", { name: "Use this Mac when it's on" })
        .click();
      await expect(page.getByTestId("mac-hands-update-needed")).toBeVisible();
      await shot(
        page,
        `${size.name}-profile-update-needed`,
        "agent-profile-home",
      );
    });

    test("chat: Needs your Mac, then Done", async ({ page }) => {
      await open(page, { macOnline: false }, "dm");
      const now = Math.floor(Date.now() / 1000);
      await emitScout(page, {
        content: "Acme proposal v3.docx, as a PDF.",
        id: NOTICE_ID,
        createdAt: now - 120,
        extraTags: [
          ["colony_notice", "needsMac"],
          ["mac_wait", "w1"],
        ],
      });
      const card = page.getByTestId("agent-home-card");
      await expect(card).toHaveAttribute("data-notice", "needsMac");
      await shot(page, `${size.name}-chat-needs-mac`);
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
      await shot(page, `${size.name}-chat-done`);
    });

    test("chat: Cancelled", async ({ page }) => {
      await open(page, { macOnline: false }, "dm");
      const now = Math.floor(Date.now() / 1000);
      await emitScout(page, {
        content: "Acme proposal v3.docx, as a PDF.",
        id: NOTICE_ID,
        createdAt: now - 120,
        extraTags: [
          ["colony_notice", "needsMacCancelled"],
          ["mac_wait", "w1"],
        ],
      });
      await expect(page.getByTestId("agent-home-card")).toHaveAttribute(
        "data-notice",
        "needsMacCancelled",
      );
      await shot(page, `${size.name}-chat-cancelled`);
    });

    test("chat: step chips on a reply", async ({ page }) => {
      await open(page, {}, "dm");
      await emitScout(page, {
        content: "Your Mac is back. Here is the proposal.",
        createdAt: Math.floor(Date.now() / 1000) - 10,
        extraTags: [
          ["colony_step", "Read Acme proposal v3.docx", "mac"],
          ["colony_step", "Ran pdflatex proposal.tex", "cloud"],
        ],
      });
      await expect(page.getByTestId("step-chip")).toHaveCount(2);
      await shot(page, `${size.name}-chat-step-chips`);
    });

    test("chat: live step chip", async ({ page }) => {
      await open(page, {}, "dm");
      await page.evaluate(
        ({ agentPubkey, channelId }) =>
          (
            window as Window & {
              __BUZZ_E2E_SEED_ACTIVE_TURNS__?: (seed: {
                agentPubkey: string;
                channelId: string;
                turnId: string;
              }) => void;
            }
          ).__BUZZ_E2E_SEED_ACTIVE_TURNS__?.({
            agentPubkey,
            channelId,
            turnId: "turn-proof",
          }),
        { agentPubkey: SCOUT, channelId: REFERENCE_CHANNEL_IDS.scoutDm },
      );
      await page.evaluate(
        ({ agentPubkey, channelId }) =>
          (
            window as Window & {
              __BUZZ_E2E_SEED_OBSERVER_EVENTS__?: (input: {
                agentPubkey: string;
                events: unknown[];
              }) => void;
            }
          ).__BUZZ_E2E_SEED_OBSERVER_EVENTS__?.({
            agentPubkey,
            events: [
              {
                seq: 91,
                timestamp: new Date().toISOString(),
                kind: "acp_read",
                agentIndex: 0,
                channelId,
                sessionId: "sess-1",
                turnId: "turn-proof",
                payload: {
                  method: "session/update",
                  params: {
                    sessionId: "sess-1",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "call-live",
                      status: "executing",
                      title: "mac__read_file",
                      kind: "other",
                      rawInput: { path: "Acme proposal v3.docx" },
                    },
                  },
                },
              },
            ],
          }),
        { agentPubkey: SCOUT, channelId: REFERENCE_CHANNEL_IDS.scoutDm },
      );
      await expect(page.getByTestId("live-step-chip")).toBeVisible();
      await shot(page, `${size.name}-chat-live-step`);
    });
  });
}
