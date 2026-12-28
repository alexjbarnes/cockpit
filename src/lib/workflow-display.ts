// How a workflow and an issue's place in it read on screen: pure helpers the
// issue page, the lists and the workflow settings share.

import type { Workflow, WorkflowAgentRule, WorkflowRun, WorkflowStatusRule } from "@/types";

/** Where one of a project's workflows comes from: its own, a reusable one, a
 *  reusable one that is gone, or nowhere when the project has none. */
export type WorkflowSource =
  { kind: "own" } | { kind: "reusable"; id: string; name: string } | { kind: "missing"; id: string } | { kind: "none" };

/** One of a project's workflows as a list shows it. */
export interface ListedWorkflow {
  /** What an issue names it by, or null for the main one. */
  id: string | null;
  name: string;
  workflow: Workflow | null;
  source: WorkflowSource;
}

/** A project as /api/workflows lists it, with its workflows, the main one first. */
export interface ListedProject {
  id: string;
  name: string;
  prefix: string;
  repoPath: string | null;
  workflows: ListedWorkflow[];
}

/** What stands where a project's main workflow would be, when it has none. */
export const NO_WORKFLOW_NAME = "No workflow";

/**
 * What an issue can be given: the project's main workflow and the ones beside
 * it. A project with none as its main one still has the choice of leaving an
 * issue without.
 */
export function workflowChoices(workflows: readonly Pick<ListedWorkflow, "id" | "name">[]): { id: string | null; name: string }[] {
  const main = workflows.find((w) => w.id === null);
  return [
    { id: null, name: main?.name ?? NO_WORKFLOW_NAME },
    ...workflows.filter((w) => w.id !== null).map(({ id, name }) => ({ id, name })),
  ];
}

/** The statuses worth offering an issue that goes through the workflow `id`:
 *  the project's, less those where only its other workflows do something. */
export function statusesFor(order: readonly string[], workflows: readonly ListedWorkflow[], id: string | null): string[] {
  const usedBy = (list: readonly ListedWorkflow[]) => new Set(list.flatMap((w) => Object.keys(w.workflow?.statuses ?? {})));
  const own = usedBy(workflows.filter((w) => w.id === id));
  const theirs = usedBy(workflows.filter((w) => w.id !== id));
  return order.filter((status) => own.has(status) || !theirs.has(status));
}

/**
 * The workflows a blank one can start as a copy of: every one with something
 * in it but the one being written. One beside it in its project comes first and
 * goes by its name; another project's goes by the project's, with its own too
 * when that project has several.
 */
export function copyChoices(
  projects: readonly ListedProject[],
  here?: { projectId: string; workflowId: string | null },
): { key: string; label: string; statuses: Rules }[] {
  const beside = projects.filter((p) => p.id === here?.projectId);
  const elsewhere = projects.filter((p) => p.id !== here?.projectId);
  return [...beside, ...elsewhere].flatMap((p) =>
    p.workflows.flatMap(({ id, name, workflow }) => {
      const mine = p.id === here?.projectId;
      if (!workflow || Object.keys(workflow.statuses).length === 0 || (mine && id === here.workflowId)) return [];
      const label = mine ? `${name} (this project)` : p.workflows.length > 1 ? `${p.name}: ${name}` : p.name;
      return [{ key: `${p.id}/${id ?? ""}`, label, statuses: workflow.statuses }];
    }),
  );
}

/** What the workflow is doing with an issue right now, in the order a person cares. */
export type FlowState = "attention" | "yours" | "running" | "queued";

export interface IssueFlow {
  state: FlowState;
  /** Where the issue is. */
  status: string;
  /** The skill an agent runs on it, when one does. */
  skill?: string;
  /** Why it is held, for "attention". */
  reason?: string;
  /** The session to watch, for "running". */
  sessionId?: string;
  startedAt?: number;
  /** Queued while the engine is paused, so nothing will take it yet. */
  paused?: boolean;
}

/** What happens at one of a project's statuses. */
export interface StatusInfo {
  status: string;
  /** What the workflow it is so in is called. */
  workflow?: string;
  kind: "agent" | "human";
  /** The skill run here. */
  skill?: string;
  /** The skill is not in the project's repo, so nothing starts. */
  missing?: boolean;
  review?: "plan";
  /** The skill each of the project's workflows runs here, when they differ. */
  skills?: { workflow: string; skill: string }[];
}

interface ActivityRow {
  issueKey: string;
  title: string;
  projectId: string;
  status: string;
  skill?: string;
}

/** The shape /api/workflows/activity answers with. */
export interface WorkflowActivityView {
  enabled: boolean;
  paused: boolean;
  slots: { used: number; max: number };
  running: (ActivityRow & { runId: string; sessionId: string; startedAt: number })[];
  queued: ActivityRow[];
  waiting: ActivityRow[];
  attention: (ActivityRow & { reason: string; at: number })[];
  statuses?: Record<string, StatusInfo[]>;
  /** Per project: the workflows an issue can be given instead of the main one. */
  others?: Record<string, { id: string; name: string }[]>;
  blocked?: { projectId: string; status: string; skill: string }[];
}

/**
 * What happens at a status, for a list's section heading. With a project it is
 * that project's: when its workflows run different skills there, that an agent
 * works and which skill is whose, or just the one of the workflow named.
 * Across all projects it is given only when every workflow that uses the
 * status agrees on it, since the heading is shared and a wrong label is worse
 * than none.
 */
export function infoForStatus(
  statuses: Record<string, StatusInfo[]> | undefined,
  status: string,
  projectId?: string,
  workflow?: string,
): StatusInfo | undefined {
  const lists = projectId ? [statuses?.[projectId] ?? []] : Object.values(statuses ?? {});
  const all = lists.flat().filter((s) => s.status === status && (workflow === undefined || s.workflow === workflow));
  const [first] = all;
  if (!first || all.some((s) => s.kind !== first.kind)) return undefined;
  if (all.every((s) => s.skill === first.skill)) return first;
  if (!projectId) return undefined;
  return {
    status,
    kind: first.kind,
    ...(all.some((s) => s.missing) ? { missing: true } : {}),
    skills: all.map((s) => ({ workflow: s.workflow ?? "", skill: s.skill ?? "" })),
  };
}

/** The few words a status's heading carries: what runs here, or whose it is. */
export function statusTag(info: StatusInfo): string {
  if (info.kind === "human") return "Yours";
  return info.skill ?? "Agent";
}

/** The same, said in full for a tooltip. */
export function statusTagTitle(info: StatusInfo): string {
  if (info.kind === "human") return info.review === "plan" ? "Issues here wait for you to review the plan" : "Issues here wait for you";
  if (info.skills) {
    const each = info.skills.map((s) => `"${s.skill}" for ${s.workflow}`).join(", ");
    return `An agent runs a skill on issues here, by their workflow: ${each}${info.missing ? ". One of them is not in the repo, so it does not start" : ""}`;
  }
  const missing = info.missing ? `, but there is no "${info.skill}" skill in the repo, so nothing starts` : "";
  return `An agent runs the "${info.skill}" skill on issues here${missing}`;
}

/**
 * Each issue's state, by key. An issue can be in more than one list for a
 * moment (held and still marked running while its session is torn down), so
 * the one that needs a person wins.
 */
export function issueFlows(activity: WorkflowActivityView | null | undefined): Map<string, IssueFlow> {
  const flows = new Map<string, IssueFlow>();
  if (!activity) return flows;
  for (const q of activity.queued)
    flows.set(q.issueKey, { state: "queued", status: q.status, skill: q.skill, ...(activity.paused ? { paused: true } : {}) });
  for (const r of activity.running)
    flows.set(r.issueKey, { state: "running", status: r.status, skill: r.skill, sessionId: r.sessionId, startedAt: r.startedAt });
  for (const w of activity.waiting) flows.set(w.issueKey, { state: "yours", status: w.status });
  for (const a of activity.attention) flows.set(a.issueKey, { state: "attention", status: a.status, skill: a.skill, reason: a.reason });
  return flows;
}

export const FLOW_LABEL: Record<FlowState, string> = {
  attention: "Held",
  yours: "Yours",
  running: "Running",
  queued: "Queued",
};

/** One line on what the workflows are doing, for the bar above the issue list. */
/** How long something took or has been going: "45s", "4m 12s", "2h 05m". */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export const RUN_STATUS_LABEL: Record<WorkflowRun["status"], string> = {
  running: "Running",
  success: "Finished",
  failure: "Failed",
  timeout: "Ran out of time",
  stopped: "Stopped",
};

type Rules = Record<string, WorkflowStatusRule>;

function ruleOf(rules: Rules, status: string): WorkflowStatusRule | undefined {
  return Object.hasOwn(rules, status) ? rules[status] : undefined;
}

/** One line of the workflow page: a status of the project, and what happens there. */
export interface StatusRow {
  status: string;
  rule?: WorkflowStatusRule;
}

/**
 * The project's statuses in board order, each with its rule. A status the
 * workflow names that the board does not list (one about to be added, or
 * hidden) follows them, so nothing the workflow does is left off the page.
 */
export function statusRows(rules: Rules, order: readonly string[]): StatusRow[] {
  const rows: StatusRow[] = order.map((status) => ({ status, rule: ruleOf(rules, status) }));
  const listed = new Set(order);
  for (const status of Object.keys(rules)) if (!listed.has(status)) rows.push({ status, rule: rules[status] });
  return rows;
}

/** The statuses an agent works in. */
export function agentStatuses(rules: Rules): string[] {
  return Object.keys(rules).filter((status) => rules[status].kind === "agent");
}

/** A place on an issue's way through its workflow: where an agent works on it or a person decides. */
export interface TrackStop {
  status: string;
  kind: "agent" | "human";
  skill?: string;
  review?: "plan";
}

/** Where a step sends an issue when nothing goes wrong: the first outcome it lists. */
function firstOutcome(rule: WorkflowStatusRule | undefined): string | undefined {
  if (!rule) return undefined;
  return rule.kind === "agent" ? rule.next.find(Boolean) : rule.next.find((c) => c.status)?.status;
}

/**
 * The order an issue goes through a workflow's own steps in. That is the
 * board's order, except that a step comes after the one that leads to it: a
 * board shared by several workflows cannot be in the order of them all, and a
 * status added to it goes last wherever it belongs. Where steps lead round to
 * each other, a send-back listed first, the board's order says which is the
 * way forward.
 */
export function workflowStepOrder(rules: Rules, board: readonly string[] = []): string[] {
  const steps = statusRows(rules, board).flatMap(({ status, rule }) => (rule ? [status] : []));
  const rank = new Map(steps.map((status, i) => [status, i]));
  const leadsTo = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    for (let at: string | undefined = from; at && !seen.has(at); at = firstOutcome(ruleOf(rules, at))) {
      if (at === to) return true;
      seen.add(at);
    }
    return false;
  };
  const goesBack = (from: string, to: string) => (rank.get(to) ?? 0) <= (rank.get(from) ?? 0) && leadsTo(to, from);
  const order = new Set<string>();
  const place = (status: string) => {
    if (order.has(status)) return;
    for (const from of steps) if (firstOutcome(rules[from]) === status && !goesBack(from, status)) place(from);
    order.add(status);
  };
  for (const status of steps) place(status);
  return [...order];
}

/**
 * The board's columns with the workflow's steps together, in the workflow's
 * order, where the first step sat. A column the workflow does not use keeps
 * its own order around them, so the workflow never has to name Backlog, Done
 * or anything else it does not run.
 */
export function orderByWorkflow<T extends { name: string }>(columns: T[], rules: Rules): T[] {
  const steps = workflowStepOrder(
    rules,
    columns.map((column) => column.name),
  );
  if (steps.length === 0) return columns;
  const stepSet = new Set(steps);
  const first = columns.findIndex((column) => stepSet.has(column.name));
  if (first === -1) return columns;
  const before = columns.slice(0, first).filter((column) => !stepSet.has(column.name));
  const after = columns.filter((column, i) => i > first && !stepSet.has(column.name));
  const byName = new Map(columns.map((column) => [column.name, column]));
  const block = steps.map((status) => byName.get(status)).filter((column): column is T => column !== undefined);
  return [...before, ...block, ...after];
}

/** The stops an issue's progress is drawn through, in the order it comes to them. */
export function trackStops(rules: Rules, board: readonly string[]): TrackStop[] {
  return workflowStepOrder(rules, board).map((status) => {
    const rule = rules[status];
    return rule.kind === "agent"
      ? { status, kind: "agent", skill: rule.skill }
      : { status, kind: "human", ...(rule.review ? { review: rule.review } : {}) };
  });
}

/** The stop an issue in `status` is at: -1 when it is at none. */
export function trackPosition(stops: readonly TrackStop[], status: string): number {
  return stops.findIndex((s) => s.status === status);
}

/** Where each stop stands for an issue at stop `at`: behind it, on it, or ahead. */
export function stopStates(count: number, at: number): ("done" | "current" | "ahead")[] {
  return Array.from({ length: count }, (_, i) => (at === -1 ? "ahead" : i < at ? "done" : i === at ? "current" : "ahead"));
}

/** What a stop is, in a sentence. */
export function stopSummary(stop: TrackStop): string {
  if (stop.kind === "agent") return `An agent runs ${stop.skill}`;
  return stop.review === "plan" ? "Waits for you to review the plan" : "Waits for you to decide";
}

const PERMISSION_LABEL = { bypass: "", allowlist: "listed tools only", ask: "asks you" } as const;

/** An agent's settings in a few words, after the skill it runs. */
export function agentSummary(rule: WorkflowAgentRule, modelName?: string): string {
  const parts = [modelName || rule.model || "Default model"];
  if (rule.thinkingLevel) parts.push(`thinking ${rule.thinkingLevel}`);
  const permission = PERMISSION_LABEL[rule.permission ?? "bypass"];
  if (permission) parts.push(permission);
  if (rule.maxParallel) parts.push(`${rule.maxParallel} at once`);
  return parts.join(" · ");
}

/** A rule as a blank form starts it. */
export function newRule(kind: WorkflowStatusRule["kind"]): WorkflowStatusRule {
  if (kind === "human") return { kind, next: [] };
  return { kind, skill: "", next: [""], permission: "bypass" };
}

/**
 * What stops a set of rules being saved, in words for the person editing
 * them. The server checks the same things; this says so before they press Save.
 */
export function ruleProblem(rules: Rules, status: string): string | undefined {
  const rule = ruleOf(rules, status);
  if (!rule) return undefined;
  if (rule.kind === "agent") {
    if (!rule.skill) return "Choose the skill the agent runs.";
    if (rule.next.filter(Boolean).length === 0) return "Choose where the issue goes when the agent finishes.";
    return undefined;
  }
  if (
    rule.review === "plan" &&
    (!rule.next.some((c) => c.role === "approve" && c.status) || !rule.next.some((c) => c.role === "sendBack" && c.status))
  ) {
    return "Choose where approving and where sending back move the issue.";
  }
  return undefined;
}
