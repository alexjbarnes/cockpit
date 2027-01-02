import type { ContextSize } from "@/lib/models";
import type { PlanAnnotation, PlanReviewOutcome } from "@/lib/plan-review/types";
import type { ProgramStatusRecord } from "@/lib/program-status";

export interface SessionInfo {
  id: string;
  name: string;
  cwd: string;
  /** Where the CLI is working now, when it is not `cwd`: EnterWorktree moves a
   *  session into a git worktree, and the file tree, diffs and changes follow
   *  it. Live only, cleared when the CLI is back in `cwd`. */
  worktreeCwd?: string;
  createdAt: number;
  lastActiveAt: number;
  status: "idle" | "running";
  model?: string;
  contextSize?: ContextSize;
  runtime?: "pty" | "stream";
  pendingRequestCount?: number;
  /** Subagents the session launched that are still running. A session can be
   *  idle and accepting input while these work on. */
  agentCount?: number;
  /** Claude is blocked on a TUI dialog that raised no hook request (OSC 7501).
   *  A real hook request is still surfaced by pendingRequestCount, which wins. */
  blocked?: { kind?: "permission" | "question" | "auth"; msg?: string };
  /** The CLI process is up and ready to be attached to (the Claude TUI tab).
   *  Set when the spawn's ready promise resolves, cleared on exit and kill. */
  processAlive?: boolean;
  /** Cockpit stopped the idle CLI to free its memory. The transcript, tabs and
   *  scrollback remain; opening or sending to the session respawns it with
   *  --resume. Status stays "idle" so jobs and workflows keep their meaning. */
  sleeping?: boolean;
  /** What this session sends out when it finishes, asks, or waits for
   *  approval. Absent means silent, which is the default. */
  notifications?: SessionNotifications;
}

export interface SessionGroup {
  cwd: string;
  dirName: string;
  sessions: SessionInfo[];
  totalSessionCount: number;
}

export interface ToolUse {
  id: string;
  name: string;
  input: string;
  output: string;
  /** Images the tool returned, which the output line cannot carry: Read on a
   *  screenshot hands back a picture, not text. */
  images?: ImageAttachment[];
  filePath?: string;
  status: "running" | "done";
  children?: ToolUse[];
}

export interface ImageAttachment {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  data: string; // base64
  /** Where the page fetches it instead. The socket sends a large attachment as
   *  a link (attachment-links), and `data` is then "". */
  url?: string;
}

/** A picture file that a message names by its path, as the chat shows it. */
export interface ChatPicture {
  url: string;
  /** Its size in pixels, so the page can leave room for it before it loads. */
  width: number;
  height: number;
}

export interface DocumentAttachment {
  mediaType: "application/pdf";
  data: string; // base64
  name: string;
  /** As on ImageAttachment: a link sent in place of `data`. */
  url?: string;
}

export interface TextFileAttachment {
  name: string;
  content: string;
  language?: string;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; tokens?: number; durationMs?: number; redacted?: boolean }
  | { type: "tool_use"; toolUse: ToolUse };

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  toolUses: ToolUse[];
  blocks: ContentBlock[];
  timestamp: number;
  images?: ImageAttachment[];
  documents?: DocumentAttachment[];
  textFiles?: TextFileAttachment[];
  /** The picture files Claude's text names that are there to show, by the path
   *  as the text writes it (src/server/chat-pictures.ts). */
  pictures?: Record<string, ChatPicture>;
  model?: string;
  /** The thinking level this turn ran at, as the CLI recorded it
   *  (perTurnEffort on the entry). Absent on transcripts written by a CLI that
   *  did not record it. */
  effort?: ThinkingLevel;
  /** A user message sent while Claude was working that Claude has not read
   *  yet. Only ever on the local copy: the transcript's has no such flag. */
  awaitingRead?: boolean;
  /** Claude Code wrote this entry itself when a previous context ran out. It
   *  is a summary of the conversation, not a prompt, so it must not name the
   *  session. */
  isCompactSummary?: boolean;
}

export interface GlobalSearchResult {
  sessionId: string;
  sessionName: string;
  cwd: string;
  dirName: string;
  messageId: string;
  role: "user" | "assistant";
  timestamp: number;
  preview: string;
  matchStart: number;
  matchLength: number;
  fullContent: string;
}

export interface ContextUsage {
  used: number;
  total: number;
}

export interface BackgroundTask {
  taskId: string;
  toolUseId: string;
  status: "running" | "blocked" | "completed" | "failed" | "killed" | "stopped";
  title?: string;
  description: string;
  activity?: string;
  summary?: string;
  startedAt?: number;
  lastActivityAt?: number;
  /** What a blocked row is waiting on. Set while the child's own permission
   *  or question request is up, cleared when it resolves. */
  blockedKind?: "permission" | "question";
  /** Usage the CLI reported for a finished task. */
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
}

/** The subagent a pending request belongs to, when a child raised it. The
 *  description is always present on such a request (the runtime falls back to
 *  the agent type, then "Subagent"), so a card never shows a blank name. */
export interface RequestAgent {
  id: string;
  type?: string;
  description?: string;
}

export interface ModelInfo {
  value: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

export interface AccountInfo {
  email: string;
  organization: string;
  subscriptionType: string;
}

export interface CommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
}

export interface InitAgentInfo {
  name: string;
  description?: string;
}

export interface InitData {
  slashCommands: string[];
  skills: string[];
  agents: InitAgentInfo[];
  version: string;
  model: string;
  mcpServers: { name: string; status: string }[];
  models?: ModelInfo[];
  account?: AccountInfo;
  commands?: CommandInfo[];
}

export type PermissionMode = "allow" | "allow_always" | "allow_all" | "deny";

/** OS-level Bash isolation, orthogonal to permission mode. When enabled the CLI
 *  runs Bash (and its children) inside a sandbox and, in its default auto-allow
 *  mode, without a permission prompt — the OS boundary is the safety net. The
 *  rules every sandboxed session shares are SandboxRules, kept in the user's own
 *  Claude settings; this is the per-session switch plus the domains that session
 *  adds on top. */
export interface SandboxConfig {
  enabled: boolean;
  /** Domains this session may reach on top of the shared list. Only enforced
   *  where the host has the network backend (Linux/WSL2 need socat). */
  allowedDomains?: string[];
  /** A scheduled job's own storage folder, which its shell may read and write
   *  when the sandbox is on. The rest of cockpit's directory stays denied, and
   *  a narrower allow beats the wider deny. */
  jobStorageDir?: string;
}

/** The Bash sandbox rules cockpit edits in the user's own Claude settings
 *  (~/.claude/settings.json), which apply to every sandboxed Claude session.
 *  Lists are empty when unset; a flag left undefined takes the CLI's default. */
export interface SandboxRules {
  /** network.allowedDomains: hosts sandboxed commands may reach. */
  allowedDomains: string[];
  /** network.deniedDomains: always blocked, even when allowed elsewhere. */
  deniedDomains: string[];
  /** network.allowUnixSockets: socket paths sandboxed commands may connect to (macOS). */
  allowUnixSockets: string[];
  /** network.allowLocalBinding: lets sandboxed commands bind and reach local ports (macOS). */
  allowLocalBinding?: boolean;
  /** filesystem.allowWrite: paths writable beyond the working directory. */
  allowWrite: string[];
  /** filesystem.denyWrite: paths never writable. */
  denyWrite: string[];
  /** filesystem.denyRead: paths never readable. */
  denyRead: string[];
  /** filesystem.allowRead: paths readable again inside a denied one. */
  allowRead: string[];
  /** excludedCommands: commands that run outside the sandbox, after the usual permission check. */
  excludedCommands: string[];
  /** allowUnsandboxedCommands: whether a command may ask to run outside the sandbox (default true). */
  allowUnsandboxedCommands?: boolean;
}

/** Whether this host can run the CLI's Bash sandbox, computed server-side. */
export interface SandboxSupport {
  supported: boolean;
  /** Network isolation specifically (Linux/WSL2 need socat); macOS always true
   *  when supported. Filesystem isolation can work without it. */
  networkIsolation: boolean;
  platform: string;
  /** Short human reason when unsupported or degraded, e.g. "install bubblewrap". */
  reason?: string;
}

/** A session's standing permission posture, orthogonal to plan mode:
 *  - manual: every tool call raises a card (cockpit answers the hook).
 *  - auto: the CLI's own safety classifier decides, prompting only on risky
 *    calls. Anthropic models only — the classifier runs on the session's model,
 *    and a slow non-Anthropic one times out and blocks the call.
 *  - bypass: cockpit auto-approves everything (its standing yes). */
export type SessionPermissionMode = "manual" | "auto" | "bypass";

export interface PermissionSuggestion {
  type: string;
  rules?: { toolName: string; ruleContent?: string }[];
  behavior?: string;
  mode?: string;
  directories?: string[];
  destination?: string;
}

/** Canonical list; ThinkingLevel derives from it (same pattern as
 *  ISSUE_STATUSES). The transcript parser validates the CLI's recorded effort
 *  against it, so a level the CLI adds later is ignored rather than trusted. */
export const THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface UsageLimit {
  /** Percentage 0-100 */
  utilization: number;
  resets_at: string;
}

/** One entry of the oauth/usage `limits` array — the current shape of the
 *  Anthropic usage API. `weekly_scoped` entries carry the model the limit is
 *  scoped to (e.g. Fable) in scope.model.display_name. */
export interface ScopedUsageLimit {
  kind: string;
  group?: string;
  percent: number;
  severity?: string;
  resets_at: string;
  scope?: { model?: { display_name?: string | null } | null; surface?: string | null } | null;
  is_active?: boolean;
}

export interface UsageLimits {
  five_hour: UsageLimit | null;
  seven_day: UsageLimit | null;
  seven_day_sonnet: UsageLimit | null;
  seven_day_opus: UsageLimit | null;
  /** Preferred source when present: covers session, weekly-all, and
   *  model-scoped weekly limits the legacy fields no longer carry. */
  limits?: ScopedUsageLimit[] | null;
  extra_usage: {
    enabled: boolean;
    remaining_credits: number;
  } | null;
}

// Scheduled Jobs

/** Canonical list; SimpleScheduleFrequency derives from it (same pattern as
 *  ISSUE_STATUSES) so validators and tool schemas can't drift from the type. */
export const SIMPLE_SCHEDULE_FREQUENCIES = ["hourly", "daily", "weekly", "monthly"] as const;
export type SimpleScheduleFrequency = (typeof SIMPLE_SCHEDULE_FREQUENCIES)[number];

export interface SimpleSchedule {
  type: "simple";
  frequency: SimpleScheduleFrequency;
  time?: string;
  dayOfWeek?: number;
  dayOfMonth?: number;
}

export interface CronSchedule {
  type: "cron";
  expression: string;
}

/**
 * Fires when an issue transitions into `status` (including a brand-new issue
 * arriving in its initial status — see issue-storage.ts's saveIssue). There is
 * no cron form for this: it has no time-of-day, so cron-utils.ts's
 * scheduleToCron/getNextRunTime are typed to exclude it, and every other
 * schedule-shape consumer (the 60s tick, describeSchedule, missed-run catch-up)
 * has to account for it explicitly rather than falling through a case that
 * assumes every schedule is time-based.
 */
export interface IssueStatusSchedule {
  type: "onIssueStatus";
  // A built-in status, or a custom status of the named project. Validated at
  // save time against that project's allowed set (job-storage.ts).
  status: string;
  /** Project id; absent means any project. */
  project?: string;
}

/**
 * Fires once every listed job has completed successfully since this job last
 * started, or since it was last saved if it has never run. A failed run of one
 * of them holds this job back until that job next succeeds. Event-driven like
 * onIssueStatus, so it has no cron form either. Saving rejects a job that
 * waits on itself or on a job that (through others) waits on it.
 */
export interface AfterJobsSchedule {
  type: "afterJobs";
  /** Ids of the jobs this one waits on. */
  jobIds: string[];
}

export type JobSchedule = SimpleSchedule | CronSchedule | IssueStatusSchedule | AfterJobsSchedule;

export interface ScheduledJob {
  id: string;
  name: string;
  schedules: JobSchedule[];
  prompt: string;
  cwd: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  model?: string;
  contextSize?: ContextSize;
  thinkingLevel?: ThinkingLevel;
  allowedTools?: string[];
  mcpServers?: string[];
  mcpToolFilters?: Record<string, string[]>;
  bypassPermissions?: boolean;
  /** Runs the job's Bash in the sandbox, under the shared SandboxRules. Off by default. */
  sandbox?: boolean;
  /** Gives each run a git worktree of its own, made from the repository `cwd`
   *  is in, instead of working in `cwd` itself. Off by default. */
  worktree?: boolean;
  maxDurationMinutes?: number;
  /** Extra attempts after a `failure` run (not `timeout`/`stopped`). Defaults to 1. */
  maxRetries?: number;
  retentionDays?: number;
  skipIfMissed?: boolean;
  inboxOutput?: boolean;
  notifyProviders?: string[];
  runtime?: "stream" | "pty";
}

export type JobRunStatus = "running" | "success" | "failure" | "timeout" | "stopped";

export interface JobRunToolUse {
  name: string;
  input: string;
  output: string;
  timestamp: number;
  durationMs?: number;
  permitted?: boolean;
}

export interface JobRun {
  id: string;
  jobId: string;
  sessionId: string;
  status: JobRunStatus;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  error?: string;
  toolsUsed: JobRunToolUse[];
  messageCount: number;
  prompt: string;
  cwd: string;
  /** Deterministic configuration failure (e.g. model gone from the provider
   *  catalog): failed before the CLI spawned and is never retried. */
  configFailure?: boolean;
  /** The worktree the run had to itself, when its job gives each run one. */
  worktree?: JobRunWorktree;
}

/** A git worktree one run of a job worked in. */
export interface JobRunWorktree {
  path: string;
  branch: string;
  /** What the branch was started from, as the repository names it, and the
   *  commit that was. Empty until the worktree has been made. */
  base: string;
  commit: string;
  /** The job's folder, and the repository's main checkout. */
  folder: string;
  repo: string;
  /** What the run left that nothing else has, which is why it was kept. */
  left?: WorktreeLeft;
  /** When it was taken away. Absent while it is there. */
  removedAt?: number;
}

export interface WorktreeLeft {
  /** Files changed or added and not committed. */
  files: number;
  /** Commits no remote has. */
  commits: number;
  /** Why it is still there, when it could not be looked at or taken away. */
  problem?: string;
}

// Inbox
export type InboxPriority = "info" | "warning" | "error";

export interface InboxImage {
  id: string;
  mime: string;
}

export interface InboxMessage {
  id: string;
  jobId?: string;
  jobName?: string;
  runId?: string;
  /** Set instead of jobId/jobName when a plain session (not a job run, not
   *  the assistant) posted this via add_inbox_message. */
  sessionId?: string;
  sessionName?: string;
  /** A page this message is about, such as an issue waiting for the user. */
  url?: string;
  title: string;
  body: string;
  priority: InboxPriority;
  /** Pictures attached when the message was posted, served by cockpit. */
  images?: InboxImage[];
  createdAt: number;
  read: boolean;
}

// Notifications
export interface NotificationPayload {
  title: string;
  body: string;
  url?: string;
  priority: InboxPriority;
  source: string;
  providerIds?: string[];
  /** The inbox message this notification came from, when there is one. A web
   *  push carries it so the notification's own buttons can act on the message
   *  without the app being open. */
  messageId?: string;
  /** A permission request waiting on the user, when the notification is about
   *  one. A web push turns it into Approve and Deny buttons that answer the
   *  request directly, without the app being open. */
  approval?: { sessionId: string; requestId: string };
  /** Keep the notification on screen until it is dismissed, for the ones that
   *  are waiting on the user rather than reporting news. Chrome only; other
   *  browsers ignore it. */
  requireInteraction?: boolean;
}

/** What a session sends out, chosen in its settings: one provider, and which
 *  of the three moments are worth a message. Absent means the session is
 *  silent, which is the default. */
export interface SessionNotifications {
  /** A notification provider entry id (see NotificationSettings.providers). */
  providerId?: string;
  events?: {
    /** The turn ended and nothing is waiting on the user. */
    finished?: boolean;
    /** The model asked a question (AskUserQuestion). */
    question?: boolean;
    /** A tool call is waiting for approval, plan approvals included. */
    permission?: boolean;
  };
}

export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export interface NtfyConfig {
  serverUrl: string;
  topic: string;
  token?: string;
}

/** One browser's push subscription. The endpoint is the identity: the push
 *  service issues it, and re-subscribing the same browser returns the same
 *  one, which is what makes subscribing idempotent. */
export interface WebPushConfig {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** What to call this browser in the settings list, e.g. "Chrome on Pixel". */
  label?: string;
}

export interface NotificationProviderEntry {
  id: string;
  type: "telegram" | "ntfy" | "webpush";
  enabled: boolean;
  name: string;
  config: TelegramConfig | NtfyConfig | WebPushConfig;
  filter?: {
    priorities?: InboxPriority[];
    sources?: string[];
  };
}

export interface NotificationSettings {
  baseUrl?: string;
  providers: NotificationProviderEntry[];
}

// Issues and projects (native issue tracker, see docs/internal/issue-tracker-spec.md)

/** A project-defined status, additive to the built-in lifecycle. The name is
 *  its identity (unique per project, never a built-in name); color is a token
 *  key from STATUS_COLORS (see issue-display.ts), optional. The pipeline skills
 *  never move an issue into a custom status on their own, but a custom status
 *  can be an onIssueStatus job trigger. */
export interface CustomStatus {
  name: string;
  color?: string;
  /** Whether issues at this status count as active on the issues page's
   *  Active filter. Absent means active; a not-active status files with the
   *  backlog instead, so a column like Future does not read as started. */
  active?: boolean;
}

export interface Project {
  id: string;
  name: string;
  prefix: string; // "CK", "RO" — uppercase, unique, drives issue keys
  description?: string;
  repoPath?: string; // the repo this project's work happens in, so one set of pipeline jobs can serve every project
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
  nextNumber: number; // per-project counter, so keys are CK-1, CK-2
  // Per-project status config; both optional, absent = the full built-in
  // lifecycle in canonical order (i.e. today's behaviour, no migration needed).
  disabledStatuses?: string[]; // built-in statuses this project hides
  customStatuses?: CustomStatus[]; // additive columns, order = array order
  // Display order for this project's status sections, by name, covering both
  // built-ins and its custom statuses. A status it does not name keeps its
  // default position after the named ones, so a partial list is a prefix
  // rather than a filter. Applied by resolveProjectStatuses.
  statusOrder?: string[];
  /** The branch an issue's work starts from. Absent: the repo's default. */
  baseBranch?: string;
  /** The reusable workflow this project uses as its main one, when it is not
   *  using its own. Set only by the workflow module, which also syncs the
   *  workflow's statuses onto this project. The project's own workflow is kept
   *  while this is set. */
  reusableWorkflowId?: string;
  /** Reusable workflows an issue of this project can be given instead of the
   *  main one. Set only by the workflow module, as above. */
  extraReusableWorkflowIds?: string[];
}

/**
 * Canonical lifecycle order (docs/internal/issue-tracker-spec.md 2.1), not
 * alphabetical — Cancelled sits last since it's a terminal status reached
 * from anywhere, not a step in the normal flow. `IssueStatus` derives from
 * this array, not the other way around, so the type and "every valid value
 * at runtime" can never disagree. This is the single source of truth:
 * before this, the same values were three independent hand-written
 * copies (this file's old bare union, a private const in
 * cockpit-config-server.ts, and an exported one in issue-display.ts) that
 * had already drifted apart in spirit even before disagreeing in fact.
 * Anything needing every valid status — list grouping order, a status
 * `<select>`, validating a caller-supplied status — imports this array
 * rather than hand-writing its own.
 */
export const ISSUE_STATUSES = [
  "Backlog",
  "Needs Detail",
  "Refine Ready",
  "Refining",
  "Plan Review",
  "Implementation Ready",
  "Implementation",
  "Code Review",
  "Accepted",
  "Done",
  "Cancelled",
] as const;

export type IssueStatus = (typeof ISSUE_STATUSES)[number];

/**
 * Who did something to an issue — a comment's author, an activity entry's
 * actor. Deliberately lines up with `McpCaller` (src/server/mcp/run-context.ts:
 * assistant / job / session) plus a fourth "user" kind for a human acting
 * through the UI directly (no MCP token involved), since phase 2.3 attributes
 * every write to the token's caller and the UI has no token at all. Kept as
 * its own plain, serialisable POJO rather than reusing the McpCaller union
 * itself, which lives only in the in-memory token map and carries the full
 * RunContext (including fields like notifyProviders that have nothing to do
 * with "who did this").
 */
export type IssueActor =
  | { kind: "assistant" }
  | { kind: "job"; jobId: string; jobName: string; runId: string }
  | { kind: "session"; sessionId: string; sessionName: string }
  | { kind: "workflow"; workStatus: string; skill: string; runId: string; sessionId: string }
  | { kind: "user" };

/** One option in an agent's question, in the same shape a session's
 *  AskUserQuestion uses so the two render alike. */
export interface IssueQuestionOption {
  label: string;
  description?: string;
}

/** A question an agent posted in an issue comment for a person to answer in
 *  place. `question` is the key answers are stored under. */
export interface IssueQuestion {
  question: string;
  header?: string;
  options: IssueQuestionOption[];
  multiSelect?: boolean;
}

export interface IssueComment {
  id: string;
  body: string; // markdown
  author: IssueActor;
  createdAt: number;
  /** Present on a comment that asks questions rather than only saying
   *  something: rendered as a question card the reader answers in place. */
  questions?: IssueQuestion[];
  /** The person's answers, keyed by question text. Set once the card has
   *  been saved; its presence is what makes the card read only. */
  answers?: Record<string, string>;
  answeredAt?: number;
}

/** A file the ui-reviewer agent (or a human) attaches to an issue — a
 *  screenshot, most often. `url` is either a remote URL or a local/cockpit-
 *  served path. */
export interface IssueAttachment {
  id: string;
  title: string;
  url: string;
  createdAt: number;
  /** A picture shown inside a comment or the plan, where it was written as a
   *  markdown image. It is not listed again under Attachments. */
  inline?: boolean;
  /** SHA-256 of an inline picture's file, so the same picture written twice
   *  is stored once. */
  hash?: string;
}

/** The Issue field names an activity entry can carry a before/after diff for. */
export type IssueActivityField = "title" | "description" | "status" | "priority" | "labels" | "workflow";

/**
 * One append-only audit entry. `kind` covers the non-field events (creation,
 * comments, attachments) alongside "field_changed", which is the only kind
 * that populates `field`/`from`/`to`, and the two plan kinds, which say which
 * version of the issue's plan was written or reviewed. Never mutated or
 * removed once appended.
 */
export interface IssueActivity {
  id: string;
  createdAt: number;
  actor: IssueActor;
  kind:
    | "created"
    | "field_changed"
    | "commented"
    | "attachment_added"
    | "questions_asked"
    | "questions_answered"
    | "plan_written"
    | "plan_reviewed";
  field?: IssueActivityField;
  from?: unknown;
  to?: unknown;
  /** plan_written and plan_reviewed: which version of the issue's plan. */
  planVersion?: number;
  /** plan_reviewed: what the reviewer decided. */
  planOutcome?: "approved" | "changes_requested" | "dismissed";
}

export interface Issue {
  id: string; // uuid, stable
  key: string; // "CK-12", what humans and branches use
  projectId: string;
  title: string;
  description: string; // markdown: the requirement as a person wrote it. The plan is kept apart (issue-plan.ts)
  // A built-in IssueStatus, or one of the issue's project customStatuses. Typed
  // as string because custom statuses are runtime values validated per project;
  // IssueStatus stays the union the automation (skills, onIssueStatus) keys off.
  status: string;
  /** Which of its project's workflows the issue goes through. Absent: the main
   *  one. An id that is not there any more means none, so that removing a
   *  workflow never starts another's agents on its issues. */
  workflowId?: string;
  priority?: 0 | 1 | 2 | 3 | 4; // Linear's scale, so imports map cleanly
  /** Where the issue sits in its status after a manual drag, ascending. Only
   *  meaningful within one status — values across statuses are not comparable
   *  — and absent until something has been dragged into that status. A status
   *  change clears it, so an issue moved by the picker or by a pipeline skill
   *  lands at the end rather than at the top of its new status. */
  order?: number;
  labels?: string[];
  createdAt: number;
  updatedAt: number;
  comments: IssueComment[];
  attachments: IssueAttachment[];
  activity: IssueActivity[]; // append-only, who changed what
  /** Set when the issue's workflow cannot carry on by itself: a stage failed,
   *  stalled or was stopped. It holds the issue out of the queue until a
   *  person retries it or moves it. */
  attention?: IssueAttention;
  /** The issue's own checkout, once a stage that works in one has run. */
  workspace?: IssueWorkspace;
}

/** A git worktree of the project's repository that the stages of one issue work in. */
export interface IssueWorkspace {
  path: string;
  branch: string;
  /** What the branch was started from. */
  base: string;
  createdAt: number;
}

export interface IssueAttention {
  /** The status an agent was to work the issue in when it was held. */
  workStatus: string;
  runId?: string;
  reason: string;
  at: number;
  /** The hold is waiting for a person to answer questions posted on the
   *  issue. Saving the answers releases it and starts the stage again. */
  kind?: "answers";
}

// Workflows: what happens to a project's issues at each of its statuses.

export const WORKFLOW_PERMISSIONS = ["bypass", "allowlist", "ask"] as const;
/** How an agent gets permission for a tool: all of them, only those on its
 *  lists, or by asking the user through the session. */
export type WorkflowPermission = (typeof WORKFLOW_PERMISSIONS)[number];

/** An agent works on the issue while it is in this status, by running a skill
 *  from the project's repo, and ends by moving it to one of `next`. The status
 *  is also where the issue waits for an agent: there is no separate queue. */
export interface WorkflowAgentRule {
  kind: "agent";
  /** The skill's folder name under the repo's .claude/skills. */
  skill: string;
  /** The only statuses the agent may move the issue to. */
  next: string[];
  model?: string;
  contextSize?: string;
  thinkingLevel?: ThinkingLevel;
  runtime?: "stream" | "pty";
  permission?: WorkflowPermission;
  allowedTools?: string[];
  mcpServers?: string[];
  mcpToolFilters?: Record<string, string[]>;
  sandbox?: boolean;
  maxDurationMinutes?: number;
  /** Extra attempts after a run that failed. */
  maxRetries?: number;
  /** Issues worked in this status at once. */
  maxParallel?: number;
  /** Where the run works: the project's checkout, or a worktree of its own per issue. */
  workspace?: "repo" | "worktree";
  /** When an issue comes back to this status, carry on in the session that
   *  worked on it last time, which still knows what it found. */
  continueSession?: boolean;
  /** Who is told when an issue is held here. */
  notifyProviders?: string[];
}

/** One thing a person can decide at a status that waits for them. */
export interface WorkflowChoice {
  /** The status the issue is moved to. */
  status: string;
  /** What the button says. */
  label: string;
  /** On a plan review: which choice an approval is, and which a send-back. */
  role?: "approve" | "sendBack";
}

/** The issue waits here for a person. */
export interface WorkflowHumanRule {
  kind: "human";
  /** Show the issue's plan for review; approving or sending it back is the move. */
  review?: "plan";
  next: WorkflowChoice[];
  /** Who is told the issue is waiting. */
  notifyProviders?: string[];
}

export type WorkflowStatusRule = WorkflowAgentRule | WorkflowHumanRule;

/** One of a project's own workflows: what happens to an issue at each of the
 *  project's statuses. A project has a main one, which its issues go through,
 *  and any number beside it that an issue can be given instead. */
export interface Workflow {
  projectId: string;
  /** What an issue names it by. The main one has none. */
  id?: string;
  /** What it is called where one is chosen. Always set beside the main one. */
  name?: string;
  /** Off: no new runs start for it. Runs already going finish. */
  enabled: boolean;
  /** Issues worked at once in this workflow. */
  maxParallel: number;
  /** By status name. A status that is not here is one where nothing happens. */
  statuses: Record<string, WorkflowStatusRule>;
  createdAt: number;
  updatedAt: number;
}

/** A workflow defined outside any project and selected by projects. It has its
 *  own identity, so one definition can drive several projects; its limits count
 *  per project, as a project workflow's do. */
export interface ReusableWorkflow {
  kind: "reusable";
  id: string;
  name: string;
  /** Off: no project using it starts a run. Runs already going finish. */
  enabled: boolean;
  /** Issues worked at once in each project using it. */
  maxParallel: number;
  statuses: Record<string, WorkflowStatusRule>;
  createdAt: number;
  updatedAt: number;
}

export type WorkflowRunStatus = "running" | "success" | "failure" | "timeout" | "stopped";

/** One run of an agent on an issue. */
export interface WorkflowRun {
  id: string;
  /** The status the agent worked the issue in. With `skill`, what the run was of. */
  workStatus: string;
  skill: string;
  issueKey: string;
  projectId: string;
  sessionId: string;
  status: WorkflowRunStatus;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  error?: string;
  /** The status the issue was in when the run claimed it, and where the run left it. */
  from: string;
  to?: string;
  model?: string;
  toolsUsed: JobRunToolUse[];
  messageCount: number;
  cwd: string;
  /** How many times Cockpit restarted and carried this same run on. Two in a
   *  row means the run is not brought back a third time. */
  restartCount?: number;
  /** The run stopped because it posted questions on the issue. That is a
   *  hand-off, not a failure: when the answers release the stage, a rule with
   *  continueSession carries on in this same session. */
  stoppedForAnswers?: boolean;
}

/** How a message sent while Claude is working is delivered. */
export interface SendOptions {
  /** Hold it in cockpit's queue until the turn ends, instead of handing it to Claude mid-turn. */
  afterTurn?: boolean;
  /** The user sent this from a page, so it opens a real user turn: finished
   *  task rows from the previous turn clear. Engine nudges and queue flushes
   *  leave it unset. */
  userTurn?: boolean;
}

// Client -> Server messages
export type ClientMessage =
  | { type: "session:connect"; sessionId: string; cwd?: string; lastMessageId?: string | null; historyView?: boolean }
  | {
      type: "message:send";
      sessionId: string;
      text: string;
      images?: ImageAttachment[];
      documents?: DocumentAttachment[];
      cwd?: string;
      historyView?: boolean;
      afterTurn?: boolean;
    }
  | { type: "session:interrupt"; sessionId: string }
  | {
      type: "permission:response";
      sessionId: string;
      requestId: string;
      allowed: boolean;
      permissionMode?: PermissionMode;
      suggestionIndex?: number;
      /** What the model is told when the answer is no. Plan review sends its
       *  feedback here, so it arrives as the answer to the plan itself. */
      denyMessage?: string;
      /** ExitPlanMode only: the plan as the user approved it, when they edited
       *  it or added notes. Replaces the text the model proposed. */
      planText?: string;
      /** ExitPlanMode only: what the answer means for the plan, and the
       *  markup behind it, kept with the plan's version. An approval that
       *  clears the context is sent as a no, so the outcome is stated. */
      plan?: { outcome?: PlanReviewOutcome; annotations?: PlanAnnotation[] };
    }
  | { type: "permission:set_bypass"; sessionId: string; enabled: boolean }
  | { type: "permission:set_mode"; sessionId: string; mode: SessionPermissionMode }
  | { type: "session:set_sandbox"; sessionId: string; config: SandboxConfig }
  | { type: "session:set_plan_mode"; sessionId: string; enabled: boolean }
  | { type: "session:set_thinking"; sessionId: string; level: ThinkingLevel }
  | { type: "session:set_model"; sessionId: string; model: string; contextSize?: ContextSize }
  | { type: "session:set_model_slot"; sessionId: string; slot: "main" | "subagent" | "fast"; modelId: string }
  | { type: "session:restart"; sessionId: string }
  | { type: "session:set_runtime"; sessionId: string; runtime: "pty" | "stream" }
  | { type: "session:set_notifications"; sessionId: string; notifications: SessionNotifications | null }
  /** What this client is looking at, so a notification can skip the session
   *  the user is already watching. Null when it has navigated away from every
   *  session; `visible` is the document's own visibility. */
  | { type: "session:set_viewing"; sessionId: string | null; visible: boolean }
  | { type: "session:set_peeking"; sessionId: string; peeking: boolean }
  | { type: "session:subscribe"; sessionIds: string[] }
  | { type: "question:response"; sessionId: string; requestId: string; answers: Record<string, string> }
  | { type: "message:cancel_queued"; sessionId: string }
  | { type: "message:pause_queue"; sessionId: string }
  | { type: "message:resume_queue"; sessionId: string }
  | { type: "message:delete_queued"; sessionId: string; messageId: string }
  | { type: "message:edit_queued"; sessionId: string; messageId: string }
  | { type: "history:request_more"; sessionId: string; beforeMessageId: string }
  | { type: "watch:dirs"; cwd: string; dirs: string[] }
  | { type: "ping" };

// Server -> Client messages
export type ServerMessage =
  | { type: "session:connected"; sessionId: string }
  | { type: "assistant:text"; sessionId: string; text: string }
  | { type: "assistant:thinking"; sessionId: string; text: string; tokens?: number; durationMs?: number; redacted?: boolean }
  | { type: "assistant:tool_use"; sessionId: string; name: string; input: string; toolId: string; isMainThread?: boolean }
  | { type: "assistant:tool_result"; sessionId: string; toolId: string; output: string; filePath?: string }
  | { type: "assistant:message_done"; sessionId: string; message: ChatMessage }
  | { type: "assistant:tool_children"; sessionId: string; messageId: string; toolId: string; children: ToolUse[] }
  | { type: "session:status"; sessionId: string; status: "idle" | "running" }
  | { type: "session:pending"; sessionId: string; count: number }
  | { type: "session:agents"; sessionId: string; count: number }
  | { type: "session:program_status"; sessionId: string; root: ProgramStatusRecord | null; children: ProgramStatusRecord[] }
  | { type: "session:fs_changed"; cwd: string }
  | { type: "session:error"; sessionId: string; error: string }
  | {
      type: "permission:request";
      sessionId: string;
      requestId: string;
      toolName: string;
      input: string;
      suggestions?: PermissionSuggestion[];
      planFilePath?: string;
      planContent?: string;
      /** Which stored version of the session's plan this request is about. */
      planVersion?: number;
      configProposal?: { toolName: string; domain: string; action: string; displayName?: string; idNames?: Record<string, string> };
      /** Set when a subagent raised the request, so the card names it. */
      agent?: RequestAgent;
    }
  | { type: "question:request"; sessionId: string; requestId: string; questions: string; agent?: RequestAgent }
  /** A pending request is gone — answered here, answered from a push, or
   *  dropped when the turn ended. Anything still showing its card or banner
   *  clears it. */
  | { type: "request:resolved"; sessionId: string; requestId: string }
  /** A session needs the user while they are looking somewhere else. Sent to
   *  every connected socket; each client decides whether it is the session on
   *  screen and whether it wants the banner. */
  | {
      type: "session:attention";
      sessionId: string;
      name: string;
      cwd: string;
      kind: "finished" | "question" | "permission";
      requestId?: string;
      toolName?: string;
      input?: string;
      /** A finished turn's last message, so the banner can be read without
       *  opening the session. */
      summary?: string;
      /** Set when a subagent raised the request, so the banner names it. */
      agent?: RequestAgent;
      /** Set for a workflow's run: the issue it is working on, which is where
       *  the banner leads instead of the session. */
      issueKey?: string;
    }
  | { type: "session:clear"; sessionId: string }
  | { type: "session:system"; sessionId: string; text: string }
  | { type: "session:info_updated"; sessionId: string; info: SessionInfo }
  | { type: "session:usage"; sessionId: string; usage: ContextUsage }
  | { type: "assistant:tool_progress"; sessionId: string; toolId: string; content: string }
  | { type: "session:rate_limit"; sessionId: string; status: string; retryAfterMs?: number }
  | { type: "session:suggestions"; sessionId: string; suggestions: string[] }
  /** `clearBlocked` is set only by the request's resolution, so an ordinary
   *  activity update cannot take a blocked row off blocked. */
  | { type: "session:task_update"; sessionId: string; task: BackgroundTask; clearBlocked?: boolean }
  | { type: "session:task_sync"; sessionId: string; tasks: BackgroundTask[]; clearFinished?: boolean }
  | { type: "session:init"; sessionId: string; data: InitData }
  | {
      type: "history";
      sessionId: string;
      messages: ChatMessage[];
      delta?: boolean;
      status?: "idle" | "running";
      hasMore?: boolean;
      promptHistory?: string[];
      /** Like promptHistory, but also carrying prompts from other sessions,
       *  for the composer's suggestion. Recall stays on promptHistory. */
      suggestionHistory?: string[];
      /** How long the running turn has gone since its user message was
       *  delivered, measured on the server. Elapsed rather than a timestamp, so
       *  no difference between the server's clock and the device's can skew it. */
      turnElapsedMs?: number;
    }
  | { type: "history:more"; sessionId: string; messages: ChatMessage[]; hasMore: boolean }
  | { type: "session:transcript"; sessionId: string; messages: ChatMessage[] }
  | {
      type: "session:streaming_snapshot";
      sessionId: string;
      messageId: string;
      content: string;
      toolUses: ToolUse[];
      blocks: ContentBlock[];
    }
  | {
      type: "session:queued";
      sessionId: string;
      count: number;
      cancelledText?: string;
      sentText?: string;
      /** sentText went into the CLI's own queue mid-turn: Claude reads it at
       *  its next tool result, or as the next turn. */
      midTurn?: boolean;
      messages?: Array<{ id: string; text: string }>;
      paused?: boolean;
      editText?: string;
    }
  | { type: "message:ack"; sessionId: string }
  | { type: "pong" };

export interface ModelSlots {
  main?: string;
  mainContext?: ContextSize;
  subagent?: string;
  fast?: string;
}

export interface ProviderModel {
  modelId: string;
  displayName: string;
  effortLevels: ThinkingLevel[];
  contextSizes: ContextSize[];
  defaultEffort?: ThinkingLevel;
  /** Raw context window for catalog-synced models. The 200k/1m ContextSize
   *  enum stays Anthropic-only (it drives CLAUDE_CODE_DISABLE_1M_CONTEXT). */
  contextLength?: number;
  /** USD per million tokens, derived from the provider catalog at sync time. */
  /** USD per 1M tokens. cacheReadPerM is what the upstream charges for prompt
   *  tokens it served from its own cache; absent means it charges the input
   *  rate for them, as the spend estimate assumes. */
  pricing?: { inPerM: number; outPerM: number; cacheReadPerM?: number };
  free?: boolean;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  supportsImageInput?: boolean;
  /** ISO date after which the provider withdraws the model, when declared. */
  expirationDate?: string;
  /** The wire this model is served on, for a provider whose catalog straddles
   *  both: "anthropic" is relayed verbatim by the proxy, "openai" (and absent)
   *  goes through the translation. CommandCode is the case — its Claude models
   *  answer only /messages, everything else only /chat/completions. */
  wire?: "anthropic" | "openai";
}

export interface Provider {
  id: string;
  name: string;
  envVars: Record<string, string>;
  models: ProviderModel[];
  isBuiltin?: boolean;
  /** Curated opt-in set for catalog-backed providers: only these model ids
   *  appear in pickers. Absent means nothing enabled yet. */
  enabledModels?: string[];
  /** Per-model curated context choices (modelId → sizes). A curated model
   *  gets the session-menu 200K/1M picker exactly like Anthropic models; the
   *  session's pick then drives the gauge and the CLI's window env. Stored
   *  apart from the synced model list so catalog re-syncs can't wipe it. */
  contextSizeOverrides?: Record<string, ContextSize[]>;
  /** Last successful catalog sync, for catalog-backed providers. */
  syncedAt?: number;
}

/** One row of Claude Code's OpenTelemetry as cockpit stores it: a metric
 *  point, a log event, a span, or an event on a span. */
export type TelemetrySignal = "metric" | "log" | "span" | "span_event";

export interface TelemetryQuery {
  /** Cockpit session id. */
  session?: string;
  /** The CLI's own session id, which /clear changes. */
  cliSession?: string;
  signal?: TelemetrySignal;
  name?: string;
  /** Record time window, ms since the epoch, inclusive. */
  since?: number;
  until?: number;
  /** "time" orders by the record's own time; "ingest" by arrival, which is
   *  what a live view tails with `after`. */
  order?: "time" | "ingest";
  /** Ingest order only: records stored after this id. */
  after?: number;
  /** Time order only: the nextCursor of the previous page. */
  cursor?: string;
  limit?: number;
  /** Large strings are stored apart from their record. "refs" leaves a
   *  `{ $content, len }` marker in their place; "inline" puts them back. */
  content?: "refs" | "inline";
}

export interface TelemetryRecord {
  id: number;
  receivedMs: number;
  timeMs: number;
  endMs: number | null;
  sessionId: string;
  cliSessionId: string | null;
  signal: TelemetrySignal;
  name: string;
  /** A metric point's value, or a span's duration in ms. */
  value: number | null;
  traceId: string | null;
  spanId: string | null;
  parentSpanId: string | null;
  promptId: string | null;
  sourceId: number;
  attrs: Record<string, unknown>;
  detail: Record<string, unknown> | null;
}

export interface TelemetrySource {
  sessionId: string;
  spawnId: string;
  resource: Record<string, unknown>;
  scope: Record<string, unknown>;
}

export interface TelemetryPage {
  records: TelemetryRecord[];
  sources: Record<string, TelemetrySource>;
  /** Pass back as `cursor` (time order) or `after` (ingest order); null when
   *  this page reached the end. */
  nextCursor: string | null;
}

export interface TelemetryStoreStats {
  records: number;
  bySignal: Record<string, number>;
  /** Only when the stats are for one session. */
  byName?: Record<string, number>;
  sources: number;
  contentRows: number;
  oldestMs: number | null;
  newestMs: number | null;
  dbBytes: number;
  walBytes: number;
}

export interface TelemetryStats {
  /** Whether this Node can store telemetry at all, and why not. */
  available: boolean;
  reason?: string;
  enabled: boolean;
  spawns: { applied: number; skipped: number; off: number };
  /** The most recent session that left telemetry alone, and why. */
  lastSkip?: { sessionId: string; source: string; key: string; at: number };
  dropped: { disabled: number; unknownToken: number; unsupportedType: number; oversize: number; queueFull: number; unavailable: number };
  ingest: { batches: number; records: number; skipped: number; failed: number; pendingBytes: number; lastError?: string };
  store: TelemetryStoreStats | null;
}

/** What a page needs to know about telemetry before it reads any of it. */
export interface TelemetrySummary {
  /** Whether this Node can store telemetry at all, and why not. */
  available: boolean;
  reason?: string;
  enabled: boolean;
  /** Whether anything is stored, on or off. */
  hasRecords: boolean;
}

/** The Insights page's tabs, and the two views a session or turn adds. */
export type InsightsView = "overview" | "spend" | "speed" | "tools" | "health" | "activity" | "turns" | "turn" | "context";
export type InsightsRangeKey = "24h" | "7d" | "30d";

export interface InsightsQuery {
  view: InsightsView;
  range: InsightsRangeKey;
  /** Inclusive start and exclusive end, ms since the epoch, on bucket
   *  boundaries in the viewer's timezone. */
  since: number;
  until: number;
  bucketMs: number;
  /** Minutes the viewer's clock is ahead of UTC. */
  tzOffsetMin: number;
  session?: string;
  /** Trace id of one turn, for the turn view. */
  turn?: string;
}

/** Spend, priced by the provider that served it. */
export interface InsightsMoney {
  usd: number;
  /** The part of usd that is Claude Code's own figure at API prices
   *  (Anthropic's models, which a subscription does not bill per request). */
  apiEquivalentUsd: number;
  /** Requests on models with no known price: their tokens count, their cost
   *  is not in usd. */
  unpricedRequests: number;
}

export interface InsightsTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One line or stack of a chart, a value per bucket (null where there is none). */
export interface InsightsSeries {
  key: string;
  label: string;
  values: Array<number | null>;
}

export interface InsightsSessionLabel {
  id: string;
  name: string;
  cwd?: string;
  project?: { key: string; label: string };
  job?: { id: string; name: string };
  models: string[];
  providers: string[];
  firstMs?: number;
  lastMs?: number;
}

export interface InsightsSpendRow {
  key: string;
  label: string;
  spend: InsightsMoney;
  tokens: number;
  requests: number;
}

export interface InsightsDurations {
  count: number;
  p50: number | null;
  p90: number | null;
}

interface InsightsBase {
  query: InsightsQuery;
  /** Start of each bucket in the range. */
  buckets: number[];
  /** Every session the payload names, by id. */
  sessions: Record<string, InsightsSessionLabel>;
}

export interface InsightsOverview extends InsightsBase {
  view: "overview";
  totals: {
    spend: InsightsMoney;
    requests: number;
    tokens: InsightsTokens;
    /** Cache reads over everything sent: null with nothing sent. */
    cacheHitRate: number | null;
    turns: number;
    medianTurnMs: number | null;
    toolCalls: number;
    toolFailures: number;
    /** Time permission prompts waited on the user, from cockpit's own records. */
    waitingMs: number;
    waits: number;
    apiErrors: number;
    retries: number;
    linesAdded: number;
    linesRemoved: number;
    prompts: number;
  };
  spendByModel: InsightsSeries[];
  topSessions: Array<{ sessionId: string; spend: InsightsMoney; tokens: number; turns: number }>;
}

export interface InsightsSpend extends InsightsBase {
  view: "spend";
  byModel: InsightsSeries[];
  byProvider: InsightsSeries[];
  tokens: InsightsSeries[];
  cacheHitRate: Array<number | null>;
  purposes: InsightsSpendRow[];
  efforts: InsightsSpendRow[];
  rankedSessions: Array<InsightsSpendRow & { sessionId: string; turns: number }>;
  rankedProjects: Array<InsightsSpendRow & { sessions: number }>;
  rankedJobs: Array<InsightsSpendRow & { sessions: number }>;
  topTurns: Array<{
    sessionId: string;
    traceId: string | null;
    timeMs: number;
    prompt: string | null;
    spend: InsightsMoney;
    tokens: number;
  }>;
  /** Models with no price, whose requests are left out of spend. */
  unpricedModels: string[];
}

export interface InsightsSpeed extends InsightsBase {
  view: "speed";
  models: Array<{
    model: string;
    providers: string[];
    requests: number;
    errors: number;
    ttft: InsightsDurations;
    response: InsightsDurations;
    /** Output tokens per second after the first token. */
    outputTps: number | null;
  }>;
  /** Median time to first token per bucket, a line per model. */
  ttftTrend: InsightsSeries[];
  turnDurations: Array<{ fromMs: number; toMs: number | null; count: number }>;
  turnTime: { turns: number; modelMs: number; toolsMs: number; waitingMs: number; otherMs: number };
}

export interface InsightsTools extends InsightsBase {
  view: "tools";
  tools: Array<{ name: string; calls: number; failures: number; p50Ms: number | null; p90Ms: number | null; totalMs: number }>;
  programs: Array<{ name: string; calls: number; failures: number; p90Ms: number | null; totalMs: number }>;
  slowestCommands: Array<{ command: string; durationMs: number; timeMs: number; sessionId: string; success: boolean | null }>;
  mcpServers: Array<{ server: string; calls: number; failures: number; totalMs: number; tools: Array<{ name: string; calls: number }> }>;
  files: Array<{ path: string; touches: number; edits: number }>;
  waiting: {
    byTool: Array<{ tool: string; waits: number; totalMs: number; p50Ms: number | null }>;
    answeredBy: Record<string, number>;
    allowed: number;
    denied: number;
    totalMs: number;
    /** Calls the user's permission rules allowed without asking. */
    rulesApproved: number;
  };
}

export interface InsightsHealth extends InsightsBase {
  view: "health";
  apiErrors: Array<{ model: string; status: string; count: number; lastMessage: string | null; lastMs: number }>;
  errorsByBucket: InsightsSeries[];
  retries: Array<{ model: string; retries: number; requests: number }>;
  toolFailures: Array<{
    tool: string;
    failures: number;
    calls: number;
    recent: Array<{ detail: string | null; timeMs: number; sessionId: string }>;
  }>;
  mcpServers: Array<{
    server: string;
    attempts: number;
    failures: number;
    p50Ms: number | null;
    maxMs: number | null;
    lastStatus: string | null;
  }>;
  hooks: Array<{
    event: string;
    runs: number;
    totalMs: number;
    p90Ms: number | null;
    maxMs: number | null;
    blocking: number;
    errors: number;
  }>;
}

export interface InsightsActivity extends InsightsBase {
  view: "activity";
  lines: InsightsSeries[];
  linesTotal: { added: number; removed: number };
  editsByLanguage: Array<{ language: string; accepted: number; rejected: number }>;
  commits: number;
  pullRequests: number;
  prompts: InsightsSeries[];
  /** Prompts by weekday (0 Monday … 6 Sunday) and hour, in the viewer's time. */
  heatmap: number[][];
}

export interface InsightsTurnSummary {
  traceId: string;
  startMs: number;
  durationMs: number;
  prompt: string | null;
  spend: InsightsMoney;
  tokens: number;
  requests: number;
  toolCalls: number;
  errors: number;
  modelMs: number;
  toolsMs: number;
  waitingMs: number;
  otherMs: number;
}

export interface InsightsTurns extends InsightsBase {
  view: "turns";
  turns: InsightsTurnSummary[];
}

export interface InsightsTimelineRow {
  id: string;
  parentId: string | null;
  kind: "request" | "tool" | "hook";
  label: string;
  detail: string | null;
  startMs: number;
  endMs: number;
  success: boolean | null;
  /** A tool's wait on the user and its run, inside the row's span. */
  segments: Array<{ kind: "waiting" | "running"; startMs: number; endMs: number }>;
  tokens?: InsightsTokens;
  ttftMs?: number | null;
  attempt?: number | null;
  spend?: InsightsMoney;
}

export interface InsightsTurn extends InsightsBase {
  view: "turn";
  turn: (InsightsTurnSummary & { rows: InsightsTimelineRow[] }) | null;
}

export interface InsightsContext extends InsightsBase {
  view: "context";
  points: Array<{ timeMs: number; tokens: number; model: string; compaction: boolean }>;
}

export type InsightsPayload =
  | InsightsOverview
  | InsightsSpend
  | InsightsSpeed
  | InsightsTools
  | InsightsHealth
  | InsightsActivity
  | InsightsTurns
  | InsightsTurn
  | InsightsContext;
