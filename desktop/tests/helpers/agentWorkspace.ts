import { expect, type Page } from "@playwright/test";

/**
 * Opens an agent's own page (`/team/detail/<pubkey>`). It only renders while
 * the managed agent record exists, so tests use it to prove a record survived.
 */
export async function openAgentPage(page: Page, pubkey: string): Promise<void> {
  await page.evaluate((target) => {
    window.location.hash = `/team/detail/${target}`;
  }, pubkey);
  await expect(page.getByTestId("agent-profile")).toBeVisible({
    timeout: 10_000,
  });
}

/**
 * Opens a person's or agent's profile side panel by deep link. The panel is
 * hosted by the home route (`/?profile=`): the home feed in the classic layout
 * and the profile host in the map shell.
 */
export async function openAgentProfilePanel(
  page: Page,
  pubkey: string,
): Promise<void> {
  await page.evaluate((target) => {
    window.location.hash = `/?profile=${target}`;
  }, pubkey);
  await expect(profilePanel(page)).toBeVisible({ timeout: 10_000 });
}

/** The open profile panel, wherever the layout hosts it. */
export function profilePanel(page: Page) {
  return page
    .locator(
      '[data-testid="user-profile-panel"], [data-testid="home-user-profile-panel"]',
    )
    .first();
}

/**
 * Opens the create-agent dialog the way a person reaches it now that the
 * agents directory is gone: the top-bar search action "Create a new agent".
 */
export async function openCreateAgentDialog(page: Page): Promise<void> {
  await page.getByTestId("open-search").click();
  await page.getByTestId("search-result-action-create-agent").click();
  await expect(page.getByTestId("persona-dialog")).toBeVisible({
    timeout: 10_000,
  });
}
