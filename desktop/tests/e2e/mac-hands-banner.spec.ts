import { expect, test, type Page } from "@playwright/test";

import { waitForAnimations } from "../helpers/animations";
import { installMockBridge } from "../helpers/bridge";

const AGENT = "c".repeat(64);

type TestWindow = Window & {
  __BUZZ_E2E_EMIT_TAURI_EVENT__?: (
    event: string,
    payload: unknown,
  ) => Promise<void>;
  __BUZZ_E2E_MAC_HANDS_STOPS__?: string[];
};

async function emit(page: Page, event: string, payload: unknown) {
  await expect
    .poll(() =>
      page.evaluate(
        () => typeof (window as TestWindow).__BUZZ_E2E_EMIT_TAURI_EVENT__,
      ),
    )
    .toBe("function");
  await page.evaluate(
    ({ name, body }) =>
      (window as TestWindow).__BUZZ_E2E_EMIT_TAURI_EVENT__?.(name, body),
    { name: event, body: payload },
  );
}

test.describe("Mac hands banner", () => {
  test.beforeEach(async ({ page }) => {
    await installMockBridge(page);
    await page.goto("/");
    await expect(page.getByTestId("channel-general")).toBeVisible();
  });

  test("shows while a call runs and hides when it ends", async ({ page }) => {
    const banner = page.getByTestId("mac-hands-banner");
    await expect(banner).toHaveCount(0);

    await emit(page, "mac-hands://call-started", {
      agent: AGENT,
      tool: "shell",
      summary: "Looking in Downloads",
    });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("is using this Mac");
    await expect(page.getByTestId("mac-hands-banner-summary")).toHaveText(
      "Looking in Downloads",
    );
    await expect(page.getByTestId("mac-hands-banner-stop")).toHaveText("Stop");
    await waitForAnimations(page);

    await emit(page, "mac-hands://call-ended", { agent: AGENT });
    await expect(banner).toHaveCount(0);
  });

  test("stays up until the last queued call ends", async ({ page }) => {
    const banner = page.getByTestId("mac-hands-banner");
    for (const summary of ["Reading plan.pdf", "Editing notes.txt"]) {
      await emit(page, "mac-hands://call-started", {
        agent: AGENT,
        tool: "read_file",
        summary,
      });
    }
    await expect(page.getByTestId("mac-hands-banner-summary")).toHaveText(
      "Editing notes.txt",
    );

    await emit(page, "mac-hands://call-ended", { agent: AGENT });
    await expect(banner).toBeVisible();
    await emit(page, "mac-hands://call-ended", { agent: AGENT });
    await expect(banner).toHaveCount(0);
  });

  test("Stop asks the host to stop that agent", async ({ page }) => {
    await emit(page, "mac-hands://call-started", {
      agent: AGENT,
      tool: "shell",
      summary: "Running a command",
    });
    await page.getByTestId("mac-hands-banner-stop").click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as TestWindow).__BUZZ_E2E_MAC_HANDS_STOPS__ ?? [],
        ),
      )
      .toEqual([AGENT]);
  });
});
