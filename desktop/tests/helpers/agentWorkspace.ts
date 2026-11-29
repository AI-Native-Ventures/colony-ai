import { expect, type Page } from "@playwright/test";

/** The agents directory is cut. Tests that needed it must not call this. */
export async function openAgentsDirectoryView(_page: Page): Promise<void> {
  throw new Error("The agents directory is gone; there is no page to open.");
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

/** Agent definitions were managed from the agents directory, which is cut. */
export async function openPersonaProfilePanel(
  _page: Page,
  _personaId: string,
): Promise<void> {
  throw new Error(
    "The agents directory is gone; agent definitions have no panel.",
  );
}
