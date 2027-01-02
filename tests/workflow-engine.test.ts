// The workflow engine against real issue and workflow storage in a tmpdir,
// with the session manager stood in for: which issues it picks up, in what
// order and how many at once, how an agent's work ends, and what becomes of
// an issue whose run did not end well.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/transcript", () => ({
  countTranscriptMessages: vi.fn(() => 0),
  turnState: vi.fn(() => "none"),
  readLastAssistantText: vi.fn(() => null),
  CONTINUATION_PROMPT: "Continue from where you left off.",
}));

vi.mock("@/server/inbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/inbox")>();
  return { ...actual, addInboxMessage: vi.fn() };
});

const { modelCheck } = vi.hoisted(() => ({ modelCheck: { result: { ok: true } as { ok: true } | { ok: false; reason: string } } }));
vi.mock("@/server/provider-catalog", () => ({
  checkJobModel: () => modelCheck.result,
}));

const { trusted } = vi.hoisted(() => ({ trusted: [] as string[] }));
vi.mock("@/server/workspace-trust", () => ({
  trustDirectory: (dir: string) => {
    trusted.push(dir);
    return true;
  },
}));

import { setDefaults } from "@/server/defaults";
import { addInboxMessage } from "@/server/inbox";
import {
  addIssueQuestions,
  answerIssueQuestions,
  applyIssueUpdate,
  applyProjectUpdate,
  buildIssue,
  buildProject,
  getIssue,
  getProject,
  saveIssue,
  saveProject,
} from "@/server/issue-storage";
import { setSessionPrefs } from "@/server/session-prefs";
import { readLastAssistantText, turnState } from "@/server/transcript";
import { buildRunPrompt, WORKFLOW_MAX_WORK_RUNS, WorkflowEngine } from "@/server/workflow-engine";
import {
  addProjectWorkflow,
  addReusableWorkflow,
  agentWork,
  assignReusableWorkflow,
  deleteWorkflow,
  loadWorkflowRuns,
  saveWorkflowRun,
  setProjectWorkflow,
  setReusableWorkflow,
} from "@/server/workflow-storage";
import type { Issue, IssueActor, Project, Workflow, WorkflowRun } from "@/types";
import { type FakeSession, makeSessions } from "./support/run-sessions";

let dir: string;
let repo: string;
let prevConfigDir: string | undefined;
let sm: ReturnType<typeof makeSessions>;
let engine: WorkflowEngine;
let project: Project;
let workflow: Workflow;

const USER: IssueActor = { kind: "user" };

const PLAN = { kind: "agent", skill: "plan-issue", next: ["Plan Review", "Needs Detail"] };
const BUILD = { kind: "agent", skill: "implement-issue", next: ["Code Review"] };
const GATE = {
  kind: "human",
  review: "plan",
  next: [
    { status: "Implementation", label: "Approve", role: "approve" },
    { status: "Refining", label: "Send back", role: "sendBack" },
  ],
};
/** Each stage is one status: an issue in it waits for an agent there. */
const RULES: Record<string, Record<string, unknown>> = {
  Refining: PLAN,
  "Plan Review": GATE,
  Implementation: BUILD,
};

/** The rules with the planning agent changed. */
const plan = (over: Record<string, unknown>) => ({ ...RULES, Refining: { ...PLAN, ...over } });
function skill(name: string, where: string = repo): void {
  mkdirSync(path.join(where, ".claude", "skills", name), { recursive: true });
  writeFileSync(path.join(where, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Does ${name}.\n---\nDo it.\n`);
}

function setup(rules: Record<string, unknown> = RULES, over: Record<string, unknown> = {}): void {
  project = buildProject({ name: "Cockpit", prefix: "CK", repoPath: repo });
  saveProject(project);
  workflow = setProjectWorkflow(project, { maxParallel: 5, statuses: rules, ...over }).workflow;
}

function makeIssue(status: string, over: Partial<Issue> = {}, into: Project = project): Issue {
  const issue = {
    ...buildIssue({ projectId: into.id, title: over.title ?? "Widget", description: "We need a widget." }, USER),
    ...over,
    status,
  };
  saveIssue(issue);
  return issue;
}

function moveAs(key: string, status: string, actor: IssueActor): void {
  const issue = getIssue(key) as Issue;
  saveIssue(applyIssueUpdate(issue, { status }, actor));
}

/** The actor a run's own session writes as. */
function runActor(key: string): IssueActor {
  const run = loadWorkflowRuns(key).at(-1) as WorkflowRun;
  return { kind: "workflow", workStatus: run.workStatus, skill: run.skill, runId: run.id, sessionId: run.sessionId };
}

function oldRun(issue: Issue, id: string, over: Partial<WorkflowRun> = {}): void {
  saveWorkflowRun({
    id,
    workStatus: "Implementation",
    skill: "implement-issue",
    issueKey: issue.key,
    projectId: project.id,
    sessionId: `o-${id}`,
    status: "success",
    startedAt: Date.now() - 1000,
    from: "Implementation",
    to: "Code Review",
    toolsUsed: [],
    messageCount: 1,
    cwd: repo,
    ...over,
  });
}

/** Let the engine's deferred look for work happen. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(turnState).mockReturnValue("none");
  trusted.length = 0;
  modelCheck.result = { ok: true };
  dir = mkdtempSync(path.join(tmpdir(), "cockpit-engine-"));
  repo = path.join(dir, "repo");
  mkdirSync(repo);
  skill("plan-issue");
  skill("implement-issue");
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = dir;
  setDefaults({ issuesEnabled: true, workflowsEnabled: true, workflowsPaused: false, workflowMaxParallel: 3 });
  sm = makeSessions();
  engine = new WorkflowEngine(sm as never);
});

afterEach(() => {
  engine.stop();
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("picking up an issue", () => {
  it("gives an issue in an agent's status a session, leaves it there and names the skill in the prompt", () => {
    setup(plan({ model: "opus", contextSize: "1m", thinkingLevel: "high", maxDurationMinutes: 45 }));
    const issue = makeIssue("Refining");
    engine.fill();

    expect(sm.sessions).toHaveLength(1);
    const session = sm.sessions[0];
    expect(session.cwd).toBe(repo);
    expect(trusted).toEqual([repo]);
    expect(session.name).toBe(`[${issue.key}] plan-issue`);
    expect(session.options).toMatchObject({
      bypassPermissions: true,
      sandbox: { enabled: false },
      workflowContext: { projectId: project.id, workStatus: "Refining", skill: "plan-issue", issueKey: issue.key, notifyProviders: [] },
    });
    expect(sm.setModel).toHaveBeenCalledWith("s1", "opus", "1m");
    expect(sm.setThinkingLevel).toHaveBeenCalledWith("s1", "high");

    const prompt = session.messages[0];
    expect(prompt).toContain(`workflow on issue ${issue.key},`);
    expect(prompt).toContain(`get_issue (key "${issue.key}")`);
    expect(prompt).toContain('run the "plan-issue" skill');
    expect(prompt).toContain(".claude/skills/plan-issue/SKILL.md");
    expect(prompt).toContain('- "Plan Review"');
    expect(prompt).toContain('- "Needs Detail"');
    expect(prompt).not.toContain("Code Review");

    // The issue stays where it is: the status is the stage, and its wait.
    expect(getIssue(issue.key)?.status).toBe("Refining");
    expect(loadWorkflowRuns(issue.key)).toMatchObject([
      { status: "running", workStatus: "Refining", skill: "plan-issue", sessionId: "s1", from: "Refining", model: "opus", cwd: repo },
    ]);
    expect(engine.liveRun(issue.key)?.sessionId).toBe("s1");

    // Looking again does not start a second run on it.
    engine.fill();
    expect(sm.sessions).toHaveLength(1);
  });

  it("leaves alone an issue waiting for a person, at no rule, or in a project with no workflow", () => {
    setup();
    makeIssue("Plan Review");
    makeIssue("Backlog");
    const bare = buildProject({ name: "Bare", prefix: "BR", repoPath: repo });
    saveProject(bare);
    makeIssue("Refining", {}, bare);
    engine.fill();
    expect(sm.sessions).toHaveLength(0);
  });

  it.each([
    ["workflows are off", () => setDefaults({ workflowsEnabled: false })],
    ["the issue tracker is off", () => setDefaults({ issuesEnabled: false })],
    ["workflows are paused", () => setDefaults({ workflowsPaused: true })],
    ["the workflow is switched off", () => setProjectWorkflow(project, { enabled: false })],
    ["the project is archived", () => saveProject(applyProjectUpdate(project, { archived: true }))],
    ["the project's workflow is removed", () => deleteWorkflow(project.id)],
  ])("starts nothing while %s", (_name, change) => {
    setup();
    makeIssue("Refining");
    change();
    engine.fill();
    expect(sm.sessions).toHaveLength(0);
  });

  it("holds an issue it cannot start, and says why", () => {
    setup();
    saveProject(applyProjectUpdate(project, { repoPath: path.join(dir, "gone") }));
    const noRepo = makeIssue("Refining");
    engine.fill();
    expect(sm.sessions).toHaveLength(0);
    // Held where it is, with the reason on it.
    expect(getIssue(noRepo.key)).toMatchObject({
      status: "Refining",
      attention: { workStatus: "Refining", reason: expect.stringContaining("no repository folder") },
    });
    expect(addInboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `${noRepo.key} needs you: Refining`,
        priority: "warning",
        // Notify is off for the status, so the inbox entry is written without
        // naming any provider; undefined would push to every enabled one.
        notifyProviders: [],
        body: expect.stringContaining(`(/issues/${noRepo.key}#workflow)`),
        // A push about it opens the issue at its Workflow card.
        url: `/issues/${noRepo.key}#workflow`,
      }),
    );
    // Held: it is not tried again on the next look.
    engine.fill();
    expect(addInboxMessage).toHaveBeenCalledTimes(1);

    // Retrying something held lets it go again.
    saveProject(applyProjectUpdate(project, { repoPath: repo }));
    expect(engine.retry(noRepo.key)).toMatchObject({ status: "Refining" });
    engine.fill();
    expect(sm.sessions).toHaveLength(1);

    modelCheck.result = { ok: false, reason: "Model gone from the catalog" };
    const noModel = makeIssue("Refining");
    engine.fill();
    expect(getIssue(noModel.key)?.attention?.reason).toBe("Model gone from the catalog");
    expect(sm.sessions).toHaveLength(1);
  });

  it("holds the issue when the session cannot be created", () => {
    setup();
    const issue = makeIssue("Refining");
    sm.createSession.mockImplementationOnce(() => {
      throw new Error("no pty left");
    });
    engine.fill();
    expect(getIssue(issue.key)?.attention?.reason).toContain("could not be started: no pty left");
    expect(engine.liveRun(issue.key)).toBeUndefined();
  });
});

describe("a skill that is not there", () => {
  it("starts nothing, holds nothing and says which status is blocked", () => {
    setup(plan({ skill: "not-written-yet" }));
    const issue = makeIssue("Refining");
    const other = makeIssue("Implementation");
    engine.fill();
    // The other agent's skill is there, so its issue runs.
    expect(sm.sessions.map((s) => s.name)).toEqual([`[${other.key}] implement-issue`]);
    expect(getIssue(issue.key)).toMatchObject({ status: "Refining" });
    expect(getIssue(issue.key)?.attention).toBeUndefined();
    expect(addInboxMessage).not.toHaveBeenCalled();
    const activity = engine.activity();
    expect(activity.blocked).toEqual([{ projectId: project.id, status: "Refining", skill: "not-written-yet" }]);
    expect(activity.queued).toEqual([]);
    expect(activity.statuses[project.id]).toEqual(
      expect.arrayContaining([
        { status: "Refining", workflow: "Main", kind: "agent", skill: "not-written-yet", missing: true },
        { status: "Implementation", workflow: "Main", kind: "agent", skill: "implement-issue" },
      ]),
    );

    // Written, it is picked up on the next look.
    skill("not-written-yet");
    engine.fill();
    expect(sm.sessions).toHaveLength(2);
  });
});

describe("how an agent's session is allowed to work", () => {
  it("answers from the rule's lists on an allowlist, and always allows the Skill tool and the cockpit tools", () => {
    setup(plan({ permission: "allowlist", allowedTools: ["Read", "Bash git"], mcpServers: ["graphene"], sandbox: true }));
    makeIssue("Refining");
    engine.fill();
    const session = sm.sessions[0];
    expect(session.options).toMatchObject({ bypassPermissions: false, sandbox: { enabled: true } });
    expect(session.messages[0]).toContain("Allowed tools: Read, Bash git");
    expect(session.messages[0]).toContain("Allowed MCP servers: graphene");
    expect(session.messages[0]).toContain('A "Bash <program>" entry');
    expect(session.messages[0]).toContain("besides the Skill tool and the cockpit issue tools");

    const ask = (toolName: string, toolInput: string, requestId: string) =>
      session.event?.({ type: "permission_request", requestId, toolName, toolInput, rawToolInput: {} });
    ask("Read", "{}", "r1");
    ask("Bash", JSON.stringify({ command: "rm -rf /" }), "r2");
    ask("mcp__cockpit-config__update_issue", "{}", "r3");
    ask("mcp__cockpit-config__add_inbox_message", "{}", "r4");
    ask("mcp__graphene__read", "{}", "r5");
    ask("mcp__gmail__send_email", "{}", "r6");
    ask("Skill", JSON.stringify({ skill: "plan-issue" }), "r7");
    const answers = Object.fromEntries(sm.respondToPermission.mock.calls.map((c) => [c[1], c[2]]));
    expect(answers).toEqual({ r1: true, r2: false, r3: true, r4: true, r5: true, r6: false, r7: true });

    // The server a run ends through is never switched off with the rest.
    session.init?.({ mcpServers: [{ name: "cockpit-config" }, { name: "graphene" }, { name: "gmail" }] });
    expect(sm.mcpToggle.mock.calls.map((c) => c[1])).toEqual(["gmail"]);
  });

  it("leaves a prompt for the user when the rule asks", () => {
    setup(plan({ permission: "ask" }));
    makeIssue("Refining");
    engine.fill();
    const session = sm.sessions[0];
    expect(session.options).toMatchObject({ bypassPermissions: false });
    expect(session.messages[0]).toContain("put to the user");
    session.event?.({ type: "permission_request", requestId: "r1", toolName: "Bash", toolInput: "{}" });
    expect(sm.respondToPermission).not.toHaveBeenCalled();
    session.init?.({ mcpServers: [{ name: "cockpit-config" }, { name: "gmail" }] });
    expect(sm.mcpToggle.mock.calls.map((c) => c[1])).toEqual(["gmail"]);
  });

  it("says what the agent on an issue is waiting to be allowed", () => {
    setup(plan({ permission: "ask" }));
    const issue = makeIssue("Refining");
    expect(engine.approvals(issue.key)).toEqual([]);
    engine.fill();
    sm.getPendingRequests.mockReturnValue([
      { type: "permission", requestId: "r1" },
      { type: "question", requestId: "r2" },
    ]);
    expect(engine.approvals(issue.key.toLowerCase())).toEqual([{ type: "permission", requestId: "r1" }]);
    expect(sm.getPendingRequests).toHaveBeenCalledWith("s1");

    // Its run over, the issue has nothing to be asked about.
    engine.stopRun(issue.key);
    expect(engine.approvals(issue.key)).toEqual([]);
  });

  it("allows everything on bypass", () => {
    setup();
    makeIssue("Refining");
    engine.fill();
    sm.sessions[0].event?.({
      type: "permission_request",
      requestId: "r1",
      toolName: "Bash",
      toolInput: "{}",
      rawToolInput: { command: "ls" },
    });
    expect(sm.respondToPermission).toHaveBeenCalledWith("s1", "r1", true, { command: "ls" }, undefined, undefined, "bypass");
    expect(sm.sessions[0].messages[0]).toContain("all tools and MCP servers are available");
  });

  it("writes an allowlist prompt with nothing listed", () => {
    setup(plan({ permission: "allowlist" }));
    const issue = makeIssue("Refining");
    const prompt = buildRunPrompt(issue, project, agentWork(workflow)[0], repo);
    expect(prompt).toContain("only the tools and MCP servers listed below are allowed");
    expect(prompt).not.toContain("Allowed tools:");
  });

  it("tells the agent it may ask with add_issue_questions, and to take the cheapest route", () => {
    setup(plan({}));
    const issue = makeIssue("Refining");
    const prompt = buildRunPrompt(issue, project, agentWork(workflow)[0], repo);
    expect(prompt).toContain("Choose the cheapest route to the goal");
    expect(prompt).toContain("mcp__cockpit-config__add_issue_questions");
    expect(prompt).not.toContain("AskUserQuestion");
    expect(prompt).toContain("a person must add detail");
    expect(prompt).not.toContain("do not ask questions");
    expect(prompt).not.toContain("no human operator");
    // The integration mocks find a run by these two phrases.
    expect(prompt).toContain(`workflow on issue ${issue.key},`);
    expect(prompt).toContain('the "Refining" status of a workflow on issue');
    // The old wording was a blanket licence to assume, which is what let a
    // one-line issue become a plan built on guesses.
    expect(prompt).not.toContain("Make reasonable assumptions and proceed");
  });
});

describe("how an agent's work ends", () => {
  it("is over when its session has moved the issue on", () => {
    setup();
    const issue = makeIssue("Refining");
    engine.fill();
    moveAs(issue.key, "Plan Review", runActor(issue.key));
    sm.endTurn("s1", "Planned.");

    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ status: "success", from: "Refining", to: "Plan Review" }]);
    expect(sm.sessions[0].destroyed).toBe(true);
    expect(engine.liveRun(issue.key)).toBeUndefined();
    expect(getIssue(issue.key)?.attention).toBeUndefined();
  });

  it("is over even when a person sends the issue straight back before the session has stopped", async () => {
    setup();
    const issue = makeIssue("Refining");
    engine.start();
    await settle();
    moveAs(issue.key, "Plan Review", runActor(issue.key));
    // The reviewer is quick: back into the stage while the agent is still saying goodbye.
    moveAs(issue.key, "Refining", USER);
    expect(sm.sessions[0].destroyed).toBe(false);
    sm.endTurn("s1", "Planned.");

    // Not nudged, not failed: its move was the end of its work.
    expect(sm.sessions[0].messages).toHaveLength(1);
    expect(loadWorkflowRuns(issue.key)[0]).toMatchObject({ status: "success", to: "Plan Review" });
    // And the issue, back in the stage, gets its next run.
    await settle();
    expect(sm.sessions).toHaveLength(2);
    expect(getIssue(issue.key)?.status).toBe("Refining");
  });

  it("asks once when the session stops without moving the issue, then counts it as failed", () => {
    setup(plan({ maxRetries: 0 }));
    const issue = makeIssue("Refining");
    engine.fill();
    sm.endTurn("s1", "I think that is everything.");

    // Still going: it was told what it left undone.
    expect(engine.liveRun(issue.key)).toBeDefined();
    expect(sm.sessions[0].messages).toHaveLength(2);
    expect(sm.sessions[0].messages[1]).toContain(`stopped without moving ${issue.key} on`);
    expect(sm.sessions[0].messages[1]).toContain('one of: "Plan Review", "Needs Detail"');

    sm.endTurn("s1", "Nothing more to do.");
    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ status: "failure", error: expect.stringContaining("without moving") }]);
    const held = getIssue(issue.key) as Issue;
    // It stays in its status, and is held.
    expect(held.status).toBe("Refining");
    expect(held.attention).toMatchObject({ workStatus: "Refining", reason: expect.stringContaining("without moving") });
    expect(sm.sessions[0].destroyed).toBe(true);
    engine.fill();
    expect(sm.sessions).toHaveLength(1);
  });

  it("holds a run that posted questions and stopped, then starts it again when they are answered", () => {
    setup(plan({ maxRetries: 3 }));
    const issue = makeIssue("Refining");
    engine.fill();
    const actor = runActor(issue.key);
    saveIssue(
      addIssueQuestions(
        getIssue(issue.key) as Issue,
        "One decision before I go on:",
        [{ question: "Which one?", options: [{ label: "A" }, { label: "B" }] }],
        actor,
      ),
    );

    sm.endTurn("s1", "Over to you.");

    // No nudge: the question card is the hand-off, and the run is stopped, not failed.
    expect(sm.sessions[0].messages).toHaveLength(1);
    expect(loadWorkflowRuns(issue.key)[0]).toMatchObject({ status: "stopped", error: "Waiting for your answers." });
    const held = getIssue(issue.key) as Issue;
    expect(held.attention).toMatchObject({ kind: "answers", workStatus: "Refining" });
    expect(sm.sessions[0].destroyed).toBe(true);
    expect(() => engine.retry(issue.key)).toThrow(/Answer the questions/);

    // An unanswered card keeps the issue out of the queue.
    engine.fill();
    expect(sm.sessions).toHaveLength(1);

    // Saving the answer releases the hold and the stage is queued again.
    const commentId = held.comments.find((c) => c.questions?.length)?.id as string;
    saveIssue(answerIssueQuestions(held, commentId, { "Which one?": "A" }, USER));
    const released = engine.answersReceived(issue.key);
    expect(released?.attention).toBeUndefined();
    engine.fill();
    expect(sm.sessions).toHaveLength(2);
  });

  it("carries on in the same session after the answers, when the rule says so", () => {
    setup(plan({ continueSession: true, maxRetries: 3 }));
    const issue = makeIssue("Refining");
    engine.fill();
    const actor = runActor(issue.key);
    saveIssue(
      addIssueQuestions(
        getIssue(issue.key) as Issue,
        "One decision before I go on:",
        [{ question: "Which one?", options: [{ label: "A" }, { label: "B" }] }],
        actor,
      ),
    );
    sm.endTurn("s1", "Over to you.");
    expect(loadWorkflowRuns(issue.key)[0]).toMatchObject({ status: "stopped", stoppedForAnswers: true });

    const held = getIssue(issue.key) as Issue;
    const commentId = held.comments.find((c) => c.questions?.length)?.id as string;
    saveIssue(answerIssueQuestions(held, commentId, { "Which one?": "A" }, USER));
    engine.answersReceived(issue.key);
    engine.fill();

    expect(sm.resumeForRun).toHaveBeenCalledWith("s1", repo, expect.anything());
    expect(sm.sessions).toHaveLength(1);
    expect(loadWorkflowRuns(issue.key).map((r) => r.sessionId)).toEqual(["s1", "s1"]);
  });

  it("keeps the hold while another question card is still unanswered", () => {
    setup(plan({ maxRetries: 3 }));
    const issue = makeIssue("Refining");
    engine.fill();
    const actor = runActor(issue.key);
    const withFirst = addIssueQuestions(
      getIssue(issue.key) as Issue,
      "First:",
      [{ question: "First question?", options: [{ label: "A" }, { label: "B" }] }],
      actor,
    );
    saveIssue(
      addIssueQuestions(withFirst, "Second:", [{ question: "Second question?", options: [{ label: "A" }, { label: "B" }] }], actor),
    );
    sm.endTurn("s1", "Over to you.");

    let held = getIssue(issue.key) as Issue;
    const first = held.comments.find((c) => c.questions?.[0]?.question === "First question?")?.id as string;
    saveIssue(answerIssueQuestions(held, first, { "First question?": "A" }, USER));

    held = getIssue(issue.key) as Issue;
    expect(engine.answersReceived(issue.key)?.attention).toMatchObject({ kind: "answers" });
    engine.fill();
    expect(sm.sessions).toHaveLength(1);

    const second = held.comments.find((c) => c.questions?.[0]?.question === "Second question?")?.id as string;
    saveIssue(answerIssueQuestions(held, second, { "Second question?": "B" }, USER));
    expect(engine.answersReceived(issue.key)?.attention).toBeUndefined();
    engine.fill();
    expect(sm.sessions).toHaveLength(2);
  });

  it("takes the nudge: a session that then moves the issue has finished", () => {
    setup();
    const issue = makeIssue("Refining");
    engine.fill();
    sm.endTurn("s1");
    moveAs(issue.key, "Needs Detail", runActor(issue.key));
    sm.endTurn("s1", "Moved it.");
    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ status: "success", to: "Needs Detail" }]);
    expect(getIssue(issue.key)?.attention).toBeUndefined();
  });

  it("runs a failed run again, as often as the rule allows, before holding the issue", async () => {
    setup(plan({ maxRetries: 1 }));
    const issue = makeIssue("Refining");
    engine.start();
    await settle();
    expect(sm.sessions).toHaveLength(1);
    sm.get("s1").error?.("CLI crashed");
    await settle();

    // Left in the stage without a flag, and picked up again.
    expect(sm.sessions).toHaveLength(2);
    expect(getIssue(issue.key)).toMatchObject({ status: "Refining" });
    expect(addInboxMessage).not.toHaveBeenCalled();

    sm.get("s2").error?.("CLI crashed again");
    await settle();
    expect(sm.sessions).toHaveLength(2);
    const held = getIssue(issue.key) as Issue;
    expect(held.status).toBe("Refining");
    expect(held.attention?.reason).toBe("CLI crashed again");
    expect(loadWorkflowRuns(issue.key).map((r) => r.status)).toEqual(["failure", "failure"]);
  });

  it("does not run again a run that used up its time", () => {
    vi.useFakeTimers();
    try {
      setup(plan({ maxDurationMinutes: 10, maxRetries: 3 }));
      const issue = makeIssue("Refining");
      engine.fill();
      vi.advanceTimersByTime(10 * 60_000 + 1);
      expect(loadWorkflowRuns(issue.key)).toMatchObject([{ status: "timeout" }]);
      expect(getIssue(issue.key)?.attention?.reason).toContain("Exceeded max duration of 10 minutes");
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds an issue whose session reported it could not do the work", () => {
    setup(plan({ maxRetries: 0 }));
    const issue = makeIssue("Refining");
    engine.fill();
    sm.endTurn("s1");
    sm.endTurn("s1", 'Could not.\n\n```cockpit-error\n{"error":"No access","details":"git push was refused"}\n```');
    expect(getIssue(issue.key)?.attention?.reason).toContain("without moving");
    expect(loadWorkflowRuns(issue.key)[0].status).toBe("failure");
  });

  it("lets the outcome stand when the issue moved on but the turn ended badly", () => {
    setup();
    const issue = makeIssue("Refining");
    engine.fill();
    moveAs(issue.key, "Plan Review", runActor(issue.key));
    sm.endTurn("s1", 'Done, mostly.\n\n```cockpit-error\n{"error":"A lint warning"}\n```');
    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ status: "failure", to: "Plan Review", error: "A lint warning" }]);
    expect(getIssue(issue.key)).toMatchObject({ status: "Plan Review" });
    expect(getIssue(issue.key)?.attention).toBeUndefined();
  });

  it("ends quietly when the issue was deleted under it", async () => {
    setup();
    const issue = makeIssue("Refining");
    engine.fill();
    const { deleteIssue } = await import("@/server/issue-storage");
    deleteIssue(issue.key);
    sm.endTurn("s1");
    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ status: "failure", error: "The issue no longer exists" }]);
    expect(engine.liveRun(issue.key)).toBeUndefined();
  });

  it("stops handing an issue back and forth after a set number of runs, until someone retries it", () => {
    setup();
    const issue = makeIssue("Implementation");
    for (let i = 0; i < WORKFLOW_MAX_WORK_RUNS; i++) oldRun(issue, `old${i}`, { startedAt: Date.now() - 1000 + i });
    engine.fill();
    expect(sm.sessions).toHaveLength(0);
    expect(getIssue(issue.key)?.attention?.reason).toContain(`${WORKFLOW_MAX_WORK_RUNS} times`);

    const retried = engine.retry(issue.key);
    expect(retried.attention).toBeUndefined();
    engine.fill();
    expect(sm.sessions).toHaveLength(1);
  });

  it("counts a different skill put on the status as different work, starting clean", () => {
    setup();
    skill("build-it-properly");
    const issue = makeIssue("Implementation");
    for (let i = 0; i < WORKFLOW_MAX_WORK_RUNS; i++) oldRun(issue, `old${i}`, { startedAt: Date.now() - 1000 + i });
    setProjectWorkflow(project, { statuses: { Implementation: { ...BUILD, skill: "build-it-properly", continueSession: true } } });
    engine.fill();
    expect(sm.sessions).toHaveLength(1);
    expect(sm.sessions[0].name).toBe(`[${issue.key}] build-it-properly`);
    // Nor does it carry on in a session that ran the other skill.
    expect(sm.resumeForRun).not.toHaveBeenCalled();
  });
});

describe("where an agent works", () => {
  function gitRepo(): void {
    const run = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo, stdio: "ignore" });
    run("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "README.md"), "hi\n");
    run("add", ".");
    run("commit", "-q", "-m", "init");
  }
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await settle();
    expect(check()).toBe(true);
  };

  it("gives each issue its own worktree and port, keeps the worktree for later work and removes it when the issue is done", async () => {
    gitRepo();
    setup({
      ...RULES,
      Refining: { ...PLAN, workspace: "worktree" },
      Implementation: { ...BUILD, workspace: "worktree", next: ["Done"] },
    });
    const a = makeIssue("Refining", { createdAt: 1 });
    const b = makeIssue("Refining", { createdAt: 2 });
    engine.fill();
    // Being made: the slot is held, and it reads as waiting, not running.
    expect(sm.sessions).toHaveLength(0);
    expect(engine.activity()).toMatchObject({ slots: { used: 2 }, running: [], queued: [{ issueKey: a.key }, { issueKey: b.key }] });
    await until(() => sm.sessions.length === 2);

    const [first, second] = [...sm.sessions].sort((x, y) => x.name.localeCompare(y.name));
    const root = path.join(dir, "worktrees");
    expect(first.cwd).toBe(path.join(root, `repo-${a.key}`));
    expect(second.cwd).toBe(path.join(root, `repo-${b.key}`));
    expect(existsSync(path.join(first.cwd, "README.md"))).toBe(true);
    expect(getIssue(a.key)?.workspace).toMatchObject({ path: first.cwd, branch: `issue/${a.key}`, base: "HEAD" });
    expect(trusted).toEqual(expect.arrayContaining([first.cwd, second.cwd]));

    const env = (s: FakeSession) => s.options.runEnv as { COCKPIT_RUN_PORT: string; COCKPIT_ISSUE_KEY: string };
    expect(env(first).COCKPIT_ISSUE_KEY).toBe(a.key);
    expect(env(first).COCKPIT_RUN_PORT).not.toBe(env(second).COCKPIT_RUN_PORT);
    expect(first.messages[0]).toContain(`It is this issue's own git worktree, on the branch issue/${a.key}, started from HEAD.`);
    expect(first.messages[0]).toContain(`Port ${env(first).COCKPIT_RUN_PORT} is kept for this run`);
    expect(first.messages[0]).toContain("Do not make another worktree");

    // The next agent on the same issue works in the same place.
    moveAs(a.key, "Plan Review", runActor(a.key));
    sm.endTurn(first.id);
    moveAs(a.key, "Implementation", USER);
    engine.fill();
    await until(() => sm.sessions.length === 3);
    const built = sm.sessions[2];
    expect(built.cwd).toBe(first.cwd);

    // Done while its session is still talking: the worktree waits for it.
    moveAs(a.key, "Done", runActor(a.key));
    expect(existsSync(first.cwd)).toBe(true);
    sm.endTurn(built.id, "Built.");
    await until(() => !existsSync(first.cwd));
    expect(getIssue(a.key)?.workspace).toBeUndefined();
    // The other issue's is untouched.
    expect(existsSync(second.cwd)).toBe(true);

    // Cancelled by hand with a run going: the run stops and the worktree goes.
    engine.start();
    moveAs(b.key, "Cancelled", USER);
    await until(() => !existsSync(second.cwd));
    expect(second.destroyed).toBe(true);
  });

  describe("once main has moved on too", () => {
    /** Commit a file in one of the repository's checkouts, past its hooks. */
    function commitIn(cwd: string, file: string, text: string): void {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), text);
      const run = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
      run("add", ".");
      run("commit", "-q", "--no-verify", "-m", file);
    }
    /** An issue planned in its worktree, with `file` changed there and on main,
     *  and now handed to the agent that builds it. */
    async function planned(file: string): Promise<{ issue: Issue; worktree: string }> {
      gitRepo();
      writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      setup({ ...RULES, Refining: { ...PLAN, workspace: "worktree" }, Implementation: { ...BUILD, workspace: "worktree" } });
      saveProject({ ...project, baseBranch: "main" });
      const issue = makeIssue("Refining");
      engine.fill();
      await until(() => sm.sessions.length === 1);
      const [{ id, cwd }] = sm.sessions;
      commitIn(cwd, file, "On the branch.\n");
      commitIn(repo, file, "On main.\n");
      moveAs(issue.key, "Plan Review", runActor(issue.key));
      sm.endTurn(id);
      moveAs(issue.key, "Implementation", USER);
      engine.fill();
      return { issue, worktree: cwd };
    }

    it("starts the next agent when the two differ only in the graph, whatever the project's checks say", async () => {
      const file = ".graphene/facts/style.md";
      const { issue, worktree } = await planned(file);
      await until(() => sm.sessions.length === 2);
      expect(sm.sessions[1].cwd).toBe(worktree);
      expect(readFileSync(path.join(worktree, file), "utf-8")).toBe("On the branch.\nOn main.\n");
      expect(getIssue(issue.key)?.attention).toBeUndefined();
    });

    it("holds the issue when they changed the same code, and names it", async () => {
      const { issue, worktree } = await planned("README.md");
      await until(() => !!getIssue(issue.key)?.attention);
      expect(getIssue(issue.key)?.attention?.reason).toBe(
        `Its worktree is not ready: Could not bring ${worktree} up to date with main: both sides changed README.md`,
      );
      expect(sm.sessions).toHaveLength(1);
    });
  });

  it("holds the issue when the skill is in the project's folder but not in the issue's worktree", async () => {
    gitRepo();
    // Written after the commit the worktree is cut from, and never committed.
    skill("review-issue");
    setup({ Waiting: { kind: "agent", skill: "review-issue", next: ["Done"], workspace: "worktree" } });
    const issue = makeIssue("Waiting");
    engine.fill();
    await until(() => !!getIssue(issue.key)?.attention);
    const reason = getIssue(issue.key)?.attention?.reason as string;
    expect(reason).toContain('There is no "review-issue" skill');
    expect(reason).toContain(`branch issue/${issue.key}`);
    expect(reason).toContain(".claude/skills/review-issue/SKILL.md");
    expect(sm.sessions).toHaveLength(0);
    expect(engine.activity().slots.used).toBe(0);
  });

  it("holds the issue when its worktree cannot be made, and frees the slot", async () => {
    setup(plan({ workspace: "worktree" }));
    const issue = makeIssue("Refining");
    engine.fill();
    await until(() => !!getIssue(issue.key)?.attention);
    expect(getIssue(issue.key)?.attention?.reason).toContain("Its worktree is not ready");
    expect(getIssue(issue.key)?.attention?.reason).toContain("not a git repository");
    expect(sm.sessions).toHaveLength(0);
    expect(engine.activity().slots.used).toBe(0);
  });

  it("starts nothing for an issue that was moved away while its worktree was being made", async () => {
    gitRepo();
    setup(plan({ workspace: "worktree" }));
    const issue = makeIssue("Refining");
    engine.start();
    await settle();
    moveAs(issue.key, "Backlog", USER);
    for (let i = 0; i < 40; i++) await settle();
    expect(sm.sessions).toHaveLength(0);
    expect(engine.activity().slots.used).toBe(0);
  });

  it("starts nothing when the agent's rule was changed while the worktree was being made", async () => {
    gitRepo();
    setup(plan({ workspace: "worktree" }));
    const issue = makeIssue("Refining");
    engine.fill();
    expect(engine.activity().slots.used).toBe(1);
    // A different skill now: the run that was being started is not this work
    // any more. The new skill is not written yet, so nothing else starts either.
    setProjectWorkflow(project, { statuses: { Refining: { ...PLAN, skill: "another-plan" } } });
    await until(() => engine.activity().slots.used === 0);
    for (let i = 0; i < 20; i++) await settle();
    expect(sm.sessions).toHaveLength(0);
    expect(getIssue(issue.key)).toMatchObject({ status: "Refining" });
    expect(getIssue(issue.key)?.attention).toBeUndefined();
  });

  it("removes the worktree of an issue that is deleted", async () => {
    gitRepo();
    setup(plan({ workspace: "worktree" }));
    const issue = makeIssue("Refining");
    engine.fill();
    await until(() => sm.sessions.length === 1);
    const where = sm.sessions[0].cwd;
    engine.stopRun(issue.key);
    engine.discard(issue.key);
    await until(() => !existsSync(where));
    engine.discard("CK-404");
  });
});

describe("an issue that comes back to an agent", () => {
  it("is carried on in the session that worked on it before, when the rule says so", () => {
    setup(plan({ continueSession: true }));
    const issue = makeIssue("Refining");
    engine.fill();
    expect(sm.sessions[0].messages[0]).toContain('You are the agent for the "Refining" status');
    moveAs(issue.key, "Plan Review", runActor(issue.key));
    sm.endTurn("s1");
    expect(sm.sessions[0].destroyed).toBe(true);

    // The reviewer sends it back.
    moveAs(issue.key, "Refining", USER);
    engine.fill();
    expect(sm.sessions).toHaveLength(1);
    expect(sm.resumeForRun).toHaveBeenCalledWith(
      "s1",
      repo,
      expect.objectContaining({ workflowContext: expect.objectContaining({ issueKey: issue.key }) }),
    );
    const again = sm.sessions[0].messages.at(-1) as string;
    expect(again).toContain(`${issue.key} has come back to "Refining"`);
    expect(again).toContain("carrying on in the session that worked on it before");
    expect(again).toContain('- "Plan Review"');
    expect(loadWorkflowRuns(issue.key).map((r) => r.sessionId)).toEqual(["s1", "s1"]);

    moveAs(issue.key, "Plan Review", runActor(issue.key));
    sm.endTurn("s1");
    expect(loadWorkflowRuns(issue.key).map((r) => r.status)).toEqual(["success", "success"]);
  });

  it("carries on after a failure that left a conversation", () => {
    setup(plan({ continueSession: true, maxRetries: 0 }));
    const issue = makeIssue("Refining");
    engine.fill();
    expect(sm.sessions).toHaveLength(1);

    // The provider dies mid-response: the session has done real work.
    vi.mocked(readLastAssistantText).mockReturnValue("Half the work is done.");
    sm.get("s1").error?.("Server error mid-response");
    engine.retry(issue.key);
    engine.fill();

    expect(sm.resumeForRun).toHaveBeenCalledWith("s1", repo, expect.anything());
    expect(sm.sessions).toHaveLength(1);
    expect(loadWorkflowRuns(issue.key).map((r) => r.sessionId)).toEqual(["s1", "s1"]);
  });

  it("starts fresh when the rule does not carry on, the last run failed, or the session is gone", () => {
    setup({ ...plan({ maxRetries: 0 }), Implementation: { ...BUILD, continueSession: true } });
    const plain = makeIssue("Refining", { createdAt: 1 });
    engine.fill();
    moveAs(plain.key, "Plan Review", runActor(plain.key));
    sm.endTurn("s1");
    moveAs(plain.key, "Refining", USER);
    engine.fill();
    expect(sm.sessions).toHaveLength(2);
    expect(sm.resumeForRun).not.toHaveBeenCalled();

    // An agent that carries on, with nothing good to carry on from: the
    // failure happened before the CLI left any assistant text.
    vi.mocked(readLastAssistantText).mockReturnValue(null);
    const built = makeIssue("Implementation", { createdAt: 2 });
    engine.fill();
    expect(sm.sessions).toHaveLength(3);
    sm.get("s3").error?.("boom");
    sm.get("s3").error?.("boom");
    engine.retry(built.key);
    engine.fill();
    expect(sm.resumeForRun).not.toHaveBeenCalled();

    // And one whose earlier session can no longer be brought back.
    const lost = makeIssue("Implementation", { createdAt: 3 });
    oldRun(lost, "old", { sessionId: "forgotten", startedAt: 1, to: undefined });
    const before = sm.sessions.length;
    engine.fill();
    expect(sm.resumeForRun).toHaveBeenCalledWith("forgotten", repo, expect.anything());
    expect(sm.sessions.length).toBe(before + 1);
    expect(sm.sessions.at(-1)?.messages[0]).toContain('You are the agent for the "Implementation" status');
  });
});

describe("how many run at once", () => {
  it("fills the global limit, most urgent first, and starts the next when one ends", async () => {
    setup();
    setDefaults({ workflowMaxParallel: 2 });
    const low = makeIssue("Refining", { title: "low", priority: 4, createdAt: 1 });
    const none = makeIssue("Refining", { title: "none", createdAt: 2 });
    const urgent = makeIssue("Refining", { title: "urgent", priority: 1, createdAt: 3 });
    const dragged = makeIssue("Refining", { title: "dragged", priority: 1, createdAt: 4, order: 1000 });
    engine.start();
    await settle();

    expect(sm.sessions.map((s) => s.name)).toEqual([`[${dragged.key}] plan-issue`, `[${urgent.key}] plan-issue`]);
    expect(engine.activity()).toMatchObject({
      enabled: true,
      paused: false,
      slots: { used: 2, max: 2 },
      running: [{ issueKey: dragged.key, status: "Refining", skill: "plan-issue", sessionId: "s1" }, { issueKey: urgent.key }],
      queued: [{ issueKey: low.key, status: "Refining", skill: "plan-issue" }, { issueKey: none.key }],
      attention: [],
    });

    moveAs(dragged.key, "Plan Review", runActor(dragged.key));
    sm.endTurn("s1");
    await settle();
    expect(sm.sessions.map((s) => s.name)).toEqual([
      `[${dragged.key}] plan-issue`,
      `[${urgent.key}] plan-issue`,
      `[${low.key}] plan-issue`,
    ]);
    expect(engine.activity().slots).toEqual({ used: 2, max: 2 });
  });

  it("keeps to the project's own limit, and lets another project past it", () => {
    setup(RULES, { maxParallel: 1 });
    const other = buildProject({ name: "Other", prefix: "OT", repoPath: repo });
    saveProject(other);
    setProjectWorkflow(other, { maxParallel: 1, statuses: RULES });
    makeIssue("Refining", { createdAt: 1 });
    makeIssue("Implementation", { createdAt: 2 });
    const elsewhere = makeIssue("Refining", { createdAt: 3 }, other);
    engine.fill();
    expect(sm.sessions.map((s) => s.name)).toEqual(["[CK-1] plan-issue", `[${elsewhere.key}] plan-issue`]);
  });

  it("keeps to an agent's own limit, and lets another agent past it", () => {
    setup(plan({ maxParallel: 1 }));
    makeIssue("Refining", { createdAt: 1 });
    makeIssue("Refining", { createdAt: 2 });
    const built = makeIssue("Implementation", { createdAt: 3 });
    setDefaults({ workflowMaxParallel: 10 });
    engine.fill();
    expect(sm.sessions.map((s) => s.name).sort()).toEqual([`[${built.key}] implement-issue`, "[CK-1] plan-issue"].sort());
  });
});

describe("a person stepping in", () => {
  it("is not messaged when an issue reaches a status that waits for them", async () => {
    setup({ ...RULES, "Plan Review": { ...GATE, notifyProviders: ["phone"] } });
    const issue = makeIssue("Refining");
    engine.start();
    await settle();
    moveAs(issue.key, "Plan Review", runActor(issue.key));
    expect(addInboxMessage).not.toHaveBeenCalled();
  });

  it("stops a run when they move its issue somewhere else, and does not hold the issue", async () => {
    setup();
    const issue = makeIssue("Refining");
    engine.start();
    await settle();
    moveAs(issue.key, "Cancelled", USER);

    expect(sm.sessions[0].destroyed).toBe(true);
    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ status: "stopped", error: expect.stringContaining('moved to "Cancelled"') }]);
    expect(engine.liveRun(issue.key)).toBeUndefined();
    expect(getIssue(issue.key)).toMatchObject({ status: "Cancelled" });
    expect(getIssue(issue.key)?.attention).toBeUndefined();
    // A late idle from the session that was stopped changes nothing.
    sm.endTurn("s1");
    expect(loadWorkflowRuns(issue.key)).toHaveLength(1);
  });

  it("clears a hold when they move the issue, and runs it again when they put it back in the stage", async () => {
    setup(plan({ maxRetries: 0 }));
    const issue = makeIssue("Refining");
    engine.start();
    await settle();
    sm.get("s1").error?.("boom");
    await settle();
    expect(getIssue(issue.key)?.attention).toBeDefined();

    moveAs(issue.key, "Backlog", USER);
    expect(getIssue(issue.key)?.attention).toBeUndefined();
    moveAs(issue.key, "Refining", USER);
    await settle();
    expect(sm.sessions).toHaveLength(2);
  });

  it("starts the count of runs over when they send an issue back into the stage", async () => {
    setup();
    const issue = makeIssue("Plan Review");
    for (let i = 0; i < WORKFLOW_MAX_WORK_RUNS; i++) {
      oldRun(issue, `old${i}`, {
        workStatus: "Refining",
        skill: "plan-issue",
        from: "Refining",
        to: "Plan Review",
        startedAt: Date.now() - 1000 + i,
      });
    }
    engine.start();
    await settle();
    // The fifth send-back is still a person asking for the work again.
    moveAs(issue.key, "Refining", USER);
    await settle();
    expect(sm.sessions).toHaveLength(1);
    expect(getIssue(issue.key)?.attention).toBeUndefined();
  });

  it("can stop a run, which holds the issue, and retry it", async () => {
    setup();
    const issue = makeIssue("Refining");
    engine.start();
    await settle();

    const stopped = engine.stopRun(issue.key);
    expect(stopped).toMatchObject({ status: "stopped", error: "Stopped by you" });
    expect(sm.sessions[0].destroyed).toBe(true);
    const held = getIssue(issue.key) as Issue;
    expect(held.status).toBe("Refining");
    expect(held.attention).toMatchObject({ reason: "Stopped by you.", runId: stopped.id });
    expect(engine.activity().attention).toMatchObject([
      { issueKey: issue.key, status: "Refining", skill: "plan-issue", reason: "Stopped by you." },
    ]);
    await settle();
    expect(sm.sessions).toHaveLength(1);
    expect(() => engine.stopRun(issue.key)).toThrow(/No run is working/);

    engine.retry(issue.key);
    await settle();
    expect(sm.sessions).toHaveLength(2);
    expect(() => engine.retry(issue.key)).toThrow(/already working/);
  });

  it("can retry an issue left where an agent works with nothing working on it", () => {
    setup();
    const stranded = makeIssue("Refining");
    const retried = engine.retry(stranded.key);
    expect(retried.status).toBe("Refining");
    engine.fill();
    expect(sm.sessions).toHaveLength(1);
  });

  it("refuses to retry what no agent works on", () => {
    setup();
    expect(() => engine.retry("CK-99")).toThrow(/not found/i);
    expect(() => engine.retry(makeIssue("Plan Review").key)).toThrow(/not at a status an agent works on/);
    expect(() => engine.retry(makeIssue("Backlog").key)).toThrow(/not at a status an agent works on/);
  });

  it("stops the runs and lets go of what was held when the project's workflow is removed", async () => {
    setup(plan({ maxRetries: 0 }));
    const held = makeIssue("Refining", { createdAt: 1 });
    engine.start();
    await settle();
    sm.get("s1").error?.("boom");
    await settle();
    const running = makeIssue("Implementation", { createdAt: 2 });
    await settle();
    expect(getIssue(held.key)?.attention).toBeDefined();
    expect(engine.liveRun(running.key)).toBeDefined();

    engine.forget(project.id);
    deleteWorkflow(project.id);
    expect(getIssue(held.key)?.attention).toBeUndefined();
    expect(engine.liveRun(running.key)).toBeUndefined();
    expect(sm.sessions[1].destroyed).toBe(true);
    expect(loadWorkflowRuns(running.key)).toMatchObject([{ status: "stopped", error: expect.stringContaining("workflow was removed") }]);
    await settle();
    expect(sm.sessions).toHaveLength(2);
  });
});

describe("after a restart", () => {
  function leftover(issue: Issue, id: string, startedAt: number, over: Partial<WorkflowRun> = {}): void {
    oldRun(issue, id, {
      workStatus: "Refining",
      skill: "plan-issue",
      sessionId: `gone-${id}`,
      status: "running",
      startedAt,
      from: "Refining",
      to: undefined,
      messageCount: 0,
      ...over,
    });
  }

  it("closes a run that was cut short and puts its issue back to wait once", async () => {
    setup();
    const issue = makeIssue("Refining");
    leftover(issue, "cut", Date.now() - 5000);
    engine.start();

    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ id: "cut", status: "failure", error: expect.stringContaining("restarted") }]);
    expect(getIssue(issue.key)).toMatchObject({ status: "Refining" });
    expect(getIssue(issue.key)?.attention).toBeUndefined();
    await settle();
    expect(sm.sessions).toHaveLength(1);
  });

  it("holds an issue whose run was cut short twice running", async () => {
    setup();
    const issue = makeIssue("Refining");
    leftover(issue, "first", Date.now() - 9000, { status: "failure", error: "Cockpit restarted while this run was going" });
    leftover(issue, "second", Date.now() - 5000);
    engine.start();
    await settle();
    expect(getIssue(issue.key)).toMatchObject({
      status: "Refining",
      attention: { reason: expect.stringContaining("restarted twice") },
    });
    expect(sm.sessions).toHaveLength(0);
  });

  /** A leftover run whose session is still restorable, since prefs are what
   *  a resume needs (the fake session manager does not write them itself). */
  function resumable(issue: Issue, id: string, over: Partial<WorkflowRun> = {}): { sessionId: string; startedAt: number } {
    const session = sm.createSession(repo, "run", {});
    setSessionPrefs(session.id, { name: "run" });
    const startedAt = Date.now() - 5000;
    leftover(issue, id, startedAt, { sessionId: session.id, ...over });
    return { sessionId: session.id, startedAt };
  }

  it("carries on a run whose turn the restart interrupted, in the same session and record", () => {
    setup();
    const issue = makeIssue("Refining");
    const { sessionId, startedAt } = resumable(issue, "cut");
    vi.mocked(turnState).mockReturnValue("interrupted");

    engine.start();

    expect(sm.resumeForRun).toHaveBeenCalledWith(
      sessionId,
      repo,
      expect.objectContaining({ workflowContext: expect.objectContaining({ issueKey: issue.key }) }),
    );
    // The same record, still running, counted once, and not retried.
    const runs = loadWorkflowRuns(issue.key);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: "cut", status: "running", startedAt, restartCount: 1 });
    expect(engine.liveRun(issue.key)?.id).toBe("cut");
    // The continuation prompt, not the prompt a fresh run would get.
    expect(sm.get(sessionId).messages).toEqual(["Continue from where you left off."]);
    expect(sm.sessions).toHaveLength(1);
  });

  it("does not resume a second time: it closes the run and flags attention", () => {
    setup();
    const issue = makeIssue("Refining");
    resumable(issue, "cut", { restartCount: 1 });
    vi.mocked(turnState).mockReturnValue("interrupted");

    engine.start();

    expect(sm.resumeForRun).not.toHaveBeenCalled();
    expect(loadWorkflowRuns(issue.key)).toMatchObject([
      { id: "cut", status: "failure", restartCount: 2, error: expect.stringContaining("restarted") },
    ]);
    expect(getIssue(issue.key)?.attention?.reason).toContain("restarted twice");
  });

  it("continues a run that was waiting on a background agent", () => {
    setup();
    const issue = makeIssue("Refining");
    const { sessionId, startedAt } = resumable(issue, "wait");
    vi.mocked(turnState).mockReturnValue("waiting");

    engine.start();

    expect(sm.resumeForRun).toHaveBeenCalledWith(sessionId, repo, expect.anything());
    expect(sm.get(sessionId).messages).toEqual(["Continue from where you left off."]);
    expect(loadWorkflowRuns(issue.key)).toMatchObject([{ id: "wait", status: "running", startedAt, restartCount: 1 }]);
  });

  it("closes the run and leaves alone an issue that has gone or moved on, or a run from before workflows ran skills", () => {
    setup();
    const moved = makeIssue("Done");
    leftover(moved, "moved", Date.now() - 5000);
    leftover({ ...moved, key: "CK-404" }, "orphan", Date.now() - 5000);
    const old = makeIssue("Refining");
    leftover(old, "stage", Date.now() - 5000, { workStatus: undefined as never, skill: undefined as never });
    engine.start();
    expect(loadWorkflowRuns(moved.key)[0].status).toBe("failure");
    expect(loadWorkflowRuns("CK-404")[0].status).toBe("failure");
    expect(getIssue(moved.key)).toMatchObject({ status: "Done" });
    expect(loadWorkflowRuns(old.key)[0].status).toBe("failure");
    expect(getIssue(old.key)).toMatchObject({ status: "Refining" });
  });
});

describe("the activity view", () => {
  it("is empty and marked off when workflows are off", () => {
    setup();
    makeIssue("Refining");
    setDefaults({ workflowsEnabled: false });
    expect(engine.activity()).toEqual({
      enabled: false,
      paused: false,
      slots: { used: 0, max: 3 },
      running: [],
      queued: [],
      waiting: [],
      statuses: {},
      others: {},
      blocked: [],
      attention: [],
    });
  });

  it("shows what is waiting while paused, for a slot and for a person, and what each status is", () => {
    setup();
    const issue = makeIssue("Refining");
    const yours = makeIssue("Plan Review", { title: "Read me" });
    makeIssue("Backlog");
    setDefaults({ workflowsPaused: true });
    expect(engine.activity()).toMatchObject({
      enabled: true,
      paused: true,
      waiting: [{ issueKey: yours.key, title: "Read me", status: "Plan Review" }],
      statuses: {
        [project.id]: [
          { status: "Refining", kind: "agent", skill: "plan-issue" },
          { status: "Plan Review", kind: "human", review: "plan" },
          { status: "Implementation", kind: "agent", skill: "implement-issue" },
        ],
      },
      blocked: [],
      queued: [{ issueKey: issue.key, title: "Widget", status: "Refining", skill: "plan-issue" }],
    });
  });
});

describe("a project using a reusable workflow", () => {
  function twoProjectsSharing(over: Record<string, unknown> = {}): Project {
    project = buildProject({ name: "Cockpit", prefix: "CK", repoPath: repo });
    saveProject(project);
    const other = buildProject({ name: "Rover", prefix: "RV", repoPath: repo });
    saveProject(other);
    const shared = setReusableWorkflow({ name: "Frontend", maxParallel: 1, statuses: RULES, ...over }).workflow;
    project = assignReusableWorkflow(project, shared.id);
    return assignReusableWorkflow(other, shared.id);
  }

  it("runs an issue in each project, counting its limit per project", () => {
    const other = twoProjectsSharing();
    makeIssue("Refining");
    makeIssue("Refining", {}, other);

    engine.fill();

    expect(sm.sessions).toHaveLength(2);
    expect(sm.sessions.map((s) => s.cwd)).toEqual([repo, repo]);
  });

  it("runs a user skill when the project's repo has none", () => {
    const claudeDir = process.env.CLAUDE_CONFIG_DIR as string;
    mkdirSync(path.join(claudeDir, "skills", "user-plan"), { recursive: true });
    writeFileSync(path.join(claudeDir, "skills", "user-plan", "SKILL.md"), "---\nname: user-plan\n---\nDo it.\n");
    setup({ ...RULES, Refining: { ...PLAN, skill: "user-plan" } });
    makeIssue("Refining");

    engine.fill();

    expect(sm.sessions).toHaveLength(1);
    expect(sm.sessions[0].messages[0]).toContain(path.join(claudeDir, "skills", "user-plan", "SKILL.md"));
  });

  it("prefers the repo's copy when both have the skill", () => {
    const claudeDir = process.env.CLAUDE_CONFIG_DIR as string;
    mkdirSync(path.join(claudeDir, "skills", "plan-issue"), { recursive: true });
    writeFileSync(path.join(claudeDir, "skills", "plan-issue", "SKILL.md"), "---\nname: plan-issue\n---\nUser copy.\n");
    setup();
    makeIssue("Refining");

    engine.fill();

    expect(sm.sessions[0].messages[0]).toContain(".claude/skills/plan-issue/SKILL.md");
    expect(sm.sessions[0].messages[0]).not.toContain(path.join(claudeDir, "skills", "plan-issue", "SKILL.md"));
  });
});

describe("telling a running agent something", () => {
  function startRunning(rules: Record<string, unknown> = RULES): Issue {
    setup(rules);
    const issue = makeIssue("Refining");
    engine.start();
    engine.fill();
    return issue;
  }

  it("sends the text, then records it, and only when the CLI took it", async () => {
    const issue = startRunning();
    expect(engine.tellable(issue.key)).toBe(true);
    await engine.tell(issue.key, "  use the blue one  ");
    expect(sm.sendDuringTurn).toHaveBeenCalledWith("s1", `Message from the user while you work on ${issue.key}:\n\nuse the blue one`);
    expect(getIssue(issue.key)?.comments.at(-1)).toMatchObject({
      body: "Told the agent running `plan-issue`:\n\nuse the blue one",
      author: { kind: "user" },
    });

    sm.sendDuringTurn.mockResolvedValueOnce(false);
    await expect(engine.tell(issue.key, "again")).rejects.toThrow("The agent cannot take a message right now. Try again in a moment.");
    expect(getIssue(issue.key)?.comments).toHaveLength(1);
  });

  it("refuses with each of its messages", async () => {
    const issue = startRunning();
    await expect(engine.tell(issue.key, "   ")).rejects.toThrow("Say something first");
    await expect(engine.tell(issue.key, "x".repeat(4001))).rejects.toThrow("Keep it under 4,000 characters");
    await expect(engine.tell("CK-99", "hi")).rejects.toThrow("No agent is working on CK-99");
    moveAs(issue.key, "Plan Review", runActor(issue.key));
    expect(engine.tellable(issue.key)).toBe(false);
    await expect(engine.tell(issue.key, "hi")).rejects.toThrow(`The agent has finished its work on ${issue.key}`);
    expect(sm.sendDuringTurn).not.toHaveBeenCalled();
  });

  it("is not offered on the stream runtime", async () => {
    const issue = startRunning(plan({ runtime: "stream" }));
    expect(engine.tellable(issue.key)).toBe(false);
    await expect(engine.tell(issue.key, "hi")).rejects.toThrow("This agent cannot take a message while it works");
  });

  it("does not undo what the agent saved while the send was pending", async () => {
    const issue = startRunning();
    let confirm: (taken: boolean) => void = () => {};
    sm.sendDuringTurn.mockImplementationOnce(() => new Promise<boolean>((resolve) => (confirm = resolve)));
    const told = engine.tell(issue.key, "hello");
    moveAs(issue.key, "Plan Review", runActor(issue.key));
    confirm(true);
    await told;
    const after = getIssue(issue.key);
    expect(after?.status).toBe("Plan Review");
    expect(after?.comments.at(-1)?.body).toContain("hello");
  });

  it("saves nothing when the issue is gone by the time it was taken", async () => {
    const issue = startRunning();
    let confirm: (taken: boolean) => void = () => {};
    sm.sendDuringTurn.mockImplementationOnce(() => new Promise<boolean>((resolve) => (confirm = resolve)));
    const told = engine.tell(issue.key, "hello");
    rmSync(path.join(dir, "issues"), { recursive: true, force: true });
    confirm(true);
    await expect(told).resolves.toBeUndefined();
  });
});

describe("a project with more than one workflow", () => {
  /** The main one checks its issues at Validation, and so does onboarding, with
   *  a skill of its own. */
  const CHECKED = {
    ...RULES,
    Implementation: { ...BUILD, next: ["Validation"] },
    Validation: { kind: "agent", skill: "validate-issue", maxParallel: 1, next: ["Code Review"] },
  };
  const ONBOARDING = {
    Onboarding: { kind: "agent", skill: "onboard-supplier", next: ["Validation"] },
    Validation: { kind: "agent", skill: "check-supplier", next: ["Done", "Onboarding"] },
  };
  let onboarding: string;

  beforeEach(() => {
    for (const name of ["validate-issue", "onboard-supplier", "check-supplier"]) skill(name);
    setup(CHECKED);
    onboarding = addProjectWorkflow(project, { name: "Supplier onboarding", maxParallel: 1, statuses: ONBOARDING }).workflow.id as string;
  });

  const names = () => sm.sessions.map((s) => s.name);

  it("works an issue by the workflow it was given, at a status both of them use", () => {
    const main = makeIssue("Validation");
    const supplier = makeIssue("Validation", { workflowId: onboarding });
    engine.fill();
    expect(names()).toEqual([`[${main.key}] validate-issue`, `[${supplier.key}] check-supplier`]);
    expect(sm.sessions[0].messages[0]).not.toContain("Workflow:");
    const prompt = sm.sessions[1].messages[0];
    expect(prompt).toContain("Workflow: Supplier onboarding");
    expect(prompt).toContain('- "Done"');
    expect(prompt).toContain('- "Onboarding"');
    expect(prompt).not.toContain("Code Review");
  });

  it("leaves an issue alone at a status only another of the workflows uses", () => {
    makeIssue("Refining", { workflowId: onboarding });
    makeIssue("Onboarding");
    engine.fill();
    expect(names()).toEqual([]);
  });

  it("goes through no workflow once the one an issue was given is removed", () => {
    const supplier = makeIssue("Validation", { workflowId: onboarding });
    engine.forget(project.id, onboarding);
    deleteWorkflow(project.id, onboarding);
    engine.fill();
    // Not the main one's Validation: nobody asked for that work.
    expect(names()).toEqual([]);
    expect(() => engine.retry(supplier.key)).toThrow(/not at a status an agent works on/);
  });

  it("counts each workflow's issues on its own, within the limit across them all", () => {
    makeIssue("Refining");
    makeIssue("Refining");
    makeIssue("Onboarding", { workflowId: onboarding });
    makeIssue("Onboarding", { workflowId: onboarding });
    engine.fill();
    // Two of the main one's five, and onboarding's one at a time.
    expect(names().filter((n) => n.includes("plan-issue"))).toHaveLength(2);
    expect(names().filter((n) => n.includes("onboard-supplier"))).toHaveLength(1);
    expect(engine.activity().queued).toMatchObject([{ status: "Onboarding", skill: "onboard-supplier" }]);
  });

  it("keeps work that must not overlap apart whichever workflow it is in", () => {
    const merge = { kind: "agent", skill: "accept-issue", maxParallel: 1, next: ["Done"] };
    skill("accept-issue");
    setProjectWorkflow(project, { statuses: { Accepted: merge } });
    setProjectWorkflow(project, { statuses: { Accepted: merge } }, onboarding);
    makeIssue("Accepted");
    makeIssue("Accepted", { workflowId: onboarding });
    // The same column with another skill in it is other work: the one started
    // first does not take the main workflow's one place there.
    makeIssue("Validation", { workflowId: onboarding, priority: 1 });
    makeIssue("Validation");
    setDefaults({ workflowMaxParallel: 9 });
    setProjectWorkflow(project, { maxParallel: 9 }, onboarding);
    engine.fill();
    expect(names().filter((n) => n.includes("accept-issue"))).toHaveLength(1);
    expect(names().filter((n) => n.includes("validate-issue") || n.includes("check-supplier"))).toHaveLength(2);
  });

  it("stops and lets go of only the removed workflow's issues", () => {
    const main = makeIssue("Refining");
    const supplier = makeIssue("Onboarding", { workflowId: onboarding });
    const held = makeIssue("Validation", { attention: { workStatus: "Validation", reason: "It broke", at: 1 } });
    const heldToo = makeIssue("Validation", { workflowId: onboarding, attention: { workStatus: "Validation", reason: "It broke", at: 1 } });
    engine.fill();
    expect(names()).toHaveLength(2);
    engine.forget(project.id, onboarding);
    expect(loadWorkflowRuns(supplier.key)).toMatchObject([{ status: "stopped" }]);
    expect(loadWorkflowRuns(main.key)).toMatchObject([{ status: "running" }]);
    expect(getIssue(heldToo.key)?.attention).toBeUndefined();
    expect(getIssue(held.key)?.attention).toBeDefined();
    engine.forget(project.id, "all");
    expect(loadWorkflowRuns(main.key)).toMatchObject([{ status: "stopped" }]);
    expect(getIssue(held.key)?.attention).toBeUndefined();
  });

  it("says what each status is in each of them, and which an issue can be given", () => {
    const yours = makeIssue("Plan Review");
    // Plan Review is a person's in the main workflow and nothing in this one.
    makeIssue("Plan Review", { workflowId: onboarding });
    const activity = engine.activity();
    expect(activity.others).toEqual({ [project.id]: [{ id: onboarding, name: "Supplier onboarding" }] });
    expect(activity.statuses[project.id].filter((s) => s.status === "Validation")).toEqual([
      { status: "Validation", workflow: "Main", kind: "agent", skill: "validate-issue" },
      { status: "Validation", workflow: "Supplier onboarding", kind: "agent", skill: "check-supplier" },
    ]);
    expect(activity.waiting.map((w) => w.issueKey)).toEqual([yours.key]);
  });

  it("carries on a cut-short run by the issue's own workflow", () => {
    const supplier = makeIssue("Validation", { workflowId: onboarding });
    oldRun(supplier, "cut", { workStatus: "Validation", skill: "check-supplier", from: "Validation", status: "running", to: undefined });
    engine.start();
    expect(loadWorkflowRuns(supplier.key)).toMatchObject([{ id: "cut", status: "failure" }]);
    engine.fill();
    expect(names()).toEqual([`[${supplier.key}] check-supplier`]);
  });

  it("can use a reusable workflow beside the main one", () => {
    const shared = setReusableWorkflow({
      name: "Investigation",
      statuses: { Investigating: { kind: "agent", skill: "plan-issue", next: ["Done"] } },
    }).workflow;
    addReusableWorkflow(getProject(project.id) as Project, shared.id);
    const issue = makeIssue("Investigating", { workflowId: shared.id });
    makeIssue("Investigating");
    engine.fill();
    expect(names()).toEqual([`[${issue.key}] plan-issue`]);
  });
});
