// Dragging issues: reorder inside a status, move one into another status, and
// the session header's way into its own project's issues. The drag is driven
// with real pointer events (mouse down, hold past the activation delay, move in
// steps, up) because dnd-kit listens for a stream of moves, not for a drop.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { Harness } from "./harness";

interface StoredIssue {
  key: string;
  status: string;
  order?: number;
}

function storedIssues(harness: Harness, projectId: string): StoredIssue[] {
  const file = path.join(harness.configDir, "issues", `${projectId}.json`);
  return (JSON.parse(readFileSync(file, "utf-8")) as { issues: StoredIssue[] }).issues;
}

function inStatus(harness: Harness, projectId: string, status: string): string[] {
  return storedIssues(harness, projectId)
    .filter((issue) => issue.status === status)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((issue) => issue.key);
}

test("a row dragged inside its status keeps the new order, and a row dropped in another status moves", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  try {
    const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    expect(patched.ok()).toBe(true);

    const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
      data: { name: "Drag project", prefix: "DRG", repoPath },
    });
    expect(projectRes.ok()).toBe(true);
    const { project } = (await projectRes.json()) as { project: { id: string } };

    for (const title of ["First", "Second", "Third"]) {
      const res = await page.request.post(`${harness.cockpitUrl}/api/issues`, { data: { projectId: project.id, title } });
      expect(res.ok()).toBe(true);
    }
    expect(inStatus(harness, project.id, "Backlog")).toEqual(["DRG-1", "DRG-2", "DRG-3"]);

    await page.goto(`${harness.cockpitUrl}/issues`);
    await expect(page.getByTestId("issue-group-Backlog")).toBeVisible({ timeout: 20_000 });

    // The third row's handle up to the first row's position: down, hold past the
    // activation delay without moving, then a stream of moves, then release.
    const handles = page.locator('[data-testid="issue-group-Backlog"] button[aria-label="Drag to reorder"]');
    const from = await handles.nth(2).boundingBox();
    const first = await handles.nth(0).boundingBox();
    if (!from || !first) throw new Error("rows not measurable");

    const x = from.x + from.width / 2;
    const y = from.y + from.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(250);
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(x, y + ((first.y - y) * i) / 10);
      await page.waitForTimeout(30);
    }
    await page.mouse.up();
    await page.waitForTimeout(1000);

    expect(inStatus(harness, project.id, "Backlog"), "the third row is now first").toEqual(["DRG-3", "DRG-1", "DRG-2"]);

    // And back down, onto the row it is dropped on: the index has to be the
    // hovered row's place with the moved row still in the list. Read off the
    // list without it, every downward drag landed one row short of the row it
    // was let go on.
    const back = await handles.nth(0).boundingBox();
    const third = await handles.nth(2).boundingBox();
    if (!back || !third) throw new Error("rows not measurable");
    const bx = back.x + back.width / 2;
    const by = back.y + back.height / 2;
    await page.mouse.move(bx, by);
    await page.mouse.down();
    await page.waitForTimeout(250);
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(bx, by + ((third.y - by) * i) / 10);
      await page.waitForTimeout(30);
    }
    await page.mouse.up();
    await page.waitForTimeout(1000);

    expect(inStatus(harness, project.id, "Backlog"), "the first row is now last").toEqual(["DRG-1", "DRG-2", "DRG-3"]);

    // Into another status: empty statuses are drop targets only while the
    // drag is in flight, in one compact block after the last group. Which row
    // is second depends on the drags above, so the assertion below reads the
    // key off the row being dragged rather than assuming one.
    const movedKey = await page.evaluate(() => {
      const handles = [...document.querySelectorAll('[data-testid="issue-group-Backlog"] button[aria-label="Drag to reorder"]')];
      return ((handles[1]?.parentElement?.textContent || "").match(/DRG-\d+/) || ["?"])[0];
    });
    const second = await handles.nth(1).boundingBox();
    if (!second) throw new Error("row not measurable");
    const sx = second.x + second.width / 2;
    const sy = second.y + second.height / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.waitForTimeout(250); // past the activation delay, no movement yet

    // The targets exist only now, at the end of the list, and may be below
    // the fold: scroll to them while the pointer is held, then move onto one.
    const targets = page.getByTestId("issue-empty-targets");
    await expect(targets).toBeVisible();
    await page.mouse.wheel(0, 500);
    const doneTarget = page.getByTestId("issue-empty-target-Done");
    await doneTarget.scrollIntoViewIfNeeded();
    const done = await doneTarget.boundingBox();
    if (!done) throw new Error("no Done target");
    const tx = done.x + done.width / 2;
    const ty = done.y + done.height / 2;
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(sx + ((tx - sx) * i) / 10, sy + ((ty - sy) * i) / 10);
      await page.waitForTimeout(30);
    }
    await expect(doneTarget).toHaveClass(/border-primary/);
    await page.mouse.up();
    await page.waitForTimeout(1000);

    expect(inStatus(harness, project.id, "Done"), "moved into a status that had no issues").toContain(movedKey);

    // Reload: the order is the stored one, not a client-side artefact. The
    // rendered rows are checked against the file, so this stays honest whatever
    // the drags above left behind.
    await page.reload();
    await expect(page.getByTestId("issue-group-Backlog")).toBeVisible({ timeout: 20_000 });
    const rendered = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="issue-group-Backlog"] [role="button"]')]
        .map((row) => ((row.textContent || "").match(/DRG-\d+/) || [])[0])
        .filter(Boolean),
    );
    expect(rendered).toEqual(inStatus(harness, project.id, "Backlog"));
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("starting a drag does not move the groups below it", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  try {
    const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    expect(patched.ok()).toBe(true);

    const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
      data: { name: "Stable project", prefix: "STB", repoPath },
    });
    expect(projectRes.ok()).toBe(true);
    const { project } = (await projectRes.json()) as { project: { id: string } };
    for (const [title, status] of [
      ["Backlog one", "Backlog"],
      ["Backlog two", "Backlog"],
      ["Done one", "Done"],
    ] as const) {
      const res = await page.request.post(`${harness.cockpitUrl}/api/issues`, { data: { projectId: project.id, title, status } });
      expect(res.ok()).toBe(true);
    }

    await page.goto(`${harness.cockpitUrl}/issues`);
    const done = page.getByTestId("issue-group-Done");
    await expect(done).toBeVisible({ timeout: 20_000 });
    const before = await done.boundingBox();

    // Empty statuses used to be inserted as a full group each while the drag
    // was in flight, pushing Done (and everything after them) down by their
    // combined height, so a row aimed at Done landed in a status above it.
    const handle = page.locator('[data-testid="issue-group-Backlog"] button[aria-label="Drag to reorder"]').first();
    const box = await handle.boundingBox();
    if (!box || !before) throw new Error("not measurable");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(250);
    await page.mouse.move(x, y + 20, { steps: 5 });

    await expect(page.getByTestId("issue-empty-targets")).toBeVisible();
    const during = await done.boundingBox();
    expect(during?.y).toBe(before.y);
    await page.keyboard.press("Escape");
    await page.mouse.up();
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("a row dragged from deep in a section to position three lands there", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  try {
    const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    expect(patched.ok()).toBe(true);

    const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
      data: { name: "Order project", prefix: "ORD", repoPath },
    });
    expect(projectRes.ok()).toBe(true);
    const { project } = (await projectRes.json()) as { project: { id: string } };
    for (let i = 1; i <= 14; i++) {
      const res = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
        data: { projectId: project.id, title: `Row ${i}`, status: "Backlog" },
      });
      expect(res.ok()).toBe(true);
    }

    // Tall enough that positions 3 and 9 are both inside the modal's list.
    await page.setViewportSize({ width: 1280, height: 1000 });
    harness.trustWorkDir(repoPath);
    const sessionRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: repoPath, runtime: "pty" } });
    const { sessionId } = (await sessionRes.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repoPath)}`);
    await page.getByTestId("session-issues").click();

    const list = page.getByTestId("session-issues-list");
    const handles = page.locator('[data-testid="issue-group-Backlog"] button[aria-label="Drag to reorder"]');
    await expect(handles).toHaveCount(14, { timeout: 20_000 });

    // Put position 3 near the top and position 9 near the bottom of the
    // visible list, both in one screenful.
    await list.evaluate((el) => {
      el.scrollTop = 60;
    });
    const dst = await handles.nth(2).boundingBox();
    const src = await handles.nth(8).boundingBox();
    if (!src || !dst) throw new Error("rows not measurable");
    const movedKey = await handles.nth(8).evaluate((handle) => ((handle.parentElement?.textContent || "").match(/ORD-\d+/) || ["?"])[0]);

    const sx = src.x + src.width / 2;
    const sy = src.y + src.height / 2;
    const dx = dst.x + dst.width / 2;
    const dy = dst.y + dst.height / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.waitForTimeout(250);
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(sx + ((dx - sx) * i) / 10, sy + ((dy - sy) * i) / 10);
      await page.waitForTimeout(30);
    }
    await page.mouse.up();
    await page.waitForTimeout(1000);

    const keys = inStatus(harness, project.id, "Backlog");
    expect(keys[2], `dropped ${movedKey} on position 3; stored ${keys.join(", ")}`).toBe(movedKey);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

/** A project with `count` issues in Backlog, LNG-1 to LNG-<count> in that order. */
async function longList(page: Page, harness: Harness, repoPath: string, count: number): Promise<string> {
  const api = harness.cockpitUrl;
  await page.request.patch(`${api}/api/defaults`, { data: { issuesEnabled: true } });
  const made = await page.request.post(`${api}/api/projects`, { data: { name: "Long project", prefix: "LNG", repoPath } });
  expect(made.ok(), await made.text()).toBe(true);
  const { project } = (await made.json()) as { project: { id: string } };
  for (let i = 1; i <= count; i++) {
    const res = await page.request.post(`${api}/api/issues`, { data: { projectId: project.id, title: `Row ${i}`, status: "Backlog" } });
    expect(res.ok()).toBe(true);
  }
  return project.id;
}

const backlogRow = (page: Page, key: string) =>
  page.locator('[data-testid="issue-group-Backlog"] [role="button"]').filter({ hasText: new RegExp(`${key}(?!\\d)`) });

test.describe("on a phone, a row dragged off the top or bottom", () => {
  test.use({ viewport: { width: 393, height: 760 }, hasTouch: true, isMobile: true });

  let repoPath: string;
  test.beforeEach(() => {
    repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  });
  test.afterEach(() => {
    rmSync(repoPath, { recursive: true, force: true });
  });

  /** The session's list of `count` issues, and a finger to drag them with. */
  async function open(page: Page, harness: Harness, count: number) {
    const projectId = await longList(page, harness, repoPath, count);
    harness.trustWorkDir(repoPath);
    const res = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: repoPath, runtime: "pty" } });
    const { sessionId } = (await res.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repoPath)}`);
    await page.getByTestId("session-issues").tap({ timeout: 20_000 });
    await expect(backlogRow(page, `LNG-${count}`)).toBeAttached({ timeout: 20_000 });

    const list = page.getByTestId("session-issues-list");
    const box = await list.boundingBox();
    if (!box) throw new Error("the list is not on the page");
    const cdp: CDPSession = await page.context().newCDPSession(page);
    const at = { x: 0, y: 0 };
    const send = (type: "touchStart" | "touchMove" | "touchEnd") =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ ...at }] });
    return {
      projectId,
      top: box.y,
      bottom: box.y + box.height,
      scrolled: () => list.evaluate((el) => el.scrollTop),
      scrollTo: (top: number) => list.evaluate((el, to) => el.scrollTo(0, to), top),
      end: () => list.evaluate((el) => el.scrollHeight - el.clientHeight),
      async lift(key: string) {
        const grip = await backlogRow(page, key).getByRole("button", { name: "Drag to reorder" }).boundingBox();
        if (!grip) throw new Error(`${key} has no handle on the page`);
        at.x = grip.x + grip.width / 2;
        at.y = grip.y + grip.height / 2;
        await send("touchStart");
        await page.waitForTimeout(250);
      },
      async moveTo(y: number) {
        const from = at.y;
        for (let i = 1; i <= 10; i++) {
          at.y = from + ((y - from) * i) / 10;
          await send("touchMove");
          await page.waitForTimeout(20);
        }
      },
      async drop() {
        await send("touchEnd");
        await page.waitForTimeout(800);
      },
    };
  }

  test("scrolls the list until it is brought back, and lands where it is shown", async ({ page, harness }) => {
    test.setTimeout(120_000);
    const list = await open(page, harness, 30);
    const middle = (list.top + list.bottom) / 2;

    // Down past the bottom: the list follows, and stops once it is back inside.
    await list.lift("LNG-3");
    await list.moveTo(list.bottom + 40);
    await expect.poll(list.scrolled, { timeout: 10_000 }).toBeGreaterThan(500);
    await list.moveTo(middle);
    const stopped = await list.scrolled();
    await page.waitForTimeout(400);
    expect(await list.scrolled(), "still, once the row is back over the list").toBe(stopped);
    const slot = await backlogRow(page, "LNG-3").boundingBox();
    await list.drop();
    expect(await backlogRow(page, "LNG-3").boundingBox(), "in the slot it was shown in").toEqual(slot);
    const order = inStatus(harness, list.projectId, "Backlog");
    expect(order.indexOf("LNG-3"), `taken down a list that was scrolled to: ${order.join(", ")}`).toBeGreaterThan(9);

    // Let go past the bottom, part way down: it takes the last row on show, not
    // one of those laid out below it.
    await list.scrollTo(0);
    await list.lift("LNG-2");
    await list.moveTo(list.bottom + 20);
    await expect.poll(list.scrolled, { timeout: 10_000 }).toBeGreaterThan(200);
    await list.drop();
    const landed = await backlogRow(page, "LNG-2").boundingBox();
    if (!landed) throw new Error("the row is not on the page");
    expect(list.bottom - landed.y, "at least half of it is on show").toBeGreaterThanOrEqual(landed.height / 2 - 8);
    expect(landed.y + landed.height, "at the bottom of what is").toBeGreaterThan(list.bottom - landed.height);

    // And back up past the top, to the very start.
    await list.lift("LNG-2");
    await list.moveTo(list.top - 30);
    await expect.poll(list.scrolled, { timeout: 10_000 }).toBe(0);
    await list.drop();
    expect(inStatus(harness, list.projectId, "Backlog")[0]).toBe("LNG-2");
  });

  test("ends at the last row, not on a status the drag has put below it", async ({ page, harness }) => {
    test.setTimeout(120_000);
    const list = await open(page, harness, 14);
    await list.lift("LNG-4");
    await list.moveTo(list.bottom + 40);
    await expect.poll(async () => (await list.end()) - (await list.scrolled()), { timeout: 10_000 }).toBeLessThanOrEqual(1);
    await expect(page.getByTestId("issue-empty-targets")).toBeInViewport();
    await page.waitForTimeout(200);
    await list.drop();
    expect(inStatus(harness, list.projectId, "Backlog").at(-1)).toBe("LNG-4");
  });

  test("does not scroll while a row wholly on show is aimed at, nor when it is only picked up", async ({ page, harness }) => {
    test.setTimeout(120_000);
    const list = await open(page, harness, 30);
    // LNG-8 just under the top of the list, as the first whole row on show.
    const height = (await backlogRow(page, "LNG-8").boundingBox())?.height ?? 0;
    const flush = await backlogRow(page, "LNG-8").evaluate((el, top) => el.getBoundingClientRect().top - top, list.top);
    await list.scrollTo(flush);
    const start = await list.scrolled();

    await list.lift("LNG-12");
    await list.moveTo(list.top + height / 2);
    await page.waitForTimeout(600);
    expect(await list.scrolled(), "the row aimed at has not moved").toBe(start);
    await list.drop();
    expect(inStatus(harness, list.projectId, "Backlog").slice(6, 9)).toEqual(["LNG-7", "LNG-12", "LNG-8"]);

    // Picked up right at the top edge, where moving out would scroll.
    await list.scrollTo(start + height - 24);
    const edge = await list.scrolled();
    await list.lift("LNG-8");
    await page.waitForTimeout(400);
    await list.moveTo((list.top + list.bottom) / 2);
    expect(await list.scrolled(), "only taken away from the edge").toBe(edge);
    await list.drop();
  });
});

test("the Issues page scrolls under a row held at its edge", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  try {
    const projectId = await longList(page, harness, repoPath, 30);
    await page.goto(`${harness.cockpitUrl}/issues`);
    const grip = await backlogRow(page, "LNG-2").getByRole("button", { name: "Drag to reorder" }).boundingBox({ timeout: 20_000 });
    if (!grip) throw new Error("the row has no handle on the page");
    const x = grip.x + grip.width / 2;
    await page.mouse.move(x, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(250);
    const bottom = page.viewportSize()?.height ?? 0;
    await page.mouse.move(x, bottom / 2, { steps: 5 });
    await page.mouse.move(x, bottom - 4, { steps: 5 });
    await expect(backlogRow(page, "LNG-30")).toBeInViewport({ timeout: 15_000 });
    await page.mouse.move(x, bottom / 2, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(800);
    expect(inStatus(harness, projectId, "Backlog").indexOf("LNG-2")).toBeGreaterThan(15);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("a filtered view drops against its own neighbours, not another project's", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  try {
    const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    expect(patched.ok()).toBe(true);

    const made = async (name: string, prefix: string) => {
      const res = await page.request.post(`${harness.cockpitUrl}/api/projects`, { data: { name, prefix, repoPath } });
      expect(res.ok()).toBe(true);
      return ((await res.json()) as { project: { id: string } }).project;
    };
    const shown = await made("Shown project", "SHW");
    const hidden = await made("Hidden project", "HDN");
    // Interleave the two projects in the one status, so an index taken from
    // the filtered group points at a hidden project's row in the full group.
    for (let i = 1; i <= 5; i++) {
      for (const project of [shown, hidden]) {
        const res = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
          data: { projectId: project.id, title: `${project === shown ? "Shown" : "Hidden"} ${i}`, status: "Backlog" },
        });
        expect(res.ok()).toBe(true);
      }
    }

    await page.goto(`${harness.cockpitUrl}/issues`);
    const filter = page.getByTestId("issues-project-filter");
    await expect(filter).toContainText("Shown project", { timeout: 20_000 });
    await filter.selectOption({ label: "Shown project" });

    const handles = page.locator('[data-testid="issue-group-Backlog"] button[aria-label="Drag to reorder"]');
    await expect(handles).toHaveCount(5);
    const movedKey = await handles.nth(1).evaluate((handle) => ((handle.parentElement?.textContent || "").match(/SHW-\d+/) || ["?"])[0]);

    const from = await handles.nth(1).boundingBox();
    const to = await handles.nth(4).boundingBox();
    if (!from || !to) throw new Error("rows not measurable");
    const x = from.x + from.width / 2;
    const y = from.y + from.height / 2;
    const ty = to.y + to.height / 2;

    const request = page.waitForRequest((req) => req.url().includes("/api/issues/order") && req.method() === "PUT");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(250);
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(x, y + ((ty - y) * i) / 10);
      await page.waitForTimeout(30);
    }
    await page.mouse.up();

    const body = JSON.parse((await request).postData() || "{}") as { beforeKey?: string; afterKey?: string };
    expect([body.beforeKey, body.afterKey].filter(Boolean).every((key) => /^SHW-/.test(key!))).toBe(true);
    expect(inStatus(harness, shown.id, "Backlog").at(-1)).toBe(movedKey);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("the session header opens its project's issues", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  try {
    // Capture what the row's copy button writes, without asking the browser
    // for the real clipboard.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => {
            (window as Window & { __copiedKey?: string }).__copiedKey = text;
            return Promise.resolve();
          },
        },
      });
    });

    const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    expect(patched.ok()).toBe(true);

    const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
      data: { name: "Session project", prefix: "SES", repoPath },
    });
    const { project } = (await projectRes.json()) as { project: { id: string } };
    const issueRes = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
      data: { projectId: project.id, title: "Belongs to this session" },
    });
    expect(issueRes.ok()).toBe(true);
    const { issue } = (await issueRes.json()) as { issue: { key: string } };

    // A session working in that repository.
    harness.trustWorkDir(repoPath);
    const sessionRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: repoPath, runtime: "pty" } });
    const { sessionId } = (await sessionRes.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repoPath)}`);

    const button = page.getByTestId("session-issues");
    await expect(button).toBeVisible({ timeout: 20_000 });
    await button.click();

    const modal = page.getByTestId("session-issues-modal");
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("session-issues-project")).toHaveValue(project.id);
    await expect(modal).toContainText("Belongs to this session");

    // The row's copy button writes the key and leaves the list open.
    await page.getByTestId(`copy-issue-${issue.key}`).click();
    expect(await page.evaluate(() => (window as Window & { __copiedKey?: string }).__copiedKey)).toBe(issue.key);
    await expect(modal).toBeVisible();

    // Opening the issue shows it in the page modal over the session, in the
    // same box, and its back control closes that modal back onto this list.
    const listBox = await modal.boundingBox();
    await modal.getByText("Belongs to this session").click();
    const pageModal = page.getByTestId("page-modal");
    await expect(pageModal).toBeVisible();
    const frame = page.frameLocator('[data-testid="page-modal"] iframe');
    await expect(frame.getByRole("heading", { name: "Belongs to this session" })).toBeVisible({ timeout: 20_000 });
    const issueBox = await pageModal.boundingBox();
    expect(Math.abs((issueBox?.width ?? 0) - (listBox?.width ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((issueBox?.height ?? 0) - (listBox?.height ?? 0))).toBeLessThanOrEqual(1);
    await frame.getByRole("button", { name: "Back" }).click();
    await expect(pageModal).toBeHidden();
    await expect(modal).toBeVisible();

    // Inserting puts the key in this session's composer and closes the list.
    await page.getByTestId(`insert-issue-${issue.key}`).click();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId("message-input")).toHaveValue(issue.key);
    // The hand-off parameter is cleared, so a reload does not paste it again.
    await expect.poll(() => page.url().includes("insert=")).toBe(false);

    // The issue page over the session has the same action, and closes both
    // modals so the composer is what is left.
    await page.getByTestId("message-input").fill("");
    await page.getByTestId("session-issues").click();
    await page.getByTestId("issue-list").getByRole("button", { name: /SES-1/ }).first().click();
    await expect(pageModal).toBeVisible();
    await frame.getByTestId(`insert-issue-${issue.key}`).click();
    await expect(pageModal).toBeHidden();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId("message-input")).toHaveValue(issue.key);

    // The issue's own page has the copy control beside its key.
    await page.goto(`${harness.cockpitUrl}/issues/${issue.key}`);
    await page.getByTestId(`copy-issue-${issue.key}`).click();
    expect(await page.evaluate(() => (window as Window & { __copiedKey?: string }).__copiedKey)).toBe(issue.key);

    // Not every page: the button is for the session you are in.
    await page.goto(`${harness.cockpitUrl}/reviews`);
    await expect(page.getByTestId("session-issues")).toHaveCount(0);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("deleting an issue opened from a session comes back to that session", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-"));
  try {
    await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
      data: { name: "Return project", prefix: "RTN", repoPath },
    });
    const { project } = (await projectRes.json()) as { project: { id: string } };
    await page.request.post(`${harness.cockpitUrl}/api/issues`, { data: { projectId: project.id, title: "Doomed issue" } });

    harness.trustWorkDir(repoPath);
    const sessionRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: repoPath, runtime: "pty" } });
    const { sessionId } = (await sessionRes.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repoPath)}`);
    await page.getByTestId("session-issues").click();
    await page.getByTestId("issue-list").getByRole("button", { name: /RTN-1/ }).first().click();

    // The issue opens over the session, in the page modal.
    const pageModal = page.getByTestId("page-modal");
    await expect(pageModal).toBeVisible({ timeout: 15_000 });
    const frame = page.frameLocator('[data-testid="page-modal"] iframe');
    await expect(frame.getByRole("heading", { name: "Doomed issue" })).toBeVisible({ timeout: 20_000 });

    await frame.locator("button.text-destructive").first().click();
    await frame.locator("button[class*='destructive']").last().click();

    // Deleting closes the issue modal back onto the session, which never left
    // its URL, and the list underneath has dropped the row.
    await expect(pageModal).toBeHidden({ timeout: 15_000 });
    await expect(page).toHaveURL(new RegExp(`/sessions/${sessionId}\\?cwd=`));
    await expect(page.getByTestId("session-issues-modal")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("issue-list").getByRole("button", { name: /RTN-1/ })).toHaveCount(0);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("on a phone, comments stay inside the issue page and the session's list keeps its place across a delete", async ({
  page,
  harness,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 393, height: 760 });
  const repoPath = mkdtempSync(path.join(tmpdir(), "cockpit-it-issues-place-"));
  try {
    await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
      data: { name: "Place project", prefix: "PLC", repoPath },
    });
    const { project } = (await projectRes.json()) as { project: { id: string } };
    // Comments the way agents write them: long paths and identifiers with no
    // break in them, which ran off the card on a phone.
    const comment =
      "**The sweep already keys on product id.** `MarkMissingBeansUnavailable` (`internal/repository/marketplace.go:812`) " +
      "matches on `b.shopify_product_id != ALL($2)`, and keys look like `{roaster_slug}/{bean_slug}/{image_id}{ext}`.";
    for (let i = 1; i <= 30; i++) {
      const res = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
        data: { projectId: project.id, title: `Place issue ${i} with a title long enough to wrap` },
      });
      const { issue } = (await res.json()) as { issue: { key: string } };
      await page.request.post(`${harness.cockpitUrl}/api/issues/${issue.key}/comments`, { data: { body: comment } });
    }

    harness.trustWorkDir(repoPath);
    const sessionRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: repoPath, runtime: "pty" } });
    const { sessionId } = (await sessionRes.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repoPath)}`);
    await page.getByTestId("session-issues").click();
    const list = page.getByTestId("session-issues-list");
    await expect(list.getByRole("button", { name: /\bPLC-1\b/ }).first()).toBeVisible({ timeout: 15_000 });
    // The wheel scrolls the list, and keeps scrolling it while a row is held.
    await list.hover();
    await page.mouse.wheel(0, 500);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    const handle = list.getByRole("button", { name: "Drag to reorder" }).first();
    const handleBox = await handle.boundingBox();
    expect(handleBox).not.toBeNull();
    await page.mouse.move(handleBox!.x + 6, handleBox!.y + 6);
    await page.mouse.down();
    await page.mouse.move(handleBox!.x + 6, handleBox!.y + 20, { steps: 5 });
    await page.waitForTimeout(300);
    await page.mouse.wheel(0, 500);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await page.mouse.up();

    // Well down the list, then open a row that is on screen.
    await list.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.6);
    });
    await page.waitForTimeout(400);
    const before = await list.evaluate((el) => el.scrollTop);
    expect(before).toBeGreaterThan(200);
    const key = await list.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll("[role=button]")].find(
        (r) => r.getBoundingClientRect().top > top + 40 && /PLC-\d+/.test(r.textContent ?? ""),
      );
      return row?.textContent?.match(/PLC-\d+/)?.[0] ?? "";
    });
    await list
      .getByRole("button", { name: new RegExp(`\\b${key}\\b`) })
      .first()
      .click();
    const pageModal = page.getByTestId("page-modal");
    await expect(pageModal).toBeVisible({ timeout: 15_000 });
    const frame = page.frameLocator('[data-testid="page-modal"] iframe');
    await expect(frame.getByText("Comments (1)")).toBeVisible({ timeout: 20_000 });

    // Nothing in the issue page is wider than the phone.
    const sideways = await frame.locator("html").evaluate((html) => {
      const doc = html.ownerDocument;
      return Math.max(
        doc.documentElement.scrollWidth - doc.documentElement.clientWidth,
        ...[...doc.querySelectorAll("div")]
          .filter((d) => getComputedStyle(d).overflowY === "auto")
          .map((d) => d.scrollWidth - d.clientWidth),
      );
    });
    expect(sideways, "the issue page scrolls sideways").toBeLessThanOrEqual(1);

    await frame.locator("button.text-destructive").first().click();
    await frame.locator("button[class*='destructive']").last().click();
    await expect(pageModal).toBeHidden({ timeout: 15_000 });

    // The list it left, where it left it, without the issue just deleted.
    await expect(list).toBeVisible({ timeout: 15_000 });
    await expect(list.getByRole("button", { name: new RegExp(`\\b${key}\\b`) })).toHaveCount(0);
    await expect.poll(() => list.evaluate((el) => el.scrollTop), { timeout: 10_000 }).toBeGreaterThan(before - 80);

    // Closing the list forgets the place: opened again, it starts at the top.
    await page.getByTestId("session-issues-modal").getByRole("button", { name: "Close" }).click();
    await page.getByTestId("session-issues").click();
    await expect(list.getByRole("button", { name: /\bPLC-1\b/ }).first()).toBeVisible({ timeout: 15_000 });
    expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
});

test("a link to another issue is followed inside the app, and a link elsewhere opens a new tab", async ({ page, harness }) => {
  const api = harness.cockpitUrl;
  await page.request.patch(`${api}/api/defaults`, { data: { issuesEnabled: true } });
  const { project } = await (await page.request.post(`${api}/api/projects`, { data: { name: "Links", prefix: "LK" } })).json();
  const target = (await (await page.request.post(`${api}/api/issues`, { data: { projectId: project.id, title: "The target" } })).json())
    .issue;
  const source = (
    await (
      await page.request.post(`${api}/api/issues`, {
        data: {
          projectId: project.id,
          title: "The source",
          description: `See [the other one](/issues/${target.key}), [the docs](https://example.com/docs) and [a file](/home/dev/file.ts).`,
        },
      })
    ).json()
  ).issue;

  await page.goto(`${api}/issues/${source.key}`);
  const inApp = page.getByRole("link", { name: "the other one" });
  await expect(inApp).toBeVisible();
  // A page of our own stays in this window: a new tab would leave an installed app for the browser.
  expect(await inApp.getAttribute("target")).toBeNull();
  await expect(page.getByRole("link", { name: "the docs" })).toHaveAttribute("target", "_blank");
  // A path that only looks local is no page of ours.
  await expect(page.getByRole("link", { name: "a file" })).toHaveAttribute("target", "_blank");

  const open = page.context().pages().length;
  await inApp.click();
  await expect(page).toHaveURL(new RegExp(`/issues/${target.key}$`));
  await expect(page.getByText("The target")).toBeVisible();
  expect(page.context().pages().length).toBe(open);
});
