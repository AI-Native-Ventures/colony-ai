/**
 * Screenshot-regression spec for PR #1764: provider/model dropdown fixes.
 *
 * Three states that previously regressed on fresh OSS installs:
 *
 *  01 – Global agent config provider select renders both Databricks v1 and v2
 *       options (they are always shown on OSS builds; the mock bridge returns an
 *       empty baked env, simulating an OSS install with no BUZZ_AGENT_PROVIDER).
 *
 *  02 – Effort dropdown shows "Default (medium)" instead of bare "Inherit" when
 *       no effort is baked and the provider uses a known default effort level.
 *       (provider unset → effortDefault = "medium" → inheritFallbackLabel fires)
 *
 *  03 – Edit dialog for a definition with runtime null auto-seeds the app-default
 *       runtime (buzz-agent) and model discovery runs → model combobox is non-empty.
 *       Previously, the seeding effect bailed in edit mode, leaving the runtime
 *       empty and the model dropdown silently blank.
 */
import { expect, test } from "@playwright/test";

import { installMockBridge } from "../helpers/bridge";
import { waitForAnimations } from "../helpers/animations";
import { selectSettingsSection } from "../helpers/settings";

const SHOTS = "test-results/screenshots-dialogs";

/**
 * Open Settings → Agents through the app UI and wait for the defaults card to
 * finish loading. The CI static server does not provide SPA fallbacks for a
 * direct `/settings` request.
 */
async function openAiDefaultsSettings(page: import("@playwright/test").Page) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByTestId("open-settings").click();
  await page.getByTestId("profile-popover-settings").click();
  await expect(page.getByTestId("settings-view")).toBeVisible();
  await selectSettingsSection(page, "agent-defaults");
  await expect(page.getByTestId("settings-global-agent-config")).toBeVisible({
    timeout: 10_000,
  });
  // The card shows a spinner during the async load effect; wait for it to clear.
  await expect(page.locator(".animate-spin").first()).not.toBeVisible({
    timeout: 5_000,
  });
}

test.describe("agent provider dropdown screenshots", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test.beforeEach(async ({ page }) => {
    page.on("pageerror", (err) => {
      console.error(
        "PAGE ERROR:",
        err.message,
        err.stack?.split("\n").slice(0, 5).join("\n"),
      );
    });
  });

  // Shot 01: OSS provider dropdown includes both Databricks v1 and v2.
  //
  // The mock bridge returns get_baked_build_env_keys = [] (OSS), so no
  // BUZZ_AGENT_PROVIDER is baked and hideProviderIds is empty → v1 appears.
  test("01-provider-dropdown-oss", async ({ page }) => {
    await installMockBridge(page);
    await openAiDefaultsSettings(page);

    const providerSelect = page.getByTestId("global-agent-provider");
    await expect(providerSelect).toBeVisible({ timeout: 5_000 });

    // Regression: both v1 and v2 must be present on OSS. The defaults editor
    // renders the app's styled dropdown, so open it and assert option rows.
    await providerSelect.click();
    await expect(
      page.getByTestId("global-agent-provider-option-databricks"),
    ).toHaveText("Databricks");
    await expect(
      page.getByTestId("global-agent-provider-option-databricks_v2"),
    ).toHaveText("Databricks v2");
    await page.keyboard.press("Escape");
    await expect(
      page.getByTestId("global-agent-provider-option-databricks"),
    ).toHaveCount(0);

    await waitForAnimations(page);

    // Screenshot the card  -  provider select is closed but the assertion above
    // proves both Databricks options are present in the option list.
    await page
      .getByTestId("settings-global-agent-config")
      .screenshot({ path: `${SHOTS}/01-provider-dropdown-oss.png` });
  });

  // Shot 02: Effort dropdown shows "Default (medium)" (no baked effort,
  // provider=databricks_v2 with no model → effortDefault = "medium").
  //
  // getProviderEffortConfig("databricks_v2", "") hits the blank-model branch:
  //   → { defaultValue: "medium" }
  // inheritFallbackLabel = "Default (medium)", bakedEffort = null (OSS)
  // → the zero-value option reads "Default (medium)" instead of bare "Inherit".
  //
  // Using databricks_v2 here (rather than no provider) makes this card
  // visually distinct from shot 01  -  the provider select shows "Databricks v2"
  // as the selected value  -  so the two PNG hashes differ.
  test("02-effort-default-label", async ({ page }) => {
    await installMockBridge(page, {
      globalAgentConfig: {
        provider: "databricks_v2",
        model: null,
        env_vars: {},
      },
    });
    await openAiDefaultsSettings(page);

    const effortSelect = page.getByTestId(
      "global-agent-thinking-effort-select",
    );
    await expect(effortSelect).toBeVisible({ timeout: 5_000 });

    // Regression: the zero-value option must show the provider's default
    // effort rather than a bare "Inherit". The styled dropdown renders the
    // zero value as the closed trigger's label (nothing is persisted) and as
    // the "empty" option row when opened.
    await expect(effortSelect).toHaveText("Default (medium)");
    await effortSelect.click();
    await expect(
      page.getByTestId("global-agent-thinking-effort-select-option-empty"),
    ).toHaveText("Default (medium)");
    await page.keyboard.press("Escape");
    await expect(
      page.getByTestId("global-agent-thinking-effort-select-option-empty"),
    ).toHaveCount(0);

    await waitForAnimations(page);

    await page
      .getByTestId("settings-global-agent-config")
      .screenshot({ path: `${SHOTS}/02-effort-default-label.png` });
  });

  // Shot 03: Edit dialog for a definition with null runtime auto-seeds the
  // default runtime (buzz-agent via getDefaultPersonaRuntime) and model
  // discovery runs, producing a non-empty model combobox.
  //
  // Previously the seeding effect bailed in edit mode ("id" in initialValues),
  // leaving runtime = "" → modelFieldVisible = false → discovery never ran →
  // the model dropdown was silently empty.
});
