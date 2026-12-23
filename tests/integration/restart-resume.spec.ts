// A real cockpit crash and restart in the middle of a turn. Both config dirs
// stay, the mock API stays, and the CLI is killed with the server.
//
// What only this can show: the restored session is spawned with --resume and
// the continuation prompt, the CLI writes the synthetic result for the tool
// call the crash cut off (so it is not run a second time), and a workflow's
// run is carried on as the same run rather than closed and started over.

import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "@playwright/test";
import { textResponse, toolUseResponse } from "../mock-api/builder";
import type { SSEScriptEvent, TurnScript } from "../mock-api/types";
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

const CONTINUATION = "Continue from where you left off.";
const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Resume"}') };

/** The id the mock gives a tool call, which every later request of the
 *  conversation carries in its tool result. */
function callId(events: SSEScriptEvent[]): string {
  for (const e of events) {
    const block = (e.data as { content_block?: { type?: string; id?: string } }).content_block;
    if (block?.type === "tool_use" && block.id) return block.id;
  }
  throw new Error("no tool call in these events");
}

interface StoredRun {
  id: string;
  status: string;
  sessionId: string;
  startedAt: number;
  restartCount?: number;
  error?: string;
}

interface StoredIssue {
  key: string;
  status: string;
  attention?: { reason: string };
}

/** The CLI writes its transcript into the project folder for its cwd. */
function transcriptPath(harness: Harness, cwd: string, sessionId: string): string {
  return path.join(harness.claudeDir, "projects", cwd.replace(/[/.]/g, "-"), `${sessionId}.jsonl`);
}

function transcriptEntries(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  const out: Record<string, unknown>[] = [];
  for (const line of readFileSync(file, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // the CLI may be mid-append
    }
  }
  return out;
}

/** Tool results recorded for a call, which is where the synthetic result for
 *  an interrupted call lands. */
function toolResults(file: string, toolUseId: string): unknown[] {
  const found: unknown[] = [];
  for (const entry of transcriptEntries(file)) {
    const message = entry.message as { content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content as { type?: string; tool_use_id?: string }[]) {
      if (block.type === "tool_result" && block.tool_use_id === toolUseId) found.push(block);
    }
  }
  return found;
}

function requestBodies(harness: Harness): string[] {
  return harness.mock
    .getRequests()
    .filter((r) => r.url.split("?")[0] === "/v1/messages")
    .map((r) => r.body);
}

/** The old origin's cookie does not follow a new port. */
async function reauth(context: BrowserContext, harness: Harness): Promise<void> {
  await context.addCookies([
    { name: "cockpit_session", value: harness.cockpitToken, url: harness.cockpitUrl, httpOnly: true, sameSite: "Strict" },
  ]);
}

async function readRuns(page: Page, harness: Harness, key: string): Promise<StoredRun[]> {
  return (await (await page.request.get(`${harness.cockpitUrl}/api/issues/${key}/workflow`)).json()).runs as StoredRun[];
}

async function readIssue(page: Page, harness: Harness, key: string): Promise<StoredIssue> {
  return (await (await page.request.get(`${harness.cockpitUrl}/api/issues/${key}`)).json()).issue as StoredIssue;
}

test("a session cut off mid-tool resumes its turn with the continuation prompt and never re-runs the tool", async ({
  page,
  context,
  harness,
}) => {
  test.setTimeout(240_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-resume-"));
  try {
    harness.trustWorkDir(repo);
    const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: repo, runtime: "pty", name: "Resume", bypassPermissions: true },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { sessionId } = (await created.json()) as { sessionId: string };

    const marker = path.join(repo, "cut-off-ran.txt");
    const tool = toolUseResponse("Bash", { command: `echo ran >> ${JSON.stringify(marker)}; sleep 120` });
    const toolUseId = callId(tool);
    harness.mock.setScript([
      TITLE,
      // Listed before the original prompt: the resumed request still holds
      // that prompt in its history, and the first match would otherwise feed
      // the tool call again.
      { match: CONTINUATION, events: textResponse("Carried on.") },
      { match: "START-MID-TURN", events: tool },
      { events: textResponse("Nothing to do.") },
    ]);

    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repo)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    // The PTY needs a moment before it takes input (see hello.spec.ts).
    await page.waitForTimeout(5000);
    await page.getByTestId("message-input").fill("START-MID-TURN");
    await page.getByTestId("btn-send").click();

    // The turn is genuinely under way: the tool ran, and the CLI is still in
    // its sleep when the server goes.
    const ran = () => (existsSync(marker) ? readFileSync(marker, "utf-8").trim().split("\n").filter(Boolean) : []);
    await expect.poll(() => ran().length, { timeout: 60_000 }).toBe(1);
    const file = transcriptPath(harness, repo, sessionId);
    await expect
      .poll(() => transcriptEntries(file).some((e) => e.type === "assistant" && JSON.stringify(e).includes(toolUseId)), {
        timeout: 20_000,
      })
      .toBe(true);

    const before = requestBodies(harness).length;
    await harness.restart();
    await reauth(context, harness);

    // Opening the session spawns the restored CLI. The continuation prompt is
    // what it is sent, and it is the only resume signal.
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repo)}`);
    await expect
      .poll(
        () =>
          requestBodies(harness)
            .slice(before)
            .some((body) => body.includes(CONTINUATION)),
        { timeout: 90_000 },
      )
      .toBe(true);

    // The CLI wrote the synthetic result for the orphaned call itself.
    await expect.poll(() => toolResults(file, toolUseId).length, { timeout: 90_000 }).toBe(1);
    // And the call was not run again: one line, not two.
    await page.waitForTimeout(3000);
    expect(ran()).toHaveLength(1);

    // The resumed turn's answer reached the chat.
    await expect(page.getByText("Carried on.")).toBeVisible({ timeout: 30_000 });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a workflow run cut off mid-turn is carried on as the same run, not failed and restarted", async ({ page, context, harness }) => {
  test.setTimeout(300_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-resume-wf-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(path.join(repo, ".claude", "skills", "plan-issue"), { recursive: true });
    writeFileSync(
      path.join(repo, ".claude", "skills", "plan-issue", "SKILL.md"),
      "---\nname: plan-issue\ndescription: Write the plan for an issue.\n---\n\nWrite the plan.\n",
    );
    writeFileSync(path.join(repo, "README.md"), "# greeter\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.email=it@example.com", "-c", "user.name=it", "commit", "-q", "-m", "init"], { cwd: repo });
    harness.trustWorkDir(repo);

    const api = harness.cockpitUrl;
    await page.request.patch(`${api}/api/defaults`, {
      data: { issuesEnabled: true, workflowsEnabled: true, workflowsPaused: true, workflowMaxParallel: 2 },
    });
    const { project } = await (
      await page.request.post(`${api}/api/projects`, { data: { name: "Greeter", prefix: "GR", repoPath: repo } })
    ).json();
    const saved = await page.request.put(`${api}/api/projects/${project.id}/workflow`, {
      data: {
        maxParallel: 2,
        statuses: { Refining: { kind: "agent", skill: "plan-issue", maxRetries: 0, next: ["Plan Review"] } },
      },
    });
    expect(saved.ok(), await saved.text()).toBe(true);

    const created = await page.request.post(`${api}/api/issues`, {
      data: { projectId: project.id, title: "Add a greeting", description: "We need a greeting file." },
    });
    const { issue } = (await created.json()) as { issue: { key: string } };
    const key = issue.key;

    const marker = path.join(repo, "workflow-cut-off.txt");
    const tool = toolUseResponse("Bash", { command: `echo ran >> ${JSON.stringify(marker)}; sleep 120` });
    const toolUseId = callId(tool);
    harness.mock.setScript([
      TITLE,
      // Ahead of the run prompt, which is still in the resumed request's history.
      { match: CONTINUATION, events: textResponse("Continuing."), delayMs: 20_000 },
      { match: `workflow on issue ${key},`, events: tool },
      { events: textResponse("Nothing to do.") },
    ]);

    await page.request.patch(`${api}/api/defaults`, { data: { workflowsPaused: false } });
    await page.request.put(`${api}/api/issues/${key}`, { data: { status: "Refining" } });
    await expect.poll(async () => (await readRuns(page, harness, key)).length, { timeout: 30_000 }).toBe(1);
    const [runBefore] = await readRuns(page, harness, key);
    const ran = () => existsSync(marker);
    await expect.poll(ran, { timeout: 90_000 }).toBe(true);

    const before = requestBodies(harness).length;
    await harness.restart();
    await reauth(context, harness);

    // No page is opened: the engine reattaches at boot from the stored run.
    await expect
      .poll(
        () =>
          requestBodies(harness)
            .slice(before)
            .some((body) => body.includes(CONTINUATION)),
        { timeout: 90_000 },
      )
      .toBe(true);

    // The same record, still running, counted once, at its original start.
    const runs = await readRuns(page, harness, key);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: runBefore.id,
      status: "running",
      startedAt: runBefore.startedAt,
      restartCount: 1,
    });
    expect(runs[0].error).toBeUndefined();
    const held = await readIssue(page, harness, key);
    expect(held.status).toBe("Refining");
    expect(held.attention).toBeUndefined();

    // The resumed CLI repaired the cut-off call without running it again.
    const file = transcriptPath(harness, repo, runBefore.sessionId);
    await expect.poll(() => toolResults(file, toolUseId).length, { timeout: 90_000 }).toBe(1);
    await page.waitForTimeout(3000);
    expect(readFileSync(marker, "utf-8").trim().split("\n").filter(Boolean)).toHaveLength(1);
    // Still the one run: the continuation turn is held open by the mock.
    expect(await readRuns(page, harness, key)).toHaveLength(1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
