// Phase 5 of CK-103: a subagent whose API request fails is a failed row, not a
// session error. The child's StopFailure names the agent; only that agent ends,
// it stops counting as running, and the parent carries on and settles.
//
// This drives the real CLI against the mock API: the parent launches a
// background agent, the agent's own request answers 500, and the CLI reports
// both the failure hook and the failed task notification. The mock sends
// x-should-retry: false with the 500, so the CLI surfaces the error instead of
// retrying it for minutes (every 5xx is otherwise retried up to ten times).

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { errorResponse, textResponse, toolUseResponse } from "../mock-api/builder";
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

// The general-purpose agent's system prompt opens with this and the parent's
// requests never carry it, so the agent's own request can be answered apart.
const AGENT_SYSTEM = "You are an agent for Claude Code";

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

/** The live count the sidebar's background-agent dot is fed from. */
async function liveAgentCount(page: Page, harness: Harness, sessionId: string): Promise<number | undefined> {
  const res = await page.request.get(`${harness.cockpitUrl}/api/sessions`);
  const body = (await res.json()) as { groups?: Array<{ sessions?: Array<{ id: string; agentCount?: number; status?: string }> }> };
  for (const group of body.groups ?? []) {
    for (const session of group.sessions ?? []) {
      if (session.id === sessionId) return session.agentCount;
    }
  }
  return undefined;
}

async function liveStatus(page: Page, harness: Harness, sessionId: string): Promise<string | undefined> {
  const res = await page.request.get(`${harness.cockpitUrl}/api/sessions`);
  const body = (await res.json()) as { groups?: Array<{ sessions?: Array<{ id: string; status?: string }> }> };
  for (const group of body.groups ?? []) {
    for (const session of group.sessions ?? []) {
      if (session.id === sessionId) return session.status;
    }
  }
  return undefined;
}

/** Cockpit's diagnostic entries for one session, in the order written. */
function diagEntries(harness: Harness, sessionId: string): Array<Record<string, unknown>> {
  const file = path.join(harness.configDir, "debug.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((e): e is Record<string, unknown> => e !== null && e.dir === "diag" && e.sessionId === sessionId);
}

test("a subagent whose request fails shows a failed row, clears the count and the session settles", async ({ page, harness }) => {
  test.setTimeout(240_000);
  const workDir = makeWorkDir(harness, "cockpit-it-subagent-failure-");

  // Built before setScript resets the builder's id sequence.
  const title = textResponse('{"title":"Failing worker"}');
  const launch = toolUseResponse("Agent", {
    description: "Failing worker",
    prompt: "FAIL-WORKER-INSTRUCTIONS: do the work and report.",
    subagent_type: "general-purpose",
    run_in_background: true,
  });
  // A 500 is retryable by default; the header makes the CLI surface it at once.
  const childError = errorResponse(500, "subagent exploded", { "x-should-retry": "false" });
  const parentLaunched = textResponse("Launched the failing worker.");
  const parentDone = textResponse("The agent failed; carrying on.");
  const worker = "Failing worker";

  try {
    const { id: sessionId, url: sessionUrl } = await createSession(page, harness, workDir, worker);
    await page.goto(sessionUrl);
    await expect(page.getByTestId("message-input")).toBeVisible();
    // Let the eager PTY spawn settle before the first send.
    await page.waitForTimeout(5000);

    harness.mock.setScript([
      { match: '"json_schema"', events: title },
      // The failure re-enters the parent as a task notification; its own
      // request is the only one carrying the failed status.
      { match: "<status>failed</status>", events: parentDone },
      { match: AGENT_SYSTEM, events: childError },
      // The parent's request after the launch still carries the launch result.
      { match: "Async agent launched", events: parentLaunched },
      { match: "KICKOFF FAILURE", events: launch },
    ]);
    await page.getByTestId("message-input").fill("KICKOFF FAILURE");
    await page.getByTestId("btn-send").click();

    // The parent turn resumed on the notification and ended on the scripted
    // reply: the child's failure did not take the session's error path, and
    // the turn settled.
    await expect(page.getByText("The agent failed; carrying on.").first()).toBeVisible({ timeout: 90_000 });

    // The child's row is terminal, carries the outcome and no longer spins.
    await page.getByTitle(/\d+ background tasks?/).click();
    const row = page.getByTestId("background-task").filter({ hasText: worker }).first();
    await expect(row).toHaveAttribute("data-status", "failed", { timeout: 30_000 });
    await expect(row).toContainText("Failed");
    // The provider's own sentence, from the hook's last assistant message.
    await expect(row).toContainText("subagent exploded");
    await expect(row.locator(".animate-spin")).toHaveCount(0);

    // The agent stops counting as running: the server's live count (what the
    // sidebar dot is fed from) is back to zero, and the dot is gone.
    await expect.poll(() => liveAgentCount(page, harness, sessionId), { timeout: 30_000 }).toBe(0);
    await expect(page.getByTestId("status-agents")).toHaveCount(0, { timeout: 30_000 });

    // The session settles idle and can take another message, and the failure
    // did not raise a session-level API error. The screen-scrape debounce is
    // 10s, so wait past it: a child's error text on the parent screen must not
    // surface a late "API error, retrying..." for the whole session.
    await expect.poll(() => liveStatus(page, harness, sessionId), { timeout: 30_000 }).toBe("idle");
    await expect(page.getByTestId("message-input")).toBeEnabled();
    await page.waitForTimeout(11_000);
    await expect(page.getByText("API error, retrying...")).toHaveCount(0);

    // The proof this was the child's hook and not only the transcript's
    // notification: the runtime logged the agent-named StopFailure, and the
    // session-level StopFailure path never ran.
    await expect.poll(() => diagEntries(harness, sessionId).filter((e) => e.label === "pty:subagent-failed").length).toBeGreaterThan(0);
    expect(diagEntries(harness, sessionId).filter((e) => e.label === "hook:StopFailure")).toHaveLength(0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
