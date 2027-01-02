import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { resolveProjectStatuses, sortIssuesByOrder } from "@/lib/issue-display";
import { CONTEXT_SIZES } from "@/lib/models";
import type { PlanVersion } from "@/lib/plan-review/types";
import type { ListedWorkflow } from "@/lib/workflow-display";
import { rememberClaudeConfig } from "@/server/claude-config-guard";
import { readClaudeUserConfig, updateClaudeUserConfig } from "@/server/claude-user-config";
import { getDefaults, setDefaults } from "@/server/defaults";
import { addInboxMessage } from "@/server/inbox";
import { downloadInboxImages, removeInboxImages } from "@/server/inbox-images";
import { countPictures, embedImages, imagesForAgent } from "@/server/issue-images";
import { readIssuePlan, writeIssuePlan } from "@/server/issue-plan";
import {
  addIssueAttachments,
  addIssueComment,
  addIssueQuestions,
  allowedStatusesFor,
  applyIssueUpdate,
  applyProjectUpdate,
  buildIssue,
  buildProject,
  getIssue,
  getProject,
  type IssueUpdateInput,
  loadIssues,
  loadProjects,
  persistAttachmentFile,
  placeIssue,
  saveIssue,
  saveProject,
} from "@/server/issue-storage";
import { buildJob, deleteJob, getJob, getLatestRun, getRun, loadJobs, saveJob } from "@/server/job-storage";
import { worktreeSupport } from "@/server/job-worktree";
import { discoverMcpServerNames } from "@/server/mcp-discovery";
import { getNotificationSettings, setNotificationSettings, updateNotificationSettings } from "@/server/notification-settings";
import { addProvider, deleteProvider, getProviders, updateProvider } from "@/server/providers";
import { getJobScheduler, getWorkflowEngine } from "@/server/singleton";
import { findSessionCwd, loadTranscript } from "@/server/transcript";
import {
  addProjectWorkflow,
  addReusableWorkflow,
  assignReusableWorkflow,
  deleteReusableWorkflow,
  deleteWorkflow,
  findProjectWorkflow,
  issueWorkflow,
  issueWorkflowChange,
  loadReusableWorkflows,
  MAIN_WORKFLOW_NAME,
  projectsUsing,
  projectWorkflows,
  type ReusableWorkflowInput,
  reusableForProject,
  ruleAt,
  setProjectWorkflow,
  setReusableWorkflow,
  type WorkflowInput,
  workflowForIssue,
} from "@/server/workflow-storage";
import { listedWorkflows, reusableWorkflowView, workflowView } from "@/server/workflow-view";
import type {
  InboxPriority,
  Issue,
  IssueActor,
  IssueQuestion,
  JobRun,
  NotificationProviderEntry,
  Project,
  ReusableWorkflow,
  ScheduledJob,
  WorkflowStatusRule,
} from "@/types";
import { ISSUE_STATUSES, SIMPLE_SCHEDULE_FREQUENCIES } from "@/types";
import { removeMcpConfigFile } from "./config-file";
import { isValidToken, lookupCaller, type McpCaller } from "./run-context";
import { textArgument, textFileParam } from "./text-file";

interface McpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  type?: string;
  url?: string;
}

/**
 * The only fields update_job may write, mirroring update_job's inputSchema and
 * create_job's explicit construction. The handler used to spread the caller's
 * args wholesale, so any field the model invented (a stringified singular
 * `schedule`, a stray `cron`) was persisted onto the job. Such a field only
 * ever disappeared if normalizeJob happened to know how to strip it, so
 * anything unrecognised stayed in scheduled-jobs.json indefinitely.
 */
const JOB_UPDATE_FIELDS = [
  "name",
  "schedules",
  "prompt",
  "cwd",
  "enabled",
  "model",
  "contextSize",
  "thinkingLevel",
  "allowedTools",
  "mcpServers",
  "mcpToolFilters",
  "bypassPermissions",
  "sandbox",
  "worktree",
  "maxDurationMinutes",
  "maxRetries",
  "retentionDays",
  "skipIfMissed",
  "inboxOutput",
  "notifyProviders",
  "runtime",
] as const satisfies readonly (keyof ScheduledJob)[];

/**
 * Placeholder the assistant sees in place of a stored secret.
 *
 * The read tools (list_providers and friends) are auto-approved for the cockpit
 * assistant, so before this every provider API key, MCP server env value and
 * notification token was pulled into the model's context unprompted, written to
 * the session transcript on disk, and sent to whatever provider the assistant
 * session happens to run on. It never needs the value, only whether one is set.
 */
const REDACTED = "<redacted>";

/** Field names whose values are treated as secret wherever they appear. */
const SECRET_NAME = /key|token|secret|password|credential/i;

/**
 * Deep-copy `value`, replacing secret-looking string values with REDACTED.
 * Empty strings are left alone: `ANTHROPIC_API_KEY: ""` is meaningful config
 * (it stops the CLI falling back to Anthropic), not a secret to hide.
 */
function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = typeof v === "string" && v !== "" && SECRET_NAME.test(k) ? REDACTED : redactSecrets(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Undo a redacted round trip: wherever `incoming` carries the placeholder, take
 * the real value from `stored`. Without this, an assistant that read a config
 * and echoed it back into an update would overwrite a live API key with the
 * literal string "<redacted>".
 */
function restoreRedacted<T>(incoming: T, stored: unknown): T {
  if (incoming === REDACTED) return (typeof stored === "string" ? stored : incoming) as T;
  if (Array.isArray(incoming)) return incoming as T;
  if (incoming && typeof incoming === "object") {
    const storedObj = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
      out[k] = restoreRedacted(v, storedObj[k]);
    }
    return out as T;
  }
  return incoming;
}

/**
 * Which callers may reach each tool. A tool absent from this map is
 * assistant-only, which keeps the default closed — anything new added to
 * TOOL_DEFINITIONS needs an explicit opt-in here to reach a job or session.
 *
 * Enforced twice on purpose: tools/list is filtered by this map so a job or
 * session's model never even sees the rest, and handleToolCall rejects
 * anything outside the map, because a list the model was shown is not a
 * security boundary — a model can still name a tool it was never offered.
 *
 * Keep this minimal. Everything added here becomes reachable by an unattended
 * job, or by a plain session that often runs with bypass permissions and
 * reads arbitrary repo content.
 */
type McpScope = "assistant" | "job" | "session" | "workflow";

const TOOL_SCOPES: Record<string, readonly McpScope[]> = {
  add_inbox_message: ["job", "session", "workflow"],
  list_notify_targets: ["job", "session", "workflow"],
  // Scheduled-job tools are open to interactive sessions by user decision
  // (2026-08-08): a session already runs with the user's shell, so it could
  // write a real crontab entry anyway — the MCP gate was inconvenience, not a
  // boundary. Deliberately NOT opened to job callers: a scheduled job that
  // can mint or rewrite scheduled jobs is self-replication with no human in
  // the loop, and unlike a session there is no user watching the turn.
  list_jobs: ["assistant", "session"],
  get_job: ["assistant", "session"],
  get_job_options: ["assistant", "session"],
  create_job: ["assistant", "session"],
  update_job: ["assistant", "session"],
  delete_job: ["assistant", "session"],
  run_job: ["assistant", "session"],
  stop_job: ["assistant", "session"],
  list_running_jobs: ["assistant", "session"],
  get_job_transcript: ["assistant", "session"],
  // Phase 2.3: the native issue tracker. A plain session gets no cockpit
  // system prompt (see run-context.ts's McpCaller doc), so these tool
  // descriptions are its only affordance for using the tracker at all.
  // A workflow stage's run ("workflow") works on issues, so it has the issue and
  // plan tools, but not the ones that create projects or rearrange a board:
  // the order of a status is the user's.
  list_projects: ["assistant", "job", "session", "workflow"],
  create_project: ["assistant", "job", "session"],
  list_issues: ["assistant", "job", "session", "workflow"],
  get_issue: ["assistant", "job", "session", "workflow"],
  create_issue: ["assistant", "job", "session", "workflow"],
  update_issue: ["assistant", "job", "session", "workflow"],
  reorder_issue: ["assistant", "job", "session"],
  reorder_issue_statuses: ["assistant", "job", "session"],
  add_issue_comment: ["assistant", "job", "session", "workflow"],
  add_issue_questions: ["assistant", "job", "session", "workflow"],
  add_issue_attachment: ["assistant", "job", "session", "workflow"],
  set_issue_plan: ["assistant", "job", "session", "workflow"],
  get_issue_plan: ["assistant", "job", "session", "workflow"],
  // Workflows decide what runs unattended and with which permissions, so
  // they are the user's to change: through the assistant or a session of
  // theirs, never from a job or a workflow's own run, which would be rewriting its own rules.
  list_workflows: ["assistant", "session"],
  get_workflow: ["assistant", "session"],
  update_workflow: ["assistant", "session"],
  delete_workflow: ["assistant", "session"],
  list_reusable_workflows: ["assistant", "session"],
  get_reusable_workflow: ["assistant", "session"],
  update_reusable_workflow: ["assistant", "session"],
  delete_reusable_workflow: ["assistant", "session"],
};

/** A plan version as an agent reads it: the text, who wrote it, and what the
 *  reviewer said. The reviewer's markup is left out, since `feedback` is that
 *  markup already written out for an agent. */
function planForAgent(version: PlanVersion, issue: Issue | undefined) {
  return {
    version: version.n,
    content: issue ? imagesForAgent(issue, version.content) : version.content,
    createdAt: version.createdAt,
    author: version.author ?? null,
    review: version.review
      ? { outcome: version.review.outcome, feedback: version.review.feedback, reviewedAt: version.review.reviewedAt }
      : null,
  };
}

/**
 * Why a workflow's run may not move an issue to `status`, or undefined when
 * it may. An agent's work ends by moving its own issue to one of the statuses
 * the workflow lists for where it works, and that list is the whole of what
 * it can do to any issue's status: the workflow, not the agent, decides what
 * follows what. Read from the stored workflow at the moment of the call, so an
 * edit to the workflow applies to a run already going. Every other caller is
 * unaffected.
 */
function stageMoveRefusal(caller: McpCaller, issue: Issue, status: string): string | undefined {
  if (caller.kind !== "workflow" || status === issue.status) return undefined;
  const { work } = caller;
  if (issue.key.toUpperCase() !== work.issueKey.toUpperCase()) {
    return `This run is working on ${work.issueKey} and can only change that issue's status. Comment on ${issue.key} instead.`;
  }
  const workflow = workflowForIssue(issue);
  const rule = workflow ? ruleAt(workflow, work.workStatus) : undefined;
  const moves = rule?.kind === "agent" ? rule.next : [];
  if (moves.includes(status)) return undefined;
  const listed = moves.map((m) => `"${m}"`).join(", ");
  return `An agent working on ${issue.key} in "${work.workStatus}" cannot move it to "${status}". It can move it to: ${listed || "nothing"}.`;
}

function scopesFor(name: string): readonly McpScope[] {
  return TOOL_SCOPES[name] ?? ["assistant"];
}

/**
 * The issue/project tools, gated separately from TOOL_SCOPES by the
 * `issuesEnabled` setting (default off — see defaults.ts). Unlike TOOL_SCOPES,
 * which is static per caller kind, this is read fresh from getDefaults() on
 * every tools/list and tools/call so a toggle in Settings takes effect
 * immediately, with no server restart and no module-load caching.
 */
const ISSUE_TOOLS = new Set([
  "list_projects",
  "create_project",
  "list_issues",
  "get_issue",
  "create_issue",
  "update_issue",
  "reorder_issue",
  "reorder_issue_statuses",
  "add_issue_comment",
  "add_issue_questions",
  "add_issue_attachment",
  "set_issue_plan",
  "get_issue_plan",
  "list_workflows",
  "get_workflow",
  "update_workflow",
  "delete_workflow",
  "list_reusable_workflows",
  "get_reusable_workflow",
  "update_reusable_workflow",
  "delete_reusable_workflow",
]);

const ISSUES_DISABLED_ERROR = "The issue tracker is disabled. Turn it on in Settings → Appearance to use this tool.";

/** Messages returned by get_job_transcript when the caller does not ask for a count. */
const JOB_TRANSCRIPT_DEFAULT_MESSAGES = 50;
/** Per-message character cap, so one long tool dump cannot swamp the reply. */
const JOB_TRANSCRIPT_MAX_TEXT = 4000;

/**
 * Push notifications a single session may trigger per rolling hour, via
 * add_inbox_message's notifyProviders. A job reports once per run and is
 * unaffected by this cap; an interactive session can run for hours and loop,
 * and nothing else stops it from hammering a phone. In-memory only — reset on
 * restart, deliberately not persisted. The inbox write itself is never rate
 * limited, only the push.
 */
const SESSION_PUSH_LIMIT_PER_HOUR = 10;
const SESSION_PUSH_WINDOW_MS = 60 * 60 * 1000;
const sessionPushTimestamps = new Map<string, number[]>();

/** True (and records the attempt) if `sessionId` is still under its hourly
 *  push cap; false if it has to wait for the window to roll forward. */
function allowSessionPush(sessionId: string): boolean {
  const now = Date.now();
  const recent = (sessionPushTimestamps.get(sessionId) ?? []).filter((t) => now - t < SESSION_PUSH_WINDOW_MS);
  if (recent.length >= SESSION_PUSH_LIMIT_PER_HOUR) {
    sessionPushTimestamps.set(sessionId, recent);
    return false;
  }
  recent.push(now);
  sessionPushTimestamps.set(sessionId, recent);
  return true;
}

function pickJobUpdate(source: Record<string, unknown>): Partial<ScheduledJob> {
  const update: Record<string, unknown> = {};
  for (const key of JOB_UPDATE_FIELDS) {
    if (source[key] !== undefined) update[key] = source[key];
  }
  return update as Partial<ScheduledJob>;
}

// ISSUE_STATUSES: imported from @/types (canonical array IssueStatus derives
// from) rather than a local copy — used here to validate a caller-supplied
// `status` filter or patch field before it reaches storage. IssueStatus is a
// small, closed enum — unlike a project id/prefix, which is an open
// namespace where "no match" is a normal, expected outcome — so an
// unrecognised value here is always a caller mistake, worth a clear error
// rather than a silent empty result (list_issues) or a corrupted issue
// (update_issue). issue-storage.ts's buildIssue/applyIssueUpdate now also
// validate status independently (belt and braces, not a replacement for
// this) — this tool's own check still runs first and produces the better,
// isError-shaped message.

/** Linear's 0-4 priority scale (see the Issue type's own comment). */
const PRIORITIES = [0, 1, 2, 3, 4] as const;

/**
 * Map the token's caller identity to the actor recorded on an issue's
 * activity/comments. This is the *only* place a caller's identity becomes an
 * IssueActor: none of the issue tool schemas below expose an author/actor
 * argument, so a caller has no way to claim to be someone else — the token
 * alone decides. McpCaller has no "user" kind (that one is UI-only, with no
 * MCP token involved at all — see IssueActor's own comment in
 * src/types/index.ts), so this switch is exhaustive over assistant/job/session
 * without needing a fourth branch; the `default` below is an unreachable
 * exhaustiveness guard, not a real code path (same treatment as the
 * "Unreachable" branch already in add_inbox_message's caller check below).
 */
function actorFromCaller(caller: McpCaller): IssueActor {
  switch (caller.kind) {
    case "assistant":
      return { kind: "assistant" };
    case "job":
      return { kind: "job", jobId: caller.run.jobId, jobName: caller.run.jobName, runId: caller.run.runId };
    case "workflow":
      return {
        kind: "workflow",
        workStatus: caller.work.workStatus,
        skill: caller.work.skill,
        runId: caller.work.runId,
        sessionId: caller.work.sessionId,
      };
    case "session":
      return { kind: "session", sessionId: caller.sessionId, sessionName: caller.sessionName };
    default: {
      const exhaustive: never = caller;
      throw new Error(`Unknown MCP caller kind: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * Resolve a caller-supplied project reference to a real Project, accepting
 * either its id (as returned by list_projects) or its prefix (e.g. "CK",
 * case-insensitive) — the form an issue key already carries, so a caller who
 * only knows a key like "CK-12" can filter or create without a round trip
 * through list_projects first. Returns undefined if neither matches, same as
 * a plain lookup miss.
 */
function resolveProject(idOrPrefix: string): Project | undefined {
  const projects = loadProjects();
  const normalized = idOrPrefix.trim().toUpperCase();
  return projects.find((p) => p.id === idOrPrefix) ?? projects.find((p) => p.prefix.toUpperCase() === normalized);
}

/** A reusable workflow by id, then by name (case-insensitive). */
function resolveReusable(idOrName: string): ReusableWorkflow | undefined {
  const ref = idOrName.trim();
  if (!ref) return undefined;
  const all = loadReusableWorkflows();
  return all.find((w) => w.id === ref) ?? all.find((w) => w.name.toLowerCase() === ref.toLowerCase());
}

/** One line per status with a rule, for the list tools. */
function describeWorkflowStatuses(statuses: Record<string, WorkflowStatusRule>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(statuses).map(([status, rule]) => [
      status,
      rule.kind === "agent"
        ? `agent runs ${rule.skill}, then ${rule.next.join(" or ")}`
        : `waits for the user${rule.review ? " (plan review)" : ""}`,
    ]),
  );
}

/** What an issue's workflow reads as once it has been removed. */
const REMOVED_WORKFLOW = "a removed workflow";

/**
 * What an update changed, by field: what each was and what it is now, as the
 * activity log has just recorded it, with null for nothing set. A description
 * is only said to have changed, since it can be long and the caller wrote it.
 */
function changedFields(before: Issue, after: Issue): Record<string, unknown> {
  const changed: Record<string, unknown> = {};
  for (const { field, from, to } of after.activity.slice(before.activity.length)) {
    if (field) changed[field] = field === "description" ? true : { from: from ?? null, to: to ?? null };
  }
  return changed;
}

/**
 * Trim an Issue down to what list_issues returns. The pipeline calls
 * list_issues constantly to scan for matching issues by status/label before
 * opening the ones it cares about with get_issue, so returning every
 * comment/attachment/activity entry (get_issue's job) for every issue in the
 * list would be wasteful — counts are enough to know an issue has discussion
 * worth reading with get_issue.
 */
function issueSummary(issue: Issue, workflow?: string): Record<string, unknown> {
  return {
    id: issue.id,
    key: issue.key,
    projectId: issue.projectId,
    title: issue.title,
    status: issue.status,
    // Named only when it is not the project's main one.
    ...(workflow ? { workflow } : {}),
    priority: issue.priority,
    labels: issue.labels,
    // The manual position within the status, as reorder_issue sets it. Null
    // means it has never been placed and sorts after the numbered ones.
    order: issue.order ?? null,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    commentCount: issue.comments.length,
    attachmentCount: issue.attachments.length,
  };
}

/** Schema for one job schedule — the four JobSchedule variants spelled out
 *  so a caller can construct one from the schema alone, instead of having to
 *  list existing jobs and copy a real one's shape. Kept in lockstep with the
 *  write-boundary validation in job-storage.ts's assertValidSchedules. */
const JOB_SCHEDULE_SCHEMA = {
  type: "object",
  description:
    'One schedule; shape depends on `type`. Examples: {"type":"simple","frequency":"daily","time":"09:30"} · {"type":"cron","expression":"*/15 * * * *"} · {"type":"onIssueStatus","status":"Refine Ready"} · {"type":"afterJobs","jobIds":["<job id>"]}',
  anyOf: [
    {
      properties: {
        type: { const: "simple" },
        frequency: { type: "string", enum: [...SIMPLE_SCHEDULE_FREQUENCIES] },
        time: { type: "string", description: '24h "HH:MM" for daily/weekly/monthly; hourly ignores it' },
        dayOfWeek: { type: "number", description: "0-6, Sunday=0; used by weekly" },
        dayOfMonth: { type: "number", description: "1-31; used by monthly" },
      },
      required: ["type", "frequency"],
    },
    {
      properties: {
        type: { const: "cron" },
        expression: { type: "string", description: '5-field cron "minute hour day-of-month month day-of-week", e.g. "0 9 * * 1"' },
      },
      required: ["type", "expression"],
    },
    {
      properties: {
        type: { const: "onIssueStatus" },
        status: {
          type: "string",
          description: `Fires when an issue enters this status. A built-in (${ISSUE_STATUSES.join(", ")}) or, when this schedule names a project, one of that project's custom statuses.`,
        },
        project: { type: "string", description: "Project id to scope to; omit for any project" },
      },
      required: ["type", "status"],
    },
    {
      properties: {
        type: { const: "afterJobs" },
        jobIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Ids of jobs (from list_jobs) this one waits on. It runs once every one of them has succeeded in a run that started after its own last run started, and not while any of them is running or waiting to retry; a failed run holds it back until that job next succeeds. A job cannot wait on itself or on a job that waits on it.",
        },
      },
      required: ["type", "jobIds"],
    },
  ],
};

/** The rule shape shared by update_workflow and update_reusable_workflow, so
 *  the two cannot drift. The server validates it in workflow-storage; this is
 *  the model-facing description. */
const WORKFLOW_STATUSES_SCHEMA = {
  type: "object",
  description: "By status name: a rule, or null to clear the status.",
  additionalProperties: {
    type: ["object", "null"],
    properties: {
      kind: { type: "string", enum: ["agent", "human"] },
      skill: {
        type: "string",
        description: "agent: the skill's folder name under .claude/skills in a project's repo, or under ~/.claude/skills.",
      },
      next: {
        type: "array",
        description:
          "agent: status names, the only ones it may move the issue to (at least one). human: {status, label, role?} objects, one per choice.",
        items: {},
      },
      review: { type: "string", enum: ["plan"], description: "human: the issue's plan is reviewed here." },
      model: { type: "string", description: "agent: a model id as get_job_options lists them. Omit for the default model." },
      contextSize: { type: "string", enum: [...Object.keys(CONTEXT_SIZES)] },
      thinkingLevel: { type: "string" },
      runtime: { type: "string", enum: ["pty", "stream"] },
      permission: {
        type: "string",
        enum: ["bypass", "allowlist", "ask"],
        description:
          "agent: bypass allows every tool; allowlist allows only allowedTools and mcpServers (the Skill tool and the cockpit issue tools always work); ask puts each prompt to the user.",
      },
      allowedTools: { type: "array", items: { type: "string" } },
      mcpServers: { type: "array", items: { type: "string" } },
      sandbox: { type: "boolean" },
      maxDurationMinutes: { type: "number" },
      maxRetries: { type: "number", description: "agent: extra attempts after a failed run, 0 to 5." },
      maxParallel: { type: "number", description: "agent: issues worked in this status at once, per project using the workflow." },
      workspace: {
        type: "string",
        enum: ["repo", "worktree"],
        description: "agent: work in the project's folder, or in a git worktree and branch of the issue's own that Cockpit makes.",
      },
      continueSession: {
        type: "boolean",
        description: "agent: when an issue comes back to this status, carry on in the session that worked on it before.",
      },
      notifyProviders: { type: "array", items: { type: "string" } },
    },
  },
};

const JOB_WORKTREE_DESCRIPTION =
  "Give each run a git worktree of its own instead of working in cwd, which must then be in a git repository. It starts from the latest base branch, so a run neither sees nor touches unfinished changes in cwd, and jobs on one repository can run at once. Defaults to false. " +
  "It is removed when the run ends, unless it holds work that is not committed or not pushed: then it is kept and the run says so. " +
  "Anything git ignores is missing from it unless the repository's .worktreeinclude lists it, and a skill or script the job uses has to be on the base branch.";

const TOOL_DEFINITIONS = [
  {
    name: "list_jobs",
    description: "List all scheduled jobs",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_job",
    description: "Get a scheduled job by ID",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_job_options",
    description:
      "The menu for create_job/update_job: every pickable model (with its valid contextSizes and thinkingLevels), MCP server names, notification targets, valid runtimes, the defaults applied to omitted fields, and field semantics. Call this before creating or reconfiguring a job. Pass cwd to include that project's .mcp.json servers, and to learn whether its runs can have a worktree.",
    inputSchema: {
      type: "object",
      properties: { cwd: { type: "string", description: "Project directory whose .mcp.json servers should be included" } },
      required: [],
    },
  },
  {
    name: "create_job",
    description:
      "Create a new scheduled job: a prompt run unattended by a Claude CLI on a schedule, in cwd, with only the access configured here (model, tools, MCP servers, permissions). Call get_job_options first for the valid models, MCP servers and notification targets.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        schedules: {
          type: "array",
          items: JOB_SCHEDULE_SCHEMA,
          description: "One or more schedules for this job. A single job can hold more than one schedule.",
        },
        prompt: { type: "string", description: "The task the job's Claude CLI runs each time it fires" },
        cwd: { type: "string", description: "Absolute working directory the run starts in" },
        enabled: { type: "boolean", description: "Disabled jobs never fire. Defaults to true." },
        model: {
          type: "string",
          description:
            'A model id from get_job_options: Anthropic ids are bare ("opus"), every other provider is "<providerId>:<modelId>" ("zen:kimi-k3"). Omit for the default model.',
        },
        contextSize: {
          type: "string",
          enum: Object.keys(CONTEXT_SIZES),
          description: "Context window; only for models get_job_options lists contextSizes on",
        },
        thinkingLevel: {
          type: "string",
          enum: ["off", "low", "medium", "high", "xhigh", "max"],
          description: "Reasoning effort. Non-Anthropic models only accept the thinkingLevels get_job_options lists for them.",
        },
        bypassPermissions: {
          type: "boolean",
          description:
            "Disable the allowlist entirely and approve every prompt. Defaults to false, and should normally stay false: list what the job needs in allowedTools instead. " +
            "Reserve this for automation whose unrestricted tool use the user has accepted in advance — it is a decision for them, not a way around a refusal.",
        },
        sandbox: {
          type: "boolean",
          description:
            "Run the job's Bash in the OS sandbox under the shared sandbox rules. Defaults to false. A sandboxed job's commands can only reach the domains those rules allow, so leave it off for a job that needs other network access.",
        },
        worktree: { type: "boolean", description: JOB_WORKTREE_DESCRIPTION },
        maxDurationMinutes: { type: "number", description: "Kill the run after this long. Defaults to 30." },
        maxRetries: { type: "number", description: "Extra attempts after a failure run (not timeout/stopped). Defaults to 1." },
        retentionDays: { type: "number", description: "How long run records are kept. Defaults to 90." },
        skipIfMissed: {
          type: "boolean",
          description: "If the server was down at fire time, skip instead of catching up. Defaults to false.",
        },
        inboxOutput: { type: "boolean", description: "Post the run's final message to the cockpit inbox. Defaults to false." },
        runtime: { type: "string", enum: ["stream", "pty"], description: "Execution runtime. Defaults to pty." },
        allowedTools: {
          type: "array",
          items: { type: "string" },
          description:
            'Tools the run may use without prompting: built-in Claude Code tool names ("Bash", "Read", "Edit", ...) and MCP tools as "mcp__<server>__<tool>". ' +
            'Bash may be narrowed to one program with "Bash <prefix>" ("Bash curl"), which permits commands whose text starts with that prefix and which chain nothing else — no ; && || | > < & backticks or $( ) outside quotes (quoted ones are fine, they are data). ' +
            "A pipeline is therefore never permitted by one rule: allow each stage's program and run the stages as separate commands. " +
            "The prefix is literal text, not a pattern: no wildcards, and no way to restrict a command's arguments, URLs or HTTP verbs.",
        },
        mcpServers: {
          type: "array",
          items: { type: "string" },
          description: "MCP server names (from get_job_options) to enable for this job's runs",
        },
        mcpToolFilters: {
          type: "object",
          description:
            'Limit an enabled MCP server to named tools: { "<serverName>": ["tool1", "tool2"] }. Omitted servers expose all their tools.',
        },
        notifyProviders: {
          type: "array",
          items: { type: "string" },
          description: "Notification target ids (from get_job_options) to push the run result to",
        },
      },
      required: ["name", "schedules", "prompt", "cwd"],
    },
  },
  {
    name: "update_job",
    description:
      "Update an existing scheduled job. Fields mirror create_job (see get_job_options for valid values); omitted fields keep their current value. Accepts either a single {id, ...fields} or {updates: [{id, ...fields}, ...]} for a batch.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        schedules: {
          type: "array",
          items: JOB_SCHEDULE_SCHEMA,
          description: "Replaces all of the job's schedules with this list.",
        },
        prompt: { type: "string" },
        cwd: { type: "string" },
        enabled: { type: "boolean" },
        model: { type: "string" },
        contextSize: { type: "string", enum: Object.keys(CONTEXT_SIZES), description: "Context window size" },
        thinkingLevel: { type: "string", enum: ["off", "low", "medium", "high", "xhigh", "max"] },
        bypassPermissions: {
          type: "boolean",
          description:
            "Disable the allowlist entirely and approve every prompt. Switching this on to clear a permission failure trades a narrow allowlist for unrestricted tool use, which is rarely what the failure called for: " +
            "a refusal is usually one missing or too-narrow allowedTools entry, so fix that entry instead. Turn this on only when the user asked for it.",
        },
        sandbox: { type: "boolean", description: "Run the job's Bash in the OS sandbox under the shared sandbox rules." },
        worktree: { type: "boolean", description: JOB_WORKTREE_DESCRIPTION },
        maxDurationMinutes: { type: "number" },
        maxRetries: { type: "number", description: "Extra attempts after a failure run (not timeout/stopped). Defaults to 1." },
        retentionDays: { type: "number" },
        skipIfMissed: { type: "boolean" },
        inboxOutput: { type: "boolean" },
        runtime: { type: "string", enum: ["stream", "pty"] },
        allowedTools: { type: "array", items: { type: "string" } },
        mcpServers: { type: "array", items: { type: "string" } },
        mcpToolFilters: { type: "object" },
        notifyProviders: { type: "array", items: { type: "string" } },
        updates: { type: "array", items: { type: "object" } },
      },
    },
  },
  {
    name: "delete_job",
    description:
      "Delete a scheduled job by ID, with its run history and any worktree its runs left work in (get_job_transcript says what a run left).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, ids: { type: "array", items: { type: "string" } } },
    },
  },
  {
    name: "get_settings",
    description: "Get current application settings",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "update_settings",
    description: "Update application settings",
    inputSchema: {
      type: "object",
      properties: {
        thinkingLevel: { type: "string", enum: ["off", "low", "medium", "high", "xhigh", "max"] },
        diffStyle: { type: "string", enum: ["split", "unified"] },
        dismissKeyboardOnSend: { type: "boolean" },
        thinkingExpanded: { type: "boolean" },
        readExpanded: { type: "boolean" },
        editExpanded: { type: "boolean" },
        toolCallsExpanded: { type: "boolean" },
        messageStitching: { type: "boolean" },
        reviewsEnabled: { type: "boolean" },
        issuesEnabled: { type: "boolean" },
        workflowsEnabled: {
          type: "boolean",
          description: "Let workflows start agent sessions on issues. Needs issuesEnabled. Turning it on is the user's decision.",
        },
        workflowsPaused: { type: "boolean", description: "Hold every workflow: no new run starts, and runs already going finish." },
        workflowMaxParallel: {
          type: "number",
          description: "Agents working on issues at once across every project's workflow, 1 to 20. Each is a full CLI process.",
        },
        modalPagesEnabled: { type: "boolean" },
        planReviewAutoOpen: { type: "boolean", description: "Open a proposed plan in the Plan tab beside the chat (wide screens only)." },
        streamRuntimeEnabled: {
          type: "boolean",
          description: "Offer the deprecated Stream (headless) runtime. Existing Stream sessions and jobs keep working either way.",
        },
        ignoredSessionFolders: {
          type: "array",
          items: { type: "string" },
          description:
            "Absolute folders whose sessions are hidden from every session list and from global search, including descendants. Direct session URLs still open.",
        },
        permissionMode: {
          type: "string",
          enum: ["manual", "auto", "bypass"],
          description:
            "Permission mode new sessions start in. auto applies to Anthropic models only; a session on another provider starts in manual.",
        },
        sandbox: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            allowedDomains: { type: "array", items: { type: "string" }, description: "Domains sandboxed Bash may reach" },
          },
          required: ["enabled"],
          description:
            "Bash sandbox new sessions start with. Not applied to scheduled jobs (each has its own sandbox switch), the cockpit assistant, or on a host that cannot enforce it.",
        },
        modelSlots: {
          type: "object",
          properties: {
            main: { type: "string", description: "Model ID (e.g. claude-opus-4-8, claude-sonnet-4-6, claude-haiku-4-5)" },
            mainContext: { type: "string", enum: Object.keys(CONTEXT_SIZES), description: "Context window size" },
          },
        },
      },
    },
  },
  {
    name: "list_providers",
    description: "List all model providers",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "add_provider",
    description: "Add a new model provider",
    inputSchema: { type: "object", properties: { name: { type: "string" }, envVars: { type: "object" } }, required: ["name", "envVars"] },
  },
  {
    name: "update_provider",
    description: "Update an existing model provider",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        envVars: { type: "object" },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_provider",
    description: "Delete a model provider by ID",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "list_mcp_servers",
    description: "List all configured MCP servers from ~/.claude.json",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_mcp_server",
    description: "Get an MCP server configuration by name",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "save_mcp_server",
    description: "Create or update an MCP server configuration",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
      required: ["name", "command", "args"],
    },
  },
  {
    name: "delete_mcp_server",
    description: "Delete an MCP server configuration by name",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "get_notification_settings",
    description: "Get current notification settings",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "update_notification_settings",
    description: "Update notification settings",
    inputSchema: {
      type: "object",
      properties: {
        baseUrl: { type: "string", description: "Webhook URL for notifications" },
      },
    },
  },
  {
    name: "list_notification_providers",
    description: "List all notification providers",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "add_notification_provider",
    description: "Add a notification provider (telegram or ntfy)",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["telegram", "ntfy"] },
        name: { type: "string" },
        enabled: { type: "boolean" },
        config: { type: "object", description: "For telegram: {botToken, chatId}. For ntfy: {serverUrl, topic, token?}" },
        filterPriorities: { type: "array", items: { type: "string", enum: ["info", "warning", "error"] } },
      },
      required: ["type", "name", "config"],
    },
  },
  {
    name: "update_notification_provider",
    description: "Update an existing notification provider by ID",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        enabled: { type: "boolean" },
        config: { type: "object" },
        filterPriorities: { type: "array", items: { type: "string", enum: ["info", "warning", "error"] } },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_notification_provider",
    description: "Delete a notification provider by ID",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "run_job",
    description:
      "Trigger one or more scheduled jobs to run immediately, regardless of their enabled state; returns as soon as the run is queued and does not wait for completion",
    inputSchema: { type: "object", properties: { id: { type: "string" }, ids: { type: "array", items: { type: "string" } } } },
  },
  {
    name: "stop_job",
    description: "Stop a currently running scheduled job by ID",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "list_running_jobs",
    description: "List scheduled jobs that are currently running",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "add_inbox_message",
    description:
      'Post your result to the cockpit inbox. This is how a scheduled job or a plain session reports back, so call it once when you have something worth surfacing, and do not call it at all when there is nothing to report. The job or session you belong to is known already, so there is no id or author to pass. By default this only writes the inbox entry — set notifyProviders to also reach the user\'s phone (see list_notify_targets to turn a name like "telegram" into an id); an interactive session that pushes too often will start getting a rate-limit error back instead of a second push.',
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short one-line summary, shown in the inbox list." },
        body: { type: "string", description: "Full report. Markdown, as long as you need. No escaping beyond normal JSON string rules." },
        priority: { type: "string", enum: ["info", "warning", "error"], description: 'Defaults to "info".' },
        notifyProviders: {
          type: "array",
          items: { type: "string" },
          description:
            "Provider ids to push this report to (e.g. Telegram) in addition to the inbox. Omit for inbox-only, no push. Resolve a name to an id with list_notify_targets first.",
        },
        imageUrls: {
          type: "array",
          items: { type: "string" },
          description:
            "Image URLs to attach to the message, up to 3. Cockpit downloads them itself: http or https, public hosts only, png/jpeg/gif/webp, 20 MB each. Use the site's own embed image URL when it has one. A failed download fails the call, so omit the image rather than retrying blindly.",
        },
      },
      required: ["title", "body"],
    },
  },
  {
    name: "list_notify_targets",
    description:
      'List the notification targets (e.g. Telegram, ntfy) that add_inbox_message can push to. Use this to resolve a name the user gave you, like "telegram" or "my phone", into the id notifyProviders expects.',
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_job_transcript",
    description:
      "Read the conversation transcript of a scheduled job's run, so you can see what it actually did rather than only whether it succeeded. Defaults to the most recent run, which may still be in progress, so this is also how you watch a job that is running right now.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Job ID" },
        runId: { type: "string", description: "A specific run to read. Defaults to the most recent run, running or finished." },
        tailMessages: {
          type: "number",
          description: `Return only the last N messages. Defaults to ${JOB_TRANSCRIPT_DEFAULT_MESSAGES}.`,
        },
      },
      required: ["id"],
    },
  },
  {
    name: "list_projects",
    description:
      'List every project in the native issue tracker (id, name, prefix, repoPath, archived). Use a project\'s id or its prefix (e.g. "CK") wherever another tool asks for a project.',
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "create_project",
    description:
      'Create a project in the native issue tracker. name and prefix are required; the prefix is uppercased and must be unique across projects, and becomes the first half of every issue key (e.g. "CK-1"). Its issues start on the full built-in status lifecycle. Returns the created project.',
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Project name." },
        prefix: { type: "string", description: 'Uppercase letters and digits, e.g. "CK". Unique across projects.' },
        description: { type: "string", description: "Markdown description. Optional." },
        repoPath: { type: "string", description: "Absolute path of the repository this project's work happens in. Optional." },
      },
      required: ["name", "prefix"],
    },
  },
  {
    name: "list_issues",
    description:
      'List issues, optionally filtered by project (its id or prefix, e.g. "CK"), status and/or label; filters combine with AND. Omit all three to list every issue in every project. Returns a trimmed summary (no description, comments or activity — use get_issue for the full record). An unrecognised project filter returns an empty list; an unrecognised status is refused with the valid status names, since status is a fixed set and a typo there is always a mistake.',
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: 'Project id or prefix (e.g. "CK"). Omit to search every project.' },
        status: { type: "string", description: "Filter to one status (a built-in or a project custom status)." },
        label: { type: "string", description: "Filter to issues carrying exactly this label." },
      },
      required: [],
    },
  },
  {
    name: "get_issue",
    description:
      'Get one issue by its key (e.g. "CK-12"): full title and description, every comment, every attachment, and its full activity/audit trail, plus `plan`: the newest version of the issue\'s plan with the review of it, if it has been reviewed (null when the issue has no plan). The description is the requirement; the plan is how it will be done. A picture in a comment or in the plan is a markdown image whose target is the file it is stored in, which you can read. Errors if the key does not resolve to a real issue.',
    inputSchema: {
      type: "object",
      properties: { key: { type: "string", description: 'Issue key, e.g. "CK-12".' } },
      required: ["key"],
    },
  },
  {
    name: "create_issue",
    description:
      'Create a new issue under a project (its id or prefix, e.g. "CK"). Its key (e.g. "CK-13") is assigned automatically — there is no field to set one. It starts in the "Backlog" status unless `status` names another status on the project\'s board. To file several issues, or long ones, call this once for each with the text in a file (`descriptionFile`), rather than reaching this server from a script. Returns its key and a summary, without the description.',
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: 'Project id or prefix (e.g. "CK") to create the issue under.' },
        title: { type: "string" },
        description: { type: "string", description: "Markdown body. Optional." },
        descriptionFile: textFileParam("description"),
        status: {
          type: "string",
          description: "A status on the project's board (from list_projects), e.g. Backlog or Refine Ready. Omit for Backlog.",
        },
        workflow: {
          type: "string",
          description:
            "Which of the project's workflows it goes through, by name (from list_workflows), e.g. a short one for an investigation. Omit for the project's main one. An unknown name is refused with the ones there are.",
        },
        priority: { type: "number", enum: [...PRIORITIES], description: "Linear's 0 (urgent) - 4 (low) scale. Optional." },
        labels: { type: "array", items: { type: "string" }, description: "Optional." },
      },
      required: ["project", "title"],
    },
  },
  {
    name: "update_issue",
    description:
      "Update an existing issue's title, description, status, workflow, priority and/or labels, found by its key. Only the fields you pass are changed; everything else is left alone. Every changed field is appended to the issue's activity log, attributed to you automatically. Returns each field that changed with its old and new value (for the description, only that it changed), or says that nothing did. For the issue as it now stands, call get_issue.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: 'Issue key, e.g. "CK-12".' },
        title: { type: "string" },
        description: { type: "string" },
        descriptionFile: textFileParam("description"),
        status: {
          type: "string",
          description:
            "A built-in status or one of the issue's project custom statuses (from list_projects). An unknown value is refused with the valid list.",
        },
        workflow: {
          type: ["string", "null"],
          description:
            "Which of its project's workflows it goes through from now on, by name (from list_workflows); null for the main one. Its status stays as it is. Refused while an agent is working on the issue, and from an agent a workflow started.",
        },
        priority: { type: "number", enum: [...PRIORITIES] },
        labels: { type: "array", items: { type: "string" } },
      },
      required: ["key"],
    },
  },
  {
    name: "reorder_issue",
    description:
      "Move an issue to a position within a status, the same placement dragging a row produces. Give the target status and either the issue it should sit before or the one it should sit after; with neither it goes to the end. Moving it to a different status also fires the onIssueStatus trigger.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: 'Issue key, e.g. "CK-12".' },
        status: {
          type: "string",
          description:
            "The status to place it in: a built-in or one of its project's custom statuses (from list_projects). Omit to keep its current status.",
        },
        beforeKey: {
          type: "string",
          description: "Place the issue immediately before this issue's key, which must be in the target status. Omit when using afterKey.",
        },
        afterKey: {
          type: "string",
          description: "Place the issue immediately after this issue's key, which must be in the target status. Omit when using beforeKey.",
        },
      },
      required: ["key"],
    },
  },
  {
    name: "reorder_issue_statuses",
    description:
      "Reorder a project's status sections (the headings in its issue list and the columns on its board). Give the statuses in the order they should appear; any current status left out keeps its default position after them. An empty order clears the project's custom order.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: 'Project id or prefix (e.g. "CK").' },
        order: {
          type: "array",
          items: { type: "string" },
          description:
            "Status names in display order: built-ins and the project's own custom statuses. Names not listed keep their default place after these.",
        },
      },
      required: ["project", "order"],
    },
  },
  {
    name: "add_issue_comment",
    description:
      "Add a comment to an issue, found by its key. The author is attributed automatically from your session/job/assistant identity — there is no author field to set. To show a picture in it, write a markdown image whose target is the absolute path of the file, with a caption that says what it shows: `![Settings at phone width](/tmp/shots/settings-phone.png)`. The file is copied into the issue and shown where you wrote it, and the reader can open it full size. PNG, JPEG, GIF or WebP. Screenshots of what you built belong in the comment that hands the work over, so it can be judged from the issue. Returns the new comment's id and how many of its pictures are stored with the issue. For the issue as it now stands, call get_issue.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: 'Issue key, e.g. "CK-12".' },
        body: { type: "string", description: "Markdown, as long as you need. Give this or `bodyFile`." },
        bodyFile: textFileParam("body"),
      },
      required: ["key"],
    },
  },
  {
    name: "add_issue_questions",
    description:
      "Ask a person a set of questions on an issue, as a comment they answer in place. It renders like the questions a session asks: two to four options per question, each with an optional description, and the reader can write their own answer. Up to ten questions. The answers are saved on the comment, so read the issue again with get_issue to see them. `body` is the markdown lead-in above the card and may be empty. A workflow run that asks this way should stop without moving the issue: Cockpit holds that stage out of the queue and starts it again when the answers are saved. Returns the new comment's id and how many questions and pictures it has. For the issue as it now stands, call get_issue.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: 'Issue key, e.g. "CK-12".' },
        body: { type: "string", description: "Markdown shown above the questions. Optional." },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "The question itself." },
              header: { type: "string", description: "A short label shown above the question. Optional." },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 4,
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "The choice." },
                    description: { type: "string", description: "A line explaining the choice. Optional." },
                  },
                  required: ["label"],
                },
              },
            },
            required: ["question", "options"],
          },
        },
      },
      required: ["key", "questions"],
    },
  },
  {
    name: "add_issue_attachment",
    description:
      "Attach files to an issue, found by its key — the ui-reviewer agent's screenshots are the main use. Give one file as `url` and `title`, or several as `attachments`, which are recorded as one activity entry rather than one each. A url may be a remote URL or a local/cockpit-served path. Returns how many were attached and their ids. For the issue as it now stands, call get_issue.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: 'Issue key, e.g. "CK-12".' },
        url: { type: "string", description: "A remote URL or a local/cockpit-served path." },
        title: { type: "string" },
        attachments: {
          type: "array",
          description: "Several files in one call. Ignored when `url` is given.",
          items: {
            type: "object",
            properties: {
              url: { type: "string", description: "A remote URL or a local/cockpit-served path." },
              title: { type: "string" },
            },
            required: ["url", "title"],
          },
        },
      },
      required: ["key"],
    },
  },
  {
    name: "set_issue_plan",
    description:
      "Write an issue's plan: how the work will be done, as markdown. The plan is kept apart from the description, which stays the requirement as the user wrote it, so never put the plan in the description. Each call with new text becomes the next numbered version and the earlier ones are kept; a person reviews the newest version and either approves it or sends it back with notes. When revising after a review, send the whole revised plan, not a patch. The author is attributed automatically. To show a picture in it, write a markdown image whose target is the absolute path of the file, with a caption that says what it shows: `![Settings at phone width](/tmp/shots/settings-phone.png)`. The file is copied into the issue and shown where you wrote it, and the reader can open it full size. PNG, JPEG, GIF or WebP. Use this to offer designs to choose between: one captioned picture for each, so the reviewer can say which.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: 'Issue key, e.g. "CK-12".' },
        content: {
          type: "string",
          description: "The whole plan, as markdown. Open with a top-level heading that names it. Give this or `contentFile`.",
        },
        contentFile: textFileParam("content"),
      },
      required: ["key"],
    },
  },
  {
    name: "get_issue_plan",
    description:
      "Read an issue's plan: one version in full (the newest unless `version` is given) with the review of it, and a list of every version with its author and outcome. A review with outcome \"changes_requested\" carries `feedback`, the reviewer's notes to address in the next version.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: 'Issue key, e.g. "CK-12".' },
        version: { type: "number", description: "A version number. Omit for the newest." },
      },
      required: ["key"],
    },
  },
  {
    name: "list_workflows",
    description:
      "List every project and its workflows. A workflow says what happens to an issue at each of the project's statuses: nothing, an agent works on it by running a skill, or it waits for the user. A project has a main workflow, which its issues go through, and can have `others` beside it that an issue is given instead with create_issue or update_issue (a short one for an investigation, say). They share the project's board. Each is either the project's own or a reusable one. For each: its name (`workflow`), where it comes from (own, reusable, or missing when the reusable workflow has been removed), whether it is on, and its statuses that have a rule. Use list_reusable_workflows for the shared definitions themselves.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_workflow",
    description:
      "Get one of a project's workflows in full, the main one unless `workflow` names another, with what is needed to change it: where it comes from (its own, or a reusable one with its name), the project's statuses in board order, the skills a run could use (the repo's .claude/skills/<name>/SKILL.md, or your ~/.claude/skills/<name>/SKILL.md), and `problems` listing anything that stops an agent starting, such as a skill a status names that neither place has. `workflow` is null when the project has none yet, and `source.kind` is \"missing\" when it selects a reusable workflow that no longer exists.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project id or prefix, from list_projects." },
        workflow: { type: "string", description: "Its name, from list_workflows. Omit for the project's main one." },
      },
      required: ["project"],
    },
  },
  {
    name: "update_workflow",
    description:
      "Create or change one of a project's workflows. Give only what changes. With neither `workflow` nor `name` it is the project's main workflow, the one its issues go through, which is created when there is none. `name` on its own makes another workflow of that name, beside the main one, for issues that need a different path (an investigation with no build, say); such an issue is given it with create_issue or update_issue. `workflow` names the one to change, and `name` with it renames it. The workflows of a project share its board, so two of them can use one status for different work: each has its own rules there. " +
      "`reusable` selects a reusable workflow by name or id, and null returns the project to its own workflow. While a reusable one is selected, this tool cannot change `statuses`, `enabled` or `maxParallel`: change those with update_reusable_workflow, or set reusable: null first. The project's own workflow is kept while a reusable one is selected, so switching back restores it. With `alongside: true` the reusable workflow is instead added as another one an issue can be given. " +
      "`statuses` is keyed by status name and merges into the workflow: a status you name is set, null clears it (nothing happens there), and the rest are left as they are. A status the project does not have yet is added to its board. " +
      'Two kinds of rule. {"kind":"agent","skill":"plan-issue","next":["Plan Review","Needs Detail"]}: while the issue is in this status an agent runs that skill and ends by moving the issue to one of `next`, the only statuses it may move it to. The status is also where its issues wait for an agent, so a stage is one status: there is no separate queue status, and an issue in it starts as soon as a slot is free. {"kind":"human","review":"plan","next":[{"status":"Implementation","label":"Approve","role":"approve"},{"status":"Refinement","label":"Send back","role":"sendBack"}]}: the issue waits for the user; with review "plan" they review the issue\'s plan and the two roles are required, without it each `next` entry is a button. ' +
      "An agent's `next` may not name its own status. Done and Cancelled cannot have an agent. " +
      "The skill must exist in the repo at .claude/skills/<skill>/SKILL.md, or in your user skills at ~/.claude/skills/<skill>/SKILL.md; the repo's copy wins. When the rule uses the issue's own worktree (the default is the project folder), a repo skill must be committed and on the project's base branch, since the worktree is cut from it; a user skill is always available. " +
      "What such a skill must do, since it runs with nobody watching: it is told the issue's key; it reads the issue with get_issue (the description is the requirement, `plan` the approved plan with any review feedback, the comments what came before); it does its work in the directory it is given and makes no worktree or branch of its own; a planning skill writes the plan with set_issue_plan and leaves the description alone; it asks with add_issue_questions only when the outcome depends on the answer, posts them and stops; the stage is held until they are answered, then starts again; and its last action is update_issue moving the issue to one of the statuses it is told it may use. " +
      "Turning a workflow on lets agents start by themselves and widening an agent's permissions lets them do more unattended: both are the user's decision. Returns the saved workflow and any statuses added to the project.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project id or prefix, from list_projects." },
        workflow: { type: "string", description: "The workflow to change, by name (from list_workflows). Omit for the main one." },
        name: {
          type: "string",
          description: "On its own: makes another workflow of this name for the project. With `workflow`: renames that one.",
        },
        reusable: {
          type: ["string", "null"],
          description:
            "A reusable workflow's name or id to make the project's main one, or null to return to the project's own. Omit to leave the source alone.",
        },
        alongside: {
          type: "boolean",
          description: "With `reusable`: add it as another workflow an issue can be given, instead of making it the main one.",
        },
        enabled: { type: "boolean", description: "Off: no new run starts for it. Runs already going finish." },
        maxParallel: { type: "number", description: "Issues worked at once in this workflow, 1 to 50." },
        replace: { type: "boolean", description: "With statuses: they are the whole workflow, and every status not named is cleared." },
        statuses: WORKFLOW_STATUSES_SCHEMA,
      },
      required: ["project"],
    },
  },
  {
    name: "delete_workflow",
    description:
      "Remove one of a project's workflows: the main one unless `workflow` names another. Agents working on its issues are stopped and nothing of it stays held. The project's issues, statuses and run history are not touched; an issue that was given the removed workflow goes through none until it is given another. A reusable one alongside the main one is only taken off the project. As the main one it is refused: set reusable: null with update_workflow first.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project id or prefix, from list_projects." },
        workflow: { type: "string", description: "Its name, from list_workflows. Omit for the project's main one." },
      },
      required: ["project"],
    },
  },
  {
    name: "list_reusable_workflows",
    description:
      "List every reusable workflow: a workflow defined outside any project and selected by one or more projects. For each: its id, name, whether it is on, its per-project limits, its statuses that have a rule, and the projects using it.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_reusable_workflow",
    description:
      "Get one reusable workflow in full: the workflow, the projects using it with any per-project problems (such as a skill missing from one project's repo), every skill it could name across those repos and your ~/.claude/skills, and the statuses it can be given rules for. Address it by id or name.",
    inputSchema: {
      type: "object",
      properties: { reusable: { type: "string", description: "A reusable workflow's name or id, from list_reusable_workflows." } },
      required: ["reusable"],
    },
  },
  {
    name: "update_reusable_workflow",
    description:
      "Create a reusable workflow, or change one. Omit `reusable` and give a `name` to create; give `reusable` (name or id) to change that one. Changes reach every project using it: a status it names that a project lacks is added to that project's board, and a hidden built-in it names is shown again. A project whose custom status differs only by case from the workflow's spelling is refused, because the shared spelling cannot be changed for one project. " +
      "`statuses` is keyed by status name and merges: a status you name is set, null clears it, and the rest stay. The rule kinds are the same as update_workflow's: an agent running a skill with the statuses it may move to (its issues wait in the same status), or a status that waits for a person. `maxParallel` is issues worked at once in each project using it; a rule's `maxParallel` is the same within that status. " +
      "A skill may be in a project's repo at .claude/skills/<skill>/SKILL.md or in your user skills at ~/.claude/skills/<skill>/SKILL.md; the repo's copy wins. A skill missing from one project's repo but present in your user directory still runs there. " +
      "Removing a status here does not remove it from a project's board; issues in it are never orphaned. Returns the saved workflow and the projects whose boards gained statuses.",
    inputSchema: {
      type: "object",
      properties: {
        reusable: { type: "string", description: "A reusable workflow's name or id. Omit to create one." },
        name: { type: "string", description: "Its name, unique among reusable workflows. Required when creating." },
        enabled: { type: "boolean", description: "Off: no project using it starts a run. Runs already going finish." },
        maxParallel: { type: "number", description: "Issues worked at once in each project using it, 1 to 50." },
        replace: { type: "boolean", description: "With statuses: they are the whole workflow, and every status not named is cleared." },
        statuses: WORKFLOW_STATUSES_SCHEMA,
      },
      required: [],
    },
  },
  {
    name: "delete_reusable_workflow",
    description:
      "Remove a reusable workflow that no project selects. While any project uses it the call is refused and the projects are named; for each, set reusable: null with update_workflow, or delete_workflow it where it is alongside the main one. Its runs are not a concern: a workflow nobody selects has none.",
    inputSchema: {
      type: "object",
      properties: { reusable: { type: "string", description: "A reusable workflow's name or id, from list_reusable_workflows." } },
      required: ["reusable"],
    },
  },
];

/** The user config's MCP servers, for callers that only read them. An
 *  unreadable config reads as empty here; the writers below refuse instead. */
function readMcpServers(): Record<string, McpServerEntry> {
  const read = readClaudeUserConfig();
  return (read?.data.mcpServers as Record<string, McpServerEntry>) ?? {};
}

/**
 * Add, replace or remove one server, through the shared writer.
 *
 * This used to be a bare writeFileSync of the whole document, which had two
 * ways to lose data: it replaced a file the CLI may have written since the read
 * (the CLI and cockpit write the same file, with no lock between them), and on
 * an unreadable file the reader returned `{mcpServers: {}}`, so the write
 * dropped everything else the config held. Now the write is a read-modify-write
 * that refuses a file it cannot parse, and it is the same one the trust path
 * uses, atomic where the filesystem allows it and never truncating where it
 * does not.
 */
function writeMcpServer(name: string, entry: McpServerEntry | null): boolean {
  const wrote = updateClaudeUserConfig(
    (data) => {
      const servers = (data.mcpServers ?? {}) as Record<string, McpServerEntry>;
      if (entry) servers[name] = entry;
      else delete servers[name];
      data.mcpServers = servers;
      return true;
    },
    // Saving a server on a machine that has never run the CLI is a legitimate
    // way to end up with a config, and there is nothing there to overwrite.
    { create: true },
  );
  // Keep the reset guard's record current, so a deliberate edit here is not
  // read as a wipe and undone later.
  const read = readClaudeUserConfig();
  if (read) rememberClaudeConfig(read.data);
  return wrote;
}

async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<{ content: { type: string; text: string }[]; isError?: boolean }> {
  try {
    const caller: McpCaller = lookupCaller(token) ?? { kind: "assistant" };
    // Both enforcement layers matter: tools/list already filters by the same
    // map so a job or session's model never sees a tool outside its scope,
    // but a list the model was shown is not a security boundary — a model can
    // still name a tool it was never offered, so the call itself is refused
    // here too.
    if (!scopesFor(name).includes(caller.kind)) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: `${name} is only available to: ${scopesFor(name).join(", ")}` }) }],
        isError: true,
      };
    }
    // Read per call, not cached at module load, so a toggle in Settings takes
    // effect on the very next call rather than waiting for a restart.
    if (ISSUE_TOOLS.has(name) && !getDefaults().issuesEnabled) {
      return { content: [{ type: "text", text: JSON.stringify({ error: ISSUES_DISABLED_ERROR }) }], isError: true };
    }

    switch (name) {
      case "add_inbox_message": {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const body = typeof args.body === "string" ? args.body : "";
        if (!title || !body) {
          // Explicit rather than silent: the model reads this and retries,
          // which is the whole reason this is a tool and not a parsed fence.
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "title and body are both required and must be non-empty" }) }],
            isError: true,
          };
        }
        const priority = args.priority === "warning" || args.priority === "error" ? args.priority : "info";
        const explicitNotify = Array.isArray(args.notifyProviders) ? (args.notifyProviders as string[]) : undefined;

        let jobId: string | undefined;
        let jobName: string | undefined;
        let runId: string | undefined;
        let sessionId: string | undefined;
        let sessionName: string | undefined;
        let notifyProviders: string[] | undefined;
        let rateLimitedNote: string | undefined;

        if (caller.kind === "job") {
          jobId = caller.run.jobId;
          jobName = caller.run.jobName;
          runId = caller.run.runId;
          // 1. an explicit ask wins. 2. otherwise fall back to the job's own
          // configured providers exactly as before, which may be undefined —
          // in which case dispatchNotification's default per-provider filter
          // decides, unchanged from today's behaviour.
          notifyProviders = explicitNotify ?? caller.run.notifyProviders;
        } else if (caller.kind === "workflow") {
          // A workflow's run reports like a job's: nobody is watching it, so its
          // own configured targets apply unless it names others.
          sessionId = caller.work.sessionId;
          sessionName = `${caller.work.issueKey} ${caller.work.skill}`;
          // The status's Notify setting is the whole answer for a workflow:
          // no setting means no push (the inbox entry is still written), not
          // dispatchNotification's "every enabled provider" default.
          notifyProviders = explicitNotify ?? caller.work.notifyProviders ?? [];
        } else if (caller.kind === "session") {
          sessionId = caller.sessionId;
          sessionName = caller.sessionName;
          if (explicitNotify && explicitNotify.length > 0) {
            if (allowSessionPush(sessionId)) {
              notifyProviders = explicitNotify;
            } else {
              // The inbox write below still happens — only the push is capped.
              notifyProviders = [];
              rateLimitedNote = `Push notifications for this session are capped at ${SESSION_PUSH_LIMIT_PER_HOUR} per hour; this report was still saved to the inbox but not pushed. Stop retrying the push until the next hour.`;
            }
          } else {
            // Default-quiet: a session that doesn't ask for a push doesn't
            // get one. A tool that can reach a phone should not fire unless
            // asked, so this deliberately does NOT fall through to the
            // per-provider filter the way a job with no notifyProviders does.
            notifyProviders = [];
          }
        } else {
          // Unreachable: scopesFor("add_inbox_message") excludes "assistant",
          // so the scope check above already refused this call. Handled
          // defensively rather than asserted away.
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "add_inbox_message requires a job or session caller" }) }],
            isError: true,
          };
        }

        const imageUrls = Array.isArray(args.imageUrls)
          ? (args.imageUrls as unknown[]).filter((url): url is string => typeof url === "string")
          : [];
        const messageId = imageUrls.length > 0 ? randomUUID() : undefined;
        let images: Awaited<ReturnType<typeof downloadInboxImages>> | undefined;
        if (messageId) {
          try {
            images = await downloadInboxImages(messageId, imageUrls);
          } catch (err) {
            return {
              content: [
                { type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : "Could not attach the image" }) },
              ],
              isError: true,
            };
          }
        }

        let entry: ReturnType<typeof addInboxMessage>["entry"];
        let outcome: ReturnType<typeof addInboxMessage>["outcome"];
        try {
          ({ entry, outcome } = addInboxMessage({
            id: messageId,
            title,
            body,
            priority,
            jobId,
            jobName,
            runId,
            sessionId,
            sessionName,
            notifyProviders,
            images,
          }));
        } catch (err) {
          if (messageId) removeInboxImages(messageId);
          throw err;
        }

        if (rateLimitedNote) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: rateLimitedNote, delivered: true, id: entry.id }) }],
            isError: true,
          };
        }

        const result: Record<string, unknown> = { delivered: true, id: entry.id, notified: outcome.notified.map((n) => n.name) };
        if (outcome.skipped.length > 0) {
          result.skipped = outcome.skipped.map((s) => `${s.name}: ${s.reason}`);
        }
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      }
      case "list_notify_targets": {
        const settings = getNotificationSettings();
        const targets = settings.providers.map((p) => ({ id: p.id, name: p.name, type: p.type, enabled: p.enabled }));
        return { content: [{ type: "text", text: JSON.stringify(targets, null, 2) }] };
      }
      case "list_jobs":
        return { content: [{ type: "text", text: JSON.stringify(loadJobs(), null, 2) }] };
      case "get_job_options": {
        // The same menu the job editor UI assembles: pickable models mirror
        // its customProviders/pickableModels filters (connected providers
        // only; catalog built-ins offer their curated enabled set), servers
        // come from the shared discovery helper, targets from notification
        // settings. Nothing here carries secrets — model ids, names and flags
        // only.
        const models = getProviders().flatMap((p) => {
          if (p.id !== "anthropic" && p.isBuiltin && Object.keys(p.envVars).length === 0) return [];
          const pickable = p.isBuiltin && p.enabledModels ? p.models.filter((m) => (p.enabledModels ?? []).includes(m.modelId)) : p.models;
          return pickable.map((m) => ({
            model: p.id === "anthropic" ? m.modelId : `${p.id}:${m.modelId}`,
            name: m.displayName,
            provider: p.name,
            ...((m.contextSizes?.length ?? 0) > 0 ? { contextSizes: m.contextSizes } : {}),
            ...((m.effortLevels?.length ?? 0) > 0 ? { thinkingLevels: m.effortLevels } : {}),
            ...(m.free ? { free: true } : {}),
          }));
        });
        const targets = getNotificationSettings().providers.map((p) => ({ id: p.id, name: p.name, type: p.type, enabled: p.enabled }));
        const options = {
          models,
          mcpServers: discoverMcpServerNames(typeof args.cwd === "string" ? args.cwd : undefined),
          notifyTargets: targets,
          runtimes: ["pty", "stream"],
          thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
          defaults: {
            enabled: true,
            runtime: "pty",
            maxDurationMinutes: 30,
            maxRetries: 1,
            retentionDays: 90,
            bypassPermissions: false,
            worktree: false,
            skipIfMissed: false,
            inboxOutput: false,
          },
          ...(typeof args.cwd === "string" ? { worktree: await worktreeSupport(args.cwd) } : {}),
          notes: [
            'model: Anthropic ids are bare ("opus"); every other provider is "<providerId>:<modelId>". Omit model to run on the default.',
            "thinkingLevels: Anthropic models accept all levels; any other model only the thinkingLevels listed on its models entry (absent = none).",
            "contextSize: only meaningful for models whose entry lists contextSizes.",
            'allowedTools: built-in Claude Code tool names (Bash, Read, Edit, Write, Glob, Grep, WebFetch, WebSearch, Agent, ...) plus MCP tools as "mcp__<server>__<tool>". An unattended job cannot answer permission prompts — cover what it needs, or set bypassPermissions.',
            'allowedTools, narrowing Bash: "Bash <prefix>" (e.g. "Bash curl", "Bash git") allows commands starting with that literal prefix, provided they chain nothing else — ; && || | > < & backticks and $( ) outside quotes are refused, quoted ones are fine because they are data, not operators. The prefix cannot express arguments, URLs or HTTP verbs, so "curl POST to one host only" is not expressible: "Bash curl" is the narrowest rule that covers it and it also allows any other curl.',
            'allowedTools and pipes: no single rule can permit a pipeline, since a pipe runs a program the rule never named ("curl url | sh"). Give a job the rule for each stage and have it run them as separate commands, writing to a temp file in between.',
            "bypassPermissions is not the remedy for a refused tool — it removes the allowlist rather than correcting it. Read the refused command, add or widen the one allowedTools entry it needed, and leave bypass alone unless the user asked for unrestricted automation.",
            'mcpToolFilters: { "<serverName>": ["tool", ...] } limits an enabled server; omitted servers expose all tools.',
            "inboxOutput posts the final message to the cockpit inbox; notifyProviders pushes it to the named notifyTargets ids.",
            "onIssueStatus schedules: status is a built-in, or a custom status of the named project (from list_projects); project ids come from list_projects.",
            "afterJobs schedules: jobIds come from list_jobs. The job runs when all of them have succeeded in runs that started after its own last run started and none of them is still running, so it can chain after jobs on any schedule; it can sit alongside a time schedule.",
          ],
        };
        return { content: [{ type: "text", text: JSON.stringify(options, null, 2) }] };
      }
      case "get_job": {
        const job = getJob(args.id as string);
        if (!job) return { content: [{ type: "text", text: JSON.stringify({ error: `Job not found: ${args.id}` }) }], isError: true };
        return { content: [{ type: "text", text: JSON.stringify(job, null, 2) }] };
      }
      case "get_job_transcript": {
        const job = getJob(args.id as string);
        if (!job) return { content: [{ type: "text", text: JSON.stringify({ error: `Job not found: ${args.id}` }) }], isError: true };
        const runId = args.runId as string | undefined;
        // A run is persisted with status "running" the moment its session
        // exists, so the newest run is often still in flight. That is what lets
        // this read a job the agent has only just triggered.
        const run = runId ? getRun(job.id, runId) : getLatestRun(job.id);
        if (!run) {
          const detail = runId ? `Run not found: ${runId}` : `No runs recorded for job: ${job.name}`;
          return { content: [{ type: "text", text: JSON.stringify({ error: detail }) }], isError: true };
        }
        const cwd = run.cwd || (await findSessionCwd(run.sessionId));
        if (!cwd) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `No transcript found for run ${run.id}` }) }], isError: true };
        }
        const { messages } = await loadTranscript(run.sessionId, cwd);
        const asked =
          typeof args.tailMessages === "number" && args.tailMessages > 0 ? Math.floor(args.tailMessages) : JOB_TRANSCRIPT_DEFAULT_MESSAGES;
        const tail = messages.slice(-asked);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  job: job.name,
                  jobId: job.id,
                  runId: run.id,
                  status: run.status,
                  startedAt: run.startedAt,
                  completedAt: run.completedAt,
                  durationMs: run.durationMs,
                  error: run.error,
                  ...(run.worktree ? { worktree: run.worktree } : {}),
                  totalMessages: messages.length,
                  returnedMessages: tail.length,
                  messages: tail.map((m) => ({
                    role: m.role,
                    timestamp: m.timestamp,
                    text:
                      m.content.length > JOB_TRANSCRIPT_MAX_TEXT
                        ? `${m.content.slice(0, JOB_TRANSCRIPT_MAX_TEXT)}\n... (truncated)`
                        : m.content,
                    tools: m.toolUses.map((t) => t.name),
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      case "create_job": {
        // pickJobUpdate keeps this to the fields the schema documents, and
        // buildJob is the same constructor the REST route uses, so a job the
        // assistant creates is identical to one made through the UI.
        const input = pickJobUpdate(args);
        const missing = (["name", "schedules", "prompt"] as const).filter((k) => {
          const v = input[k];
          return v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
        });
        if (missing.length > 0) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: `Missing required field(s): ${missing.join(", ")}` }) }],
            isError: true,
          };
        }
        const job = buildJob(input);
        saveJob(job);
        return { content: [{ type: "text", text: JSON.stringify({ created: job }, null, 2) }] };
      }
      case "update_job": {
        if (Array.isArray(args.updates)) {
          const results = (args.updates as Record<string, unknown>[]).map((entry) => {
            const id = entry.id as string;
            const existing = getJob(id);
            if (!existing) return { id, error: `Job not found: ${id}` };
            const before = { ...existing };
            const updated: ScheduledJob = { ...existing, ...pickJobUpdate(entry), updatedAt: Date.now() };
            saveJob(updated);
            return { id, before, after: updated };
          });
          return { content: [{ type: "text", text: JSON.stringify({ results }, null, 2) }] };
        }
        if (!args.id) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "missing id or updates" }) }], isError: true };
        }
        const existing = getJob(args.id as string);
        if (!existing) return { content: [{ type: "text", text: JSON.stringify({ error: `Job not found: ${args.id}` }) }], isError: true };
        const before = { ...existing };
        const updated: ScheduledJob = { ...existing, ...pickJobUpdate(args), updatedAt: Date.now() };
        saveJob(updated);
        return { content: [{ type: "text", text: JSON.stringify({ before, after: updated }, null, 2) }] };
      }
      case "delete_job": {
        if (Array.isArray(args.ids)) {
          const results = (args.ids as string[]).map((id) => {
            const job = getJob(id);
            if (!job) return { id, error: `Job not found: ${id}` };
            deleteJob(id);
            return { id, deleted: true };
          });
          return { content: [{ type: "text", text: JSON.stringify({ results }, null, 2) }] };
        }
        const job = getJob(args.id as string);
        if (!job) return { content: [{ type: "text", text: JSON.stringify({ error: `Job not found: ${args.id}` }) }], isError: true };
        deleteJob(args.id as string);
        return { content: [{ type: "text", text: JSON.stringify({ deleted: job }, null, 2) }] };
      }
      case "get_settings":
        return { content: [{ type: "text", text: JSON.stringify(getDefaults(), null, 2) }] };
      case "update_settings": {
        const before = getDefaults();
        const allowed: (keyof Parameters<typeof setDefaults>[0])[] = [
          "thinkingLevel",
          "diffStyle",
          "dismissKeyboardOnSend",
          "thinkingExpanded",
          "readExpanded",
          "editExpanded",
          "toolCallsExpanded",
          "messageStitching",
          "reviewsEnabled",
          "issuesEnabled",
          "workflowsEnabled",
          "workflowsPaused",
          "workflowMaxParallel",
          "modalPagesEnabled",
          "planReviewAutoOpen",
          "streamRuntimeEnabled",
          "ignoredSessionFolders",
          "permissionMode",
          "sandbox",
          "modelSlots",
        ];
        const safe = Object.fromEntries(
          Object.entries(args).filter(([k]) => allowed.includes(k as (typeof allowed)[number])),
        ) as Parameters<typeof setDefaults>[0];
        const after = setDefaults(safe);
        // Workflows switched on, unpaused or given more room: issues may be waiting.
        getWorkflowEngine()?.kick();
        return { content: [{ type: "text", text: JSON.stringify({ before, after }, null, 2) }] };
      }
      case "list_providers":
        return { content: [{ type: "text", text: JSON.stringify(redactSecrets(getProviders()), null, 2) }] };
      case "add_provider": {
        const provider = addProvider({
          name: args.name as string,
          envVars: args.envVars as Record<string, string>,
          models: [],
        });
        return { content: [{ type: "text", text: JSON.stringify({ created: redactSecrets(provider) }, null, 2) }] };
      }
      case "update_provider": {
        const { id, ...rest } = args;
        const before = getProviders().find((p) => p.id === id);
        if (!before) return { content: [{ type: "text", text: JSON.stringify({ error: `Provider not found: ${id}` }) }], isError: true };
        const patch = restoreRedacted(rest, before) as Parameters<typeof updateProvider>[1];
        const after = updateProvider(id as string, patch);
        return {
          content: [{ type: "text", text: JSON.stringify({ before: redactSecrets(before), after: redactSecrets(after) }, null, 2) }],
        };
      }
      case "delete_provider": {
        const provider = getProviders().find((p) => p.id === args.id);
        if (!provider)
          return { content: [{ type: "text", text: JSON.stringify({ error: `Provider not found: ${args.id}` }) }], isError: true };
        deleteProvider(args.id as string);
        return { content: [{ type: "text", text: JSON.stringify({ deleted: redactSecrets(provider) }, null, 2) }] };
      }
      case "list_mcp_servers": {
        const entries = Object.entries(readMcpServers()).map(([n, c]) => ({ name: n, ...c }));
        return { content: [{ type: "text", text: JSON.stringify(redactSecrets(entries), null, 2) }] };
      }
      case "get_mcp_server": {
        const entry = readMcpServers()[args.name as string];
        if (!entry)
          return { content: [{ type: "text", text: JSON.stringify({ error: `MCP server not found: ${args.name}` }) }], isError: true };
        return { content: [{ type: "text", text: JSON.stringify(redactSecrets({ name: args.name, ...entry }), null, 2) }] };
      }
      case "save_mcp_server": {
        const before = readMcpServers()[args.name as string] ? { ...readMcpServers()[args.name as string] } : null;
        const after: McpServerEntry = {
          command: args.command as string,
          args: args.args as string[],
          env: restoreRedacted(args.env as Record<string, string> | undefined, before?.env),
        };
        if (!writeMcpServer(args.name as string, after)) {
          return {
            content: [
              { type: "text", text: JSON.stringify({ error: "Could not read the Claude config (~/.claude.json); nothing was written." }) },
            ],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ before: redactSecrets(before), after: redactSecrets(after) }, null, 2) }],
        };
      }
      case "delete_mcp_server": {
        const deleted = readMcpServers()[args.name as string];
        if (!deleted)
          return { content: [{ type: "text", text: JSON.stringify({ error: `MCP server not found: ${args.name}` }) }], isError: true };
        if (!writeMcpServer(args.name as string, null)) {
          return {
            content: [
              { type: "text", text: JSON.stringify({ error: "Could not read the Claude config (~/.claude.json); nothing was written." }) },
            ],
            isError: true,
          };
        }
        return { content: [{ type: "text", text: JSON.stringify({ deleted: redactSecrets(deleted) }, null, 2) }] };
      }
      case "get_notification_settings":
        return { content: [{ type: "text", text: JSON.stringify(redactSecrets(getNotificationSettings()), null, 2) }] };
      case "update_notification_settings": {
        const before = getNotificationSettings();
        const patch = restoreRedacted(args, before) as Parameters<typeof updateNotificationSettings>[0];
        const after = updateNotificationSettings(patch);
        return {
          content: [{ type: "text", text: JSON.stringify({ before: redactSecrets(before), after: redactSecrets(after) }, null, 2) }],
        };
      }
      case "list_notification_providers": {
        const settings = getNotificationSettings();
        return { content: [{ type: "text", text: JSON.stringify(redactSecrets(settings.providers), null, 2) }] };
      }
      case "add_notification_provider": {
        const settings = getNotificationSettings();
        const entry: NotificationProviderEntry = {
          id: randomUUID(),
          type: args.type as NotificationProviderEntry["type"],
          name: args.name as string,
          enabled: (args.enabled as boolean) ?? true,
          config: args.config as NotificationProviderEntry["config"],
          filter:
            Array.isArray(args.filterPriorities) && args.filterPriorities.length > 0
              ? { priorities: args.filterPriorities as InboxPriority[] }
              : undefined,
        };
        const after = setNotificationSettings({ ...settings, providers: [...settings.providers, entry] });
        return {
          content: [
            { type: "text", text: JSON.stringify({ created: redactSecrets(entry), providers: redactSecrets(after.providers) }, null, 2) },
          ],
        };
      }
      case "update_notification_provider": {
        const settings = getNotificationSettings();
        const idx = settings.providers.findIndex((p) => p.id === args.id);
        if (idx === -1)
          return { content: [{ type: "text", text: JSON.stringify({ error: `Provider not found: ${args.id}` }) }], isError: true };
        const before = settings.providers[idx];
        const updated: NotificationProviderEntry = {
          ...before,
          ...(args.name !== undefined ? { name: args.name as string } : {}),
          ...(args.enabled !== undefined ? { enabled: args.enabled as boolean } : {}),
          ...(args.config !== undefined
            ? { config: restoreRedacted(args.config, before.config) as NotificationProviderEntry["config"] }
            : {}),
          ...(Array.isArray(args.filterPriorities)
            ? {
                filter:
                  args.filterPriorities.length > 0
                    ? { ...before.filter, priorities: args.filterPriorities as InboxPriority[] }
                    : before.filter?.sources?.length
                      ? { ...before.filter, priorities: undefined }
                      : undefined,
              }
            : {}),
        };
        const providers = [...settings.providers];
        providers[idx] = updated;
        const after = setNotificationSettings({ ...settings, providers });
        return {
          content: [
            { type: "text", text: JSON.stringify({ before: redactSecrets(before), after: redactSecrets(after.providers[idx]) }, null, 2) },
          ],
        };
      }
      case "delete_notification_provider": {
        const settings = getNotificationSettings();
        const provider = settings.providers.find((p) => p.id === args.id);
        if (!provider)
          return { content: [{ type: "text", text: JSON.stringify({ error: `Provider not found: ${args.id}` }) }], isError: true };
        const after = setNotificationSettings({ ...settings, providers: settings.providers.filter((p) => p.id !== args.id) });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ deleted: redactSecrets(provider), providers: redactSecrets(after.providers) }, null, 2),
            },
          ],
        };
      }
      case "run_job": {
        const ids = Array.isArray(args.ids) ? (args.ids as string[]) : args.id ? [args.id as string] : [];
        if (ids.length === 0) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "no job id provided" }) }], isError: true };
        }
        const scheduler = getJobScheduler();
        if (!scheduler) {
          return {
            content: [{ type: "text", text: JSON.stringify({ results: ids.map((id) => ({ id, status: "scheduler not available" })) }) }],
          };
        }
        const running = scheduler.getRunningJobs();
        const jobs = loadJobs();
        const results = ids.map((id) => {
          const job = jobs.find((j) => j.id === id);
          if (!job) return { id, status: "not_found" };
          if (running.has(id)) return { id, name: job.name, status: "already_running" };
          void scheduler.triggerJob(id).catch((err) => console.error("[cockpit-mcp] run_job", id, err));
          return { id, name: job.name, status: "started" };
        });
        return { content: [{ type: "text", text: JSON.stringify({ results }, null, 2) }] };
      }
      case "stop_job": {
        const jobId = args.id as string;
        if (!jobId) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "no job id provided" }) }], isError: true };
        }
        const scheduler = getJobScheduler();
        if (!scheduler) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "scheduler not available" }) }], isError: true };
        }
        try {
          const run = scheduler.stopJob(jobId);
          const jobs = loadJobs();
          const nameMap = new Map(jobs.map((j) => [j.id, j.name]));
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    jobId: run.jobId,
                    name: nameMap.get(run.jobId) ?? "unknown",
                    runId: run.id,
                    status: run.status,
                    startedAt: run.startedAt,
                    elapsedMs: run.durationMs ?? Date.now() - run.startedAt,
                    messageCount: run.messageCount,
                    toolCount: run.toolsUsed.length,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
            isError: true,
          };
        }
      }
      case "list_running_jobs": {
        const scheduler = getJobScheduler();
        if (!scheduler) {
          return { content: [{ type: "text", text: JSON.stringify({ running: [], count: 0, note: "scheduler not available" }) }] };
        }
        const jobs = loadJobs();
        const nameMap = new Map(jobs.map((j) => [j.id, j.name]));
        const running = Array.from(scheduler.getRunningJobs().values()).map((r: JobRun) => ({
          jobId: r.jobId,
          name: nameMap.get(r.jobId) ?? "unknown",
          runId: r.id,
          sessionId: r.sessionId,
          status: r.status,
          startedAt: r.startedAt,
          elapsedMs: Date.now() - r.startedAt,
          messageCount: r.messageCount,
          toolCount: r.toolsUsed.length,
        }));
        return { content: [{ type: "text", text: JSON.stringify({ running, count: running.length }, null, 2) }] };
      }
      case "list_projects": {
        const projects = loadProjects().map((p) => ({
          id: p.id,
          name: p.name,
          prefix: p.prefix,
          repoPath: p.repoPath,
          archived: p.archived,
        }));
        return { content: [{ type: "text", text: JSON.stringify(projects, null, 2) }] };
      }
      case "create_project": {
        const name = typeof args.name === "string" ? args.name.trim() : "";
        const prefix = typeof args.prefix === "string" ? args.prefix.trim() : "";
        if (!name || !prefix) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "name and prefix are both required and must be non-empty" }) }],
            isError: true,
          };
        }
        if (args.description !== undefined && typeof args.description !== "string") {
          return { content: [{ type: "text", text: JSON.stringify({ error: "description must be a string" }) }], isError: true };
        }
        if (args.repoPath !== undefined && typeof args.repoPath !== "string") {
          return { content: [{ type: "text", text: JSON.stringify({ error: "repoPath must be a string" }) }], isError: true };
        }
        try {
          // Same construction and persistence path as the REST route, so an
          // MCP-created project cannot differ from one made in the UI.
          const project = buildProject({
            name,
            prefix,
            ...(args.description !== undefined ? { description: args.description as string } : {}),
            ...(args.repoPath !== undefined ? { repoPath: args.repoPath as string } : {}),
          });
          saveProject(project);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    created: {
                      id: project.id,
                      name: project.name,
                      prefix: project.prefix,
                      repoPath: project.repoPath,
                      archived: project.archived,
                    },
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
            isError: true,
          };
        }
      }
      case "list_issues": {
        // A status filter may be a built-in or any project's custom status;
        // validate against the union across every project so a real custom
        // status is accepted, and an unknown one is still refused loudly.
        let statusFilter: string | undefined;
        if (args.status !== undefined) {
          const known = new Set<string>([...ISSUE_STATUSES, ...loadProjects().flatMap((p) => (p.customStatuses ?? []).map((s) => s.name))]);
          if (typeof args.status !== "string" || !known.has(args.status)) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ error: `Unknown status "${args.status}". Valid statuses: ${[...known].join(", ")}` }),
                },
              ],
              isError: true,
            };
          }
          statusFilter = args.status;
        }
        const labelFilter = typeof args.label === "string" && args.label.length > 0 ? args.label : undefined;
        const projectArg = typeof args.project === "string" ? args.project.trim() : "";

        // An unresolved project reads as "no issues", not an error — the same
        // convention loadIssues itself already uses for an unknown projectId
        // (see issue-storage.ts's safeIssuesFile comment): this is a read, and
        // "no such project" is a normal outcome here (e.g. a stale reference),
        // unlike `status` above, which is a small closed enum where a mismatch
        // is always a caller mistake worth surfacing loudly instead.
        let projects: Project[];
        if (projectArg) {
          const match = resolveProject(projectArg);
          projects = match ? [match] : [];
        } else {
          projects = loadProjects();
        }

        // Manual order is per status, so rank inside each status group while
        // keeping the groups in the order they were read. A caller scanning a
        // status then sees the same top-to-bottom order as the issue list.
        const issues = projects.flatMap((p) => {
          const matching = loadIssues(p.id)
            .filter((issue) => statusFilter === undefined || issue.status === statusFilter)
            .filter((issue) => labelFilter === undefined || (issue.labels ?? []).includes(labelFilter));
          const groups = new Map<string, Issue[]>();
          for (const issue of matching) {
            const group = groups.get(issue.status);
            if (group) group.push(issue);
            else groups.set(issue.status, [issue]);
          }
          const names = new Map(projectWorkflows(p).map((w) => [w.id, w.name]));
          return [...groups.values()]
            .flatMap((group) => sortIssuesByOrder(group))
            .map((issue) => issueSummary(issue, issue.workflowId && (names.get(issue.workflowId) ?? REMOVED_WORKFLOW)));
        });

        return { content: [{ type: "text", text: JSON.stringify(issues, null, 2) }] };
      }
      case "get_issue": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "key is required" }) }], isError: true };
        }
        const issue = getIssue(key);
        if (!issue) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `Issue not found: ${key}` }) }], isError: true };
        }
        const plan = readIssuePlan(issue.key).versions.at(-1);
        // Pictures in the text are named by the files they are stored in,
        // which an agent can open.
        const comments = issue.comments.map((c) => ({ ...c, body: imagesForAgent(issue, c.body) }));
        const workflow = workflowForIssue(issue);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...issue,
                  ...(workflow ? { workflow: workflow.name ?? MAIN_WORKFLOW_NAME } : {}),
                  comments,
                  plan: plan ? planForAgent(plan, issue) : null,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      case "list_workflows": {
        const about = (w: ListedWorkflow) => ({
          workflow: w.name,
          source: w.source,
          ...(w.workflow
            ? {
                enabled: w.workflow.enabled,
                maxParallel: w.workflow.maxParallel,
                statuses: describeWorkflowStatuses(w.workflow.statuses),
              }
            : {}),
        });
        const list = loadProjects()
          .filter((p) => !p.archived)
          .map((p) => {
            const all = listedWorkflows(p);
            const main = all.find((w) => w.id === null);
            const others = all.filter((w) => w.id !== null);
            return {
              project: p.prefix,
              name: p.name,
              hasWorkflow: !!main?.workflow,
              ...(main ? about(main) : { source: { kind: "none" } }),
              ...(others.length > 0 ? { others: others.map(about) } : {}),
            };
          });
        return { content: [{ type: "text", text: JSON.stringify(list, null, 2) }] };
      }
      case "get_workflow":
      case "update_workflow":
      case "delete_workflow": {
        const ref = typeof args.project === "string" ? args.project.trim() : "";
        const project = ref ? resolveProject(ref) : undefined;
        if (!project) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: `Project not found: ${ref || "(none given)"}. Use list_projects.` }) }],
            isError: true,
          };
        }
        // Which of the project's workflows it is about. None named: the main one.
        const target =
          typeof args.workflow === "string" && args.workflow.trim() ? findProjectWorkflow(project, args.workflow.trim()) : undefined;
        if (name === "get_workflow") {
          return { content: [{ type: "text", text: JSON.stringify(workflowView(project, target?.id), null, 2) }] };
        }
        if (name === "delete_workflow") {
          if (!target?.id && project.reusableWorkflowId) {
            const shared = reusableForProject(project);
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: `${project.name} uses the reusable workflow "${shared?.name ?? project.reusableWorkflowId}". Set reusable: null with update_workflow first.`,
                  }),
                },
              ],
              isError: true,
            };
          }
          // Its runs are stopped before it goes, while the engine can still tell whose they are.
          getWorkflowEngine()?.forget(project.id, target?.id);
          const deleted = deleteWorkflow(project.id, target?.id);
          return { content: [{ type: "text", text: JSON.stringify({ deleted }) }] };
        }

        // Only the fields the schema names, so nothing else a caller sends can
        // ride into the stored workflow.
        const patch: WorkflowInput = {};
        if (args.name !== undefined) patch.name = args.name;
        if (args.enabled !== undefined) patch.enabled = args.enabled as boolean;
        if (args.maxParallel !== undefined) patch.maxParallel = args.maxParallel as number;
        if (args.statuses !== undefined) patch.statuses = args.statuses;
        if (args.replace === true) patch.replace = true;
        const answer = (id: string | undefined, addedStatuses: string[]) => {
          getWorkflowEngine()?.kick();
          const view = workflowView(getProject(project.id) ?? project, id);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { name: view.name, workflow: view.workflow, source: view.source, addedStatuses, problems: view.problems },
                  null,
                  2,
                ),
              },
            ],
          };
        };

        if (args.reusable === undefined && (target?.id || (!target && args.name !== undefined))) {
          // One beside the main workflow: the one named, or a new one.
          const saved = target?.id ? setProjectWorkflow(project, patch, target.id) : addProjectWorkflow(project, patch);
          return answer(saved.workflow.id, saved.added);
        }
        if (args.reusable !== undefined && target?.id) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: "reusable chooses the main workflow, or one alongside it. Give it without `workflow`." }),
              },
            ],
            isError: true,
          };
        }

        // The main workflow: resolve the resulting source first, then apply
        // rules only to the project's own.
        let current = project;
        let sourceChanged = false;
        const ruleFields = ["name", "enabled", "maxParallel", "statuses", "replace"].filter((key) => args[key] !== undefined);
        if (args.reusable !== undefined) {
          if (args.reusable !== null && typeof args.reusable !== "string") {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: "reusable must be a workflow name or id, or null" }) }],
              isError: true,
            };
          }
          if (args.reusable === null) {
            if (current.reusableWorkflowId !== undefined) {
              current = assignReusableWorkflow(current, null);
              sourceChanged = true;
            }
          } else {
            const shared = resolveReusable(args.reusable);
            if (!shared) {
              const names = loadReusableWorkflows().map((w) => w.name);
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      error: `Reusable workflow not found: ${args.reusable}.${names.length > 0 ? ` Known: ${names.join(", ")}.` : ""} Use list_reusable_workflows.`,
                    }),
                  },
                ],
                isError: true,
              };
            }
            if (ruleFields.length > 0) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      error: `${current.name} would use the reusable workflow "${shared.name}", whose rules are changed with update_reusable_workflow. Set reusable: null to change its own workflow instead.`,
                    }),
                  },
                ],
                isError: true,
              };
            }
            if (args.alongside === true) {
              const next = addReusableWorkflow(current, shared.id);
              return answer(next.reusableWorkflowId === shared.id ? undefined : shared.id, []);
            }
            if (current.reusableWorkflowId !== shared.id) {
              current = assignReusableWorkflow(current, shared.id);
              sourceChanged = true;
            }
          }
        }
        const sharedNow = reusableForProject(current);
        if (sharedNow && ruleFields.length > 0) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: `${current.name} uses the reusable workflow "${sharedNow.name}". Change it with update_reusable_workflow, or set reusable: null first.`,
                }),
              },
            ],
            isError: true,
          };
        }
        if (sourceChanged) getWorkflowEngine()?.forget(project.id);

        return answer(undefined, sharedNow ? [] : setProjectWorkflow(current, patch).added);
      }
      case "list_reusable_workflows": {
        const list = loadReusableWorkflows().map((workflow) => ({
          id: workflow.id,
          name: workflow.name,
          enabled: workflow.enabled,
          maxParallel: workflow.maxParallel,
          statuses: describeWorkflowStatuses(workflow.statuses),
          usedBy: projectsUsing(workflow.id).map((p) => p.prefix),
        }));
        return { content: [{ type: "text", text: JSON.stringify(list, null, 2) }] };
      }
      case "get_reusable_workflow":
      case "update_reusable_workflow":
      case "delete_reusable_workflow": {
        const ref = typeof args.reusable === "string" ? args.reusable.trim() : "";
        if (name === "update_reusable_workflow" && !ref) {
          if (args.name === undefined) {
            return {
              content: [
                { type: "text", text: JSON.stringify({ error: "Give name to create a reusable workflow, or reusable to change one" }) },
              ],
              isError: true,
            };
          }
          const input: ReusableWorkflowInput = { name: args.name };
          if (args.enabled !== undefined) input.enabled = args.enabled;
          if (args.maxParallel !== undefined) input.maxParallel = args.maxParallel;
          if (args.statuses !== undefined) input.statuses = args.statuses;
          if (args.replace === true) input.replace = true;
          const saved = setReusableWorkflow(input);
          getWorkflowEngine()?.kick();
          const view = reusableWorkflowView(saved.workflow);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ workflow: view.workflow, usedBy: view.usedBy, projects: saved.projects }, null, 2),
              },
            ],
          };
        }
        const existing = ref ? resolveReusable(ref) : undefined;
        if (!existing) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: `Reusable workflow not found: ${ref || "(none given)"}. Use list_reusable_workflows.` }),
              },
            ],
            isError: true,
          };
        }
        if (name === "get_reusable_workflow") {
          return { content: [{ type: "text", text: JSON.stringify(reusableWorkflowView(existing), null, 2) }] };
        }
        if (name === "delete_reusable_workflow") {
          try {
            const deleted = deleteReusableWorkflow(existing.id);
            return { content: [{ type: "text", text: JSON.stringify({ deleted }) }] };
          } catch (err) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
              isError: true,
            };
          }
        }
        const input: ReusableWorkflowInput = { id: existing.id };
        if (args.name !== undefined) input.name = args.name;
        if (args.enabled !== undefined) input.enabled = args.enabled;
        if (args.maxParallel !== undefined) input.maxParallel = args.maxParallel;
        if (args.statuses !== undefined) input.statuses = args.statuses;
        if (args.replace === true) input.replace = true;
        const saved = setReusableWorkflow(input);
        getWorkflowEngine()?.kick();
        const view = reusableWorkflowView(saved.workflow);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ workflow: view.workflow, usedBy: view.usedBy, projects: saved.projects }, null, 2),
            },
          ],
        };
      }
      case "set_issue_plan": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "key is required" }) }], isError: true };
        }
        const { text, file } = textArgument(args, "content", token);
        const written = writeIssuePlan(key, text, actorFromCaller(caller), Date.now(), { embedImages: true });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                written.created
                  ? { written: { version: written.version.n }, contentFile: file }
                  : {
                      unchanged: { version: written.version.n },
                      note: "This is the same text as the newest version, so no new version was made.",
                    },
                null,
                2,
              ),
            },
          ],
        };
      }
      case "get_issue_plan": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "key is required" }) }], isError: true };
        }
        const { versions } = readIssuePlan(key);
        const wanted = typeof args.version === "number" ? versions.find((v) => v.n === args.version) : versions.at(-1);
        if (!wanted) {
          const error = versions.length === 0 ? `${key} has no plan yet` : `${key} has no plan version ${args.version}`;
          return { content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true };
        }
        const list = versions.map((v) => ({
          version: v.n,
          createdAt: v.createdAt,
          author: v.author ?? null,
          outcome: v.review?.outcome ?? null,
        }));
        return {
          content: [{ type: "text", text: JSON.stringify({ plan: planForAgent(wanted, getIssue(key)), versions: list }, null, 2) }],
        };
      }
      case "create_issue": {
        const projectArg = typeof args.project === "string" ? args.project.trim() : "";
        const title = typeof args.title === "string" ? args.title.trim() : "";
        if (!projectArg || !title) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "project and title are both required and must be non-empty" }) }],
            isError: true,
          };
        }
        const project = resolveProject(projectArg);
        if (!project) {
          // Unlike list_issues's read-only project filter, this is a write —
          // silently discarding it would be the same silent-success shape the
          // spec elsewhere complains about, so this errors instead, mirroring
          // saveIssue's own "Unknown project" throw for the same reason.
          return { content: [{ type: "text", text: JSON.stringify({ error: `Unknown project: ${projectArg}` }) }], isError: true };
        }

        const { text, file } = textArgument(args, "description", token);
        const description = typeof text === "string" ? text : undefined;
        const status = typeof args.status === "string" ? args.status.trim() : undefined;

        let priority: 0 | 1 | 2 | 3 | 4 | undefined;
        if (args.priority !== undefined) {
          if (typeof args.priority !== "number" || !PRIORITIES.includes(args.priority as (typeof PRIORITIES)[number])) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: `priority must be one of ${PRIORITIES.join(", ")}` }) }],
              isError: true,
            };
          }
          priority = args.priority as 0 | 1 | 2 | 3 | 4;
        }

        let labels: string[] | undefined;
        if (args.labels !== undefined) {
          if (!Array.isArray(args.labels) || !args.labels.every((l) => typeof l === "string")) {
            return { content: [{ type: "text", text: JSON.stringify({ error: "labels must be an array of strings" }) }], isError: true };
          }
          labels = args.labels as string[];
        }

        // buildIssue's IssueInput type has no key/id/createdAt/activity field
        // at all (see issue-storage.ts), so nothing the caller put in args
        // under those names — however plausible-looking — ever reaches the
        // stored issue. Only the fields picked out above are read, and the
        // actor comes from the token, never from args.
        const actor = actorFromCaller(caller);
        const workflow = args.workflow === undefined ? undefined : issueWorkflow(project, args.workflow);
        const issue = buildIssue({ projectId: project.id, title, description, status, priority, labels, workflow }, actor);
        saveIssue(issue);
        const reply = { created: issueSummary(issue, issue.workflowId && workflow?.name), descriptionFile: file };
        return { content: [{ type: "text", text: JSON.stringify(reply, null, 2) }] };
      }
      case "update_issue": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "key is required" }) }], isError: true };
        }
        const issue = getIssue(key);
        if (!issue) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `Issue not found: ${key}` }) }], isError: true };
        }

        const patch: IssueUpdateInput = {};
        if (args.title !== undefined) {
          if (typeof args.title !== "string" || args.title.trim() === "") {
            return { content: [{ type: "text", text: JSON.stringify({ error: "title must be a non-empty string" }) }], isError: true };
          }
          patch.title = args.title;
        }
        const { text: description, file } = textArgument(args, "description", token);
        if (description !== undefined) {
          if (typeof description !== "string") {
            return { content: [{ type: "text", text: JSON.stringify({ error: "description must be a string" }) }], isError: true };
          }
          patch.description = description;
        }
        const allowedStatuses = allowedStatusesFor(getProject(issue.projectId));
        if (args.status !== undefined) {
          if (typeof args.status !== "string" || !allowedStatuses.includes(args.status)) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ error: `Unknown status "${args.status}". Valid statuses: ${allowedStatuses.join(", ")}` }),
                },
              ],
              isError: true,
            };
          }
          const refusal = stageMoveRefusal(caller, issue, args.status);
          if (refusal) return { content: [{ type: "text", text: JSON.stringify({ error: refusal }) }], isError: true };
          patch.status = args.status;
        }
        if (args.priority !== undefined) {
          if (typeof args.priority !== "number" || !PRIORITIES.includes(args.priority as (typeof PRIORITIES)[number])) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: `priority must be one of ${PRIORITIES.join(", ")}` }) }],
              isError: true,
            };
          }
          patch.priority = args.priority as 0 | 1 | 2 | 3 | 4;
        }
        if (args.labels !== undefined) {
          if (!Array.isArray(args.labels) || !args.labels.every((l) => typeof l === "string")) {
            return { content: [{ type: "text", text: JSON.stringify({ error: "labels must be an array of strings" }) }], isError: true };
          }
          patch.labels = args.labels as string[];
        }
        if (args.workflow !== undefined) {
          patch.workflow = issueWorkflowChange(issue, args.workflow);
          if (patch.workflow.to.id !== issue.workflowId) {
            const refusal =
              caller.kind === "workflow"
                ? "An agent a workflow started cannot change the workflow of an issue."
                : getWorkflowEngine()?.liveRun(issue.key)
                  ? `An agent is working on ${issue.key}. It has to stop before the workflow is changed.`
                  : undefined;
            if (refusal) return { content: [{ type: "text", text: JSON.stringify({ error: refusal }) }], isError: true };
          }
        }

        // The actor comes from the token, never from args (no field in the
        // schema could even carry one) — same discipline as create_issue.
        const actor = actorFromCaller(caller);
        const updated = applyIssueUpdate(issue, patch, actor, allowedStatuses);
        // applyIssueUpdate returns the *same* object reference for a no-op
        // patch (see its own comment in issue-storage.ts), so this skips an
        // unnecessary write rather than re-saving unchanged data.
        if (updated !== issue) saveIssue(updated);
        // Its new workflow may have an agent for the status it is already in.
        if (updated.workflowId !== issue.workflowId) getWorkflowEngine()?.kick();
        // Told apart, so that a field sent under the wrong name does not read
        // as one that already had its value.
        const unchanged =
          Object.keys(patch).length === 0
            ? "No field to change was given, so nothing changed."
            : "The issue already had what was given, so nothing changed.";
        const reply = {
          key: updated.key,
          changed: changedFields(issue, updated),
          note: updated === issue ? unchanged : undefined,
          descriptionFile: file,
        };
        return { content: [{ type: "text", text: JSON.stringify(reply, null, 2) }] };
      }
      case "reorder_issue": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "key is required" }) }], isError: true };
        }
        const issue = getIssue(key);
        if (!issue) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `Issue not found: ${key}` }) }], isError: true };
        }

        const allowed = allowedStatusesFor(getProject(issue.projectId));
        let status = issue.status;
        if (args.status !== undefined) {
          if (typeof args.status !== "string" || !allowed.includes(args.status)) {
            return {
              content: [
                { type: "text", text: JSON.stringify({ error: `Unknown status "${args.status}". Valid statuses: ${allowed.join(", ")}` }) },
              ],
              isError: true,
            };
          }
          status = args.status;
        }

        const beforeKey = typeof args.beforeKey === "string" && args.beforeKey.trim() ? args.beforeKey.trim() : undefined;
        const afterKey = typeof args.afterKey === "string" && args.afterKey.trim() ? args.afterKey.trim() : undefined;
        if (beforeKey && afterKey) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "Give beforeKey or afterKey, not both" }) }],
            isError: true,
          };
        }
        for (const neighbour of [beforeKey, afterKey]) {
          if (!neighbour) continue;
          const other = getIssue(neighbour);
          if (!other) {
            return { content: [{ type: "text", text: JSON.stringify({ error: `Issue not found: ${neighbour}` }) }], isError: true };
          }
          if (other.key === issue.key) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: "beforeKey and afterKey must name another issue" }) }],
              isError: true,
            };
          }
          // placeIssue would quietly fall back to the end of the status for a
          // neighbour it cannot find in that status, which looks successful
          // while placing the issue somewhere the caller never asked for.
          if (other.status !== status) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ error: `${other.key} is in "${other.status}", not the target status "${status}"` }),
                },
              ],
              isError: true,
            };
          }
        }

        const changed = placeIssue(issue.key, status, beforeKey, afterKey);
        const moved = changed.find((i) => i.key === issue.key);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ key: moved?.key ?? issue.key, status: moved?.status ?? status, order: moved?.order ?? null }, null, 2),
            },
          ],
        };
      }
      case "reorder_issue_statuses": {
        const projectArg = typeof args.project === "string" ? args.project.trim() : "";
        if (!projectArg) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "project is required" }) }], isError: true };
        }
        const project = resolveProject(projectArg);
        if (!project) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `Unknown project: ${projectArg}` }) }], isError: true };
        }
        if (!Array.isArray(args.order) || !args.order.every((s) => typeof s === "string")) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "order must be an array of status names" }) }],
            isError: true,
          };
        }
        const valid = resolveProjectStatuses(project).map((s) => s.name);
        const order: string[] = [];
        const seen = new Set<string>();
        for (const raw of args.order) {
          const name = raw.trim();
          if (!valid.includes(name)) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: `Unknown status "${name}". Valid statuses: ${valid.join(", ")}` }) }],
              isError: true,
            };
          }
          if (seen.has(name)) {
            return { content: [{ type: "text", text: JSON.stringify({ error: `"${name}" is listed more than once` }) }], isError: true };
          }
          seen.add(name);
          order.push(name);
        }

        const updated = applyProjectUpdate(project, { statusOrder: order });
        saveProject(updated);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ project: updated.id, statuses: resolveProjectStatuses(updated).map((s) => s.name) }, null, 2),
            },
          ],
        };
      }
      case "add_issue_comment": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        const { text, file } = textArgument(args, "body", token);
        const body = typeof text === "string" ? text : "";
        if (!key || !body.trim()) {
          return {
            content: [
              { type: "text", text: JSON.stringify({ error: "key and body (or bodyFile) are both required and must be non-empty" }) },
            ],
            isError: true,
          };
        }
        const issue = getIssue(key);
        if (!issue) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `Issue not found: ${key}` }) }], isError: true };
        }

        const actor = actorFromCaller(caller);
        // A picture named by its file is copied into the issue and shown in
        // the comment. Throws for one that is missing or not an image, which
        // the outer catch turns into an isError response.
        const embedded = embedImages(issue, body);
        const updated = addIssueComment(embedded.issue, embedded.markdown, actor);
        saveIssue(updated);
        const comment = updated.comments[updated.comments.length - 1];
        const reply = {
          key: updated.key,
          added: { comment: comment.id, pictures: countPictures(updated, comment.body) },
          bodyFile: file,
        };
        return { content: [{ type: "text", text: JSON.stringify(reply, null, 2) }] };
      }
      case "add_issue_questions": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        const body = typeof args.body === "string" ? args.body : "";
        const questions = Array.isArray(args.questions) ? (args.questions as IssueQuestion[]) : [];
        if (!key) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "key is required" }) }], isError: true };
        }
        if (questions.length === 0) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "questions must be a non-empty array" }) }],
            isError: true,
          };
        }
        const issue = getIssue(key);
        if (!issue) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `Issue not found: ${key}` }) }], isError: true };
        }

        const actor = actorFromCaller(caller);
        // The body is a lead-in, so it goes through the same image embedding
        // as a comment; storage validates the questions themselves.
        const embedded = embedImages(issue, body);
        let updated: Issue;
        try {
          updated = addIssueQuestions(embedded.issue, embedded.markdown, questions, actor);
          saveIssue(updated);
        } catch (err) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : "Failed to add questions" }) }],
            isError: true,
          };
        }
        const comment = updated.comments[updated.comments.length - 1];
        const added = {
          comment: comment.id,
          questions: comment.questions?.length ?? 0,
          pictures: countPictures(updated, comment.body),
        };
        return { content: [{ type: "text", text: JSON.stringify({ key: updated.key, added }, null, 2) }] };
      }
      case "add_issue_attachment": {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        const singleUrl = typeof args.url === "string" ? args.url.trim() : "";
        const singleTitle = typeof args.title === "string" ? args.title.trim() : "";
        const rawList = Array.isArray(args.attachments) ? args.attachments : [];
        const wanted: { url: string; title: string }[] = [];
        if (singleUrl) {
          wanted.push({ url: singleUrl, title: singleTitle });
        } else {
          for (const entry of rawList) {
            const url = typeof (entry as { url?: unknown })?.url === "string" ? (entry as { url: string }).url.trim() : "";
            const title = typeof (entry as { title?: unknown })?.title === "string" ? (entry as { title: string }).title.trim() : "";
            wanted.push({ url, title });
          }
        }
        if (!key || wanted.length === 0 || wanted.some((a) => !a.url || !a.title)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: "key is required, and every attachment needs a non-empty url and title" }),
              },
            ],
            isError: true,
          };
        }
        const issue = getIssue(key);
        if (!issue) {
          return { content: [{ type: "text", text: JSON.stringify({ error: `Issue not found: ${key}` }) }], isError: true };
        }

        const actor = actorFromCaller(caller);
        // Copies local files into the issue-attachments root, because the
        // caller's path is usually one it does not own the lifetime of (a
        // chat attachment the PTY adapter deletes on the next message, a
        // screenshot in a temp dir). Throws for a missing file, which the
        // outer catch turns into an isError response.
        const stored = wanted.map((a) => ({ title: a.title, url: persistAttachmentFile(issue.key, a.url) }));
        const updated = addIssueAttachments(issue, stored, actor);
        saveIssue(updated);
        const ids = updated.attachments.slice(issue.attachments.length).map((a) => a.id);
        return {
          content: [{ type: "text", text: JSON.stringify({ key: updated.key, added: { attachments: ids.length, ids } }, null, 2) }],
        };
      }
      default:
        return { content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${name}` }) }], isError: true };
    }
  } catch (err) {
    return {
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
      isError: true,
    };
  }
}

export class CockpitMcpServer {
  private httpServer: Server | null = null;
  private port = 0;

  async start(host = "127.0.0.1", port = 0): Promise<void> {
    this.httpServer = createServer((req, res) => {
      (async () => {
        if (req.url !== "/mcp" || req.method !== "POST") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }

        const authHeader = req.headers.authorization ?? "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
        if (!isValidToken(token)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        // The CLI has read its config file to get here, and reads it only once.
        removeMcpConfigFile(token);

        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const mcpServer = new McpServer({ name: "cockpit-config", version: "1.0.0" }, { capabilities: { tools: {} } });

        // A job or session is shown only the tools scoped to it; the assistant
        // is shown everything else. handleToolCall enforces the same map, so a
        // model that names an unlisted tool still gets nothing.
        mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
          const caller: McpCaller = lookupCaller(token) ?? { kind: "assistant" };
          const issuesEnabled = getDefaults().issuesEnabled;
          return {
            tools: TOOL_DEFINITIONS.filter((t) => scopesFor(t.name).includes(caller.kind) && (issuesEnabled || !ISSUE_TOOLS.has(t.name))),
          };
        });
        mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
          const toolName = request.params.name;
          const toolArgs = (request.params.arguments as Record<string, unknown>) ?? {};
          return handleToolCall(toolName, toolArgs, token);
        });

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res);
      })().catch((err) => {
        console.error("[cockpit-mcp] request handler error:", err);
        if (!res.writableEnded) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "internal error" }));
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once("error", reject);
      this.httpServer!.listen(port, host, () => {
        const addr = this.httpServer!.address();
        if (addr && typeof addr === "object") this.port = addr.port;
        resolve();
      });
    });
  }

  getUrl(host = "127.0.0.1"): string {
    return `http://${host}:${this.port}`;
  }

  async stop(): Promise<void> {
    if (!this.httpServer) return;
    await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
    this.httpServer = null;
  }
}
