// Phase 3 of CK-103: the CLI's task notification is the only record of a
// background agent's outcome, summary and usage. The transcript watcher reads
// it, the session manager merges it into the remembered row, and the page
// shows a terminal icon, the summary and the usage line. This drives a real
// subagent through the CLI against the mock API, then proves a finished row
// clears on both open pages after the next user message.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { textResponse, toolUseResponse } from "../mock-api/builder";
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

function makeWorkDir(harness: Harness, prefix: string): string {
  const workDir = mkdtempSync(path.join(tmpdir(), prefix));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  return workDir;
}

async function createSession(page: Page, harness: Harness, workDir: string, name: string): Promise<{ id: string; url: string }> {
  const res = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: workDir, runtime: "pty", name } });
  expect(res.ok()).toBe(true);
  const { sessionId } = (await res.json()) as { sessionId: string };
  await page.request.patch(`${harness.cockpitUrl}/api/sessions/pinned`, { data: { add: sessionId } });
  return { id: sessionId, url: `${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}` };
}

test("a real subagent completion shows a completed row with its summary and usage", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = makeWorkDir(harness, "cockpit-it-task-notification-");
  // Built before setScript resets the builder's id sequence.
  const title = textResponse('{"title":"Task notification"}');
  // Only a background agent produces a task notification: a foreground Agent
  // returns its report as the tool result, so the parent is never notified.
  const launch = toolUseResponse("Agent", {
    description: "Review the README",
    prompt: "WORKER-INSTRUCTIONS: read the README and report.",
    subagent_type: "general-purpose",
    run_in_background: true,
  });
  // The subagent runs a tool, so its notification carries a non-zero count.
  const workerTool = toolUseResponse("Bash", { command: "echo WORKER-TOOL-RESULT", description: "Print the marker" });
  const workerReport = textResponse("The README says hello. WORKER-REPORT-END");
  const parentDone = textResponse("The agent has finished.");

  try {
    const { url: sessionUrl } = await createSession(page, harness, workDir, "Notifier");
    await page.goto(sessionUrl);
    await expect(page.getByTestId("message-input")).toBeVisible();
    // Let the eager PTY spawn settle before the first send.
    await page.waitForTimeout(5000);

    // A background launch's tool result resumes the parent turn, which ends
    // on its own. The subagent then runs its tool, reports, and its completion
    // is handed to the parent as a task notification. The matches are ordered
    // most specific first: a subagent's context can carry the parent's launch
    // result, and the parent's later turns carry the subagent's prompt.
    harness.mock.setScript([
      { match: '"json_schema"', events: title },
      // Newest state first: every later parent request still carries the
      // original prompt and the launch result, so a broader match would serve
      // the launch again and the parent would never move on.
      { match: "WORKER-TOOL-RESULT", events: workerReport },
      { match: "<summary>Agent", events: parentDone },
      // The transcript records the async launch as text, not the hook's
      // {status:"async_launched"} object.
      { match: "Async agent launched", events: textResponse("Launched.") },
      { match: "KICKOFF NOTIFICATION", events: launch },
      { match: "WORKER-INSTRUCTIONS", events: workerTool },
    ]);
    await page.getByTestId("message-input").fill("KICKOFF NOTIFICATION");
    await page.getByTestId("btn-send").click();

    // The completion re-enters the parent turn, which ends on the scripted
    // reply; by then the notification is in the transcript.
    await expect(page.getByText("The agent has finished.").first()).toBeVisible({ timeout: 60_000 });

    // The row comes from the CLI's task notification, not the turn's idle
    // status: completed, with the notice's summary and usage line.
    const button = page.getByTitle(/\d+ background tasks?/);
    await expect(button).toBeVisible();
    await button.click();
    const row = page.getByTestId("background-task").filter({ hasText: "finished" }).first();
    await expect(row).toHaveAttribute("data-status", "completed", { timeout: 30_000 });
    await expect(row).toContainText('Agent "Review the README" finished');
    // The usage line carries the subagent's tool count, tokens and duration.
    // A non-zero tool count is the proof the notification supplied it rather
    // than the row falling back to the tool use's own "done" state.
    await expect(row).toContainText(/[1-9]\d* tools? · [\d.]+k? tokens · /);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("two open pages drop a real completed row after the next user message", async ({ page, context, harness }) => {
  test.setTimeout(240_000);
  const workDir = makeWorkDir(harness, "cockpit-it-task-clear-");
  // Built before setScript resets the builder's id sequence.
  const title = textResponse('{"title":"Clearer"}');
  const launch = toolUseResponse("Agent", {
    description: "Review the README",
    prompt: "CLEAR-WORKER-INSTRUCTIONS: read the README and report.",
    subagent_type: "general-purpose",
    run_in_background: true,
  });
  const workerTool = toolUseResponse("Bash", { command: "echo CLEAR-WORKER-TOOL", description: "Print the marker" });
  const workerReport = textResponse("Worker done. CLEAR-WORKER-REPORT");
  const parentDone = textResponse("The agent has finished.");
  const nextTurn = textResponse("A fresh turn.");

  try {
    const { url: sessionUrl } = await createSession(page, harness, workDir, "Clearer");
    await page.goto(sessionUrl);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    harness.mock.setScript([
      { match: '"json_schema"', events: title },
      // The next turn's request still carries the whole earlier conversation,
      // so it must match before the completion's own entries.
      { match: "NEXT USER TURN", events: nextTurn },
      { match: "CLEAR-WORKER-TOOL", events: workerReport },
      { match: "<summary>Agent", events: parentDone },
      { match: "Async agent launched", events: textResponse("Launched.") },
      { match: "KICKOFF CLEAR", events: launch },
      { match: "CLEAR-WORKER-INSTRUCTIONS", events: workerTool },
    ]);
    await page.getByTestId("message-input").fill("KICKOFF CLEAR");
    await page.getByTestId("btn-send").click();

    const completedRow = (p: Page) => p.getByTestId("background-task").filter({ hasText: 'Agent "Review the README" finished' });
    await expect(page.getByText("The agent has finished.").first()).toBeVisible({ timeout: 60_000 });
    await page.getByTitle(/\d+ background tasks?/).click();
    await expect(completedRow(page)).toHaveAttribute("data-status", "completed", { timeout: 30_000 });

    // A page opened now replays the remembered terminal row from the server.
    const second = await context.newPage();
    await second.goto(sessionUrl);
    await expect(second.getByTestId("message-input")).toBeVisible({ timeout: 30_000 });
    await second.getByTitle(/\d+ background tasks?/).click();
    await expect(completedRow(second)).toHaveAttribute("data-status", "completed", { timeout: 20_000 });

    // The user's next message opens a new turn: the server drops the finished
    // row, tells every page, and the row must not come back from the
    // transcript's Agent tool use.
    await page.keyboard.press("Escape");
    await page.getByTestId("message-input").fill("NEXT USER TURN");
    await page.getByTestId("btn-send").click();

    // The second page had the list open the whole time; it must empty live.
    await expect(second.getByTestId("background-task")).toHaveCount(0, { timeout: 30_000 });
    await page.getByTitle(/\d+ background tasks?/).click();
    await expect(page.getByTestId("background-task")).toHaveCount(0, { timeout: 20_000 });

    // A reload replays a list that no longer holds it, and derivation is scoped
    // to the current user turn, so nothing resurrects it.
    await page.keyboard.press("Escape");
    await second.reload();
    await expect(second.getByTestId("message-input")).toBeVisible({ timeout: 30_000 });
    await second.getByTitle(/\d+ background tasks?/).click();
    await expect(second.getByTestId("background-task")).toHaveCount(0);
    await second.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
