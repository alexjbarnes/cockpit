// The workflow routes: a project's workflow, read and changed, and reading and
// steering an issue's place in it.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth", () => ({
  validateSession: (token: string) => token === "valid",
}));

const { engineRef } = vi.hoisted(() => ({ engineRef: { current: null as unknown } }));
vi.mock("@/server/singleton", () => ({
  getWorkflowEngine: () => engineRef.current,
}));

import { setDefaults } from "@/server/defaults";
import { buildIssue, buildProject, getIssue, getProject, saveIssue, saveProject } from "@/server/issue-storage";
import {
  assignReusableWorkflow,
  loadReusableWorkflows,
  loadWorkflowRuns,
  saveWorkflowRun,
  setProjectWorkflow,
  setReusableWorkflow,
  workflowForProject,
} from "@/server/workflow-storage";
import type { Issue, Project } from "@/types";

let dir: string;
let prevConfigDir: string | undefined;

function fakeEngine() {
  return {
    kick: vi.fn(),
    discard: vi.fn(),
    forget: vi.fn(),
    liveRun: vi.fn((_key: string): { id: string } | undefined => undefined),
    retry: vi.fn((key: string) => ({ key, status: "Refining" })),
    stopRun: vi.fn((key: string) => ({ id: "run-1", issueKey: key, status: "stopped" })),
    question: vi.fn((_key: string): { sessionId: string; requestId: string; input: string; at: number } | undefined => undefined),
    answer: vi.fn((_key: string, _requestId: string, _answers: Record<string, string>) => {}),
    tellable: vi.fn((_key: string) => false),
    tell: vi.fn((_key: string, _text: string) => Promise.resolve()),
    activity: vi.fn(() => ({ enabled: true, paused: false, slots: { used: 0, max: 2 }, running: [], queued: [], attention: [] })),
  };
}

let engine: ReturnType<typeof fakeEngine>;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "cockpit-wfroutes-"));
  mkdirSync(path.join(dir, "repo"));
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = dir;
  setDefaults({ issuesEnabled: true, workflowsEnabled: true });
  engine = fakeEngine();
  engineRef.current = engine;
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

function req(url: string, init: { method?: string; body?: unknown; auth?: boolean } = {}): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method: init.method,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    headers: { ...(init.auth === false ? {} : { cookie: "cockpit_session=valid" }), "content-type": "application/json" },
  });
}

const id = (value: string) => ({ params: Promise.resolve({ id: value }) });
const key = (value: string) => ({ params: Promise.resolve({ key: value }) });

const RULES = {
  Refining: { kind: "agent", skill: "plan-issue", next: ["Plan Review"] },
};

function skill(name: string): void {
  const where = path.join(dir, "repo", ".claude", "skills", name);
  mkdirSync(where, { recursive: true });
  writeFileSync(path.join(where, "SKILL.md"), `---\nname: ${name}\ndescription: Does ${name}.\n---\nDo it.\n`);
}

function makeProject(over: Partial<Project> = {}): Project {
  const project = { ...buildProject({ name: "Cockpit", prefix: "CK", repoPath: path.join(dir, "repo") }), ...over };
  saveProject(project);
  return project;
}

function makeIssue(project: Project, status: string, over: Partial<Issue> = {}): Issue {
  const issue = { ...buildIssue({ projectId: project.id, title: "Widget" }, { kind: "user" }), ...over, status };
  saveIssue(issue);
  return issue;
}

describe("/api/workflows", () => {
  it("lists every project that is not archived, with its workflow or none", async () => {
    const { GET } = await import("@/app/api/workflows/route");
    const project = makeProject();
    setProjectWorkflow(project, { statuses: RULES });
    makeProject({ id: "p2", prefix: "BR", name: "Bare", repoPath: undefined });
    makeProject({ id: "p3", prefix: "OLD", name: "Old", archived: true });
    const body = await (await GET(req("/api/workflows"))).json();
    expect(body.projects).toMatchObject([
      { id: project.id, name: "Cockpit", prefix: "CK", repoPath: path.join(dir, "repo"), workflow: { enabled: true, statuses: RULES } },
      { id: "p2", name: "Bare", repoPath: null, workflow: null },
    ]);
    expect((await GET(req("/api/workflows", { auth: false }))).status).toBe(401);
  });
});

describe("/api/projects/[id]/workflow", () => {
  it("answers with the workflow, the project's statuses in board order, its skills and what is in the way", async () => {
    const { GET } = await import("@/app/api/projects/[id]/workflow/route");
    skill("plan-issue");
    const project = makeProject({ customStatuses: [{ name: "Validation" }], statusOrder: ["Validation"], baseBranch: "next" });
    const none = await (await GET(req(`/api/projects/${project.id}/workflow`), id(project.id))).json();
    expect(none).toMatchObject({
      project: { id: project.id, name: "Cockpit", prefix: "CK", baseBranch: "next" },
      workflow: null,
      skills: [{ name: "plan-issue", description: "Does plan-issue.", path: ".claude/skills/plan-issue/SKILL.md" }],
      problems: [],
    });
    expect(none.statuses.slice(0, 3)).toEqual(["Validation", "Backlog", "Needs Detail"]);

    setProjectWorkflow(project, { statuses: { ...RULES, Validation: { kind: "agent", skill: "validate-issue", next: ["Done"] } } });
    const some = await (await GET(req(`/api/projects/${project.id}/workflow`), id(project.id))).json();
    expect(some.workflow.statuses.Refining).toMatchObject({ skill: "plan-issue" });
    expect(some.problems).toEqual([expect.stringContaining('"Validation" runs the skill "validate-issue", which is not in the repo')]);

    expect((await GET(req("/api/projects/nope/workflow"), id("nope"))).status).toBe(404);
    expect((await GET(req(`/api/projects/${project.id}/workflow`, { auth: false }), id(project.id))).status).toBe(401);
  });

  it("says when the project has nowhere to read skills from", async () => {
    const { GET } = await import("@/app/api/projects/[id]/workflow/route");
    const bare = makeProject({ repoPath: undefined });
    expect((await (await GET(req(`/api/projects/${bare.id}/workflow`), id(bare.id))).json()).problems[0]).toContain("no repo path");
    const lost = makeProject({ id: "p2", prefix: "LO", name: "Lost", repoPath: path.join(dir, "gone") });
    const body = await (await GET(req(`/api/projects/${lost.id}/workflow`), id(lost.id))).json();
    expect(body.problems[0]).toContain("does not exist");
    expect(body.skills).toEqual([]);
  });

  it("creates the workflow, changes it, adds the statuses it names and wakes the engine", async () => {
    const { PUT } = await import("@/app/api/projects/[id]/workflow/route");
    const project = makeProject();
    const put = (body: unknown) => PUT(req(`/api/projects/${project.id}/workflow`, { method: "PUT", body }), id(project.id));

    const made = await put({ statuses: { ...RULES, Triage: { kind: "human", next: ["Backlog"] } }, maxParallel: 3, createdAt: 1 });
    expect(made.status).toBe(200);
    const body = await made.json();
    expect(body.workflow).toMatchObject({ projectId: project.id, enabled: true, maxParallel: 3 });
    expect(body.workflow.createdAt).not.toBe(1);
    expect(body.addedStatuses).toEqual(["Triage"]);
    // The view that comes back already has the status on the board.
    expect(body.statuses).toContain("Triage");
    expect(getProject(project.id)?.customStatuses).toEqual([{ name: "Triage" }]);
    expect(engine.kick).toHaveBeenCalledTimes(1);

    // Merged by name unless it is said to be the whole thing.
    const merged = await (await put({ enabled: false, statuses: { Triage: null } })).json();
    expect(merged.workflow.enabled).toBe(false);
    expect(Object.keys(merged.workflow.statuses)).toEqual(["Refining"]);
    const replaced = await (await put({ replace: true, statuses: { "Code Review": { kind: "human" } } })).json();
    expect(Object.keys(replaced.workflow.statuses)).toEqual(["Code Review"]);

    const refused = await put({ statuses: { Refining: { kind: "agent", skill: "plan-issue", next: [] } } });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/at least one status/);
    expect((await PUT(req(`/api/projects/${project.id}/workflow`, { method: "PUT" }), id(project.id))).status).toBe(400);
    expect((await PUT(req("/api/projects/nope/workflow", { method: "PUT", body: {} }), id("nope"))).status).toBe(404);
    expect((await PUT(req(`/api/projects/${project.id}/workflow`, { method: "PUT", body: {}, auth: false }), id(project.id))).status).toBe(
      401,
    );
  });

  it("removes the workflow, having the engine stop its runs first", async () => {
    const { DELETE } = await import("@/app/api/projects/[id]/workflow/route");
    const project = makeProject();
    setProjectWorkflow(project, { statuses: RULES });
    expect((await DELETE(req(`/api/projects/${project.id}/workflow`, { method: "DELETE" }), id(project.id))).status).toBe(200);
    expect(engine.forget).toHaveBeenCalledWith(project.id);
    expect(workflowForProject(project)).toBeUndefined();
    expect((await DELETE(req("/api/projects/nope/workflow", { method: "DELETE" }), id("nope"))).status).toBe(404);
    expect((await DELETE(req(`/api/projects/${project.id}/workflow`, { method: "DELETE", auth: false }), id(project.id))).status).toBe(401);
  });
});

describe("a project with a workflow", () => {
  it("keeps the statuses its workflow names", async () => {
    const { PUT } = await import("@/app/api/projects/[id]/route");
    const project = makeProject();
    setProjectWorkflow(project, { statuses: { Triage: { kind: "human", next: ["Backlog"] } } });
    const put = (body: unknown) => PUT(req(`/api/projects/${project.id}`, { method: "PUT", body }), id(project.id));

    const removed = await put({ customStatuses: [] });
    expect(removed.status).toBe(400);
    expect((await removed.json()).error).toMatch(/workflow uses the status "Triage"/);
    const hidden = await put({ disabledStatuses: ["Backlog"] });
    expect(hidden.status).toBe(400);
    // Anything else about it is still its own to change, and may be what an agent was waiting for.
    expect((await put({ baseBranch: "next" })).status).toBe(200);
    expect(getProject(project.id)).toMatchObject({ baseBranch: "next", customStatuses: [{ name: "Triage" }] });
    expect(engine.kick).toHaveBeenCalled();
  });

  it("takes its workflow with it when it is deleted", async () => {
    const { DELETE } = await import("@/app/api/projects/[id]/route");
    const project = makeProject();
    setProjectWorkflow(project, { statuses: RULES });
    expect((await DELETE(req(`/api/projects/${project.id}`, { method: "DELETE" }), id(project.id))).status).toBe(200);
    expect(engine.forget).toHaveBeenCalledWith(project.id);
    expect(workflowForProject(project)).toBeUndefined();
    expect((await DELETE(req("/api/projects/nope", { method: "DELETE" }), id("nope"))).status).toBe(404);
  });
});

describe("/api/workflows/activity", () => {
  it("answers with what the engine reports", async () => {
    const { GET } = await import("@/app/api/workflows/activity/route");
    expect(await (await GET(req("/api/workflows/activity"))).json()).toMatchObject({ enabled: true, slots: { used: 0, max: 2 } });
    expect((await GET(req("/api/workflows/activity", { auth: false }))).status).toBe(401);
    engineRef.current = null;
    expect((await GET(req("/api/workflows/activity"))).status).toBe(503);
  });
});

describe("/api/issues/[key]/workflow", () => {
  it("says what happens at each status, what is running on the issue and what has run", async () => {
    const { GET } = await import("@/app/api/issues/[key]/workflow/route");
    skill("plan-issue");
    const project = makeProject();
    setProjectWorkflow(project, {
      statuses: { ...RULES, Implementation: { kind: "agent", skill: "implement-issue", next: ["Done"] } },
    });
    const issue = makeIssue(project, "Refining", { attention: { workStatus: "Refining", reason: "It broke", at: 5 } });
    saveWorkflowRun({
      id: "run-1",
      workStatus: "Refining",
      skill: "plan-issue",
      issueKey: issue.key,
      projectId: project.id,
      sessionId: "sess",
      status: "failure",
      startedAt: 1,
      from: "Refining",
      toolsUsed: [{ name: "Read", input: "", output: "", timestamp: 1 }],
      messageCount: 2,
      cwd: "/repo",
    });
    engine.liveRun.mockReturnValue({ id: "run-2" });

    const body = await (await GET(req(`/api/issues/${issue.key}/workflow`), key(issue.key))).json();
    expect(body).toMatchObject({
      workflow: {
        enabled: true,
        statuses: { Refining: { kind: "agent", skill: "plan-issue" } },
      },
      active: true,
      liveRunId: "run-2",
      attention: { reason: "It broke" },
      // One agent's skill is in the repo; the other's is not.
      missingSkills: ["Implementation"],
      runs: [{ id: "run-1", status: "failure", toolCount: 1 }],
    });
    expect(body.order.slice(0, 4)).toEqual(["Backlog", "Needs Detail", "Refine Ready", "Refining"]);
    expect(body.runs[0].toolsUsed).toBeUndefined();
  });

  it("says so when the project has no workflow, has no repo, or nothing is live", async () => {
    const { GET } = await import("@/app/api/issues/[key]/workflow/route");
    const bare = makeProject({ repoPath: undefined });
    const loose = makeIssue(bare, "Backlog");
    expect(await (await GET(req(`/api/issues/${loose.key}/workflow`), key(loose.key))).json()).toEqual({ workflow: null });

    setProjectWorkflow(bare, { statuses: RULES });
    const issue = makeIssue(bare, "Done");
    setDefaults({ workflowsEnabled: false });
    engineRef.current = null;
    expect(await (await GET(req(`/api/issues/${issue.key}/workflow`), key(issue.key))).json()).toMatchObject({
      active: false,
      liveRunId: null,
      attention: null,
      // With no repo there is nothing to compare against: the page says that instead.
      missingSkills: [],
      runs: [],
    });
    expect((await GET(req("/api/issues/NOPE-1/workflow"), key("NOPE-1"))).status).toBe(404);
    expect((await GET(req(`/api/issues/${issue.key}/workflow`, { auth: false }), key(issue.key))).status).toBe(401);
  });
});

describe("/api/issues/[key]/workflow, for a run that is asking or an engine that is paused", () => {
  it("carries the open question, whether a message can be sent, and whether the engine is paused", async () => {
    const { GET } = await import("@/app/api/issues/[key]/workflow/route");
    const project = makeProject();
    setProjectWorkflow(project, { statuses: RULES });
    const issue = makeIssue(project, "Refining");
    const read = async () => (await GET(req(`/api/issues/${issue.key}/workflow`), key(issue.key))).json();

    expect(await read()).toMatchObject({ paused: false, tellable: false, question: null });

    setDefaults({ workflowsPaused: true });
    engine.tellable.mockReturnValue(true);
    engine.question.mockReturnValue({ sessionId: "s1", requestId: "q1", input: "{}", at: 7 });
    expect(await read()).toMatchObject({ paused: true, tellable: true, question: { requestId: "q1", input: "{}", at: 7 } });
    setDefaults({ workflowsPaused: false });
  });
});

describe("/api/issues/[key]/run, answering and telling", () => {
  const post = async (body: unknown, auth = true) => {
    const { POST } = await import("@/app/api/issues/[key]/run/route");
    return POST(req("/api/issues/CK-1/run", { method: "POST", body, auth }), key("CK-1"));
  };

  it("answers a question through the engine", async () => {
    const res = await post({ action: "answer", requestId: "q1", answers: { "Which?": "A" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(engine.answer).toHaveBeenCalledWith("CK-1", "q1", { "Which?": "A" });
  });

  it("refuses an answer of the wrong shape before the engine is asked", async () => {
    for (const body of [
      { action: "answer" },
      { action: "answer", requestId: 1, answers: {} },
      { action: "answer", requestId: "q1" },
      { action: "answer", requestId: "q1", answers: null },
      { action: "answer", requestId: "q1", answers: ["A"] },
      { action: "answer", requestId: "q1", answers: { "Which?": 3 } },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("requestId and answers are required");
    }
    expect(engine.answer).not.toHaveBeenCalled();
  });

  it("passes on the engine's refusal of an answer, and needs a login", async () => {
    engine.answer.mockImplementationOnce(() => {
      throw new Error("That question is no longer open");
    });
    const res = await post({ action: "answer", requestId: "q1", answers: {} });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("That question is no longer open");
    expect((await post({ action: "answer", requestId: "q1", answers: {} }, false)).status).toBe(401);
  });

  it("sends a message through the engine, waiting for it", async () => {
    const res = await post({ action: "tell", text: "hello" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(engine.tell).toHaveBeenCalledWith("CK-1", "hello");
  });

  it("refuses a message of the wrong shape, passes on the engine's refusal, and needs a login", async () => {
    for (const body of [{ action: "tell" }, { action: "tell", text: 4 }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("text is required");
    }
    expect(engine.tell).not.toHaveBeenCalled();
    engine.tell.mockRejectedValueOnce(new Error("Answer its question first"));
    const refused = await post({ action: "tell", text: "hi" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("Answer its question first");
    expect((await post({ action: "tell", text: "hi" }, false)).status).toBe(401);
  });

  it("names every action in its refusal of an unknown one", async () => {
    const res = await post({ action: "dance" });
    expect((await res.json()).error).toBe('action must be "retry", "stop", "answer" or "tell"');
  });
});

describe("/api/issues/[key]/run", () => {
  it("retries and stops through the engine, and passes on its refusals", async () => {
    const { POST } = await import("@/app/api/issues/[key]/run/route");
    expect(
      await (await POST(req("/api/issues/CK-1/run", { method: "POST", body: { action: "retry" } }), key("CK-1"))).json(),
    ).toMatchObject({
      issue: { key: "CK-1" },
    });
    expect(await (await POST(req("/api/issues/CK-1/run", { method: "POST", body: { action: "stop" } }), key("CK-1"))).json()).toMatchObject(
      {
        run: { status: "stopped" },
      },
    );
    engine.retry.mockImplementationOnce(() => {
      throw new Error("A run is already working on CK-1");
    });
    const refused = await POST(req("/api/issues/CK-1/run", { method: "POST", body: { action: "retry" } }), key("CK-1"));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("A run is already working on CK-1");
    expect((await POST(req("/api/issues/CK-1/run", { method: "POST", body: { action: "dance" } }), key("CK-1"))).status).toBe(400);
    expect((await POST(req("/api/issues/CK-1/run", { method: "POST" }), key("CK-1"))).status).toBe(400);
    expect((await POST(req("/api/issues/CK-1/run", { method: "POST", body: { action: "stop" }, auth: false }), key("CK-1"))).status).toBe(
      401,
    );
    engineRef.current = null;
    expect((await POST(req("/api/issues/CK-1/run", { method: "POST", body: { action: "stop" } }), key("CK-1"))).status).toBe(503);
  });
});

describe("deleting an issue", () => {
  it("stops the run working on it and removes its run history", async () => {
    const { DELETE } = await import("@/app/api/issues/[key]/route");
    const project = makeProject();
    const issue = makeIssue(project, "Refining");
    saveWorkflowRun({
      id: "run-1",
      workStatus: "Refining",
      skill: "plan-issue",
      issueKey: issue.key,
      projectId: project.id,
      sessionId: "sess",
      status: "running",
      startedAt: 1,
      from: "Refine Ready",
      toolsUsed: [],
      messageCount: 0,
      cwd: "/repo",
    });
    engine.liveRun.mockReturnValue({ id: "run-1" });
    engine.stopRun.mockImplementationOnce(() => {
      throw new Error("ended already");
    });

    expect((await DELETE(req(`/api/issues/${issue.key}`, { method: "DELETE" }), key(issue.key))).status).toBe(200);
    expect(engine.stopRun).toHaveBeenCalledWith(issue.key);
    // Its worktree is cleared while the issue can still say where it is.
    expect(engine.discard).toHaveBeenCalledWith(issue.key);
    expect(getIssue(issue.key)).toBeUndefined();
    expect(loadWorkflowRuns(issue.key)).toEqual([]);
  });
});

describe("reusable workflow routes", () => {
  it("lists, creates and reads a reusable workflow", async () => {
    const collection = await import("@/app/api/reusable-workflows/route");
    const created = await collection.POST(req("/api/reusable-workflows", { method: "POST", body: { name: "Frontend", statuses: RULES } }));
    expect(created.status).toBe(201);
    const body = await created.json();
    expect(body.workflow).toMatchObject({ kind: "reusable", name: "Frontend" });

    const all = await (await collection.GET(req("/api/reusable-workflows"))).json();
    expect(all.reusable).toMatchObject([{ name: "Frontend", usedBy: [] }]);
    expect((await collection.GET(req("/api/reusable-workflows", { auth: false }))).status).toBe(401);

    const one = await import("@/app/api/reusable-workflows/[id]/route");
    const view = await (await one.GET(req(`/api/reusable-workflows/${body.workflow.id}`), id(body.workflow.id))).json();
    expect(view.workflow.name).toBe("Frontend");
    expect(view.statuses).toContain("Refining");
    expect(view.usedBy).toEqual([]);
    expect((await one.GET(req("/x"), id("nope"))).status).toBe(404);
  });

  it("updates one, syncs a new status into its projects and refuses deletion while used", async () => {
    const shared = setReusableWorkflow({ name: "Frontend", statuses: RULES }).workflow;
    const project = makeProject();
    assignReusableWorkflow(project, shared.id);
    const one = await import("@/app/api/reusable-workflows/[id]/route");

    const updated = await one.PUT(
      req(`/api/reusable-workflows/${shared.id}`, {
        method: "PUT",
        body: { statuses: { Triage: { kind: "human", next: [] } } },
      }),
      id(shared.id),
    );
    expect(updated.status).toBe(200);
    const saved = await updated.json();
    expect(saved.projects).toMatchObject([{ id: project.id, name: "Cockpit", added: ["Triage"] }]);
    expect(getProject(project.id)?.customStatuses?.map((s) => s.name)).toContain("Triage");
    expect(engine.kick).toHaveBeenCalled();

    const refused = await one.DELETE(req(`/api/reusable-workflows/${shared.id}`, { method: "DELETE" }), id(shared.id));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain("Cockpit");

    assignReusableWorkflow(getProject(project.id) as Project, null);
    expect((await one.DELETE(req(`/api/reusable-workflows/${shared.id}`, { method: "DELETE" }), id(shared.id))).status).toBe(200);
    expect(loadReusableWorkflows()).toEqual([]);
  });

  it("assigns and clears through the project PUT, stopping its old runs", async () => {
    const shared = setReusableWorkflow({ name: "Frontend", statuses: RULES }).workflow;
    const project = makeProject();
    const { PUT } = await import("@/app/api/projects/[id]/route");

    const assigned = await PUT(
      req(`/api/projects/${project.id}`, { method: "PUT", body: { reusableWorkflowId: shared.id } }),
      id(project.id),
    );
    expect(assigned.status).toBe(200);
    const assignedBody = await assigned.json();
    expect(assignedBody.project.reusableWorkflowId).toBe(shared.id);
    expect(engine.forget).toHaveBeenCalledWith(project.id);
    expect(workflowForProject(getProject(project.id))?.statuses).toEqual(shared.statuses);

    const cleared = await PUT(req(`/api/projects/${project.id}`, { method: "PUT", body: { reusableWorkflowId: null } }), id(project.id));
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).project.reusableWorkflowId).toBeUndefined();
    expect(workflowForProject(getProject(project.id))).toBeUndefined();

    const bad = await PUT(req(`/api/projects/${project.id}`, { method: "PUT", body: { reusableWorkflowId: "nope" } }), id(project.id));
    expect(bad.status).toBe(400);
    expect(engine.forget).toHaveBeenCalledTimes(2);
  });

  it("refuses rule edits and removal while a project uses one", async () => {
    const shared = setReusableWorkflow({ name: "Frontend", statuses: RULES }).workflow;
    const project = makeProject();
    assignReusableWorkflow(project, shared.id);
    const route = await import("@/app/api/projects/[id]/workflow/route");

    const put = await route.PUT(req(`/api/projects/${project.id}/workflow`, { method: "PUT", body: { statuses: RULES } }), id(project.id));
    expect(put.status).toBe(400);
    expect((await put.json()).error).toContain("Frontend");

    const del = await route.DELETE(req(`/api/projects/${project.id}/workflow`, { method: "DELETE" }), id(project.id));
    expect(del.status).toBe(400);
    expect(engine.forget).not.toHaveBeenCalled();
  });

  it("drops a missing skill once the user has one", async () => {
    const project = makeProject();
    setProjectWorkflow(project, { statuses: RULES });
    const issue = makeIssue(project, "Refining");
    const route = await import("@/app/api/issues/[key]/workflow/route");

    const before = await (await route.GET(req(`/api/issues/${issue.key}/workflow`), key(issue.key))).json();
    expect(before.missingSkills).toEqual(["Refining"]);

    const claudeDir = process.env.CLAUDE_CONFIG_DIR as string;
    mkdirSync(path.join(claudeDir, "skills", "plan-issue"), { recursive: true });
    writeFileSync(path.join(claudeDir, "skills", "plan-issue", "SKILL.md"), "---\nname: plan-issue\n---\n");

    const after = await (await route.GET(req(`/api/issues/${issue.key}/workflow`), key(issue.key))).json();
    expect(after.missingSkills).toEqual([]);
  });
});
