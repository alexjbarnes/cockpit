// Coming back to a session whose agents are still running: the Background
// Tasks list must show them running, not finished. The transcript records an
// async agent's launch as done the moment it returns its agent id, so a
// returning page has only the server's replayed task list to go on. Before
// this test, that list arrived empty or stale and every running agent read as
// finished until its next progress update flipped it back.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { textResponse, toolUseResponse } from "../mock-api/builder";
import type { SSEScriptEvent } from "../mock-api/types";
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

const PROMPT = "Read the README and report on every section.";

async function createSession(page: Page, harness: Harness, workDir: string, name: string): Promise<{ id: string; url: string }> {
  const res = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: workDir, runtime: "pty", name } });
  expect(res.ok()).toBe(true);
  const { sessionId } = (await res.json()) as { sessionId: string };
  await page.request.patch(`${harness.cockpitUrl}/api/sessions/pinned`, { data: { add: sessionId } });
  return { id: sessionId, url: `${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}` };
}

/** One assistant message launching two agents, so both are in flight at once.
 *  toolUseResponse builds a whole message, so two of them cannot be joined. */
function twoAgentLaunches(agents: { description: string; prompt: string }[]): SSEScriptEvent[] {
  const events: SSEScriptEvent[] = [];
  events.push({
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        id: `msg_multi_${Date.now()}`,
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-sonnet-4-6",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
  });
  events.push({
    event: "content_block_start",
    data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  });
  events.push({
    event: "content_block_delta",
    data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Launching both." } },
  });
  events.push({ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } });

  agents.forEach((agent, i) => {
    const index = i + 1;
    events.push({
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: `toolu_multi_${Date.now()}_${i}`, name: "Agent", input: {} },
      },
    });
    events.push({
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify({ ...agent, subagent_type: "general-purpose" }) },
      },
    });
    events.push({ event: "content_block_stop", data: { type: "content_block_stop", index } });
  });
  events.push({
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { input_tokens: 150, output_tokens: 40 },
    },
  });
  events.push({ event: "message_stop", data: { type: "message_stop" } });
  return events;
}

test("a session reopened while its agent still runs shows the agent running", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-task-replay-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  // Built before setScript resets the id sequence.
  const title = textResponse('{"title":"README review"}');
  const launch = toolUseResponse("Agent", { description: "Review the README", prompt: PROMPT, subagent_type: "general-purpose" });
  // Held open long enough to leave and come back while it works.
  const report = textResponse("The agent's report, long after the return.");
  try {
    const { url: sessionUrl } = await createSession(page, harness, workDir, "Reviewer");
    const { url: otherUrl } = await createSession(page, harness, workDir, "Other");
    await page.goto(sessionUrl);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    harness.mock.setScript([{ match: '"json_schema"', events: title }, { events: launch }, { events: report, delayMs: 45_000 }]);
    await page.getByTestId("message-input").fill("Have an agent review the README");
    await page.getByTestId("btn-send").click();

    // It is running before we leave: one background task, spinning.
    await expect(page.getByTitle("1 background task")).toBeVisible({ timeout: 30_000 });

    // Away to another session the way the sidebar does it, and back.
    await page.getByText("Other", { exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${otherUrl.split("?")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(1500);
    await page.getByText("Reviewer", { exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${sessionUrl.split("?")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    await expect(page.getByTestId("message-input")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(3000);

    // The list still counts it as running...
    await expect(page.getByTitle("1 background task")).toBeVisible({ timeout: 15_000 });
    await page.getByTitle("1 background task").click();
    const row = page.getByTestId("background-task");
    await expect(row).toHaveCount(1);
    // ...and the row is a spinner, not a tick.
    await expect(row).toHaveAttribute("data-status", "running");
    await expect(row.locator(".animate-spin")).toBeVisible();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

/** The env cockpit put on the CLI it spawned, so a hook payload can be posted
 *  the way the bridge would. The token is generated per registration and only
 *  exists in that process's environment. */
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

test("an agent launched by another agent appears with the tool it is running", async ({ page, harness }) => {
  test.setTimeout(240_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-task-nested-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  const title = textResponse('{"title":"Nested review"}');
  const parentLaunch = toolUseResponse("Agent", {
    description: "Outer review",
    prompt: "OUTER WORK: launch a helper to review the README",
    subagent_type: "general-purpose",
  });
  // The outer agent launches the inner one; the inner's first tool is held
  // running long enough for its row and current tool to be observed.
  const innerLaunch = toolUseResponse("Agent", {
    description: "Inner review",
    prompt: "INNER WORK: read the README",
    subagent_type: "general-purpose",
  });
  // A long-running command the CLI does not reject: a standalone `sleep` is
  // blocked by its own Bash guard before any hook runs.
  const innerBash = toolUseResponse("Bash", { command: "tail -f /dev/null", description: "Wait for the review" });

  try {
    const { url: sessionUrl } = await createSession(page, harness, workDir, "Reviewer");
    await page.goto(sessionUrl);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    harness.mock.setScript([
      { match: '"json_schema"', events: title },
      // Every turn that has just launched an agent ends there: the parent's
      // after the outer, and the outer's after the inner. The CLI's launch
      // text is capitalised; a lowercase match leaves both running and the
      // outer would take the inner's work for its own.
      { match: "Async agent launched", events: textResponse("Launched.") },
      // The inner's own request carries neither the launch result nor the
      // outer's prompt, so this is what makes it run a tool.
      { match: "INNER WORK", events: innerBash },
      { match: "OUTER WORK", events: innerLaunch },
      { match: "KICKOFF NESTED", events: parentLaunch },
    ]);
    await page.getByTestId("message-input").fill("KICKOFF NESTED");
    await page.getByTestId("btn-send").click();

    // The inner agent is a hook-only row: no SubagentStart is needed for it to
    // appear, and it shows the tool it is running right now.
    const button = page.getByTitle(/\d+ background tasks?/);
    await expect(button).toBeVisible({ timeout: 90_000 });
    await button.click();
    const rows = page.getByTestId("background-task");
    // The row updated by the inner agent's own tool hook is the proof: it is
    // running, it names the nested agent, and it shows the tool right now.
    // Duplicate launches are tolerated; one such row is what the phase adds.
    const bashRow = rows.filter({ hasText: "Bash" }).first();
    await expect(bashRow).toBeVisible({ timeout: 60_000 });
    await expect(bashRow).toHaveAttribute("data-status", "running");
    await expect(bashRow).toContainText(/Inner review|INNER WORK/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a launch the CLI reported but never started becomes a failed row", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-task-never-started-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    const { id: sessionId, url: sessionUrl } = await createSession(page, harness, workDir, "Ghost");
    await page.goto(sessionUrl);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    // This failure cannot be produced deterministically by the CLI itself: its
    // async launches normally start. Post the one hook that reports such a
    // launch through the same bridge endpoint the CLI uses, then let the real
    // runtime and page produce the row.
    const hookEnv = await waitForCliHookEnv(page, sessionId);
    const res = await page.request.post(`${hookEnv.url}/hook/PostToolUse`, {
      headers: { "X-Cockpit-Session": sessionId, "X-Cockpit-Token": hookEnv.token },
      data: {
        hook_event_name: "PostToolUse",
        tool_name: "Agent",
        tool_input: { description: "Ghost review", prompt: "GHOST WORK", subagent_type: "general-purpose" },
        tool_use_id: "toolu_ghost",
        tool_response: {
          status: "async_launched",
          agentId: "ghost-agent-1",
          description: "Ghost review",
          prompt: "GHOST WORK",
        },
      },
    });
    expect(res.ok()).toBe(true);

    // Nothing else ever mentions the id, so after the 30s window the row must
    // read failed rather than spin.
    await page.getByTitle("0 background tasks").click();
    const row = page.getByTestId("background-task");
    await expect(row).toHaveAttribute("data-status", "failed", { timeout: 45_000 });
    await expect(row).toContainText("Ghost review");
    await expect(row).toContainText("The CLI reported this agent's launch but it never started.");
    await expect(row.locator(".animate-spin")).toHaveCount(0);

    // A later Stop carries an empty background_tasks sync. It is authoritative
    // for what is running and says nothing about an outcome: the failed row
    // must survive it rather than vanish or spin again.
    const stopped = await page.request.post(`${hookEnv.url}/hook/Stop`, {
      headers: { "X-Cockpit-Session": sessionId, "X-Cockpit-Token": hookEnv.token },
      data: { hook_event_name: "Stop", last_assistant_message: "", background_tasks: [] },
    });
    expect(stopped.ok()).toBe(true);
    await page.waitForTimeout(1000);
    await expect(row).toHaveAttribute("data-status", "failed");
    await expect(row).toContainText("The CLI reported this agent's launch but it never started.");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("two agents still running on return are both shown running", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-task-replay-2-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  const title = textResponse('{"title":"Two agents"}');
  const launches = twoAgentLaunches([
    { description: "Review the README", prompt: "SUBTASK ONE: read the README and report." },
    { description: "Review the styles", prompt: "SUBTASK TWO: read the CSS and report." },
  ]);
  // Each agent's own request is held open, so both are plainly still working
  // when the page comes back.
  const holdOne = textResponse("One's report.");
  const holdTwo = textResponse("Two's report.");

  try {
    const { url: sessionUrl } = await createSession(page, harness, workDir, "Reviewer");
    const { url: otherUrl } = await createSession(page, harness, workDir, "Other");
    await page.goto(sessionUrl);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    harness.mock.setScript([
      { match: '"json_schema"', events: title },
      // The parent's follow-up after the launch carries the launch output; it
      // must end the turn, or the launch entry is served again forever.
      { match: "async agent launched", events: textResponse("Both launched.") },
      // The agents' own requests first: a subagent's context can include the
      // parent's conversation, so a launch entry ahead of these would launch
      // two more agents from every subagent.
      { match: "SUBTASK ONE", events: holdOne, delayMs: 120_000 },
      { match: "SUBTASK TWO", events: holdTwo, delayMs: 120_000 },
      { match: "KICKOFF BOTH", events: launches },
    ]);
    await page.getByTestId("message-input").fill("KICKOFF BOTH");
    await page.getByTestId("btn-send").click();

    await expect(page.getByTitle("2 background tasks")).toBeVisible({ timeout: 30_000 });

    await page.getByText("Other", { exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${otherUrl.split("?")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    await page.waitForTimeout(1500);
    await page.getByText("Reviewer", { exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${sessionUrl.split("?")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    await expect(page.getByTestId("message-input")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(3000);

    await expect(page.getByTitle("2 background tasks")).toBeVisible({ timeout: 15_000 });
    await page.getByTitle("2 background tasks").click();
    const rows = page.getByTestId("background-task");
    await expect(rows).toHaveCount(2);
    for (const row of await rows.all()) await expect(row).toHaveAttribute("data-status", "running");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
