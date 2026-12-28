// What a workflow's run leaves for the person who comes to look at it: its
// session, which must not set the agent going again just by being opened, and
// its notifications, which lead to the issue the run is working on.
//
// Driven through the real CLI. A run's process is stopped as soon as its last
// turn ends, before the CLI has recorded that the turn is over, and only the
// CLI can show what that leaves in the transcript.

import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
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
const UPDATE = "mcp__cockpit-config__update_issue";
const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Run"}') };
/** Ahead of everything else in a script, so an agent told to go on is seen to. */
const WENT_ON: TurnScript = { match: CONTINUATION, events: textResponse("Going on by myself.") };

interface StoredRun {
  status: string;
  sessionId: string;
  to?: string;
}

/** The id the mock gives a tool call, which the request with its result carries. */
function callId(events: SSEScriptEvent[]): string {
  for (const e of events) {
    const block = (e.data as { content_block?: { type?: string; id?: string } }).content_block;
    if (block?.type === "tool_use" && block.id) return block.id;
  }
  throw new Error("no tool call in these events");
}

/** A project whose repo has the skill, with an agent at Refining. Paused until
 *  the mock has its script. */
async function factory(page: Page, harness: Harness, repo: string, rule: Record<string, unknown> = {}): Promise<string> {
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
    data: { issuesEnabled: true, workflowsEnabled: true, workflowsPaused: true, workflowMaxParallel: 1 },
  });
  const { project } = await (
    await page.request.post(`${api}/api/projects`, { data: { name: "Greeter", prefix: "GR", repoPath: repo } })
  ).json();
  const saved = await page.request.put(`${api}/api/projects/${project.id}/workflow`, {
    data: { statuses: { Refining: { kind: "agent", skill: "plan-issue", maxRetries: 0, next: ["Plan Review"], ...rule } } },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return project.id as string;
}

async function addIssue(page: Page, harness: Harness, projectId: string, description = "We need a greeting file."): Promise<string> {
  const created = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
    data: { projectId, title: "Add a greeting", description, status: "Refining" },
  });
  expect(created.ok(), await created.text()).toBe(true);
  return ((await created.json()) as { issue: { key: string } }).issue.key;
}

async function start(page: Page, harness: Harness): Promise<void> {
  await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { workflowsPaused: false } });
}

async function runs(page: Page, harness: Harness, key: string): Promise<StoredRun[]> {
  const res = await page.request.get(`${harness.cockpitUrl}/api/issues/${key}/workflow`);
  return ((await res.json()) as { runs?: StoredRun[] }).runs ?? [];
}

async function lastRun(page: Page, harness: Harness, key: string): Promise<StoredRun | undefined> {
  return (await runs(page, harness, key)).at(-1);
}

function toldToGoOn(harness: Harness): boolean {
  return harness.mock.getRequests().some((r) => r.body.includes(CONTINUATION));
}

/** Open a run's session as a link to it does, and have a word with it: a reply
 *  shows its CLI is up, and going on by itself would have come before that. */
async function openAndAsk(page: Page, harness: Harness, repo: string, sessionId: string): Promise<void> {
  await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(repo)}`);
  await expect(page.getByTestId("message-input")).toBeVisible();
  // The PTY needs a moment before it takes input (see hello.spec.ts).
  await page.waitForTimeout(5000);
  await page.getByTestId("message-input").fill("STILL-THERE");
  await page.getByTestId("btn-send").click();
  await expect(page.getByText("Still here.")).toBeVisible({ timeout: 60_000 });
}

test("opening the session of a run that finished does not set its agent going again", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-runsess-"));
  try {
    const key = await addIssue(page, harness, await factory(page, harness, repo));
    const move = toolUseResponse(UPDATE, { key, status: "Plan Review" });
    harness.mock.setScript([
      TITLE,
      WENT_ON,
      { match: "STILL-THERE", events: textResponse("Still here.") },
      { match: callId(move), events: textResponse("Planned.") },
      { events: move },
    ]);
    await start(page, harness);
    await expect.poll(async () => (await lastRun(page, harness, key))?.status, { timeout: 90_000 }).toBe("success");
    const run = (await lastRun(page, harness, key)) as StoredRun;
    expect(run.to).toBe("Plan Review");
    // Its record goes with the issue, so only the transcript can say it is over.
    expect((await page.request.delete(`${harness.cockpitUrl}/api/issues/${key}`)).ok()).toBe(true);

    await openAndAsk(page, harness, repo, run.sessionId);

    expect(toldToGoOn(harness), "the agent was told to go on").toBe(false);
    await expect(page.getByText("continuing the unfinished turn")).toHaveCount(0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("nor does opening the session of a run that was stopped half way", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-runstop-"));
  try {
    const key = await addIssue(page, harness, await factory(page, harness, repo));
    const marker = path.join(repo, "started.txt");
    harness.mock.setScript([
      TITLE,
      WENT_ON,
      { match: "STILL-THERE", events: textResponse("Still here.") },
      { events: toolUseResponse("Bash", { command: `echo ran >> ${JSON.stringify(marker)}; sleep 120` }) },
    ]);
    await start(page, harness);
    await expect.poll(() => existsSync(marker), { timeout: 90_000 }).toBe(true);
    const stopped = await page.request.post(`${harness.cockpitUrl}/api/issues/${key}/run`, { data: { action: "stop" } });
    expect(stopped.ok(), await stopped.text()).toBe(true);
    const run = (await lastRun(page, harness, key)) as StoredRun;
    expect(run.status).toBe("stopped");

    await openAndAsk(page, harness, repo, run.sessionId);

    expect(toldToGoOn(harness), "the agent was told to go on").toBe(false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a workflow that carries on in the same session does so as itself, though someone has it open", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-runagain-"));
  try {
    const key = await addIssue(page, harness, await factory(page, harness, repo, { continueSession: true }));
    const first = toolUseResponse(UPDATE, { key, status: "Plan Review" });
    const second = toolUseResponse(UPDATE, { key, status: "Plan Review" });
    harness.mock.setScript([
      TITLE,
      { match: callId(second), events: textResponse("Planned again.") },
      { match: `${key} has come back to`, events: second },
      { match: callId(first), events: textResponse("Planned.") },
      { events: first },
    ]);
    await start(page, harness);
    await expect.poll(async () => (await lastRun(page, harness, key))?.status, { timeout: 90_000 }).toBe("success");
    const run = (await lastRun(page, harness, key)) as StoredRun;

    // Opened, which starts a CLI for whoever is looking.
    await page.goto(`${harness.cockpitUrl}/sessions/${run.sessionId}?cwd=${encodeURIComponent(repo)}`);
    await expect(page.getByTestId("btn-claude-tui")).toBeEnabled({ timeout: 30_000 });

    const back = await page.request.put(`${harness.cockpitUrl}/api/issues/${key}`, { data: { status: "Refining" } });
    expect(back.ok(), await back.text()).toBe(true);
    await expect
      .poll(async () => (await runs(page, harness, key)).map((r) => r.status), { timeout: 60_000 })
      .toEqual(["success", "success"]);
    expect((await runs(page, harness, key))[1]).toMatchObject({ sessionId: run.sessionId, to: "Plan Review" });

    // And the move is the workflow's, not that of a session of the user's.
    const { issue } = (await (await page.request.get(`${harness.cockpitUrl}/api/issues/${key}`)).json()) as {
      issue: { activity: { field?: string; actor: { kind: string } }[] };
    };
    expect(issue.activity.filter((a) => a.field === "status").map((a) => a.actor.kind)).toEqual(["workflow", "user", "workflow"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// The CLI says it is compacting and goes on with the turn. Read as the turn
// ending, that had the run's session closed under it with the work half done.
test("a run is not ended by its CLI starting to compact", async ({ page, harness }) => {
  test.setTimeout(150_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-runcompact-"));
  try {
    const key = await addIssue(page, harness, await factory(page, harness, repo, { model: "mock:claude-opus-4-8", contextSize: "1m" }));
    const work = (n: number, inputTokens: number): TurnScript => ({
      events: toolUseResponse("Bash", { command: `sleep 3; echo ${n} >> done.txt` }, { inputTokens }),
    });
    harness.mock.setScript([
      TITLE,
      // Past the point where the CLI compacts, in too short a conversation.
      work(1, 975_000),
      work(2, 900_000),
      work(3, 900_000),
      { events: toolUseResponse(UPDATE, { key, status: "Plan Review" }, { inputTokens: 900_000 }) },
      { events: textResponse("Planned.", "end_turn", { inputTokens: 900_000 }) },
    ]);
    await start(page, harness);
    await expect.poll(async () => (await lastRun(page, harness, key))?.status, { timeout: 90_000 }).toMatch(/success|failure/);
    expect(await runs(page, harness, key)).toMatchObject([{ status: "success", to: "Plan Review" }]);
    expect(readFileSync(path.join(repo, "done.txt"), "utf-8").trim().split("\n")).toEqual(["1", "2", "3"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an approval a run waits on leads to its issue, at the request, and is answered there", async ({ page, harness }) => {
  test.setTimeout(240_000);
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-runask-"));
  const setDefaults = async (data: Record<string, unknown>) =>
    expect((await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data })).ok()).toBe(true);
  try {
    const projectId = await factory(page, harness, repo, { permission: "ask" });
    // Long enough that the Workflow card starts off the bottom of the screen.
    const wanted = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of what is wanted.`).join("\n\n");
    const key = await addIssue(page, harness, projectId, wanted);
    await setDefaults({ sessionAlerts: true, modalPagesEnabled: false });
    const copied = path.join(repo, "greeting.md");
    const copy = toolUseResponse("Bash", { command: `cp README.md ${copied}` });
    const move = toolUseResponse(UPDATE, { key, status: "Plan Review" });
    harness.mock.setScript([
      TITLE,
      { match: callId(move), events: textResponse("Planned.") },
      // Held back, so the second request finds the user on another page.
      { match: callId(copy), events: move, delayMs: 6000 },
      { events: copy },
    ]);

    await page.goto(`${harness.cockpitUrl}/inbox`);
    await start(page, harness);
    const banner = page.getByTestId("session-alert-permission");
    await expect(banner).toContainText("cp README.md", { timeout: 90_000 });
    await expect(banner).toContainText(`[${key}] plan-issue`);
    await banner.getByTestId("session-alert-review").click();

    // The issue, not the session, and at the request rather than the title.
    await expect(page).toHaveURL(`${harness.cockpitUrl}/issues/${key}?from=%2Finbox#workflow`);
    const request = page.getByTestId("issue-workflow").getByTestId("permission-prompt");
    await expect(request).toContainText("cp README.md");
    await expect(request).toBeInViewport();
    // It is not where Enter goes: a comment may be being written.
    await expect(request.getByTestId("btn-allow")).not.toBeFocused();
    expect(existsSync(copied)).toBe(false);
    await request.getByTestId("btn-allow").click();
    await expect(request).toHaveCount(0);
    await expect.poll(() => existsSync(copied), { timeout: 30_000 }).toBe(true);

    // Where issues open over the page, this one does too.
    await setDefaults({ modalPagesEnabled: true });
    await page.goto(`${harness.cockpitUrl}/jobs`);
    await expect(banner).toContainText("needs approval", { timeout: 30_000 });
    await banner.getByTestId("session-alert-review").click();
    const inModal = page.frameLocator('iframe[name="cockpit-page-modal"]').getByTestId("permission-prompt");
    await expect(inModal).toContainText(UPDATE);
    await expect(inModal).toBeInViewport();
    expect(new URL(page.url()).pathname).toBe("/jobs");
    await inModal.getByTestId("btn-allow").click();
    await expect.poll(async () => (await lastRun(page, harness, key))?.status, { timeout: 60_000 }).toBe("success");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
