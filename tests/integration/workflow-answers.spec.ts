// An agent that posts its questions on the issue and stops: the stage is held
// out of the queue, and saving the answers queues it again. A real CLI session
// with the mock API; the first run asks, the second run moves the issue on.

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

const ASK = "mcp__cockpit-config__add_issue_questions";
const UPDATE = "mcp__cockpit-config__update_issue";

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

const QUESTIONS = [
  {
    question: "Which greeting should it write?",
    header: "Greeting",
    options: [
      { label: "Plain hello", description: "Just the word hello" },
      { label: "Friendly hello", description: "Hello with a smile" },
    ],
  },
];

function callId(events: ReturnType<typeof toolUseResponse>): string {
  for (const e of events) {
    const block = (e.data as { content_block?: { type?: string; id?: string } }).content_block;
    if (block?.type === "tool_use" && block.id) return block.id;
  }
  throw new Error("no tool call in these events");
}

const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Run"}') };

async function factory(page: Page, harness: Harness, repo: string) {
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
    data: { issuesEnabled: true, workflowsEnabled: true, workflowsPaused: false, workflowMaxParallel: 3 },
  });
  const { project } = await (
    await page.request.post(`${api}/api/projects`, { data: { name: "Greeter", prefix: "GRA", repoPath: repo } })
  ).json();
  const saved = await page.request.put(`${api}/api/projects/${project.id}/workflow`, { data: { maxParallel: 5, statuses: RULES } });
  expect(saved.ok(), await saved.text()).toBe(true);
  return project.id as string;
}

async function addIssue(page: Page, harness: Harness, projectId: string): Promise<string> {
  const { issue } = await (
    await page.request.post(`${harness.cockpitUrl}/api/issues`, {
      data: { projectId, title: "Greeting page", description: "We need a greeting." },
    })
  ).json();
  const moved = await page.request.put(`${harness.cockpitUrl}/api/issues/${issue.key}`, { data: { status: "Refining" } });
  expect(moved.ok()).toBe(true);
  return issue.key as string;
}

async function workflow(page: Page, harness: Harness, key: string) {
  return (await (await page.request.get(`${harness.cockpitUrl}/api/issues/${key}/workflow`)).json()) as {
    attention?: { kind?: string; reason: string } | null;
    runs?: { status: string }[];
    active?: boolean;
  };
}

test("a workflow agent posts questions and stops, and its stage starts again when they are answered", async ({ page, harness }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wfa-"));
  try {
    const projectId = await factory(page, harness, repo);
    const key = await addIssue(page, harness, projectId);

    const askEvents = toolUseResponse(ASK, {
      key,
      body: "One decision before I go on:",
      questions: QUESTIONS,
    });
    const moveEvents = toolUseResponse(UPDATE, { key, status: "Plan Review" });
    // The first run's first request takes the ask, its second (the tool result)
    // gets the hand-off text. The second run's first request takes the move.
    harness.mock.setScript([
      TITLE,
      { events: askEvents },
      { match: callId(askEvents), events: textResponse("Over to you.") },
      { events: moveEvents },
      { match: callId(moveEvents), events: textResponse("Planned.") },
    ]);

    // The run asks and ends; the issue is held, not failed or re-run.
    await expect.poll(async () => (await workflow(page, harness, key)).attention?.kind, { timeout: 90_000 }).toBe("answers");
    const held = await workflow(page, harness, key);
    expect(held.attention?.reason).toContain("Waiting for your answers");
    expect(held.runs?.map((r) => r.status)).toEqual(["stopped"]);
    expect(held.active).toBe(true);

    await page.goto(`${harness.cockpitUrl}/issues/${key}`);
    await expect(page.getByTestId("workflow-attention")).toContainText("Waiting for your answers", { timeout: 20_000 });
    const card = page.getByTestId("issue-question-prompt");
    await expect(card).toContainText(QUESTIONS[0].question);
    await card.getByRole("button", { name: /Plain hello/ }).click();

    const saving = page.waitForResponse(
      (res) => res.url().includes(`/api/issues/${key}/comments/`) && res.request().method() === "PUT" && res.ok(),
      { timeout: 15_000 },
    );
    await page.getByRole("button", { name: "Save answers" }).click();
    await saving;

    // The answer releases the hold and the stage runs again; the second run
    // moves the issue to the human review status.
    await expect
      .poll(
        async () => {
          const now = await workflow(page, harness, key);
          return { status: now.attention, runs: now.runs?.map((r) => r.status) };
        },
        { timeout: 90_000 },
      )
      .toEqual({ status: null, runs: ["stopped", "success"] });
    const issue = await (await page.request.get(`${harness.cockpitUrl}/api/issues/${key}`)).json();
    expect(issue.issue.status).toBe("Plan Review");
    const comment = issue.issue.comments.find((c: { questions?: unknown[] }) => c.questions?.length);
    expect(comment.answers).toEqual({ [QUESTIONS[0].question]: "Plain hello" });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
