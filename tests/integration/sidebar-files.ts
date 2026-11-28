import type { Page } from "@playwright/test";

/** From this width Files & changes is the session's right rail, not a section
 *  of the left sidebar. Keep in step with `use-is-wide-desktop.ts`. */
const WIDE_DESKTOP = 1280;

/**
 * Make the Files & changes panel visible, leaving it on its current view: open
 * the right rail on a wide desktop (it is open by default, so this only clicks
 * when a spec closed it), or expand the left sidebar's section below that.
 */
export async function openSidebarPanel(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 0) >= WIDE_DESKTOP) {
    const toggle = page.getByTestId("session-right-panel-toggle");
    await toggle.waitFor({ state: "visible", timeout: 20_000 });
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
    await page.getByTestId("files-changes-panel").waitFor({ state: "visible", timeout: 20_000 });
    return;
  }
  const section = page.getByTestId("sidebar-section-files-changes");
  const toggle = section.getByRole("button", { name: /files & changes/i });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}

/** Open the panel and switch it to the file tree. */
export async function openSidebarFiles(page: Page): Promise<void> {
  await openSidebarPanel(page);
  await page.getByTestId("sidebar-files-changes-switch").getByRole("button", { name: "Files" }).click();
}
