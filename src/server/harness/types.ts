import type { ContextSize } from "@/lib/models";
import type { ProgramStatusSnapshot } from "@/lib/program-status";
import type { ParsedEvent } from "@/server/event-parser";
import type { PermissionAnswerer } from "@/server/hook-router";
import type { SessionRuntime } from "@/server/session-prefs";
import type { TaskNotification } from "@/server/transcript";
import type {
  ChatMessage,
  DocumentAttachment,
  ImageAttachment,
  ModelSlots,
  SandboxConfig,
  SessionPermissionMode,
  ThinkingLevel,
} from "@/types";

// One member today on purpose: this is the seam a second harness (Codex) plugs
// into later. Widen the union and add a HARNESS_REGISTRY entry when it lands.
export type HarnessId = "claude";

/** What a process's `ready` rejects with when it was killed while it was still
 *  starting. That is not a failure: whoever killed it has said what comes next. */
export class StartCancelledError extends Error {
  constructor() {
    super("Stopped while starting");
    this.name = "StartCancelledError";
  }
}

export interface HarnessCapabilities {
  supportsPty: boolean;
  supportsSkills: boolean;
  supportsSlashCommands: boolean;
  supportsSubagents: boolean;
  supportsHooks: boolean;
  supportsMcp: boolean;
  supportsPlanMode: boolean;
  supportsEffort: boolean;
}

export interface Harness {
  id: HarnessId;
  displayName: string;
  capabilities: HarnessCapabilities;
  transports: SessionRuntime[];
}

/** Callback bodies live in SessionManager (unchanged business logic); the
 *  adapter only ever invokes them, in the same order it does today: a raw
 *  line first (for the usage/control-response side channel), then whatever
 *  ParsedEvents that line produced. */
export interface HarnessProcessCallbacks {
  onRawLine?(line: string): void;
  onParsedEvents(events: ParsedEvent[]): void;
  onError(message: string): void;
  onExit(info: { code: number | null; signal?: string | null }): void;
  /** PTY-only: fed by tailing the harness's on-disk transcript, its one source
   *  of truth for content since it has no structured stdout to parse. The task
   *  notifications are the CLI's own completion reports; the killed marker is
   *  the newest `system/agents_killed` record in the tail. */
  onTranscriptUpdate?(
    messages: ChatMessage[],
    lastUsage: { used: number } | null,
    taskNotifications: TaskNotification[],
    agentsKilledAt?: number,
  ): void;
  /** PTY-only: the CLI's working directory, as its hook payloads report it.
   *  Fires when EnterWorktree moves the session elsewhere. */
  onCwdChanged?(cwd: string): void;
}

/** Fully-resolved spawn config. SessionManager decides *what* to run (model
 *  resolution, provider env vars, MCP config, effort, plan-mode reminder);
 *  the adapter only decides *how* to invoke its CLI to get there. */
export interface HarnessSpawnConfig {
  sessionId: string;
  cwd: string;
  cliSessionId: string;
  willResume: boolean;
  model?: string;
  providerEnvVars?: Record<string, string>;
  /** Whether this session may use auto permission mode. False on a model no
   *  Anthropic account backs: auto's classifier is an Anthropic service, and
   *  without it the CLI raises a billing-notice dialog that blocks the turn. */
  autoModeEnabled?: boolean;
  /** The provider serving the session's model, stamped on its telemetry so
   *  its spend is priced by that provider. */
  providerId?: string;
  /** Bare model id for the "subagent" slot, pre-resolved via resolveProviderModel
   *  when it differs from the main model. Maps to ANTHROPIC_SMALL_FAST_MODEL. */
  subagentModel?: string;
  contextSize: ContextSize;
  /** The CLI's auto-compact window in tokens: the session's resolved context
   *  window, so its "auto" tuning (400k for Opus 5.5 even at 1M) does not
   *  compact at a third of the window cockpit shows. Omitted outside the
   *  CLI's accepted 100k–1M range. */
  autoCompactWindow?: number;
  thinkingLevel: ThinkingLevel;
  supportsEffort: boolean;
  planMode: boolean;
  permissionMode: SessionPermissionMode;
  /** OS-level Bash sandbox; applied via the settings file on the PTY runtime. */
  sandbox?: SandboxConfig;
  cockpitAgent: boolean;
  modelSlots: ModelSlots;
  appendSystemPrompt?: string;
  mcpConfigPath?: string;
  text?: string;
  images?: ImageAttachment[];
  documents?: DocumentAttachment[];
  reminderText?: string;
  callbacks: HarnessProcessCallbacks;
}

export interface HarnessProcess {
  readonly isAlive: boolean;
  /** Settles once the transport is confirmed up (or fails to come up). Stream
   *  is synchronously alive so this resolves immediately; PTY resolves when
   *  its async start() does. SessionManager awaits this only to clear its own
   *  spawn-in-flight guard and to handle a failed spawn — it does not gate
   *  message delivery, which sendUserMessage can be called on regardless. */
  readonly ready: Promise<void>;
  sendUserMessage(text: string, images?: ImageAttachment[], documents?: DocumentAttachment[], reminderText?: string): void;
  /** Hand a message to the CLI while a turn is under way, for the CLI's own
   *  queue to deliver: with the next tool result, or as the next turn. Resolves
   *  false when it did not go in. Absent where the transport has no such queue. */
  sendMidTurnMessage?(text: string, images?: ImageAttachment[], documents?: DocumentAttachment[]): Promise<boolean>;
  /** Whether sendMidTurnMessage can type into the CLI right now. */
  canTakeMidTurnMessage?(): boolean;
  /** Whether messages handed over mid-turn are still waiting in the CLI's queue. */
  holdsMidTurnMessages?(): boolean;
  /** The ids of background agents the CLI's own task list reports running.
   *  PTY only: it is the one source that knows an agent is still working after
   *  the turn that launched it ended, so a returning page is told from this
   *  rather than from events it may have missed. */
  getRunningTaskIds?(): string[];
  /** The CLI reported that all background agents were killed. Clear the
   *  runtime's running set and report the new count. PTY only. */
  markAgentsKilled?(): void;
  /** Evidence that an agent id exists, for a launch the CLI reported but whose
   *  start hook was missed. PTY only; the task-notification watcher is the
   *  caller once Phase 3 lands. */
  noteAgentEvidence?(agentId: string): void;
  /** Claude's own state, from the OSC 7501 reports the PTY runtime parses.
   *  PTY only; the stream transport leaves it undefined. */
  getProgramStatus?(): ProgramStatusSnapshot;
  /** The CLI process's pid, for a terminal attached to the same PTY. PTY only. */
  getPid?(): number;
  /** Follow the live PTY output, for a Claude TUI tab. PTY only; the stream
   *  transport leaves every terminal member undefined. */
  attachTerminal?(listener: (data: string) => void): () => void;
  /** The raw PTY stream so far, for a terminal that attaches mid-session. */
  getTerminalBuffer?(): string;
  /** The PTY's size, which an attached terminal view may change. */
  getTerminalSize?(): { cols: number; rows: number };
  /** Raw keystrokes from the terminal view into the CLI's own TUI. */
  writeTerminal?(data: string): void;
  /** Resize the PTY as the terminal view is fitted. */
  resizeTerminal?(cols: number, rows: number): void;
  /** Put the PTY back at the size the terminal view found it at. */
  restoreSize?(cols: number, rows: number): void;
  interrupt(): void;
  /** reason is forwarded to Claude's end_session control request for its own
   *  logging; harnesses without an equivalent concept just ignore it. */
  kill(reason?: string): void;
  respondToPermission(
    requestId: string,
    allowed: boolean,
    toolInput?: Record<string, unknown>,
    permissionSuggestions?: Record<string, unknown>[],
    denyReason?: string,
    answeredBy?: PermissionAnswerer,
  ): boolean;
  /** Raw control-protocol write (control_request-shaped JSON), when the
   *  transport has a live channel for one. Absent (not just false) tells the
   *  caller this transport can't do live updates, so it falls back to
   *  kill+respawn — this is how PTY sessions already behave for setModel and
   *  setThinkingLevel today. onResponse, when given, is invoked once with the
   *  matching control_response (keyed by payload.request_id). */
  writeControlRequest?(payload: Record<string, unknown>, onResponse?: (response: Record<string, unknown>) => void): boolean;
  /** Forget a pending onResponse registered via writeControlRequest, e.g. on
   *  caller-side timeout. */
  cancelControlRequest?(requestId: string): void;
  /** Claude-CLI convenience commands ("/compact", "/context"). Returns false
   *  (or is absent) when the transport has no equivalent, so the caller falls
   *  back to sendUserMessage or another strategy. */
  sendRawCommand?(cmd: string): boolean;
}

export interface HarnessAdapter {
  spawn(config: HarnessSpawnConfig): HarnessProcess;
}
