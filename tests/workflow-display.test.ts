// How a workflow and an issue's place in it read on screen.

import { describe, expect, it } from "vitest";
import {
  agentStatuses,
  agentSummary,
  formatDuration,
  infoForStatus,
  issueFlows,
  newRule,
  orderByWorkflow,
  questionTexts,
  ruleProblem,
  type StatusInfo,
  statusRows,
  statusTag,
  statusTagTitle,
  stopStates,
  stopSummary,
  trackPosition,
  trackStops,
  type WorkflowActivityView,
  workflowStepOrder,
} from "@/lib/workflow-display";
import type { WorkflowStatusRule } from "@/types";

const RULES: Record<string, WorkflowStatusRule> = {
  Refining: { kind: "agent", skill: "plan-issue", next: ["Plan Review", "Needs Detail"], thinkingLevel: "high" },
  "Plan Review": {
    kind: "human",
    review: "plan",
    next: [
      { status: "Implementation", label: "Approve", role: "approve" },
      { status: "Refining", label: "Send back", role: "sendBack" },
    ],
  },
  Implementation: { kind: "agent", skill: "implement-issue", next: ["Code Review"] },
  "Code Review": { kind: "human", next: [{ status: "Accepted", label: "Accept" }] },
};
const ORDER = ["Backlog", "Refining", "Plan Review", "Implementation", "Code Review", "Accepted", "Done"];

function activity(over: Partial<WorkflowActivityView> = {}): WorkflowActivityView {
  return { enabled: true, paused: false, slots: { used: 1, max: 2 }, running: [], queued: [], waiting: [], attention: [], ...over };
}

const row = (issueKey: string, status: string, skill?: string) => ({
  issueKey,
  title: issueKey,
  projectId: "p1",
  status,
  ...(skill ? { skill } : {}),
});

describe("an issue's state", () => {
  it("is read from the activity, and what needs a person wins", () => {
    const flows = issueFlows(
      activity({
        queued: [row("CK-1", "Refining", "plan-issue"), row("CK-4", "Refining", "plan-issue")],
        running: [{ ...row("CK-2", "Refining", "plan-issue"), runId: "r", sessionId: "s2", startedAt: 5 }],
        waiting: [row("CK-3", "Plan Review")],
        // Held and still listed as queued for a moment.
        attention: [{ ...row("CK-4", "Refining", "plan-issue"), reason: "It broke", at: 9 }],
      }),
    );
    expect(flows.get("CK-1")).toEqual({ state: "queued", status: "Refining", skill: "plan-issue" });
    expect(flows.get("CK-2")).toEqual({ state: "running", status: "Refining", skill: "plan-issue", sessionId: "s2", startedAt: 5 });
    expect(flows.get("CK-3")).toEqual({ state: "yours", status: "Plan Review" });
    expect(flows.get("CK-4")).toEqual({ state: "attention", status: "Refining", skill: "plan-issue", reason: "It broke" });
    expect(issueFlows(null).size).toBe(0);
    expect(issueFlows(undefined).size).toBe(0);
  });
});

describe("an issue that is asking, or queued while paused", () => {
  const asking = { ...row("CK-2", "Refining", "plan-issue"), runId: "r", sessionId: "s2", question: "Which one?", at: 3 };

  it("reads asking over running, and holds it below attention", () => {
    const running = { ...row("CK-2", "Refining", "plan-issue"), runId: "r", sessionId: "s2", startedAt: 5 };
    const flows = issueFlows(
      activity({
        running: [running],
        asking: [asking, { ...asking, issueKey: "CK-3" }],
        attention: [{ ...row("CK-3", "Refining", "plan-issue"), reason: "It broke", at: 9 }],
      }),
    );
    expect(flows.get("CK-2")).toEqual({
      state: "asking",
      status: "Refining",
      skill: "plan-issue",
      sessionId: "s2",
      question: "Which one?",
    });
    expect(flows.get("CK-3")?.state).toBe("attention");
  });

  it("marks a queued issue as paused only when the engine is", () => {
    const queued = [row("CK-1", "Refining", "plan-issue")];
    expect(issueFlows(activity({ queued, paused: true })).get("CK-1")).toEqual({
      state: "queued",
      status: "Refining",
      skill: "plan-issue",
      paused: true,
    });
    expect(issueFlows(activity({ queued })).get("CK-1")).not.toHaveProperty("paused");
  });
});

describe("the questions in an AskUserQuestion input", () => {
  it("lists their texts, and is empty for anything else", () => {
    expect(questionTexts(JSON.stringify({ questions: [{ question: "One?" }, { question: "Two?" }, { header: "x" }, null] }))).toEqual([
      "One?",
      "Two?",
    ]);
    expect(questionTexts("{}")).toEqual([]);
    expect(questionTexts('{"questions":"no"}')).toEqual([]);
    expect(questionTexts("null")).toEqual([]);
    expect(questionTexts("not json")).toEqual([]);
    expect(questionTexts("")).toEqual([]);
  });
});

describe("how long something took", () => {
  it("is in seconds, minutes or hours", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(252_000)).toBe("4m 12s");
    expect(formatDuration(7_500_000)).toBe("2h 05m");
    expect(formatDuration(undefined)).toBe("");
    expect(formatDuration(-1)).toBe("");
    expect(formatDuration(Number.NaN)).toBe("");
  });
});

describe("what a status heading says", () => {
  const agent: StatusInfo = { status: "Refining", kind: "agent", skill: "plan-issue" };
  const yours: StatusInfo = { status: "Plan Review", kind: "human", review: "plan" };

  it("is the project's own, or shared only when every project agrees", () => {
    const statuses = {
      p1: [agent, yours],
      p2: [
        { ...agent, skill: "other-plan" },
        { status: "Plan Review", kind: "agent" as const, skill: "x" },
      ],
    };
    expect(infoForStatus(statuses, "Refining", "p1")).toEqual(agent);
    expect(infoForStatus(statuses, "Refining", "p2")?.skill).toBe("other-plan");
    expect(infoForStatus(statuses, "Backlog", "p1")).toBeUndefined();
    expect(infoForStatus(statuses, "Refining", "nope")).toBeUndefined();
    // Across projects: the same everywhere, or nothing.
    expect(infoForStatus({ p1: [yours], p2: [yours] }, "Plan Review")).toEqual(yours);
    expect(infoForStatus(statuses, "Refining")).toBeUndefined();
    expect(infoForStatus(statuses, "Plan Review")).toBeUndefined();
    expect(infoForStatus(statuses, "Backlog")).toBeUndefined();
    expect(infoForStatus(undefined, "Refining")).toBeUndefined();
  });

  it("is a word or two, with the whole of it for a tooltip", () => {
    expect(statusTag(agent)).toBe("plan-issue");
    expect(statusTag({ status: "X", kind: "agent" })).toBe("Agent");
    expect(statusTag(yours)).toBe("Yours");
    expect(statusTagTitle(agent)).toBe('An agent runs the "plan-issue" skill on issues here');
    expect(statusTagTitle({ ...agent, missing: true })).toContain('there is no "plan-issue" skill in the repo, so nothing starts');
    expect(statusTagTitle(yours)).toBe("Issues here wait for you to review the plan");
    expect(statusTagTitle({ status: "Code Review", kind: "human" })).toBe("Issues here wait for you");
  });
});

describe("the workflow page's rows", () => {
  it("are the board's statuses in order, with any the workflow names that the board lacks after them", () => {
    const rows = statusRows({ ...RULES, Triage: { kind: "human", next: [] } }, ORDER);
    expect(rows.map((r) => [r.status, r.rule?.kind])).toEqual([
      ["Backlog", undefined],
      ["Refining", "agent"],
      ["Plan Review", "human"],
      ["Implementation", "agent"],
      ["Code Review", "human"],
      ["Accepted", undefined],
      ["Done", undefined],
      ["Triage", "human"],
    ]);
    // A status is found by its own name only.
    expect(statusRows(RULES, ["toString"])[0]).toEqual({ status: "toString", rule: undefined });
  });

  it("know where an agent works", () => {
    expect(agentStatuses(RULES)).toEqual(["Refining", "Implementation"]);
  });

  it("sum up an agent in a few words", () => {
    expect(agentSummary({ kind: "agent", skill: "s", next: ["x"] })).toBe("Default model");
    expect(
      agentSummary({ kind: "agent", skill: "s", next: ["x"], model: "opus", thinkingLevel: "high", permission: "ask", maxParallel: 1 }),
    ).toBe("opus · thinking high · asks you · 1 at once");
    expect(agentSummary({ kind: "agent", skill: "s", next: ["x"], model: "claude-opus", permission: "allowlist" }, "Opus")).toBe(
      "Opus · listed tools only",
    );
  });

  it("start a rule of each kind blank", () => {
    expect(newRule("human")).toEqual({ kind: "human", next: [] });
    expect(newRule("agent")).toEqual({ kind: "agent", skill: "", next: [""], permission: "bypass" });
  });

  it("say what a rule still needs before it can be saved", () => {
    const rules: Record<string, WorkflowStatusRule> = {
      ...RULES,
      A1: { kind: "agent", skill: "", next: ["Done"] },
      A2: { kind: "agent", skill: "s", next: [""] },
      H1: { kind: "human", review: "plan", next: [{ status: "Done", label: "Approve", role: "approve" }] },
      H2: { kind: "human", next: [] },
    };
    expect(ruleProblem(rules, "A1")).toMatch(/Choose the skill/);
    expect(ruleProblem(rules, "A2")).toMatch(/Choose where the issue goes/);
    expect(ruleProblem(rules, "H1")).toMatch(/approving and where sending back/);
    for (const fine of ["H2", "Refining", "Plan Review", "Backlog"]) expect(ruleProblem(rules, fine), fine).toBeUndefined();
  });
});

describe("the workflow's own order", () => {
  it("follows each step's primary outcome, not its send-backs", () => {
    expect(workflowStepOrder(RULES)).toEqual(["Refining", "Plan Review", "Implementation", "Code Review"]);
  });

  it("keeps columns the workflow does not use in their order around its steps", () => {
    const columns = ["Backlog", "Needs Detail", "Refining", "Plan Review", "Implementation", "Validation", "Code Review", "Done"].map(
      (name) => ({ name }),
    );
    expect(orderByWorkflow(columns, RULES).map((c) => c.name)).toEqual([
      "Backlog",
      "Needs Detail",
      "Refining",
      "Plan Review",
      "Implementation",
      "Code Review",
      "Validation",
      "Done",
    ]);
  });

  it("leaves the columns alone when the workflow has no steps", () => {
    const columns = [{ name: "Backlog" }, { name: "Done" }];
    expect(orderByWorkflow(columns, {})).toEqual(columns);
  });
});

describe("an issue's progress", () => {
  const stops = trackStops(RULES, ORDER);

  it("is drawn through where an agent works or a person decides, in board order", () => {
    expect(stops).toEqual([
      { status: "Refining", kind: "agent", skill: "plan-issue" },
      { status: "Plan Review", kind: "human", review: "plan" },
      { status: "Implementation", kind: "agent", skill: "implement-issue" },
      { status: "Code Review", kind: "human" },
    ]);
    expect(stops.map(stopSummary)).toEqual([
      "An agent runs plan-issue",
      "Waits for you to review the plan",
      "An agent runs implement-issue",
      "Waits for you to decide",
    ]);
  });

  it("puts an issue at the stop its status is", () => {
    expect(trackPosition(stops, "Refining")).toBe(0);
    expect(trackPosition(stops, "Plan Review")).toBe(1);
    expect(trackPosition(stops, "Code Review")).toBe(3);
    expect(trackPosition(stops, "Backlog")).toBe(-1);
    expect(trackPosition(stops, "Done")).toBe(-1);
  });

  it("marks what is behind, here and ahead", () => {
    expect(stopStates(4, 1)).toEqual(["done", "current", "ahead", "ahead"]);
    expect(stopStates(3, -1)).toEqual(["ahead", "ahead", "ahead"]);
    expect(stopStates(0, 0)).toEqual([]);
  });
});
