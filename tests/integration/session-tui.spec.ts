// Acceptance proof for CK-103 phase 7: a Claude TUI tab shows the session's
// own PTY live and accepts input. It is the fallback for sign-in pages, MCP
// forms and dialogs cockpit has no card for.
//
// The terminal is a canvas, so its text is read the way a phone copies it:
// select mode lays the buffer over the canvas as selectable text. Typing goes
// through ghostty's input path and the terminal websocket into the real CLI.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { textResponse } from "../mock-api/builder";
import { expect, test } from "./fixtures";
import type { Harness } from "./harness";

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

async function openSession(page: Page, harness: Harness, workDir: string): Promise<string> {
  const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
    data: { cwd: workDir, runtime: "pty", model: "mock:claude-sonnet-4-6" },
  });
  expect(created.ok()).toBe(true);
  const { sessionId } = (await created.json()) as { sessionId: string };
  await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
  await expect(page.getByTestId("message-input")).toBeVisible({ timeout: 30_000 });
  return sessionId;
}

async function waitForProcess(page: Page, harness: Harness, sessionId: string): Promise<void> {
  // The button enables only once the spawn's ready promise has resolved, so
  // this is also the proof that processAlive reached the client.
  await expect(page.getByTestId("btn-claude-tui")).toBeEnabled({ timeout: 40_000 });
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`${harness.cockpitUrl}/api/sessions/${sessionId}`);
        const body = (await res.json()) as { session: { processAlive?: boolean } };
        return body.session.processAlive === true;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
}

async function openClaudeTui(page: Page): Promise<void> {
  await page.getByTestId("btn-claude-tui").click();
  await expect(page.locator("[data-tab-id]").filter({ hasText: "Claude TUI" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("terminal-viewport").locator("canvas")).toBeVisible({ timeout: 30_000 });
  // Let the replay paint and the attachment resize the CLI's TUI.
  await page.waitForTimeout(2500);
}

/** The terminal's text, via the select overlay a phone uses to copy it. */
async function readTerminalText(page: Page): Promise<string> {
  await page.setViewportSize({ width: 393, height: 800 });
  await page.waitForTimeout(500);
  // Shrinking the viewport mimics the soft keyboard opening, which reveals
  // the key bar and its select button.
  await page.setViewportSize({ width: 393, height: 400 });
  // The resize makes the CLI repaint; selecting mid-repaint reads a cleared
  // screen. Let it settle.
  await page.waitForTimeout(800);
  const select = page.getByTestId("terminal-select");
  await expect(select).toBeVisible({ timeout: 10_000 });
  await select.click();
  const text = (await page.getByTestId("terminal-select-overlay").textContent()) ?? "";
  await page.getByTestId("terminal-select-done").click();
  await page.setViewportSize({ width: 393, height: 800 });
  return text;
}

async function typeInTerminal(page: Page, text: string): Promise<void> {
  await page.setViewportSize({ width: 393, height: 800 });
  // A resize makes the CLI repaint its whole TUI. Typing into that repaint is
  // swallowed, the same reason cockpit's own sends pause before pressing Enter.
  await page.waitForTimeout(700);
  const canvas = page.getByTestId("terminal-viewport").locator("canvas");
  await canvas.click();
  await page.waitForTimeout(150);
  await page.keyboard.type(text, { delay: 15 });
  await page.waitForTimeout(400);
  await page.keyboard.press("Enter");
}

async function closeClaudeTuiTab(page: Page): Promise<void> {
  const tab = page.locator("[data-tab-id]").filter({ hasText: "Claude TUI" });
  await tab.getByRole("button").click();
  await expect(page.locator("[data-tab-id]").filter({ hasText: "Claude TUI" })).toHaveCount(0);
}

test("the Claude TUI tab shows the session's terminal, accepts input, and closing it keeps the session", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-session-tui-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    harness.mock.setScript([{ events: textResponse("Hello from the Claude TUI") }]);
    const sessionId = await openSession(page, harness, workDir);
    await waitForProcess(page, harness, sessionId);

    await openClaudeTui(page);

    // The replay is the CLI's own TUI, not a fresh shell.
    const screen = await readTerminalText(page);
    expect(screen).toMatch(/claude|shortcuts|bypass permissions/i);

    // Typing through the terminal is typing into the session's CLI: the turn
    // it starts reaches the chat over the ordinary transcript path. The chat
    // is behind the terminal tab, so it is attached before it is visible.
    await typeInTerminal(page, "Say hello from the TUI");
    await expect(page.getByText("Hello from the Claude TUI")).toBeAttached({ timeout: 45_000 });
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.getByText("Hello from the Claude TUI")).toBeVisible();

    // Closing the tab detaches it; the session must not stop. With Chat the
    // only tab left, the bar is gone and the chat is on screen.
    await closeClaudeTuiTab(page);
    harness.mock.setScript([{ events: textResponse("Chat still works") }]);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.getByTestId("message-input").fill("Still there?");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("Chat still works")).toBeVisible({ timeout: 45_000 });
    await expect
      .poll(
        async () => {
          const res = await page.request.get(`${harness.cockpitUrl}/api/sessions/${sessionId}`);
          const body = (await res.json()) as { session: { processAlive?: boolean } };
          return body.session.processAlive === true;
        },
        { timeout: 15_000 },
      )
      .toBe(true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a reload reattaches the Claude TUI tab to the same live session", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-session-tui-reload-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    harness.mock.setScript([{ events: textResponse("After the reload") }]);
    const sessionId = await openSession(page, harness, workDir);
    await waitForProcess(page, harness, sessionId);
    await openClaudeTui(page);
    expect(await readTerminalText(page)).toMatch(/claude|shortcuts|bypass permissions/i);

    await page.reload();
    // The restored active tab is the Claude TUI, so the chat (and its input)
    // is mounted but hidden; the terminal is what must come back.
    // The persisted tab restores and its terminal id still exists server-side,
    // so it reattaches without a reconnect prompt.
    await expect(page.locator("[data-tab-id]").filter({ hasText: "Claude TUI" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("terminal-viewport").locator("canvas")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2500);
    expect(await readTerminalText(page)).toMatch(/claude|shortcuts|bypass permissions/i);

    // Still live after the reload: input through the tab starts a turn.
    await typeInTerminal(page, "Are you still attached?");
    await expect(page.getByText("After the reload")).toBeAttached({ timeout: 45_000 });
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.getByText("After the reload")).toBeVisible();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a model change respawns the CLI and the Claude TUI tab follows it", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-session-tui-respawn-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    harness.mock.setScript([{ events: textResponse("Before the respawn") }]);
    const sessionId = await openSession(page, harness, workDir);
    await waitForProcess(page, harness, sessionId);
    await openClaudeTui(page);

    // Switching model on a PTY session kills the process; the next message
    // spawns a replacement, which fires the spawn subscription the tab holds.
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await page.getByTestId("btn-session-settings").click();
    await expect(page.getByRole("heading", { name: "Session settings" })).toBeVisible();
    await page.getByTestId("model-view-model").click();
    await page.getByTestId("model-search").fill("4-8");
    await page
      .getByTestId("model-list")
      .getByRole("button", { name: /claude-opus-4-8/ })
      .click();
    await expect(page.getByTestId("model-summary")).toContainText("Mock Opus 4.8");
    // Close the dialog by clicking its backdrop.
    await page.mouse.click(5, 5);

    harness.mock.setScript([{ events: textResponse("After the respawn") }]);
    await page.getByTestId("message-input").fill("Start the new process");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("After the respawn")).toBeVisible({ timeout: 45_000 });

    // The tab kept its id and moved to the new process: input still works.
    await page.locator("[data-tab-id]").filter({ hasText: "Claude TUI" }).click();
    await expect(page.getByTestId("terminal-viewport").locator("canvas")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2000);
    harness.mock.setScript([{ events: textResponse("TUI after the respawn") }]);
    await typeInTerminal(page, "Type after the respawn");
    await expect(page.getByText("TUI after the respawn")).toBeAttached({ timeout: 45_000 });
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.getByText("TUI after the respawn")).toBeVisible();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
