// A project's workflow and its run records: what counts as a workflow, how it
// is fitted to the project's statuses, how the engine's units of work are read
// out of it, and how runs are kept.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDefaults } from "@/server/defaults";
import { applyProjectUpdate, buildProject, getProject, saveProject } from "@/server/issue-storage";
import {
  addProjectWorkflow,
  addReusableWorkflow,
  agentWork,
  assertProjectKeepsWorkflowStatuses,
  assignReusableWorkflow,
  deleteProjectWorkflows,
  deleteReusableWorkflow,
  deleteWorkflow,
  deleteWorkflowRuns,
  findProjectWorkflow,
  getReusableWorkflow,
  getWorkflowSessionIds,
  issueRunsWorkflow,
  issueWorkflow,
  issueWorkflowChange,
  loadReusableWorkflows,
  loadUnfinishedRuns,
  loadWorkflowRuns,
  loadWorkflows,
  prepareProjectUpdate,
  projectWorkflows,
  resetWorkRuns,
  ruleAt,
  runsOf,
  saveWorkflowRun,
  setProjectWorkflow,
  setReusableWorkflow,
  shapeReusableWorkflow,
  shapeWorkflow,
  WORKFLOW_MAX_RUNS_PER_ISSUE,
  workAt,
  workflowForIssue,
  workflowForProject,
  workflowStatuses,
  workRunCount,
} from "@/server/workflow-storage";
import type { Issue, Project, WorkflowRun } from "@/types";

let dir: string;
let prevConfigDir: string | undefined;
let project: Project;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "cockpit-workflows-"));
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = dir;
  project = buildProject({ name: "Cockpit", prefix: "CK" });
  saveProject(project);
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

const PLAN = { kind: "agent", skill: "plan-issue", next: ["Plan Review", "Needs Detail"] };
const GATE = {
  kind: "human",
  review: "plan",
  next: [
    { status: "Implementation", label: "Approve", role: "approve" },
    { status: "Refining", label: "Send back", role: "sendBack" },
  ],
};
const IMPLEMENT = { kind: "agent", skill: "implement-issue", next: ["Code Review"] };
const RULES = { Refining: PLAN, "Plan Review": GATE, Implementation: IMPLEMENT };

const shape = (statuses: unknown, over: Record<string, unknown> = {}) => shapeWorkflow(project, { statuses, ...over }).workflow;

function run(over: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: "r1",
    workStatus: "Refining",
    skill: "plan-issue",
    issueKey: "CK-1",
    projectId: "p1",
    sessionId: "sess-1",
    status: "success",
    startedAt: 100,
    from: "Refining",
    toolsUsed: [],
    messageCount: 0,
    cwd: "/repo",
    ...over,
  };
}

describe("what counts as a workflow", () => {
  it("keeps each rule to what its kind uses, with the defaults filled in", () => {
    const w = shape({
      Refining: {
        ...PLAN,
        model: " opus ",
        contextSize: "1m",
        thinkingLevel: "high",
        runtime: "pty",
        allowedTools: ["Read", " "],
        mcpServers: ["graphene"],
        mcpToolFilters: { graphene: ["read"] },
        sandbox: true,
        maxDurationMinutes: 30,
        maxRetries: 2,
        maxParallel: 3,
        workspace: "worktree",
        continueSession: true,
        notifyProviders: ["phone"],
        review: "plan",
      },
      "Plan Review": { ...GATE, skill: "nope", notifyProviders: ["phone"] },
      "Code Review": { kind: "human", next: ["Accepted", { status: "Implementation Ready", label: "Send back", role: "sendBack" }] },
    });
    expect(w).toMatchObject({ projectId: project.id, enabled: true, maxParallel: 2 });
    expect(w.statuses.Refining).toEqual({
      kind: "agent",
      skill: "plan-issue",
      next: ["Plan Review", "Needs Detail"],
      model: "opus",
      contextSize: "1m",
      thinkingLevel: "high",
      runtime: "pty",
      permission: "bypass",
      allowedTools: ["Read"],
      mcpServers: ["graphene"],
      mcpToolFilters: { graphene: ["read"] },
      sandbox: true,
      maxDurationMinutes: 30,
      maxRetries: 2,
      maxParallel: 3,
      workspace: "worktree",
      continueSession: true,
      notifyProviders: ["phone"],
    });
    expect(w.statuses["Plan Review"]).toEqual({ ...GATE, notifyProviders: ["phone"] });
    // A bare status is a button called that, and a role means nothing off a plan review.
    expect(w.statuses["Code Review"]).toEqual({
      kind: "human",
      next: [
        { status: "Accepted", label: "Accepted" },
        { status: "Implementation Ready", label: "Send back" },
      ],
    });
  });

  it("takes an agent's next as names or as objects with a status", () => {
    const w = shape({ Refining: { kind: "agent", skill: "plan-issue", next: [{ status: "Plan Review" }, "Needs Detail"] } });
    expect(ruleAt(w, "Refining")).toMatchObject({ next: ["Plan Review", "Needs Detail"] });
  });

  it("allows a person's status with nothing to choose, and an empty workflow", () => {
    expect(shape({ "Code Review": { kind: "human" } }).statuses["Code Review"]).toEqual({ kind: "human", next: [] });
    expect(shape({}).statuses).toEqual({});
    expect(shapeWorkflow(project, {}).workflow.statuses).toEqual({});
  });

  it.each([
    ["a rule that is not an object", { Refining: "agent" }, /rule is an object/],
    ["an unknown kind", { Refining: { kind: "robot" } }, /kind must be/],
    ["an agent with no skill", { Refining: { kind: "agent", next: ["Done"] } }, /skill is required/],
    ["a skill that is not a folder name", { Refining: { ...PLAN, skill: "../etc" } }, /not a skill name/],
    ["an agent with nowhere to send the issue", { Refining: { ...PLAN, next: [] } }, /at least one status/],
    ["an agent whose next is not a list", { Refining: { ...PLAN, next: "Done" } }, /next must be a list/],
    ["an agent whose next holds something else", { Refining: { ...PLAN, next: [5] } }, /must be a status name/],
    ["an agent that moves the issue to its own status", { Refining: { ...PLAN, next: ["Refining"] } }, /cannot move an issue to itself/],
    ["an agent that lists a status twice", { Refining: { ...PLAN, next: ["Done", "Done"] } }, /lists the status "Done" twice/],
    ["an agent at Done", { Done: { ...PLAN, next: ["Backlog"] } }, /comes to rest/],
    ["a bad permission", { Refining: { ...PLAN, permission: "yolo" } }, /permission must be one of/],
    ["a bad thinking level", { Refining: { ...PLAN, thinkingLevel: "galaxy" } }, /thinkingLevel must be one of/],
    ["a bad runtime", { Refining: { ...PLAN, runtime: "telnet" } }, /runtime must be/],
    ["a bad workspace", { Refining: { ...PLAN, workspace: "moon" } }, /workspace must be/],
    ["a model that is not text", { Refining: { ...PLAN, model: 5 } }, /model must be text/],
    ["tools that are not a list of names", { Refining: { ...PLAN, allowedTools: "Read" } }, /allowedTools must be a list of names/],
    ["tool filters that are not a map", { Refining: { ...PLAN, mcpToolFilters: ["x"] } }, /must map a server to its tools/],
    ["tool filters with a bad list", { Refining: { ...PLAN, mcpToolFilters: { graphene: "read" } } }, /must be a list of tool names/],
    ["too many minutes", { Refining: { ...PLAN, maxDurationMinutes: 99999 } }, /maxDurationMinutes must be a whole number/],
    ["too many retries", { Refining: { ...PLAN, maxRetries: 9 } }, /maxRetries must be a whole number/],
    ["a fraction of a run", { Refining: { ...PLAN, maxParallel: 1.5 } }, /maxParallel must be a whole number/],
    ["a review of something else", { "Plan Review": { kind: "human", review: "code" } }, /review must be "plan"/],
    ["a person's next that is not a list", { "Plan Review": { kind: "human", next: "Done" } }, /next must be a list/],
    ["a choice that is neither", { "Plan Review": { kind: "human", next: [5] } }, /must be a status and a label/],
    ["a choice with a bad role", { "Plan Review": { kind: "human", next: [{ status: "Done", role: "maybe" }] } }, /role must be/],
    ["a choice of its own status", { "Plan Review": { kind: "human", next: ["Plan Review"] } }, /cannot move an issue to itself/],
    ["a plan review without its two answers", { "Plan Review": { kind: "human", review: "plan", next: ["Done"] } }, /exactly two choices/],
    [
      "two plan reviews",
      { "Plan Review": GATE, "Code Review": { ...GATE, next: [GATE.next[0], { ...GATE.next[1], status: "Backlog" }] } },
      /one plan review/,
    ],
    ["a status with no name", { " ": PLAN }, /status name is required/],
    ["the same status in two spellings", { refining: PLAN, Refining: PLAN }, /given twice/],
  ])("refuses %s", (_name, statuses, message) => {
    expect(() => shape(statuses)).toThrow(message);
  });

  it("refuses statuses that are not an object, a bad switch and a bad limit", () => {
    expect(() => shape([])).toThrow(/keyed by status name/);
    expect(() => shape(null)).toThrow(/keyed by status name/);
    expect(() => shapeWorkflow(project, { enabled: "yes" as never })).toThrow(/enabled must be/);
    expect(() => shapeWorkflow(project, { maxParallel: 0 })).toThrow(/maxParallel must be a whole number from 1 to 50/);
  });
});

describe("changing a workflow", () => {
  it("merges the statuses named into the ones it has, and clears with null or kind none", () => {
    const first = setProjectWorkflow(project, { statuses: RULES, maxParallel: 4 }).workflow;
    const second = setProjectWorkflow(project, {
      statuses: { Implementation: { kind: "agent", skill: "implement-issue", next: ["Code Review"] }, "Plan Review": null },
    }).workflow;
    expect(Object.keys(second.statuses).sort()).toEqual(["Implementation", "Refining"]);
    expect(second).toMatchObject({ maxParallel: 4, createdAt: first.createdAt });
    const third = setProjectWorkflow(project, { statuses: { Implementation: { kind: "none" } }, enabled: false }).workflow;
    expect(Object.keys(third.statuses).sort()).toEqual(["Refining"]);
    expect(third.enabled).toBe(false);
    // Clearing what the project never had is nothing to do, and adds nothing.
    expect(setProjectWorkflow(project, { statuses: { "No Such Status": null } }).added).toEqual([]);
    expect(getProject(project.id)?.customStatuses).toBeUndefined();
  });

  it("replaces the whole workflow when asked to", () => {
    setProjectWorkflow(project, { statuses: RULES });
    const replaced = setProjectWorkflow(project, { replace: true, statuses: { "Code Review": { kind: "human" } } }).workflow;
    expect(Object.keys(replaced.statuses)).toEqual(["Code Review"]);
    // Without statuses there is nothing to replace with, so it is left as it is.
    expect(Object.keys(setProjectWorkflow(project, { replace: true, enabled: false }).workflow.statuses)).toEqual(["Code Review"]);
  });

  it("keeps one workflow per project, and removes it", () => {
    const other = buildProject({ name: "Other", prefix: "OT" });
    saveProject(other);
    setProjectWorkflow(project, { statuses: RULES });
    setProjectWorkflow(project, { enabled: false });
    setProjectWorkflow(other, { statuses: {} });
    expect(
      loadWorkflows()
        .map((w) => w.projectId)
        .sort(),
    ).toEqual([other.id, project.id].sort());
    expect(workflowForProject(undefined)).toBeUndefined();
    expect(deleteWorkflow(project.id)).toBe(true);
    expect(deleteWorkflow(project.id)).toBe(false);
    expect(workflowForProject(project)).toBeUndefined();
    expect(workflowForProject(other)).toBeDefined();
  });
});

describe("fitting the project's statuses", () => {
  it("uses the project's own spelling of a status, whatever case it was given in", () => {
    const w = shape({ refining: { ...PLAN, next: ["plan review"] }, "PLAN REVIEW": GATE });
    expect(Object.keys(w.statuses)).toEqual(["Refining", "Plan Review"]);
    expect(w.statuses.Refining).toMatchObject({ next: ["Plan Review"] });
    expect(w.statuses["Plan Review"]).toMatchObject({ kind: "human" });
  });

  it("adds a status the project lacks to its board, once, and says so", () => {
    const saved = setProjectWorkflow(project, {
      statuses: {
        "Implementation Ready": { kind: "agent", skill: "implement-issue", next: ["Validation"] },
        validation: { kind: "agent", skill: "validate-issue", next: ["Code Review", "Triage"] },
      },
    });
    expect(saved.added).toEqual(["Validation", "Triage"]);
    expect(Object.keys(saved.workflow.statuses)).toEqual(["Implementation Ready", "Validation"]);
    expect(getProject(project.id)?.customStatuses).toEqual([{ name: "Validation" }, { name: "Triage" }]);
    // Saving again finds them there.
    const again = setProjectWorkflow(getProject(project.id) as Project, { enabled: true });
    expect(again.added).toEqual([]);
    expect(getProject(project.id)?.customStatuses).toHaveLength(2);
  });

  it("shows again a built-in status the project had hidden", () => {
    saveProject(applyProjectUpdate(project, { disabledStatuses: ["Refining", "Accepted"] }));
    const saved = setProjectWorkflow(getProject(project.id) as Project, { statuses: RULES });
    expect(saved.shown).toEqual(["Refining"]);
    expect(getProject(project.id)?.disabledStatuses).toEqual(["Accepted"]);
  });

  it("refuses a change to the project that takes away a status its workflow names", () => {
    const withCustom = setProjectWorkflow(project, { statuses: { Triage: { kind: "human", next: ["Backlog"] } } });
    expect(withCustom.added).toEqual(["Triage"]);
    const now = getProject(project.id) as Project;
    expect(() => assertProjectKeepsWorkflowStatuses(now)).not.toThrow();
    expect(() => assertProjectKeepsWorkflowStatuses(applyProjectUpdate(now, { customStatuses: [] }))).toThrow(
      /Cockpit's workflow uses the status "Triage"/,
    );
    expect(() => assertProjectKeepsWorkflowStatuses(applyProjectUpdate(now, { disabledStatuses: ["Backlog"] }))).toThrow(/"Backlog"/);
    // A project with no workflow keeps nothing.
    const bare = buildProject({ name: "Bare", prefix: "B" });
    saveProject(bare);
    expect(() => assertProjectKeepsWorkflowStatuses(applyProjectUpdate(bare, { disabledStatuses: ["Backlog"] }))).not.toThrow();
  });
});

describe("reading the work out of a workflow", () => {
  it("gives each status an agent works in", () => {
    const w = shape({
      ...RULES,
      Review: { kind: "agent", skill: "review-issue", next: ["Code Review"] },
    });
    const work = agentWork(w);
    expect(work.map((x) => [x.workStatus, x.rule.skill])).toEqual([
      ["Refining", "plan-issue"],
      ["Implementation", "implement-issue"],
      ["Review", "review-issue"],
    ]);
    expect(workAt(w, "Refining")?.workStatus).toBe("Refining");
    expect(workAt(w, "Implementation")?.workStatus).toBe("Implementation");
    expect(workAt(w, "Plan Review")).toBeUndefined();
    expect(workAt(w, "Backlog")).toBeUndefined();
    expect(ruleAt(w, "Plan Review")?.kind).toBe("human");
    expect(ruleAt(w, "Backlog")).toBeUndefined();
    // A status is looked up by its own name only.
    expect(ruleAt(w, "toString")).toBeUndefined();
    expect(workflowStatuses(w).sort()).toEqual(
      ["Code Review", "Implementation", "Needs Detail", "Plan Review", "Refining", "Review"].sort(),
    );
  });

  it("says a project's issues are the engine's only when everything is on", () => {
    setProjectWorkflow(project, { statuses: RULES });
    const bare = buildProject({ name: "Bare", prefix: "B" });
    saveProject(bare);

    setDefaults({ issuesEnabled: true, workflowsEnabled: false });
    expect(issueRunsWorkflow({ projectId: project.id })).toBe(false);
    setDefaults({ workflowsEnabled: true });
    expect(issueRunsWorkflow({ projectId: project.id })).toBe(true);
    expect(issueRunsWorkflow({ projectId: bare.id })).toBe(false);
    expect(issueRunsWorkflow({ projectId: "nope" })).toBe(false);
    setProjectWorkflow(project, { enabled: false });
    expect(issueRunsWorkflow({ projectId: project.id })).toBe(false);
    setProjectWorkflow(project, { enabled: true });
    setDefaults({ issuesEnabled: false });
    expect(issueRunsWorkflow({ projectId: project.id })).toBe(false);
  });
});

describe("what an earlier build left behind", () => {
  it("ignores shared workflows made of stages, and a file that is not one", () => {
    writeFileSync(
      path.join(dir, "workflows.json"),
      JSON.stringify({
        workflows: [{ id: "w1", name: "Factory", enabled: true, maxParallel: 2, stages: [] }, null, { projectId: project.id }],
      }),
    );
    expect(loadWorkflows()).toEqual([]);
    expect(workflowForProject(project)).toBeUndefined();
    // The first save writes only what is a workflow now.
    setProjectWorkflow(project, { statuses: RULES });
    expect(loadWorkflows()).toHaveLength(1);
    writeFileSync(path.join(dir, "workflows.json"), "{broken");
    expect(loadWorkflows()).toEqual([]);
    writeFileSync(path.join(dir, "workflows.json"), JSON.stringify({ workflows: "none" }));
    expect(loadWorkflows()).toEqual([]);
  });

  it("drops a project's pointer at a shared workflow when the project is next saved", () => {
    mkdirSync(path.join(dir, "issues"), { recursive: true });
    saveProject({ ...project, workflowId: "w1" } as Project);
    expect(getProject(project.id)).not.toHaveProperty("workflowId");
  });
});

describe("a project's base branch", () => {
  it("is set and cleared through the project's own update", () => {
    const set = applyProjectUpdate(project, { baseBranch: " next " });
    expect(set).toMatchObject({ baseBranch: "next" });
    expect(applyProjectUpdate(set, { baseBranch: "next" })).toBe(set);
    expect(applyProjectUpdate(set, { baseBranch: " " }).baseBranch).toBeUndefined();
    expect(() => applyProjectUpdate(project, { baseBranch: 5 as unknown as string })).toThrow(/baseBranch/);
  });
});

describe("runs", () => {
  it("are kept per issue, updated in place and capped", () => {
    expect(loadWorkflowRuns("CK-1")).toEqual([]);
    saveWorkflowRun(run({ status: "running" }));
    saveWorkflowRun(run({ id: "r2", issueKey: "CK-2" }));
    saveWorkflowRun(run({ status: "success", to: "Plan Review" }));
    expect(loadWorkflowRuns("ck-1")).toMatchObject([{ id: "r1", status: "success", to: "Plan Review" }]);
    expect(loadWorkflowRuns("CK-2")).toHaveLength(1);

    for (let i = 0; i < WORKFLOW_MAX_RUNS_PER_ISSUE + 5; i++) saveWorkflowRun(run({ id: `x${i}`, issueKey: "CK-3", startedAt: i }));
    const kept = loadWorkflowRuns("CK-3");
    expect(kept).toHaveLength(WORKFLOW_MAX_RUNS_PER_ISSUE);
    expect(kept[0].id).toBe("x5");
  });

  it("count per status and skill since the count was last started over", () => {
    saveWorkflowRun(run({ id: "a", startedAt: 10 }));
    saveWorkflowRun(run({ id: "b", startedAt: 20 }));
    saveWorkflowRun(run({ id: "c", startedAt: 30, workStatus: "Implementation" }));
    // The same status with another skill on it is different work.
    saveWorkflowRun(run({ id: "e", startedAt: 35, skill: "plan-better" }));
    expect(workRunCount("CK-1", "Refining", "plan-issue")).toBe(2);
    expect(workRunCount("CK-1", "Implementation", "plan-issue")).toBe(1);
    expect(workRunCount("CK-1", "Refining", "plan-better")).toBe(1);
    expect(runsOf("CK-1", "Refining", "plan-issue").map((r) => r.id)).toEqual(["a", "b"]);
    resetWorkRuns("CK-1", "Refining", "plan-issue", 25);
    expect(workRunCount("CK-1", "Refining", "plan-issue")).toBe(0);
    expect(workRunCount("CK-1", "Refining", "plan-better")).toBe(1);
    saveWorkflowRun(run({ id: "d", startedAt: 40 }));
    expect(workRunCount("CK-1", "Refining", "plan-issue")).toBe(1);
    // The reset survives the saves that follow it.
    expect(loadWorkflowRuns("CK-1")).toHaveLength(5);
    resetWorkRuns("CK-9", "Refining", "plan-issue");
    expect(workRunCount("CK-9", "Refining", "plan-issue")).toBe(0);
  });

  it("can be found unfinished, listed by session and deleted", () => {
    expect(loadUnfinishedRuns()).toEqual([]);
    expect(getWorkflowSessionIds().size).toBe(0);
    saveWorkflowRun(run({ id: "a", status: "running", sessionId: "sa" }));
    saveWorkflowRun(run({ id: "b", issueKey: "CK-2", status: "success", sessionId: "sb" }));
    saveWorkflowRun(run({ id: "c", issueKey: "CK-2", status: "running", sessionId: "" }));
    writeFileSync(path.join(dir, "workflow-runs", "notes.txt"), "not a run file");
    writeFileSync(path.join(dir, "workflow-runs", "CK-7.json"), "{broken");
    expect(
      loadUnfinishedRuns()
        .map((r) => r.id)
        .sort(),
    ).toEqual(["a", "c"]);
    expect([...getWorkflowSessionIds()].sort()).toEqual(["sa", "sb"]);
    deleteWorkflowRuns("CK-1");
    expect(loadWorkflowRuns("CK-1")).toEqual([]);
    deleteWorkflowRuns("../etc");
    expect(loadWorkflowRuns("../etc")).toEqual([]);
    expect(() => saveWorkflowRun(run({ issueKey: "../etc" }))).toThrow(/Not an issue key/);
  });
});

describe("reusable workflows", () => {
  const SHARED = {
    ...RULES,
    Triage: { kind: "agent", skill: "plan-issue", next: ["Plan Review", "Needs Detail"] },
    Implementation: { kind: "agent", skill: "plan-issue", next: ["Done"] },
  };

  function otherProject(): Project {
    const other = buildProject({ name: "Rover", prefix: "RV" });
    saveProject(other);
    return other;
  }

  function reusable(over: Record<string, unknown> = {}) {
    return setReusableWorkflow({ name: "Frontend", statuses: SHARED, ...over }).workflow;
  }

  it("creates one outside any project and gives each selecting project its statuses", () => {
    const other = otherProject();
    project = applyProjectUpdate(project, { disabledStatuses: ["Implementation"] });
    saveProject(project);
    const shared = reusable();

    project = assignReusableWorkflow(project, shared.id);
    const second = assignReusableWorkflow(other, shared.id);

    for (const p of [project, second]) {
      expect(p.reusableWorkflowId).toBe(shared.id);
      expect(p.customStatuses?.map((s) => s.name)).toContain("Triage");
      expect(p.disabledStatuses ?? []).not.toContain("Implementation");
    }
    expect(workflowForProject(project)).toMatchObject({ projectId: project.id, statuses: shared.statuses });
    expect(workflowForProject(second)?.maxParallel).toBe(shared.maxParallel);
    setDefaults({ issuesEnabled: true, workflowsEnabled: true });
    expect(issueRunsWorkflow({ projectId: project.id })).toBe(true);
  });

  it("reaches every selecting project when a status is added, and removes nothing", () => {
    const other = otherProject();
    const shared = reusable();
    project = assignReusableWorkflow(project, shared.id);
    const second = assignReusableWorkflow(other, shared.id);

    const updated = setReusableWorkflow({ id: shared.id, statuses: { Waiting: { kind: "human", next: [] } } });
    expect(updated.projects.map((p) => p.id).sort()).toEqual([project.id, second.id].sort());
    for (const p of [getProject(project.id), getProject(second.id)]) {
      expect(p?.customStatuses?.map((s) => s.name)).toContain("Waiting");
    }

    setReusableWorkflow({ id: shared.id, replace: true, statuses: { Refining: PLAN } });
    expect(getProject(project.id)?.customStatuses?.map((s) => s.name)).toContain("Triage");
  });

  it("keeps the project's own workflow dormant and restores it on detach", () => {
    setProjectWorkflow(project, { statuses: RULES });
    const own = workflowForProject(project);
    const shared = reusable();

    project = assignReusableWorkflow(project, shared.id);
    expect(workflowForProject(project)?.projectId).toBe(project.id);
    expect(workflowForProject(project)?.statuses).toEqual(shared.statuses);

    project = assignReusableWorkflow(project, null);
    expect(project.reusableWorkflowId).toBeUndefined();
    expect(workflowForProject(project)).toEqual(own);
  });

  it("canonicalises a built-in spelling but refuses a case-only custom conflict", () => {
    const shaped = shapeReusableWorkflow({ name: "Frontend", statuses: { refining: PLAN } });
    expect(Object.keys(shaped.statuses)).toEqual(["Refining"]);

    const p = applyProjectUpdate(project, { customStatuses: [{ name: "review" }] });
    saveProject(p);
    const shared = setReusableWorkflow({
      name: "Frontend",
      statuses: { Review: { kind: "agent", skill: "plan-issue", next: ["Done"] } },
    }).workflow;
    expect(() => assignReusableWorkflow(getProject(p.id) as Project, shared.id)).toThrow(/has the status "review".*uses "Review"/);
    expect(getProject(p.id)?.reusableWorkflowId).toBeUndefined();
  });

  it("resolves a dangling pointer to nothing but still counts as a workflow for jobs", () => {
    const shared = reusable();
    project = assignReusableWorkflow(project, shared.id);
    writeFileSync(path.join(dir, "workflows.json"), JSON.stringify({ workflows: [] }));

    expect(workflowForProject(getProject(project.id))).toBeUndefined();
    setDefaults({ issuesEnabled: true, workflowsEnabled: true });
    expect(issueRunsWorkflow({ projectId: project.id })).toBe(true);
  });

  it("refuses to delete one that a project uses", () => {
    const shared = reusable();
    project = assignReusableWorkflow(project, shared.id);

    expect(() => deleteReusableWorkflow(shared.id)).toThrow(/used by Cockpit/);
    expect(getReusableWorkflow(shared.id)).toBeDefined();

    assignReusableWorkflow(getProject(project.id) as Project, null);
    expect(deleteReusableWorkflow(shared.id)).toBe(true);
    expect(loadReusableWorkflows()).toEqual([]);
  });

  it("preserves both kinds through every writer", () => {
    const shared = reusable();
    setProjectWorkflow(project, { statuses: RULES });
    expect(loadReusableWorkflows().map((w) => w.id)).toEqual([shared.id]);

    deleteWorkflow(project.id);
    expect(loadReusableWorkflows().map((w) => w.id)).toEqual([shared.id]);
    expect(loadWorkflows()).toEqual([]);

    setProjectWorkflow(project, { statuses: RULES });
    expect(getReusableWorkflow(shared.id)).toBeDefined();
    expect(loadWorkflows().map((w) => w.projectId)).toEqual([project.id]);
  });

  it("applies a project patch and a source change in one prepared project", () => {
    const shared = reusable();
    const next = prepareProjectUpdate(project, { name: "Cockpit Two" }, shared.id);
    expect(next.name).toBe("Cockpit Two");
    expect(next.reusableWorkflowId).toBe(shared.id);
    expect(next.customStatuses?.map((s) => s.name)).toContain("Triage");

    const detached = prepareProjectUpdate(next, { customStatuses: [] }, null);
    expect(detached.reusableWorkflowId).toBeUndefined();
    expect(detached.customStatuses).toEqual([]);
  });

  it("refuses to change the rules of a shared project's own workflow", () => {
    const shared = reusable();
    project = assignReusableWorkflow(project, shared.id);
    expect(() => setProjectWorkflow(getProject(project.id) as Project, { statuses: RULES })).toThrow(/uses the reusable workflow/);
  });
});

describe("more than one workflow", () => {
  const ONBOARDING = {
    Onboarding: { kind: "agent", skill: "onboard-supplier", next: ["Validation"] },
    Validation: { kind: "agent", skill: "check-supplier", next: ["Done", "Onboarding"] },
  };
  const fresh = () => getProject(project.id) as Project;
  const names = () => projectWorkflows(fresh()).map((w) => w.name);

  it("gives the first workflow the main place and the next ones an id", () => {
    const first = addProjectWorkflow(project, { name: "Feature", statuses: RULES });
    expect(first.workflow).toMatchObject({ projectId: project.id, name: "Feature" });
    expect(first.workflow.id).toBeUndefined();
    expect(workflowForProject(fresh())).toEqual(first.workflow);

    const second = addProjectWorkflow(fresh(), { name: " Supplier onboarding ", maxParallel: 1, statuses: ONBOARDING });
    expect(second.workflow).toMatchObject({ name: "Supplier onboarding", maxParallel: 1 });
    expect(second.workflow.id).toMatch(/^[0-9a-f-]{36}$/);
    // Its statuses are on the board, and the main workflow is as it was.
    expect(second.added).toEqual(["Onboarding", "Validation"]);
    expect(fresh().customStatuses).toEqual([{ name: "Onboarding" }, { name: "Validation" }]);
    expect(workflowForProject(fresh())).toEqual(first.workflow);
    expect(names()).toEqual(["Feature", "Supplier onboarding"]);
  });

  it("calls a main workflow Main until it is named", () => {
    setProjectWorkflow(project, { statuses: RULES });
    expect(names()).toEqual(["Main"]);
    setProjectWorkflow(fresh(), { name: "Feature" });
    expect(names()).toEqual(["Feature"]);
    // Changing something else keeps it.
    setProjectWorkflow(fresh(), { enabled: false });
    expect(workflowForProject(fresh())).toMatchObject({ name: "Feature", enabled: false });
  });

  it("changes the one that is named, in its place, and leaves the rest", () => {
    setProjectWorkflow(project, { statuses: RULES });
    const a = addProjectWorkflow(fresh(), { name: "Investigation", statuses: { Investigating: { ...PLAN, next: ["Done"] } } }).workflow;
    addProjectWorkflow(fresh(), { name: "Supplier onboarding", statuses: ONBOARDING });
    const changed = setProjectWorkflow(fresh(), { name: "Look into it", statuses: { Investigating: null, Digging: IMPLEMENT } }, a.id);
    expect(changed.workflow).toMatchObject({ id: a.id, name: "Look into it", createdAt: a.createdAt });
    expect(Object.keys(changed.workflow.statuses)).toEqual(["Digging"]);
    expect(names()).toEqual(["Main", "Look into it", "Supplier onboarding"]);
    expect(Object.keys(workflowForProject(fresh())?.statuses ?? {})).toEqual(Object.keys(RULES));
    expect(() => setProjectWorkflow(fresh(), {}, "nope")).toThrow(/has no such workflow/);
  });

  it("refuses a name that is taken, missing or too long", () => {
    setProjectWorkflow(project, { statuses: RULES });
    expect(() => addProjectWorkflow(fresh(), { name: "main" })).toThrow('Cockpit already has a workflow called "Main"');
    addProjectWorkflow(fresh(), { name: "Investigation" });
    expect(() => addProjectWorkflow(fresh(), { name: "INVESTIGATION" })).toThrow(/already has a workflow called "Investigation"/);
    expect(() => setProjectWorkflow(fresh(), { name: "investigation" })).toThrow(/already has/);
    expect(() => addProjectWorkflow(fresh(), { name: " " })).toThrow(/name is required/);
    expect(() => addProjectWorkflow(fresh(), { name: "x".repeat(61) })).toThrow(/60 characters/);
    // Its own name, spelt differently, is a rename and not a clash.
    const id = projectWorkflows(fresh())[1].id;
    expect(setProjectWorkflow(fresh(), { name: "investigation" }, id).workflow.name).toBe("investigation");
  });

  it("keeps names apart from a main workflow that is set aside, or not made yet", () => {
    // Its own main one comes back when the reusable one standing in for it goes.
    setProjectWorkflow(project, { name: "Feature", statuses: RULES });
    const shared = setReusableWorkflow({ name: "Frontend", statuses: { Refining: PLAN } }).workflow;
    assignReusableWorkflow(fresh(), shared.id);
    expect(() => addProjectWorkflow(fresh(), { name: "feature" })).toThrow('Cockpit already has a workflow called "Feature"');
    const { id } = addProjectWorkflow(fresh(), { name: "Investigation" }).workflow;
    expect(() => setProjectWorkflow(fresh(), { name: "Feature" }, id)).toThrow(/already has a workflow called "Feature"/);
    assignReusableWorkflow(fresh(), null);
    expect(names()).toEqual(["Feature", "Investigation"]);

    // With no main one, another can be called Main, and then a main one needs a name.
    deleteWorkflow(project.id);
    setProjectWorkflow(fresh(), { name: "Main" }, id);
    expect(() => setProjectWorkflow(fresh(), { statuses: RULES })).toThrow(/already has a workflow called "Main"/);
    setProjectWorkflow(fresh(), { name: "Feature", statuses: RULES });
    expect(names()).toEqual(["Feature", "Main"]);
  });

  it("sends an issue through the workflow it names, the main one, or none when that is gone", () => {
    setProjectWorkflow(project, { statuses: RULES });
    const { id } = addProjectWorkflow(fresh(), { name: "Supplier onboarding", statuses: ONBOARDING }).workflow;
    const through = (workflowId?: string) => workflowForIssue({ projectId: project.id, workflowId })?.name ?? null;
    expect(workflowForIssue({ projectId: project.id })?.statuses).toEqual(workflowForProject(fresh())?.statuses);
    expect(through(id)).toBe("Supplier onboarding");
    expect(through("gone")).toBeNull();
    expect(workflowForIssue({ projectId: "nope" })).toBeUndefined();

    setDefaults({ issuesEnabled: true, workflowsEnabled: true });
    setProjectWorkflow(fresh(), { enabled: false }, id);
    expect(issueRunsWorkflow({ projectId: project.id })).toBe(true);
    expect(issueRunsWorkflow({ projectId: project.id, workflowId: id })).toBe(false);
    // One that is named and gone is still claimed, so no old job starts on it.
    expect(issueRunsWorkflow({ projectId: project.id, workflowId: "gone" })).toBe(true);
  });

  it("finds one by id or by name, and says which there are", () => {
    expect(() => findProjectWorkflow(project, "Main")).toThrow("Cockpit has no workflow yet");
    setProjectWorkflow(project, { statuses: RULES });
    const { id } = addProjectWorkflow(fresh(), { name: "Supplier onboarding" }).workflow;
    expect(findProjectWorkflow(fresh(), "supplier ONBOARDING").id).toBe(id);
    expect(findProjectWorkflow(fresh(), id as string).name).toBe("Supplier onboarding");
    expect(findProjectWorkflow(fresh(), "main").id).toBeUndefined();
    expect(() => findProjectWorkflow(fresh(), "Refactor")).toThrow(
      'Cockpit has no workflow called "Refactor". It has: Main, Supplier onboarding',
    );
    expect(issueWorkflow(fresh(), "Supplier onboarding")).toEqual({ id, name: "Supplier onboarding" });
    for (const none of [undefined, null, "", "Main"]) expect(issueWorkflow(fresh(), none)).toEqual({ name: "Main" });
    expect(() => issueWorkflow(fresh(), 4)).toThrow(/name or id/);

    const issue = { projectId: project.id } as Issue;
    expect(issueWorkflowChange(issue, id)).toEqual({ from: "Main", to: { id, name: "Supplier onboarding" } });
    expect(issueWorkflowChange({ ...issue, workflowId: id }, null)).toEqual({ from: "Supplier onboarding", to: { name: "Main" } });
    expect(issueWorkflowChange({ ...issue, workflowId: "gone" }, null).from).toBe("a removed workflow");
    expect(() => issueWorkflowChange({ projectId: "nope" } as Issue, null)).toThrow(/Unknown project/);

    // Without a main one, the choice that is left is none at all.
    deleteWorkflow(project.id);
    expect(issueWorkflowChange({ ...issue, workflowId: id }, null)).toEqual({ from: "Supplier onboarding", to: { name: "No workflow" } });
  });

  it("removes one without touching the others, and all of them with the project", () => {
    setProjectWorkflow(project, { statuses: RULES });
    const { id } = addProjectWorkflow(fresh(), { name: "Investigation" }).workflow;
    addProjectWorkflow(fresh(), { name: "Supplier onboarding" });
    expect(deleteWorkflow(project.id, id)).toBe(true);
    expect(deleteWorkflow(project.id, id)).toBe(false);
    expect(names()).toEqual(["Main", "Supplier onboarding"]);
    // Without its main one, the project keeps the others.
    expect(deleteWorkflow(project.id)).toBe(true);
    expect(names()).toEqual(["Supplier onboarding"]);
    expect(workflowForProject(fresh())).toBeUndefined();
    deleteProjectWorkflows(project.id);
    expect(loadWorkflows()).toEqual([]);
  });

  it("keeps every status any of them names on the board", () => {
    setProjectWorkflow(project, { statuses: RULES });
    addProjectWorkflow(fresh(), { name: "Supplier onboarding", statuses: ONBOARDING });
    const without = applyProjectUpdate(fresh(), { customStatuses: [{ name: "Validation" }] });
    expect(() => assertProjectKeepsWorkflowStatuses(without)).toThrow(
      `Cockpit's "Supplier onboarding" workflow uses the status "Onboarding"`,
    );
    expect(() => assertProjectKeepsWorkflowStatuses(applyProjectUpdate(fresh(), { disabledStatuses: ["Refining"] }))).toThrow(
      `Cockpit's workflow uses the status "Refining"`,
    );
  });

  describe("with a reusable one beside the main one", () => {
    const share = (name = "Investigation") =>
      setReusableWorkflow({ name, statuses: { Investigating: { ...PLAN, next: ["Done"] } } }).workflow;

    it("adds its statuses, is used by the project, and comes off it", () => {
      setProjectWorkflow(project, { statuses: RULES });
      const shared = share();
      addReusableWorkflow(fresh(), shared.id);
      expect(names()).toEqual(["Main", "Investigation"]);
      expect(fresh().customStatuses).toEqual([{ name: "Investigating" }]);
      expect(workflowForIssue({ projectId: project.id, workflowId: shared.id })).toMatchObject({ id: shared.id, name: "Investigation" });

      // A change to it reaches this project's board, and it cannot be removed while in use.
      const changed = setReusableWorkflow({ id: shared.id, statuses: { Findings: { kind: "human", next: ["Done"] } } });
      expect(changed.projects).toMatchObject([{ id: project.id, added: ["Findings"] }]);
      expect(() => deleteReusableWorkflow(shared.id)).toThrow(/used by Cockpit/);
      expect(() => setProjectWorkflow(fresh(), {}, shared.id)).toThrow(/is a reusable workflow/);
      expect(() => addReusableWorkflow(fresh(), shared.id)).toThrow('Cockpit already uses "Investigation"');

      expect(deleteWorkflow(project.id, shared.id)).toBe(true);
      expect(fresh()).not.toHaveProperty("extraReusableWorkflowIds");
      expect(names()).toEqual(["Main"]);
      expect(deleteReusableWorkflow(shared.id)).toBe(true);
    });

    it("becomes the main one of a project with none, and is not listed twice when it is made the main one", () => {
      const shared = share();
      expect(addReusableWorkflow(project, shared.id).reusableWorkflowId).toBe(shared.id);
      assignReusableWorkflow(fresh(), null);

      setProjectWorkflow(fresh(), { statuses: RULES });
      addReusableWorkflow(fresh(), shared.id);
      assignReusableWorkflow(fresh(), shared.id);
      expect(names()).toEqual(["Investigation"]);
      // An issue given it before still goes through it.
      expect(workflowForIssue({ projectId: project.id, workflowId: shared.id })?.name).toBe("Investigation");
    });

    it("refuses one whose name the project already has, or that does not exist", () => {
      setProjectWorkflow(project, { statuses: RULES });
      addProjectWorkflow(fresh(), { name: "investigation" });
      const shared = share();
      expect(() => addReusableWorkflow(fresh(), shared.id)).toThrow(/already has a workflow called "investigation"/);
      expect(() => assignReusableWorkflow(fresh(), shared.id)).toThrow(/already has a workflow called "investigation"/);
      expect(() => addReusableWorkflow(fresh(), "nope")).toThrow(/does not exist/);
    });

    it("cannot be renamed to what a project using it calls another of its workflows", () => {
      setProjectWorkflow(project, { name: "Feature", statuses: RULES });
      const shared = share();
      addReusableWorkflow(fresh(), shared.id);
      expect(() => setReusableWorkflow({ id: shared.id, name: "feature" })).toThrow('Cockpit already has a workflow called "Feature"');
      expect(getReusableWorkflow(shared.id)?.name).toBe("Investigation");
      expect(setReusableWorkflow({ id: shared.id, name: "investigation" }).workflow.name).toBe("investigation");
      expect(names()).toEqual(["Feature", "investigation"]);
    });

    it("goes to nothing when it is gone from the file", () => {
      setProjectWorkflow(project, { statuses: RULES });
      saveProject({ ...fresh(), extraReusableWorkflowIds: ["gone"] });
      expect(projectWorkflows(fresh())[1]).toEqual({ id: "gone", name: "Removed workflow", reusableId: "gone" });
      expect(workflowForIssue({ projectId: project.id, workflowId: "gone" })).toBeUndefined();
    });
  });
});
