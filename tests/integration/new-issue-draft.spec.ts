// What is written in New Issue is there until the issue is created or Cancel
// is pressed. The form belongs to the page under it, so a tapped notification
// took it away with everything in it, as did pressing the banner showing
// through behind it, or the page reloading.

import type { BrowserContext, Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { Harness } from "./harness";

/** A real 1x1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function addProject(page: Page, harness: Harness, name: string, prefix: string): Promise<string> {
  const res = await page.request.post(`${harness.cockpitUrl}/api/projects`, { data: { name, prefix } });
  expect(res.ok(), await res.text()).toBe(true);
  return ((await res.json()) as { project: { id: string } }).project.id;
}

/** The Issues page, with a project first in its list and the one the issue is for. */
async function issuesPage(page: Page, harness: Harness): Promise<{ first: string; wanted: string }> {
  await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
  const first = await addProject(page, harness, "Greeter", "GR");
  const wanted = await addProject(page, harness, "Storefront", "SF");
  await page.goto(`${harness.cockpitUrl}/issues`);
  return { first, wanted };
}

const newIssue = (page: Page) => page.getByRole("button", { name: "New Issue" }).click();

async function write(page: Page): Promise<void> {
  await page.getByTestId("new-issue-status").selectOption("Refine Ready");
  await page.getByTestId("new-issue-priority").selectOption("2");
  await page.getByTestId("new-issue-title").fill("Sort suppliers by distance");
  await page.getByTestId("new-issue-description").fill("Nearest first.\n\nFurthest last.");
}

async function expectWritten(page: Page, projectId: string): Promise<void> {
  await expect(page.getByTestId("new-issue-title")).toHaveValue("Sort suppliers by distance");
  await expect(page.getByTestId("new-issue-description")).toHaveValue("Nearest first.\n\nFurthest last.");
  await expect(page.getByTestId("new-issue-project")).toHaveValue(projectId);
  await expect(page.getByTestId("new-issue-status")).toHaveValue("Refine Ready");
  await expect(page.getByTestId("new-issue-priority")).toHaveValue("2");
}

async function expectBlank(page: Page, projectId: string): Promise<void> {
  await expect(page.getByTestId("new-issue-title")).toHaveValue("");
  await expect(page.getByTestId("new-issue-description")).toHaveValue("");
  await expect(page.getByTestId("new-issue-project")).toHaveValue(projectId);
  await expect(page.getByTestId("new-issue-status")).toHaveValue("Backlog");
  await expect(page.getByTestId("new-issue-priority")).toHaveValue("");
  await expect(page.getByTestId("new-issue-image-list")).toBeHidden();
}

/** A tap on a notification's body, as the browser delivers it to the worker:
 *  headless Chromium shows no notifications (see pwa-notifications.spec.ts). */
async function tapNotification(context: BrowserContext, url: string): Promise<void> {
  const [worker] = context.serviceWorkers();
  await worker.evaluate(async (target) => {
    let work: Promise<unknown> = Promise.resolve();
    const tap = Object.assign(new Event("notificationclick"), {
      action: "",
      notification: { data: { url: target }, close() {} },
      waitUntil(promise: Promise<unknown>) {
        work = promise;
      },
    });
    self.dispatchEvent(tap);
    await work.catch(() => {});
  }, url);
}

test.describe("on a phone", () => {
  test.use({ viewport: { width: 393, height: 760 } });

  test("a notification tapped while writing an issue does not lose it", async ({ page, context, harness }) => {
    const { first, wanted } = await issuesPage(page, harness);
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 15_000 }).toBe(true);
    await page.getByTestId("issues-project-filter").selectOption(wanted);
    await newIssue(page);
    await write(page);
    await page.getByTestId("new-issue-images").setInputFiles({ name: "map.png", mimeType: "image/png", buffer: PNG });
    await expect(page.getByTestId("new-issue-image-list")).toContainText("map.png");

    await tapNotification(context, `${harness.cockpitUrl}/inbox`);
    await expect(page).toHaveURL(`${harness.cockpitUrl}/inbox`);
    await expect(page.getByTestId("new-issue-dialog")).toBeHidden();
    await page.goBack();

    // Back on the page, now narrowed to another project: the issue is still for
    // the one the page was on when it was written.
    await page.getByTestId("issues-project-filter").selectOption(first);
    await newIssue(page);
    await expectWritten(page, wanted);
    await expect(page.getByTestId("new-issue-image-list")).toContainText("map.png");

    await page.getByTestId("new-issue-create").click();
    await expect(page).toHaveURL(`${harness.cockpitUrl}/issues/SF-1`, { timeout: 15_000 });
    const { issue } = await (await page.request.get(`${harness.cockpitUrl}/api/issues/SF-1`)).json();
    expect(issue).toMatchObject({
      title: "Sort suppliers by distance",
      description: expect.stringMatching(/^Nearest first\.\s+Furthest last\.$/),
      status: "Refine Ready",
      priority: 2,
      attachments: [{ title: "map.png" }],
    });

    // Created, so the next one is new.
    await page.goBack();
    await newIssue(page);
    await expectBlank(page, first);
  });
});

test("an issue being written is kept however the form is left, until Cancel", async ({ page, harness }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    ws.connectToServer();
    sockets.push(ws);
  });
  const { first, wanted } = await issuesPage(page, harness);
  await newIssue(page);
  await page.getByTestId("new-issue-project").selectOption(wanted);
  await write(page);
  const form = page.getByTestId("new-issue-dialog");

  // Another session asks for something. Its banner shows through behind the
  // form, and pressing it presses what is over it, which closes the form.
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  sockets.at(-1)?.send(
    JSON.stringify({
      type: "session:attention",
      sessionId: "other",
      name: "Other session",
      cwd: "/tmp/other",
      kind: "permission",
      requestId: "r1",
      toolName: "Bash",
      input: JSON.stringify({ command: "npm run deploy" }),
    }),
  );
  const dismiss = page.getByTestId("session-alert-dismiss");
  await expect(dismiss).toBeAttached();
  const box = await dismiss.boundingBox();
  if (!box) throw new Error("the banner is not on the page");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(form).toBeHidden();
  await dismiss.click();
  await newIssue(page);
  await expectWritten(page, wanted);

  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
  await newIssue(page);
  await expectWritten(page, wanted);

  await form.getByRole("button", { name: "Close" }).click();
  await expect(form).toBeHidden();
  await page.reload();
  await newIssue(page);
  await expectWritten(page, wanted);

  // Cancel is how it is thrown away.
  await form.getByRole("button", { name: "Cancel" }).click();
  await newIssue(page);
  await expectBlank(page, first);
});

test("an issue kept for a project that has gone is offered one that is there", async ({ page, harness }) => {
  const { first, wanted } = await issuesPage(page, harness);
  await newIssue(page);
  await page.getByTestId("new-issue-project").selectOption(wanted);
  await write(page);
  await page.keyboard.press("Escape");
  const gone = await page.request.delete(`${harness.cockpitUrl}/api/projects/${wanted}`);
  expect(gone.ok(), await gone.text()).toBe(true);

  await page.reload();
  await newIssue(page);
  await expectWritten(page, first);
  await page.getByTestId("new-issue-create").click();
  await expect(page).toHaveURL(`${harness.cockpitUrl}/issues/GR-1`, { timeout: 15_000 });
});
