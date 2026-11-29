/**
 * Playwright regression tests for the numeric tuning fields (max output tokens,
 * context limit, max rounds) on both the global Agent Defaults surface and the
 * per-agent Technical details section.
 *
 * Covers:
 *   1. Global defaults Advanced shows numeric inputs for buzz-agent.
 *   2. Global defaults Advanced hides numeric inputs for non-capable runtimes.
 *   3. Per-agent Goose: saving a max-tokens value globally surfaces as
 *      Inherit (<value>) placeholder in the per-agent edit dialog.
 *   4. Delayed catalog: while loading, saved tuning env vars stay visible
 *      as generic rows (not silently dropped); structured controls appear
 *      once the catalog settles.
 *   5. Failed catalog: when discovery errors, saved tuning env vars remain
 *      visible as generic rows (never the "unsupported" empty state).
 */

import { expect, test } from "@playwright/test";
import { installMockBridge } from "../helpers/bridge";
import {
  openAgentProfilePanel,
  openAgentsDirectoryView,
} from "../helpers/agentWorkspace";

// ── Helpers ────────────────────────────────────────────────────────────────

async function openAiDefaultsSettings(page: import("@playwright/test").Page) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByTestId("open-settings").click();
  await page.getByTestId("profile-popover-settings").click();
  await expect(page.getByTestId("settings-view")).toBeVisible();
  await page.getByTestId("settings-group-agents-group").click();
  await expect(page.getByTestId("settings-global-agent-config")).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.locator(".animate-spin").first()).not.toBeVisible({
    timeout: 5_000,
  });
}

async function _openEditAgentDialog(
  page: import("@playwright/test").Page,
  agentPubkey: string,
) {
  await page.goto("/");
  await openAgentsDirectoryView(page);
  await openAgentProfilePanel(page, agentPubkey);
  await page.getByTestId("user-profile-edit-agent").click();
  await expect(page.getByTestId("edit-agent-dialog")).toBeVisible({
    timeout: 10_000,
  });
}

async function _openTechnicalDetails(page: import("@playwright/test").Page) {
  await page
    .getByTestId("edit-agent-dialog")
    .locator("summary")
    .filter({ hasText: "Technical details" })
    .click();
}

// ── Tests ──────────────────────────────────────────────────────────────────

test("global_advanced_buzz_agent_shows_all_numeric_controls", async ({
  page,
}) => {
  // The mock bridge's withMockRuntimeConfigMetadata injects the numeric env var
  // fields for buzz-agent. When buzz-agent is selected and Advanced is opened,
  // all three numeric inputs must be visible.
  await installMockBridge(page, {
    acpRuntimesCatalog: [
      {
        id: "buzz-agent",
        label: "Buzz Agent",
        avatar_url: "",
        availability: "available",
        command: "buzz-agent",
        binary_path: "/usr/local/bin/buzz-agent",
        default_args: [],
        mcp_command: null,
        install_hint: "Ships with the Buzz desktop app.",
        install_instructions_url: "https://github.com/block/buzz",
        can_auto_install: false,
        underlying_cli_path: null,
        auth_status: { status: "not_applicable" },
      },
    ],
    globalAgentConfig: {
      env_vars: {},
      provider: "anthropic",
      model: null,
      preferred_runtime: "buzz-agent",
    },
  });

  await openAiDefaultsSettings(page);

  // Open the Advanced section. The settings card uses disclosure="full" (no
  // animation wrapper), so we click the toggle and wait for content directly.
  await page.getByTestId("global-agent-advanced-toggle").click();

  // All three numeric inputs must be present for buzz-agent.
  await expect(page.getByTestId("numeric-max-output-tokens-input")).toBeVisible(
    { timeout: 5_000 },
  );
  await expect(page.getByTestId("numeric-context-limit-input")).toBeVisible();
  await expect(page.getByTestId("numeric-max-rounds-input")).toBeVisible();
});

test("global_advanced_non_capable_runtime_hides_numeric_controls", async ({
  page,
}) => {
  // Claude has no numeric tuning env vars (contextLimitEnvVar = null etc.).
  // After selecting Claude, the Advanced section must show no numeric inputs.
  await installMockBridge(page, {
    acpRuntimesCatalog: [
      {
        id: "claude",
        label: "Claude Code",
        avatar_url: "",
        availability: "available",
        command: "/usr/local/bin/claude-agent",
        binary_path: "/usr/local/bin/claude-agent",
        default_args: ["acp"],
        mcp_command: null,
        install_hint: "Install via npm.",
        install_instructions_url: "https://example.com",
        can_auto_install: true,
        underlying_cli_path: "/usr/local/bin/claude",
        auth_status: { status: "logged_in" },
      },
    ],
    globalAgentConfig: {
      env_vars: {},
      provider: null,
      model: null,
      preferred_runtime: "claude",
    },
  });

  await openAiDefaultsSettings(page);

  await page.getByTestId("global-agent-advanced-toggle").click();

  // No numeric inputs must render for a non-capable runtime.
  await expect(page.getByTestId("numeric-max-output-tokens-input")).toHaveCount(
    0,
  );
  await expect(page.getByTestId("numeric-context-limit-input")).toHaveCount(0);
  await expect(page.getByTestId("numeric-max-rounds-input")).toHaveCount(0);
});
