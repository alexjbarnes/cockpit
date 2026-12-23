// Phase 4 of CK-103: a question raised by a subagent names that subagent.
//
// The child asks its own question (not the parent: question-background-agent
// keeps that case). The card, the cross-session banner and the Background
// Tasks row must all say which agent is waiting, and the row must go back to
// running once the user answers. The session is driven over a bare websocket
// so no page is looking at it, which is what lets the banner appear.
//
// CLI 2.1.326 withholds AskUserQuestion from subagents (its agent tool filter
// drops it), so a child that is scripted to call it is answered without a
// PermissionRequest and the call never reaches cockpit. The question here is
// therefore posted through the same hook bridge the CLI's own PermissionRequest
// bridge uses, naming the real child that this session launched: the payload
// is the CLI's shape (base hook input plus tool_name/tool_input), and every
// cockpit layer below the bridge is the production path.

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

// The general-purpose agent's system prompt opens with this and the parent's
// requests never carry it, so the agent's own request can be answered apart.
const AGENT_SYSTEM = "You are an agent for Claude Code";
const AGENT_DESCRIPTION = "Run the probe";
const QUESTION = "Which way should we go?";
const ANSWER = "Second way";

/** Send to a session over a bare websocket, which registers no viewer: the
 *  banner is for a session nobody is looking at. */
async function driveSession(page: Page, harness: Harness, sessionId: string, text: string): Promise<void> {
  const tokenRes = await page.request.get(`${harness.cockpitUrl}/api/auth/ws-token`);
  const { token } = (await tokenRes.json()) as { token: string };
  const wsUrl = `${harness.cockpitUrl.replace(/^http/, "ws")}/ws?token=${token}`;
  await page.evaluate(
    ({ wsUrl, sessionId, text }) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        ws.onerror = () => reject(new Error("websocket failed"));
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "session:connect", sessionId }));
          // The connect has to spawn the CLI before a message can go anywhere.
          setTimeout(() => {
            ws.send(JSON.stringify({ type: "message:send", sessionId, text }));
            setTimeout(() => {
              ws.close();
              resolve();
            }, 1500);
          }, 5000);
        };
      }),
    { wsUrl, sessionId, text },
  );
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

/** The agent id of the child this session launched. */
function childAgentId(harness: Harness, sessionId: string): string | undefined {
  return diagEntries(harness, sessionId)
    .filter((e) => e.label === "pty:subagent-start")
    .map((e) => e.agentId)
    .filter((id): id is string => typeof id === "string")
    .at(-1);
}

/** The env cockpit put on the CLI it spawned, so the hook bridge accepts a
 *  payload. The token is generated per registration and exists only in that
 *  process's environment. */
function cliHookEnv(sessionId: string): { url: string; token: string } | null {
  let processes: string;
  try {
    processes = execSync("ps -axww -o pid=,command=", { encoding: "utf8" });
  } catch {
    return null;
  }
  for (const line of processes.split("\n")) {
    if (!line.includes(`/hook-settings/${sessionId}.json`)) continue;
    const pid = line.trim().split(/\s+/)[0];
    try {
      const envLine = execSync(`ps eww -p ${pid} -o command=`, { encoding: "utf8" });
      const url = envLine.match(/COCKPIT_HOOK_URL=(\S+)/)?.[1];
      const token = envLine.match(/COCKPIT_HOOK_TOKEN=(\S+)/)?.[1];
      if (url && token) return { url, token };
    } catch {
      // process exited between the list and the env read
    }
  }
  return null;
}

async function waitForCliHookEnv(page: Page, sessionId: string): Promise<{ url: string; token: string }> {
  for (let i = 0; i < 60; i++) {
    const env = cliHookEnv(sessionId);
    if (env) return env;
    await page.waitForTimeout(500);
  }
  throw new Error(`no claude process for session ${sessionId} exposed its hook env`);
}

test("a subagent's own question names it on the card and the banner", async ({ page, harness }) => {
  test.setTimeout(240_000);
  const defaults = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { sessionAlerts: true } });
  expect(defaults.ok()).toBe(true);

  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-subq-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  // Built before setScript, which resets the builder's id sequence.
  const title = textResponse('{"title":"Probe"}');
  const launch = toolUseResponse("Agent", {
    description: AGENT_DESCRIPTION,
    prompt: "Run the probe and report back.",
    subagent_type: "general-purpose",
    run_in_background: true,
  });
  // The child stays on a command that never returns, so it is still working
  // when its question arrives and after the answer.
  const childCommand = toolUseResponse("Bash", { command: "tail -f /dev/null", description: "Wait for the probe" });
  const parentDone = textResponse("Launched the probe.");
  const questionInput = {
    questions: [
      {
        question: QUESTION,
        header: "Way",
        multiSelect: false,
        options: [
          { label: "First way", description: "The other one" },
          { label: ANSWER, description: "The one the user picks" },
        ],
      },
    ],
  };

  try {
    // The page the user is looking at; it must stay theirs throughout.
    const watching = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty" },
    });
    const { sessionId: watchingId } = (await watching.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${watchingId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    // The one whose child asks, driven over the socket so the page never
    // opens it and the banner is allowed to raise.
    const asking = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty" },
    });
    const { sessionId: askingId } = (await asking.json()) as { sessionId: string };

    harness.mock.setScript([
      { match: '"json_schema"', events: title },
      // The child's own request: it runs a command that never returns, so it
      // is a live agent with a real description when its question arrives.
      { match: AGENT_SYSTEM, events: childCommand },
      // Non-matching turns, in order: the parent's launch, then its follow-up.
      { events: launch },
      { events: parentDone },
    ]);
    await driveSession(page, harness, askingId, "Run the probe in the background, then let it ask me which way to go.");

    await expect.poll(() => childAgentId(harness, askingId), { timeout: 90_000 }).toBeTruthy();
    const agentId = childAgentId(harness, askingId) as string;
    // The child's own Bash call raised a real PermissionRequest, and the CLI's
    // own payload named the agent on it (not cockpit's tool-call tie). The
    // question below uses the same payload fields.
    await expect
      .poll(() => diagEntries(harness, askingId).some((e) => e.label === "pty:permission-request" && e.payloadAgentId === agentId), {
        timeout: 60_000,
      })
      .toBe(true);
    const hook = await waitForCliHookEnv(page, askingId);

    // The CLI's PermissionRequest payload for a child call: the base hook input
    // names the agent, and the tool is the question it is asking.
    const pendingDecision = page.request.post(`${hook.url}/hook/PermissionRequest`, {
      headers: { "x-cockpit-session": askingId, "x-cockpit-token": hook.token },
      // Held until the card is answered, so it must outlast the assertions
      // (each of which has its own 30s ceiling).
      timeout: 200_000,
      data: {
        session_id: askingId,
        cwd: workDir,
        hook_event_name: "PermissionRequest",
        tool_name: "AskUserQuestion",
        tool_input: questionInput,
        agent_id: agentId,
        agent_type: "general-purpose",
        permission_suggestions: [],
      },
    });

    // The banner is for a session nobody is looking at, so it names the child.
    const banner = page.getByTestId("session-alert-question");
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner.getByTestId("session-alert-subagent")).toHaveText(`Subagent: ${AGENT_DESCRIPTION}`);
    await expect(banner).toContainText(QUESTION);
    // Clear this banner (the parent's turn also raised a finished one) so it
    // cannot sit over the card being answered.
    await banner.getByTestId("session-alert-dismiss").click();
    await expect(banner).toBeHidden();

    // Open the asking session: the replayed pending question's card names the
    // same child.
    await page.goto(`${harness.cockpitUrl}/sessions/${askingId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    const card = page.getByTestId("question-prompt").getByTestId("subagent-label");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card).toHaveText(`Subagent: ${AGENT_DESCRIPTION}`);
    await expect(page.getByText(QUESTION).first()).toBeVisible();

    // Its task row is blocked on the question while the request is up.
    const tasksButton = page.getByTitle(/\d+ background tasks?/);
    await tasksButton.click();
    const childRow = page.getByTestId("background-task").filter({ hasText: AGENT_DESCRIPTION }).first();
    await expect(childRow).toBeVisible({ timeout: 30_000 });
    await expect(childRow).toHaveAttribute("data-status", "blocked");
    await page.keyboard.press("Escape");
    await expect(page.getByText("Background Tasks")).toBeHidden();

    // The user's answer goes through, and the row is running again.
    await page
      .getByRole("button", { name: new RegExp(ANSWER) })
      .first()
      .click();
    await page.getByRole("button", { name: /^Submit$/ }).click();
    // The bridge's held request is released with the decision.
    const decision = await pendingDecision;
    expect(decision.ok()).toBe(true);

    await tasksButton.click();
    const runningRow = page.getByTestId("background-task").filter({ hasText: AGENT_DESCRIPTION }).first();
    await expect(runningRow).toBeVisible({ timeout: 30_000 });
    await expect(runningRow).toHaveAttribute("data-status", "running", { timeout: 30_000 });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

// A real child's own tool call raises a real PermissionRequest, and the card
// names the child. Manual mode is what makes the CLI ask: under the harness's
// bypass default cockpit answers the request itself and no card is drawn.
test("a subagent's own permission request names it on the card", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const manual = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { permissionMode: "manual" } });
  expect(manual.ok()).toBe(true);

  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-subperm-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  // Built before setScript, which resets the builder's id sequence.
  const title = textResponse('{"title":"Probe"}');
  const launch = toolUseResponse("Agent", {
    description: AGENT_DESCRIPTION,
    prompt: "Run the probe and report back.",
    subagent_type: "general-purpose",
    run_in_background: true,
  });
  const command = "rm -rf build";
  const childBash = toolUseResponse("Bash", { command, description: "Clear the build" });
  // Held after the decision so the child stays running once its card goes.
  const childHeld = textResponse("The build is clear.");
  const parentDone = textResponse("Launched the probe.");

  try {
    const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty" },
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    harness.mock.setScript([
      { match: '"json_schema"', events: title },
      // The child's follow-up carries the command; hold it open.
      { match: command, events: childHeld, delayMs: 45_000 },
      { match: AGENT_SYSTEM, events: childBash },
      // Non-matching turns: the parent's launch, then its follow-up.
      { events: launch },
      { events: parentDone },
    ]);
    await page.getByTestId("message-input").fill("Run the probe in the background.");
    await page.getByTestId("btn-send").click();

    const cards = page.getByTestId("permission-prompt");
    await expect(cards.first()).toBeVisible({ timeout: 60_000 });
    // Manual mode asks for the parent's Agent launch too; that card is the
    // parent's own and names nobody, so it is allowed to let the child run.
    if ((await cards.first().getByTestId("subagent-label").count()) === 0) {
      await cards.first().getByTestId("btn-allow").click();
    }
    const childCard = cards.filter({ has: page.getByTestId("subagent-label") });
    await expect(childCard.first()).toBeVisible({ timeout: 60_000 });
    await expect(childCard.first().getByTestId("subagent-label")).toHaveText(`Subagent: ${AGENT_DESCRIPTION}`);
    await expect(childCard.first().getByTestId("permission-input")).toContainText(command);
    await childCard.first().getByTestId("btn-deny").click();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
