// Workflows and their runs, on disk.
//
// A workflow says, for each of a project's statuses, what happens to an issue
// there. Nothing (the status is not named), an agent working on it by running a
// skill, or waiting for a person. An agent's status is also where its issues
// wait: there is no separate queue status.
//
// A project has a main workflow, which its issues go through, and can have
// others beside it, each with a name and an id, that an issue is given instead:
// a short one for an investigation, say. They share the project's board, so a
// status two of them name can mean different work in each. Any of them is
// either the project's own, kept in workflows.json with its projectId, or a
// reusable one defined outside any project and used by several.
//
// Each run of an agent on an issue is kept in that issue's own file under
// workflow-runs/, so two issues worked at the same moment never write the same
// file.
//
// Synchronous and uncached, like issue-storage: a call reads, changes and
// writes before returning, so two writers in one process cannot interleave.

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NO_WORKFLOW_NAME } from "@/lib/workflow-display";
import {
  ISSUE_STATUSES,
  type Issue,
  type Project,
  type ReusableWorkflow,
  THINKING_LEVELS,
  WORKFLOW_PERMISSIONS,
  type Workflow,
  type WorkflowAgentRule,
  type WorkflowChoice,
  type WorkflowHumanRule,
  type WorkflowRun,
  type WorkflowStatusRule,
} from "@/types";
import { writeJsonAtomic } from "./atomic-write";
import { getDefaults } from "./defaults";
import {
  allowedStatusesFor,
  applyProjectUpdate,
  getProject,
  type IssueWorkflow,
  loadProjects,
  type ProjectUpdateInput,
  saveProject,
} from "./issue-storage";
import { getCockpitDir } from "./paths";
import { SKILL_NAME } from "./skills";

/** Runs kept per issue. The oldest go first. */
export const WORKFLOW_MAX_RUNS_PER_ISSUE = 100;

/** Statuses an issue comes to rest in. Nothing is queued or worked there: the
 *  engine removes the issue's worktree when it arrives. */
const FINISHED: readonly string[] = ["Done", "Cancelled"];

function workflowsFile(): string {
  return join(getCockpitDir(), "workflows.json");
}

function runsDir(): string {
  return join(getCockpitDir(), "workflow-runs");
}

const SAFE_KEY = /^[A-Za-z0-9_-]{1,120}$/;

function runsFile(issueKey: string): string | undefined {
  const key = issueKey.toUpperCase();
  return SAFE_KEY.test(key) ? join(runsDir(), `${key}.json`) : undefined;
}

// ── Workflows ─────────────────────────────────────────────────────────

/** What a project's main workflow is called until it is given a name. */
export const MAIN_WORKFLOW_NAME = "Main";

/** Both kinds of workflow live in the same file: a project's own entry carries
 *  projectId, a reusable one carries kind and its own id. */
type StoredWorkflow = Workflow | ReusableWorkflow;

/** Whether a stored entry is a project's own workflow. An earlier build kept
 *  shared workflows made of named stages; those are left alone and ignored. */
function isWorkflow(value: unknown): value is Workflow {
  if (!value || typeof value !== "object") return false;
  const w = value as Partial<Workflow> & { kind?: unknown };
  return (
    w.kind !== "reusable" && typeof w.projectId === "string" && !!w.statuses && typeof w.statuses === "object" && !Array.isArray(w.statuses)
  );
}

/** Whether a stored entry is a reusable workflow. One that also carries a
 *  projectId is malformed and ignored rather than guessed at. */
function isReusableWorkflow(value: unknown): value is ReusableWorkflow {
  if (!value || typeof value !== "object") return false;
  const w = value as Partial<ReusableWorkflow> & { projectId?: unknown };
  return (
    w.kind === "reusable" &&
    w.projectId === undefined &&
    typeof w.id === "string" &&
    w.id !== "" &&
    typeof w.name === "string" &&
    w.name.trim() !== "" &&
    !!w.statuses &&
    typeof w.statuses === "object" &&
    !Array.isArray(w.statuses)
  );
}

/** A stored workflow without its legacy queue rules. A queue used to be a
 *  separate status a person moved an issue into before an agent worked it;
 *  that status is dropped, and issues left in it are not moved, so nothing
 *  starts on them by surprise. */
function withoutQueues<T extends StoredWorkflow>(workflow: T): T {
  let changed = false;
  const statuses: Record<string, WorkflowStatusRule> = {};
  for (const [status, rule] of Object.entries(workflow.statuses)) {
    if ((rule as { kind?: unknown }).kind === "queue") {
      changed = true;
      continue;
    }
    statuses[status] = rule;
  }
  return changed ? { ...workflow, statuses } : workflow;
}

/** The whole file, both kinds. Unknown and legacy entries are dropped here,
 *  which also drops them from the next write. */
function readWorkflowStore(): StoredWorkflow[] {
  const file = workflowsFile();
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { workflows?: unknown[] };
    if (!Array.isArray(parsed.workflows)) return [];
    return parsed.workflows.filter((entry): entry is StoredWorkflow => isWorkflow(entry) || isReusableWorkflow(entry)).map(withoutQueues);
  } catch {
    return [];
  }
}

/** Every write goes through here, so neither kind can drop the other. */
function writeWorkflowStore(entries: StoredWorkflow[]): void {
  writeJsonAtomic(workflowsFile(), { workflows: entries });
}

/** Put one entry in the file: where it was when it is there already, so a list
 *  of workflows keeps its order when one is edited, and at the end otherwise. */
function putWorkflow(entry: StoredWorkflow): void {
  const same = (other: StoredWorkflow): boolean =>
    isReusableWorkflow(entry)
      ? isReusableWorkflow(other) && other.id === entry.id
      : isWorkflow(other) && other.projectId === entry.projectId && other.id === entry.id;
  const store = readWorkflowStore();
  const at = store.findIndex(same);
  writeWorkflowStore(at === -1 ? [...store, entry] : store.map((other, i) => (i === at ? entry : other)));
}

/** Every project's own workflows, main ones and the others. */
export function loadWorkflows(): Workflow[] {
  return readWorkflowStore().filter(isWorkflow);
}

export function loadReusableWorkflows(): ReusableWorkflow[] {
  return readWorkflowStore().filter(isReusableWorkflow);
}

export function getReusableWorkflow(id: string): ReusableWorkflow | undefined {
  return loadReusableWorkflows().find((w) => w.id === id);
}

/** A project's own main workflow, ignoring any reusable one it selects. */
function ownWorkflowForProject(projectId: string): Workflow | undefined {
  return loadWorkflows().find((w) => w.projectId === projectId && w.id === undefined);
}

/** The reusable workflow a project selects as its main one, when it does. */
export function reusableForProject(project: Project | undefined): ReusableWorkflow | undefined {
  return project?.reusableWorkflowId ? getReusableWorkflow(project.reusableWorkflowId) : undefined;
}

/** A reusable workflow as one project has it: the same shape as its own, so
 *  callers need not tell them apart. */
function reusableIn(project: Project, shared: ReusableWorkflow, id?: string): Workflow {
  return {
    projectId: project.id,
    ...(id ? { id } : {}),
    name: shared.name,
    enabled: shared.enabled,
    maxParallel: shared.maxParallel,
    statuses: shared.statuses,
    createdAt: shared.createdAt,
    updatedAt: shared.updatedAt,
  };
}

/** One of the workflows an issue of a project can go through. */
export interface ProjectWorkflow {
  /** What an issue names it by. The main one has none. */
  id?: string;
  name: string;
  /** The reusable workflow it is, when it is not the project's own. */
  reusableId?: string;
  /** Undefined when that reusable workflow no longer exists. */
  workflow?: Workflow;
}

/** Every workflow an issue of the project can go through: the main one first,
 *  then its own others in the order they were made, then the reusable ones. */
export function projectWorkflows(project: Project): ProjectWorkflow[] {
  const store = readWorkflowStore();
  const own = store.filter(isWorkflow).filter((w) => w.projectId === project.id);
  const reusable = (sharedId: string, id?: string): ProjectWorkflow => {
    const shared = store.filter(isReusableWorkflow).find((w) => w.id === sharedId);
    return {
      ...(id ? { id } : {}),
      name: shared?.name ?? "Removed workflow",
      reusableId: sharedId,
      ...(shared ? { workflow: reusableIn(project, shared, id) } : {}),
    };
  };
  const main = own.find((w) => w.id === undefined);
  return [
    ...(project.reusableWorkflowId
      ? [reusable(project.reusableWorkflowId)]
      : main
        ? [{ name: main.name ?? MAIN_WORKFLOW_NAME, workflow: main }]
        : []),
    ...own.filter((w) => w.id !== undefined).map((w) => ({ id: w.id, name: w.name ?? "Unnamed workflow", workflow: w })),
    ...(project.extraReusableWorkflowIds ?? []).map((id) => reusable(id, id)),
  ];
}

/**
 * The main workflow a project's issues go through: the reusable one it selects,
 * or the project's own when it selects none. A pointer to a missing workflow
 * resolves to nothing rather than falling back to the own workflow, so a
 * dangling reference cannot start unexpected work.
 */
export function workflowForProject(project: Project | undefined): Workflow | undefined {
  if (!project) return undefined;
  if (!project.reusableWorkflowId) return ownWorkflowForProject(project.id);
  const shared = getReusableWorkflow(project.reusableWorkflowId);
  return shared ? reusableIn(project, shared) : undefined;
}

/** Which of `all`, the project's workflows, each of its issues goes through, so
 *  the file is read once however many issues are asked about. One naming a
 *  workflow that is not there any more goes through none, for the reason given
 *  above. */
export function workflowPicker(all: ProjectWorkflow[]): (issue: Pick<Issue, "workflowId">) => Workflow | undefined {
  const main = all.find((w) => w.id === undefined);
  return ({ workflowId }) =>
    // A reusable workflow an issue was given can since have become the main one.
    (workflowId === undefined || workflowId === main?.reusableId ? main : all.find((w) => w.id === workflowId))?.workflow;
}

/** The workflow an issue goes through. */
export function workflowForIssue(issue: Pick<Issue, "projectId" | "workflowId">): Workflow | undefined {
  const project = getProject(issue.projectId);
  return project ? workflowPicker(projectWorkflows(project))(issue) : undefined;
}

/** One of a project's workflows by what a caller calls it: its id, or its name
 *  whatever its case. Throws with the names there are when it is neither. */
export function findProjectWorkflow(project: Project, ref: string): ProjectWorkflow {
  const all = projectWorkflows(project);
  const name = ref.trim().toLowerCase();
  const found = all.find((w) => w.id !== undefined && w.id === ref) ?? all.find((w) => w.name.toLowerCase() === name);
  if (found) return found;
  return fail(
    all.length === 0
      ? `${project.name} has no workflow yet`
      : `${project.name} has no workflow called "${ref}". It has: ${all.map((w) => w.name).join(", ")}`,
  );
}

/** The workflow an issue is to be given, from the id or name a caller sent. The
 *  main one for nothing, null or an empty string. Throws when the project has
 *  no such workflow, naming the ones it has. */
export function issueWorkflow(project: Project, ref: unknown): IssueWorkflow {
  if (ref === undefined || ref === null || ref === "") {
    return { name: projectWorkflows(project).find((w) => w.id === undefined)?.name ?? NO_WORKFLOW_NAME };
  }
  if (typeof ref !== "string") return fail("workflow must be the name or id of one of the project's workflows");
  const { id, name } = findProjectWorkflow(project, ref);
  return { ...(id ? { id } : {}), name };
}

/** The change that gives an issue another workflow, for applyIssueUpdate. */
export function issueWorkflowChange(issue: Issue, ref: unknown): { from: string; to: IssueWorkflow } {
  const project = getProject(issue.projectId);
  if (!project) return fail(`Unknown project "${issue.projectId}"`);
  const current = issue.workflowId ? projectWorkflows(project).find((w) => w.id === issue.workflowId) : undefined;
  const from = issue.workflowId ? (current?.name ?? "a removed workflow") : issueWorkflow(project, undefined).name;
  return { from, to: issueWorkflow(project, ref) };
}

/**
 * Whether an issue is the workflow engine's to move: workflows are switched on,
 * and so is the issue's own. The status-triggered jobs step aside for such an
 * issue, or it would be worked twice. A workflow that is named and not there
 * still counts, so those jobs do not start on an issue the user believes a
 * workflow has.
 */
export function issueRunsWorkflow(issue: Pick<Issue, "projectId" | "workflowId">): boolean {
  const settings = getDefaults();
  if (!settings.issuesEnabled || !settings.workflowsEnabled) return false;
  const project = getProject(issue.projectId);
  if (!project) return false;
  const workflow = workflowPicker(projectWorkflows(project))(issue);
  return workflow ? workflow.enabled : !!(issue.workflowId ?? project.reusableWorkflowId);
}

/** What happens at a status, when anything does. */
export function ruleAt(workflow: Pick<Workflow, "statuses">, status: string): WorkflowStatusRule | undefined {
  return Object.hasOwn(workflow.statuses, status) ? workflow.statuses[status] : undefined;
}

/** A status an agent works issues in. This is the unit the engine runs: the
 *  status is its identity, and it is where its issues wait for an agent too. */
export interface AgentWork {
  workStatus: string;
  rule: WorkflowAgentRule;
}

export function agentWork(workflow: Pick<Workflow, "statuses">): AgentWork[] {
  const out: AgentWork[] = [];
  for (const [status, rule] of Object.entries(workflow.statuses)) {
    if (rule.kind === "agent") out.push({ workStatus: status, rule });
  }
  return out;
}

/** The agent's work an issue in `status` belongs to. */
export function workAt(workflow: Pick<Workflow, "statuses">, status: string): AgentWork | undefined {
  return agentWork(workflow).find((w) => w.workStatus === status);
}

/** Every status a workflow names: the ones it gives a rule, and the ones those send issues to. */
export function workflowStatuses(workflow: Pick<Workflow, "statuses">): string[] {
  const all = new Set<string>();
  for (const [status, rule] of Object.entries(workflow.statuses)) {
    all.add(status);
    if (rule.kind === "agent") for (const s of rule.next) all.add(s);
    else for (const c of rule.next) all.add(c.status);
  }
  return [...all];
}

function fail(message: string): never {
  throw new Error(message);
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${field} is required`);
  return (value as string).trim();
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") fail(`${field} must be text`);
  return value as string;
}

function count(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail(`${field} must be a whole number from ${min} to ${max}`);
  }
  return value as number;
}

function names(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) fail(`${field} must be a list of names`);
  const list = (value as string[]).map((v) => v.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function toolFilters(value: unknown, field: string): Record<string, string[]> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) fail(`${field} must map a server to its tools`);
  const out: Record<string, string[]> = {};
  for (const [server, tools] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(tools) || !tools.every((t) => typeof t === "string")) fail(`${field}.${server} must be a list of tool names`);
    out[server] = tools as string[];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Long enough to say what a workflow is for, short enough for a list and a card. */
const MAX_NAME_CHARS = 60;

function workflowName(value: unknown): string {
  const name = text(value, "name");
  if (name.length > MAX_NAME_CHARS) fail(`A workflow's name can have ${MAX_NAME_CHARS} characters at most`);
  return name;
}

/** Two workflows of one name could not be told apart where one is chosen. */
function assertNameFree(project: Project, name: string, among: Pick<ProjectWorkflow, "name">[]): void {
  const clash = among.find((w) => w.name.toLowerCase() === name.toLowerCase());
  if (clash) fail(`${project.name} already has a workflow called "${clash.name}"`);
}

/** What another workflow of the project cannot be called: what the rest are,
 *  and its own main one while a reusable one stands in for it, since that one
 *  comes back with its name. */
function namesTaken(project: Project, all: ProjectWorkflow[]): Pick<ProjectWorkflow, "name">[] {
  const aside = project.reusableWorkflowId ? ownWorkflowForProject(project.id) : undefined;
  return aside ? [...all, { name: aside.name ?? MAIN_WORKFLOW_NAME }] : all;
}

/** One thing a person can decide. A bare status name is a button called that. */
function choice(raw: unknown, where: string): WorkflowChoice {
  if (typeof raw === "string") return { status: text(raw, `${where}: status`), label: raw.trim() };
  if (!raw || typeof raw !== "object") fail(`${where} must be a status and a label`);
  const c = raw as Record<string, unknown>;
  const status = text(c.status, `${where}: status`);
  const role = c.role === "approve" || c.role === "sendBack" ? c.role : undefined;
  if (c.role !== undefined && c.role !== null && c.role !== "" && !role) fail(`${where}: role must be "approve" or "sendBack"`);
  return { status, label: optionalText(c.label, `${where}: label`)?.trim() || status, ...(role ? { role } : {}) };
}

/** Where an agent may send an issue. A bare status name, or an object with one. */
function target(raw: unknown, where: string): string {
  if (typeof raw === "string") return text(raw, where);
  if (raw && typeof raw === "object") return text((raw as Record<string, unknown>).status, `${where}: status`);
  return fail(`${where} must be a status name`);
}

/**
 * One status's rule, reduced to what its kind uses, so a status switched from
 * one kind to another does not carry the old kind's settings along unseen.
 */
function rule(raw: unknown, status: string): WorkflowStatusRule {
  const label = `"${status}"`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${label}: a status's rule is an object with a kind`);
  const r = raw as Record<string, unknown>;

  if (r.kind === "human") {
    if (r.review !== undefined && r.review !== null && r.review !== "" && r.review !== "plan") fail(`${label}: review must be "plan"`);
    if (r.next !== undefined && r.next !== null && !Array.isArray(r.next)) fail(`${label}: next must be a list`);
    const review = r.review === "plan";
    const next = ((r.next as unknown[] | undefined) ?? []).map((c, i) => choice(c, `${label}, choice ${i + 1}`));
    const notifyProviders = names(r.notifyProviders, `${label}: notifyProviders`);
    const human: WorkflowHumanRule = {
      kind: "human",
      ...(review ? { review: "plan" as const } : {}),
      // A role only means something on a plan review.
      next: review ? next : next.map(({ role: _role, ...rest }) => rest),
      ...(notifyProviders ? { notifyProviders } : {}),
    };
    return human;
  }

  if (r.kind !== "agent") fail(`${label}: kind must be "agent" or "human"`);
  const skill = text(r.skill, `${label}: skill`);
  if (!SKILL_NAME.test(skill)) fail(`${label}: "${skill}" is not a skill name. A skill is named by its folder under .claude/skills.`);
  if (!Array.isArray(r.next)) fail(`${label}: next must be a list of statuses`);
  const next = (r.next as unknown[]).map((t, i) => target(t, `${label}, next ${i + 1}`));
  const permission = r.permission === undefined || r.permission === null || r.permission === "" ? "bypass" : r.permission;
  if (!WORKFLOW_PERMISSIONS.includes(permission as (typeof WORKFLOW_PERMISSIONS)[number])) {
    fail(`${label}: permission must be one of ${WORKFLOW_PERMISSIONS.join(", ")}`);
  }
  const thinkingLevel = optionalText(r.thinkingLevel, `${label}: thinkingLevel`);
  if (thinkingLevel !== undefined && !(THINKING_LEVELS as readonly string[]).includes(thinkingLevel)) {
    fail(`${label}: thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  if (r.runtime !== undefined && r.runtime !== null && r.runtime !== "" && r.runtime !== "pty" && r.runtime !== "stream") {
    fail(`${label}: runtime must be "pty" or "stream"`);
  }
  if (r.workspace !== undefined && r.workspace !== null && r.workspace !== "" && r.workspace !== "repo" && r.workspace !== "worktree") {
    fail(`${label}: workspace must be "repo" or "worktree"`);
  }
  const model = optionalText(r.model, `${label}: model`)?.trim() || undefined;
  const contextSize = optionalText(r.contextSize, `${label}: contextSize`)?.trim() || undefined;
  const allowedTools = names(r.allowedTools, `${label}: allowedTools`);
  const mcpServers = names(r.mcpServers, `${label}: mcpServers`);
  const mcpToolFilters = toolFilters(r.mcpToolFilters, `${label}: mcpToolFilters`);
  const maxDurationMinutes = count(r.maxDurationMinutes, `${label}: maxDurationMinutes`, 1, 24 * 60);
  const maxRetries = count(r.maxRetries, `${label}: maxRetries`, 0, 5);
  const maxParallel = count(r.maxParallel, `${label}: maxParallel`, 1, 20);
  const notifyProviders = names(r.notifyProviders, `${label}: notifyProviders`);
  return {
    kind: "agent",
    skill,
    next,
    ...(model ? { model } : {}),
    ...(contextSize ? { contextSize } : {}),
    ...(thinkingLevel ? { thinkingLevel: thinkingLevel as WorkflowAgentRule["thinkingLevel"] } : {}),
    ...(r.runtime === "pty" || r.runtime === "stream" ? { runtime: r.runtime } : {}),
    permission: permission as WorkflowAgentRule["permission"],
    ...(allowedTools ? { allowedTools } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(mcpToolFilters ? { mcpToolFilters } : {}),
    ...(r.sandbox === true ? { sandbox: true } : {}),
    ...(maxDurationMinutes !== undefined ? { maxDurationMinutes } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    ...(maxParallel !== undefined ? { maxParallel } : {}),
    ...(r.workspace === "repo" || r.workspace === "worktree" ? { workspace: r.workspace } : {}),
    ...(r.continueSession === true ? { continueSession: true } : {}),
    ...(notifyProviders ? { notifyProviders } : {}),
  };
}

/**
 * The rules a workflow must keep as a whole. They are what lets the engine
 * tell, from an issue's status alone, whether an agent's work on it is over.
 */
function assertFits(statuses: Record<string, WorkflowStatusRule>): void {
  let planReview: string | undefined;
  for (const [status, r] of Object.entries(statuses)) {
    const label = `"${status}"`;
    if (r.kind !== "human" && FINISHED.includes(status)) {
      fail(`${label} is where an issue comes to rest, so no agent can work in it.`);
    }
    const targets = r.kind === "agent" ? r.next : r.next.map((c) => c.status);
    const seen = new Set<string>();
    for (const t of targets) {
      if (t === status) fail(`${label} cannot move an issue to itself.`);
      if (seen.has(t)) fail(`${label} lists the status "${t}" twice.`);
      seen.add(t);
    }
    if (r.kind === "agent") {
      if (r.next.length === 0) fail(`${label}: an agent needs at least one status to move the issue to when it finishes.`);
      continue;
    }
    if (r.review === "plan") {
      if (planReview) fail(`Both "${planReview}" and ${label} review the plan. A workflow has one plan review.`);
      planReview = status;
      const approvals = r.next.filter((c) => c.role === "approve").length;
      const sendBacks = r.next.filter((c) => c.role === "sendBack").length;
      if (approvals !== 1 || sendBacks !== 1 || r.next.length !== 2) {
        fail(`${label} reviews the plan, so it needs exactly two choices: one with role "approve" and one with role "sendBack".`);
      }
    }
  }
}

export interface WorkflowInput {
  name?: unknown;
  enabled?: boolean;
  maxParallel?: number;
  /** By status name. `null` clears a status. */
  statuses?: unknown;
  /** With `statuses`: they are the whole workflow, and any status not named is cleared. */
  replace?: boolean;
}

export interface ShapedWorkflow {
  workflow: Workflow;
  /** Statuses the workflow names that the project has to gain. */
  added: string[];
  /** Built-in statuses the workflow names that the project had hidden. */
  shown: string[];
}

/**
 * A project's workflow from what a caller sent, on top of the one it has.
 * Pure: nothing is written. Status names are matched to the project's own
 * whatever their case, and one the project lacks is reported in `added`.
 */
export function shapeWorkflow(project: Project, input: WorkflowInput, existing?: Workflow): ShapedWorkflow {
  const now = Date.now();
  const enabled = input.enabled ?? existing?.enabled ?? true;
  if (typeof enabled !== "boolean") fail("enabled must be true or false");
  const maxParallel = count(input.maxParallel ?? existing?.maxParallel ?? 2, "maxParallel", 1, 50) ?? 2;
  const name = input.name === undefined ? existing?.name : workflowName(input.name);

  const known = new Map(allowedStatusesFor(project).map((name) => [name.toLowerCase(), name]));
  const added: string[] = [];
  /** The project's own spelling of a status, or the caller's for a new one. */
  const canon = (name: string): string => {
    const key = name.trim().toLowerCase();
    const found = known.get(key);
    if (found) return found;
    known.set(key, name.trim());
    added.push(name.trim());
    return name.trim();
  };

  const statuses: Record<string, WorkflowStatusRule> = {};
  if (!input.replace || input.statuses === undefined) {
    for (const [status, r] of Object.entries(existing?.statuses ?? {})) statuses[status] = r;
  }
  if (input.statuses !== undefined) {
    if (!input.statuses || typeof input.statuses !== "object" || Array.isArray(input.statuses)) {
      fail("statuses must be an object keyed by status name");
    }
    const named = new Set<string>();
    for (const [rawName, raw] of Object.entries(input.statuses as Record<string, unknown>)) {
      if (rawName.trim() === "") fail("A status name is required");
      const cleared = raw === null || (typeof raw === "object" && (raw as { kind?: unknown }).kind === "none");
      // Clearing a status the project does not have is nothing to do, not a reason to add it.
      if (cleared && !known.has(rawName.trim().toLowerCase())) continue;
      const status = canon(rawName);
      if (named.has(status)) fail(`The status "${status}" is given twice`);
      named.add(status);
      if (cleared) {
        delete statuses[status];
        continue;
      }
      const shaped = rule(raw, status);
      if (shaped.kind === "agent") statuses[status] = { ...shaped, next: shaped.next.map(canon) };
      else statuses[status] = { ...shaped, next: shaped.next.map((c) => ({ ...c, status: canon(c.status) })) };
    }
  }
  assertFits(statuses);

  const namedNow = new Set(workflowStatuses({ statuses }));
  const builtin = new Set<string>(ISSUE_STATUSES);
  return {
    workflow: {
      projectId: project.id,
      ...(existing?.id ? { id: existing.id } : {}),
      ...(name ? { name } : {}),
      enabled,
      maxParallel,
      statuses,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    },
    // A status named and then cleared in the same call is not one to add.
    added: added.filter((name) => namedNow.has(name) && !builtin.has(name)),
    shown: (project.disabledStatuses ?? []).filter((name) => namedNow.has(name)),
  };
}

/** Save a shaped workflow, with the statuses its project has to gain first: a
 *  workflow that moves issues into a status the board does not have would lose
 *  them from view. */
function saveShaped(project: Project, shaped: ShapedWorkflow): void {
  if (shaped.added.length > 0 || shaped.shown.length > 0) {
    saveProject(
      applyProjectUpdate(project, {
        ...(shaped.added.length > 0
          ? { customStatuses: [...(project.customStatuses ?? []), ...shaped.added.map((name) => ({ name }))] }
          : {}),
        ...(shaped.shown.length > 0
          ? { disabledStatuses: (project.disabledStatuses ?? []).filter((name) => !shaped.shown.includes(name)) }
          : {}),
      }),
    );
  }
  putWorkflow(shaped.workflow);
}

/**
 * Create or change a project's main workflow, or change the one beside it that
 * `id` names, and persist it. The project gains any status it names that the
 * board lacks, and shows again any built-in it had hidden. Throws with the
 * reason when the result would not be a workflow.
 */
export function setProjectWorkflow(project: Project, input: WorkflowInput, id?: string): ShapedWorkflow {
  const all = projectWorkflows(project);
  const current = all.find((w) => w.id === id);
  if (id !== undefined && !current) fail(`${project.name} has no such workflow`);
  if (current?.reusableId) {
    fail(
      id === undefined
        ? `${project.name} uses the reusable workflow "${current.name}". Stop using it before changing its own workflow.`
        : `"${current.name}" is a reusable workflow. Change it in Settings, Workflows, for every project using it.`,
    );
  }
  const shaped = shapeWorkflow(project, input, current?.workflow);
  const name = shaped.workflow.name ?? MAIN_WORKFLOW_NAME;
  if (name !== current?.name) {
    const others = all.filter((w) => w.id !== id);
    assertNameFree(project, name, id === undefined ? others : namesTaken(project, others));
  }
  saveShaped(project, shaped);
  return shaped;
}

/** Give a project another workflow of its own, under a name. A project with
 *  none gets it as its main one. */
export function addProjectWorkflow(project: Project, input: WorkflowInput): ShapedWorkflow {
  const name = workflowName(input.name);
  const all = projectWorkflows(project);
  if (all.length === 0) return setProjectWorkflow(project, input);
  assertNameFree(project, name, namesTaken(project, all));
  const shaped = shapeWorkflow(project, input);
  shaped.workflow = { ...shaped.workflow, id: randomUUID() };
  saveShaped(project, shaped);
  return shaped;
}

/** Remove one of a project's workflows: the main one, or the one `id` names. A
 *  reusable one is only taken off the project. False when there is no such one
 *  to remove, or when the main one is reusable, which is selected and cleared
 *  with assignReusableWorkflow. Issues that name it go through none. */
export function deleteWorkflow(projectId: string, id?: string): boolean {
  const project = getProject(projectId);
  if (id !== undefined && project?.extraReusableWorkflowIds?.includes(id)) {
    saveProject(withExtraReusable(project, (ids) => ids.filter((other) => other !== id)));
    return true;
  }
  const store = readWorkflowStore();
  const left = store.filter((entry) => !isWorkflow(entry) || entry.projectId !== projectId || entry.id !== id);
  if (left.length === store.length) return false;
  writeWorkflowStore(left);
  return true;
}

/** A project is gone: none of its own workflows is kept. */
export function deleteProjectWorkflows(projectId: string): void {
  const store = readWorkflowStore();
  const left = store.filter((entry) => !isWorkflow(entry) || entry.projectId !== projectId);
  if (left.length !== store.length) writeWorkflowStore(left);
}

export interface ReusableWorkflowInput {
  /** Absent creates one; present changes that workflow. */
  id?: string;
  name?: unknown;
  enabled?: unknown;
  maxParallel?: unknown;
  statuses?: unknown;
  replace?: boolean;
}

/** A built-in keeps its canonical spelling, so "refining" cannot name a status
 *  no issue can occupy. */
function canonicalStatusName(name: string): string {
  const trimmed = name.trim();
  return ISSUE_STATUSES.find((status) => status.toLowerCase() === trimmed.toLowerCase()) ?? trimmed;
}

/**
 * A reusable workflow from what a caller sent, on top of the one it has. Pure.
 * Built-in status names are canonicalised; custom names keep their spelling,
 * because the engine matches status strings exactly.
 */
export function shapeReusableWorkflow(input: ReusableWorkflowInput, existing?: ReusableWorkflow): ReusableWorkflow {
  const now = Date.now();
  const rawName = input.name === undefined ? existing?.name : text(input.name, "name");
  const name = rawName?.trim();
  if (!name) fail("name is required");
  const enabled = input.enabled ?? existing?.enabled ?? true;
  if (typeof enabled !== "boolean") fail("enabled must be true or false");
  const maxParallel = count(input.maxParallel ?? existing?.maxParallel ?? 2, "maxParallel", 1, 50) ?? 2;

  // An existing custom spelling wins, so editing a rule does not rename it.
  const known = new Map<string, string>();
  for (const status of Object.keys(existing?.statuses ?? {})) known.set(status.toLowerCase(), status);
  const canon = (raw: string): string => {
    const status = canonicalStatusName(raw);
    const key = status.toLowerCase();
    if (!known.has(key)) known.set(key, status);
    return known.get(key) as string;
  };

  const statuses: Record<string, WorkflowStatusRule> = {};
  if (!input.replace || input.statuses === undefined) {
    for (const [status, r] of Object.entries(existing?.statuses ?? {})) statuses[status] = r;
  }
  if (input.statuses !== undefined) {
    if (!input.statuses || typeof input.statuses !== "object" || Array.isArray(input.statuses)) {
      fail("statuses must be an object keyed by status name");
    }
    const named = new Set<string>();
    for (const [rawName, raw] of Object.entries(input.statuses as Record<string, unknown>)) {
      if (rawName.trim() === "") fail("A status name is required");
      const cleared = raw === null || (typeof raw === "object" && (raw as { kind?: unknown }).kind === "none");
      const status = canon(rawName);
      if (named.has(status)) fail(`The status "${status}" is given twice`);
      named.add(status);
      if (cleared) {
        delete statuses[status];
        continue;
      }
      const shaped = rule(raw, status);
      if (shaped.kind === "agent") statuses[status] = { ...shaped, next: shaped.next.map(canon) };
      else statuses[status] = { ...shaped, next: shaped.next.map((c) => ({ ...c, status: canon(c.status) })) };
    }
  }
  assertFits(statuses);

  return {
    kind: "reusable",
    id: existing?.id ?? randomUUID(),
    name,
    enabled,
    maxParallel,
    statuses,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/**
 * One project's next state for a reusable workflow's statuses: add the ones it
 * lacks, show the hidden built-ins it names, remove nothing. Pure. Throws when
 * the project spells a custom status differently, because the shared spelling
 * is fixed and the engine matches exact strings.
 */
function syncSharedStatuses(
  project: Project,
  workflow: Pick<Workflow, "statuses">,
): { project: Project; added: string[]; shown: string[] } {
  const names = workflowStatuses(workflow);
  const allowed = allowedStatusesFor(project);
  const known = new Map(allowed.map((name) => [name.toLowerCase(), name]));
  const added: string[] = [];
  for (const name of names) {
    if (allowed.includes(name)) continue;
    const other = known.get(name.toLowerCase());
    if (other) {
      fail(`Project "${project.name}" has the status "${other}", but the reusable workflow uses "${name}". Rename one so they match.`);
    }
    added.push(name);
  }
  const shown = names.filter((name) => (project.disabledStatuses ?? []).includes(name));
  if (added.length === 0 && shown.length === 0) return { project, added, shown };
  return {
    project: applyProjectUpdate(project, {
      ...(added.length > 0 ? { customStatuses: [...(project.customStatuses ?? []), ...added.map((name) => ({ name }))] } : {}),
      ...(shown.length > 0 ? { disabledStatuses: (project.disabledStatuses ?? []).filter((name) => !shown.includes(name)) } : {}),
    }),
    added,
    shown,
  };
}

/** The projects that use a reusable workflow, as their main one or beside it. */
export function projectsUsing(id: string): Project[] {
  return loadProjects().filter((p) => p.reusableWorkflowId === id || p.extraReusableWorkflowIds?.includes(id));
}

/** The project with its list of reusable workflows beside the main one changed. */
function withExtraReusable(project: Project, change: (ids: string[]) => string[]): Project {
  const { extraReusableWorkflowIds: before, ...rest } = project;
  const ids = change(before ?? []);
  return { ...rest, ...(ids.length > 0 ? { extraReusableWorkflowIds: ids } : {}), updatedAt: Date.now() };
}

/**
 * Create or change a reusable workflow and sync its statuses into every project
 * that selects it. All conflicts are found before anything is written. Project
 * files go first and the workflow last, so a project never gains a rule whose
 * status it does not have.
 */
export function setReusableWorkflow(input: ReusableWorkflowInput): {
  workflow: ReusableWorkflow;
  projects: { id: string; name: string; added: string[]; shown: string[] }[];
} {
  const existing = input.id ? getReusableWorkflow(input.id) : undefined;
  if (input.id && !existing) fail(`Reusable workflow not found: ${input.id}`);
  const workflow = shapeReusableWorkflow(input, existing);
  const clash = loadReusableWorkflows().find(
    (other) => other.id !== workflow.id && other.name.toLowerCase() === workflow.name.toLowerCase(),
  );
  if (clash) fail(`A reusable workflow called "${workflow.name}" already exists`);

  const selecting = projectsUsing(workflow.id);
  for (const project of selecting) {
    const others = projectWorkflows(project).filter((w) => w.reusableId !== workflow.id);
    // As the main one it is what stands in for the project's own, so only the others can clash.
    assertNameFree(project, workflow.name, project.reusableWorkflowId === workflow.id ? others : namesTaken(project, others));
  }
  const synced = selecting.map((project) => syncSharedStatuses(project, workflow));
  for (let i = 0; i < synced.length; i++) {
    if (synced[i].project !== selecting[i]) saveProject(synced[i].project);
  }
  putWorkflow(workflow);
  return {
    workflow,
    projects: synced
      .filter((entry) => entry.added.length > 0 || entry.shown.length > 0)
      .map((entry) => ({ id: entry.project.id, name: entry.project.name, added: entry.added, shown: entry.shown })),
  };
}

/** Remove a reusable workflow nobody selects. Refuses otherwise, naming the
 *  projects that have to switch away first. */
export function deleteReusableWorkflow(id: string): boolean {
  const workflow = getReusableWorkflow(id);
  if (!workflow) return false;
  const users = projectsUsing(id);
  if (users.length > 0) {
    fail(`The reusable workflow "${workflow.name}" is used by ${users.map((p) => p.name).join(", ")}. Take it off those projects first.`);
  }
  writeWorkflowStore(readWorkflowStore().filter((entry) => !isReusableWorkflow(entry) || entry.id !== id));
  return true;
}

/**
 * A project edit that may also change its workflow source, computed in one go
 * so there is one save and the final project is what gets checked. `undefined`
 * leaves the source alone, `null` clears the reusable pointer, an id selects
 * one. Pure.
 */
export function prepareProjectUpdate(project: Project, patch: ProjectUpdateInput, reusableWorkflowId?: string | null): Project {
  if (reusableWorkflowId !== undefined && reusableWorkflowId !== null && typeof reusableWorkflowId !== "string") {
    fail("reusableWorkflowId must be a workflow id or null");
  }
  let next = applyProjectUpdate(project, patch);
  const pointer = reusableWorkflowId === "" ? null : reusableWorkflowId;
  if (pointer === null) {
    if (next.reusableWorkflowId !== undefined) {
      const { reusableWorkflowId: _dropped, ...rest } = next;
      next = { ...rest, updatedAt: Date.now() };
    }
  } else if (typeof pointer === "string") {
    const shared = getReusableWorkflow(pointer);
    if (!shared) fail("That reusable workflow does not exist");
    const synced = syncSharedStatuses(next, shared);
    if (synced.project !== next || next.reusableWorkflowId !== shared.id) {
      if (next.reusableWorkflowId !== shared.id && !next.extraReusableWorkflowIds?.includes(shared.id)) {
        // The main one is on its way out, so only the others can clash with it.
        assertNameFree(
          next,
          shared.name,
          projectWorkflows(next).filter((w) => w.id !== undefined),
        );
      }
      // It is the main one now, not one beside it as well.
      next = { ...withExtraReusable(synced.project, (ids) => ids.filter((id) => id !== shared.id)), reusableWorkflowId: shared.id };
    }
  }
  assertProjectKeepsWorkflowStatuses(next);
  return next;
}

/** Let a project's issues be given a reusable workflow, beside its main one. A
 *  project with no workflow gets it as its main one. */
export function addReusableWorkflow(project: Project, id: string): Project {
  const all = projectWorkflows(project);
  if (all.length === 0) return assignReusableWorkflow(project, id);
  const shared = getReusableWorkflow(id);
  if (!shared) return fail("That reusable workflow does not exist");
  if (projectsUsing(id).some((p) => p.id === project.id)) fail(`${project.name} already uses "${shared.name}"`);
  assertNameFree(project, shared.name, namesTaken(project, all));
  const next = withExtraReusable(syncSharedStatuses(project, shared).project, (ids) => [...ids, id]);
  saveProject(next);
  return next;
}

/** Select or clear a reusable workflow as a project's main one and persist it. */
export function assignReusableWorkflow(project: Project, id: string | null): Project {
  const next = prepareProjectUpdate(project, {}, id);
  if (next !== project) saveProject(next);
  return next;
}

/**
 * Refuse a change to a project that would take away a status one of its
 * workflows names. Called with the project as it would be saved.
 */
export function assertProjectKeepsWorkflowStatuses(project: Project): void {
  const allowed = new Set(allowedStatusesFor(project));
  const hidden = new Set(project.disabledStatuses ?? []);
  for (const { name, id, reusableId, workflow } of projectWorkflows(project)) {
    const lost = workflow ? workflowStatuses(workflow).filter((s) => !allowed.has(s) || hidden.has(s)) : [];
    if (lost.length === 0) continue;
    const fix = reusableId
      ? `Change "${name}" in Settings, Workflows, or stop using it first.`
      : `Change the workflow first (Settings, Workflows), then remove ${lost.length === 1 ? "it" : "them"}.`;
    fail(`${project.name}'s ${id ? `"${name}" ` : ""}workflow uses the status "${lost.join('", "')}". ${fix}`);
  }
}

// ── Runs ──────────────────────────────────────────────────────────────

interface RunsFile {
  runs: WorkflowRun[];
  /** Per kind of work (see workKey): when its count of runs on this issue was last started over. */
  resets?: Record<string, number>;
}

function readRuns(issueKey: string): RunsFile {
  const file = runsFile(issueKey);
  if (!file || !existsSync(file)) return { runs: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as Partial<RunsFile>;
    return { runs: Array.isArray(parsed.runs) ? parsed.runs : [], ...(parsed.resets ? { resets: parsed.resets } : {}) };
  } catch {
    return { runs: [] };
  }
}

function writeRuns(issueKey: string, data: RunsFile): void {
  const file = runsFile(issueKey);
  if (!file) throw new Error(`Not an issue key: ${issueKey}`);
  writeJsonAtomic(file, data);
}

/** An issue's runs, oldest first. */
export function loadWorkflowRuns(issueKey: string): WorkflowRun[] {
  return readRuns(issueKey).runs;
}

export function saveWorkflowRun(run: WorkflowRun): void {
  const data = readRuns(run.issueKey);
  const index = data.runs.findIndex((r) => r.id === run.id);
  if (index >= 0) data.runs[index] = run;
  else data.runs.push(run);
  if (data.runs.length > WORKFLOW_MAX_RUNS_PER_ISSUE) data.runs = data.runs.slice(-WORKFLOW_MAX_RUNS_PER_ISSUE);
  writeRuns(run.issueKey, data);
}

/** What a run was of: the status it worked in and the skill it ran. A
 *  different skill put on a status is different work, and starts clean. */
export function workKey(workStatus: string, skill: string): string {
  return `${workStatus}\n${skill}`;
}

/** An issue's runs of one kind of work, oldest first. */
export function runsOf(issueKey: string, workStatus: string, skill: string): WorkflowRun[] {
  return readRuns(issueKey).runs.filter((r) => r.workStatus === workStatus && r.skill === skill);
}

/**
 * How many times an agent has worked an issue at a status since the count was
 * last started over. This is what stops two statuses handing an issue back
 * and forth forever.
 */
export function workRunCount(issueKey: string, workStatus: string, skill: string): number {
  const data = readRuns(issueKey);
  const since = data.resets?.[workKey(workStatus, skill)] ?? 0;
  return data.runs.filter((r) => r.workStatus === workStatus && r.skill === skill && r.startedAt > since).length;
}

/** Start that count over, as a person retrying it or moving the issue back does. */
export function resetWorkRuns(issueKey: string, workStatus: string, skill: string, now: number = Date.now()): void {
  const data = readRuns(issueKey);
  data.resets = { ...(data.resets ?? {}), [workKey(workStatus, skill)]: now };
  writeRuns(issueKey, data);
}

/** Every run on disk still marked running: what a restart left behind. */
export function loadUnfinishedRuns(): WorkflowRun[] {
  const dir = runsDir();
  if (!existsSync(dir)) return [];
  const out: WorkflowRun[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    out.push(...readRuns(name.slice(0, -5)).runs.filter((r) => r.status === "running"));
  }
  return out;
}

/** The session of every workflow run, so the session lists can leave them out
 *  the way they leave out job runs. */
export function getWorkflowSessionIds(): Set<string> {
  const ids = new Set<string>();
  const dir = runsDir();
  if (!existsSync(dir)) return ids;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    for (const run of readRuns(name.slice(0, -5)).runs) if (run.sessionId) ids.add(run.sessionId);
  }
  return ids;
}

export function deleteWorkflowRuns(issueKey: string): void {
  const file = runsFile(issueKey);
  if (file) rmSync(file, { force: true });
}
