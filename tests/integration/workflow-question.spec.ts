// A person talking to a workflow agent while it works, with a real CLI session
// and the mock API: a message sent mid-turn reaches the model and is kept as a
// comment; a paused engine says so; and a choice that sends an issue back asks
// what needs changing first.

import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { textResponse, toolUseResponse } from "../mock-api/builder";
import type { TurnScript } from "../mock-api/types";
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

const UPDATE = "mcp__cockpit-config__update_issue";
const GET_ISSUE = "mcp__cockpit-config__get_issue";

const RULES = {
  Refining: { kind: "agent", skill: "plan-issue", maxRetries: 0, next: ["Plan Review"] },
  "Plan Review": {
    kind: "human",
    review: "plan",
    next: [
      { status: "Implementation Ready", label: "Approve", role: "approve" },
      { status: "Refining", label: "Send back", role: "sendBack" },
    ],
  },
};

/** A human status with no plan review, after the agent's, for the send-back note. */
const RULES_WITH_REVIEW = {
  Refining: { kind: "agent", skill: "plan-issue", maxRetries: 0, next: ["Code Review"] },
  "Code Review": {
    kind: "human",
    next: [
      { status: "Done", label: "Accept" },
      { status: "Refining", label: "Send back" },
    ],
  },
};

function callId(events: ReturnType<typeof toolUseResponse>): string {
  for (const e of events) {
    const block = (e.data as { content_block?: { type?: string; id?: string } }).content_block;
    if (block?.type === "tool_use" && block.id) return block.id;
  }
  throw new Error("no tool call in these events");
}

const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Run"}') };

async function factory(page: Page, harness: Harness, repo: string, rules: unknown = RULES, settings: Record<string, unknown> = {}) {
  execFileSync("git", ["init", "-q"], { cwd: repo });
  mkdirSync(path.join(repo, ".claude", "skills", "plan-issue"), { recursive: true });
  writeFileSync(
    path.join(repo, ".claude", "skills", "plan-issue", "SKILL.md"),
    "---\nname: plan-issue\ndescription: Write the plan for an issue.\n---\n\nWrite the plan for the issue you are given.\n",
  );
  writeFileSync(path.join(repo, "README.md"), "# greeter\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=it@example.com", "-c", "user.name=it", "commit", "-q", "-m", "init"], { cwd: repo });
  harness.trustWorkDir(repo);
  const api = harness.cockpitUrl;
  await page.request.patch(`${api}/api/defaults`, {
    data: { issuesEnabled: true, workflowsEnabled: true, workflowsPaused: false, workflowMaxParallel: 3, ...settings },
  });
  const { project } = await (
    await page.request.post(`${api}/api/projects`, { data: { name: "Greeter", prefix: "GR", repoPath: repo } })
  ).json();
  const saved = await page.request.put(`${api}/api/projects/${project.id}/workflow`, { data: { maxParallel: 5, statuses: rules } });
  expect(saved.ok(), await saved.text()).toBe(true);
  return project.id as string;
}

async function addIssue(page: Page, harness: Harness, projectId: string, title: string, status = "Refining"): Promise<string> {
  const { issue } = await (
    await page.request.post(`${harness.cockpitUrl}/api/issues`, { data: { projectId, title, description: "We need a greeting file." } })
  ).json();
  const moved = await page.request.put(`${harness.cockpitUrl}/api/issues/${issue.key}`, { data: { status } });
  expect(moved.ok()).toBe(true);
  return issue.key as string;
}

async function readIssue(page: Page, harness: Harness, key: string) {
  return (await (await page.request.get(`${harness.cockpitUrl}/api/issues/${key}`)).json()).issue as {
    status: string;
    comments: { body: string; author: { kind: string } }[];
  };
}

function bodies(harness: Harness): string[] {
  return harness.mock
    .getRequests()
    .filter((r) => r.url.split("?")[0] === "/v1/messages")
    .map((r) => r.body);
}

test("a message sent from the running card reaches the model mid-turn and is kept as a comment", async ({ page, harness }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wft-"));
  try {
    const projectId = await factory(page, harness, repo, RULES, { workflowsPaused: true });
    const key = await addIssue(page, harness, projectId, "Add a greeting");
    const look = toolUseResponse(GET_ISSUE, { key });
    const move = toolUseResponse(UPDATE, { key, status: "Plan Review" });
    harness.mock.setScript([
      TITLE,
      // The turn after the message arrives: the message is in the request, so this is matched first.
      { match: "Message from the user while you work on", events: move },
      { match: callId(move), events: textResponse("Planned.") },
      // The first turn is slow, so there is a turn in flight to send into.
      { match: `workflow on issue ${key},`, events: look, delayMs: 20_000 },
      { events: textResponse("Nothing to do.") },
    ]);
    await page.goto(`${harness.cockpitUrl}/issues/${key}`);
    await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { workflowsPaused: false } });

    const input = page.getByTestId("workflow-tell-input");
    await expect(input).toBeVisible({ timeout: 60_000 });
    // The CLI has taken the prompt and is waiting on the model: a turn is in flight.
    await expect.poll(() => bodies(harness).some((b) => b.includes(`workflow on issue ${key},`)), { timeout: 60_000 }).toBe(true);
    await page.waitForTimeout(1500);
    await input.fill("Please keep it short");
    await page.getByTestId("workflow-tell-send").click();
    await expect(input).toHaveValue("", { timeout: 20_000 });

    await expect.poll(async () => (await readIssue(page, harness, key)).status, { timeout: 90_000 }).toBe("Plan Review");
    expect(bodies(harness).some((b) => b.includes("Message from the user while you work on") && b.includes("Please keep it short"))).toBe(
      true,
    );
    const comments = (await readIssue(page, harness, key)).comments;
    expect(comments.map((c) => c.body)).toContain("Told the agent running `plan-issue`:\n\nPlease keep it short");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a paused engine says so on the issue card and on the Workflows page", async ({ page, harness }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wfp-"));
  try {
    const projectId = await factory(page, harness, repo, RULES, { workflowsPaused: true });
    const key = await addIssue(page, harness, projectId, "Add a greeting");
    await page.goto(`${harness.cockpitUrl}/issues/${key}`);
    await expect(page.getByTestId("workflow-paused")).toContainText("Workflows are paused, so this waits.");
    await expect(page.getByTestId("workflow-queued")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Workflow settings" })).toHaveAttribute("href", "/settings/workflows");

    await page.goto(`${harness.cockpitUrl}/workflows`);
    await expect(page.getByTestId("workflows-paused")).toContainText("Workflows are paused, so nothing new starts.");
    await expect(page.getByTestId(`issue-flow-${key}`)).toHaveText("Paused");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("sending an issue back from a human status that is not a plan review needs a note, posted once", async ({ page, harness }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wfs-"));
  try {
    const projectId = await factory(page, harness, repo, RULES_WITH_REVIEW, { workflowsPaused: true });
    const key = await addIssue(page, harness, projectId, "Add a greeting", "Code Review");
    await page.goto(`${harness.cockpitUrl}/issues/${key}`);

    // A forward choice moves at once; a send-back opens the note.
    await expect(page.getByTestId("workflow-move-Done")).toBeVisible();
    await page.getByTestId("workflow-move-Refining").click();
    const box = page.getByTestId("workflow-sendback");
    await expect(box).toBeVisible();
    await expect(page.getByTestId("workflow-sendback-confirm")).toBeDisabled();
    expect((await readIssue(page, harness, key)).status).toBe("Code Review");

    await page.getByTestId("workflow-sendback-note").fill("The greeting is missing a full stop");
    await page.getByTestId("workflow-sendback-confirm").click();
    await expect.poll(async () => (await readIssue(page, harness, key)).status).toBe("Refining");
    const comments = (await readIssue(page, harness, key)).comments;
    expect(comments.filter((c) => c.body === "The greeting is missing a full stop")).toHaveLength(1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
