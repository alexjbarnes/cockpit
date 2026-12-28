import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import { capBackgroundTasks, isTerminalTaskStatus, reconcileBackgroundTasks } from "@/lib/agent-tasks";
import { classifyCliCommand } from "@/lib/cli-commands";
import { describeJobTargets } from "@/lib/job-target-label";
import {
  allowedEffortLevels,
  type ContextSize,
  cliModelWithContext,
  coerceEffort,
  contextSizeToWindow,
  DEFAULT_CONTEXT_SIZE,
  modelOneMRequiresCredits,
  recommendedEffort,
  resolveModel,
} from "@/lib/models";
import type { ProgramStatusSnapshot } from "@/lib/program-status";
import { mergePromptHistory, promptHistorySessionIds } from "@/lib/prompt-history";
import { widensSandbox } from "@/lib/sandbox-requests";
import { isUserSetName, promptName, sessionName } from "@/lib/session-name";
import { getAssistantSettings, updateAssistantSettings } from "@/server/assistant-settings";
import { supportedPermissionModes } from "@/server/claude-bin";
import { getCockpitDir } from "@/server/paths";
import { ensureCatalogFresh, OPENROUTER_PROVIDER_ID } from "@/server/provider-catalog";
import {
  getProvider,
  isBuiltinCatalogProvider,
  modelRunsOnAnthropic,
  openRouterModelEnv,
  resolveProviderModel,
  toolSearchEnv,
} from "@/server/providers";
import { sandboxSupport } from "@/server/sandbox";
import type {
  BackgroundTask,
  ChatMessage,
  ContentBlock,
  ContextUsage,
  DocumentAttachment,
  ImageAttachment,
  InitData,
  ModelSlots,
  RequestAgent,
  SandboxConfig,
  SendOptions,
  SessionInfo,
  SessionNotifications,
  SessionPermissionMode,
  ThinkingLevel,
  ToolUse,
} from "@/types";
import { debugLog, isDebugEnabled, logDiag, logRawLine } from "./debug-logger";
import { getDefaults } from "./defaults";
import { ONE_M_CREDITS_REQUIRED, type ParsedEvent, REQUEST_SETTLED, TURN_CONTINUES } from "./event-parser";
import { getHarnessAdapter } from "./harness/registry";
import { type HarnessProcess, type HarnessProcessCallbacks, type HarnessSpawnConfig, StartCancelledError } from "./harness/types";
import type { PermissionAnswerer } from "./hook-router";
import { getJob, getJobSessionIds } from "./job-storage";
import { COCKPIT_AGENT_SYSTEM_PROMPT } from "./mcp/cockpit-agent-prompt";
import { removeMcpConfigFile, writeMcpConfigFile } from "./mcp/config-file";
import {
  clearToken,
  type RunContext,
  registerAuthToken,
  registerRunContext,
  registerSessionContext,
  registerWorkflowRunContext,
  registerWorkingDir,
  type WorkflowRunContext,
} from "./mcp/run-context";
import { getNotificationSettings } from "./notification-settings";
import { planFromRequest, rememberSessionPlan } from "./plans";
import { UntrustedWorkspaceError } from "./pty-session";
import { getRunSessionIds } from "./run-sessions";
import { emitSessionQuestionAnswered, emitSessionRequestResolved } from "./session-attention";
import { notifySessionEvent, type SessionNotifyContext } from "./session-notify";
import { findChainForCliSession, getSessionPrefs, type SessionRuntime, setSessionPrefs } from "./session-prefs";
import { isSessionViewed } from "./session-viewers";
import { getCockpitMcp } from "./singleton";
import { createStreamState, processEvents, type StreamState } from "./stream-processor";
import {
  CONTINUATION_PROMPT,
  findSessionCwd,
  invalidateGlobalPromptHistory,
  loadGlobalPromptHistory,
  loadMoreMessages,
  loadPromptHistory,
  loadTranscript,
  readSessionAiTitle,
  readTranscriptCwd,
  sumTranscriptUsage,
  type TaskNotification,
  transcriptExists,
  turnState,
} from "./transcript";

export type { SessionRuntime };

/**
 * Runtime for sessions that don't pick one.
 *
 * PTY is the supported path. Stream runs the CLI under `-p`, which the headless
 * docs say will default to `--bare` in a future release, and bare mode skips
 * OAuth and keychain reads, so it would stop authenticating against a
 * subscription. Stream stays selectable but is no longer the default.
 */
const DEFAULT_RUNTIME: SessionRuntime = "pty";

/** How long a message queued behind a /compact waits for the compaction to show
 *  in the transcript before it is sent regardless. */
const COMPACT_FLUSH_TIMEOUT_MS = 5000;

/** The task notifications whose `at` is remembered, matching the cap on the
 *  other task collections. */
const TASK_NOTIFICATION_CAP = 256;

/** A row a task_sync must never erase or regress: a settled outcome, or one
 *  waiting on the user. */
function survivesTaskSync(status: BackgroundTask["status"]): boolean {
  return isTerminalTaskStatus(status) || status === "blocked";
}

const smLog = (sessionId: string, msg: string) => {
  if (!isDebugEnabled()) return;
  const ts = new Date().toISOString().slice(11, 23);
  const short = sessionId.slice(0, 8);
  console.log(`[session:${short}] ${ts} ${msg}`);
};

export interface SessionEvents {
  event: [sessionId: string, event: ParsedEvent];
  status: [sessionId: string, status: "idle" | "running"];
  error: [sessionId: string, error: string];
  pending: [sessionId: string, count: number];
  program_status: [sessionId: string, snapshot: ProgramStatusSnapshot];
}

function emptyProgramStatus(): ProgramStatusSnapshot {
  return { root: null, children: [] };
}

export interface PendingRequest {
  type: "permission" | "question";
  requestId: string;
  toolName: string;
  toolInput: string;
  rawToolInput?: Record<string, unknown>;
  permissionSuggestions?: Record<string, unknown>[];
  planFilePath?: string;
  planContent?: string;
  /** The stored version of the session's plan this request is about. */
  planVersion?: number;
  configProposal?: { toolName: string; domain: string; action: string; displayName?: string; idNames?: Record<string, string> };
  /** The subagent that raised this request, when a child did. */
  agent?: RequestAgent;
  /** What the child's row is blocked on while this request waits. */
  blockedKind?: "permission" | "question";
}

/** The subagent a stored permission action belongs to. */
function requestAgentOf(action: { agentId?: string; agentType?: string; agentDescription?: string }): RequestAgent | undefined {
  if (!action.agentId) return undefined;
  return {
    id: action.agentId,
    ...(action.agentType ? { type: action.agentType } : {}),
    ...(action.agentDescription ? { description: action.agentDescription } : {}),
  };
}

export interface StreamingSnapshot {
  messageId: string;
  content: string;
  toolUses: ToolUse[];
  blocks: ContentBlock[];
}

interface QueuedMessage {
  id: string;
  text: string;
  images?: ImageAttachment[];
  documents?: DocumentAttachment[];
  /** Held for the turn's end by choice, so a later mid-turn send need not wait behind it. */
  afterTurn?: boolean;
}

interface Session {
  info: SessionInfo;
  harnessProcess: HarnessProcess | null;
  emitter: EventEmitter;
  cliSessionId: string;
  previousCliSessionIds: string[];
  permissionMode: SessionPermissionMode;
  sandbox: SandboxConfig;
  /** When the latest user message was delivered to the CLI, on this machine's
   *  clock. What a page arriving mid-turn times the turn from: it has no bubble
   *  of its own, and the message may be outside the history it is sent. Not
   *  cleared at turn end, so a turn the CLI resumes on its own still counts
   *  from the user's message, as the live counter does. */
  turnStartedAt?: number;
  /** In-memory activity clock for the idle hibernation sweep. Separate from
   *  info.lastActiveAt (creation time; the sidebar reads the transcript's
   *  mtime), so sleeping does not rewrite what the user sees as "last active". */
  lastActivityAt: number;
  /** Hibernated: the CLI process was stopped deliberately and the next message
   *  resumes it. Kept in sync with info.sleeping and the session prefs. */
  sleeping?: boolean;
  /** The user stopped the latest turn. Persisted, so a later open after a
   *  server restart spawns the CLI idle instead of auto-continuing the turn. */
  manualStop?: boolean;
  /** The permission mode the CLI reports in its hook payloads; undefined until
   *  the running process reports one. Kept for a page that connects later. */
  cliPermissionMode?: string;
  planMode: boolean;
  pendingPlanReminder?: boolean;
  needsRespawnForPermissions: boolean;
  /** A /compact is under way. The CLI does nothing else until it is over, so
   *  messages wait behind it. */
  compacting: boolean;
  /** The CLI is compacting by itself because the context is nearly full. It
   *  takes messages all the while, and may write the summary in the background
   *  as the turn carries on, so nothing waits for this one. It is only what the
   *  page shows, until the turn is seen to move on or ends. */
  autoCompacting: boolean;
  /**
   * A manual /compact finished with a message queued, and its flush was deferred
   * to the next transcript update. Flushing at the PostCompact hook types into a
   * REPL still rendering the compaction (the keystrokes are swallowed), and
   * sendUserText's transcript-growth confirmation then false-positives on the
   * compaction's own appended lines — so its resend loop never retries and the
   * message is silently lost. Delivering on the next transcript update instead
   * means the compaction has landed, the REPL is ready, and the send baseline is
   * taken past the compaction's lines.
   */
  pendingCompactFlush: boolean;
  /** The last transcript tail sent to pages, serialised, so an update that
   *  changes nothing they show is not sent again. */
  lastTranscriptJson?: string;
  /**
   * When the pending compaction was requested, or the CLI started one by
   * itself (ms since epoch). A compaction marker or reply in the transcript is
   * this compaction's outcome only if it is at least this recent.
   *
   * The watcher sends the transcript's last lines, so a marker an earlier
   * compaction left there is still in them. Taking it would release this
   * compaction at once and type a queued message into a CLI still compacting.
   * The CLI can also accept a /compact, fire PreCompact, and then decline it
   * ("Not enough messages to compact.") with no PostCompact and no Stop hook
   * at all (verified against CLI 2.1.233 in
   * tests/integration/compact-then-send.spec.ts): an assistant message this
   * recent with no marker is that refusal. The message count cannot tell new
   * messages from old, since the tail slides.
   */
  compactRequestedAt: number;
  thinkingLevel: ThinkingLevel;
  streamState: StreamState | null;
  contextUsage: ContextUsage | null;
  contextWindowSize: number;
  /** Last reported background tasks, replayed to a client on connect. */
  backgroundTasks: BackgroundTask[];
  /** The `at` of the last task notification applied per task id. The watcher
   *  re-reads the same tail on every write, and a resumed agent notifies more
   *  than once: an older notice must not replay an outcome. */
  taskNotificationAt: Map<string, number>;
  /** The newest `system/agents_killed` marker already accounted for. A marker
   *  newer than this marks every running agent killed. */
  agentsKilledAt?: number;
  /** True from a spawn until the first transcript read. That read is the
   *  baseline: a marker already in the tail belongs to an earlier process and
   *  must not kill an agent this one started. */
  agentsKilledBaselinePending?: boolean;
  /** Claude's own state from the PTY's OSC 7501 reports, replayed on connect.
   *  Cleared when the process exits so a dead session cannot show blocked. */
  programStatus?: ProgramStatusSnapshot;
  initData?: InitData;
  pendingRequests: Map<string, PendingRequest>;
  streamingSnapshot: StreamingSnapshot | null;
  queuedMessages: QueuedMessage[];
  queuePaused: boolean;
  modelSlots: ModelSlots;
  transcriptBuffer: ChatMessage[];
  transcriptByteOffset: number;
  transcriptTotalSize: number;
  bufferCliSessionId: string;
  /** Pagination-only copy of previousCliSessionIds, consumed by getMoreHistory
   *  without affecting the canonical list used for stitching on reconnect. */
  paginationPrevIds: string[];
  /** "stream" spawns `claude -p` (current default). "pty" spawns interactive
   *  claude through node-pty + hooks. Selectable per session via env at
   *  creation time; future revisions may expose this on SessionInfo. */
  runtime: SessionRuntime;
  /** What this session sends out, from its own settings. Absent = silent. */
  notifications?: SessionNotifications;
  cockpitAgent: boolean;
  cockpitAgentCleanups: (() => void)[];
  mcpToken?: string;
  runContext?: RunContext;
  workflowContext?: Omit<WorkflowRunContext, "sessionId">;
  /** Extra environment for the CLI, belonging to one run (its reserved port). */
  runEnv?: Record<string, string>;
  /** True while a spawn's async startup is in flight: set immediately before
   *  calling the harness adapter's spawn() and cleared when its `ready`
   *  promise resolves, rejects, or the process exits. Gates ensureProcess so a
   *  reconnect or startup race cannot spawn a duplicate CLI for the same
   *  session (the handle is assigned before harnessProcess.isAlive is
   *  necessarily true — true synchronously for the stream transport, but not
   *  until PTY's async start() resolves). Also read by the stale-check log to
   *  tell "process died" from "still spawning". */
  spawning?: boolean;
  /** Cumulative token counts for the current session (used by /cost). */
}

/**
 * Tools the cockpit assistant may use, but only after a human approves the
 * individual call. They skip the assistant's own allow/deny gate and land on the
 * ordinary permission prompt, so the URL or job being read is on screen first.
 * These are also the only assistant tools "Bypass tool prompts" covers: config
 * writes keep their approval card either way.
 *
 * WebFetch is the assistant's only egress. Everything else it can reach is
 * local, which is what stops content it reads from walking back out through a
 * URL. get_job_transcript returns arbitrary job output rather than cockpit's own
 * structured config, so unlike the other reads its payload is unbounded.
 */
const AGENT_PROMPTED_TOOLS = new Set(["WebFetch", "mcp__cockpit-config__get_job_transcript"]);

// Decisions bypass must never answer on the user's behalf, because neither is
// a tool permission: AskUserQuestion is the model asking them something, and
// ExitPlanMode is them signing off a plan.
const ALWAYS_ASK_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * Human names for ids that appear in a proposal's arguments, so the approval
 * card can show "Telegram" where the tool sent a uuid. A notifyProviders array
 * is otherwise rendered as raw uuids, which tells the user nothing about what
 * they are approving.
 *
 * Only ids actually referenced are included, so approving an unrelated job
 * change does not ship the whole provider list to the client.
 */
function proposalIdNames(rawInput: unknown): Record<string, string> | undefined {
  if (!rawInput) return undefined;
  let serialised: string;
  try {
    serialised = JSON.stringify(rawInput);
  } catch {
    return undefined;
  }
  const names: Record<string, string> = {};
  for (const provider of getNotificationSettings().providers) {
    if (provider.id && serialised.includes(provider.id)) names[provider.id] = provider.name || provider.type;
  }
  return Object.keys(names).length > 0 ? names : undefined;
}

/** Whether `model` runs on Anthropic, which auto permission mode needs: its
 *  classifier is an Anthropic service. An id no provider claims counts as
 *  Anthropic, as it always has. */
function isAnthropicModel(model: string | undefined): boolean {
  return modelRunsOnAnthropic(model);
}

/** The mode a new or restored session starts in. A cockpit agent is always
 *  manual (its bypass is applied server-side), and auto drops to manual on a
 *  model that cannot run it: the clamp setPermissionMode and the spawn apply,
 *  applied before the selector ever shows a mode the session will not use. */
function startingPermissionMode(mode: SessionPermissionMode, model: string | undefined, cockpitAgent: boolean): SessionPermissionMode {
  if (cockpitAgent) return "manual";
  if (mode === "auto" && !isAnthropicModel(model)) return "manual";
  return mode;
}

/** The mode the CLI itself is spawned in for a cockpit permission mode. On the
 *  PTY runtime bypass is applied by cockpit over the PermissionRequest hook,
 *  so the CLI runs manual (see claude-pty-adapter); the deprecated stream
 *  runtime still asks for native bypass. */
function cliSpawnMode(mode: SessionPermissionMode, runtime: SessionRuntime): string {
  if (mode === "bypass") return runtime === "pty" ? "manual" : "bypassPermissions";
  return mode;
}

/** The context size to store for `model`: the requested one when the model
 *  offers it, otherwise the first it offers. A model whose sizes are unknown
 *  keeps the requested size, which is what the spawn will ask for. */
/** Prompt history for a cockpit session, newest first. Every CLI session
 *  behind it contributes its own newest-first list; the session running now
 *  comes first, then the previous ones backwards. */
async function loadMergedPromptHistory(
  cliSessionId: string,
  previousCliSessionIds: readonly string[],
  cwd: string,
): Promise<{ promptHistory: string[]; suggestionHistory: string[] }> {
  const segments = await Promise.all(promptHistorySessionIds(cliSessionId, previousCliSessionIds).map((id) => loadPromptHistory(id, cwd)));
  const promptHistory = mergePromptHistory(segments);
  // Suggestions also draw on every other session, so a brand-new session can
  // offer commands used elsewhere. Recall history stays this session's own.
  const global = await loadGlobalPromptHistory();
  return { promptHistory, suggestionHistory: mergePromptHistory([promptHistory, global]) };
}

function resolveContextSizeFor(model: string, requested: ContextSize): ContextSize {
  const sizes = resolveModel(model)?.contextSizes ?? resolveProviderModel(model)?.model.contextSizes;
  if (!sizes || sizes.length === 0) return requested;
  return sizes.includes(requested) ? requested : sizes[0];
}

/** A sandbox config as this host can run it: enabling is refused where the
 *  sandbox cannot be enforced, and an empty allowlist is dropped. */
function enforceableSandbox(config: SandboxConfig): SandboxConfig {
  if (config.enabled && !sandboxSupport().supported) return { enabled: false };
  return {
    enabled: config.enabled,
    ...(config.allowedDomains?.length ? { allowedDomains: config.allowedDomains } : {}),
    // A job run's storage folder travels with the config, or the run's shell
    // would lose the one path its prompt tells it to write to.
    ...(config.jobStorageDir ? { jobStorageDir: config.jobStorageDir } : {}),
  };
}

/**
 * The checkout a directory belongs to: where its nearest .git entry lives,
 * the git dir that entry names, and whether it is a linked worktree (a .git
 * file) rather than a checkout's own .git directory.
 */
function checkoutOf(dir: string): { root: string; gitDir: string; linked: boolean } | null {
  let at = path.resolve(dir);
  for (;;) {
    const entry = path.join(at, ".git");
    if (existsSync(entry)) {
      try {
        if (statSync(entry).isFile()) {
          const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(entry, "utf-8"));
          if (match) return { root: at, gitDir: path.resolve(at, match[1].trim()), linked: true };
        } else {
          return { root: at, gitDir: entry, linked: false };
        }
      } catch {
        // A .git entry that cannot be read says nothing about the checkout.
      }
      return null;
    }
    const parent = path.dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}

/**
 * Whether a cwd the CLI reports is a worktree of the session's own checkout.
 * The CLI's reported cwd can follow the directory a tool is working in, so a
 * file written under the repo made the session look like it had entered a
 * worktree. A subdirectory of the checkout is just that; a linked worktree
 * (a .git file naming <common>/worktrees/<name>) is the real thing.
 */
function isWorktreeCwd(originalCwd: string, cwd: string): boolean {
  if (!cwd || cwd === originalCwd) return false;
  const own = checkoutOf(originalCwd);
  const found = checkoutOf(cwd);
  if (own && found) {
    if (!found.linked) return false;
    const marker = `${path.sep}worktrees${path.sep}`;
    const at = found.gitDir.indexOf(marker);
    const common = at === -1 ? found.gitDir : found.gitDir.slice(0, at);
    return common === own.gitDir;
  }
  // Not a checkout either side (a folder that is not there, or a test path):
  // the cheap true thing is whether it is outside the session's own checkout.
  const root = originalCwd.endsWith(path.sep) ? originalCwd : originalCwd + path.sep;
  return !cwd.startsWith(root);
}

export class SessionManager {
  private sessions = new Map<string, Session>();
  /** Sessions whose transcript has been consulted for a worktree. */
  private worktreeHydrated = new Set<string>();
  /** When each session's MCP server was last reconnected because a tool call
   *  named one the client no longer had. Keyed `sessionId:server`. */
  private mcpRefreshedAt = new Map<string, number>();
  private _cockpitAgentSessionPromise: Promise<string> | null = null;
  /**
   * Injectable so a test can state which transport it exercises instead of
   * inheriting whatever the product default happens to be. The stream-protocol
   * tests mock node:child_process, which the PTY path never touches, so they
   * would silently stop testing anything if the default moved under them.
   */
  private readonly defaultRuntime: SessionRuntime;

  constructor(opts?: { defaultRuntime?: SessionRuntime }) {
    this.defaultRuntime = opts?.defaultRuntime ?? DEFAULT_RUNTIME;
    // Periodically check for sessions stuck in "running" with a dead process
    setInterval(() => {
      for (const [id, session] of this.sessions) {
        if (session.info.status === "running" && !session.harnessProcess?.isAlive) {
          const short = id.slice(0, 8);
          debugLog(`[session:${short}] stale check: status=running but no live process, correcting to idle`);
          logDiag(id, "idle:stale-check", {
            runtime: session.runtime,
            spawning: session.spawning ?? false,
            hasHarnessProcess: !!session.harnessProcess,
          });
          session.info.status = "idle";
          session.emitter.emit("status", id, "idle");
        }
      }
    }, 15000);
    // Idle hibernation sweep. A no-op while the setting is off; it re-reads
    // that each minute, so toggling it needs no restart.
    setInterval(() => this.sweepIdleSessions(), 60_000);
  }

  createSession(
    cwd: string,
    name?: string,
    options?: {
      bypassPermissions?: boolean;
      permissionMode?: SessionPermissionMode;
      sandbox?: SandboxConfig;
      runtime?: SessionRuntime;
      model?: string;
      contextSize?: ContextSize;
      thinkingLevel?: ThinkingLevel;
      notifications?: SessionNotifications;
      cockpitAgent?: boolean;
      runContext?: RunContext;
      /** A workflow stage's run. Like runContext, it decides who the session
       *  is to the cockpit tools, and belongs to one run. */
      workflowContext?: Omit<WorkflowRunContext, "sessionId">;
      /** Extra environment for the CLI, for the run this session is. */
      runEnv?: Record<string, string>;
    },
  ): SessionInfo {
    const id = uuidv4();
    const now = Date.now();
    const defaults = getDefaults();
    const main = options?.model?.trim() || defaults.modelSlots.main || "sonnet";
    const modelSlots: ModelSlots = { main };
    const isCockpitAgent = options?.cockpitAgent === true;
    const rt = options?.runtime ?? this.defaultRuntime;
    const sessionName = isCockpitAgent ? "Cockpit Assistant" : name || path.basename(cwd) || cwd;
    // The size is settled against the model that will run: a pick carries the
    // default context with it, which may be a size that model does not offer.
    const contextSize = resolveContextSizeFor(main, options?.contextSize ?? defaults.modelSlots.mainContext ?? DEFAULT_CONTEXT_SIZE);
    // An explicit mode wins; the legacy boolean (a job's own bypass setting, a
    // review session's false) is read when no mode was named; otherwise the
    // default. The new-session dialog sends the mode itself.
    const requestedMode =
      options?.permissionMode ??
      (options?.bypassPermissions !== undefined ? (options.bypassPermissions ? "bypass" : "manual") : defaults.permissionMode);
    const permissionMode = startingPermissionMode(requestedMode, main, isCockpitAgent);
    // The thinking default applies to whatever model is chosen, which may be
    // another provider's: its spawn ignores an effort it cannot run, so the
    // level is settled here the way a model switch settles it.
    const thinkingLevel = this.startingThinkingLevel(main, options?.thinkingLevel ?? defaults.thinkingLevel);
    // The assistant has no sandbox control. A job passes its own switch, so
    // the default for interactive sessions never decides a job's sandbox.
    const sandbox: SandboxConfig = isCockpitAgent ? { enabled: false } : enforceableSandbox(options?.sandbox ?? defaults.sandbox);
    const info: SessionInfo = {
      id,
      name: sessionName,
      cwd,
      createdAt: now,
      lastActiveAt: now,
      status: "idle",
      model: modelSlots.main,
      contextSize,
      runtime: rt,
      pendingRequestCount: 0,
      ...(options?.notifications ? { notifications: options.notifications } : {}),
    };

    this.sessions.set(id, {
      info,
      harnessProcess: null,
      emitter: new EventEmitter(),
      cliSessionId: id,
      previousCliSessionIds: [],
      permissionMode,
      sandbox,
      notifications: options?.notifications,
      planMode: false,
      needsRespawnForPermissions: false,
      compacting: false,
      autoCompacting: false,
      pendingCompactFlush: false,
      compactRequestedAt: 0,
      thinkingLevel,
      streamState: null,
      contextUsage: null,
      contextWindowSize: this.resolveContextWindow(info.model, info.contextSize ?? DEFAULT_CONTEXT_SIZE),
      backgroundTasks: [],
      taskNotificationAt: new Map(),
      pendingRequests: new Map(),
      streamingSnapshot: null,
      queuedMessages: [],
      queuePaused: false,
      modelSlots,
      transcriptBuffer: [],
      transcriptByteOffset: 0,
      transcriptTotalSize: 0,
      bufferCliSessionId: id,
      paginationPrevIds: [],
      runtime: rt,
      cockpitAgent: isCockpitAgent,
      cockpitAgentCleanups: [],
      // Present only for a scheduled job that reports to the inbox. It is what
      // mints a run-scoped MCP token, and what confines that token to the job
      // tools. Deliberately not persisted: it belongs to one run.
      runContext: options?.runContext,
      workflowContext: options?.workflowContext,
      runEnv: options?.runEnv,
      lastActivityAt: now,
    });

    // Persist everything the session was born with, not just its runtime. These
    // are what ensureSession rebuilds from after a restart, and its fallback for
    // each of them is the *current* app default — so a session created as
    // "My Session" on the then-default model used to come back named after its
    // cwd, on whatever model the default happens to be now.
    setSessionPrefs(id, {
      name: sessionName,
      model: modelSlots.main,
      contextSize: info.contextSize,
      modelSlots,
      thinkingLevel,
      runtime: rt,
      permissionMode,
      sandbox,
      ...(options?.notifications ? { notifications: options.notifications } : {}),
      ...(isCockpitAgent ? { cockpitAgent: true } : {}),
    });

    if (isCockpitAgent) {
      this.registerCockpitAgentOnInit(id);
    }

    return info;
  }

  private registerCockpitAgentOnInit(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return; // TypeScript narrows to Session below; push is safe
    const cleanup = this.onInit(id, async (data: InitData) => {
      for (const server of data.mcpServers) {
        if (server.name !== "cockpit-config" && server.status !== "disabled") {
          try {
            await this.mcpToggle(id, server.name, false);
          } catch {
            // best effort — server may not be started yet
          }
        }
      }
    });
    if (cleanup) {
      session.cockpitAgentCleanups.push(cleanup); // destroySession iterates this to unsubscribe
    } else {
      console.warn(`[cockpit-agent] onInit returned null for session ${id.slice(0, 8)}`);
    }
  }

  /**
   * A session created before the worktree was stored in its prefs has no
   * recorded one. Its transcript names the directory the CLI last wrote from,
   * which is the worktree after EnterWorktree, so recover it once from there.
   * Hooks keep the value current after that, and the read happens once per
   * session per process.
   */
  async hydrateWorktreeFromTranscript(sessionId: string): Promise<void> {
    if (this.worktreeHydrated.has(sessionId)) return;
    this.worktreeHydrated.add(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session || session.info.worktreeCwd) return;
    const found = await readTranscriptCwd(session.cliSessionId, session.info.cwd);
    if (!found || !isWorktreeCwd(session.info.cwd, found) || !existsSync(found)) return;
    // The session may have moved on (or a hook may have answered) while the
    // transcript was being read.
    const current = this.sessions.get(sessionId);
    if (!current || current.info.worktreeCwd) return;
    this.log(sessionId, `worktree recovered from transcript: ${found}`);
    current.info.worktreeCwd = found;
    setSessionPrefs(sessionId, { worktreeCwd: found });
    current.emitter.emit("info_updated", sessionId, { ...current.info });
  }

  /**
   * Bring back a session an earlier unattended run used, for another run to
   * carry on in: the next message resumes its conversation. The run's own
   * identity and environment are attached afresh, since neither is stored.
   * Undefined when there is nothing to carry on from, because nothing is known
   * of the session, or a person is in the middle of something in it.
   */
  resumeForRun(
    id: string,
    cwd: string,
    opts: { workflowContext?: Omit<WorkflowRunContext, "sessionId">; runEnv?: Record<string, string> },
  ): SessionInfo | undefined {
    if (!this.sessions.has(id) && !getSessionPrefs(id)) return undefined;
    const session = this.ensureSession(id, cwd);
    if (session.info.status === "running") return undefined;
    // Someone who opened the session to look at it left a CLI up that answers
    // as theirs, with none of the run's environment. The run's first message
    // starts its own.
    if (session.harnessProcess) this.killProcess(session);
    session.workflowContext = opts.workflowContext;
    session.runEnv = opts.runEnv;
    return session.info;
  }

  ensureSession(id: string, cwd: string, opts?: { pinCliSessionId?: string }): Session {
    let session = this.sessions.get(id);
    if (!session) {
      const prefs = getSessionPrefs(id);
      // pinCliSessionId forces the session to resume an exact transcript link
      // (history-view continue), with that link's ancestors as the stitch chain,
      // overriding the usual "resolve to the chain head" behaviour.
      const cliId = opts?.pinCliSessionId || prefs?.cliSessionId || id;
      const prevIds = opts?.pinCliSessionId
        ? (findChainForCliSession(opts.pinCliSessionId)?.truncatedPrevIds ?? [])
        : prefs?.previousCliSessionIds || [];
      const short = id.slice(0, 8);
      debugLog(
        `[session:${short}] ensureSession: cliSessionId=${cliId.slice(0, 8)}, prevIds=[${prevIds.map((p) => p.slice(0, 8)).join(",")}], hasPrefs=${!!prefs}`,
      );
      const defaults = getDefaults();
      const now = Date.now();
      const modelSlots: ModelSlots =
        prefs?.modelSlots ?? (prefs?.model ? { main: prefs.model } : { main: defaults.modelSlots.main ?? "sonnet" });
      const restoredRuntime = prefs?.runtime ?? this.defaultRuntime;
      // Falls back to the app default the same way the model above does.
      // Without that step a session whose prefs predate contextSize came back
      // at 200k however the user had configured their default, and the next
      // send then looked like it was about to overflow.
      const restoredContextSize =
        prefs?.contextSize ?? prefs?.modelSlots?.mainContext ?? defaults.modelSlots?.mainContext ?? DEFAULT_CONTEXT_SIZE;
      session = {
        info: {
          id,
          name: prefs?.name || path.basename(cwd) || cwd,
          cwd,
          createdAt: now,
          lastActiveAt: now,
          status: "idle",
          model: modelSlots.main,
          contextSize: restoredContextSize,
          runtime: restoredRuntime,
          pendingRequestCount: 0,
          notifications: prefs?.notifications,
          ...(prefs?.worktreeCwd && isWorktreeCwd(cwd, prefs.worktreeCwd) ? { worktreeCwd: prefs.worktreeCwd } : {}),
          ...(prefs?.sleeping ? { sleeping: true } : {}),
        },
        harnessProcess: null,
        emitter: new EventEmitter(),
        cliSessionId: cliId,
        previousCliSessionIds: prevIds,
        permissionMode: startingPermissionMode(
          prefs?.permissionMode ??
            (prefs?.bypassAllPermissions !== undefined ? (prefs.bypassAllPermissions ? "bypass" : "manual") : defaults.permissionMode),
          modelSlots.main,
          prefs?.cockpitAgent === true,
        ),
        // Not the app default: a session older than that default never stored
        // a sandbox and ran without one, so turning the default on must not
        // sandbox every existing session on its next restart.
        sandbox: prefs?.sandbox ?? { enabled: false },
        notifications: prefs?.notifications,
        planMode: prefs?.planMode ?? false,
        pendingPlanReminder: prefs?.planMode ?? false,
        needsRespawnForPermissions: false,
        compacting: false,
        autoCompacting: false,
        pendingCompactFlush: false,
        compactRequestedAt: 0,
        // modelSlots.main, not prefs.model: setModelSlot persists modelSlots on
        // its own, so a session whose model was last changed through the slots
        // editor has no top-level `model` field, and reading that field alone
        // gave it the *default* model's recommended effort and context window.
        // modelSlots is already resolved above (prefs, then legacy model, then
        // the app default), so it is the one place that knows the real model.
        thinkingLevel: prefs?.thinkingLevel ?? recommendedEffort(resolveModel(modelSlots.main ?? "sonnet")) ?? defaults.thinkingLevel,
        streamState: null,
        contextUsage: null,
        contextWindowSize: this.resolveContextWindow(modelSlots.main ?? undefined, restoredContextSize),
        backgroundTasks: [],
        taskNotificationAt: new Map(),
        pendingRequests: new Map(),
        initData: prefs?.initData,
        streamingSnapshot: null,
        queuedMessages: [],
        queuePaused: false,
        modelSlots,
        transcriptBuffer: [],
        transcriptByteOffset: 0,
        transcriptTotalSize: 0,
        bufferCliSessionId: cliId,
        paginationPrevIds: [],
        runtime: restoredRuntime,
        cockpitAgent: prefs?.cockpitAgent ?? false,
        cockpitAgentCleanups: [],
        lastActivityAt: now,
        sleeping: prefs?.sleeping === true,
        manualStop: prefs?.manualStop === true,
      };
      this.sessions.set(id, session);
      if (prefs?.cockpitAgent) {
        this.registerCockpitAgentOnInit(id);
      }
    }
    return session!;
  }

  async getOrCreateCockpitAgentSession(): Promise<string> {
    // Fast path: the session is already live in memory (the common case once the
    // modal has been opened this server lifetime). Returns synchronously.
    const stored = getAssistantSettings().sessionId;
    if (stored && this.sessions.has(stored)) return stored;

    // Slow path: restore-from-disk or create-new. There is no `await` between the
    // null-check and the assignment below, so the first caller sets the promise
    // before any other caller can run; every concurrent first-open then awaits
    // that same single execution. The finally clears it for the next miss.
    if (!this._cockpitAgentSessionPromise) {
      this._cockpitAgentSessionPromise = this._resolveOrCreateCockpitAgentSession().finally(() => {
        this._cockpitAgentSessionPromise = null;
      });
    }
    return this._cockpitAgentSessionPromise;
  }

  private async _resolveOrCreateCockpitAgentSession(): Promise<string> {
    const settings = getAssistantSettings();
    const stored = settings.sessionId;
    if (stored) {
      if (this.sessions.has(stored)) return stored; // restored by an earlier caller
      const prefs = getSessionPrefs(stored);
      // Only restore a stored id that is genuinely a cockpit agent session. A
      // pointer to a regular session (e.g. a hand-edited assistant.json) must not
      // be rehydrated here — it would lack the MCP-disable/permission restrictions.
      if (prefs?.cockpitAgent) {
        // The assistant's cwd is always getCockpitDir(); fall back to it when no
        // transcript exists yet (the assistant was changed but never messaged) so
        // its model/thinking still restore from session-prefs instead of the
        // session being recreated from the assistant.json fallback (Sonnet/High).
        const cwd = (await findSessionCwd(prefs.cliSessionId || stored)) ?? (await findSessionCwd(stored)) ?? getCockpitDir();
        // ensureSession rebuilds in-memory state and (Step 5) registers the MCP-disable
        // onInit listener. Model/thinking are restored from session-prefs — which the
        // in-modal selector keeps current — so no re-apply is needed here.
        this.ensureSession(stored, cwd);
        return stored;
      }
    }
    // No stored id, or its transcript is gone — create a fresh session seeded from
    // assistant.json. createSession is synchronous (this.sessions.set before return).
    const info = this.createSession(getCockpitDir(), undefined, {
      cockpitAgent: true,
      runtime: settings.runtime,
    });
    if (settings.model) this.setModel(info.id, settings.model, settings.contextSize);
    if (settings.thinkingLevel) this.setThinkingLevel(info.id, settings.thinkingLevel);
    updateAssistantSettings({ sessionId: info.id });
    return info.id;
  }

  /**
   * The name to show for a session, in precedence order: a name the user set
   * (Cockpit's /rename, kept in prefs), Claude Code's own conversation title,
   * the first real prompt, then the folder.
   *
   * An already-derived name is only replaced by a stored title: loading the
   * last page of a long conversation must not rename the session after
   * whichever prompt happens to be in that page.
   */
  private async applyStoredName(session: Session, messages: ChatMessage[]): Promise<void> {
    const folder = path.basename(session.info.cwd) || session.info.cwd;
    const prefs = getSessionPrefs(session.info.id);
    const userTitle = prefs?.name?.trim();
    if (userTitle && userTitle !== folder) {
      session.info.name = userTitle;
      return;
    }
    // A session with nothing in its transcript yet cannot have a title, and
    // the lookup resolves the transcript by scanning the projects dirs.
    const aiTitle = messages.length > 0 ? await readSessionAiTitle(session.cliSessionId, session.info.cwd) : null;
    if (aiTitle) {
      session.info.name = sessionName({ aiTitle, folder });
      return;
    }
    if (session.info.name === folder) {
      const prompt = promptName(messages);
      if (prompt) session.info.name = sessionName({ prompt, folder });
    }
  }

  async getSession(id: string): Promise<{
    info: SessionInfo;
    messages: ChatMessage[];
    hasMore: boolean;
    lastUsage: { used: number; total: number } | null;
    promptHistory: string[];
    suggestionHistory: string[];
  } | null> {
    let session = this.sessions.get(id);
    if (!session) {
      // After server restart, session isn't in memory but transcript exists on disk.
      // Try cliSessionId from prefs first (may differ from Map key after /clear),
      // then fall back to the Map key itself.
      const prefs = getSessionPrefs(id);
      const cwd = (await findSessionCwd(prefs?.cliSessionId || id)) || (await findSessionCwd(id));
      if (!cwd) return null;
      this.ensureSession(id, cwd);
      session = this.sessions.get(id)!;
    }
    const stitching = getDefaults().messageStitching;
    const willStitch = stitching && session.previousCliSessionIds.length > 0;
    // Load full current session when stitching to avoid losing middle messages.
    // Without stitching, tail-read is fine because byteOffset stays pointing at
    // the current session's file for backward pagination.
    const result = await loadTranscript(session.cliSessionId, session.info.cwd, willStitch ? undefined : { tailLines: 150 });
    let { messages, byteOffset, totalSize, lastUsage } = result;

    session.bufferCliSessionId = session.cliSessionId;

    if (willStitch) {
      for (let i = session.previousCliSessionIds.length - 1; i >= 0; i--) {
        const prevId = session.previousCliSessionIds[i];
        const prevResult = await loadTranscript(prevId, session.info.cwd, { tailLines: 150 });
        if (prevResult.messages.length > 0) {
          const marker: ChatMessage = {
            id: `clear-boundary-${i}`,
            role: "system" as const,
            content: "__context_reset__",
            toolUses: [],
            blocks: [],
            timestamp: Date.now(),
          };
          messages = [...prevResult.messages, marker, ...messages];
          byteOffset = prevResult.byteOffset;
          lastUsage = lastUsage || prevResult.lastUsage;
          session.bufferCliSessionId = prevId;
        }
      }
    }

    // Store buffer for backward pagination
    session.transcriptBuffer = messages;
    session.transcriptByteOffset = byteOffset;
    session.transcriptTotalSize = totalSize;
    // Fresh pagination copy so getMoreHistory doesn't consume the canonical list
    session.paginationPrevIds = stitching ? [...session.previousCliSessionIds] : [];

    // Send last 50 to client, keep rest in buffer
    const PAGE = 50;
    const clientMessages = messages.length > PAGE ? messages.slice(-PAGE) : messages;
    const hasMore = messages.length > PAGE || byteOffset > 0 || (stitching && session.previousCliSessionIds.length > 0);

    await this.applyStoredName(session, messages);
    const { promptHistory: allPrompts, suggestionHistory } = await loadMergedPromptHistory(
      session.cliSessionId,
      session.previousCliSessionIds,
      session.info.cwd,
    );

    const normalized = lastUsage ? { used: lastUsage.used, total: session.contextWindowSize } : null;
    return { info: session.info, messages: clientMessages, hasMore, lastUsage: normalized, promptHistory: allPrompts, suggestionHistory };
  }

  async getSessionByCwd(
    id: string,
    cwd: string,
  ): Promise<{
    info: SessionInfo;
    messages: ChatMessage[];
    hasMore: boolean;
    lastUsage: { used: number; total: number } | null;
    promptHistory: string[];
    suggestionHistory: string[];
  } | null> {
    this.ensureSession(id, cwd);
    const session = this.sessions.get(id)!;
    const stitching = getDefaults().messageStitching;
    const willStitch = stitching && session.previousCliSessionIds.length > 0;
    const result = await loadTranscript(session.cliSessionId, cwd, willStitch ? undefined : { tailLines: 150 });
    let { messages, byteOffset, totalSize, lastUsage } = result;

    session.bufferCliSessionId = session.cliSessionId;

    if (willStitch) {
      for (let i = session.previousCliSessionIds.length - 1; i >= 0; i--) {
        const prevId = session.previousCliSessionIds[i];
        const prevResult = await loadTranscript(prevId, cwd, { tailLines: 150 });
        if (prevResult.messages.length > 0) {
          const marker: ChatMessage = {
            id: `clear-boundary-${i}`,
            role: "system" as const,
            content: "__context_reset__",
            toolUses: [],
            blocks: [],
            timestamp: Date.now(),
          };
          messages = [...prevResult.messages, marker, ...messages];
          byteOffset = prevResult.byteOffset;
          lastUsage = lastUsage || prevResult.lastUsage;
          session.bufferCliSessionId = prevId;
        }
      }
    }

    // Store buffer for backward pagination
    session.transcriptBuffer = messages;
    session.transcriptByteOffset = byteOffset;
    session.transcriptTotalSize = totalSize;
    // Fresh pagination copy so getMoreHistory doesn't consume the canonical list
    session.paginationPrevIds = stitching ? [...session.previousCliSessionIds] : [];

    // Send last 50 to client, keep rest in buffer
    const PAGE = 50;
    const clientMessages = messages.length > PAGE ? messages.slice(-PAGE) : messages;
    const hasMore = messages.length > PAGE || byteOffset > 0 || (stitching && session.previousCliSessionIds.length > 0);

    await this.applyStoredName(session, messages);
    const { promptHistory: allPrompts, suggestionHistory } = await loadMergedPromptHistory(
      session.cliSessionId,
      session.previousCliSessionIds,
      cwd,
    );

    const normalized = lastUsage ? { used: lastUsage.used, total: session.contextWindowSize } : null;
    return { info: session.info, messages: clientMessages, hasMore, lastUsage: normalized, promptHistory: allPrompts, suggestionHistory };
  }

  async getCliSessionView(
    cliId: string,
    cwd: string,
  ): Promise<{
    info: SessionInfo;
    messages: ChatMessage[];
    hasMore: boolean;
    lastUsage: { used: number; total: number } | null;
    promptHistory: string[];
    suggestionHistory: string[];
  } | null> {
    if (!transcriptExists(cliId, cwd)) return null;

    const chain = findChainForCliSession(cliId);
    const prevIds = chain ? chain.truncatedPrevIds : [];

    const willStitch = getDefaults().messageStitching && prevIds.length > 0;
    const result = await loadTranscript(cliId, cwd, willStitch ? undefined : { tailLines: 150 });
    let { messages, lastUsage } = result;

    if (willStitch) {
      for (let i = prevIds.length - 1; i >= 0; i--) {
        const prevResult = await loadTranscript(prevIds[i], cwd, { tailLines: 150 });
        if (prevResult.messages.length > 0) {
          const marker: ChatMessage = {
            id: `clear-boundary-${i}`,
            role: "system" as const,
            content: "__context_reset__",
            toolUses: [],
            blocks: [],
            timestamp: Date.now(),
          };
          messages = [...prevResult.messages, marker, ...messages];
          lastUsage = lastUsage || prevResult.lastUsage;
        }
      }
    }

    const PAGE = 50;
    const clientMessages = messages.length > PAGE ? messages.slice(-PAGE) : messages;

    const prefs = getSessionPrefs(cliId);
    const folder = path.basename(cwd) || cwd;
    const name = sessionName({
      userTitle: isUserSetName(prefs?.name, folder) ? (prefs?.name ?? null) : null,
      aiTitle: await readSessionAiTitle(cliId, cwd),
      prompt: promptName(messages),
      folder,
    });

    const { promptHistory: allPrompts, suggestionHistory } = await loadMergedPromptHistory(cliId, prevIds, cwd);
    const viewSize = prefs?.contextSize ?? prefs?.modelSlots?.mainContext ?? DEFAULT_CONTEXT_SIZE;
    const normalized = lastUsage ? { used: lastUsage.used, total: contextSizeToWindow(viewSize) } : null;
    return {
      info: { id: cliId, name, cwd, createdAt: Date.now(), lastActiveAt: Date.now(), status: "idle" },
      messages: clientMessages,
      hasMore: messages.length > PAGE,
      lastUsage: normalized,
      promptHistory: allPrompts,
      suggestionHistory,
    };
  }

  async getMoreHistory(sessionId: string, beforeMessageId: string): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
    const session = this.sessions.get(sessionId);
    if (!session) return { messages: [], hasMore: false };

    // Use the pagination-only copy so we never consume the canonical
    // previousCliSessionIds needed for stitching on reconnect.
    const prevIds = session.paginationPrevIds;

    const PAGE = 50;
    const buf = session.transcriptBuffer;

    // Find the message in the buffer
    const idx = buf.findIndex((m) => m.id === beforeMessageId);

    if (idx > 0) {
      // Serve from buffer
      const start = Math.max(0, idx - PAGE);
      const chunk = buf.slice(start, idx);
      const hasMore = start > 0 || session.transcriptByteOffset > 0 || prevIds.length > 0;
      return { messages: chunk, hasMore };
    }

    // Buffer exhausted, read more from disk
    if (session.transcriptByteOffset <= 0) {
      // Current transcript fully read. Chain into previous CLI session transcripts.
      // Skip entries matching the buffer's current session (already loaded via fallback).
      while (prevIds.length > 0 && prevIds[prevIds.length - 1] === session.bufferCliSessionId) {
        prevIds.pop();
      }
      if (prevIds.length === 0) {
        return { messages: [], hasMore: false };
      }
      const prevId = prevIds[prevIds.length - 1];
      const prevResult = await loadTranscript(prevId, session.info.cwd, { tailLines: 150 });
      prevIds.pop();
      session.transcriptByteOffset = prevResult.byteOffset;
      session.bufferCliSessionId = prevId;
      session.transcriptBuffer = [...prevResult.messages, ...buf];
      const newBuf = session.transcriptBuffer;
      const newIdx = newBuf.findIndex((m) => m.id === beforeMessageId);
      if (newIdx > 0) {
        const start = Math.max(0, newIdx - PAGE);
        const chunk = newBuf.slice(start, newIdx);
        const hasMore = start > 0 || session.transcriptByteOffset > 0 || prevIds.length > 0;
        return { messages: chunk, hasMore };
      }
      const chunk = prevResult.messages.slice(-PAGE);
      return { messages: chunk, hasMore: prevResult.byteOffset > 0 || prevIds.length > 0 };
    }

    const cwd = session.info.cwd;
    const result = await loadMoreMessages(session.bufferCliSessionId, cwd, session.transcriptByteOffset, 150);
    session.transcriptByteOffset = result.newByteOffset;

    // Prepend to buffer
    session.transcriptBuffer = [...result.messages, ...buf];

    // Serve a page from the newly loaded messages
    const newBuf = session.transcriptBuffer;
    const newIdx = newBuf.findIndex((m) => m.id === beforeMessageId);
    if (newIdx > 0) {
      const start = Math.max(0, newIdx - PAGE);
      const chunk = newBuf.slice(start, newIdx);
      const hasMore = start > 0 || session.transcriptByteOffset > 0 || prevIds.length > 0;
      return { messages: chunk, hasMore };
    }

    // Fallback: return whatever we loaded
    const chunk = result.messages.slice(-PAGE);
    return { messages: chunk, hasMore: result.newByteOffset > 0 || prevIds.length > 0 };
  }

  getTranscriptBuffer(id: string): ChatMessage[] {
    return this.sessions.get(id)?.transcriptBuffer ?? [];
  }

  getStreamingSnapshot(id: string): StreamingSnapshot | null {
    return this.sessions.get(id)?.streamingSnapshot ?? null;
  }

  /** Whether a page should say the session is compacting, whoever started it. */
  isCompacting(id: string): boolean {
    const session = this.sessions.get(id);
    return !!session && (session.compacting || session.autoCompacting);
  }

  getRuntime(id: string): "pty" | "stream" {
    return this.sessions.get(id)?.runtime ?? "stream";
  }

  getSessionCwd(id: string): string | null {
    return this.sessions.get(id)?.info.cwd ?? null;
  }

  getCliSessionId(id: string): string | null {
    return this.sessions.get(id)?.cliSessionId ?? null;
  }

  getSessionModel(id: string): string | null {
    return this.sessions.get(id)?.info.model ?? null;
  }

  isCockpitAgentSession(id: string): boolean {
    return this.sessions.get(id)?.cockpitAgent === true;
  }

  listActiveSessions(): SessionInfo[] {
    return Array.from(this.sessions.values())
      .filter((s) => !!s.harnessProcess?.isAlive)
      .map((s) => s.info);
  }

  listKnownSessions(): SessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => s.info);
  }

  getKnownMcpServers(): string[] {
    const names = new Set<string>();
    for (const session of this.sessions.values()) {
      for (const server of session.initData?.mcpServers || []) {
        names.add(server.name);
      }
    }
    if (names.size === 0) {
      for (const name of loadMcpServerCache()) {
        names.add(name);
      }
    }
    return Array.from(names);
  }

  isProcessAlive(id: string): boolean {
    const session = this.sessions.get(id);
    return !!session?.harnessProcess?.isAlive;
  }

  hasRunningProcess(id: string): boolean {
    const session = this.sessions.get(id);
    return !!session?.harnessProcess?.isAlive;
  }

  /** Why this session cannot be hibernated right now, or null when it can. */
  private hibernateBlock(session: Session, opts?: { manual?: boolean }): string | null {
    if (session.sleeping) return "Session is already sleeping.";
    if (!session.harnessProcess?.isAlive) return "Session is not running.";
    if (session.spawning) return "Session is starting.";
    if (session.info.status !== "idle") return "Session is still working.";
    if (session.compacting) return "Session is compacting.";
    if (session.pendingRequests.size > 0 || (session.info.pendingRequestCount ?? 0) > 0) return "Session is waiting for your answer.";
    if (session.info.blocked) return "Session is waiting on a dialog.";
    if (session.queuedMessages.length > 0) return "Session has queued messages.";
    if ((session.info.agentCount ?? 0) > 0 || session.backgroundTasks.some((task) => task.status === "running")) {
      return "Session has background work running.";
    }
    if ((session.harnessProcess.getRunningTaskIds?.().length ?? 0) > 0) return "Session has background work running.";
    if (session.runContext || session.workflowContext) return "Session belongs to a running job or workflow.";
    // The assistant has its own modal lifecycle and no transcript of its own to
    // resume harmlessly; leave it out of hibernation entirely.
    if (session.cockpitAgent) return "The Cockpit Assistant is not hibernated.";
    // Automatic hibernation leaves the session the user is looking at alone;
    // the manual Sleep action is explicit and may stop it.
    if (!opts?.manual && isSessionViewed(session.info.id)) return "Session is open.";
    return null;
  }

  /**
   * Stop an idle session's CLI, keeping its record, transcript, tabs and
   * scrollback. Opening the session or sending a message respawns it with
   * --resume. Returns the reason when a guard says not now.
   */
  hibernateSession(sessionId: string, opts?: { manual?: boolean }): { ok: true } | { ok: false; reason: string } {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false, reason: "Session is not running." };
    const blocked = this.hibernateBlock(session, opts);
    if (blocked) {
      logDiag(sessionId, "hibernate:blocked", { reason: blocked, manual: opts?.manual === true });
      return { ok: false, reason: blocked };
    }
    logDiag(sessionId, "hibernate", { manual: opts?.manual === true });
    this.killProcess(session);
    session.sleeping = true;
    session.info.sleeping = true;
    session.info.status = "idle";
    session.lastActivityAt = Date.now();
    // Nothing is running (the guards prove it), so these are stale rows only.
    session.backgroundTasks = [];
    session.taskNotificationAt.clear();
    this.notifyAgentsChanged(session, sessionId, 0);
    setSessionPrefs(sessionId, { sleeping: true });
    this.emitInfoUpdated(session, sessionId);
    return { ok: true };
  }

  /** Clear the sleeping flag and persist it. The caller decides whether to
   *  spawn; a message's spawn carries its own text, while an open spawns
   *  without continuing an interrupted turn. */
  private wakeSession(session: Session, sessionId: string): void {
    if (!session.sleeping) return;
    session.sleeping = false;
    delete session.info.sleeping;
    session.lastActivityAt = Date.now();
    setSessionPrefs(sessionId, { sleeping: false });
    this.emitInfoUpdated(session, sessionId);
  }

  /** Auto-hibernation sweep, run on a timer: stop sessions that have sat idle
   *  past the configured window. Reads the setting each time, so toggling it
   *  takes effect without a restart. */
  sweepIdleSessions(now = Date.now()): void {
    const defaults = getDefaults();
    if (!defaults.hibernateIdleSessions) return;
    const idleMs = Math.max(1, defaults.hibernateIdleMinutes) * 60_000;
    for (const [id, session] of this.sessions) {
      if (!session.harnessProcess?.isAlive || session.sleeping) continue;
      if (now - session.lastActivityAt < idleMs) continue;
      this.hibernateSession(id);
    }
  }

  fixStaleStatus(id: string): void {
    const session = this.sessions.get(id);
    if (session && session.info.status === "running" && !session.harnessProcess?.isAlive) {
      session.info.status = "idle";
      this.dropAllPendingRequests(session, id);
    }
  }

  restartSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (session.info.status === "running") {
      this.emitSystem(session, sessionId, "Cannot restart while running. Interrupt first.");
      return false;
    }

    // Restarting a sleeping session is an explicit wake: it starts a process,
    // so it is no longer asleep, and a sleeping session should not have CK-121
    // type the continuation prompt just because its harness was restarted.
    const waking = session.sleeping === true;
    if (waking) this.wakeSession(session, sessionId);
    this.killProcess(session);
    this.dropAllPendingRequests(session, sessionId);
    session.streamingSnapshot = null;
    session.info.status = "idle";
    session.emitter.emit("status", sessionId, "idle");
    this.spawnProcess(session, sessionId, undefined, undefined, undefined, { waking });
    this.emitSystem(session, sessionId, "Session restarted — agents and commands reloaded");
    return true;
  }

  destroySession(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (session.harnessProcess) {
      const handle = session.harnessProcess;
      session.harnessProcess = null;
      handle.kill("session_destroyed");
    }
    for (const cleanup of session.cockpitAgentCleanups) {
      try {
        cleanup();
      } catch {
        /* best effort */
      }
    }
    if (session.mcpToken) {
      clearToken(session.mcpToken);
      removeMcpConfigFile(session.mcpToken);
    }
    this.dropAllPendingRequests(session, id);
    session.emitter.removeAllListeners();
    this.sessions.delete(id);
    return true;
  }

  subscribe(id: string, listener: (event: ParsedEvent) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;

    const handler = (_sessionId: string, event: ParsedEvent) => {
      listener(event);
    };

    session.emitter.on("event", handler);
    return () => session.emitter.off("event", handler);
  }

  onStatus(id: string, listener: (status: "idle" | "running") => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) {
      smLog(id, "onStatus: session not in memory, returning null");
      return null;
    }

    const handler = (_sessionId: string, status: "idle" | "running") => {
      listener(status);
    };

    session.emitter.on("status", handler);
    return () => session.emitter.off("status", handler);
  }

  onPending(id: string, listener: (count: number) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;

    const handler = (_sessionId: string, count: number) => {
      listener(count);
    };

    session.emitter.on("pending", handler);
    return () => session.emitter.off("pending", handler);
  }

  onAgents(id: string, listener: (count: number) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;

    const handler = (_sessionId: string, count: number) => {
      listener(count);
    };

    session.emitter.on("agents", handler);
    return () => session.emitter.off("agents", handler);
  }

  onProgramStatus(id: string, listener: (snapshot: ProgramStatusSnapshot) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;

    const handler = (_sessionId: string, snapshot: ProgramStatusSnapshot) => {
      listener(snapshot);
    };

    session.emitter.on("program_status", handler);
    return () => session.emitter.off("program_status", handler);
  }

  /** Follow this session's CLI spawns. A terminal attached to the session uses
   *  it to move to the new process rather than the dead one. The listener is
   *  called once per ready spawn. */
  onSpawn(id: string, listener: () => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = () => listener();
    session.emitter.on("spawn", handler);
    return () => session.emitter.off("spawn", handler);
  }

  /** The live CLI process a Claude TUI tab can attach to. Undefined when the
   *  session is idle, has no attachable terminal (the stream runtime), or its
   *  spawn is still coming up. */
  getTerminalSource(sessionId: string): HarnessProcess | undefined {
    const session = this.sessions.get(sessionId);
    const process = session?.harnessProcess;
    if (!process?.isAlive || !process.attachTerminal) return undefined;
    return process;
  }

  onError(id: string, listener: (error: string) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;

    const handler = (_sessionId: string, error: string) => {
      listener(error);
    };

    session.emitter.on("error", handler);
    return () => session.emitter.off("error", handler);
  }

  onTranscript(id: string, listener: (messages: ChatMessage[]) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = (_sessionId: string, messages: ChatMessage[]) => listener(messages);
    session.emitter.on("transcript", handler);
    return () => session.emitter.off("transcript", handler);
  }

  interrupt(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) {
      logDiag(id, "interrupt:no-process", { hasSession: false });
      return false;
    }

    // Pause the queue atomically with the interrupt so
    // flushQueuedMessage (called on message_done) becomes a no-op.
    if (session.queuedMessages.length > 0) {
      session.queuePaused = true;
    }
    // Cancel any compaction-deferred flush too: the user has taken the session
    // somewhere else, so a queued message must not be typed in later.
    session.pendingCompactFlush = false;

    if (!session.harnessProcess?.isAlive) {
      logDiag(id, "interrupt:no-process", { hasSession: true });
      return false;
    }

    logDiag(id, "interrupt:send");
    session.harnessProcess.interrupt();
    // Esc cancels a compaction in flight, and the CLI reports that only on its
    // screen: no PostCompact, no Stop, nothing the transcript parse keeps. Left
    // raised, the flag would queue every later message behind it.
    if (session.compacting || session.autoCompacting) this.cancelCompaction(session, id, "interrupt");

    // PTY's Esc cancels the claude TUI turn but may not produce a Stop hook if
    // it arrived before any response. Force-idle so the UI unsticks; the PTY
    // process stays alive at its REPL prompt and accepts the next message.
    // Stream's control_request interrupt keeps the process alive too, so this
    // early idle-reset is harmless there — its own Stop event still lands.
    // Unless a message sent mid-turn is still in the CLI's queue: Esc makes the
    // CLI take it up at once as a new turn, whose Stop ends it.
    let cliTakesQueued = false;
    if (session.runtime === "pty" && session.info.status === "running") {
      session.streamingSnapshot = null;
      if (session.streamState) {
        session.streamState.pendingBlocks.length = 0;
        session.streamState.pendingToolUses.length = 0;
        session.streamState.agentStack.length = 0;
        session.streamState.currentAssistantMsgId = null;
        session.streamState.flushedOnMessageDone = false;
      }
      if (session.harnessProcess.holdsMidTurnMessages?.()) {
        cliTakesQueued = true;
        logDiag(id, "interrupt:cli-takes-up-queued");
      } else {
        session.info.status = "idle";
        session.emitter.emit("status", id, "idle");
      }
    }
    // A turn the user stopped is not a crash. Persist that so a later open
    // after a server restart spawns the CLI idle instead of sending CK-121's
    // continuation prompt and running the turn again. The next message clears
    // it. When the CLI takes up a queued message instead, the turn is not
    // stopped, so there is nothing to suppress.
    if (!cliTakesQueued) {
      session.manualStop = true;
      setSessionPrefs(id, { manualStop: true });
    }
    this.dropAllPendingRequests(session, id);
    return true;
  }

  addPendingRequest(sessionId: string, request: PendingRequest): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.pendingRequests.set(request.requestId, request);
      this.notifyPendingChanged(session, sessionId);
    }
  }

  removePendingRequest(sessionId: string, requestId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) this.dropPendingRequest(session, sessionId, requestId);
  }

  /** Take one request out of the pending map and tell everyone it is gone.
   *  Every removal goes through here (the answer path included), so a card or
   *  a banner raised for it anywhere clears — including one raised by a push
   *  notification the user answered on their phone. */
  private dropPendingRequest(session: Session, sessionId: string, requestId: string): boolean {
    // The agent id is read before the request goes: a child that was blocked on
    // this request is running again once it is answered.
    const request = session.pendingRequests.get(requestId);
    if (!session.pendingRequests.delete(requestId)) return false;
    // Broadcast, not per-session: the banner for this request may be on the
    // screen of someone watching a different session.
    emitSessionRequestResolved(sessionId, requestId);
    // Another request naming the same child (a retried or parallel call) still
    // holds it blocked.
    if (request?.agent && !this.hasPendingRequestForAgent(session, request.agent.id)) {
      this.unblockAgentTask(session, sessionId, request.agent.id);
    }
    this.notifyPendingChanged(session, sessionId);
    return true;
  }

  /** Whether any request still waiting belongs to this child. */
  private hasPendingRequestForAgent(session: Session, agentId: string): boolean {
    for (const pending of session.pendingRequests.values()) {
      if (pending.agent?.id === agentId) return true;
    }
    return false;
  }

  /** A turn ended. The parent's own requests are stale by then; a child's are
   *  not, because the child is still waiting while the parent's turn is over. */
  private dropParentPendingRequests(session: Session, sessionId: string): void {
    for (const request of Array.from(session.pendingRequests.values())) {
      if (!request.agent) this.dropPendingRequest(session, sessionId, request.requestId);
    }
  }

  /** A child that failed or was killed cannot still be waiting on an answer:
   *  drop every request it raised, so no card outlives it. The row is already
   *  terminal by the time this runs, so dropping the request cannot put it
   *  back to running. */
  private dropPendingRequestsForAgent(session: Session, agentId: string): void {
    for (const request of Array.from(session.pendingRequests.values())) {
      if (request.agent?.id === agentId) this.dropPendingRequest(session, session.info.id, request.requestId);
    }
  }

  /** The same, for the paths that clear the lot: interrupt, exit, plan-mode
   *  changes. */
  private dropAllPendingRequests(session: Session, sessionId: string): void {
    if (session.pendingRequests.size === 0) return;
    const agents = new Set<string>();
    for (const request of session.pendingRequests.values()) {
      emitSessionRequestResolved(sessionId, request.requestId);
      if (request.agent) agents.add(request.agent.id);
    }
    session.pendingRequests.clear();
    for (const agentId of agents) this.unblockAgentTask(session, sessionId, agentId);
    this.notifyPendingChanged(session, sessionId);
  }

  /** The stored row for a child, by its agent id or its launching tool use. */
  private agentTaskRow(session: Session, agentId: string): BackgroundTask | undefined {
    return session.backgroundTasks.find((t) => t.taskId === agentId || t.toolUseId === agentId);
  }

  /**
   * Mark the child's row blocked while its own request waits. The row normally
   * exists already (SubagentStart or a prior tool hook); a request from an
   * agent whose start was missed creates one here, so the card and the row
   * agree. A request from the main thread never reaches this.
   */
  private blockAgentTask(session: Session, sessionId: string, agent: RequestAgent, kind: "permission" | "question"): void {
    const existing = this.agentTaskRow(session, agent.id);
    // An agent that already finished cannot be waiting on this: blocking it
    // would overwrite the outcome its row is keeping.
    if (existing && isTerminalTaskStatus(existing.status)) return;
    const event: ParsedEvent = {
      type: "task_update",
      taskInfo: {
        taskId: existing?.taskId ?? agent.id,
        toolUseId: existing?.toolUseId ?? agent.id,
        status: "blocked",
        title: existing?.title ?? agent.type ?? "Agent",
        // The request's description is the one the card names, so the row
        // says the same thing even if an earlier update never reached it.
        description: agent.description || existing?.description || agent.type || "Subagent",
        blockedKind: kind,
        lastActivityAt: Date.now(),
      },
    };
    this.rememberBackgroundTasks(session, event);
    session.emitter.emit("event", sessionId, event);
  }

  /**
   * The child's row goes back to running once the request it was blocked on is
   * gone. Only a row this feature blocked is touched, so a terminal outcome is
   * never regressed; a row that no longer exists is not conjured back.
   */
  private unblockAgentTask(session: Session, sessionId: string, agentId: string): void {
    const existing = this.agentTaskRow(session, agentId);
    if (existing?.status !== "blocked") return;
    const event: ParsedEvent = {
      type: "task_update",
      taskInfo: {
        taskId: existing.taskId,
        toolUseId: existing.toolUseId,
        status: "running",
        title: existing.title,
        description: existing.description,
        blockedKind: undefined,
        clearBlocked: true,
        lastActivityAt: Date.now(),
      },
    };
    this.rememberBackgroundTasks(session, event);
    session.emitter.emit("event", sessionId, event);
  }

  getPendingRequests(sessionId: string): PendingRequest[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    return Array.from(session.pendingRequests.values());
  }

  getPendingRequest(sessionId: string, requestId: string): PendingRequest | undefined {
    return this.sessions.get(sessionId)?.pendingRequests.get(requestId);
  }

  respondToPermission(
    sessionId: string,
    requestId: string,
    allowed: boolean,
    toolInput?: Record<string, unknown>,
    permissionSuggestions?: Record<string, unknown>[],
    denyReason?: string,
    /** Every caller that decides without the user says so. */
    answeredBy: PermissionAnswerer = "you",
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session?.harnessProcess?.isAlive) return false;

    this.dropPendingRequest(session, sessionId, requestId);
    return session.harnessProcess.respondToPermission(requestId, allowed, toolInput, permissionSuggestions, denyReason, answeredBy);
  }

  /** Answer a pending AskUserQuestion. False when the session or its CLI is gone. */
  answerQuestion(sessionId: string, requestId: string, answers: Record<string, string>): boolean {
    const pending = this.getPendingRequest(sessionId, requestId);
    const asked = pending?.rawToolInput?.questions;
    const questions = Array.isArray(asked) ? asked : [];
    const responded = this.respondToPermission(sessionId, requestId, true, { questions, answers });
    if (!responded) {
      this.removePendingRequest(sessionId, requestId);
      return false;
    }
    if (pending?.type === "question" && answers && typeof answers === "object" && !Array.isArray(answers)) {
      const strings: Record<string, string> = {};
      for (const [question, value] of Object.entries(answers)) {
        if (typeof value === "string") strings[question] = value;
      }
      emitSessionQuestionAnswered({ sessionId, requestId, answers: strings });
    }
    return true;
  }

  private sendPermissionMode(session: Session, sessionId: string, mode: "manual" | "auto" | "bypassPermissions"): void {
    if (!session.harnessProcess?.writeControlRequest) return;
    this.log(sessionId, `sending set_permission_mode: ${mode}`);
    session.harnessProcess.writeControlRequest({
      type: "control_request",
      request_id: `perm-${Date.now()}`,
      request: { subtype: "set_permission_mode", mode },
    });
  }

  /** A model whose safety classifier auto mode can rely on: the native
   *  Anthropic provider. A bare alias ("opus"/"sonnet"/…) doesn't resolve to a
   *  provider model but is Anthropic, so an unresolved id counts as Anthropic. */
  private isAnthropicSession(session: Session): boolean {
    return isAnthropicModel(session.info.model);
  }

  getPermissionMode(sessionId: string): SessionPermissionMode {
    return this.sessions.get(sessionId)?.permissionMode ?? "manual";
  }

  /** The mode the running CLI reports it is in; undefined until it has. */
  getCliPermissionMode(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.cliPermissionMode;
  }

  /** The single mutator for the permission axis (manual | auto | bypass), which
   *  is orthogonal to plan mode. The old bypass on/off methods delegate here. */
  setPermissionMode(sessionId: string, mode: SessionPermissionMode): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // Auto is Anthropic-only: its classifier runs on the session's model, and a
    // slow non-Anthropic one times out and blocks the call. Clamp rather than
    // reject, so a stale pref or a later model switch can never spawn auto on a
    // model that will hang.
    if (mode === "auto" && !this.isAnthropicSession(session)) mode = "manual";
    // A cockpit agent never drives the CLI into native bypass — its bypass is
    // applied server-side in applyProcessedResult. The previous
    // setBypassAllPermissions refused it outright; keep refusing.
    if (mode === "bypass" && session.cockpitAgent) return;
    if (session.permissionMode === mode) return;

    const previous = session.permissionMode;
    session.permissionMode = mode;
    setSessionPrefs(sessionId, { permissionMode: mode });
    // Don't change CLI mode while in plan mode; the mode is restored on plan
    // exit. A live set_permission_mode is unreliable when the CLI was spawned
    // in another mode, so it is paired with a respawn that re-reads state.
    if (!session.planMode) {
      const cliMode = mode === "bypass" ? "bypassPermissions" : mode;
      if (cliMode === "manual" ? supportedPermissionModes().has("manual") : true) {
        this.sendPermissionMode(session, sessionId, cliMode);
      }
      // On the PTY runtime bypass is cockpit answering every prompt while the
      // CLI stays in manual, so manual <-> bypass changes nothing the CLI was
      // spawned with and takes effect at once: restarting it would only cost
      // the user a respawn at their next message.
      if (cliSpawnMode(previous, session.runtime) !== cliSpawnMode(mode, session.runtime)) {
        this.scheduleRespawnForPermissions(session);
      }
    }
    this.emitSystem(session, sessionId, `__perm_mode::${mode}`);
  }

  getSandbox(sessionId: string): SandboxConfig {
    return this.sessions.get(sessionId)?.sandbox ?? { enabled: false };
  }

  /** Enable/disable the OS-level Bash sandbox and set its network allowlist. The
   *  config lands in the settings file at spawn, so a change needs a respawn to
   *  take effect. Enabling is refused on a host that can't enforce it. */
  setSandbox(sessionId: string, config: SandboxConfig): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // The session switch carries no storage folder of its own; a job run's is
    // kept so toggling the switch cannot take the run's only writable path away.
    const next = enforceableSandbox({ ...config, jobStorageDir: config.jobStorageDir ?? session.sandbox.jobStorageDir });

    const same =
      session.sandbox.enabled === next.enabled &&
      JSON.stringify(session.sandbox.allowedDomains ?? []) === JSON.stringify(next.allowedDomains ?? []);
    if (same) return;

    session.sandbox = next;
    setSessionPrefs(sessionId, { sandbox: next });
    this.scheduleRespawnForPermissions(session);
    this.emitSystem(session, sessionId, `__sandbox::${JSON.stringify(next)}`);
  }

  setBypassAllPermissions(sessionId: string): void {
    this.setPermissionMode(sessionId, "bypass");
  }

  clearBypassAllPermissions(sessionId: string): void {
    this.setPermissionMode(sessionId, "manual");
  }

  // Runtime set_permission_mode is unreliable when the CLI was spawned without
  // the target mode. Respawning the process picks up --permission-mode from
  // session state, guaranteeing the next message runs in the right mode.
  // If a message is in flight, defer until message_done so we don't orphan it.
  private scheduleRespawnForPermissions(session: Session): void {
    if (!session.harnessProcess?.isAlive) return;
    if (session.info.status === "idle") {
      this.killProcess(session);
    } else {
      session.needsRespawnForPermissions = true;
    }
  }

  setRuntime(sessionId: string, runtime: "pty" | "stream"): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.runtime === runtime) return false;
    session.runtime = runtime;
    session.info.runtime = runtime;
    setSessionPrefs(sessionId, { runtime });
    this.killProcess(session);
    this.emitInfoUpdated(session, sessionId);
    return true;
  }

  /** Set what this session sends out. Null clears it back to silent. */
  setNotifications(sessionId: string, notifications: SessionNotifications | null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (notifications === null) {
      session.notifications = undefined;
      session.info.notifications = undefined;
      setSessionPrefs(sessionId, { notifications: undefined });
    } else {
      session.notifications = notifications;
      session.info.notifications = notifications;
      setSessionPrefs(sessionId, { notifications });
    }
    this.emitInfoUpdated(session, sessionId);
    return true;
  }

  /** What notifySessionEvent needs about a session, in one place so both call
   *  sites cannot disagree about it — the job-run flag included. */
  private notifyContext(session: Session, sessionId: string): SessionNotifyContext {
    return {
      sessionId,
      name: session.info.name,
      cwd: session.info.cwd,
      notifications: session.notifications,
      isJobRun: getJobSessionIds().has(sessionId),
      issueKey: session.workflowContext?.issueKey,
    };
  }

  isBypassActive(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session?.permissionMode === "bypass";
  }

  setPlanMode(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.planMode = true;
    session.pendingPlanReminder = true;
    setSessionPrefs(sessionId, { planMode: true });
    // Kill process so it restarts without --allow-dangerously-skip-permissions,
    // which lets the CLI natively enforce plan mode tool restrictions.
    if (session.harnessProcess?.isAlive) {
      this.killProcess(session);
      session.info.status = "idle";
      session.emitter.emit("status", sessionId, "idle");
    }
    // Clear orphaned pending requests from the killed process
    this.dropAllPendingRequests(session, sessionId);
    this.emitSystem(session, sessionId, "__plan_state::on");
  }

  clearPlanMode(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session?.planMode) return;
    session.planMode = false;
    setSessionPrefs(sessionId, { planMode: false });
    // Kill process so it restarts with --allow-dangerously-skip-permissions,
    // restoring bypass capability for build mode.
    if (session.harnessProcess?.isAlive) {
      this.killProcess(session);
      session.info.status = "idle";
      session.emitter.emit("status", sessionId, "idle");
    }
    // Clear orphaned pending requests from the killed process
    this.dropAllPendingRequests(session, sessionId);
    this.emitSystem(session, sessionId, "__plan_state::off");
    // Re-sync the permission mode with the client so the selector reflects it
    // correctly after the plan-mode process is torn down.
    this.emitSystem(session, sessionId, `__perm_mode::${session.permissionMode}`);
  }

  isPlanModeActive(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session?.planMode ?? false;
  }

  setModel(sessionId: string, model: string, contextSize?: ContextSize): void {
    const session = this.sessions.get(sessionId);
    this.log(
      sessionId,
      `setModel: requested=${model} size=${contextSize ?? "(unspecified)"}, current=${session?.info.model} currentSize=${session?.info.contextSize ?? "(unset)"}, hasHarnessProcess=${!!session?.harnessProcess}`,
    );
    if (!session) return;

    const currentSize = session.info.contextSize ?? DEFAULT_CONTEXT_SIZE;
    const requestedSize = contextSize ?? currentSize;
    // Anthropic models constrain the size via the static table; a foreign
    // model constrains it via its (possibly curated) provider contextSizes.
    const resolvedSize = resolveContextSizeFor(model, requestedSize);
    // CLAUDE_CODE_DISABLE_1M_CONTEXT and CLAUDE_CODE_MAX_CONTEXT_TOKENS are
    // both applied at spawn, so any change to the window the CLI enforces
    // requires a restart to take effect.
    //
    // Comparing the ContextSize enum alone was not enough. A foreign model
    // carries its window in `contextLength`, not in the 200k/1m enum, so
    // switching between two models that both sit at the enum's default looked
    // unchanged and took the live-switch path below. The CLI then kept the
    // window it was spawned with while cockpit's gauge moved to the new
    // model's: seen live, a session switched onto a 128k model kept filling to
    // 439k, and when the upstream finally refused the prompt the CLI's
    // automatic compaction — which has to send that same oversized prompt —
    // failed too, reporting it as "there's an issue with the selected model".
    const nextWindow = this.resolveContextWindow(model, resolvedSize);
    const contextChanged = currentSize !== resolvedSize || nextWindow !== session.contextWindowSize;

    if (session.info.model === model && !contextChanged) {
      this.log(sessionId, `setModel: skipping (already ${model} with size ${resolvedSize})`);
      return;
    }

    session.info.model = model;
    session.info.contextSize = resolvedSize;
    session.modelSlots = { ...session.modelSlots, main: model, mainContext: resolvedSize };
    setSessionPrefs(sessionId, { model, contextSize: resolvedSize, modelSlots: session.modelSlots });

    // Auto is Anthropic-only. Switching onto a non-Anthropic model drops it back
    // to manual so the selector and the next spawn agree, rather than leaving a
    // stored "auto" the spawn would silently downgrade anyway.
    if (session.permissionMode === "auto" && !this.isAnthropicSession(session)) {
      this.setPermissionMode(sessionId, "manual");
    }

    const nextEntry = resolveModel(model);
    const coerced = nextEntry
      ? coerceEffort(session.thinkingLevel, nextEntry)
      : (() => {
          const levels = this.modelEffortLevels(model);
          if (levels.length === 0) return null;
          if (session.thinkingLevel === "off") return "off";
          if (levels.includes(session.thinkingLevel)) return session.thinkingLevel;
          return levels[levels.length - 1];
        })();
    const levelChanged = coerced !== null && coerced !== session.thinkingLevel;
    if (levelChanged) {
      session.thinkingLevel = coerced;
      setSessionPrefs(sessionId, { thinkingLevel: coerced });
      this.emitSystem(session, sessionId, `__thinking_level::${coerced}`);
    }

    if (session.harnessProcess?.writeControlRequest && !contextChanged) {
      this.log(sessionId, `setModel: sending control_request set_model=${model}`);
      session.harnessProcess.writeControlRequest({
        type: "control_request",
        request_id: `model-${Date.now()}`,
        request: { subtype: "set_model", model },
      });
      if (this.modelEffortLevels(model).length > 0) {
        session.harnessProcess.writeControlRequest({
          type: "control_request",
          request_id: `effort-${Date.now()}`,
          request: { subtype: "apply_flag_settings", settings: this.thinkingFlagSettings(session.thinkingLevel) },
        });
      } else if (isBuiltinCatalogProvider(this.slotProviderId(model))) {
        // A foreign session spawned with CLAUDE_CODE_ALWAYS_ENABLE_EFFORT
        // keeps its last effort setting across a live switch to a
        // non-reasoning model; shut thinking off explicitly.
        session.harnessProcess.writeControlRequest({
          type: "control_request",
          request_id: `effort-${Date.now()}`,
          request: { subtype: "apply_flag_settings", settings: this.thinkingFlagSettings("off") },
        });
      }
    } else {
      this.log(
        sessionId,
        `setModel: killing process (hasLiveControl=${!!session.harnessProcess?.writeControlRequest}, contextChanged=${contextChanged})`,
      );
      this.killProcess(session);
      session.queuedMessages.length = 0;
      session.queuePaused = false;
      session.info.status = "idle";
      session.emitter.emit("status", sessionId, "idle");
    }
    this.emitInfoUpdated(session, sessionId);
    session.contextWindowSize = nextWindow;
    const cur = session.contextUsage;
    // A conversation that is already larger than the model just chosen cannot
    // be rescued by the restart above: the CLI has to send the whole history to
    // compact it, and that request is the one the upstream refuses. Say so,
    // because the error the user would otherwise meet blames the model.
    if (cur && cur.used > nextWindow) {
      this.emitSystem(
        session,
        sessionId,
        `This conversation holds about ${Math.round(cur.used / 1000)}k tokens, more than this model's ${Math.round(nextWindow / 1000)}k window. ` +
          "It cannot compact its way back under, because compacting sends the whole conversation. Start a new session, or switch back to a model with a larger window.",
      );
    }
    if (cur) {
      // Assign, not just emit, or /context and a page that connects later
      // would go on being told the old window.
      const usage: ContextUsage = { used: cur.used, total: session.contextWindowSize };
      session.contextUsage = usage;
      session.emitter.emit("usage", sessionId, usage);
    }
  }

  /** Context gauge total: a model with a curated 200k/1m choice (Anthropic
   *  always, foreign models via the provider's contextSizeOverrides) follows
   *  the session's pick; other foreign catalog models carry a raw
   *  contextLength; the enum default covers the rest. */
  private resolveContextWindow(model: string | undefined, size: ContextSize): number {
    const resolved = model ? resolveProviderModel(model) : null;
    // A provider entry written before contextSizes existed has none: fall
    // through to its contextLength, and to the enum default when that is
    // absent too.
    if (resolved?.model.contextSizes?.includes(size)) return contextSizeToWindow(size);
    if (resolved?.model.contextLength && resolved.model.contextLength > 0) return resolved.model.contextLength;
    return contextSizeToWindow(size);
  }

  /** Provider id a slot value belongs to. A qualified prefix wins even when
   *  the model no longer resolves (e.g. delisted from the catalog) so scoping
   *  never silently reclassifies a foreign id as Anthropic. Unqualified ids
   *  and aliases resolve, defaulting to Anthropic. */
  private slotProviderId(modelId: string | undefined): string {
    if (!modelId) return "anthropic";
    const colon = modelId.indexOf(":");
    if (colon > 0 && getProvider(modelId.slice(0, colon))) return modelId.slice(0, colon);
    const resolved = resolveProviderModel(modelId);
    return resolved ? resolved.provider.id : "anthropic";
  }

  setModelSlot(sessionId: string, slot: "main" | "subagent" | "fast", modelId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const slots = { ...session.modelSlots };
    // W4: slots are scoped to one provider per session — a CLI process has one
    // base URL and one auth, and non-main slots are bare model ids sent to the
    // main provider's endpoint. A cross-provider main change clears the other
    // slots instead of carrying ids that would 404; a cross-provider non-main
    // set is refused outright.
    if (slot === "main") {
      if (this.slotProviderId(modelId) !== this.slotProviderId(slots.main)) {
        delete slots.subagent;
        delete slots.fast;
      }
    } else if (this.slotProviderId(modelId) !== this.slotProviderId(slots.main)) {
      smLog(sessionId, `setModelSlot: refused cross-provider ${slot} slot ${modelId} (main is ${slots.main ?? "default"})`);
      return;
    }
    slots[slot] = modelId;
    session.modelSlots = slots;
    setSessionPrefs(sessionId, { modelSlots: slots });

    if (slot === "main") {
      this.setModel(sessionId, modelId);
    } else {
      this.killProcess(session);
      session.queuedMessages.length = 0;
      session.queuePaused = false;
      session.info.status = "idle";
      session.emitter.emit("status", sessionId, "idle");
      this.emitInfoUpdated(session, sessionId);
    }
  }

  getModel(sessionId: string): string {
    return this.sessions.get(sessionId)?.info.model || "sonnet";
  }

  /**
   * Settings patch for the CLI's apply_flag_settings / settings file. "off"
   * disables thinking via alwaysThinkingEnabled (there is no --effort value for
   * it); any other level sets effort and ensures thinking is enabled.
   */
  private thinkingFlagSettings(level: ThinkingLevel): Record<string, unknown> {
    return level === "off" ? { alwaysThinkingEnabled: false } : { effort: level, alwaysThinkingEnabled: true };
  }

  setThinkingLevel(sessionId: string, level: ThinkingLevel): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.thinkingLevel === level) return;
    session.thinkingLevel = level;
    setSessionPrefs(sessionId, { thinkingLevel: level });

    const supportsEffort = this.modelEffortLevels(session.info.model).length > 0;
    if (session.harnessProcess?.writeControlRequest && supportsEffort) {
      session.harnessProcess.writeControlRequest({
        type: "control_request",
        request_id: `effort-${Date.now()}`,
        request: { subtype: "apply_flag_settings", settings: this.thinkingFlagSettings(level) },
      });
    } else if (!session.harnessProcess?.writeControlRequest) {
      this.killProcess(session);
      session.queuedMessages.length = 0;
      session.queuePaused = false;
      session.info.status = "idle";
      session.emitter.emit("status", sessionId, "idle");
    }
    this.emitSystem(session, sessionId, `__thinking_level::${level}`);
  }

  getThinkingLevel(sessionId: string): ThinkingLevel {
    return this.sessions.get(sessionId)?.thinkingLevel ?? "high";
  }

  sendControlRequest(sessionId: string, request: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const session = this.sessions.get(sessionId);
    const harnessProcess = session?.harnessProcess;
    if (!harnessProcess?.writeControlRequest) return Promise.reject(new Error("Session not connected"));

    const requestId = `ctrl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const msg = {
      type: "control_request",
      request_id: requestId,
      request,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        harnessProcess.cancelControlRequest?.(requestId);
        reject(new Error("Control request timed out"));
      }, timeoutMs);

      harnessProcess.writeControlRequest!(msg, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
  }

  async mcpStatus(sessionId: string): Promise<Record<string, unknown>> {
    return this.sendControlRequest(sessionId, { subtype: "mcp_status" });
  }

  async mcpToggle(sessionId: string, serverName: string, enabled: boolean): Promise<Record<string, unknown>> {
    const result = await this.sendControlRequest(sessionId, { subtype: "mcp_toggle", serverName, enabled });
    this.updateMcpServerStatus(sessionId, serverName, enabled ? "connected" : "disabled");
    return result;
  }

  async mcpReconnect(sessionId: string, serverName: string): Promise<Record<string, unknown>> {
    const result = await this.sendControlRequest(sessionId, { subtype: "mcp_reconnect", serverName });
    this.updateMcpServerStatus(sessionId, serverName, "connected");
    return result;
  }

  /**
   * A tool call that names an MCP tool the CLI does not have means its tool
   * list predates a server reload. Reconnect that server once, so its new
   * tools/list lands without restarting the session. Throttled per server: a
   * reconnect that still does not offer the tool must not loop on every call.
   */
  private refreshStaleMcpTools(sessionId: string, events: ParsedEvent[]): void {
    for (const event of events) {
      if (event.type !== "tool_result") continue;
      const match = /No such tool available: mcp__([A-Za-z0-9_.-]+)__/.exec(event.toolOutput ?? "");
      if (!match) continue;
      const server = match[1];
      if (server === "cockpit-config") continue;
      const key = `${sessionId}:${server}`;
      const now = Date.now();
      if (now - (this.mcpRefreshedAt.get(key) ?? 0) < 60_000) continue;
      this.mcpRefreshedAt.set(key, now);
      this.log(sessionId, `mcp tool miss on ${server}: reconnecting its tool list`);
      this.mcpReconnect(sessionId, server).catch((err) => {
        this.log(sessionId, `mcp reconnect after a tool miss failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  private updateMcpServerStatus(sessionId: string, serverName: string, status: string): void {
    const session = this.sessions.get(sessionId);
    if (!session?.initData) return;
    const servers = session.initData.mcpServers;
    const server = servers.find((s) => s.name === serverName);
    if (server) {
      server.status = status;
    }
    session.emitter.emit("init", sessionId, session.initData);
    setSessionPrefs(sessionId, { initData: session.initData });
  }

  getContextUsage(sessionId: string): ContextUsage | null {
    return this.sessions.get(sessionId)?.contextUsage ?? null;
  }

  hasQueuedMessage(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session ? session.queuedMessages.length > 0 : false;
  }

  getQueuedCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.queuedMessages.length ?? 0;
  }

  cancelQueuedMessage(sessionId: string): string | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.queuedMessages.length === 0) return null;
    const last = session.queuedMessages.pop()!;
    // Don't emit here — the ws-handler sends the response with cancelledText.
    // Emitting would cause a duplicate session:queued without cancelledText,
    // which can race and prevent the text from being restored to the input.
    return last.text;
  }

  deleteQueuedMessage(sessionId: string, messageId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const idx = session.queuedMessages.findIndex((m) => m.id === messageId);
    if (idx === -1) return false;
    session.queuedMessages.splice(idx, 1);
    return true;
  }

  editQueuedMessage(sessionId: string, messageId: string): string | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const idx = session.queuedMessages.findIndex((m) => m.id === messageId);
    if (idx === -1) return null;
    const removed = session.queuedMessages.splice(idx, 1)[0];
    return removed.text;
  }

  pauseQueue(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.queuePaused = true;
  }

  resumeQueue(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.queuePaused = false;
    this.flushQueuedMessage(session, sessionId);
  }

  getQueuedMessages(sessionId: string): Array<{ id: string; text: string }> {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    return session.queuedMessages.map((m) => ({ id: m.id, text: m.text }));
  }

  isQueuePaused(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.queuePaused ?? false;
  }

  /** `midTurn` marks a sent message the CLI took into its own queue mid-turn,
   *  which Claude has not read yet. */
  onQueued(id: string, listener: (count: number, sentText?: string, midTurn?: boolean) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = (_sessionId: string, count: number, sentText?: string, midTurn?: boolean) => listener(count, sentText, midTurn);
    session.emitter.on("queued", handler);
    return () => session.emitter.off("queued", handler);
  }

  /** Send what waited for a /compact, now that the CLI is ready for it. A
   *  no-op if the user interrupted (queuePaused) or cleared the queue since. */
  private flushAfterCompact(session: Session, sessionId: string, on: "transcript" | "timeout"): void {
    if (!session.pendingCompactFlush) return;
    session.pendingCompactFlush = false;
    logDiag(sessionId, `compact:flush-on-${on}`, { queued: session.queuedMessages.length });
    this.flushQueuedMessage(session, sessionId);
  }

  private flushQueuedMessage(session: Session, sessionId: string): void {
    if (session.queuePaused) return;
    if (session.queuedMessages.length === 0) return;
    const next = session.queuedMessages.shift()!;
    session.emitter.emit("queued", sessionId, session.queuedMessages.length, next.text);
    this.sendMessage(sessionId, next.text, next.images, next.documents);
  }

  onUsage(id: string, listener: (usage: ContextUsage) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = (_sessionId: string, usage: ContextUsage) => listener(usage);
    session.emitter.on("usage", handler);
    return () => session.emitter.off("usage", handler);
  }

  /**
   * The background tasks last reported for a session, for replay on connect.
   *
   * Without this a reload had nothing to go on: the transcript records an async
   * agent's tool use as done the moment it launches, so the client guessed from
   * whether the session was mid-turn and showed a running agent as finished
   * until the next Stop or subagent hook arrived with a real list — the ~10s
   * flip where the agent card's spinner vanished and then came back.
   */
  getBackgroundTasks(sessionId: string): BackgroundTask[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    // The runtime's own list wins on what is running: it is fed by the CLI's
    // background_tasks, which keeps an agent visible after the turn that
    // launched it ended, where the remembered list can be stale or empty.
    return reconcileBackgroundTasks(session.backgroundTasks, session.harnessProcess?.getRunningTaskIds?.() ?? []);
  }

  /** Claude's own state for a live session, for a page that connects later or
   *  the REST route. Empty when there is no live PTY. */
  getProgramStatus(sessionId: string): ProgramStatusSnapshot {
    const session = this.sessions.get(sessionId);
    if (!session?.harnessProcess?.isAlive) return emptyProgramStatus();
    return session.programStatus ?? emptyProgramStatus();
  }

  /** How long the running turn has gone since its user message was delivered,
   *  for a page that connects mid-turn. Undefined when the session is idle, or
   *  when no message was delivered by this process (a restart mid-turn): the
   *  page then falls back to timing from the messages it has. */
  getTurnElapsedMs(sessionId: string): number | undefined {
    const session = this.sessions.get(sessionId);
    if (session?.info.status !== "running" || session.turnStartedAt === undefined) return undefined;
    return Math.max(0, Date.now() - session.turnStartedAt);
  }

  /** Keep the session's task list in step with what is being emitted, so a
   *  client connecting later can be handed the same picture. task_sync carries
   *  the whole list (an empty one means nothing is running); task_update carries
   *  one task, which may be new. */
  private rememberBackgroundTasks(session: Session, event: ParsedEvent): void {
    if (event.type === "task_sync" && Array.isArray(event.tasks)) {
      // A sync is authoritative for what is running, never for an outcome: the
      // CLI's own list is where an agent that finished is simply absent, so a
      // stored terminal row must survive both omission and being listed
      // running. Only a stored running row follows the sync.
      const finished = new Map(session.backgroundTasks.filter((t) => survivesTaskSync(t.status)).map((t) => [t.taskId, t] as const));
      const merged = event.tasks.map((task): BackgroundTask => {
        const held = finished.get(task.taskId) ?? [...finished.values()].find((t) => t.toolUseId === task.taskId);
        if (!held) {
          return { ...task, status: task.status === "progress" ? "running" : task.status };
        }
        // The sync carries none of the outcome, activity, timing or usage
        // fields; what the row last knew about the agent comes from the held
        // row.
        return {
          ...task,
          // The notification's launching tool use id is what joins the row to
          // the transcript's Agent card; the sync only knows the agent id.
          toolUseId: held.toolUseId,
          status: held.status,
          title: held.title ?? task.title,
          description: held.description || task.description,
          activity: held.activity,
          summary: held.summary,
          startedAt: held.startedAt,
          lastActivityAt: held.lastActivityAt,
          blockedKind: held.blockedKind,
          tokens: held.tokens,
          toolUses: held.toolUses,
          durationMs: held.durationMs,
        };
      });
      const kept = [...finished.values()].filter(
        (held) => !event.tasks?.some((task) => task.taskId === held.taskId || task.taskId === held.toolUseId),
      );
      session.backgroundTasks = capBackgroundTasks([...merged, ...kept]);
      return;
    }
    if (event.type !== "task_update" || !event.taskInfo) return;
    const info = event.taskInfo;
    // Mirror the mapping ws-handler applies on the way out, so a replayed task
    // is identical to the one a client already connected would have received.
    // "progress" is an activity line on a task that is still running.
    const isProgress = info.status === "progress";
    const existing = session.backgroundTasks.find((t) => t.taskId === info.taskId);
    // Presence matters for activity: "" is the row's current tool clearing,
    // while an omitted field is an update that says nothing about it. The same
    // holds for summary, which a terminal notification may deliberately empty.
    const hasActivity = Object.hasOwn(info, "activity");
    const hasBlockedKind = Object.hasOwn(info, "blockedKind");
    // A child can keep working while its own request waits (a second tool in
    // the same message, say), and those activity updates say "running". Only
    // the request's resolution may take the row off blocked.
    const mappedStatus = info.status === "progress" ? "running" : info.status;
    const holdBlocked = existing?.status === "blocked" && mappedStatus === "running" && info.clearBlocked !== true;
    const task: BackgroundTask = {
      taskId: info.taskId,
      // A task notification supplies the launching tool use id, the id the
      // transcript's Agent tool use is keyed by; a later hook update must not
      // throw that join away.
      toolUseId: existing?.toolUseId || info.toolUseId,
      status: holdBlocked ? "blocked" : mappedStatus,
      title: (isProgress ? info.title || undefined : info.title || info.description) || existing?.title,
      description: info.description || existing?.description || "",
      activity: isProgress ? info.description : hasActivity ? info.activity || undefined : existing?.activity,
      summary: info.summary !== undefined ? info.summary : existing?.summary,
      startedAt: info.startedAt ?? existing?.startedAt,
      lastActivityAt: info.lastActivityAt ?? existing?.lastActivityAt,
      blockedKind: holdBlocked ? existing?.blockedKind : hasBlockedKind ? info.blockedKind : existing?.blockedKind,
      tokens: info.tokens !== undefined ? info.tokens : existing?.tokens,
      toolUses: info.toolUses !== undefined ? info.toolUses : existing?.toolUses,
      durationMs: info.durationMs !== undefined ? info.durationMs : existing?.durationMs,
    };
    const rest = session.backgroundTasks.filter((t) => t.taskId !== task.taskId);
    session.backgroundTasks = capBackgroundTasks([...rest, task]);
    // A child that died cannot still be waiting on an answer. Its row is
    // stored first, so dropping the request cannot unblock it back to running.
    if (task.status === "failed" || task.status === "killed") {
      this.dropPendingRequestsForAgent(session, task.taskId);
    }
  }

  /** Fold the transcript's task notifications into the remembered list.
   *
   *  This is the CLI's own completion report, and the only source that carries
   *  a finished agent's summary and usage. The watcher re-reads the same tail
   *  on every write, so the per-task `at` watermark is what keeps a repeated
   *  notice from re-completing a row that has since resumed. A notice older
   *  than the latest user message belongs to a cleared turn and is ignored;
   *  that keeps a server restart (which loses the in-memory watermark) from
   *  resurrecting a finished row from the transcript tail. */
  private applyTaskNotifications(session: Session, sessionId: string, notifications: TaskNotification[], lastUserTurnAt?: number): void {
    for (const note of notifications) {
      // The notice is proof the agent existed, even when it is too old to
      // apply: it clears Phase 2's launch-never-started expectation.
      session.harnessProcess?.noteAgentEvidence?.(note.taskId);
      // An undated notice (at 0) is not evidence it predates the turn.
      if (lastUserTurnAt !== undefined && lastUserTurnAt > 0 && note.at > 0 && note.at < lastUserTurnAt) continue;
      const appliedAt = session.taskNotificationAt.get(note.taskId);
      if (appliedAt !== undefined && note.at <= appliedAt) continue;
      session.taskNotificationAt.set(note.taskId, note.at);
      logDiag(sessionId, "task:notification", {
        taskId: note.taskId,
        status: note.status,
        tokens: note.tokens,
        toolUses: note.toolUses,
        durationMs: note.durationMs,
      });

      const existing = session.backgroundTasks.find(
        (t) => t.taskId === note.taskId || t.taskId === note.toolUseId || t.toolUseId === note.taskId || t.toolUseId === note.toolUseId,
      );
      // A notice with no <tool-use-id> falls back to the task id; it must not
      // throw away the launching tool use id an earlier notice supplied.
      const noticeToolUseId = note.toolUseId === note.taskId && existing ? existing.toolUseId : note.toolUseId;
      const task: BackgroundTask = {
        taskId: existing?.taskId ?? note.taskId,
        // The notification names the launching Agent tool use, which is the id
        // the transcript's tool use joins on; keep it so a page can fold the
        // row into the card instead of listing the agent twice.
        toolUseId: noticeToolUseId,
        status: note.status,
        title: existing?.title ?? "Agent",
        description: existing?.description || note.summary || "Agent",
        activity: existing?.activity,
        summary: note.summary ?? existing?.summary,
        startedAt: existing?.startedAt,
        lastActivityAt: existing?.lastActivityAt,
        tokens: note.tokens ?? existing?.tokens,
        toolUses: note.toolUses ?? existing?.toolUses,
        durationMs: note.durationMs ?? existing?.durationMs,
      };
      const changed =
        !existing ||
        existing.toolUseId !== task.toolUseId ||
        existing.status !== task.status ||
        existing.title !== task.title ||
        existing.description !== task.description ||
        existing.summary !== task.summary ||
        existing.tokens !== task.tokens ||
        existing.toolUses !== task.toolUses ||
        existing.durationMs !== task.durationMs;
      const dead = note.status === "failed" || note.status === "killed";
      if (existing) {
        if (!changed) {
          if (dead) this.dropPendingRequestsForAgent(session, task.taskId);
          continue;
        }
        session.backgroundTasks = session.backgroundTasks.map((t) => (t === existing ? task : t));
      } else {
        session.backgroundTasks.push(task);
      }
      session.emitter.emit("event", sessionId, {
        type: "task_update",
        taskInfo: {
          taskId: task.taskId,
          toolUseId: task.toolUseId,
          status: task.status,
          title: task.title,
          description: task.description,
          ...(task.activity !== undefined ? { activity: task.activity } : {}),
          ...(task.summary !== undefined ? { summary: task.summary } : {}),
          ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
          ...(task.lastActivityAt !== undefined ? { lastActivityAt: task.lastActivityAt } : {}),
          ...(task.tokens !== undefined ? { tokens: task.tokens } : {}),
          ...(task.toolUses !== undefined ? { toolUses: task.toolUses } : {}),
          ...(task.durationMs !== undefined ? { durationMs: task.durationMs } : {}),
        },
      });
      // A dead child's request can no longer be answered.
      if (dead) this.dropPendingRequestsForAgent(session, task.taskId);
    }
    session.backgroundTasks = capBackgroundTasks(session.backgroundTasks);
    // LRU by `at`, like the other task collections, so a long-lived session
    // cannot grow the watermark without bound.
    if (session.taskNotificationAt.size > TASK_NOTIFICATION_CAP) {
      const oldest = [...session.taskNotificationAt.entries()].sort((a, b) => a[1] - b[1]);
      for (const [id] of oldest.slice(0, session.taskNotificationAt.size - TASK_NOTIFICATION_CAP)) {
        session.taskNotificationAt.delete(id);
      }
    }
  }

  /**
   * Apply the transcript's newest `system/agents_killed` marker.
   *
   * The first read after a spawn is the baseline: a marker already in the tail
   * belongs to an earlier process, and the agents this one has started must
   * not be killed by it. A genuinely newer marker means every agent running at
   * that moment is gone.
   */
  private applyAgentsKilled(session: Session, sessionId: string, agentsKilledAt: number | undefined): void {
    if (session.agentsKilledBaselinePending) {
      session.agentsKilledBaselinePending = false;
      session.agentsKilledAt = agentsKilledAt;
      return;
    }
    if (agentsKilledAt === undefined) return;
    if (session.agentsKilledAt !== undefined && agentsKilledAt <= session.agentsKilledAt) return;
    this.markAgentsKilled(session, sessionId, agentsKilledAt);
  }

  /**
   * Every background agent was killed. CLI 2.1.326's marker names no ids, so
   * the runtime's running set is the only list: mark those rows killed, drop
   * their requests, clear the runtime's set and tell every page. The runtime's
   * own `__agents::0` report takes the sidebar count to zero.
   */
  private markAgentsKilled(session: Session, sessionId: string, at: number): void {
    session.agentsKilledAt = at;
    const running = session.harnessProcess?.getRunningTaskIds?.() ?? [];
    logDiag(sessionId, "task:agents-killed", { at, running: running.length });
    // The runtime's set and any launch expectation go even when it lists
    // nothing: an expectation armed for an agent this kill cancelled must not
    // fail a spurious row when its window closes. Clearing an already-empty
    // set is a no-op.
    session.harnessProcess?.markAgentsKilled?.();
    if (running.length === 0) return;
    const ids = new Set(running);
    let changed = false;
    session.backgroundTasks = session.backgroundTasks.map((task) => {
      if (!ids.has(task.taskId) && !ids.has(task.toolUseId)) return task;
      // A row that already finished has an outcome; the marker cannot improve
      // it and must not overwrite it.
      if (isTerminalTaskStatus(task.status)) return task;
      changed = true;
      return { ...task, status: "killed", activity: undefined };
    });
    if (changed) session.emitter.emit("event", sessionId, { type: "task_sync", tasks: [...session.backgroundTasks] });
    for (const agentId of ids) this.dropPendingRequestsForAgent(session, agentId);
  }

  /** A real user turn closes the previous one: finished rows clear. Engine
   *  nudges and queue flushes do not come through here. */
  private clearFinishedTasks(session: Session, sessionId: string): void {
    const finished = session.backgroundTasks.filter((t) => isTerminalTaskStatus(t.status));
    if (finished.length === 0) return;
    session.backgroundTasks = session.backgroundTasks.filter((t) => !isTerminalTaskStatus(t.status));
    session.emitter.emit("event", sessionId, {
      type: "task_sync",
      tasks: [...session.backgroundTasks],
      clearFinished: true,
    });
  }

  getInitData(sessionId: string): InitData | undefined {
    return this.sessions.get(sessionId)?.initData || getSessionPrefs(sessionId)?.initData;
  }

  setInitData(sessionId: string, data: InitData): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // Merge with existing init data so system/init and initialize
    // control_response complement each other.
    // Also fall back to session-prefs so data survives server restarts.
    const prev = session.initData || getSessionPrefs(sessionId)?.initData;
    session.initData = {
      slashCommands: data.slashCommands.length > 0 ? data.slashCommands : prev?.slashCommands || [],
      skills: data.skills.length > 0 ? data.skills : prev?.skills || [],
      agents: data.agents.length > 0 ? data.agents : prev?.agents || [],
      version: data.version || prev?.version || "",
      model: data.model || prev?.model || "",
      mcpServers: data.mcpServers.length > 0 ? data.mcpServers : prev?.mcpServers || [],
      models: data.models || prev?.models,
      account: data.account || prev?.account,
      commands: data.commands || prev?.commands,
    };
    session.emitter.emit("init", sessionId, session.initData);
    setSessionPrefs(sessionId, { initData: session.initData });
    if (session.initData.mcpServers.length > 0) {
      saveMcpServerCache(this.getKnownMcpServers());
    }
  }

  onInit(id: string, listener: (data: InitData) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = (_sessionId: string, data: InitData) => listener(data);
    session.emitter.on("init", handler);
    return () => session.emitter.off("init", handler);
  }

  private extractUsage(session: Session, sessionId: string, line: string): void {
    try {
      const raw = JSON.parse(line.trim());

      if (raw.type !== "assistant" || !raw.message?.usage) return;
      // Skip synthetic responses (e.g. /context) that have all-zero usage
      if (raw.message.model === "<synthetic>") return;
      const u = raw.message.usage;
      const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      // Only move the gauge on a real reading. An interrupted/cancelled turn
      // emits an all-zero usage block; setting it would wipe the gauge to 0.
      if (used > 0) {
        const usage: ContextUsage = { used, total: session.contextWindowSize };
        session.contextUsage = usage;
        // JOB-DEBUG: context trajectory, to correlate a teardown with the auto-compact threshold.
        logDiag(sessionId, "sm:usage", {
          used,
          total: session.contextWindowSize,
          pct: Math.round((used / session.contextWindowSize) * 100),
          compacting: session.compacting,
        });
        session.emitter.emit("usage", sessionId, usage);
      }
    } catch {
      // not valid JSON, ignore
    }
  }

  private killProcess(session: Session): void {
    if (session.harnessProcess) {
      const handle = session.harnessProcess;
      session.harnessProcess = null;
      handle.kill("session_reset");
      // The exit cleanup skips a process killed here, so clear its status now.
      this.clearProgramStatus(session, session.info.id);
    }
    // The exit cleanup skips a process killed here, so the TUI button's state
    // is cleared here too.
    this.setProcessAlive(session, session.info.id, false);
    // The process and every hook bridge it held are gone, so a request it was
    // waiting on can no longer be answered. A child's request can now be
    // pending while the session is idle, so this is not only a mid-turn case.
    this.dropAllPendingRequests(session, session.info.id);
    // The exit handler skips a process killed here, so the mode it reported is
    // forgotten now. Otherwise the page would show it until the next process
    // reports, and a mode change that respawns would read as a mismatch.
    if (session.cliPermissionMode !== undefined) {
      session.cliPermissionMode = undefined;
      this.emitSystem(session, session.info.id, "__cli_perm_mode::");
    }
    // A kill ends any in-flight spawn, so clear the ensureProcess guard now. A
    // deliberate kill-then-respawn (settings change, /clear, restart) must not
    // be blocked until the dying runtime's start() promise happens to settle.
    session.spawning = false;
    if (session.compacting || session.autoCompacting) this.cancelCompaction(session, session.info.id, "kill");
  }

  /** The compaction in flight will not finish, so nothing was compacted: drop
   *  the flag and tell the page. A PostCompact arriving later finds the flag
   *  down and does nothing. */
  private cancelCompaction(session: Session, sessionId: string, reason: "interrupt" | "kill" | "exit"): void {
    logDiag(sessionId, "compact:cancelled", { reason });
    session.compacting = false;
    session.autoCompacting = false;
    this.emitSystem(session, sessionId, "__compact::cancelled");
  }

  /** A compaction the CLI started by itself is not holding the turn up: the
   *  turn moved on, or ended, with the summary still being written. Stop
   *  showing it. Its PostCompact says when it takes effect, if it does. */
  private leaveAutoCompaction(session: Session, sessionId: string): void {
    logDiag(sessionId, "compact:in-background");
    session.autoCompacting = false;
    this.emitSystem(session, sessionId, "__compact::background");
  }

  /** The gauge after a compaction, until the next turn gives a real reading. */
  private estimatePostCompactUsage(session: Session, sessionId: string): void {
    const estimate: ContextUsage = { used: Math.round(session.contextWindowSize * 0.1), total: session.contextWindowSize };
    session.contextUsage = estimate;
    session.emitter.emit("usage", sessionId, estimate);
  }

  private emitSystem(session: Session, sessionId: string, text: string): void {
    session.emitter.emit("system", sessionId, text);
  }

  /**
   * Sonnet 4.6 was asked for 1M but the account has no usage credits. Drop the
   * session to 200K so it stops erroring on every turn, and tell the user why.
   */
  private handle1mCreditsUnavailable(session: Session, sessionId: string): void {
    logDiag(sessionId, "1m:credits-required", { model: session.info.model });
    if (session.info.contextSize !== "200k") {
      session.info.contextSize = "200k";
      session.contextWindowSize = contextSizeToWindow("200k");
      session.modelSlots = { ...session.modelSlots, mainContext: "200k" };
      setSessionPrefs(sessionId, { contextSize: "200k", modelSlots: session.modelSlots });
      this.emitInfoUpdated(session, sessionId);
      const cur = session.contextUsage;
      if (cur) {
        const usage: ContextUsage = { used: cur.used, total: session.contextWindowSize };
        session.contextUsage = usage;
        session.emitter.emit("usage", sessionId, usage);
      }
    }
    this.emitSystem(
      session,
      sessionId,
      "Sonnet 4.6's 1M context needs usage credits (claude.ai/settings/usage), which aren't enabled, so this session dropped to 200K. Enable credits and reselect 1M, or turn off \"1M for Sonnet\" in settings.",
    );
  }

  private notifyAgentsChanged(session: Session, sessionId: string, count: number): void {
    if (session.info.agentCount === count) return;
    session.info.agentCount = count;
    this.touchSession(session);
    session.emitter.emit("agents", sessionId, count);
  }

  /** Store a `__program_status::<json>` snapshot from the PTY runtime and tell
   *  every open page, deduped so a repeated report is not re-sent. */
  private applyProgramStatus(session: Session, sessionId: string, json: string): void {
    let parsed: { root?: ProgramStatusSnapshot["root"]; children?: ProgramStatusSnapshot["children"] };
    try {
      parsed = JSON.parse(json);
    } catch {
      logDiag(sessionId, "sm:program-status-bad-json", { length: json.length });
      return;
    }
    const snapshot: ProgramStatusSnapshot = {
      root: parsed?.root ?? null,
      children: Array.isArray(parsed?.children) ? parsed.children : [],
    };
    if (JSON.stringify(session.programStatus ?? null) === JSON.stringify(snapshot)) return;
    session.programStatus = snapshot;
    session.emitter.emit("program_status", sessionId, snapshot);
  }

  /** The PTY is gone, so its status is too. Emits the empty snapshot a client
   *  needs to clear a blocked dot. */
  private clearProgramStatus(session: Session, sessionId: string): void {
    session.programStatus = undefined;
    session.emitter.emit("program_status", sessionId, emptyProgramStatus());
  }

  private notifyPendingChanged(session: Session, sessionId: string): void {
    const count = session.pendingRequests.size;
    if (session.info.pendingRequestCount === count) return;
    session.info.pendingRequestCount = count;
    this.touchSession(session);
    session.emitter.emit("pending", sessionId, count);
  }

  private applyProcessedResult(session: Session, sessionId: string, result: import("./stream-processor").ProcessedResult): void {
    const eventTypes = result.emit.map((e) => e.type).join(", ");
    if (eventTypes) {
      console.log(
        `[sm] applyProcessedResult for ${sessionId.slice(0, 8)}: events=[${eventTypes}], statusChange=${result.statusChange ?? "none"}, currentStatus=${session.info.status}`,
      );
    }
    for (const msg of result.intermediateMessages) {
      session.emitter.emit("event", sessionId, { type: "message_done", message: msg } as ParsedEvent);
      if (msg.toolUses.some((t: ToolUse) => t.name === "Agent")) {
        this.loadAgentChildren(session, sessionId, msg.id, session.info.cwd);
      }
    }

    let turnContinues = false;
    for (const sysMsg of result.systemMessages) {
      if (sysMsg === TURN_CONTINUES) {
        turnContinues = true;
        continue;
      }
      if (sysMsg === "__tool_use_start" || sysMsg === "__turn_start") {
        session.info.status = "running";
        console.log(`[sm] emit status running (via ${sysMsg.slice(2)}) for ${sessionId.slice(0, 8)} (runtime=${session.runtime})`);
        session.emitter.emit("status", sessionId, "running");
        continue;
      }
      if (sysMsg.startsWith("__agents::")) {
        this.notifyAgentsChanged(session, sessionId, Number(sysMsg.slice("__agents::".length)) || 0);
        continue;
      }
      if (sysMsg.startsWith("__program_status::")) {
        this.applyProgramStatus(session, sessionId, sysMsg.slice("__program_status::".length));
        continue;
      }
      if (sysMsg.startsWith(REQUEST_SETTLED)) {
        // Answered in the terminal, so its card has nothing left to decide.
        this.dropPendingRequest(session, sessionId, sysMsg.slice(REQUEST_SETTLED.length));
        continue;
      }
      if (sysMsg.startsWith("__compact::hook_start")) {
        const auto = sysMsg === "__compact::hook_start::auto";
        // One the CLI starts by itself shows only during a turn: it compacts a
        // long-idle conversation too, which nobody is waiting on.
        const shows = auto ? session.info.status === "running" && !session.autoCompacting : true;
        if (shows && !session.compacting) {
          logDiag(sessionId, "compact:hook-start", { auto });
          session.compacting = !auto;
          session.autoCompacting = auto;
          session.compactRequestedAt = Date.now();
          this.emitSystem(session, sessionId, "__compact::start");
        }
        continue;
      }
      if (sysMsg.startsWith("__compact::hook_done")) {
        const auto = sysMsg === "__compact::hook_done::auto";
        // A /compact that was cancelled meanwhile has nothing to report. One
        // the CLI started takes effect here, still showing or not.
        const counts = auto ? !session.compacting : session.compacting;
        if (counts) {
          // A compaction is not a turn ending. The CLI auto-compacts mid-turn
          // when the context fills and then resumes the same turn on its own.
          // Reporting idle for that made the job scheduler mark the run a
          // success and destroySession the PTY 1ms after PostCompact — 9ms
          // before the CLI had even flushed the compacted transcript — so both
          // the compaction and the rest of the turn were lost. Only a manual
          // /compact has no turn to resume; the real end of an auto-compacted
          // turn still arrives later as a Stop hook, i.e. message_done.
          logDiag(sessionId, "compact:hook-done", { auto });
          session.compacting = false;
          session.autoCompacting = false;
          this.emitSystem(session, sessionId, "__compact::done");
          this.estimatePostCompactUsage(session, sessionId);
          if (!auto) {
            session.info.status = "idle";
            session.emitter.emit("status", sessionId, "idle");
            // A queued message must NOT be typed at this instant: the CLI is
            // still rendering the compaction and writing its transcript, so the
            // REPL swallows the keystrokes and sendUserText's transcript-growth
            // confirmation false-positives on the compaction's own lines (the
            // resend loop then never retries — the message is silently lost).
            // Defer to onTranscriptUpdate, which fires once the compaction has
            // landed. An empty queue just flushes to a no-op as before.
            if (session.queuedMessages.length > 0) {
              logDiag(sessionId, "compact:defer-flush", { queued: session.queuedMessages.length });
              session.pendingCompactFlush = true;
              // Nothing says a transcript update must follow, and the message
              // would wait for ever if one did not.
              const asked = session.compactRequestedAt;
              setTimeout(() => {
                if (this.sessions.get(sessionId) !== session || session.compactRequestedAt !== asked) return;
                this.flushAfterCompact(session, sessionId, "timeout");
              }, COMPACT_FLUSH_TIMEOUT_MS).unref?.();
            } else {
              this.flushQueuedMessage(session, sessionId);
            }
          }
        }
        continue;
      }
      const permModePrefix = "__permission_mode::";
      if (sysMsg.startsWith(permModePrefix)) {
        const mode = sysMsg.slice(permModePrefix.length);
        if (mode === "plan" && !session.planMode) {
          session.planMode = true;
          setSessionPrefs(sessionId, { planMode: true });
          this.emitSystem(session, sessionId, "__plan_state::on");
        } else if (mode !== "plan" && session.planMode) {
          session.planMode = false;
          setSessionPrefs(sessionId, { planMode: false });
          session.needsRespawnForPermissions = true;
          this.emitSystem(session, sessionId, "__plan_state::off");
        }
      } else if (sysMsg.startsWith("__cli_perm_mode::")) {
        session.cliPermissionMode = sysMsg.slice("__cli_perm_mode::".length) || undefined;
        this.emitSystem(session, sessionId, sysMsg);
      } else {
        this.emitSystem(session, sessionId, sysMsg);
      }
    }

    for (const errMsg of result.errors) {
      session.emitter.emit("error", sessionId, errMsg);
    }

    // After exiting plan mode the CLI process is killed and respawned with the
    // correct --permission-mode flag (see needsRespawnForPermissions). Between
    // the plan exit and the message_done that triggers the respawn, the old
    // process may still send permission_request events. The server auto-approves
    // these so the CLI isn't blocked, but we must also suppress the events from
    // reaching the UI -- otherwise the user sees phantom permission prompts that
    // don't actually gate anything.
    const bypassedRequestIds = new Set<string>();
    for (const pa of result.permissionActions) {
      if (pa.type === "auto_approve") {
        this.respondToPermission(sessionId, pa.requestId, true, pa.rawToolInput, undefined, undefined, "cockpit");
      } else if (pa.type === "auto_deny") {
        this.respondToPermission(sessionId, pa.requestId, false, undefined, undefined, pa.denyReason, "cockpit");
      } else if (session.cockpitAgent && pa.toolName !== "AskUserQuestion" && !AGENT_PROMPTED_TOOLS.has(pa.toolName)) {
        const tool = pa.toolName;
        const isReadOnlyBuiltin = ["Read", "Grep", "Glob"].includes(tool);
        const cockpitPrefix = "mcp__cockpit-config__";
        const isCockpitTool = tool.startsWith(cockpitPrefix);
        const cockpitAction = isCockpitTool ? tool.slice(cockpitPrefix.length).split("_")[0] : "";
        const isCockpitRead = isCockpitTool && (cockpitAction === "list" || cockpitAction === "get");
        const isCockpitWrite = isCockpitTool && !isCockpitRead;
        logDiag(sessionId, "cockpit-agent:permission", {
          toolName: tool,
          decision: isReadOnlyBuiltin || isCockpitRead ? "auto_approve" : isCockpitWrite ? "proposal" : "auto_deny",
        });

        if (isReadOnlyBuiltin || isCockpitRead) {
          this.respondToPermission(sessionId, pa.requestId, true, pa.rawToolInput, undefined, undefined, "cockpit");
        } else if (isCockpitWrite) {
          const suffix = tool.replace("mcp__cockpit-config__", "");
          const parts = suffix.split("_");
          const action = parts[0];
          const domain = parts.slice(1).join("_");
          // Every job tool, not just update/delete: run_job and stop_job used to
          // render as a bare uuid on the approval card.
          const displayName = domain === "job" ? describeJobTargets(pa.rawToolInput, (id) => getJob(id)?.name) : undefined;
          const idNames = proposalIdNames(pa.rawToolInput);
          session.pendingRequests.set(pa.requestId, {
            type: "permission",
            requestId: pa.requestId,
            toolName: pa.toolName,
            toolInput: pa.toolInput || "",
            rawToolInput: pa.rawToolInput,
            configProposal: {
              toolName: tool,
              domain,
              action,
              ...(displayName ? { displayName } : {}),
              ...(idNames ? { idNames } : {}),
            },
          });
          this.notifyPendingChanged(session, sessionId);
        } else {
          this.respondToPermission(
            sessionId,
            pa.requestId,
            false,
            undefined,
            undefined,
            "This tool is not available in the cockpit assistant",
            "cockpit",
          );
        }
        // Reached by the assistant only for AGENT_PROMPTED_TOOLS, so bypass
        // covers its tool calls without touching the config-write proposal
        // cards, which the branch above still handles.
        // interactiveOnly (TUI-only dialogs) rides the same bypass
        // auto-approve by user decision (2026-08-08): bypass ON is the user's
        // standing yes, so cockpit presses the dialog's Yes for them (the
        // respond path answers those with PTY keystrokes). With bypass off
        // they fall through to a real UI dialog like everything else.
        // Plan mode used to sit in this condition too, which meant a session
        // already in bypass got a card for every tool once it started planning
        // — and "Bypass All" on that card is a no-op when bypass is already on,
        // so there was no way to stop them. It protected nothing: the CLI
        // enforces plan mode itself and refuses an edit before any hook fires
        // (tests/integration/plan-mode-permissions.spec.ts), so a request that
        // reaches cockpit in plan mode is one the CLI had already judged
        // plan-safe. Approving it by hand was the only thing the gate bought.
        // Bypass answers ordinary tool calls, never one whose yes would widen the
        // sandbox (see widensSandbox): those always reach the user.
      } else if (
        session.permissionMode === "bypass" &&
        !ALWAYS_ASK_TOOLS.has(pa.toolName) &&
        !widensSandbox(pa.toolName, pa.rawToolInput)
      ) {
        this.respondToPermission(sessionId, pa.requestId, true, pa.rawToolInput, undefined, undefined, "bypass");
        bypassedRequestIds.add(pa.requestId);
      } else {
        const plan = pa.toolName === "ExitPlanMode" ? planFromRequest(pa.rawToolInput) : {};
        const reqType = pa.toolName === "AskUserQuestion" ? "question" : "permission";
        const agent = requestAgentOf(pa);
        session.pendingRequests.set(pa.requestId, {
          type: reqType,
          requestId: pa.requestId,
          toolName: pa.toolName,
          toolInput: pa.toolInput || "",
          rawToolInput: pa.rawToolInput,
          permissionSuggestions: pa.permissionSuggestions,
          planFilePath: plan.planFilePath,
          planContent: plan.planContent,
          planVersion: rememberSessionPlan(sessionId, pa.requestId, plan),
          ...(agent ? { agent, blockedKind: reqType } : {}),
        });
        this.notifyPendingChanged(session, sessionId);
        // A child that raised the request is blocked on it: its row says so
        // while the card is up, so the Background Tasks list and the card
        // agree about who is waiting.
        if (agent) this.blockAgentTask(session, sessionId, agent, reqType);
        // Everything above this point answered itself, so a request arriving
        // here is one the user actually has to deal with.
        notifySessionEvent(this.notifyContext(session, sessionId), reqType, {
          requestId: pa.requestId,
          toolName: pa.toolName,
          input: pa.toolInput || "",
          ...(agent ? { agent } : {}),
        });
      }
    }

    if (result.compactDone) {
      session.compacting = false;
      this.emitSystem(session, sessionId, "__compact::done");
      this.estimatePostCompactUsage(session, sessionId);
    }

    if (result.emit.length > 0) {
      const listeners = session.emitter.listenerCount("event");
      if (listeners === 0) {
        smLog(sessionId, `applyProcessedResult: ${result.emit.length} events but 0 event listeners`);
      }
    }
    for (const event of result.emit) {
      // Skip phantom permission events that were already bypass-approved above
      if (event.type === "permission_request" && event.requestId && bypassedRequestIds.has(event.requestId)) continue;
      this.rememberBackgroundTasks(session, event);
      session.emitter.emit("event", sessionId, event);
    }

    session.streamingSnapshot = result.snapshot;

    const lastEmit = result.emit[result.emit.length - 1];
    if (lastEmit?.type === "message_done" && lastEmit.message) {
      if (lastEmit.message.toolUses.some((t: ToolUse) => t.name === "Agent")) {
        this.loadAgentChildren(session, sessionId, lastEmit.message.id, session.info.cwd);
      }
      if (session.needsRespawnForPermissions) {
        session.needsRespawnForPermissions = false;
        this.killProcess(session);
        session.info.status = "idle";
        session.emitter.emit("status", sessionId, "idle");
      }
      // A permission or AskUserQuestion ask blocks the parent's turn from
      // completing until it's resolved one way or another, so a parent's own
      // pendingRequests entry still here once the turn produces a message_done
      // is provably stale: either the user answered (which already clears it
      // via respondToPermission) or the CLI's own internal fallback resolved it
      // without ever telling cockpit. This is the only place that catches the
      // second case, otherwise it orphans the sidebar's pending indicator. A
      // child's request is not the parent's: the child keeps waiting after the
      // parent's turn ends, so it stays until it is answered or settled.
      if (session.pendingRequests.size > 0) {
        this.dropParentPendingRequests(session, sessionId);
      }
    }

    if (result.statusChange === "idle" && turnContinues) {
      // The CLI goes straight on to a message still in its queue, as a turn
      // that opens with no hook of its own, so the session stays running.
      logDiag(sessionId, "sm:turn-continues");
      console.log(`[sm] turn ended, CLI taking up a queued message for ${sessionId.slice(0, 8)}; staying running`);
    } else if (result.statusChange === "idle") {
      if (session.autoCompacting) this.leaveAutoCompaction(session, sessionId);
      session.info.status = "idle";
      this.touchSession(session);
      // JOB-DEBUG: every idle emission with why + state, to catch a spurious idle
      // tearing down a job run mid-turn (this is what the scheduler ends a run on).
      const lastEmitEv = result.emit[result.emit.length - 1];
      logDiag(sessionId, "sm:emit-idle", {
        compacting: session.compacting,
        compactDone: !!result.compactDone,
        emitTypes: result.emit.map((e) => e.type),
        errors: result.errors,
        lastMsgLen: lastEmitEv?.type === "message_done" && lastEmitEv.message ? (lastEmitEv.message.content || "").length : undefined,
      });
      console.log(`[sm] emit status idle for ${sessionId.slice(0, 8)} (runtime=${session.runtime})`);
      session.emitter.emit("status", sessionId, "idle");
      // A turn worth telling the user about is one that produced a real
      // assistant message and left nothing waiting on them. Stopping a turn,
      // an API error, "No response requested.", a manual compaction and a
      // request still open all reach idle too, and none of them is news.
      const finishedTurn = result.messageDone && !result.compactDone && result.errors.length === 0 && session.pendingRequests.size === 0;
      if (finishedTurn) {
        // What Claude actually said is the context worth carrying: a
        // notification that only says "finished" makes you open the app to
        // find out whether it matters. Found in the batch rather than read off
        // its end: the message that ended the turn is often followed by a
        // task_sync or a Stop-hook event, which is why this used to arrive
        // empty for most turns.
        const saidEvent = [...result.emit].reverse().find((e) => e.type === "message_done" && e.message?.content);
        const said = saidEvent?.type === "message_done" ? saidEvent.message?.content : undefined;
        notifySessionEvent(this.notifyContext(session, sessionId), "finished", { summary: said });
      }
      this.flushQueuedMessage(session, sessionId);
    }
  }

  private emitInfoUpdated(session: Session, sessionId: string): void {
    session.emitter.emit("info_updated", sessionId, { ...session.info });
  }

  /** Mark activity on the hibernation clock. Anything the user or the CLI did
   *  restarts the idle window. */
  private touchSession(session: Session): void {
    session.lastActivityAt = Date.now();
  }

  /** Keep the TUI button's enabled state in step with the process, without
   *  re-sending info that did not change. */
  private setProcessAlive(session: Session, sessionId: string, alive: boolean): void {
    if (!!session.info.processAlive === alive) return;
    session.info.processAlive = alive;
    this.emitInfoUpdated(session, sessionId);
  }

  onSystem(id: string, listener: (text: string) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = (_sessionId: string, text: string) => listener(text);
    session.emitter.on("system", handler);
    return () => session.emitter.off("system", handler);
  }

  onClear(id: string, listener: () => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = () => listener();
    session.emitter.on("clear", handler);
    return () => session.emitter.off("clear", handler);
  }

  onInfoUpdated(id: string, listener: (info: SessionInfo) => void): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const handler = (_sessionId: string, info: SessionInfo) => listener(info);
    session.emitter.on("info_updated", handler);
    return () => session.emitter.off("info_updated", handler);
  }

  private handleCommand(sessionId: string, text: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    const parts = text.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1).join(" ");

    switch (cmd) {
      case "/clear":
      case "/reset":
      case "/new": {
        this.killProcess(session);
        // The CLI doesn't support /clear in stream-json mode, so we
        // generate a new CLI session ID to get a fresh context.
        session.previousCliSessionIds.push(session.cliSessionId);
        session.cliSessionId = uuidv4();
        session.queuedMessages.length = 0;
        session.queuePaused = false;
        session.info.status = "idle";
        // A conversation reset is a user turn: the previous conversation's
        // finished rows go with it, on every open page.
        this.clearFinishedTasks(session, sessionId);
        session.emitter.emit("clear", sessionId);
        session.emitter.emit("status", sessionId, "idle");
        setSessionPrefs(sessionId, {
          cliSessionId: session.cliSessionId,
          previousCliSessionIds: session.previousCliSessionIds,
        });
        return true;
      }

      case "/model": {
        if (!args) {
          const current = session.info.model || "sonnet";
          this.emitSystem(session, sessionId, `__model_picker::${current}`);
          return true;
        }
        this.log(sessionId, `/model command: args="${args}", was=${session.info.model}`);
        // Route through setModel so model + modelSlots.main + contextSize persist
        // together (and the process restarts correctly per runtime). Writing only
        // prefs.model left modelSlots.main stale, and rehydrate prefers modelSlots,
        // so the switch reverted on restart.
        this.setModel(sessionId, args);
        this.emitSystem(session, sessionId, `Model switched to ${args}`);
        return true;
      }

      case "/rename": {
        if (!args) {
          this.emitSystem(session, sessionId, "Usage: /rename <name>");
          return true;
        }
        session.info.name = args;
        setSessionPrefs(sessionId, { name: args });
        this.emitSystem(session, sessionId, `Session renamed to "${args}"`);
        this.emitInfoUpdated(session, sessionId);
        return true;
      }

      case "/help": {
        const helpText = [
          "Cockpit commands:",
          "  /clear, /reset, /new  - Clear conversation and start fresh",
          "  /model [name]         - Show or switch model",
          "  /rename <name>        - Rename this session",
          "  /cost                 - Show session token usage",
          "  /context              - Show context window usage",
          "  /status               - Show session status",
          "  /help                 - Show this help message",
          "",
          "Other commands (/compact, /commit, /review, etc.) are passed to Claude when possible.",
        ].join("\n");
        this.emitSystem(session, sessionId, helpText);
        return true;
      }

      case "/cost": {
        // Read from the transcript, not a running counter: the counter only
        // ever filled on the stream runtime (onRawLine never fires on PTY), so
        // this reported four zeros for every session on the default runtime.
        sumTranscriptUsage(session.cliSessionId, session.info.cwd)
          .then((t) => {
            const prompt = t.input + t.cacheRead + t.cacheCreate;
            const lines = [
              `Input tokens:       ${t.input.toLocaleString()}`,
              `Output tokens:      ${t.output.toLocaleString()}`,
              `Cache write tokens: ${t.cacheCreate.toLocaleString()}`,
              `Cache read tokens:  ${t.cacheRead.toLocaleString()}`,
              `Cache hit rate:     ${prompt > 0 ? `${Math.round((t.cacheRead / prompt) * 100)}%` : "n/a"}`,
            ];
            this.emitSystem(session, sessionId, lines.join("\n"));
          })
          .catch(() => this.emitSystem(session, sessionId, "Could not read this session's token usage."));
        return true;
      }

      case "/context": {
        // Forward to the CLI's own /context: it shows the live per-category
        // breakdown and the ACTUAL window, which cockpit's readout (picked size
        // only) can't. /context is a local command (no model turn → no Stop hook),
        // so never enter the running state — that would hang the session on
        // "processing". If no CLI is live (e.g. a context-size switch just killed
        // it), spawn one rather than showing cockpit's one-liner; the spawn applies
        // the freshly-picked window so /context reflects the switch immediately.
        // Output arrives as a local_command transcript entry (ANSI-stripped). When a
        // turn is already running we don't interfere — fall back to the local readout.
        if (session.runtime === "pty" && session.info.status !== "running") {
          if (session.harnessProcess?.isAlive) {
            session.harnessProcess.sendRawCommand?.("/context");
          } else {
            this.spawnProcess(session, sessionId, "/context");
          }
          return true;
        }
        if (!session.contextUsage) {
          this.emitSystem(session, sessionId, "Context usage data not available yet.");
          return true;
        }
        const pct = session.contextWindowSize > 0 ? Math.round((session.contextUsage.used / session.contextWindowSize) * 100) : 0;
        this.emitSystem(
          session,
          sessionId,
          `Context window: ${session.contextUsage.used.toLocaleString()} / ${session.contextWindowSize.toLocaleString()} (${pct}%)`,
        );
        return true;
      }

      case "/status": {
        const model = session.info.model || "sonnet";
        const runtime = session.runtime;
        const plan = session.planMode ? " [plan]" : "";
        this.emitSystem(session, sessionId, `Model: ${model}  Runtime: ${runtime}${plan}`);
        return true;
      }
    }

    // In PTY mode, only model-invoking commands are safe to forward to the REPL:
    // they run a turn that fires a Stop hook, which clears the running state.
    // CLI-local commands don't: "local-jsx" opens an interactive panel cockpit
    // renders from the transcript, not the raw PTY, so it can't show or drive; and
    // "local" acts with no Stop hook, hanging the session on "processing". Block
    // both. Classification (incl. aliases) is generated from the CLI binary; see
    // src/lib/cli-commands.ts. Unknown commands (custom/project/plugin) are
    // prompt-style and pass through.
    if (session.runtime === "pty" && session.harnessProcess?.isAlive) {
      const kind = classifyCliCommand(cmd);
      // /compact is CLI-local but cockpit drives compaction through it (PostCompact
      // clears the running state), so it must reach the CLI -- let it pass through.
      const passThrough = SessionManager.PTY_FORWARD_LOCAL.has(cmd.replace(/^\//, ""));
      if (!passThrough && (kind === "local" || kind === "local-jsx")) {
        const detail = kind === "local-jsx" ? "opens an interactive CLI dialog" : "runs in the CLI only";
        this.emitSystem(session, sessionId, `"${cmd}" ${detail} and isn't available in remote mode.`);
        return true;
      }
    }

    // All other slash commands pass through to Claude
    return false;
  }

  // CLI-local commands cockpit intentionally forwards in PTY despite their type,
  // because their lifecycle is handled (e.g. /compact fires PostCompact, which
  // clears the running state the same way a Stop hook would).
  private static readonly PTY_FORWARD_LOCAL = new Set(["compact"]);

  private planModeReminderText(): string {
    return `<system-reminder>
Cockpit plan mode is now active, layered on top of Claude Code's native plan mode.

Additional Cockpit rules beyond the CLI's defaults:
- Bash: only read-only commands are permitted (ls, cat, head, tail, wc, grep, rg, find, stat, file, du, df, tree, pwd, which, type, echo, env, date, basename, dirname, realpath, readlink, uname, whoami, hostname, id). Pipes are allowed; ';', '&&', '||', '>', '<', '$(...)', '\`...\`', '<(...)' are not.
- git: only read-only subcommands (status, log, diff, show, blame, branch, remote, ls-files, ls-tree, rev-parse, describe, tag, reflog).
- Edit, Write, NotebookEdit: blocked. Use ExitPlanMode to submit the plan before making changes.
- Read, Grep, Glob, and all other read-only tools: unrestricted.
</system-reminder>`;
  }

  async recoverSession(id: string, opts?: { cwd?: string; pinExact?: boolean }): Promise<boolean> {
    if (this.sessions.has(id)) return true;
    smLog(id, "recovering session: not in memory, searching disk");
    const prefs = getSessionPrefs(id);
    const cwd = (await findSessionCwd(prefs?.cliSessionId || id)) || (await findSessionCwd(id)) || opts?.cwd;
    if (!cwd) {
      smLog(id, "recovery failed: no transcript found on disk");
      return false;
    }
    // When recovered from a history-view deep link, `id` is the exact transcript
    // link being viewed, which may be an older link of a compacted/cleared chain.
    // Pin it as the cliSessionId so the resume continues that link (--resume
    // appends to the same file) instead of jumping to the chain head — otherwise
    // the view and the agent diverge.
    if (opts?.pinExact && transcriptExists(id, cwd)) {
      this.ensureSession(id, cwd, { pinCliSessionId: id });
    } else {
      this.ensureSession(id, cwd);
    }
    smLog(id, `recovery succeeded: restored from ${cwd}`);
    return true;
  }

  sendMessage(sessionId: string, text: string, images?: ImageAttachment[], documents?: DocumentAttachment[], opts?: SendOptions): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      smLog(sessionId, "sendMessage: session not in memory, returning false");
      logDiag(sessionId, "send:no-session");
      return false;
    }
    // A sleeping session wakes on the message; the spawn below carries the
    // text, so CK-121's continuation prompt is not involved.
    if (session.sleeping) this.wakeSession(session, sessionId);
    // A new message supersedes a turn the user stopped: clear the persisted
    // flag so a later restart does not try to continue the old turn.
    if (session.manualStop) {
      session.manualStop = false;
      setSessionPrefs(sessionId, { manualStop: false });
    }
    this.touchSession(session);
    // A prompt just went in; the cross-session suggestion list must be rebuilt
    // for the next session that connects rather than served from before it.
    invalidateGlobalPromptHistory();

    if (text.startsWith("/") && this.handleCommand(sessionId, text)) return true;

    // A message a person sent from a page opens a real turn: rows the last
    // turn finished are no longer the current picture. Only this path passes
    // userTurn, so an engine's continuation or a queue flush cannot erase a
    // run's failed row.
    if (opts?.userTurn) this.clearFinishedTasks(session, sessionId);

    // Matches the original buildContent call's unconditional side effect: the
    // plan-mode reminder is consumed here regardless of whether this message
    // ends up queued, sent live, or triggering a fresh spawn.
    const reminder = session.pendingPlanReminder ? this.planModeReminderText() : undefined;
    if (session.pendingPlanReminder) session.pendingPlanReminder = false;

    // If queue was paused (user interrupted then sent a new message),
    // discard the paused messages and reset the flag.
    if (session.queuePaused) {
      session.queuedMessages.length = 0;
      session.queuePaused = false;
      session.emitter.emit("queued", sessionId, 0);
    }

    // If already running, hand it to the CLI's own queue when it can take it,
    // else queue it here to send when the session goes idle. One sent for
    // after the turn always waits here.
    if (session.info.status === "running") {
      if (!opts?.afterTurn && this.sendMidTurn(session, sessionId, text, images, documents)) return true;
      session.queuedMessages.push({
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text,
        images,
        documents,
        afterTurn: opts?.afterTurn,
      });
      session.emitter.emit("queued", sessionId, session.queuedMessages.length);
      return true;
    }

    // A /compact already in flight can leave status idle with no alive
    // harness process for a while (the process exits before PostCompact's
    // hook_done actually arrives) — the check above only catches status
    // "running", not this. Respawning here to deliver this message races the
    // fresh process against /compact's own delivery into it. Queue instead;
    // flushQueuedMessage runs from every path that clears session.compacting
    // (hook_done, harness exit while compacting, or the transcript's own
    // "__compacted__" marker).
    if (session.compacting) {
      session.queuedMessages.push({ id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text, images, documents });
      session.emitter.emit("queued", sessionId, session.queuedMessages.length);
      return true;
    }

    // Only now that it is going to the CLI. One asked for mid-turn waited in
    // the queue above: calling that a compaction had the turn's next words read
    // as the CLI declining it, and the /compact typed into the running turn.
    if (text.trim().toLowerCase().startsWith("/compact")) {
      logDiag(sessionId, "compact:start");
      session.compacting = true;
      session.compactRequestedAt = Date.now();
      this.emitSystem(session, sessionId, "__compact::start");
    }

    logDiag(sessionId, "running:send", {
      hasHarnessProcess: !!session.harnessProcess,
      runtime: session.runtime,
      alive: !!session.harnessProcess?.isAlive,
    });
    session.info.status = "running";
    session.turnStartedAt = Date.now();
    console.log(`[sm] emit status running for ${sessionId.slice(0, 8)} (runtime=${session.runtime})`);
    session.emitter.emit("status", sessionId, "running");

    if (session.harnessProcess?.isAlive) {
      if (session.streamState) session.streamState.thinkingStartedAt = Date.now();
      session.harnessProcess.sendUserMessage(text, images, documents, reminder);
      return true;
    }

    this.spawnProcess(session, sessionId, text, images, documents);
    return true;
  }

  /**
   * Hand a message sent while Claude is working to the CLI, whose own queue
   * delivers it: with the next tool result of the turn under way, or as a turn
   * of its own straight after. False when it has to wait in cockpit's queue
   * for the turn to end instead: a transport with no such queue, a compaction
   * under way, a card waiting on the user (keys typed now would answer its
   * dialog), a slash command, or earlier messages already waiting here, which
   * must go first. Messages held for after the turn by choice do not count:
   * they were never meant for this turn.
   */
  private sendMidTurn(
    session: Session,
    sessionId: string,
    text: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
  ): boolean {
    const proc = session.harnessProcess;
    if (!proc?.sendMidTurnMessage || !proc.isAlive || !proc.canTakeMidTurnMessage?.()) return false;
    if (session.compacting || session.pendingRequests.size > 0 || session.queuedMessages.some((m) => !m.afterTurn)) return false;
    if (text.trim().startsWith("/")) return false;
    logDiag(sessionId, "send:mid-turn", { textLen: text.length });
    void proc.sendMidTurnMessage(text, images, documents).then((queued) => {
      if (queued) {
        session.emitter.emit("queued", sessionId, session.queuedMessages.length, text, true);
        return;
      }
      if (this.sessions.get(sessionId) !== session) return;
      // It did not go in, so it waits for the turn to end like any other
      // message sent mid-turn, or goes now if the turn ended meanwhile.
      logDiag(sessionId, "send:mid-turn-fallback", { status: session.info.status });
      if (session.info.status === "running") {
        session.queuedMessages.push({ id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text, images, documents });
        session.emitter.emit("queued", sessionId, session.queuedMessages.length);
      } else {
        // As a flush from the queue would: the page shows it once told it is sent.
        session.emitter.emit("queued", sessionId, session.queuedMessages.length, text);
        this.sendMessage(sessionId, text, images, documents);
      }
    });
    return true;
  }

  /** Put text into the CLI's own queue while it works. Resolves true only when the
   *  CLI holds it. Nothing is queued in cockpit and nothing is sent when it does not. */
  async sendDuringTurn(sessionId: string, text: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (session?.info.status !== "running") return false;
    const proc = session.harnessProcess;
    if (!proc?.sendMidTurnMessage || !proc.isAlive || !proc.canTakeMidTurnMessage?.()) return false;
    if (session.compacting || session.pendingRequests.size > 0 || session.queuedMessages.some((m) => !m.afterTurn)) return false;
    if (text.trim().startsWith("/")) return false;
    logDiag(sessionId, "send:during-turn", { textLen: text.length });
    if (!(await proc.sendMidTurnMessage(text))) return false;
    // The confirm can take seconds: the session may be gone or the turn over.
    if (this.sessions.get(sessionId) !== session || !session.harnessProcess?.isAlive) return false;
    if (session.info.status !== "running" && !session.harnessProcess.holdsMidTurnMessages?.()) return false;
    session.emitter.emit("queued", sessionId, session.queuedMessages.length, text, true);
    return true;
  }

  private log(sessionId: string, msg: string): void {
    if (!isDebugEnabled()) return;
    const ts = new Date().toISOString().slice(11, 23);
    const short = sessionId.slice(0, 8);
    console.log(`[session:${short}] ${ts} ${msg}`);
  }

  ensureProcess(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    // `spawning` guards the async-startup window: the handle is assigned
    // before its `ready` promise settles, and during that window isAlive can
    // still be false (always true immediately for stream; only after PTY's
    // async start() resolves for pty), so a second ensureProcess (a WS
    // reconnect, or a startup race) would otherwise spawn a duplicate CLI for
    // the same session — two processes racing on the same --session-id.
    if (!session || session.sleeping) return;
    if (session.harnessProcess?.isAlive || session.spawning) return;
    this.spawnProcess(session, sessionId);
  }

  /** The thinking level a new session starts with. The configured default
   *  stands when the model can run it (or has no thinking at all, in which case
   *  its spawn passes no effort). Otherwise the model's recommended level for
   *  Anthropic's, or the last one it offers for a provider's. */
  private startingThinkingLevel(modelId: string | undefined, level: ThinkingLevel): ThinkingLevel {
    const entry = resolveModel(modelId);
    if (entry) return coerceEffort(level, entry) ?? level;
    const levels = this.modelEffortLevels(modelId);
    if (levels.length === 0 || level === "off" || levels.includes(level)) return level;
    return levels[levels.length - 1];
  }

  /** Check effort levels for built-in models or custom provider models. */
  private modelEffortLevels(modelId: string | null | undefined): ThinkingLevel[] {
    if (!modelId) return [];
    const builtin = resolveModel(modelId);
    if (builtin) return allowedEffortLevels(builtin);
    const resolved = resolveProviderModel(modelId);
    if (resolved) return resolved.model.effortLevels;
    return [];
  }

  private spawnProcess(
    session: Session,
    sessionId: string,
    text?: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
    opts?: { waking?: boolean },
  ): void {
    const willResume = transcriptExists(session.cliSessionId, session.info.cwd);
    this.log(sessionId, `spawning CLI process (resume=${willResume}, model=${session.info.model || "sonnet"}, runtime=${session.runtime})`);

    // A restored session whose last turn a restart cut short is sent the
    // continuation prompt as its first message, which is what makes the CLI
    // repair the orphaned tool call itself. A session that merely ended with
    // background work pending is spawned idle: the pending result is collected
    // by the user's next message (or a workflow's continuation prompt).
    //
    // Never one a job or a workflow ran. Its turn was cut off because the run
    // was stopped, timed out or failed, or it is the engine's to carry on, and
    // someone opening it to see what it did is not asking for more.
    let initialText = text;
    let continuing = false;
    if (
      !text &&
      !opts?.waking &&
      !session.manualStop &&
      willResume &&
      turnState(session.cliSessionId, session.info.cwd) === "interrupted" &&
      !getRunSessionIds().has(sessionId)
    ) {
      initialText = CONTINUATION_PROMPT;
      continuing = true;
      this.log(sessionId, "restored session was mid-turn: continuing it");
    }

    const resolved = resolveProviderModel(session.info.model ?? "sonnet");

    // A provider-qualified model that no longer resolves has been delisted, or
    // filtered out as unusable (a model whose endpoint refuses tool calls is
    // dropped from the catalog — see provider-catalog.ts). Spawning anyway is
    // the worst option available: `resolved` carries the provider's base URL
    // and key, so without it the CLI would send a foreign model id to
    // Anthropic. Say what happened and leave the session idle for the user to
    // pick another model.
    if (!resolved && session.info.model && this.slotProviderId(session.info.model) !== "anthropic") {
      const message =
        `${session.info.model} is no longer available from its provider. ` +
        "It was either delisted, or it cannot accept tool calls, which a session needs. Pick another model to carry on.";
      this.log(sessionId, `spawn: refusing, model does not resolve (${session.info.model})`);
      this.emitSystem(session, sessionId, message);
      session.info.status = "idle";
      session.emitter.emit("status", sessionId, "idle");
      return;
    }

    const baseCliModel = resolved ? resolved.model.modelId : session.info.model;
    // A credit-gated model (Sonnet 4.6) at 1M only requests its 1M window when
    // the id carries a [1m] suffix, and only if the user opted in. Everything
    // else stays bare (Opus/Sonnet 5/Fable 5 reach 1M from the bare id).
    const allowSonnet1m = getDefaults().allowSonnet1m;
    const cliModel =
      baseCliModel && session.info.contextSize ? cliModelWithContext(baseCliModel, session.info.contextSize, allowSonnet1m) : baseCliModel;
    // When the credit-gated opt-in is off, force the effective context to 200k
    // so the adapter sets CLAUDE_CODE_DISABLE_1M_CONTEXT=1. Without this, a
    // stored contextSize of "1m" would leave the env var unset and the CLI
    // would still run at 1M even without the [1m] suffix.
    const effectiveContextSize: ContextSize =
      session.info.contextSize === "1m" && !allowSonnet1m && modelOneMRequiresCredits(baseCliModel)
        ? "200k"
        : (session.info.contextSize ?? DEFAULT_CONTEXT_SIZE);
    // The CLI's "auto" auto-compact tuning sits below the model's window (400k
    // for Opus 5.5 even at 1M), so a 1M session compacted at 36% while
    // cockpit's gauge showed the full window. Align the CLI with the window
    // cockpit resolved, within the CLI's accepted 100k–1M range.
    const autoCompactWindow = (() => {
      const window = resolved?.model.contextSizes?.includes(effectiveContextSize)
        ? contextSizeToWindow(effectiveContextSize)
        : resolved?.model.contextLength && resolved.model.contextLength > 0
          ? resolved.model.contextLength
          : contextSizeToWindow(effectiveContextSize);
      return window >= 100_000 && window <= 1_000_000 ? window : undefined;
    })();
    this.log(
      sessionId,
      `spawn: info.model=${session.info.model}, resolved=${resolved ? `${resolved.provider.id}:${resolved.model.modelId}` : "null"}, cliModel=${cliModel}`,
    );

    let subagentModel: string | undefined;
    if (session.modelSlots.subagent && session.modelSlots.subagent !== session.modelSlots.main) {
      const resolvedSub = resolveProviderModel(session.modelSlots.subagent);
      subagentModel = resolvedSub ? resolvedSub.model.modelId : session.modelSlots.subagent;
    }

    // Catalog-backed builtin sessions (openrouter, zen, zen-go, deepseek) pin
    // every default-model slot to the session's models — otherwise the CLI's
    // internal opus/sonnet/haiku-class utility calls route to Claude models
    // billed on the provider's credits behind the user's back.
    let providerEnvVars = resolved?.provider.envVars;
    if (resolved && isBuiltinCatalogProvider(resolved.provider.id)) {
      providerEnvVars = { ...providerEnvVars, ...openRouterModelEnv(resolved.model.modelId, subagentModel) };
      // The CLI defaults foreign model ids to a 200k context window; this
      // override (ignored for claude-* ids) aligns its context tracking and
      // auto-compact with the model's real window. A curated 200k/1m model
      // follows the session's pick, mirroring resolveContextWindow so the
      // gauge and the CLI always agree on the denominator.
      if (resolved.model.contextSizes?.includes(effectiveContextSize)) {
        providerEnvVars.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(contextSizeToWindow(effectiveContextSize));
      } else if (resolved.model.contextLength && resolved.model.contextLength > 0) {
        providerEnvVars.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(resolved.model.contextLength);
      }
      // The CLI's effort gate rejects unknown (non-Anthropic) model ids, so
      // --effort would be dropped for foreign reasoning models without this.
      if (resolved.model.effortLevels.length > 0) {
        providerEnvVars.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = "1";
      }
      // Kick a background catalog resync when the cache is older than a day.
      if (resolved.provider.id === OPENROUTER_PROVIDER_ID) ensureCatalogFresh();
    }
    // The CLI's ToolSearch hands back Anthropic tool_reference blocks, which
    // only Anthropic's API turns into schemas. Every other provider gets the
    // proxy's "cannot be sent to this model" note instead, so inline the tools.
    if (resolved) providerEnvVars = { ...providerEnvVars, ...toolSearchEnv(resolved.provider.id) };

    let appendSystemPrompt: string | undefined;
    let mcpConfigPath: string | undefined;
    // Every session talks to the cockpit MCP server now, not just the
    // assistant and an inbox-reporting job: a plain session gets a
    // session-scoped token so it can add_inbox_message too. Only the
    // assistant gets its system prompt — a job has its own, a plain session
    // gets none — and the token decides which tools any of them can reach.
    if (session.cockpitAgent) appendSystemPrompt = COCKPIT_AGENT_SYSTEM_PROMPT;
    const cockpitMcp = getCockpitMcp();
    if (cockpitMcp) {
      if (session.mcpToken) {
        clearToken(session.mcpToken);
        removeMcpConfigFile(session.mcpToken);
      }
      const token = randomBytes(24).toString("hex");
      if (session.cockpitAgent) {
        registerAuthToken(token);
      } else if (session.runContext) {
        registerRunContext(token, session.runContext);
      } else if (session.workflowContext) {
        registerWorkflowRunContext(token, { ...session.workflowContext, sessionId });
      } else {
        registerSessionContext(token, sessionId, session.info.name);
      }
      registerWorkingDir(token, session.info.cwd);
      session.mcpToken = token;
      mcpConfigPath = writeMcpConfigFile(cockpitMcp.getUrl(), token);
    }

    // Matches the original buildContent/buildPtyText call's unconditional side
    // effect: the plan-mode reminder is consumed on every spawn attempt,
    // regardless of whether this specific spawn ends up carrying initial text.
    const reminder = session.pendingPlanReminder ? this.planModeReminderText() : undefined;
    if (session.pendingPlanReminder) session.pendingPlanReminder = false;

    const streamState = createStreamState();
    session.streamState = streamState;
    streamState.thinkingStartedAt = Date.now();

    const { callbacks, handleRef } = this.buildHarnessCallbacks(session, sessionId, streamState);

    const config: HarnessSpawnConfig = {
      sessionId,
      cwd: session.info.cwd,
      cliSessionId: session.cliSessionId,
      willResume,
      model: cliModel ?? undefined,
      providerEnvVars: session.runEnv ? { ...providerEnvVars, ...session.runEnv } : providerEnvVars,
      // The session's own model, not the CLI's (which is the bare id): the
      // provider that answers for it decides whether auto mode's classifier
      // exists at all for this session.
      autoModeEnabled: this.isAnthropicSession(session),
      providerId: this.slotProviderId(session.info.model),
      subagentModel,
      contextSize: effectiveContextSize,
      autoCompactWindow,
      thinkingLevel: session.thinkingLevel,
      supportsEffort: this.modelEffortLevels(session.info.model).length > 0,
      planMode: session.planMode,
      // Auto is enforced Anthropic-only here too, not just in the UI and the
      // setter: a model switch can leave a stored "auto" on a non-Anthropic
      // model, and spawning that hangs the classifier. A cockpit agent's bypass
      // is applied server-side, so the CLI is never spawned in it.
      permissionMode: session.cockpitAgent
        ? "manual"
        : session.permissionMode === "auto" && !this.isAnthropicSession(session)
          ? "manual"
          : session.permissionMode,
      // Only pass the sandbox through when the host can enforce it, so a pref
      // enabled on one machine can't write a dead sandbox block on another.
      sandbox: session.sandbox.enabled && sandboxSupport().supported ? session.sandbox : undefined,
      cockpitAgent: session.cockpitAgent,
      modelSlots: session.modelSlots,
      appendSystemPrompt,
      mcpConfigPath,
      text: initialText,
      images,
      documents,
      reminderText: reminder,
      callbacks,
    };

    const adapter = getHarnessAdapter("claude", session.runtime);

    // A message can arrive while the process the page opened with is still on
    // its way up. This spawn carries the message, so that one is stopped, or
    // the session would have two.
    const starting = session.harnessProcess;
    session.harnessProcess = null;
    starting?.kill();

    let handle: HarnessProcess;
    session.spawning = true;
    // The TUI button is enabled only once the process can actually be
    // attached; a spawn in progress is not attachable yet.
    this.setProcessAlive(session, sessionId, false);
    // The transcript's newest agents_killed marker predates this process. The
    // watcher's first read establishes it as the baseline rather than killing
    // an agent this spawn starts.
    session.agentsKilledBaselinePending = true;
    try {
      handle = adapter.spawn(config);
    } catch (err) {
      session.spawning = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.log(sessionId, `spawn failed: ${msg}`);
      this.setProcessAlive(session, sessionId, false);
      session.info.status = "idle";
      session.emitter.emit("status", sessionId, "idle");
      session.emitter.emit("error", sessionId, msg);
      return;
    }

    session.harnessProcess = handle;
    handleRef.current = handle;
    this.log(sessionId, `CLI process spawned`);

    handle.ready
      .then(() => {
        this.log(sessionId, "CLI ready");
        // A handle killed while it was starting is not the session's process
        // any more, and must not report the replacement alive, or started.
        // Attachable only now the PTY exists.
        if (session.harnessProcess !== handle) return;
        session.spawning = false;
        this.setProcessAlive(session, sessionId, true);
        // A Claude TUI tab attached to the old process moves to this one.
        session.emitter.emit("spawn", sessionId);
        if (continuing) this.emitSystem(session, sessionId, "Cockpit restarted; continuing the unfinished turn.");
      })
      .catch((err: unknown) => {
        // Killed while it was starting. Whoever did that has set the session's
        // state, which may by now be a newer process's. All there is left to
        // say is that a message this one was started for went nowhere.
        if (err instanceof StartCancelledError) {
          this.log(sessionId, "start cancelled");
          if (text && !session.harnessProcess) {
            this.emitSystem(session, sessionId, "The session was stopped before your message reached Claude. Send it again.");
          }
          return;
        }
        session.spawning = false;
        const msg = err instanceof Error ? err.message : String(err);
        this.log(sessionId, `runtime start failed: ${msg}`);
        if (session.harnessProcess === handle) {
          session.harnessProcess = null;
          this.setProcessAlive(session, sessionId, false);
        }
        // A workspace the CLI will not open is the one spawn failure the user
        // can fix from here, so it goes out as its own signal and the client
        // offers the grant. Everything else is just an error.
        if (err instanceof UntrustedWorkspaceError) {
          logDiag(sessionId, "spawn:untrusted-workspace", { cwd: err.cwd });
          // Still up, at a question nobody can answer. Trusting the directory
          // starts another.
          handle.kill();
          this.emitSystem(session, sessionId, `__untrusted_dir::${err.cwd}`);
          session.info.status = "idle";
          session.emitter.emit("status", sessionId, "idle");
          return;
        }
        // Emit error BEFORE idle: a job's onStatus("idle") maps to success, so an
        // idle-first order would mark a failed spawn as a successful empty run.
        session.emitter.emit("error", sessionId, msg);
        session.info.status = "idle";
        session.emitter.emit("status", sessionId, "idle");
        // Reap the half-started process so a failed delivery can't leak one.
        handle.kill();
      });
  }

  /** Shared between both Claude transports (and any future harness): builds
   *  the callback set a HarnessAdapter drives. onRawLine only ever fires from
   *  the stream adapter (usage-extraction side channel); onTranscriptUpdate
   *  only ever fires from the PTY adapter (its transcript-tailing side
   *  channel) — each is a no-op for the other transport by construction. */
  private buildHarnessCallbacks(
    session: Session,
    sessionId: string,
    streamState: StreamState,
  ): { callbacks: HarnessProcessCallbacks; handleRef: { current: HarnessProcess | null } } {
    const handleRef: { current: HarnessProcess | null } = { current: null };
    const callbacks: HarnessProcessCallbacks = {
      onRawLine: (line) => {
        logRawLine(sessionId, line);
        if (streamState.agentStack.length === 0) {
          this.extractUsage(session, sessionId, line);
        }
      },
      onParsedEvents: (events) => {
        this.refreshStaleMcpTools(sessionId, events);
        const result = processEvents(events, streamState, { planMode: session.planMode, compacting: session.compacting });
        this.applyProcessedResult(session, sessionId, result);
      },
      onError: (message) => {
        if (message === ONE_M_CREDITS_REQUIRED) {
          this.handle1mCreditsUnavailable(session, sessionId);
          return;
        }
        this.log(sessionId, `CLI error: ${message}`);
        session.emitter.emit("error", sessionId, message);
      },
      onExit: ({ code, signal }) => {
        this.log(sessionId, `CLI process exited (code=${code}, signal=${signal ?? "none"})`);
        if (session.harnessProcess !== handleRef.current) {
          this.log(sessionId, "skipping exit cleanup: newer process already running");
          return;
        }
        session.harnessProcess = null;
        session.spawning = false;
        session.streamingSnapshot = null;
        // Nothing can be attached to a process that is gone.
        this.setProcessAlive(session, sessionId, false);
        // The process's background work died with it, and the runtime clears
        // its own set without an event (a late exit must not zero a newer
        // process's count). This guarded callback is the safe place to drop
        // the sidebar's count, so an idle session stops pulsing.
        this.notifyAgentsChanged(session, sessionId, 0);
        // The process and every hook bridge it held are gone, so a request it
        // was waiting on can no longer be answered. Dropping it also returns a
        // blocked child's row to running for the dead-work cleanup below.
        this.dropAllPendingRequests(session, sessionId);
        // An agent's row that was still running died with the process. Terminal
        // rows keep their outcome (and summary) until the next user turn, but a
        // spinner for work that no longer exists would stay until the next
        // Stop sync. Say so now, on every open page.
        const liveTasks = session.backgroundTasks.filter((t) => t.status !== "running");
        if (liveTasks.length !== session.backgroundTasks.length) {
          session.backgroundTasks = capBackgroundTasks(liveTasks);
          session.emitter.emit("event", sessionId, { type: "task_sync", tasks: [...session.backgroundTasks] });
        }
        // The process's status died with it; say so, or a dead session keeps
        // showing the blocked dot it had a moment before the exit.
        this.clearProgramStatus(session, sessionId);
        // Whatever mode that process ran in, it is gone: until the next one
        // reports, the page shows the requested mode rather than a stale one.
        if (session.cliPermissionMode !== undefined) {
          session.cliPermissionMode = undefined;
          this.emitSystem(session, sessionId, "__cli_perm_mode::");
        }
        logDiag(sessionId, "idle:harness-exit", { code, signal: signal ?? null, flushedOnMessageDone: streamState.flushedOnMessageDone });
        session.info.status = "idle";
        this.touchSession(session);
        session.emitter.emit("status", sessionId, "idle");

        if (session.compacting) {
          logDiag(sessionId, "compact:done-on-exit");
          session.compacting = false;
          this.emitSystem(session, sessionId, "__compact::done");
          this.estimatePostCompactUsage(session, sessionId);
        } else if (session.autoCompacting) {
          this.cancelCompaction(session, sessionId, "exit");
        }

        // The process is gone, so there will be no transcript update to carry a
        // deferred flush; clear the flag (the flush below covers the queue).
        session.pendingCompactFlush = false;
        if (!streamState.flushedOnMessageDone) {
          this.flushQueuedMessage(session, sessionId);
        }
      },
      onCwdChanged: (cwd) => {
        // EnterWorktree moves the CLI into a git worktree. The session keeps
        // its original cwd as who it is; the worktree is where its files and
        // diffs are now, and the UI points at it until the CLI comes back.
        // A cwd inside the original checkout is a tool's directory, not a
        // worktree, and must not retag the session.
        const worktreeCwd = isWorktreeCwd(session.info.cwd, cwd) ? cwd : undefined;
        if (worktreeCwd === session.info.worktreeCwd) return;
        this.log(sessionId, `cwd changed: ${cwd}`);
        if (worktreeCwd) session.info.worktreeCwd = worktreeCwd;
        else delete session.info.worktreeCwd;
        // Persisted so a browser reload keeps the session's files and diffs
        // pointed at the worktree; before this, the value was live-only and a
        // reload fell back to the original checkout until the next hook. The
        // first hook after a restart corrects it if the CLI is back at base.
        setSessionPrefs(sessionId, { worktreeCwd: worktreeCwd ?? null });
        session.emitter.emit("info_updated", sessionId, { ...session.info });
      },
      onTranscriptUpdate: (messages, lastUsage, taskNotifications, agentsKilledAt) => {
        // The CLI's own completion reports. Applied before the message dedupe:
        // a notification can be the only new line in a write. A notice older
        // than the latest user message belongs to a cleared turn.
        let lastUserTurnAt: number | undefined;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === "user" && !messages[i].isCompactSummary) {
            lastUserTurnAt = messages[i].timestamp;
            break;
          }
        }
        this.applyTaskNotifications(session, sessionId, taskNotifications ?? [], lastUserTurnAt);
        // The CLI's "all agents stopped" marker: the first read is the
        // baseline, a newer one kills what is running.
        this.applyAgentsKilled(session, sessionId, agentsKilledAt);
        // The watcher reports every write to the file, and most of the CLI's
        // writes are records the chat never shows (each API request and its
        // blobs). Each update is the whole tail, tens to hundreds of KB, so a
        // repeat went to every page for nothing, and on a phone it held up the
        // heartbeat behind it.
        const json = JSON.stringify(messages);
        if (json !== session.lastTranscriptJson) {
          session.lastTranscriptJson = json;
          session.emitter.emit("transcript", sessionId, messages);
        }
        // The latest compaction's marker, not one an earlier compaction left in the tail.
        const compacted = messages.some((m) => m.content === "__compacted__" && m.timestamp >= session.compactRequestedAt);
        if (lastUsage) {
          const usage: ContextUsage = { used: lastUsage.used, total: session.contextWindowSize };
          session.contextUsage = usage;
          session.emitter.emit("usage", sessionId, usage);
        } else if (compacted && !session.compacting) {
          // No reading since that compaction, so the post-compact estimate
          // stands. PostCompact fires just before the CLI writes the boundary,
          // and an update in between carries the old reading, which would
          // otherwise stay until the next turn and trip the pre-send compaction.
          const estimate = Math.round(session.contextWindowSize * 0.1);
          if ((session.contextUsage?.used ?? 0) > estimate) {
            session.contextUsage = { used: estimate, total: session.contextWindowSize };
            session.emitter.emit("usage", sessionId, session.contextUsage);
          }
        }
        // The compaction deferred at its PostCompact hook (see the manual
        // hook_done branch) has now landed in the transcript, so the REPL is
        // input-ready and the send baseline is past the compaction's own lines:
        // deliver the queued message.
        this.flushAfterCompact(session, sessionId, "transcript");
        if (session.compacting && compacted) {
          logDiag(sessionId, "compact:done-on-transcript");
          session.compacting = false;
          this.emitSystem(session, sessionId, "__compact::done");
          this.estimatePostCompactUsage(session, sessionId);
          session.info.status = "idle";
          session.emitter.emit("status", sessionId, "idle");
          this.flushQueuedMessage(session, sessionId);
        } else if (session.compacting) {
          // No compaction marker, but the CLI answered: it took the /compact,
          // fired PreCompact, then declined ("Not enough messages to compact.")
          // and emitted an ordinary assistant message instead. That path fires
          // no PostCompact and no Stop, so this transcript update is the only
          // notice cockpit gets that the compaction resolved. Without it the
          // flag stays raised for the life of the session and every later
          // message queues behind it — the session looks like it is compacting
          // forever. No usage estimate here: nothing was actually compacted.
          const last = messages[messages.length - 1];
          if (last?.role === "assistant" && last.timestamp >= session.compactRequestedAt) {
            logDiag(sessionId, "compact:declined-by-cli", { at: last.timestamp, requestedAt: session.compactRequestedAt });
            session.compacting = false;
            this.emitSystem(session, sessionId, "__compact::done");
            session.info.status = "idle";
            session.emitter.emit("status", sessionId, "idle");
            this.flushQueuedMessage(session, sessionId);
          }
        } else if (session.autoCompacting) {
          // Claude has said something since the CLI began: the turn is carrying
          // on while the summary is written.
          const last = messages[messages.length - 1];
          if (last?.role === "assistant" && last.timestamp >= session.compactRequestedAt) this.leaveAutoCompaction(session, sessionId);
        }
      },
    };
    // handleRef.current is set by the caller once adapter.spawn() returns —
    // callback invocations only ever happen asynchronously afterward, never
    // during adapter.spawn() itself, so it's populated before it's ever read.
    return { callbacks, handleRef };
  }

  private async loadAgentChildren(session: Session, sessionId: string, messageId: string, cwd: string): Promise<void> {
    try {
      const result = await loadTranscript(session.cliSessionId, cwd);
      const msg = result.messages.find((m) => m.id === messageId);
      if (!msg) return;
      for (const tool of msg.toolUses) {
        if (tool.name !== "Agent" || !tool.children || tool.children.length === 0) continue;
        session.emitter.emit("event", sessionId, {
          type: "tool_children",
          messageId,
          toolId: tool.id,
          children: tool.children,
        } as ParsedEvent);
      }
    } catch {
      // Children will show on next session load
    }
  }
}

function mcpCachePath(): string {
  return path.join(getCockpitDir(), "mcp-servers.json");
}

function loadMcpServerCache(): string[] {
  try {
    const fp = mcpCachePath();
    if (!existsSync(fp)) return [];
    return JSON.parse(readFileSync(fp, "utf-8")) as string[];
  } catch {
    return [];
  }
}

function saveMcpServerCache(servers: string[]): void {
  try {
    const fp = mcpCachePath();
    const dir = path.dirname(fp);
    mkdirSync(dir, { recursive: true });
    writeFileSync(fp, JSON.stringify(servers));
  } catch {
    // best-effort
  }
}
