// More than one workflow in a project: one is added beside the main one in
// Settings and chosen for an issue, and from then on that issue goes through
// it and nothing else, even at a status both of them use.
//
// Unit tests cover which workflow the engine reads for an issue. What only a
// real run can show is that the choice made in the New issue dialog is the one
// the engine works by, and that the agent it starts is told which workflow it
// is in and may move the issue only where that one says.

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

const UPDATE = "mcp__cockpit-config__update_issue";
const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Run"}') };

const agent = (skill: string, ...next: string[]) => ({ kind: "agent", skill, maxRetries: 0, next });

/** The main workflow validates what was built at the same status onboarding is checked at. */
const MAIN = {
  Refining: agent("plan-issue", "Plan Review"),
  "Plan Review": {
    kind: "human",
    review: "plan",
    next: [
      { status: "Implementation", label: "Approve", role: "approve" },
      { status: "Refining", label: "Send back", role: "sendBack" },
    ],
  },
  Implementation: agent("implement-issue", "Validation"),
  Validation: agent("validate-issue", "Code Review", "Implementation"),
};
const ONBOARDING = {
  Onboarding: agent("onboard-supplier", "Validation"),
  Validation: agent("check-supplier", "Done", "Onboarding"),
};

function callId(events: ReturnType<typeof toolUseResponse>): string {
  for (const e of events) {
    const block = (e.data as { content_block?: { type?: string; id?: string } }).content_block;
    if (block?.type === "tool_use" && block.id) return block.id;
  }
  throw new Error("no tool call in these events");
}

/** An agent working in `status` on `key` that moves the issue `to` a status and stops. */
function moves(status: string, key: string, to: string): TurnScript[] {
  const call = toolUseResponse(UPDATE, { key, status: to });
  return [
    { match: callId(call), events: textResponse("Moved it on.") },
    // The opening of its prompt, as it is in a request body.
    { match: `the \\"${status}\\" status of a workflow on issue ${key},`, events: call },
  ];
}

/** A project called Storefront with its main workflow, in a repo that has every skill. Nothing starts until it is unpaused. */
async function storefront(page: Page, harness: Harness, repo: string): Promise<{ id: string }> {
  execFileSync("git", ["init", "-q"], { cwd: repo });
  for (const name of ["plan-issue", "implement-issue", "validate-issue", "onboard-supplier", "check-supplier"]) {
    mkdirSync(path.join(repo, ".claude", "skills", name), { recursive: true });
    writeFileSync(
      path.join(repo, ".claude", "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Does ${name}.\n---\n\nDo it.\n`,
    );
  }
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=it@example.com", "-c", "user.name=it", "commit", "-q", "-m", "init"], { cwd: repo });
  harness.trustWorkDir(repo);
  const api = harness.cockpitUrl;
  await page.request.patch(`${api}/api/defaults`, {
    data: { issuesEnabled: true, workflowsEnabled: true, workflowsPaused: true, workflowMaxParallel: 3 },
  });
  const { project } = await (
    await page.request.post(`${api}/api/projects`, { data: { name: "Storefront", prefix: "SF", repoPath: repo } })
  ).json();
  const saved = await page.request.put(`${api}/api/projects/${project.id}/workflow`, { data: { statuses: MAIN } });
  expect(saved.ok(), await saved.text()).toBe(true);
  return project;
}

async function read(page: Page, harness: Harness, url: string) {
  const res = await page.request.get(`${harness.cockpitUrl}${url}`);
  expect(res.ok(), url).toBe(true);
  return res.json();
}

async function addIssue(page: Page, harness: Harness, data: Record<string, unknown>): Promise<string> {
  const res = await page.request.post(`${harness.cockpitUrl}/api/issues`, { data });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()).issue.key;
}

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const options = (page: Page, testId: string) => page.getByTestId(testId).locator("option").allTextContents();

test("a workflow is added beside the main one, chosen for a new issue, and is the only one that issue goes through", async ({
  page,
  harness,
}) => {
  test.skip(!CLAUDE_AVAILABLE, `claude binary not found at ${CLAUDE_BIN} (set CLAUDE_BIN env)`);
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = harness.cockpitUrl;
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wf-types-"));

  try {
    const project = await storefront(page, harness, repo);

    // Added under the project it is for, and then said what it does.
    await page.goto(`${api}/settings/workflows`);
    await expect(page.getByTestId("workflow-SF")).toContainText("Main");
    await page.getByTestId("workflow-add-SF").click();
    await page.getByTestId("add-workflow-name").fill("main");
    await page.getByTestId("add-workflow-create").click();
    await expect(page.getByTestId("add-workflow-dialog")).toContainText('Storefront already has a workflow called "Main"');
    await page.getByTestId("add-workflow-name").fill("Supplier onboarding");
    await page.getByTestId("add-workflow-create").click();
    await expect(page.getByTestId("workflow-title")).toHaveText("Supplier onboarding", { timeout: 15_000 });

    // It starts at a status the board does not have yet.
    await page.getByTestId("status-add").click();
    await page.getByTestId("status-add-name").fill("Onboarding");
    await page.getByTestId("status-add-name").press("Enter");
    await page.getByTestId("status-kind-agent").click();
    await page.getByTestId("rule-skill").selectOption("onboard-supplier");
    await page.getByTestId("rule-next-0-status").selectOption("Validation");
    await page.getByTestId("status-done").click();
    // The board has Validation already, and here it is another skill's.
    await page.getByTestId("status-row-Validation").click();
    await page.getByTestId("status-kind-agent").click();
    await page.getByTestId("rule-skill").selectOption("check-supplier");
    await page.getByTestId("rule-next-0-status").selectOption("Done");
    await page.getByTestId("status-done").click();
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-save")).toBeHidden({ timeout: 15_000 });
    const main = await read(page, harness, `/api/projects/${project.id}/workflow`);
    expect(main.workflow.statuses.Validation.skill).toBe("validate-issue");
    expect(main.statuses).toContain("Onboarding");

    // The first of these is the issue made below, by its key.
    harness.mock.setScript([
      TITLE,
      ...moves("Onboarding", "SF-1", "Validation"),
      ...moves("Validation", "SF-1", "Done"),
      ...moves("Validation", "SF-2", "Code Review"),
      { events: textResponse("Nothing to do.") },
    ]);

    // Chosen as the issue is made. The main one is what it goes through otherwise.
    await page.goto(`${api}/issues`);
    await page.getByRole("button", { name: "New Issue" }).click();
    const workflow = page.getByTestId("new-issue-workflow");
    await expect(workflow).toHaveValue("");
    expect(await options(page, "new-issue-workflow")).toEqual(["Main", "Supplier onboarding"]);
    await expect(page.getByTestId("new-issue-workflow-path")).toHaveText("Refining → Plan Review → Implementation → Validation");
    expect(await options(page, "new-issue-status")).not.toContain("Onboarding");
    await page.getByTestId("new-issue-status").selectOption("Refining");
    await workflow.selectOption({ label: "Supplier onboarding" });
    await expect(page.getByTestId("new-issue-workflow-path")).toHaveText("Onboarding → Validation");
    // Refining is only the main one's, so it is not on offer and no longer picked.
    await expect(page.getByTestId("new-issue-status")).toHaveValue("Backlog");
    expect(await options(page, "new-issue-status")).toEqual(expect.arrayContaining(["Backlog", "Onboarding", "Validation", "Done"]));
    expect(await options(page, "new-issue-status")).not.toContain("Refining");
    await page.getByTestId("new-issue-status").selectOption("Onboarding");
    await page.getByTestId("new-issue-title").fill("Onboard Example Supplies");
    await page.getByTestId("new-issue-create").click();
    await expect(page).toHaveURL(`${api}/issues/SF-1`, { timeout: 15_000 });

    // Its page draws that workflow and no other, and has no plan to wait for.
    const choice = page.getByTestId("issue-workflow-choice");
    await expect(choice.locator("option:checked")).toHaveText("Supplier onboarding");
    await expect(page.getByTestId("workflow-track").locator("li")).toHaveCount(2);
    await expect(page.getByTestId("workflow-stop-Onboarding")).toHaveAttribute("data-position", "current");
    await expect(page.getByTestId("workflow-stop-Validation")).toHaveAttribute("data-position", "ahead");
    await expect(page.getByTestId("issue-plan")).toHaveCount(0);

    // Another issue at Validation, on the main workflow, while this one runs.
    const other = await addIssue(page, harness, { projectId: project.id, title: "Cache the list", status: "Validation" });
    expect(other).toBe("SF-2");
    await page.request.patch(`${api}/api/defaults`, { data: { workflowsPaused: false } });

    const runs = async (key: string) =>
      ((await read(page, harness, `/api/issues/${key}/workflow`)).runs as { workStatus: string; skill: string; status: string }[]).map(
        (r) => `${r.workStatus} ${r.skill} ${r.status}`,
      );
    await expect
      .poll(() => runs("SF-1"), { timeout: 120_000 })
      .toEqual(["Onboarding onboard-supplier success", "Validation check-supplier success"]);
    await expect.poll(() => runs("SF-2"), { timeout: 120_000 }).toEqual(["Validation validate-issue success"]);
    expect((await read(page, harness, "/api/issues/SF-1")).issue.status).toBe("Done");
    expect((await read(page, harness, "/api/issues/SF-2")).issue.status).toBe("Code Review");

    // Each agent was told the workflow it is in, when it is not the main one.
    const prompts = harness.mock.getRequests().map((r) => r.body);
    const checking = prompts.find((b) => b.includes('the \\"Validation\\" status of a workflow on issue SF-1,')) ?? "";
    expect(checking).toContain("Workflow: Supplier onboarding");
    expect(checking).toContain("check-supplier");
    const validating = prompts.find((b) => b.includes('the \\"Validation\\" status of a workflow on issue SF-2,')) ?? "";
    expect(validating).toContain("validate-issue");
    expect(validating).not.toContain("Workflow: Supplier onboarding");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an issue's workflow is changed on its page, the lists narrow to one, and removing one leaves its issues still", async ({
  page,
  harness,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = harness.cockpitUrl;
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wf-types-"));

  try {
    const project = await storefront(page, harness, repo);
    const added = await page.request.post(`${api}/api/projects/${project.id}/workflow`, {
      data: { name: "Supplier onboarding", statuses: ONBOARDING },
    });
    expect(added.status(), await added.text()).toBe(201);
    const { id: onboarding } = await added.json();
    const main = await addIssue(page, harness, { projectId: project.id, title: "Cache the list", status: "Validation" });
    const supplier = await addIssue(page, harness, { projectId: project.id, title: "Onboard Example Supplies", status: "Validation" });

    // On its page the choice is in the workflow's own card, and takes at once.
    await page.goto(`${api}/issues/${supplier}`);
    const choice = page.getByTestId("issue-workflow-choice");
    await expect(choice.locator("option:checked")).toHaveText("Main");
    await expect(page.getByTestId("issue-plan-none")).toBeVisible();
    await expect(page.getByTestId("workflow-track").locator("li")).toHaveCount(4);
    await choice.selectOption({ label: "Supplier onboarding" });
    await expect(page.getByTestId("workflow-track").locator("li")).toHaveCount(2);
    await expect(page.getByTestId("workflow-stop-Onboarding")).toHaveAttribute("data-position", "done");
    await expect(page.getByTestId("workflow-stop-Validation")).toHaveAttribute("data-position", "current");
    await expect(page.getByTestId("issue-plan-none")).toHaveCount(0);
    expect((await read(page, harness, `/api/issues/${supplier}`)).issue.workflowId).toBe(onboarding);

    // The list marks what is not on the main workflow, and can be narrowed to one of them.
    await page.goto(`${api}/issues`);
    await expect(page.getByTestId(`issue-workflow-tag-${supplier}`)).toHaveText("Supplier onboarding");
    await expect(page.getByTestId(`issue-workflow-tag-${main}`)).toHaveCount(0);
    await expect(page.getByTestId("issues-workflow-filter")).toHaveCount(0);
    await page.getByTestId("issues-project-filter").selectOption({ label: "Storefront" });
    // Two skills work there, so the heading says an agent does and the tooltip which.
    const heading = page.getByTestId("status-stage-Validation");
    await expect(heading).toHaveText("Agent");
    await expect(heading).toHaveAttribute("title", /"validate-issue" for Main, "check-supplier" for Supplier onboarding/);
    expect(await options(page, "issues-workflow-filter")).toEqual(["All Workflows", "Main", "Supplier onboarding"]);
    await page.getByTestId("issues-workflow-filter").selectOption({ label: "Main" });
    await expect(page.getByText("Cache the list")).toBeVisible();
    await expect(page.getByText("Onboard Example Supplies")).toHaveCount(0);
    await expect(heading).toHaveText("validate-issue");
    await page.getByTestId("issues-workflow-filter").selectOption({ label: "Supplier onboarding" });
    await expect(page.getByText("Onboard Example Supplies")).toBeVisible();
    await expect(page.getByText("Cache the list")).toHaveCount(0);

    // On the board, columns where only the other workflow does something are left out.
    await page.getByTestId("issues-view-switch").getByRole("button", { name: "Board" }).click();
    await expect(page.getByTestId("board-column-Onboarding")).toBeVisible();
    await expect(page.getByTestId("board-column-Refining")).toHaveCount(0);
    await expect(page.getByTestId(`board-card-${supplier}`)).toContainText("Supplier onboarding");
    // The choice is remembered, and a new issue starts on it.
    await page.reload();
    await expect(page.getByTestId("issues-workflow-filter").locator("option:checked")).toHaveText("Supplier onboarding");
    await expect(page.getByTestId(`board-card-${main}`)).toHaveCount(0);
    await page.getByRole("button", { name: "New Issue" }).click();
    await expect(page.getByTestId("new-issue-workflow").locator("option:checked")).toHaveText("Supplier onboarding");
    await page.getByRole("button", { name: "Cancel" }).click();

    // Renamed, it is known by its new name everywhere.
    await page.goto(`${api}/settings/workflows`);
    await page.getByTestId("workflow-SF-Supplier onboarding").click();
    await page.getByTestId("workflow-name").fill("Onboard a supplier");
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-title")).toHaveText("Onboard a supplier", { timeout: 15_000 });
    await expect(page.getByTestId("workflow-source")).toHaveCount(0);

    // Removed, its issue is not taken over by the main one: it says so, and waits to be given another.
    await page.getByTestId("workflow-remove").click();
    await page.getByTestId("workflow-remove-confirm").click();
    await expect(page.getByTestId("project-workflows-SF")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("workflow-SF")).toContainText("Refining");
    await expect(page.getByTestId("workflow-SF-Onboard a supplier")).toHaveCount(0);
    await page.goto(`${api}/issues/${supplier}`);
    await expect(page.getByTestId("issue-workflow-none")).toContainText("has been removed");
    await expect(choice.locator("option:checked")).toHaveText("Removed workflow");
    await choice.selectOption({ label: "Main" });
    await expect(page.getByTestId("workflow-track").locator("li")).toHaveCount(4);
    // With only the main one left there is nothing to choose between.
    await expect(choice).toHaveCount(0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a new issue being written is left alone when a workflow moves something behind it", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const api = harness.cockpitUrl;
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wf-types-"));

  try {
    const project = await storefront(page, harness, repo);
    const first = await addIssue(page, harness, { projectId: project.id, title: "Show delivery dates", status: "Validation" });
    const activity = page.waitForResponse((r) => r.url().endsWith("/api/workflows/activity"));
    await page.goto(`${api}/issues`);
    await activity;
    await page.getByRole("button", { name: "New Issue" }).click();
    await page.getByTestId("new-issue-title").fill("Sort suppliers by distance");
    await page.getByTestId("new-issue-description").fill("Nearest first.");
    await page.getByTestId("new-issue-status").selectOption("Refining");
    await page.getByTestId("new-issue-priority").selectOption("2");

    // It leaves the agent's status, so the page reads its list again, projects and all.
    const reread = page.waitForResponse((r) => r.url().endsWith("/api/projects"), { timeout: 30_000 });
    await page.request.put(`${api}/api/issues/${first}`, { data: { status: "Done" } });
    await reread;
    await expect(page.getByTestId("issue-group-Done")).toContainText("Show delivery dates");
    await expect(page.getByTestId("new-issue-title")).toHaveValue("Sort suppliers by distance");
    await expect(page.getByTestId("new-issue-description")).toHaveValue("Nearest first.");
    await expect(page.getByTestId("new-issue-status")).toHaveValue("Refining");
    await expect(page.getByTestId("new-issue-priority")).toHaveValue("2");

    // Closed and opened again, it is a blank one.
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "New Issue" }).click();
    await expect(page.getByTestId("new-issue-title")).toHaveValue("");
    await expect(page.getByTestId("new-issue-status")).toHaveValue("Backlog");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a new issue kept for a workflow that has since gone takes the main one", async ({ page, harness }) => {
  const api = harness.cockpitUrl;
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wf-types-"));

  try {
    const project = await storefront(page, harness, repo);
    const { id: onboarding } = await (
      await page.request.post(`${api}/api/projects/${project.id}/workflow`, {
        data: { name: "Supplier onboarding", statuses: ONBOARDING },
      })
    ).json();
    // Written with the page narrowed to that workflow, so the form is on it.
    await page.goto(`${api}/issues`);
    await page.getByTestId("issues-project-filter").selectOption(project.id);
    await page.getByTestId("issues-workflow-filter").selectOption(onboarding);
    await page.getByRole("button", { name: "New Issue" }).click();
    await expect(page.getByTestId("new-issue-workflow")).toHaveValue(onboarding);
    await page.getByTestId("new-issue-title").fill("Onboard Example Supplies");

    // Come back to with the page showing them all, it still is.
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.getByRole("button", { name: "New Issue" }).click();
    await expect(page.getByTestId("new-issue-workflow")).toHaveValue(onboarding);
    await expect(page.getByTestId("new-issue-title")).toHaveValue("Onboard Example Supplies");

    // With only the main one left there is no choice to correct it with.
    const removed = await page.request.delete(`${api}/api/projects/${project.id}/workflow?workflow=${onboarding}`);
    expect(removed.ok(), await removed.text()).toBe(true);
    const listed = page.waitForResponse((r) => r.url().endsWith("/api/workflows"));
    await page.reload();
    await listed;
    await page.getByRole("button", { name: "New Issue" }).click();
    await expect(page.getByTestId("new-issue-title")).toHaveValue("Onboard Example Supplies");
    await expect(page.getByTestId("new-issue-workflow")).toBeHidden();
    await page.getByTestId("new-issue-create").click();
    await expect(page).toHaveURL(`${api}/issues/SF-1`, { timeout: 15_000 });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a new issue made from a session's own list is given a workflow the same way", async ({ page, harness }) => {
  test.skip(!CLAUDE_AVAILABLE, `claude binary not found at ${CLAUDE_BIN} (set CLAUDE_BIN env)`);
  test.setTimeout(120_000);
  const api = harness.cockpitUrl;
  const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wf-types-"));

  try {
    const project = await storefront(page, harness, repo);
    const { id: onboarding } = await (
      await page.request.post(`${api}/api/projects/${project.id}/workflow`, {
        data: { name: "Supplier onboarding", statuses: ONBOARDING },
      })
    ).json();
    const { sessionId } = await (await page.request.post(`${api}/api/sessions`, { data: { cwd: repo, runtime: "pty" } })).json();
    await page.goto(`${api}/sessions/${sessionId}?cwd=${encodeURIComponent(repo)}`);
    await page.getByTestId("session-issues").click({ timeout: 20_000 });
    await expect(page.getByTestId("session-issues-project")).toHaveValue(project.id);
    await page.getByTestId("session-issues-new").click();
    await page.getByTestId("new-issue-workflow").selectOption({ label: "Supplier onboarding" });
    await page.getByTestId("new-issue-title").fill("Onboard Example Supplies");
    await page.getByTestId("new-issue-create").click();
    await expect(page.getByTestId("session-issues-modal")).toContainText("Onboard Example Supplies", { timeout: 15_000 });
    expect((await read(page, harness, "/api/issues/SF-1")).issue.workflowId).toBe(onboarding);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a reusable workflow is added to a project, chosen for an issue, and taken off the project again", async ({ page, harness }) => {
    test.setTimeout(120_000);
    const api = harness.cockpitUrl;
    const repo = mkdtempSync(path.join(tmpdir(), "cockpit-it-wf-types-"));

    try {
      const project = await storefront(page, harness, repo);
      const { workflow: shared } = await (
        await page.request.post(`${api}/api/reusable-workflows`, {
          data: { name: "Investigation", statuses: { Investigating: agent("plan-issue", "Done") } },
        })
      ).json();

      await page.goto(`${api}/settings/workflows`);
      await page.getByTestId("workflow-add-SF").tap();
      await page.getByTestId("add-workflow-source").selectOption(shared.id);
      // It has a name already.
      await expect(page.getByTestId("add-workflow-name")).toHaveCount(0);
      await page.getByTestId("add-workflow-create").tap();
      const row = page.getByTestId("workflow-SF-Investigation");
      await expect(row).toContainText("Shared", { timeout: 15_000 });
      await expect(page.getByTestId(`reusable-workflow-${shared.id}`)).toContainText("Used by SF");
      expect(await sideways(page)).toBeLessThanOrEqual(1);

      await page.goto(`${api}/issues`);
      await page.getByRole("button", { name: "New Issue" }).tap();
      await page.getByTestId("new-issue-workflow").selectOption({ label: "Investigation" });
      await expect(page.getByTestId("new-issue-workflow-path")).toHaveText("Investigating");
      await page.getByTestId("new-issue-title").fill("Why is the list slow?");
      await page.getByTestId("new-issue-create").tap();
      await expect(page).toHaveURL(`${api}/issues/SF-1`, { timeout: 15_000 });
      await expect(page.getByTestId("issue-workflow-choice").locator("option:checked")).toHaveText("Investigation");
      await expect(page.getByTestId("workflow-start")).toHaveText("Move to Investigating");
      expect(await sideways(page)).toBeLessThanOrEqual(1);

      // It is edited once for everyone, so its page here only shows it and takes it off the project.
      await page.goto(`${api}/settings/workflows`);
      await row.tap();
      await expect(page.getByTestId("workflow-source")).toContainText("Shared workflow: Investigation", { timeout: 15_000 });
      await page.getByTestId("workflow-source-stop").tap();
      await expect(page.getByTestId("project-workflows-SF")).toBeVisible({ timeout: 15_000 });
      await expect(row).toHaveCount(0);
      expect((await read(page, harness, `/api/projects/${project.id}/workflow`)).others).toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
