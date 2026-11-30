import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { MAP_SHELL_WORKSPACES, prepareMapShell } from "./mapShellTestSupport";

/**
 * Other workspaces' unread in the map top bar's workspace switcher: a dot on
 * the workspace row, and a dot on the switcher's own button when any OTHER
 * workspace has unread. The mock relay answers the read-only observer per
 * relay URL (workspace one is ws://localhost:3000, workspace two :3001).
 */

const ONE = MAP_SHELL_WORKSPACES[0];
const TWO = MAP_SHELL_WORKSPACES[1];

const TWO_HAS_UNREAD = {
  [ONE.relayUrl]: { channelId: "obs-one-general", unread: false },
  [TWO.relayUrl]: { channelId: "obs-two-general", unread: true },
};
const NOBODY_HAS_UNREAD = {
  [ONE.relayUrl]: { channelId: "obs-one-general", unread: false },
  [TWO.relayUrl]: { channelId: "obs-two-general", unread: false },
};

async function openMap(
  page: Page,
  observedWorkspaces: typeof TWO_HAS_UNREAD,
  width = 1440,
  height = 900,
) {
  await prepareMapShell(page, {
    theme: "light",
    width,
    height,
    featureEnabled: true,
    workspaces: MAP_SHELL_WORKSPACES,
    observedWorkspaces,
  });
  await page.goto("/#/");
  await expect(page.getByTestId("map-shell-company")).toBeVisible();
}

/** How many times the observer has started a poll (its membership query). */
function observerPolls(page: Page) {
  return page.evaluate(
    () =>
      (
        (
          window as unknown as {
            __BUZZ_E2E_RELAY_FRAMES__?: { frame: unknown[] }[];
          }
        ).__BUZZ_E2E_RELAY_FRAMES__ ?? []
      ).filter(
        ({ frame }) =>
          frame[0] === "REQ" &&
          String(frame[1]).startsWith("observer-history-") &&
          JSON.stringify(frame[2]).includes('"kinds":[39002]'),
      ).length,
  );
}

async function openSwitcher(page: Page) {
  await page.getByTestId("map-shell-company").click();
  await expect(page.getByTestId("workspace-switcher-menu")).toBeVisible();
}

const row = (page: Page, id: string) =>
  page.getByTestId(`workspace-menu-item-${id}`);

test("unread in another workspace lights the button and that workspace's row", async ({
  page,
}) => {
  await openMap(page, TWO_HAS_UNREAD);
  await expect(page.getByTestId("map-shell-company-unread-dot")).toBeVisible();
  await expect(page.getByTestId("map-shell-company")).toHaveAccessibleName(
    /other workspaces have unread/,
  );

  await openSwitcher(page);
  await expect(
    row(page, TWO.id).getByTestId("workspace-unread-dot"),
  ).toBeAttached();
  await expect(row(page, TWO.id)).toHaveAccessibleName(/, unread/);
  // The workspace you are in never shows one.
  await expect(
    row(page, ONE.id).getByTestId("workspace-unread-dot"),
  ).toHaveCount(0);
  await expect(row(page, ONE.id)).not.toHaveAccessibleName(/unread/);
});

test("no unread anywhere means no dots, after the observer has looked", async ({
  page,
}) => {
  await openMap(page, NOBODY_HAS_UNREAD);
  await expect.poll(() => observerPolls(page)).toBeGreaterThan(0);
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId("map-shell-company-unread-dot")).toHaveCount(0);
  await openSwitcher(page);
  await expect(page.getByTestId("workspace-unread-dot")).toHaveCount(0);
});

test("going into the workspace with unread clears both dots, and leaving brings it back", async ({
  page,
}) => {
  await openMap(page, TWO_HAS_UNREAD);
  await expect(page.getByTestId("map-shell-company-unread-dot")).toBeVisible();

  await openSwitcher(page);
  const pollsBefore = await observerPolls(page);
  await row(page, TWO.id).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.localStorage.getItem("buzz-active-community-id"),
      ),
    )
    .toBe(TWO.id);
  await expect(page.getByTestId("map-shell-company")).toBeVisible();
  // The new workspace's observer starts clean and looks at workspace one.
  await expect.poll(() => observerPolls(page)).toBeGreaterThan(pollsBefore);
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId("map-shell-company-unread-dot")).toHaveCount(0);
  await openSwitcher(page);
  await expect(page.getByTestId("workspace-unread-dot")).toHaveCount(0);

  // Workspace two still holds the unread: leaving it lights the dot again.
  const pollsAfter = await observerPolls(page);
  await row(page, ONE.id).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.localStorage.getItem("buzz-active-community-id"),
      ),
    )
    .toBe(ONE.id);
  await expect.poll(() => observerPolls(page)).toBeGreaterThan(pollsAfter);
  await expect(page.getByTestId("map-shell-company-unread-dot")).toBeVisible();
});

test("the observer polls once, not in a loop", async ({ page }) => {
  await openMap(page, TWO_HAS_UNREAD);
  await expect(page.getByTestId("map-shell-company-unread-dot")).toBeVisible();
  const polls = await observerPolls(page);
  await page.waitForTimeout(3_000);
  expect(await observerPolls(page)).toBe(polls);
});

test("the dot does not change the button's size or move anything beside it", async ({
  browser,
}) => {
  const withDot = await (await browser.newContext()).newPage();
  const without = await (await browser.newContext()).newPage();
  await openMap(withDot, TWO_HAS_UNREAD);
  await openMap(without, NOBODY_HAS_UNREAD);
  await expect(
    withDot.getByTestId("map-shell-company-unread-dot"),
  ).toBeVisible();
  await expect.poll(() => observerPolls(without)).toBeGreaterThan(0);
  await without.waitForTimeout(1_000);
  await expect(without.getByTestId("map-shell-company-unread-dot")).toHaveCount(
    0,
  );

  const measure = async (p: Page) => ({
    button: await p.getByTestId("map-shell-company").boundingBox(),
    name: await p
      .getByTestId("map-shell-company")
      .locator(".map-shell-company-name")
      .boundingBox(),
    mark: await p.getByTestId("map-shell-company-mark").boundingBox(),
  });
  expect(await measure(withDot)).toEqual(await measure(without));
  await withDot.context().close();
  await without.context().close();
});

test("on a phone the button and the sheet's row carry the dot", async ({
  page,
}) => {
  await openMap(page, TWO_HAS_UNREAD, 390, 844);
  await expect(page.getByTestId("map-shell-company-unread-dot")).toBeVisible();
  await page.getByTestId("map-shell-company").click();
  await expect(
    row(page, TWO.id).getByTestId("workspace-unread-dot"),
  ).toBeAttached();
  await expect(
    row(page, ONE.id).getByTestId("workspace-unread-dot"),
  ).toHaveCount(0);
});
