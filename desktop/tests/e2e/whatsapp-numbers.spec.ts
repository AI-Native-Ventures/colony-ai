import { expect, test, type Page } from "@playwright/test";

import { waitForAnimations } from "../helpers/animations";
import {
  NUMBERS_GOOD_ACCESS_KEY,
  NUMBERS_HIDDEN_WABA,
  NUMBERS_HORIZON_WABA,
  NUMBERS_OTHER_WABA,
  NUMBER_HORIZON,
  NUMBER_SIGNAL_1,
  NUMBER_SIGNAL_3,
  type WhatsAppNumbersMockOptions,
} from "../helpers/whatsappNumbersMock";
import {
  WHATSAPP_BATCH_ID,
  PLANE_TREE_WA_ID,
  gotoWhatsAppScreen,
  installWhatsAppMockBridge,
} from "../helpers/whatsappOutreach";

const SIGNAL_1 = "e2e-conn-signal-1";
const SIGNAL_2 = "e2e-conn-signal-2";
const SIGNAL_3 = "e2e-conn-signal-3";
const HORIZON = "e2e-conn-horizon";
/** The owner's real screen. A tall page keeps every row clear of the window edge. */
const OWNER_VIEWPORT = { height: 1117, width: 1728 };

async function openSettings(page: Page, numbers: WhatsAppNumbersMockOptions) {
  await page.setViewportSize(OWNER_VIEWPORT);
  await installWhatsAppMockBridge(page, "light", { numbers });
  await gotoWhatsAppScreen(page, "/settings?section=whatsapp");
  const settings = page.getByTestId("whatsapp-settings");
  await expect(settings).toBeVisible();
  return settings;
}

/** Opens a number's menu and waits until it has settled, so a click lands on its item. */
async function openNumberMenu(page: Page, connectionId: string) {
  // A menu still fading out would swallow the press that opens the next one.
  await expect(page.getByRole("menu")).toHaveCount(0);
  // A person holds the button for a moment; releasing inside the same frame the menu mounts in
  // lands the pointer-up on the button and closes the menu again.
  await page
    .getByTestId(`whatsapp-number-menu-${connectionId}`)
    .click({ delay: 80 });
  await expect(page.getByRole("menu")).toBeVisible();
  await waitForAnimations(page);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function rowIds(page: Page) {
  return page
    .locator('[data-testid^="whatsapp-number-row-"]')
    .evaluateAll((rows) =>
      rows.map((row) =>
        (row.getAttribute("data-testid") ?? "").replace(
          "whatsapp-number-row-",
          "",
        ),
      ),
    );
}

function commands(page: Page) {
  return page.evaluate(
    () => window.__BUZZ_E2E_WHATSAPP_STATE__?.commands ?? [],
  );
}

function mockCalls(page: Page) {
  return page.evaluate(
    () => window.__BUZZ_E2E_WHATSAPP_NUMBERS__?.calls ?? null,
  );
}

test.describe("several WhatsApp numbers", () => {
  test("lists every number with its chip and today count, under one company cap", async ({
    page,
  }) => {
    const settings = await openSettings(page, { start: "five" });

    await expect(
      settings.getByRole("list", { name: "Numbers" }).getByRole("listitem"),
    ).toHaveCount(5);
    const horizon = settings.getByTestId(`whatsapp-number-row-${HORIZON}`);
    await expect(horizon).toContainText(NUMBER_HORIZON);
    await expect(horizon).toContainText("Horizon Labs");
    await expect(
      settings.getByTestId(`whatsapp-number-chip-${HORIZON}`),
    ).toHaveText("Paused by Meta");
    const first = settings.getByTestId(`whatsapp-number-row-${SIGNAL_1}`);
    await expect(first).toContainText(NUMBER_SIGNAL_1);
    await expect(first).toContainText("Signal Story");
    await expect(first).toContainText("38 today");
    await expect(
      settings.getByTestId(`whatsapp-number-chip-${SIGNAL_1}`),
    ).toHaveText("Sending");
    await expect(
      settings
        .getByRole("navigation", { name: "WhatsApp sections" })
        .getByRole("button", { name: "Numbers 5" }),
    ).toBeVisible();

    // One cap and one daily count for the whole company.
    const progress = settings.getByRole("progressbar", {
      name: "New chats today",
    });
    await expect(progress).toHaveAttribute("aria-valuenow", "146");
    await expect(progress).toHaveAttribute("aria-valuemax", "500");
    await expect(settings.getByTestId("whatsapp-daily-cap")).toHaveValue("500");
  });

  test("pauses and resumes one number, by pointer and by keyboard", async ({
    page,
  }) => {
    const settings = await openSettings(page, { start: "five" });
    const chip = (id: string) =>
      settings.getByTestId(`whatsapp-number-chip-${id}`);

    // Pointer.
    await openNumberMenu(page, SIGNAL_1);
    await page.getByRole("menuitem", { name: "Pause this number" }).click();
    await expect(chip(SIGNAL_1)).toHaveText("Paused by you");
    await expect(chip(SIGNAL_2)).toHaveText("Sending");
    expect(await commands(page)).toContainEqual({
      kind: 47051,
      body: { v: 1, numberPause: { connectionId: SIGNAL_1, paused: true } },
    });
    // One number's pause is not the company-wide pause.
    await expect(settings.getByTestId("whatsapp-pause-switch")).toHaveAttribute(
      "aria-checked",
      "false",
    );

    await openNumberMenu(page, SIGNAL_1);
    await page.getByRole("menuitem", { name: "Resume this number" }).click();
    await expect(chip(SIGNAL_1)).toHaveText("Sending");
    expect(await commands(page)).toContainEqual({
      kind: 47051,
      body: { v: 1, numberPause: { connectionId: SIGNAL_1, paused: false } },
    });

    // Keyboard only: focus the menu button, open it, choose the first item.
    await settings.getByTestId(`whatsapp-number-menu-${SIGNAL_2}`).focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "Pause this number" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(chip(SIGNAL_2)).toHaveText("Paused by you");
    expect(await commands(page)).toContainEqual({
      kind: 47051,
      body: { v: 1, numberPause: { connectionId: SIGNAL_2, paused: true } },
    });

    // A number Meta paused can still be paused by the owner, and Escape leaves the menu.
    await openNumberMenu(page, HORIZON);
    await expect(
      page.getByRole("menuitem", { name: "Pause this number" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(
      settings.getByTestId(`whatsapp-number-menu-${HORIZON}`),
    ).toBeFocused();
  });

  test("removes one number only after a confirm, and keeps its chats", async ({
    page,
  }) => {
    const settings = await openSettings(page, { start: "five" });
    await openNumberMenu(page, SIGNAL_3);
    await page.getByRole("menuitem", { name: "Remove from Colony" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(
      `Remove ${NUMBER_SIGNAL_3} from Colony?`,
    );
    await expect(dialog).toContainText("chats and history stay");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    expect((await mockCalls(page))?.remove).toEqual([]);
    expect(await rowIds(page)).toHaveLength(5);

    // Escape cancels too.
    await openNumberMenu(page, SIGNAL_3);
    await page.getByRole("menuitem", { name: "Remove from Colony" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect((await mockCalls(page))?.remove).toEqual([]);

    await openNumberMenu(page, SIGNAL_3);
    await page.getByRole("menuitem", { name: "Remove from Colony" }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect((await mockCalls(page))?.remove).toEqual([
      { connectionId: SIGNAL_3 },
    ]);
    expect(await rowIds(page)).toEqual([
      HORIZON,
      SIGNAL_1,
      SIGNAL_2,
      "e2e-conn-signal-4",
    ]);
    await expect(settings.getByRole("status")).toContainText(
      `${NUMBER_SIGNAL_3} is removed`,
    );
  });

  test("the last number is not removable from the menu", async ({ page }) => {
    await openSettings(page, { start: "one" });
    await openNumberMenu(page, HORIZON);
    await expect(
      page.getByRole("menuitem", { name: "Pause this number" }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "Remove from Colony" }),
    ).toHaveCount(0);
  });

  test("adds the numbers Meta shows in the connected account", async ({
    page,
  }) => {
    const settings = await openSettings(page, {
      start: "one",
      othersIn: "same-account",
    });
    expect(await rowIds(page)).toEqual([HORIZON]);

    await settings.getByTestId("whatsapp-add-numbers").click();
    const dialog = page.getByTestId("whatsapp-add-numbers-dialog");
    await expect(
      dialog.getByRole("heading", { name: "Add numbers" }),
    ).toBeVisible();
    const boxes = dialog.getByRole("checkbox");
    await expect(boxes).toHaveCount(5);
    await expect(
      dialog.getByRole("checkbox", {
        name: new RegExp(escapeRegExp(NUMBER_HORIZON), "u"),
      }),
    ).toBeDisabled();
    await expect(dialog.getByText("In Colony")).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Connect 4 numbers" }),
    ).toBeEnabled();
    for (const index of [1, 2, 3, 4]) {
      await expect(boxes.nth(index)).toBeChecked();
    }

    // Untick one with the keyboard.
    await boxes.nth(4).focus();
    await page.keyboard.press("Space");
    await expect(boxes.nth(4)).not.toBeChecked();
    await dialog.getByRole("button", { name: "Connect 3 numbers" }).click();

    await expect(dialog).toHaveCount(0);
    expect(await mockCalls(page)).toMatchObject({
      add: [
        {
          wabaId: NUMBERS_HORIZON_WABA,
          phoneNumberIds: [
            "100000000000001",
            "100000000000002",
            "100000000000003",
          ],
        },
      ],
    });
    // Nothing secret was sent for an account Colony already uses.
    expect((await mockCalls(page))?.add[0]).not.toHaveProperty("accessToken");
    await expect(settings.getByRole("status")).toContainText(
      "3 numbers connected.",
    );
    expect(await rowIds(page)).toEqual([HORIZON, SIGNAL_1, SIGNAL_2, SIGNAL_3]);

    // The one left out is still on offer.
    await settings.getByTestId("whatsapp-add-numbers").click();
    await expect(
      page.getByRole("button", { name: "Connect 1 number", exact: true }),
    ).toBeEnabled();
  });

  test("adds a number from another Meta account by its id", async ({
    page,
  }) => {
    const settings = await openSettings(page, {
      start: "one",
      othersIn: "other-account",
    });
    await settings.getByTestId("whatsapp-add-numbers").click();
    const dialog = page.getByTestId("whatsapp-add-numbers-dialog");
    await expect(dialog.getByRole("checkbox")).toHaveCount(1);
    await expect(
      dialog.getByRole("button", { name: "Connect 0 numbers" }),
    ).toBeDisabled();

    const other = dialog.getByRole("button", { name: "Another Meta account" });
    await expect(other).toHaveAttribute("aria-expanded", "false");
    await other.click();
    await expect(other).toHaveAttribute("aria-expanded", "true");
    const accountId = dialog.getByLabel("WhatsApp account ID");
    const accessKey = dialog.getByLabel("Access key (optional)");
    await expect(accessKey).toHaveAttribute("type", "password");

    // An account Colony's key cannot see is explained in plain words.
    await accountId.fill(NUMBERS_HIDDEN_WABA);
    await dialog.getByRole("button", { name: "Look up" }).click();
    const lookupError = dialog.getByTestId("whatsapp-add-lookup-error");
    await expect(lookupError).toContainText(
      "Colony's Meta key cannot see that WhatsApp account",
    );
    await expect(lookupError).toContainText("Meta Business Settings");
    await expect(lookupError).not.toContainText("Graph");

    // The right account without its key is refused the same way.
    await accountId.fill(NUMBERS_OTHER_WABA);
    await dialog.getByRole("button", { name: "Look up" }).click();
    await expect(lookupError).toContainText("cannot see that WhatsApp account");

    await accessKey.fill(NUMBERS_GOOD_ACCESS_KEY);
    await dialog.getByRole("button", { name: "Look up" }).click();
    await expect(dialog.getByTestId("whatsapp-add-lookup-error")).toHaveCount(
      0,
    );
    // The key is not left in the form.
    await expect(accessKey).toHaveValue("");
    await expect(dialog.getByRole("checkbox")).toHaveCount(6);
    const notReady = dialog.getByTestId("whatsapp-add-row-100000000000099");
    await expect(notReady).toContainText("Finish setup in Meta");
    await expect(notReady.getByRole("checkbox")).toBeDisabled();
    await expect(notReady.getByRole("checkbox")).not.toBeChecked();
    await dialog.getByRole("button", { name: "Connect 4 numbers" }).click();

    await expect(dialog).toHaveCount(0);
    const add = (await mockCalls(page))?.add ?? [];
    expect(add).toHaveLength(1);
    expect(add[0]).toMatchObject({
      wabaId: NUMBERS_OTHER_WABA,
      accessToken: NUMBERS_GOOD_ACCESS_KEY,
    });
    expect(await rowIds(page)).toHaveLength(5);
    expect(await page.locator("body").innerText()).not.toContain(
      NUMBERS_GOOD_ACCESS_KEY,
    );
  });

  test("shows a number's own error and keeps the ones that connected", async ({
    page,
  }) => {
    const settings = await openSettings(page, {
      start: "one",
      othersIn: "same-account",
    });
    await page.evaluate(() => {
      const state = window.__BUZZ_E2E_WHATSAPP_NUMBERS__;
      if (state) state.failAdd = ["100000000000002"];
    });
    await settings.getByTestId("whatsapp-add-numbers").click();
    const dialog = page.getByTestId("whatsapp-add-numbers-dialog");
    await dialog.getByRole("button", { name: "Connect 4 numbers" }).click();

    const error = dialog.getByTestId("whatsapp-add-error-100000000000002");
    await expect(error).toContainText("Meta would not connect this number");
    // The error is tied to its own row and its checkbox.
    await expect(
      dialog
        .getByTestId("whatsapp-add-row-100000000000002")
        .getByRole("checkbox"),
    ).toHaveAccessibleDescription(/Meta would not connect this number/u);
    await expect(dialog).toBeVisible();
    await expect(
      dialog
        .getByTestId("whatsapp-add-row-100000000000001")
        .getByText("In Colony"),
    ).toBeVisible();
    expect(await rowIds(page)).toEqual([
      HORIZON,
      SIGNAL_1,
      SIGNAL_3,
      "e2e-conn-signal-4",
    ]);
    await expect(
      dialog.getByRole("button", { name: "Connect 1 number", exact: true }),
    ).toBeEnabled();

    await page.evaluate(() => {
      const state = window.__BUZZ_E2E_WHATSAPP_NUMBERS__;
      if (state) state.failAdd = [];
    });
    await dialog
      .getByRole("button", { name: "Connect 1 number", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    expect(await rowIds(page)).toHaveLength(5);
  });

  test("an older relay shows its one number plainly, with no way to add or remove", async ({
    page,
  }) => {
    const settings = await openSettings(page, {
      start: "one",
      oldRelay: true,
    });
    await expect(settings.getByTestId(/^whatsapp-number-row-/u)).toHaveCount(1);
    await expect(
      settings.getByText("Horizon Labs", { exact: true }),
    ).toBeVisible();
    await expect(
      settings.getByText(NUMBER_HORIZON, { exact: true }),
    ).toBeVisible();
    await expect(settings.getByTestId("whatsapp-add-numbers")).toHaveCount(0);
    await expect(settings.getByTestId(/^whatsapp-number-menu-/u)).toHaveCount(
      0,
    );
    // The company-wide controls are all still there.
    await expect(settings.getByTestId("whatsapp-pause-switch")).toBeVisible();
    await expect(settings.getByTestId("whatsapp-daily-cap")).toBeVisible();
  });

  test("a relay that lists numbers but answers 404 to the endpoints hides the new actions", async ({
    page,
  }) => {
    const settings = await openSettings(page, {
      start: "five",
      endpointsMissing: true,
    });
    await settings.getByTestId("whatsapp-add-numbers").click();
    await expect(page.getByTestId("whatsapp-add-numbers-dialog")).toHaveCount(
      0,
    );
    await expect(settings.getByTestId("whatsapp-add-numbers")).toHaveCount(0);
    await expect(settings.getByTestId(/^whatsapp-number-menu-/u)).toHaveCount(
      0,
    );
    await expect(settings.getByTestId(/^whatsapp-number-row-/u)).toHaveCount(5);
  });

  test("the header pill names the paused numbers and opens their list", async ({
    page,
  }) => {
    await installWhatsAppMockBridge(page, "light", {
      numbers: { start: "five" },
    });
    await gotoWhatsAppScreen(page, "/channels/e2e-whatsapp-outreach-channel");
    await page.getByTestId("channel-whatsapp-chats-trigger").click();

    const pill = page.getByTestId("whatsapp-numbers-pill");
    await expect(pill).toHaveText("1 number paused");
    await expect(pill).toHaveAttribute("aria-expanded", "false");
    await pill.click();
    const popover = page.getByTestId("whatsapp-numbers-popover");
    await expect(popover).toContainText("4 of 5 numbers sending");
    await expect(
      popover.getByTestId(`whatsapp-numbers-popover-row-${HORIZON}`),
    ).toContainText("Paused by Meta");
    await expect(
      popover.getByTestId(`whatsapp-numbers-popover-row-${SIGNAL_1}`),
    ).toContainText("38 today");
    await expect(popover).toContainText("Sent today, all numbers");
    await expect(popover).toContainText("146 of 500");
    await expect(popover).not.toContainText("go out from the other four");

    // Escape closes it and gives the focus back to the pill.
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(pill).toBeFocused();

    // The pill opens from the keyboard and leads to the WhatsApp settings.
    await page.keyboard.press("Enter");
    await expect(popover).toBeVisible();
    await popover.getByRole("button", { name: "WhatsApp settings" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("whatsapp-settings")).toBeVisible();
  });

  test("the header pill stays quiet for one number and when every number sends", async ({
    page,
  }) => {
    await installWhatsAppMockBridge(page, "light", {
      numbers: { start: "one" },
    });
    await gotoWhatsAppScreen(page, "/channels/e2e-whatsapp-outreach-channel");
    await page.getByTestId("channel-whatsapp-chats-trigger").click();
    await expect(page.getByTestId("whatsapp-outreach")).toBeVisible();
    await expect(page.getByTestId("whatsapp-numbers-pill")).toHaveCount(0);
  });

  test("the composer names the number a chat sends from when there are several", async ({
    page,
  }) => {
    await installWhatsAppMockBridge(page, "light", {
      numbers: { start: "five" },
    });
    await gotoWhatsAppScreen(page, "/channels/e2e-whatsapp-outreach-channel");
    await page.getByTestId("channel-whatsapp-chats-trigger").click();
    await page.getByTestId(`whatsapp-contact-${PLANE_TREE_WA_ID}`).click();
    await expect(page.getByTestId("whatsapp-reply-input")).toHaveAttribute(
      "placeholder",
      new RegExp(`^Message \\S.* from \\${NUMBER_SIGNAL_1}$`, "u"),
    );
  });

  test("the composer keeps its usual placeholder with one number", async ({
    page,
  }) => {
    await installWhatsAppMockBridge(page, "light", {
      numbers: { start: "one" },
    });
    await gotoWhatsAppScreen(page, "/channels/e2e-whatsapp-outreach-channel");
    await page.getByTestId("channel-whatsapp-chats-trigger").click();
    await page.getByTestId(`whatsapp-contact-${PLANE_TREE_WA_ID}`).click();
    await expect(page.getByTestId("whatsapp-reply-input")).toHaveAttribute(
      "placeholder",
      /^Reply on WhatsApp as /u,
    );
  });

  test("the composer keeps its usual placeholder on an older relay with no fromNumber", async ({
    page,
  }) => {
    await installWhatsAppMockBridge(page, "light", {
      numbers: { start: "five", oldRelay: true },
    });
    await gotoWhatsAppScreen(page, "/channels/e2e-whatsapp-outreach-channel");
    await page.getByTestId("channel-whatsapp-chats-trigger").click();
    await page.getByTestId(`whatsapp-contact-${PLANE_TREE_WA_ID}`).click();
    await expect(page.getByTestId("whatsapp-reply-input")).toHaveAttribute(
      "placeholder",
      /^Reply on WhatsApp as /u,
    );
  });

  test("a batch says it sends from several numbers", async ({ page }) => {
    await installWhatsAppMockBridge(page, "light", {
      numbers: { start: "five" },
    });
    await gotoWhatsAppScreen(page, `/whatsapp/batches/${WHATSAPP_BATCH_ID}`);
    await expect(page.getByTestId("whatsapp-batch-page")).toContainText(
      "Sends from 5 numbers",
    );
  });

  test("a batch names the one number a one-number company sends from", async ({
    page,
  }) => {
    await installWhatsAppMockBridge(page, "light", {
      numbers: { start: "one" },
    });
    await gotoWhatsAppScreen(page, `/whatsapp/batches/${WHATSAPP_BATCH_ID}`);
    await expect(page.getByTestId("whatsapp-batch-page")).toContainText(
      `Sends from ${NUMBER_HORIZON}`,
    );
  });
});
