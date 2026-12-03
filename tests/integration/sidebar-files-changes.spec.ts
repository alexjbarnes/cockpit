// The Files & changes panel: a Changes/Files switch over one tree. Changes opens
// a diff, Files opens a file, and the panel follows edits on disk without losing
// the chosen view. From 1280px it is a right rail beside the session, open by
// default; below that it is a section of the left sidebar (the drawer on a phone).

import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { Harness } from "./harness";
import { openSidebarFiles, openSidebarPanel } from "./sidebar-files";

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";
const CLAUDE_AVAILABLE = (() => {
  try {
    execSync(`${CLAUDE_BIN} --version`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test.skip(!CLAUDE_AVAILABLE, `claude binary not found at ${CLAUDE_BIN} (set CLAUDE_BIN env)`);

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=it@example.com", "-c", "user.name=it", ...args], { cwd, stdio: "ignore" });
}

function write(root: string, relativePath: string, content: string): void {
  const full = path.join(root, relativePath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

async function openSession(page: Page, harness: Harness, cwd: string) {
  harness.trustWorkDir(cwd);
  const res = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd, runtime: "pty" } });
  expect(res.ok()).toBe(true);
  const { sessionId } = (await res.json()) as { sessionId: string };
  await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(cwd)}`);
  await expect(page.getByTestId("message-input")).toBeVisible({ timeout: 20_000 });
  // The eager PTY spawn settles; the sidebar's watcher starts with it.
  await page.waitForTimeout(5000);
  return sessionId;
}

test("the panel shows changes and files in one view, remembers the view and follows edits", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-files-changes-"));
  try {
    git(repo, "init", "-q", "-b", "main");
    write(repo, ".gitignore", ".env\n");
    write(repo, "README.md", "# Read me\n");
    write(repo, "src/app.ts", "export const value = 1;\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    write(repo, "src/app.ts", "export const value = 2;\n");
    write(repo, ".env", "SECRET=1\n");

    await openSession(page, harness, repo);

    await openSidebarPanel(page);
    const panel = page.getByTestId("files-changes-panel");
    const switchGroup = page.getByTestId("sidebar-files-changes-switch");

    // Changes is the view a fresh panel opens on.
    await expect(switchGroup.getByRole("button", { name: "Changes" })).toHaveAttribute("aria-pressed", "true");
    const changesTree = page.getByTestId("sidebar-files-changes-tree-changes");
    const appRow = changesTree.getByRole("treeitem", { name: "app.ts" });
    await expect(appRow).toBeVisible({ timeout: 20_000 });
    await expect(appRow).toContainText("+1");
    await expect(panel.getByText("1 changed")).toBeVisible();

    // The legend explains the status glyphs in the tree.
    await page.getByTestId("sidebar-changes-legend").click();
    const legend = page.getByTestId("sidebar-changes-legend-dialog");
    await expect(legend).toBeVisible();
    await expect(legend.getByText("Modified")).toBeVisible();
    await expect(legend.getByText("Untracked")).toBeVisible();
    await expect(legend.getByText("Ignored")).toBeVisible();
    await expect(legend.getByText("Folder")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(legend).toBeHidden();

    // A changed row opens its diff.
    await appRow.click();
    await expect(page.locator('[data-tab-id^="diff::"]')).toHaveCount(1, { timeout: 15_000 });

    // The same panel in Files mode lists tracked files, and a row opens the
    // file itself rather than a diff.
    await switchGroup.getByRole("button", { name: "Files" }).click();
    const filesTree = page.getByTestId("sidebar-files-changes-tree-files");
    const readmeRow = filesTree.getByRole("treeitem", { name: "README.md" });
    await expect(readmeRow).toBeVisible({ timeout: 20_000 });
    // A git-ignored file is still listed, muted, rather than disappearing.
    await expect(filesTree.getByRole("treeitem", { name: ".env" })).toBeVisible();

    // Only the folders the user has opened are watched: expand src, write
    // into it, and the listing refreshes without a reload.
    await filesTree.getByRole("treeitem", { name: "src" }).click();
    await page.waitForTimeout(1000);
    write(repo, "src/extra.ts", "export const extra = 1;\n");
    await expect(filesTree.getByRole("treeitem", { name: "extra.ts" })).toBeVisible({ timeout: 20_000 });

    await readmeRow.click();
    await expect(page.locator('[data-tab-id^="file::"]')).toHaveCount(1, { timeout: 15_000 });

    // The Open File dialog uses the same tree, so picking a file there looks
    // like the sidebar rather than a separate flat list.
    await page.getByTitle("Open file").click();
    const pickerTree = page.getByTestId("file-picker-tree");
    const ignoreRow = pickerTree.getByRole("treeitem", { name: ".gitignore" });
    await expect(ignoreRow).toBeVisible({ timeout: 20_000 });
    await ignoreRow.click();
    await expect(page.getByTestId("file-picker-tree")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('[data-tab-id^="file::"]')).toHaveCount(2, { timeout: 15_000 });

    // A file created on disk appears in both views: the status count follows
    // git and the file listing follows the watched folders.
    write(repo, "fresh.txt", "new\n");
    await switchGroup.getByRole("button", { name: "Changes" }).click();
    await expect(panel.getByText("3 changed")).toBeVisible({ timeout: 20_000 });
    await switchGroup.getByRole("button", { name: "Files" }).click();
    await expect(filesTree.getByRole("treeitem", { name: "fresh.txt" })).toBeVisible({ timeout: 20_000 });

    // The chosen view survives a reload. The file tab opened above is still the
    // active one, so the chat composer is hidden; the sidebar is the witness
    // that the session page is back.
    await page.reload();
    await page.getByTestId("files-changes-panel").waitFor({ state: "visible", timeout: 20_000 });
    await openSidebarPanel(page);
    await expect(page.getByTestId("sidebar-files-changes-switch").getByRole("button", { name: "Files" })).toHaveAttribute(
      "aria-pressed",
      "true",
      { timeout: 15_000 },
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("on a phone, opening a file or diff from the panel closes the sidebar drawer", async ({ page, harness }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 393, height: 760 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-files-changes-phone-"));
  try {
    git(repo, "init", "-q", "-b", "main");
    write(repo, "README.md", "# Read me\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");

    await openSession(page, harness, repo);

    await page.getByTestId("session-files-drawer").click();
    // The drawer holds only the session's own things: no session list, no reviews.
    await expect(page.getByTestId("sidebar-section-sessions")).toBeHidden();
    await expect(page.getByTestId("sidebar-section-reviews")).toBeHidden();
    // The drawer holds the section, and there is no right rail or toggle.
    await expect(page.getByTestId("sidebar-section-files-changes")).toBeVisible();
    await expect(page.getByTestId("session-right-panel")).toHaveCount(0);
    await expect(page.getByTestId("session-right-panel-toggle")).toHaveCount(0);
    await openSidebarFiles(page);
    const tree = page.getByTestId("sidebar-files-changes-tree-files");
    const row = tree.getByRole("treeitem", { name: "README.md" });
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.click();
    await expect(page.locator('[data-tab-id^="file::"]')).toHaveCount(1, { timeout: 15_000 });

    const section = page.getByTestId("sidebar-section-files-changes");
    await expect.poll(async () => (await section.boundingBox())?.x ?? 0, { timeout: 10_000 }).toBeLessThan(0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a folder that is not a git repository still gets the file tree", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const folder = mkdtempSync(path.join(tmpdir(), "cockpit-it-files-changes-plain-"));
  try {
    write(folder, "notes.txt", "hello\n");

    await openSession(page, harness, folder);

    await openSidebarPanel(page);
    await expect(page.getByTestId("files-changes-panel").getByText("Not a git repository")).toBeVisible({
      timeout: 20_000,
    });

    await page.getByTestId("sidebar-files-changes-switch").getByRole("button", { name: "Files" }).click();
    await expect(page.getByTestId("sidebar-files-changes-tree-files").getByRole("treeitem", { name: "notes.txt" })).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("at 1280px the panel is a right rail, and its toggle works with only the Chat tab open", async ({ page, harness }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-rail-"));
  try {
    git(repo, "init", "-q", "-b", "main");
    write(repo, "README.md", "# Read me\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");

    await openSession(page, harness, repo);

    // Open by default, inside the rail, and not in the left sidebar.
    const rail = page.getByTestId("session-right-panel");
    await expect(rail).toBeVisible({ timeout: 20_000 });
    await expect(rail.getByTestId("files-changes-panel")).toBeVisible();
    // The panel says which directory its relative paths are under.
    await expect(rail.getByTestId("files-changes-cwd")).toHaveText(repo);
    await expect(page.getByTestId("sidebar-section-files-changes")).toHaveCount(0);
    const toggle = page.getByTestId("session-right-panel-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toHaveAttribute("aria-controls", "session-right-panel");
    await expect(page.locator("[data-tab-id]")).toHaveCount(0);

    // With only Chat open the toggle is still there: it closes and reopens the rail.
    await toggle.click();
    await expect(rail).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(rail).toBeVisible();

    // The tab bar's toggle is the only way in and out: no second close button
    // in the rail's header to mistake for another split-view control.
    await expect(rail.getByRole("button", { name: "Close files & changes" })).toHaveCount(0);

    // The main column keeps room even with the rail at its widest.
    const railWidth = (await rail.boundingBox())?.width ?? 0;
    expect(railWidth).toBeLessThanOrEqual(320);
    const composer = await page.getByTestId("message-input").boundingBox();
    expect(composer?.width ?? 0).toBeGreaterThan(400);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("between 768px and 1279px the panel stays in the left sidebar and opens diffs and files", async ({ page, harness }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1024, height: 800 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-tablet-"));
  try {
    git(repo, "init", "-q", "-b", "main");
    write(repo, "README.md", "# Read me\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    write(repo, "README.md", "# Read me\n\nchanged\n");

    await openSession(page, harness, repo);

    await expect(page.getByTestId("sidebar-section-files-changes")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("session-right-panel")).toHaveCount(0);
    await expect(page.getByTestId("session-right-panel-toggle")).toHaveCount(0);

    await openSidebarPanel(page);
    await page.getByTestId("sidebar-files-changes-tree-changes").getByRole("treeitem", { name: "README.md" }).click();
    await expect(page.locator('[data-tab-id^="diff::"]')).toHaveCount(1, { timeout: 15_000 });

    await page.getByTestId("sidebar-files-changes-switch").getByRole("button", { name: "Files" }).click();
    await page.getByTestId("sidebar-files-changes-tree-files").getByRole("treeitem", { name: "README.md" }).click();
    await expect(page.locator('[data-tab-id^="file::"]')).toHaveCount(1, { timeout: 15_000 });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the rail remembers being closed and its width, per session, across reloads", async ({ page, harness }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const repoA = mkdtempSync(path.join(tmpdir(), "cockpit-it-rail-a-"));
  const repoB = mkdtempSync(path.join(tmpdir(), "cockpit-it-rail-b-"));
  try {
    for (const repo of [repoA, repoB]) {
      git(repo, "init", "-q", "-b", "main");
      write(repo, "README.md", "# Read me\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
    }

    const sessionA = await openSession(page, harness, repoA);
    const rail = page.getByTestId("session-right-panel");
    const toggle = page.getByTestId("session-right-panel-toggle");
    await expect(rail).toBeVisible({ timeout: 20_000 });

    // Dragging the handle right narrows the rail, never below 220px; dragging
    // it left widens it, never past the cap for this viewport (320px at 1280).
    const drag = async (dx: number) => {
      const box = await page.getByTestId("session-right-panel-resize").boundingBox();
      if (!box) throw new Error("no resize handle");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx / 2, y, { steps: 5 });
      await page.mouse.move(x + dx, y, { steps: 5 });
      await page.mouse.up();
    };
    const inlineWidth = async () => Number.parseInt((await rail.evaluate((el) => (el as HTMLElement).style.width)) || "0", 10);
    expect(await inlineWidth()).toBe(300);
    await drag(400);
    await expect.poll(inlineWidth).toBe(220);
    await drag(-60);
    await expect.poll(inlineWidth).toBe(280);
    await drag(-400);
    await expect.poll(inlineWidth).toBeLessThanOrEqual(320);
    await drag(300);
    await drag(-60);
    const resized = await inlineWidth();
    expect(resized).toBeGreaterThanOrEqual(220);
    expect(resized).toBeLessThanOrEqual(320);

    await page.reload();
    await expect(rail).toBeVisible({ timeout: 20_000 });
    expect(await inlineWidth()).toBe(resized);

    // Close it, reload: it stays closed. Reopen: the same width comes back.
    await toggle.click();
    await expect(rail).toHaveCount(0);
    await page.reload();
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(rail).toHaveCount(0);
    await toggle.click();
    await expect(rail).toBeVisible();
    expect(await inlineWidth()).toBe(resized);

    // Close it again, then open a different session: it keeps its own state
    // (open, default width), and the first session is still closed on return.
    await toggle.click();
    await expect(rail).toHaveCount(0);
    await openSession(page, harness, repoB);
    await expect(rail).toBeVisible({ timeout: 20_000 });
    expect(await inlineWidth()).toBe(300);
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionA}?cwd=${encodeURIComponent(repoA)}`);
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(rail).toHaveCount(0);
  } finally {
    rmSync(repoA, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
  }
});

test("one panel is mounted, so git status is polled once, not twice", async ({ page, harness }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-poll-"));
  try {
    git(repo, "init", "-q", "-b", "main");
    write(repo, "README.md", "# Read me\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");

    await openSession(page, harness, repo);
    await expect(page.getByTestId("session-right-panel")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("files-changes-panel")).toHaveCount(1);

    // The poll is every 5s. Over 11s one poller makes two or three requests;
    // a second mounted panel would make at least four.
    let requests = 0;
    page.on("request", (req) => {
      if (req.url().includes("/api/git/status")) requests += 1;
    });
    await page.waitForTimeout(11_000);
    expect(requests).toBeGreaterThanOrEqual(1);
    expect(requests).toBeLessThanOrEqual(3);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the rail keeps the clean, empty, error and truncated states", async ({ page, harness }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const clean = mkdtempSync(path.join(tmpdir(), "cockpit-it-rail-clean-"));
  const empty = mkdtempSync(path.join(tmpdir(), "cockpit-it-rail-empty-"));
  try {
    git(clean, "init", "-q", "-b", "main");
    write(clean, "README.md", "# Read me\n");
    git(clean, "add", ".");
    git(clean, "commit", "-q", "-m", "init");

    await openSession(page, harness, clean);
    const panel = page.getByTestId("session-right-panel").getByTestId("files-changes-panel");
    await expect(panel.getByText("Working tree clean")).toBeVisible({ timeout: 20_000 });

    // A listing cut off at the server's cap says so.
    await page.route("**/api/filesystem/tree*", (route) =>
      route.fulfill({ json: { paths: ["a.txt", "b.txt"], ignored: [], truncated: true } }),
    );
    await page.getByTestId("sidebar-files-changes-switch").getByRole("button", { name: "Files" }).click();
    await expect(panel.getByText("Showing the first 2 files.")).toBeVisible({ timeout: 20_000 });

    // A listing that fails says so rather than showing an empty tree.
    await page.unroute("**/api/filesystem/tree*");
    await page.route("**/api/filesystem/tree*", (route) => route.fulfill({ status: 500, json: { error: "boom" } }));
    await page.reload();
    await expect(panel.getByText("Cannot list this folder")).toBeVisible({ timeout: 20_000 });
    await page.unroute("**/api/filesystem/tree*");

    // An empty folder is not a repository and has nothing to list.
    await openSession(page, harness, empty);
    // The panel reopens on the view the test left it on, which was Files.
    await page.getByTestId("sidebar-files-changes-switch").getByRole("button", { name: "Files" }).click();
    await expect(panel.getByText("Empty directory")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("sidebar-files-changes-switch").getByRole("button", { name: "Changes" }).click();
    await expect(panel.getByText("Not a git repository")).toBeVisible({ timeout: 20_000 });
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});
