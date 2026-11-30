import { expect, type Page } from "@playwright/test";

/**
 * Shell-agnostic navigation for specs.
 *
 * Colony has two app shells: the legacy sidebar and the map shell (top bar
 * with Channels and Chats menus). A spec that reaches the app only through
 * these helpers passes in BOTH, so specs can move group by group and the
 * eventual flip only changes a default.
 *
 * Running a spec in the map shell without editing it
 * --------------------------------------------------
 * Set `COLONY_E2E_SHELL=map` and run the spec as usual:
 *
 *   COLONY_E2E_SHELL=map pnpm exec playwright test --project=smoke \
 *     tests/e2e/some.spec.ts
 *
 * `installBridge` (helpers/bridge.ts) then seeds `map_home: true` instead of
 * `false` and seeds the launch gate's remembered "co-founder on" flag for the
 * active community (the map shell needs both). Anything a spec passes
 * explicitly still wins: `previewFeatureOverrides.map_home`, and co-founder
 * settings published by its mock (`mock.cofounderSettings`). Unset the
 * variable (or set `sidebar`) for the legacy shell, which stays the default.
 * A spec that registers its own community seed AFTER `installBridge` is not
 * covered by the remembered flag; that is the case to check first when a spec
 * unexpectedly stays in the sidebar under `COLONY_E2E_SHELL=map`.
 */

export type Shell = "sidebar" | "map";

/** The shell the environment asks for. The legacy sidebar is the default. */
export function requestedShell(): Shell {
  return process.env.COLONY_E2E_SHELL === "map" ? "map" : "sidebar";
}

/** Which shell is on screen right now. Waits for either to appear. */
export async function activeShell(page: Page): Promise<Shell> {
  const bar = page.getByTestId("map-shell-bar");
  const sidebar = page.getByTestId("app-sidebar");
  await expect(
    bar.or(sidebar).first(),
    "neither the map shell bar nor the sidebar is visible",
  ).toBeVisible({ timeout: 20_000 });
  return (await bar.count()) > 0 ? "map" : "sidebar";
}

/** Open the map shell's Channels or Chats menu if it is not already open. */
export async function openMapMenu(page: Page, menu: "channels" | "chats") {
  const popover = page.getByTestId(`map-shell-${menu}-popover`);
  if (!(await popover.isVisible())) {
    await page.getByTestId(`map-shell-${menu}-button`).click();
  }
  await expect(popover).toBeVisible();
  return popover;
}

/**
 * Open a channel or DM by the name its sidebar row has
 * (`data-testid="channel-<name>"`).
 *
 * Sidebar: click that row. Map shell: open the Channels menu and click the row
 * with that name; if there is none, the Chats menu. A DM's map row shows the
 * person's label, not the channel name, so pass `mapLabel` for those
 * (for example `openChannel(page, "alice-tyler", { mapLabel: "Alice" })`).
 */
export async function openChannel(
  page: Page,
  name: string,
  options: { mapLabel?: string } = {},
) {
  const shell = await activeShell(page);
  if (shell === "sidebar") {
    await page.getByTestId(`channel-${name}`).click();
    return;
  }

  const label = options.mapLabel ?? name;
  const channels = await openMapMenu(page, "channels");
  const channelRow = channels
    .getByTestId(/^map-shell-channel-/)
    .filter({ has: page.getByText(label, { exact: true }) });
  if ((await channelRow.count()) > 0) {
    await channelRow.first().click();
    return;
  }

  // Not a channel: it is a chat. Close the Channels menu and look there.
  await page.keyboard.press("Escape");
  await expect(channels).toBeHidden();
  const chats = await openMapMenu(page, "chats");
  const chatRow = chats
    .getByTestId(/^map-shell-(dm|teammate|wa)-/)
    .filter({ has: page.getByText(label, { exact: true }) });
  await expect(
    chatRow.first(),
    `no channel or chat named "${label}" in the map shell menus (a DM needs mapLabel)`,
  ).toBeVisible();
  await chatRow.first().click();
}
