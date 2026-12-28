import { v4 as uuidv4 } from "uuid";
import { agentIdFromOutput, isAsyncLaunchOutput, withoutEmptyBackgroundTasks } from "@/lib/agent-tasks";
import {
  createProgramStatusScanner,
  PROGRAM_STATUS_QUERY_REPLY,
  type ProgramStatusRecord,
  ProgramStatusRecordSet,
  type ProgramStatusSnapshot,
  stripProgramStatusFrames,
} from "@/lib/program-status";
import { isSandboxEscape, NETWORK_ACCESS_TOOL } from "@/lib/sandbox-requests";
import type { SandboxConfig } from "@/types";
import { sandboxEscapePossible } from "./claude-sandbox-rules";
import { cleanupHookSettings, prepareHookSettings } from "./claude-settings";
import { fetchCliInitData } from "./cli-init-fetch";
import { logDiag } from "./debug-logger";
import { ONE_M_CREDITS_REQUIRED, type ParsedEvent, REQUEST_SETTLED, TURN_CONTINUES } from "./event-parser";
import { StartCancelledError } from "./harness/types";
import { newPermissionRequestId, permissionSuggestionsFrom, translateHookEvent } from "./hook-event-translator";
import type { HookResponse, HookRouter, PermissionAnswerer, PermissionDecision, SessionHookHandler } from "./hook-router";
import { PtySession } from "./pty-session";
import { PERMISSION_ANSWER } from "./telemetry/insights-sql";
import type { TelemetrySpawner } from "./telemetry/protocol";
import { countTranscriptMessages, promptMatchKey, TranscriptPromptFollower, type TranscriptPrompts } from "./transcript";

export interface PtyRuntimeOptions {
  sessionId: string;
  cwd: string;
  cliSessionId: string;
  hookRouter: HookRouter;
  /** Receives translated ParsedEvents for the existing stream-processor pipeline. */
  onEvents: (events: ParsedEvent[]) => void;
  onError: (err: string) => void;
  onExit: (info: { exitCode: number; signal?: number }) => void;
  /** Override the claude binary path. */
  claudeBin?: string;
  /** Extra args passed to claude after --verbose --settings. */
  extraArgs?: string[];
  /** Extra env vars merged on top of process.env. */
  extraEnv?: Record<string, string>;
  /** Tools to pre-authorize at settings level so PermissionRequest never fires. */
  allowList?: string[];
  denyList?: string[];
  /** When false, the CLI spawns with thinking disabled (alwaysThinkingEnabled:false in the settings file). */
  thinkingEnabled?: boolean;
  /** OS-level Bash sandbox written into the settings file when enabled. */
  sandbox?: SandboxConfig;
  /** When false, the settings file turns auto mode off for this session: its
   *  classifier is an Anthropic service, and without it the CLI only raises a
   *  billing-notice dialog that blocks the turn. */
  autoModeEnabled?: boolean;
  /** Optional debug callback for raw PTY data chunks. */
  onPtyData?: (chunk: string) => void;
  /** The permission mode the spawn asked for (--permission-mode). Hook
   *  payloads report the mode the CLI is actually in, which need not be the
   *  one asked for; notePayloadMode passes it out for the UI to show. */
  expectedPermissionMode?: "manual" | "auto" | "plan";
  /** Cockpit's OpenTelemetry receiver, when telemetry is switched on. */
  telemetry?: TelemetrySpawner;
  /** The provider serving the session's model, stamped on its telemetry. */
  providerId?: string;
  /** The CLI's working directory changed (EnterWorktree). The original cwd is
   *  passed back when it returns there. */
  onCwdChanged?: (cwd: string) => void;
}

/**
 * Owns a claude PTY process plus its HookRouter registration. Translates
 * hook payloads into ParsedEvents and pumps them through opts.onEvents so
 * SessionManager's existing stream-processor pipeline drives status,
 * pending permissions, etc.
 *
 * PermissionRequest hooks block the PTY until cockpit responds. We hold the
 * resolver in `pendingPermissions` and the caller calls
 * `notifyPermissionDecision` from its UI-facing respondToPermission path.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
/** How long a message typed mid-turn has to show up as the CLI's
 *  UserPromptSubmit. The CLI runs that hook the moment Enter queues the
 *  message, so this is far longer than it needs. */
const MID_TURN_CONFIRM_MS = 5000;
/** After a turn ends (or is interrupted) with a mid-turn message not yet seen
 *  taken up, how long to keep reading the transcript for what became of it.
 *  The CLI starts the turn for it within milliseconds, and writes the entries
 *  that say so a moment after the hooks around them. */
const HELD_TAKE_UP_MS = 5000;
const HELD_POLL_MS = 250;
const NETWORK_DIALOG_TITLE = "Network request outside of sandbox";
/** Ceiling on tool calls remembered between PreToolUse and PostToolUse, so a
 *  call that never finishes (interrupted mid-tool) cannot pile up. */
const MAX_TOOL_CALLS_TRACKED = 200;
/** How long an async launch the CLI reported may go without any trace — no
 *  SubagentStart, tool hook, OSC child record or task notification — before
 *  its row is failed instead of spinning forever. */
const LAUNCH_START_TIMEOUT_MS = 30_000;
/** The failure a launch gets when the CLI reported success but nothing ever
 *  started under that id. */
const LAUNCH_NEVER_STARTED_SUMMARY = "The CLI reported this agent's launch but it never started.";
/** After a child's StopFailure, the child's error text is still painted on the
 *  parent's screen. It belongs to the row that already says failed, so screen
 *  scraping must not raise a session-level API error for it. */
const SCREEN_ERROR_SUPPRESSION_MS = 1000;

/** What the runtime knows about a child agent, from the moment its start hook
 *  arrives (or its first tool hook, if the start was missed). */
interface AgentRuntimeEntry {
  startedAt: number;
  lastActivityAt: number;
  tool?: string;
  agentType?: string;
  description?: string;
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The HTTP status an apiErrorOnScreen() string carries. The sentence after it
 *  keeps growing as the CLI paints, so the status is what identifies the same
 *  error line across chunks. */
function screenErrorCode(errMsg: string): string {
  return errMsg.match(/\(HTTP (\d+)\)$/)?.[1] ?? errMsg;
}

/** The `__program_status` payload's size ceiling. It rides a system_message,
 *  so it must not grow without bound as children come and go. */
const PROGRAM_STATUS_PAYLOAD_MAX = 8 * 1024;
const PROGRAM_STATUS_MSG_MAX = 200;
const PROGRAM_STATUS_TITLE_MAX = 120;

function truncateText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

function compactRecord(record: ProgramStatusRecord, withProgress: boolean): Omit<ProgramStatusRecord, "progress"> & { progress?: number } {
  return {
    id: record.id,
    state: record.state,
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
    ...(withProgress && record.progress !== undefined ? { progress: record.progress } : {}),
    ...(record.app !== undefined ? { app: record.app } : {}),
    ...(truncateText(record.title, PROGRAM_STATUS_TITLE_MAX) !== undefined
      ? { title: truncateText(record.title, PROGRAM_STATUS_TITLE_MAX) }
      : {}),
    ...(truncateText(record.msg, PROGRAM_STATUS_MSG_MAX) !== undefined ? { msg: truncateText(record.msg, PROGRAM_STATUS_MSG_MAX) } : {}),
  };
}

/**
 * The snapshot as the `__program_status::<json>` control message. Progress is
 * dropped, then the oldest children, if the payload would pass 8 KB.
 */
function programStatusPayload(snapshot: ProgramStatusSnapshot): string {
  const root = snapshot.root;
  let children = [...snapshot.children];
  let withProgress = true;
  for (;;) {
    const payload = JSON.stringify({
      root: root ? compactRecord(root, withProgress) : null,
      children: children.map((child) => compactRecord(child, withProgress)),
    });
    if (payload.length <= PROGRAM_STATUS_PAYLOAD_MAX || (children.length === 0 && !withProgress)) return payload;
    if (withProgress) {
      withProgress = false;
      continue;
    }
    // Children are oldest first; dropping from the front keeps the newest ones.
    children = children.slice(1);
  }
}

/** What counts as a visible change: the root's state/kind/msg, and each child's
 *  identity and state. A progress tick alone is not worth a websocket message. */
function programStatusSignature(snapshot: ProgramStatusSnapshot): string {
  const root = snapshot.root;
  return JSON.stringify({
    root: root ? [root.state, root.kind ?? "", root.msg ?? "", root.app ?? "", root.title ?? ""] : null,
    children: snapshot.children.map((child) => [
      child.id,
      child.state,
      child.kind ?? "",
      child.msg ?? "",
      child.app ?? "",
      child.title ?? "",
    ]),
  });
}

export class PtyRuntime {
  private readonly opts: PtyRuntimeOptions;
  private pty: PtySession | null = null;
  private settingsPath: string | null = null;
  /** This spawn's hook registration, so cleanup removes only its own. */
  private hookToken: string | undefined;
  private telemetryToken: string | null = null;
  /** Whether this spawn's telemetry reaches cockpit, so cockpit's own
   *  records for it are worth keeping. */
  private telemetryApplied = false;
  /** Hook requests awaiting a decision, by request id. The tool call's id
   *  rides along when it is known, so a request the CLI settled without
   *  cockpit can be released when that call finishes (settleToolCall). A
   *  child's agent id rides along too: an untied request (two calls alike in
   *  tool and input) still ends when that agent's call ends. */
  private readonly pendingPermissions = new Map<
    string,
    { resolve: (decision: PermissionDecision) => void; toolName: string; toolUseId?: string; agentId?: string; raisedAt: number }
  >();
  /** Tool calls between their PreToolUse and their PostToolUse, by
   *  tool_use_id. A PermissionRequest names no id of its own, so this is how
   *  one is tied to its call (callAwaitingPermission). */
  private readonly toolCallsInFlight = new Map<string, { tool: string; input: string; agentId?: string }>();
  /** Each child agent's current tool and timing, keyed by the CLI's agent id.
   *  A tool hook is the only thing that carries live work, and a nested or
   *  missed SubagentStart still names its agent here, so this is the source
   *  the task rows update from. */
  private readonly agentRuntime = new Map<string, AgentRuntimeEntry>();
  /** Async launches the CLI has reported but which have shown no trace yet,
   *  by agent id. The timer is cleared by the first evidence; if it fires
   *  with none, the row is failed rather than spinning forever. */
  private readonly agentLaunches = new Map<string, { timer: ReturnType<typeof setTimeout>; description?: string }>();
  /** Synthetic requests for TUI-only dialogs (see onNotification), by id:
   *  answered with keystrokes into the PTY, not through the hook response
   *  channel. A network dialog also carries the host it asks about. */
  private readonly pendingTuiDialogs = new Map<
    string,
    ({ kind: "permission"; tool: string } | { kind: "network"; host?: string; command?: string }) & { raisedAt: number }
  >();
  /** The permission mode the CLI last reported in a hook payload. */
  private cliPermissionMode: string | undefined;
  private lastPreToolUse: { tool: string; input?: Record<string, unknown> } | null = null;
  /** The CLI's working directory as last reported by a hook payload. */
  private lastCwd: string | null = null;
  /**
   * Background work still running, by task id, taken from the CLI's own
   * `background_tasks` list rather than inferred from the Subagent hooks.
   *
   * SubagentStop is not "the agent finished". Measured against the real CLI:
   * SubagentStop fires ~90ms after SubagentStart, right after the parent's
   * message_done, while the SAME payload's background_tasks still reports the
   * agent running; the genuine completion arrives much later as a task list
   * that no longer contains it. Live, the opposite failure: the launched
   * agent's own stop never arrived at all, and stops turned up for ids that
   * never started (the CLI's internal agents report on the parent session). So
   * neither counting stops nor pairing their ids can track agent lifetime.
   * background_tasks can, and does — it is what the task cards already use.
   *
   * SubagentStart still adds optimistically, so the indicator appears the
   * moment an agent launches instead of waiting for the parent's Stop to carry
   * the first list.
   */
  private readonly runningTasks = new Set<string>();
  /**
   * Whether the parent's turn has ended (Stop seen, no new prompt yet).
   *
   * The status gate below applies only in that window. A subagent's PreToolUse
   * is indistinguishable from the main thread's — probed against the real CLI:
   * same session_id, same transcript_path, no agent id — and every PreToolUse
   * emits `__tool_use_start`, which drives the session to "running". That is
   * correct mid-turn and wrong once the turn has ended, where it restarted the
   * spinner on a session idle and waiting for the user. Keying the gate on the
   * turn boundary means a user who sends a new message while an agent is still
   * working still gets a spinner for their own turn.
   */
  private turnEnded = false;
  private exited = false;
  /** Aborted by kill(). start() waits on several things before there is a
   *  process to kill, so it checks this after each and goes no further. */
  private readonly startAbort = new AbortController();
  /** Resolver armed by a delivery attempt; fired when UserPromptSubmit confirms the prompt landed. */
  private promptAccepted: (() => void) | null = null;
  /** The text of the delivery being confirmed. */
  private delivering = "";
  /** A user turn is under way: its prompt was accepted and its Stop has not
   *  come. While one is, the CLI takes a typed message into its own queue and
   *  hands it to the model with the next tool result (see sendMidTurnText). */
  private turnInProgress = false;
  /** Initial or live deliveries still confirming. While one is, the CLI is not
   *  yet known to be in a turn, and a UserPromptSubmit belongs to it. */
  private deliveriesInFlight = 0;
  /** Resolver armed by sendMidTurnText, fired with the UserPromptSubmit payload. */
  private midTurnAccepted: ((payload: Record<string, unknown>) => void) | null = null;
  /** Mid-turn sends still being typed or confirmed. */
  private midTurnTyping = 0;
  /**
   * Messages typed in mid-turn that the CLI has not taken up yet: each one's
   * promptMatchKey, when it was typed, and the prompt id of the turn it was
   * typed into (its UserPromptSubmit carries that turn's id, not one of its
   * own). The CLI takes one up either at the next tool result of that turn, or
   * as a turn of its own straight after the turn ends (or is interrupted).
   */
  private heldMidTurn: Array<{ key: string; at: number; promptId?: string }> = [];
  private heldWatch: ReturnType<typeof setTimeout> | null = null;
  /** Reads the transcript from just before the first held message was typed,
   *  for what became of each; `heldSeen` keeps what it found not yet matched. */
  private heldFollower: TranscriptPromptFollower | null = null;
  private heldSeen: TranscriptPrompts = { queued: [], absorbed: [], opened: [] };
  /** Mid-turn sends type one at a time: two at once would mix their keystrokes. */
  private midTurnChain: Promise<unknown> = Promise.resolve();
  /** Bumped by every send, and by interrupt/kill, so sendUserText's retry loop
   *  can tell its own delivery is still the current one. */
  private sendEpoch = 0;
  /** Bumped by interrupt() and kill(), which dismiss every dialog on screen, so
   *  a network request still being raised knows its dialog is gone. */
  private dialogEpoch = 0;
  private ptyOutputBuffer = "";
  private errorDebounce: ReturnType<typeof setTimeout> | null = null;
  /** Screen errors are not surfaced until this timestamp passes: a child's
   *  StopFailure was reported on its own row, and the same text printed on the
   *  parent screen is not the session's error. */
  private suppressScreenErrorsUntil = 0;
  /** The HTTP status of the API-error line already reported as a child's
   *  failure. The line can stay on the parent's screen after the 1s window,
   *  and more output appends to it, so the status (not the whole sentence) is
   *  what is matched until the screen shows no error at all. */
  private mutedScreenErrorCode: string | null = null;
  /** When the child's error had not been painted at hook time, the first
   *  API-error line to appear shortly after is still the child's. */
  private muteNextScreenErrorUntil = 0;
  /** Fire the 1M-credits error at most once per spawn. */
  private oneMCreditsHandled = false;
  /** Claude's own state, from the OSC 7501 reports it sends once the query is
   *  answered. A fresh set per spawn; cleared on exit so a dead process cannot
   *  leave the session showing blocked. */
  private readonly programStatus = new ProgramStatusRecordSet();
  private programScanner = createProgramStatusScanner();
  /** A 7501 frame split across chunks, held out of the screen buffer until the
   *  next chunk completes it. Reports must never reach the dialog detector. */
  private programStatusCarry = "";
  /** Inside an over-cap 7501 frame whose terminator has not arrived yet. */
  private programStatusDiscard = false;
  /** Signature of the last emitted snapshot, so only a visible change goes out. */
  private programStatusSignature: string | null = null;
  /** The query arrives once; this keeps the diagnostic to one line per spawn. */
  private programStatusProbed = false;

  constructor(opts: PtyRuntimeOptions) {
    this.opts = opts;
  }

  get pid(): number {
    return this.pty?.pid ?? -1;
  }

  get isAlive(): boolean {
    return !!this.pty && !this.exited;
  }

  /** The CLI's current program status, as reported over OSC 7501. A copy:
   *  callers cannot mutate the live record set. */
  getProgramStatus(): ProgramStatusSnapshot {
    const snapshot = this.programStatus.snapshot();
    return {
      root: snapshot.root ? { ...snapshot.root } : null,
      children: snapshot.children.map((child) => ({ ...child })),
    };
  }

  getPid(): number {
    return this.pid;
  }

  /** Follow the raw PTY output, for a terminal view attached to this session.
   *  The runtime stays the only owner of the process; the view is a second
   *  consumer. Returns an unsubscribe, empty when there is no process. */
  subscribeOutput(listener: (data: string) => void): () => void {
    return this.pty?.subscribe(listener) ?? (() => {});
  }

  /** The raw stream so far, replayed when a terminal attaches. */
  getOutputBuffer(): string {
    return this.pty?.getBuffer() ?? "";
  }

  /** The PTY's size. The terminal's resize goes through here, and its detach
   *  restores what it found. */
  getOutputSize(): { cols: number; rows: number } {
    return this.pty?.getSize() ?? { cols: 160, rows: 50 };
  }

  /** Raw keystrokes from the terminal. Deliberately not typed as user text:
   *  the view sends whatever the CLI's own TUI expects. A view left open after
   *  the process exited must be a no-op, not a throw. */
  writeRaw(data: string): void {
    if (!this.isAlive) return;
    this.pty?.sendKey(data);
  }

  /** Put the PTY back at the size a terminal view found it at. */
  restoreSize(cols: number, rows: number): void {
    this.pty?.resize(cols, rows);
  }

  /** Feed a raw chunk to the OSC 7501 scanner before anything strips it. The
   *  query is answered with the single 7501 reply; DA1, XTVERSION and DECRQM
   *  are deliberately left unanswered (see program-status.ts). */
  private observeProgramStatus(chunk: string): void {
    for (const event of this.programScanner(chunk)) {
      if (event.type === "query") {
        if (!this.programStatusProbed) {
          this.programStatusProbed = true;
          logDiag(this.opts.sessionId, "pty:program-status-probe", { replied: ["7501"] });
        }
        this.pty?.sendKey(PROGRAM_STATUS_QUERY_REPLY);
        continue;
      }
      if (!this.programStatus.apply(event.report)) continue;
      // A child record is proof the agent exists, even if its start hook never
      // arrived, so it clears a launch expectation instead of letting the
      // "never started" timer fail a row for a working agent.
      if (event.report.id) this.noteAgentEvidence(event.report.id);
      const snapshot = this.programStatus.snapshot();
      const signature = programStatusSignature(snapshot);
      if (signature === this.programStatusSignature) continue;
      this.programStatusSignature = signature;
      if (snapshot.root) {
        logDiag(this.opts.sessionId, "pty:program-status", {
          state: snapshot.root.state,
          kind: snapshot.root.kind ?? null,
          app: snapshot.root.app ?? null,
          children: snapshot.children.length,
        });
      }
      this.emit([{ type: "system_message", text: `__program_status::${programStatusPayload(snapshot)}` }]);
    }
  }

  /** Strip complete 7501 frames from a chunk, carrying any partial frame so it
   *  never reaches the screen buffer. */
  private stripProgramStatusFrames(chunk: string): string {
    const stripped = stripProgramStatusFrames(this.programStatusCarry + chunk, this.programStatusDiscard);
    this.programStatusCarry = stripped.carry;
    this.programStatusDiscard = stripped.discarding;
    return stripped.text;
  }

  private resetProgramStatus(): void {
    this.programStatus.reset();
    this.programScanner = createProgramStatusScanner();
    this.programStatusCarry = "";
    this.programStatusDiscard = false;
    this.programStatusSignature = null;
    this.programStatusProbed = false;
  }

  /** The process is gone: forget its records. `emit` tells every open page,
   *  including a stale exit that the session manager's own guard would drop —
   *  so a natural exit leaves the empty snapshot to the manager's guarded
   *  callback, where a newer process's state cannot be cleared by the old one. */
  private clearProgramStatus(opts?: { emit?: boolean }): void {
    const had = this.programStatus.root() !== null || this.programStatus.descendants().length > 0;
    this.resetProgramStatus();
    if (had && opts?.emit !== false) {
      this.emit([{ type: "system_message", text: `__program_status::${programStatusPayload({ root: null, children: [] })}` }]);
    }
  }

  /** Start the CLI. Rejects with StartCancelledError if kill() is called
   *  before it is up, however far it had got. */
  async start(initialText?: string): Promise<void> {
    const { signal } = this.startAbort;
    try {
      await this.launch(signal, initialText);
    } catch (err) {
      // After a kill() too: it gave back what was held then, and the wait it
      // landed in may have taken more since.
      await this.cleanup();
      if (!signal.aborted) throw err;
      logDiag(this.opts.sessionId, "pty:start-cancelled");
      throw signal.reason;
    }
  }

  private async launch(signal: AbortSignal, initialText?: string): Promise<void> {
    const { sessionId, cwd, hookRouter } = this.opts;
    const startAt = Date.now();
    // A respawn gets a fresh record set: reports from the old process must not
    // be applied to the new one.
    this.resetProgramStatus();
    this.suppressScreenErrorsUntil = 0;
    this.mutedScreenErrorCode = null;
    this.muteNextScreenErrorUntil = 0;
    logDiag(sessionId, "pty:start-enter", { hasInitialText: !!initialText });

    const token = hookRouter.register(sessionId, this.buildHandler());
    this.hookToken = token;
    const telemetry = (await this.opts.telemetry?.beginSpawn(sessionId, this.opts.cliSessionId)) ?? null;
    this.telemetryToken = telemetry?.token ?? null;
    signal.throwIfAborted();
    const prepared = await prepareHookSettings({
      sessionId,
      hookUrl: hookRouter.getUrl(),
      hookToken: token,
      allowList: this.opts.allowList,
      denyList: this.opts.denyList,
      thinkingEnabled: this.opts.thinkingEnabled,
      sandbox: this.opts.sandbox,
      autoModeEnabled: this.opts.autoModeEnabled,
      cwd,
      telemetry: telemetry ? { token: telemetry.token, baseUrl: hookRouter.getUrl(), providerId: this.opts.providerId } : undefined,
      signal,
    });
    const { settingsPath, env } = prepared;
    this.settingsPath = settingsPath;
    signal.throwIfAborted();
    if (telemetry && prepared.telemetry) this.opts.telemetry?.noteOutcome(telemetry.token, prepared.telemetry);
    this.telemetryApplied = prepared.telemetry?.status === "applied";
    logDiag(sessionId, "pty:hooks-ready", { elapsedMs: Date.now() - startAt });

    this.pty = new PtySession({
      cwd,
      settingsPath,
      env: { ...env, ...(this.opts.extraEnv ?? {}) },
      extraArgs: this.opts.extraArgs,
      bin: this.opts.claudeBin,
      onData: (chunk) => {
        // The scanner reads the raw bytes; the copies the screen reader and
        // debug callback see are stripped of 7501 frames.
        this.observeProgramStatus(chunk);
        const visible = this.stripProgramStatusFrames(chunk);
        this.scanForErrors(visible);
        this.opts.onPtyData?.(visible);
      },
      onExit: (info) => {
        this.exited = true;
        // Silent: the manager's guarded exit callback emits the empty snapshot,
        // and a late exit from a replaced process must not clear the new one.
        this.clearProgramStatus({ emit: false });
        this.stopHeldWatch();
        // Nothing the process reported can still start now, and its timers
        // must not outlive it.
        this.clearLaunchExpectations();
        this.agentRuntime.clear();
        this.runningTasks.clear();
        this.opts.onExit(info);
        this.cleanup().catch(() => {});
      },
    });

    try {
      await this.pty.start();
    } catch (err) {
      logDiag(sessionId, "pty:process-start-failed", {
        elapsedMs: Date.now() - startAt,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    signal.throwIfAborted();
    logDiag(sessionId, "pty:process-started", { pid: this.pid, elapsedMs: Date.now() - startAt });
    // The REPL is up, so everything painted getting here is history — including
    // the trust dialog handleTrustDialog already answered. Left in the buffer it
    // reads as a live dialog to blockingDialogOnScreen for the whole window
    // before the first hook clears it, which refused the session's first message.
    this.ptyOutputBuffer = "";

    if (initialText) {
      await this.deliverInitialPrompt(initialText);
    }

    logDiag(sessionId, "pty:start-complete", { elapsedMs: Date.now() - startAt });
    this.fetchInitData();
  }

  /**
   * Type the first prompt into the freshly spawned TUI and confirm the CLI
   * accepted it. waitForReplReady is only a heuristic (first 100 bytes plus a
   * 2s settle), so on a slow or quiet machine the input box may not be live
   * when the keystrokes land and they are swallowed with no error. Without a
   * check the turn never starts and the only backstop is the caller's watchdog,
   * which for scheduled jobs is a silent 30-60 minute timeout with an empty
   * transcript. Resend until the UserPromptSubmit hook confirms acceptance,
   * then fail fast so the job reports an error instead of hanging.
   */
  private async deliverInitialPrompt(text: string): Promise<void> {
    const { sessionId } = this.opts;
    const MAX_ATTEMPTS = 4;
    const CONFIRM_TIMEOUT_MS = 8000;
    // A submitted prompt writes a user turn to the JSONL transcript. Growth past
    // this baseline proves the CLI accepted the prompt even when the
    // UserPromptSubmit hook never arrives — that hook is the only other
    // acceptance signal, and its loss used to fail an actively-working run (it
    // resent the 7KB prompt into a live turn, then killed the process). The
    // transcript is hook- and echo-independent, so we check it at the end of
    // each attempt's window before resending or failing.
    const baselineMsgs = countTranscriptMessages(this.opts.cliSessionId, this.opts.cwd);
    const turnStarted = () => countTranscriptMessages(this.opts.cliSessionId, this.opts.cwd) > baselineMsgs;
    logDiag(sessionId, "pty:deliver-begin", { textLen: text.length, maxAttempts: MAX_ATTEMPTS, baselineMsgs });
    this.delivering = text;
    this.deliveriesInFlight++;
    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const pty = this.pty;
        if (this.exited || !pty) {
          logDiag(sessionId, "pty:deliver-aborted", { attempt, exited: this.exited, hasPty: !!pty });
          throw new Error("claude exited before the initial prompt was delivered");
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        const accepted = new Promise<boolean>((resolve) => {
          this.promptAccepted = () => resolve(true);
          timer = setTimeout(() => resolve(false), CONFIRM_TIMEOUT_MS);
        });
        const attemptAt = Date.now();
        logDiag(sessionId, "pty:deliver-attempt", { attempt, screenBefore: this.recentScreen() });
        await pty.sendText(text);
        const ok = await accepted;
        if (timer) clearTimeout(timer);
        this.promptAccepted = null;
        if (ok) {
          logDiag(sessionId, "pty:deliver-accepted", { attempt, waitedMs: Date.now() - attemptAt });
          return;
        }
        // The hook did not fire in this window. It can be lost even though the CLI
        // accepted the prompt and started working, so before resending or failing,
        // check whether a turn has actually started. If it has, the prompt landed;
        // do not resend into a live turn or kill a working run.
        if (turnStarted()) {
          logDiag(sessionId, "pty:deliver-accepted-via-transcript", { attempt, waitedMs: Date.now() - attemptAt });
          return;
        }
        logDiag(sessionId, "pty:deliver-timeout", { attempt, waitedMs: Date.now() - attemptAt, screenAfter: this.recentScreen() });
        console.log(
          `[pty-runtime] initial prompt not confirmed for ${sessionId.slice(0, 8)} (attempt ${attempt}/${MAX_ATTEMPTS}), resending`,
        );
      }
      logDiag(sessionId, "pty:deliver-failed", { attempts: MAX_ATTEMPTS });
      throw new Error(`claude did not accept the initial prompt after ${MAX_ATTEMPTS} attempts`);
    } finally {
      this.deliveriesInFlight--;
    }
  }

  private fetchInitData(): void {
    const { sessionId } = this.opts;
    const sid = sessionId.slice(0, 8);
    console.log(`[pty-runtime] fetching CLI init data for session ${sid}`);
    logDiag(sessionId, "pty:init-fetch-begin");
    fetchCliInitData({ cwd: this.opts.cwd, bin: this.opts.claudeBin })
      .then((initData) => {
        if (initData && !this.exited) {
          console.log(`[pty-runtime] emitting init event for session ${sid}: ${initData.slashCommands.length} commands`);
          logDiag(sessionId, "pty:init-fetch-done", {
            slashCommands: initData.slashCommands.length,
            mcpServers: initData.mcpServers?.length ?? 0,
          });
          this.emit([{ type: "init", initData }]);
        } else {
          console.log(`[pty-runtime] init fetch returned ${initData ? "data but session exited" : "null"} for session ${sid}`);
          logDiag(sessionId, "pty:init-fetch-empty", { exited: this.exited, hadData: !!initData });
        }
      })
      .catch((err) => {
        console.log(`[pty-runtime] init fetch failed for session ${sid}: ${err}`);
        logDiag(sessionId, "pty:init-fetch-failed", { error: err instanceof Error ? err.message : String(err) });
      });
  }

  async sendText(text: string): Promise<void> {
    if (!this.pty) throw new Error("PtyRuntime not started");
    await this.pty.sendText(text);
  }

  /**
   * Deliver an interactive (live) user message, confirming a turn actually
   * started and retyping it if not.
   *
   * Typing into a TUI is blind: there is no ready signal and no ack, so the same
   * swallow deliverInitialPrompt guards against happens on live sends too, and
   * was measured happening on a real Mac (two `pty:user-send-no-turn` records in
   * one session, one right after an Esc dismissed an AskUserQuestion dialog).
   * The cost was worse here than at spawn, because nothing recovered: the
   * session hung "running" on a message the CLI never saw, the optimistic bubble
   * vanished on reload, and the only way out was interrupting and sending again
   * by hand. So this is now the same confirm-and-resend loop as the initial
   * prompt — which is exactly that manual workaround, done automatically.
   *
   * Resending cannot double-submit a message that was merely slow: sendText
   * opens with \x15 (kill-line), so a retype clears anything still sitting
   * unsubmitted in the input box before typing over it. And a submitted prompt
   * writes its user turn to the JSONL immediately, so the end-of-window
   * transcript check catches a landed message even when the hook is lost, and
   * returns rather than resending into it.
   */
  async sendUserText(text: string): Promise<void> {
    if (!this.pty) throw new Error("PtyRuntime not started");
    this.deliveriesInFlight++;
    try {
      await this.typeUserText(text);
    } finally {
      this.deliveriesInFlight--;
    }
  }

  private async typeUserText(text: string): Promise<void> {
    const { sessionId, cliSessionId, cwd } = this.opts;
    const MAX_ATTEMPTS = 3;
    // Shorter than the initial prompt's 8s: a live REPL that accepts input does
    // so within a few hundred ms, and three windows here add up to the 12s this
    // used to spend just watching the failure happen.
    const CONFIRM_MS = 4000;
    const baselineMsgs = countTranscriptMessages(cliSessionId, cwd);
    const turnStarted = () => countTranscriptMessages(cliSessionId, cwd) > baselineMsgs;
    // Interrupting or killing the session, or superseding this send with
    // another, invalidates the retry: keystrokes must not keep arriving at a
    // REPL the user has since taken somewhere else.
    const epoch = ++this.sendEpoch;
    // A command typed as the CLI is starting a turn of its own (an agent
    // reported, say) goes into its queue without a word: no hook runs until the
    // turn is over. Its record of queueing it is then the only sign.
    const queue = text.startsWith("/") ? new TranscriptPromptFollower(cliSessionId, cwd) : null;
    const queuedByCli = () => !!queue?.readNew().queued.includes(promptMatchKey(text));
    this.delivering = text;
    logDiag(sessionId, "pty:user-send", { textLen: text.length, head: text.slice(0, 80), baselineMsgs, screenBefore: this.recentScreen() });

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const pty = this.pty;
      if (this.exited || !pty || this.sendEpoch !== epoch) {
        logDiag(sessionId, "pty:user-send-abandoned", { attempt, exited: this.exited, superseded: this.sendEpoch !== epoch });
        return;
      }
      const dialog = this.blockingDialogOnScreen();
      if (dialog) {
        logDiag(sessionId, "pty:user-send-blocked-by-dialog", { attempt, dialog });
        console.log(`[pty-runtime] refusing to type into a CLI dialog for ${sessionId.slice(0, 8)}: ${dialog}`);
        this.emitApiError(
          dialog === NETWORK_DIALOG_TITLE
            ? "Your message was not sent. A sandboxed command is waiting on a network access request: answer its card, then send again."
            : `Your message was not sent. The CLI is waiting on a dialog that has to be answered in the Claude TUI tab: "${dialog}". ` +
                "Open the Claude TUI tab in the session header and answer it there, or stop the session to dismiss it, then send again.",
          { keepScreen: true },
        );
        return;
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      const accepted = new Promise<boolean>((resolve) => {
        this.promptAccepted = () => resolve(true);
        timer = setTimeout(() => resolve(false), CONFIRM_MS);
      });
      const attemptAt = Date.now();
      await pty.sendText(text);
      const ok = await accepted;
      if (timer) clearTimeout(timer);
      this.promptAccepted = null;

      if (ok || queuedByCli() || turnStarted()) {
        logDiag(sessionId, "pty:user-send-confirmed", { attempt, waitedMs: Date.now() - attemptAt, viaHook: ok });
        return;
      }
      console.log(
        `[pty-runtime] user message produced NO turn after ${CONFIRM_MS}ms for ${sessionId.slice(0, 8)} (attempt ${attempt}/${MAX_ATTEMPTS}, textLen=${text.length}); input was swallowed by the REPL, resending.`,
      );
      logDiag(sessionId, "pty:user-send-no-turn", {
        attempt,
        waitedMs: Date.now() - attemptAt,
        baselineMsgs,
        head: text.slice(0, 80),
        screenAfter: this.recentScreen(),
      });
    }

    if (this.exited || this.sendEpoch !== epoch) return;
    // Every attempt was swallowed, so the message is provably not in the CLI.
    // Say so and force the turn idle: leaving it "running" is the hang this set
    // out to fix, and a stuck-running session also holds back its queue.
    logDiag(sessionId, "pty:user-send-failed", { attempts: MAX_ATTEMPTS });
    this.emitApiError(
      `Your message never reached Claude — it was typed in ${MAX_ATTEMPTS} times and the CLI never started a turn. Nothing was sent. Send it again; if that fails too, stop the session first.`,
    );
  }

  /**
   * Whether a message typed now would join the CLI's own queue for the turn
   * under way, which hands it to the model with the next tool result, or runs
   * it as a turn of its own once this one ends.
   *
   * Only while a turn is confirmed under way, and only into the input box: not
   * while a delivery is still confirming (its UserPromptSubmit would be taken
   * for this message's), and not while a permission or other dialog is waiting
   * on the user, since typed keys would answer it.
   */
  canTakeMidTurnMessage(): boolean {
    return (
      !!this.pty &&
      !this.exited &&
      this.turnInProgress &&
      this.deliveriesInFlight === 0 &&
      this.pendingPermissions.size === 0 &&
      this.pendingTuiDialogs.size === 0 &&
      this.blockingDialogOnScreen() === null
    );
  }

  /**
   * Type a message into the CLI while a turn is under way and leave it to the
   * CLI's queue. Resolves true once the CLI has queued it, false when the
   * message did not go in (it is then the caller's to send another way).
   *
   * Never retyped: a message the CLI queued but whose hook was lost would then
   * be queued twice. The transcript's enqueue record stands in for a lost hook.
   */
  sendMidTurnText(text: string): Promise<boolean> {
    const typed = this.midTurnChain.then(() => this.typeMidTurnText(text));
    this.midTurnChain = typed.catch(() => {});
    return typed;
  }

  private async typeMidTurnText(text: string): Promise<boolean> {
    const { sessionId, cliSessionId, cwd } = this.opts;
    const pty = this.pty;
    if (!pty || !this.canTakeMidTurnMessage()) {
      logDiag(sessionId, "pty:mid-turn-refused", { turnInProgress: this.turnInProgress, deliveries: this.deliveriesInFlight });
      return false;
    }
    // Started before typing, so it reads every entry the message leads to.
    this.heldFollower ??= new TranscriptPromptFollower(cliSessionId, cwd);
    this.midTurnTyping++;
    try {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const reported = new Promise<Record<string, unknown> | null>((resolve) => {
        this.midTurnAccepted = resolve;
        timer = setTimeout(() => resolve(null), MID_TURN_CONFIRM_MS);
      });
      const at = Date.now();
      logDiag(sessionId, "pty:mid-turn-send", { textLen: text.length, head: text.slice(0, 80), screenBefore: this.recentScreen() });
      await pty.sendText(text);
      const payload = await reported;
      if (timer) clearTimeout(timer);
      this.midTurnAccepted = null;
      const prompt = typeof payload?.prompt === "string" && payload.prompt ? payload.prompt : text;
      const key = promptMatchKey(prompt);
      this.readHeldFollower();
      if (!payload && !this.takeSeen("queued", key)) {
        logDiag(sessionId, "pty:mid-turn-unconfirmed", { waitedMs: Date.now() - at, screenAfter: this.recentScreen() });
        return false;
      }
      const promptId = typeof payload?.prompt_id === "string" ? payload.prompt_id : undefined;
      this.heldMidTurn.push({ key, at, promptId });
      logDiag(sessionId, "pty:mid-turn-queued", { waitedMs: Date.now() - at, viaHook: !!payload, held: this.heldMidTurn.length });
      return true;
    } finally {
      this.midTurnTyping--;
      this.releaseFollower();
    }
  }

  /** Whether messages typed mid-turn are still in the CLI's queue. After an
   *  interrupt, the CLI is starting a turn to take them up. */
  get holdsMidTurnMessages(): boolean {
    return this.heldMidTurn.length > 0;
  }

  /** Remove one `key` from what the follower has seen of `kind`. */
  private takeSeen(kind: keyof TranscriptPrompts, key: string): boolean {
    const i = this.heldSeen[kind].indexOf(key);
    if (i === -1) return false;
    this.heldSeen[kind].splice(i, 1);
    return true;
  }

  private readHeldFollower(): void {
    if (!this.heldFollower) return;
    const found = this.heldFollower.readNew();
    this.heldSeen.queued.push(...found.queued);
    this.heldSeen.absorbed.push(...found.absorbed);
    this.heldSeen.opened.push(...found.opened);
  }

  /** Stop following the transcript once nothing is held or being typed. */
  private releaseFollower(): void {
    if (this.heldMidTurn.length > 0 || this.midTurnTyping > 0) return;
    this.heldFollower = null;
    this.heldSeen = { queued: [], absorbed: [], opened: [] };
  }

  /**
   * Drop the held messages the transcript shows the CLI has taken up, and say
   * whether any of them opened a turn of their own (rather than being handed
   * over inside the turn they arrived in).
   */
  private reconcileHeld(): { opened: boolean } {
    if (this.heldMidTurn.length === 0) {
      this.releaseFollower();
      return { opened: false };
    }
    this.readHeldFollower();
    let openedTurn = false;
    this.heldMidTurn = this.heldMidTurn.filter((h) => {
      if (this.takeSeen("absorbed", h.key)) return false;
      if (!this.takeSeen("opened", h.key)) return true;
      openedTurn = true;
      return false;
    });
    this.releaseFollower();
    return { opened: openedTurn };
  }

  /**
   * Follow up a turn that ended (or was interrupted) with held messages not
   * yet seen taken up. Either the CLI opens a turn for them, and the session
   * carries on until that turn's Stop, or the transcript catches up to show
   * them handed over inside the turn that just ended, or nothing shows by the
   * deadline. In the last two no turn is coming, and the session goes idle
   * rather than spinning.
   */
  private watchHeldTakeUp(): void {
    this.stopHeldWatch();
    const armedAt = Date.now();
    const deadline = armedAt + HELD_TAKE_UP_MS;
    const check = () => {
      this.heldWatch = null;
      if (this.exited) return;
      if (this.reconcileHeld().opened) {
        // The CLI empties its queue into the one turn, so what was waiting
        // when this turn ended went with it. Anything typed since is new.
        this.heldMidTurn = this.heldMidTurn.filter((h) => h.at > armedAt);
        this.releaseFollower();
        logDiag(this.opts.sessionId, "pty:mid-turn-turn-opened", { held: this.heldMidTurn.length });
        return;
      }
      if (this.heldMidTurn.some((h) => h.at <= armedAt) && Date.now() < deadline) {
        this.heldWatch = setTimeout(check, HELD_POLL_MS);
        return;
      }
      // Typed since the turn ended, so into the CLI between turns, where it
      // opens a turn of its own: that one is still to be seen.
      this.heldMidTurn = this.heldMidTurn.filter((h) => h.at > armedAt);
      if (this.heldMidTurn.length > 0) {
        this.watchHeldTakeUp();
        return;
      }
      logDiag(this.opts.sessionId, "pty:mid-turn-no-turn");
      this.releaseFollower();
      this.turnInProgress = false;
      this.turnEnded = true;
      this.emit([
        {
          type: "message_done",
          message: { id: uuidv4(), role: "assistant", content: "", toolUses: [], blocks: [], timestamp: Date.now() },
        },
      ]);
    };
    this.heldWatch = setTimeout(check, HELD_POLL_MS);
  }

  private stopHeldWatch(): void {
    if (this.heldWatch) clearTimeout(this.heldWatch);
    this.heldWatch = null;
  }

  sendSlash(command: string): void {
    if (!this.pty) throw new Error("PtyRuntime not started");
    this.pty.sendSlash(command);
  }

  sendKey(key: string): void {
    if (!this.pty) throw new Error("PtyRuntime not started");
    this.pty.sendKey(key);
  }

  /**
   * Sends Esc to claude — the interactive REPL treats it as interrupt — and then
   * keeps pressing until nothing modal is left on screen (clearBlockingDialogs).
   */
  interrupt(): void {
    if (!this.pty) return;
    // Stop any in-flight delivery retry: the user asked for this turn to end, so
    // retyping the message they interrupted would restart it behind their back.
    this.sendEpoch++;
    this.dialogEpoch++;
    // A launch still inside its start window is no longer expected: the user
    // has ended the turn that reported it.
    this.clearLaunchExpectations();
    this.pty.sendKey("\x1b");
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve({ behavior: "deny", message: "interrupted" });
      this.recordAnswer(pending, "interrupted", "deny");
    }
    this.pendingPermissions.clear();
    // The Esc above dismissed any rendered TUI dialog with it.
    for (const dialog of this.pendingTuiDialogs.values()) this.recordAnswer(this.dialogAsked(dialog), "interrupted", "deny");
    this.pendingTuiDialogs.clear();
    // Esc also makes the CLI take up what is waiting in its queue, at once, as
    // a turn of its own. That turn opens with no UserPromptSubmit (the hook ran
    // when the message was typed), so it is the one still in progress.
    this.stopHeldWatch();
    this.reconcileHeld();
    this.turnInProgress = this.heldMidTurn.length > 0;
    if (this.turnInProgress) {
      this.turnEnded = false;
      this.watchHeldTakeUp();
    }
    void this.clearBlockingDialogs();
  }

  /**
   * Press Esc until no dialog is left on screen, so stopping really does clear
   * the CLI.
   *
   * One Esc cancels one dialog. A multi-step wizard (the /auto-mode-setup case
   * in 04281d0) puts up the next step instead, and cockpit then refuses every
   * send with "the CLI is waiting on a dialog" while the user, whose session is
   * already idle, has nothing left to press.
   *
   * Each pass wipes the screen buffer first and waits for the repaint an Esc
   * always triggers, so the check reads the CURRENT screen. That wipe is what
   * makes this safe rather than blind: the buffer is append-only, so a dismissed
   * dialog's own footer is still in its tail and an unwiped check would press
   * again forever. Blind repeats are the thing to avoid here — a second Esc at
   * an idle REPL opens the CLI's own rewind picker, i.e. a loop that did not
   * look would toggle a dialog rather than clear one. Bounded, so a dialog that
   * ignores Esc costs three keystrokes and not a spin.
   */
  private async clearBlockingDialogs(): Promise<void> {
    const MAX_PASSES = 3;
    const REPAINT_MS = 400;
    // Named so the report can say WHICH dialog went, and so a stop that had
    // nothing to clear stays silent — the common case is stopping a live turn,
    // where the spinner stopping is already the feedback.
    let cleared: string | null = null;
    for (let pass = 1; pass <= MAX_PASSES; pass++) {
      this.ptyOutputBuffer = "";
      await new Promise((resolve) => setTimeout(resolve, REPAINT_MS));
      if (this.exited || !this.pty) return;
      const dialog = this.blockingDialogOnScreen();
      if (!dialog) {
        if (cleared) {
          logDiag(this.opts.sessionId, "pty:dialog-clear-done", { passes: pass - 1, dialog: cleared });
          this.emit([{ type: "system_message", text: `Cleared the CLI's "${cleared}" dialog. Send your message again.` }]);
        }
        return;
      }
      cleared = dialog;
      logDiag(this.opts.sessionId, "pty:dialog-cleared", { pass, dialog });
      console.log(`[pty-runtime] clearing a CLI dialog for ${this.opts.sessionId.slice(0, 8)} (pass ${pass}): ${dialog}`);
      this.pty.sendKey("\x1b");
    }
    logDiag(this.opts.sessionId, "pty:dialog-clear-gave-up", { passes: MAX_PASSES, screen: this.recentScreen() });
    // Silence here would read as "stop did nothing", which is exactly what the
    // user sees anyway — say that Esc was refused so the terminal is the answer.
    this.emit([
      {
        type: "system_message",
        text: `The CLI is still showing its "${cleared}" dialog after ${MAX_PASSES} attempts to dismiss it. It has to be answered in the Claude TUI tab.`,
      },
    ]);
  }

  resize(cols: number, rows: number): void {
    this.pty?.resize(cols, rows);
  }

  async kill(signal?: string): Promise<void> {
    this.startAbort.abort(new StartCancelledError());
    this.cancelErrorDebounce();
    this.sendEpoch++;
    this.dialogEpoch++;
    if (this.pty) {
      this.pty.kill(signal);
      this.pty = null;
    }
    // Resolve any in-flight permission promises so the bridge subprocess can exit.
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve({ behavior: "deny", message: "session ended" });
      this.recordAnswer(pending, "ended", "deny");
    }
    this.pendingPermissions.clear();
    for (const dialog of this.pendingTuiDialogs.values()) this.recordAnswer(this.dialogAsked(dialog), "ended", "deny");
    this.pendingTuiDialogs.clear();
    // The process is going away, so nothing it launched is still running and
    // its program status no longer means anything.
    this.clearProgramStatus();
    this.toolCallsInFlight.clear();
    this.clearLaunchExpectations();
    this.agentRuntime.clear();
    this.clearRunningTasks();
    this.turnInProgress = false;
    this.heldMidTurn = [];
    this.stopHeldWatch();
    this.releaseFollower();
    await this.cleanup();
  }

  /**
   * Replace the running-task set from a payload's `background_tasks`, the CLI's
   * own account of what is still working. Payloads that carry it (Stop,
   * SubagentStop) are authoritative, including when the list is empty — an
   * empty list is how a finished agent is reported.
   */
  private syncRunningTasks(payload: Record<string, unknown>): void {
    const raw = payload.background_tasks;
    if (!Array.isArray(raw)) return;
    const running = new Set<string>();
    for (const entry of raw as { id?: unknown; status?: unknown }[]) {
      const id = stringOrEmpty(entry?.id);
      if (id && entry?.status === "running") running.add(id);
    }
    const before = this.runningTasks.size;
    this.runningTasks.clear();
    for (const id of running) {
      this.runningTasks.add(id);
      // The CLI naming an id as running is the strongest evidence that a
      // launch did start, even when its SubagentStart was missed and it has
      // not made a tool call yet: never let the start window fail it.
      this.takeLaunchExpectation(id);
    }
    // The runtime's per-agent state follows the same set: an id the CLI no
    // longer lists is not something a later stop or activity update should
    // claim still exists. A tool hook for it re-adds it (the missed start).
    for (const id of [...this.agentRuntime.keys()]) {
      if (!this.runningTasks.has(id)) this.agentRuntime.delete(id);
    }
    logDiag(this.opts.sessionId, "pty:background-tasks", { running: [...running], listed: raw.length, source: "hook" });
    this.reportRunningTasks(before);
  }

  /** The agents the CLI's task list currently reports running. */
  getRunningTaskIds(): string[] {
    return [...this.runningTasks];
  }

  /**
   * Report how much background work is running, so a session that is idle and
   * accepting input can still show that work it launched is going on. Emits
   * only when the count actually moved.
   */
  private reportRunningTasks(previous: number): void {
    if (this.runningTasks.size === previous) return;
    this.emit([{ type: "system_message", text: `__agents::${this.runningTasks.size}` }]);
  }

  /** Forget the running set, reporting the count so the sidebar and the
   *  `__agents::` gate do not keep work that is no longer there. `kill` and
   *  `interrupt` use this too; both end the work the set described. */
  clearRunningTasks(): void {
    const before = this.runningTasks.size;
    this.runningTasks.clear();
    this.reportRunningTasks(before);
  }

  /** Every running agent is gone (the CLI's `agents_killed` record names no
   *  ids in 2.1.326). A later tool hook re-adds a resumed one as running. */
  markAgentsKilled(): void {
    this.clearLaunchExpectations();
    this.agentRuntime.clear();
    this.clearRunningTasks();
  }

  /** The child an agent id names, or undefined for the main thread. The base
   *  hook schema omits `agent_id` there; a payload that sets it to the session
   *  id is the main thread reporting under both names. */
  private childAgentId(payload: Record<string, unknown>): string | undefined {
    const agentId = stringOrEmpty(payload.agent_id);
    if (!agentId || agentId === stringOrEmpty(payload.session_id)) return undefined;
    return agentId;
  }

  /**
   * Record what a child agent is doing and emit its running row.
   *
   * A hook for an id the runtime has not seen is the missed-start case: the
   * agent (often one launched by another agent) is working, so it is added to
   * the running set here rather than waiting for a start hook that will not
   * come. Only a present `agent_id` reaches this.
   */
  private reportAgentActivity(
    agentId: string,
    patch: {
      tool?: string;
      activity?: string;
      agentType?: string;
      description?: string;
      startedAt?: number;
      lastActivityAt?: number;
      summary?: string;
    },
  ): void {
    // Any report is evidence the agent exists; it clears a launch expectation
    // and contributes the description the Agent tool's launch carried.
    const expectedDescription = this.takeLaunchExpectation(agentId);
    const now = Date.now();
    let entry = this.agentRuntime.get(agentId);
    if (!entry) {
      entry = { startedAt: patch.startedAt ?? now, lastActivityAt: patch.lastActivityAt ?? now };
      this.agentRuntime.set(agentId, entry);
    }
    if (patch.startedAt !== undefined) entry.startedAt = patch.startedAt;
    if (patch.lastActivityAt !== undefined) entry.lastActivityAt = patch.lastActivityAt;
    if (patch.agentType !== undefined) entry.agentType = patch.agentType;
    if (patch.description !== undefined) entry.description = patch.description;
    else if (expectedDescription && !entry.description) entry.description = expectedDescription;
    if ("tool" in patch) entry.tool = patch.tool;

    const before = this.runningTasks.size;
    this.runningTasks.add(agentId);
    this.reportRunningTasks(before);

    const taskInfo: NonNullable<ParsedEvent["taskInfo"]> = {
      taskId: agentId,
      toolUseId: agentId,
      status: "running",
      title: entry.agentType || "Agent",
      description: entry.description || entry.agentType || "Subagent running",
      startedAt: entry.startedAt,
      lastActivityAt: entry.lastActivityAt,
    };
    if ("activity" in patch) taskInfo.activity = patch.activity;
    if (patch.summary !== undefined) taskInfo.summary = patch.summary;
    this.emit([{ type: "task_update", taskInfo }]);
  }

  /**
   * Evidence that an agent id exists, for a launch the CLI reported whose
   * start was missed. The transcript watcher calls this for each task
   * notification (Phase 3); the hooks and OSC child records call it here.
   */
  noteAgentEvidence(agentId: string): void {
    if (agentId) this.takeLaunchExpectation(agentId);
  }

  /** Stop expecting `agentId` to start, returning the description its launch
   *  carried. Undefined means it was not armed. */
  private takeLaunchExpectation(agentId: string): string | undefined {
    const expectation = this.agentLaunches.get(agentId);
    if (!expectation) return undefined;
    clearTimeout(expectation.timer);
    this.agentLaunches.delete(agentId);
    const entry = this.agentRuntime.get(agentId);
    if (expectation.description && entry && !entry.description) entry.description = expectation.description;
    return expectation.description;
  }

  private clearLaunchExpectations(): void {
    for (const expectation of this.agentLaunches.values()) clearTimeout(expectation.timer);
    this.agentLaunches.clear();
  }

  /** An `Agent` tool's result object in CLI 2.1.326 is the async launch's
   *  metadata, not the old "Async agent launched" text; a string result is
   *  the older shape and still parses. */
  private readAgentLaunch(response: unknown): { agentId: string; description?: string } | undefined {
    if (response && typeof response === "object" && !Array.isArray(response)) {
      const launch = response as Record<string, unknown>;
      // A synchronous Agent's result is an object too, and its text can
      // mention an agentId; only the async launch shape is a launch.
      if (stringOrEmpty(launch.status) !== "async_launched") return undefined;
      const agentId = stringOrEmpty(launch.agentId);
      if (agentId) return { agentId, description: stringOrEmpty(launch.description) || undefined };
    }
    // The older string shape only counts when it is a launch result, not an
    // agent report that happens to quote an id.
    if (typeof response === "string" && isAsyncLaunchOutput(response)) {
      const agentId = agentIdFromOutput(response);
      if (agentId) return { agentId };
    }
    return undefined;
  }

  /**
   * The Agent tool returned, so the CLI says this agent launched. Normally its
   * SubagentStart has already arrived, in which case there is nothing to
   * expect. If it has not, arm a window: anything that proves the agent exists
   * clears it, and a window that expires with no trace means the launch was
   * reported but never happened.
   */
  private noteAgentLaunch(payload: Record<string, unknown>): void {
    if (payload.tool_name !== "Agent") return;
    const launch = this.readAgentLaunch(payload.tool_response);
    if (!launch) return;
    const { agentId, description } = launch;
    const existing = this.agentRuntime.get(agentId);
    if (existing || this.runningTasks.has(agentId)) {
      // The start beat the launch's return. The description is still worth
      // putting on a row that does not have one yet: SubagentStart carries no
      // description, so without this the row only gets it at its first tool.
      this.takeLaunchExpectation(agentId);
      if (description && !existing?.description) {
        this.reportAgentActivity(agentId, { description, lastActivityAt: Date.now() });
      }
      return;
    }
    const pending = this.agentLaunches.get(agentId);
    if (pending) {
      if (description) pending.description = description;
      return;
    }
    const timer = setTimeout(() => this.failNeverStartedLaunch(agentId), LAUNCH_START_TIMEOUT_MS);
    this.agentLaunches.set(agentId, { timer, description });
    logDiag(this.opts.sessionId, "pty:agent-launch-pending", { agentId, description: description ?? null });
  }

  /** The window closed with no hook, tool, OSC child or notification: the CLI
   *  reported a launch that never happened. Say so instead of spinning. */
  private failNeverStartedLaunch(agentId: string): void {
    const expectation = this.agentLaunches.get(agentId);
    if (!expectation) return;
    this.agentLaunches.delete(agentId);
    // A list that names it running wins over a window that was armed before
    // that list arrived.
    if (this.exited || !this.pty || this.runningTasks.has(agentId)) return;
    const before = this.runningTasks.size;
    this.runningTasks.delete(agentId);
    this.agentRuntime.delete(agentId);
    this.reportRunningTasks(before);
    logDiag(this.opts.sessionId, "pty:agent-launch-never-started", { agentId });
    this.emit([
      {
        type: "task_update",
        taskInfo: {
          taskId: agentId,
          toolUseId: agentId,
          status: "failed",
          title: "Agent",
          description: expectation.description || "Agent",
          summary: LAUNCH_NEVER_STARTED_SUMMARY,
          lastActivityAt: Date.now(),
        },
      },
    ]);
  }

  /**
   * A subagent's request failed. Only that agent ends: the parent's turn may
   * still be running, and the same error text on the parent's screen is not a
   * session-level error, so screen matching is muted for a moment and the
   * matched line is held out until the screen moves on. The row carries the
   * provider's own sentence when the hook has one (CLI 2.1.326 sends
   * `error_details`; older shapes used `error_message`, and a generic API
   * failure puts its message in `last_assistant_message`).
   */
  private failChildAgent(agentId: string, payload: Record<string, unknown>): void {
    // "Unknown error" is the hook's placeholder, and it must not stop the
    // chain: a real generic failure carries its sentence in the last message.
    const reported = [payload.error_details, payload.error_message, payload.last_assistant_message]
      .map(stringOrEmpty)
      .find((text) => text && text !== "Unknown error");
    const errorType = stringOrEmpty(payload.error) || stringOrEmpty(payload.error_type) || "unknown";
    const summary = reported ?? (errorType === "unknown" ? "The agent failed." : `The agent failed (${errorType}).`);
    // If the child's error text reached the screen first (the CLI paints it
    // and fires the hook moments later), it has already armed the 10s API
    // error debounce. That timer belongs to this child, not the session: drop
    // it, and keep matching the same line out until the screen moves on. If
    // the paint has not arrived yet, the next error line to appear is still
    // this child's. A genuine parent failure arrives through its own
    // StopFailure either way.
    const screenError = this.apiErrorOnScreen();
    if (screenError) {
      this.cancelErrorDebounce();
      this.mutedScreenErrorCode = screenErrorCode(screenError);
      this.muteNextScreenErrorUntil = 0;
    } else {
      this.muteNextScreenErrorUntil = Date.now() + 2 * SCREEN_ERROR_SUPPRESSION_MS;
    }
    // The hook is evidence the agent existed, so a launch expectation armed
    // for it must not fail the row a second time when its window closes.
    this.takeLaunchExpectation(agentId);
    const entry = this.agentRuntime.get(agentId);
    const agentType = entry?.agentType || stringOrEmpty(payload.agent_type) || undefined;
    const before = this.runningTasks.size;
    this.runningTasks.delete(agentId);
    this.agentRuntime.delete(agentId);
    this.reportRunningTasks(before);
    this.suppressScreenErrorsUntil = Date.now() + SCREEN_ERROR_SUPPRESSION_MS;
    logDiag(this.opts.sessionId, "pty:subagent-failed", { agentId, errorType });
    // An entry the runtime no longer holds (a pruned start) must not overwrite
    // the row's own title and description with placeholders: an empty
    // description leaves the stored one in place, and no title does too.
    const taskInfo: NonNullable<ParsedEvent["taskInfo"]> = {
      taskId: agentId,
      toolUseId: agentId,
      status: "failed",
      description: entry?.description || agentType || "",
      summary: summary.slice(0, 500),
      lastActivityAt: Date.now(),
    };
    if (agentType) taskInfo.title = agentType;
    this.emit([{ type: "task_update", taskInfo }]);
  }

  /**
   * Record the permission mode a hook payload reports, which is the truth
   * about what governs the CLI's tool calls: it can differ from the mode the
   * spawn asked for, and the CLI changes it itself (plan mode, the auto
   * classifier's fallback to prompting). Every change is reported out as
   * `__cli_perm_mode::<mode>` so the UI shows what is really happening rather
   * than what was requested, and logged beside the expected mode, since a
   * mismatch is what explains a session behaving unlike its selector.
   */
  private notePayloadMode(payload: Record<string, unknown>, source: string): void {
    const actual = payload.permission_mode;
    if (typeof actual !== "string" || !actual || actual === this.cliPermissionMode) return;
    this.cliPermissionMode = actual;
    logDiag(this.opts.sessionId, "pty:cli-permission-mode", {
      mode: actual,
      expected: this.opts.expectedPermissionMode,
      source,
    });
    this.emit([{ type: "system_message", text: `__cli_perm_mode::${actual}` }]);
  }

  /** Called by SessionManager.respondToPermission when this session is on the
   *  pty runtime. `always` is the user's "don't ask again" choice;
   *  `answeredBy` says who decided, for the record telemetry cannot keep. */
  notifyPermissionDecision(
    requestId: string,
    decision: PermissionDecision,
    opts?: { always?: boolean; answeredBy?: PermissionAnswerer },
  ): boolean {
    const answeredBy = opts?.answeredBy ?? "you";
    // A TUI-only dialog has no hook response channel — the CLI refused the
    // hook's allow (frontier models require interactive confirmation for
    // self-modifying writes), or the dialog is one the CLI never routes
    // through a hook (network access), and it is sitting on a rendered dialog.
    // The only way to answer is keystrokes into the PTY cockpit owns: "1"
    // selects the dialog's Yes option, Esc cancels it, and on the network
    // dialog "2" is its "Yes, and don't ask again for <host>".
    const dialog = this.pendingTuiDialogs.get(requestId);
    if (dialog) {
      if (!this.pty) {
        this.pendingTuiDialogs.delete(requestId);
        return false;
      }
      if (dialog.kind === "network" && !this.networkDialogShows(dialog.host)) {
        // Keystrokes answer whichever dialog is on screen, so an answer meant
        // for one host must not land on a dialog about another. A no needs no
        // keys: the host it refuses is not being asked about, so the card just
        // goes. A yes is raised again, to answer once the screen shows its host.
        if (decision.behavior !== "allow") {
          this.pendingTuiDialogs.delete(requestId);
          this.recordAnswer(this.dialogAsked(dialog), answeredBy, "deny");
          logDiag(this.opts.sessionId, "pty:network-dialog-deny-not-shown", { requestId, host: dialog.host ?? null });
          return true;
        }
        logDiag(this.opts.sessionId, "pty:network-dialog-host-mismatch", { requestId, host: dialog.host ?? null });
        this.emit([
          {
            type: "system_message",
            text: `Not allowing ${dialog.host}: the CLI is asking about a different host right now. Answer that request first.`,
          },
        ]);
        this.emitNetworkRequest(requestId, dialog.host, dialog.command);
        return false;
      }
      this.pendingTuiDialogs.delete(requestId);
      this.recordAnswer(this.dialogAsked(dialog), answeredBy, decision.behavior);
      const key = decision.behavior !== "allow" ? "\x1b" : dialog.kind === "network" && opts?.always ? "2" : "1";
      logDiag(this.opts.sessionId, "pty:tui-dialog-decision", {
        requestId,
        kind: dialog.kind,
        behavior: decision.behavior,
        always: !!opts?.always,
      });
      this.pty.sendKey(key);
      // The answered dialog's frames are still in the append-only buffer, and
      // blockingDialogOnScreen would read them as a dialog still waiting.
      if (dialog.kind === "network") this.ptyOutputBuffer = "";
      return true;
    }
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      logDiag(this.opts.sessionId, "pty:permission-decision-unmatched", { requestId, behavior: decision.behavior });
      return false;
    }
    this.pendingPermissions.delete(requestId);
    logDiag(this.opts.sessionId, "pty:permission-decision", {
      requestId,
      behavior: decision.behavior,
      pending: this.pendingPermissions.size,
    });
    pending.resolve(decision);
    this.recordAnswer(pending, answeredBy, decision.behavior);
    return true;
  }

  /** What a rendered dialog was asking about, for its answer's record. */
  private dialogAsked(dialog: { kind: "permission"; tool: string; raisedAt: number } | { kind: "network"; raisedAt: number }): {
    toolName: string;
    raisedAt: number;
  } {
    return { toolName: dialog.kind === "network" ? NETWORK_ACCESS_TOOL : dialog.tool, raisedAt: dialog.raisedAt };
  }

  /**
   * Store who answered a prompt and how long it waited. Telemetry times the
   * wait (tool.blocked_on_user) but cannot say whether the user or cockpit's
   * bypass answered, which is the difference between waiting on the user and
   * not; the tool call's id lets Insights join the two.
   */
  private recordAnswer(
    asked: { toolName: string; toolUseId?: string; raisedAt: number },
    answeredBy: PermissionAnswerer,
    decision: PermissionDecision["behavior"],
  ): void {
    if (!this.telemetryApplied) return;
    const now = Date.now();
    const kind =
      asked.toolName === "AskUserQuestion"
        ? "question"
        : asked.toolName === "ExitPlanMode"
          ? "plan"
          : asked.toolName === NETWORK_ACCESS_TOOL
            ? "network"
            : "permission";
    this.opts.telemetry?.recordLocal(this.opts.sessionId, [
      {
        name: PERMISSION_ANSWER,
        timeMs: asked.raisedAt,
        endMs: now,
        value: now - asked.raisedAt,
        attrs: {
          tool_name: asked.toolName,
          ...(asked.toolUseId ? { tool_use_id: asked.toolUseId } : {}),
          kind,
          answered_by: answeredBy,
          decision,
        },
      },
    ]);
  }

  private buildHandler(): SessionHookHandler {
    return {
      onCwdChanged: (cwd) => {
        // Every event carries it, so only a change is news. The original
        // directory is passed back too: leaving a worktree returns there.
        if (cwd === (this.lastCwd ?? this.opts.cwd)) return;
        this.lastCwd = cwd;
        logDiag(this.opts.sessionId, "pty:cwd-changed", { cwd });
        this.opts.onCwdChanged?.(cwd);
      },
      onPreToolUse: async (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
        const cliSession = typeof payload.session_id === "string" ? payload.session_id.slice(0, 8) : "none";
        const toolUseId = typeof payload.tool_use_id === "string" ? payload.tool_use_id.slice(0, 12) : "none";
        logDiag(this.opts.sessionId, "hook:PreToolUse", { tool: toolName, toolUseId });
        console.log(`[pty-runtime] PreToolUse: tool=${toolName} cli_session=${cliSession} tool_use_id=${toolUseId}`);
        this.notePayloadMode(payload, "PreToolUse");
        // Remembered so a later TUI-only permission dialog (see onNotification)
        // can name the tool it is most likely gating.
        this.lastPreToolUse = { tool: toolName, input: payload.tool_input as Record<string, unknown> | undefined };
        this.noteToolCall(payload, toolName);
        let events = translateHookEvent("PreToolUse", payload);
        if (this.turnEnded && this.runningTasks.size > 0) {
          // The turn is over and background work is still going, so this tool
          // call is that work's, not the user's turn resuming. Keep the tool
          // card, drop only the status signal (see turnEnded).
          events = events.filter((e) => !(e.type === "system_message" && e.text === "__tool_use_start"));
        }
        this.emit(events);
        // Read after the status gate: this hook's own arrival must not change
        // whether the gate sees background work still running.
        const agentId = this.childAgentId(payload);
        if (agentId) {
          this.reportAgentActivity(agentId, { tool: toolName, activity: toolName, lastActivityAt: Date.now() });
        }
        return this.sandboxEscapeAsk(toolName, payload.tool_input);
      },
      onPostToolUse: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
        const cliSession = typeof payload.session_id === "string" ? payload.session_id.slice(0, 8) : "none";
        const toolUseId = typeof payload.tool_use_id === "string" ? payload.tool_use_id.slice(0, 12) : "none";
        logDiag(this.opts.sessionId, "hook:PostToolUse", { tool: toolName, toolUseId });
        console.log(`[pty-runtime] PostToolUse: tool=${toolName} cli_session=${cliSession} tool_use_id=${toolUseId}`);
        this.settleToolCall(payload);
        const agentId = this.childAgentId(payload);
        if (agentId) {
          // "" clears the row's current-tool line; an omitted activity would
          // leave the last tool showing after it finished.
          this.reportAgentActivity(agentId, { tool: undefined, activity: "", lastActivityAt: Date.now() });
        }
        this.noteAgentLaunch(payload);
        this.emit(translateHookEvent("PostToolUse", payload));
      },
      // Fires as the CLI starts (and on resume, /clear and compaction). It is
      // here for one thing: its payload carries the permission mode, so it is
      // known before any message is sent. Returns nothing, so no context is
      // added to the session.
      onPostToolUseFailure: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
        logDiag(this.opts.sessionId, "hook:PostToolUseFailure", {
          tool: toolName,
          error: String(payload.error ?? "").slice(0, 160),
          isTimeout: payload.is_timeout === true,
        });
        this.settleToolCall(payload);
        const agentId = this.childAgentId(payload);
        if (agentId) {
          this.reportAgentActivity(agentId, { tool: undefined, activity: "", lastActivityAt: Date.now() });
        }
        this.emit(translateHookEvent("PostToolUseFailure", payload));
      },
      onPermissionDenied: (payload) => {
        const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
        logDiag(this.opts.sessionId, "hook:PermissionDenied", {
          tool: toolName,
          reason: String(payload.reason ?? "").slice(0, 160),
        });
        this.emit(translateHookEvent("PermissionDenied", payload));
      },
      onSessionEnd: (payload) => {
        logDiag(this.opts.sessionId, "hook:SessionEnd", { reason: payload.reason });
        this.emit(translateHookEvent("SessionEnd", payload));
      },
      onElicitation: (payload) => {
        // Only observed, never answered: an elicitation is a form in the
        // terminal, and a hook allow/deny would decide it without the user.
        logDiag(this.opts.sessionId, "hook:Elicitation", {
          server: payload.mcp_server_name,
          message: String(payload.message ?? "").slice(0, 160),
        });
        this.emit(translateHookEvent("Elicitation", payload));
      },
      onElicitationResult: (payload) => {
        logDiag(this.opts.sessionId, "hook:ElicitationResult", {
          server: payload.mcp_server_name,
          action: payload.action,
        });
        this.emit(translateHookEvent("ElicitationResult", payload));
      },
      onTaskCreated: (payload) => {
        logDiag(this.opts.sessionId, "hook:TaskCreated", { task: payload.task_id, subject: payload.task_subject });
        this.emit(translateHookEvent("TaskCreated", payload));
      },
      onTaskCompleted: (payload) => {
        logDiag(this.opts.sessionId, "hook:TaskCompleted", { task: payload.task_id, subject: payload.task_subject });
        this.emit(translateHookEvent("TaskCompleted", payload));
      },
      onTeammateIdle: (payload) => {
        logDiag(this.opts.sessionId, "hook:TeammateIdle", { teammate: payload.teammate_name, team: payload.team_name });
        this.emit(translateHookEvent("TeammateIdle", payload));
      },
      onSessionStart: (payload) => {
        this.notePayloadMode(payload, "SessionStart");
      },
      onStop: (payload) => {
        this.notePayloadMode(payload, "Stop");
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        const lastMsg = typeof payload.last_assistant_message === "string" ? payload.last_assistant_message : "";
        // JOB-DEBUG: a Stop with an empty last_assistant_message is the exact
        // "went idle without an assistant message" failure signature. Capture it.
        logDiag(this.opts.sessionId, "hook:Stop", {
          lastMsgLen: lastMsg.length,
          lastMsgHead: lastMsg.slice(0, 160),
          stopHookActive: payload.stop_hook_active,
          payloadKeys: Object.keys(payload),
        });
        console.log(`[pty-runtime] Stop hook received for session ${this.opts.sessionId.slice(0, 8)}`);
        // The turn has ended: from here a tool call belongs to background work,
        // not the user's turn. The same payload carries the authoritative list
        // of what is still running.
        this.turnEnded = true;
        this.syncRunningTasks(payload);
        this.stopHeldWatch();
        // A message typed mid-turn that this turn never reached a tool result
        // for is still in the CLI's queue, and the CLI runs it as a turn of its
        // own straight away. Nothing announces that turn: its UserPromptSubmit
        // fired when the message was typed. So the session is not let go idle
        // while that is still possible (see watchHeldTakeUp).
        //
        // A Stop from a later turn than the one a message was typed into is
        // the end of the turn that took it up: the CLI empties its whole queue
        // into the next turn, and that turn has its own prompt id.
        const stopPromptId = typeof payload.prompt_id === "string" ? payload.prompt_id : undefined;
        if (stopPromptId) this.heldMidTurn = this.heldMidTurn.filter((h) => !h.promptId || h.promptId === stopPromptId);
        this.reconcileHeld();
        const continues = this.heldMidTurn.length > 0;
        this.turnInProgress = continues;
        logDiag(this.opts.sessionId, "pty:turn-ended", { runningTasks: this.runningTasks.size, heldMidTurn: this.heldMidTurn.length });
        const events = translateHookEvent("Stop", payload);
        if (continues) {
          this.turnEnded = false;
          events.push({ type: "system_message", text: TURN_CONTINUES });
          this.watchHeldTakeUp();
        }
        this.emit(events);
      },
      onStopFailure: (payload) => {
        // A subagent's own failed request carries its agent id. Only that
        // agent has failed: the parent's turn, screen and error state are not
        // this failure's. A session-level failure has no agent id and keeps
        // the path below exactly.
        const childAgent = this.childAgentId(payload);
        if (childAgent) {
          this.failChildAgent(childAgent, payload);
          return;
        }
        const errorType = typeof payload.error_type === "string" ? payload.error_type : "unknown";
        const hookMessage = typeof payload.error_message === "string" ? payload.error_message : "";
        // The hook reports plenty of failures it has no words for: an upstream
        // 4xx relayed by the format proxy arrives as error_type "unknown" with
        // error_message "Unknown error", while the CLI has already printed the
        // provider's own sentence to the screen ("API Error: 400 This Go model
        // requires Global regions. Select Global in your workspace's Privacy
        // settings to use it." — measured live 2026-09-21, and the only text
        // that said what to actually do). Passing the payload through verbatim
        // surfaces "Unknown error (unknown)" and throws that away twice over,
        // since cancelling the debounce below also drops the scraped copy
        // scanForErrors was holding. So when the payload says nothing, read the
        // screen before clearing it.
        const screenError = hookMessage && hookMessage !== "Unknown error" ? null : this.apiErrorOnScreen();
        const errorMessage = screenError ?? (hookMessage || "Unknown error");
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        this.turnInProgress = false;
        this.heldMidTurn = [];
        this.stopHeldWatch();
        this.releaseFollower();
        logDiag(this.opts.sessionId, "hook:StopFailure", {
          errorType,
          errorMessage: errorMessage.slice(0, 200),
          fromScreen: !!screenError,
        });
        console.log(`[pty-runtime] StopFailure hook for session ${this.opts.sessionId.slice(0, 8)}: ${errorType} - ${errorMessage}`);
        this.emit(translateHookEvent("StopFailure", { ...payload, error_message: errorMessage }));
        // A scraped message already carries its own "(HTTP nnn)"; tacking the
        // hook's placeholder type onto it would only re-add the noise.
        this.opts.onError(screenError ?? `${errorMessage} (${errorType})`);
      },
      onUserPromptSubmit: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        logDiag(this.opts.sessionId, "pty:hook-user-prompt-submit", {
          armed: !!this.promptAccepted,
          runningTasks: this.runningTasks.size,
        });
        this.notePayloadMode(payload, "UserPromptSubmit");
        // A message typed while the turn was under way: the CLI has queued it
        // and the turn carries on, so nothing here starts a new one.
        if (this.midTurnAccepted) {
          this.midTurnAccepted(payload);
          this.midTurnAccepted = null;
          return;
        }
        this.promptAccepted?.();
        this.turnInProgress = true;
        // A parent turn is starting, so the gate closes: this turn's tool calls
        // are the user's, whatever background work is still going. The CLI
        // submits a prompt of its own when it resumes the parent after a
        // launched agent finishes, which is why this is also the signal that the
        // session is working again — a resumed turn that answers in text alone
        // makes no tool call, so `__tool_use_start` never arrives and the
        // session would sit idle while it typed.
        //
        // The running-task count is NOT cleared here. Background work outlives
        // the turn that launched it, and the user can send a message while it
        // runs; the next Stop re-syncs the truth either way.
        this.turnEnded = false;
        this.emit(translateHookEvent("UserPromptSubmit", payload));
      },
      onUserPromptExpansion: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        this.promptAccepted?.();
        const cmd = typeof payload.command_name === "string" ? payload.command_name : "unknown";
        const sid = this.opts.sessionId.slice(0, 8);
        console.log(`[pty-runtime] UserPromptExpansion: command=${cmd}, session=${sid}`);
        this.emit(translateHookEvent("UserPromptExpansion", payload));
      },
      onSubagentStart: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        const cliSession = typeof payload.session_id === "string" ? payload.session_id.slice(0, 8) : "none";
        const toolUseId = typeof payload.tool_use_id === "string" ? payload.tool_use_id.slice(0, 12) : "none";
        const agentType = typeof payload.agent_type === "string" ? payload.agent_type : "unknown";
        const desc = typeof payload.description === "string" ? payload.description.slice(0, 80) : "";
        console.log(`[pty-runtime] SubagentStart: cli_session=${cliSession} tool_use_id=${toolUseId} type=${agentType} desc="${desc}"`);
        console.log(`[pty-runtime] SubagentStart full payload keys: ${Object.keys(payload).join(", ")}`);
        // Optimistic: the first authoritative list arrives with the parent's
        // Stop, and waiting for it would leave the indicator dark while an
        // agent was plainly launching. The row carries the agent type and the
        // start time; its description, when the start hook has none, comes
        // from the Agent tool's launch result (see noteAgentLaunch).
        const startedAgent = this.childAgentId(payload);
        if (startedAgent) {
          const existing = this.agentRuntime.get(startedAgent);
          const now = Date.now();
          this.reportAgentActivity(startedAgent, {
            lastActivityAt: now,
            ...(existing ? {} : { startedAt: now }),
            agentType: agentType === "unknown" ? undefined : agentType,
            description: stringOrEmpty(payload.description) || undefined,
          });
        }
        logDiag(this.opts.sessionId, "pty:subagent-start", { agentId: startedAgent || null, running: this.runningTasks.size });
      },
      onSubagentStop: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        const cliSession = typeof payload.session_id === "string" ? payload.session_id.slice(0, 8) : "none";
        const toolUseId = typeof payload.tool_use_id === "string" ? payload.tool_use_id.slice(0, 12) : "none";
        const agentType = typeof payload.agent_type === "string" ? payload.agent_type : "unknown";
        console.log(`[pty-runtime] SubagentStop: cli_session=${cliSession} tool_use_id=${toolUseId} type=${agentType}`);
        console.log(`[pty-runtime] SubagentStop full payload keys: ${Object.keys(payload).join(", ")}`);
        // The stop itself completes nothing: it fires ~90ms after the start
        // while this very payload's background_tasks still reports the agent
        // running, and stops also arrive for ids that never started here. It
        // is still the last direct word from the agent, so its summary and
        // last activity update the row. The translator would mark it complete,
        // so its per-id update is dropped and replaced here, where the known
        // ids are in scope.
        const stoppedAgent = this.childAgentId(payload);
        const expected = !!stoppedAgent && this.agentLaunches.has(stoppedAgent);
        const known = !!stoppedAgent && (expected || this.agentRuntime.has(stoppedAgent) || this.runningTasks.has(stoppedAgent));
        if (stoppedAgent && known) {
          const lastMessage = typeof payload.last_assistant_message === "string" ? payload.last_assistant_message : "";
          this.reportAgentActivity(stoppedAgent, {
            tool: undefined,
            activity: "",
            lastActivityAt: Date.now(),
            summary: lastMessage.slice(0, 500) || undefined,
          });
        }
        // An empty list here is not final either: it can arrive while the
        // agents it belongs to are still working, and treating it as "all
        // done" wiped the set a returning page depends on.
        const tasksPayload = withoutEmptyBackgroundTasks(payload);
        this.syncRunningTasks(tasksPayload);
        logDiag(this.opts.sessionId, "pty:subagent-stop", {
          agentId: stoppedAgent || null,
          running: this.runningTasks.size,
          hadList: Array.isArray(payload.background_tasks),
        });
        this.emit(translateHookEvent("SubagentStop", tasksPayload).filter((e) => e.type !== "task_update"));
      },
      onPreCompact: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        // A /compact typed into the REPL is accepted here: the CLI fires
        // PreCompact but no UserPromptSubmit, and a real compaction outlasts
        // the confirm window. Without this the send was retyped three times
        // and reported as never reaching Claude. It says nothing of any other
        // message being delivered.
        if (this.delivering.startsWith("/compact")) this.promptAccepted?.();
        logDiag(this.opts.sessionId, "hook:PreCompact", { trigger: payload.trigger, payloadKeys: Object.keys(payload) });
        console.log(`[pty-runtime] PreCompact for session ${this.opts.sessionId.slice(0, 8)}`);
        this.emit(translateHookEvent("PreCompact", payload));
      },
      onPostCompact: (payload) => {
        this.cancelErrorDebounce();
        this.ptyOutputBuffer = "";
        logDiag(this.opts.sessionId, "hook:PostCompact", { trigger: payload.trigger, payloadKeys: Object.keys(payload) });
        console.log(`[pty-runtime] PostCompact for session ${this.opts.sessionId.slice(0, 8)}`);
        this.emit(translateHookEvent("PostCompact", payload));
      },
      onNotification: (payload) => {
        this.cancelErrorDebounce();
        this.emit(translateHookEvent("Notification", payload));
        // "Claude needs your permission" arriving OUTSIDE the PermissionRequest
        // hook flow means the CLI rendered an interactive-only dialog — on
        // frontier models a hook allow does not satisfy self-modification
        // writes (.claude skills, dotfiles), and the session hangs invisibly.
        // Surface it as a real permission request; the decision comes back via
        // notifyPermissionDecision, which answers with PTY keystrokes.
        const message = typeof payload.message === "string" ? payload.message : "";
        // The CLI types every notification, and the type is stable where the
        // wording is not. The message check stays for older payloads.
        const type = typeof payload.notification_type === "string" ? payload.notification_type : "";
        // Every typed notification belongs in the log, so a session that
        // behaved oddly can be read back. idle_prompt fires at every turn end
        // and is not worth the line.
        if (type && type !== "idle_prompt") {
          logDiag(this.opts.sessionId, "pty:notification", { type, message: message.slice(0, 120) });
        }
        if (/sandboxed command needs network access/i.test(message)) {
          void this.raiseNetworkAccessRequest();
          return;
        }
        if (type === "elicitation_dialog" || type === "elicitation_url_dialog" || type === "agent_needs_input") {
          // A dialog cockpit has no card for: a form, a sign-in page, or an
          // agent's own question. Saying so plainly is the whole point — the
          // session is waiting on a person and nothing else would say it.
          logDiag(this.opts.sessionId, "pty:dialog-notification", { type, message: message.slice(0, 160) });
          this.emit([
            {
              type: "system_message",
              text: `The CLI is waiting on a dialog in the Claude TUI tab${message ? `: ${message}` : ` (${type})`}. Answer it there; cockpit cannot.`,
            },
          ]);
          return;
        }
        // The type is the reliable signal; the wording check stays because it
        // is what carried this before the type was read at all.
        if (type === "permission_prompt" || type === "worker_permission_prompt" || /needs your permission/i.test(message)) {
          // The CLI notifies for a dialog it rendered itself AND for one it is
          // waiting on cockpit's hook response for, and nothing says which: the
          // message names no tool, and the last tool seen need not be the one
          // asking, since a background agent's calls carry on while a dialog
          // waits (a question up, the agent running Bash). Rescuing
          // a dialog that has a hook request gives the user a second card, and
          // a rescued dialog is answered with keys, which land on whatever
          // dialog is on screen: under bypass the "1" meant for a phantom Bash
          // prompt picked the question's first option. While any hook request
          // waits, the CLI has a channel back and nothing is rescued. Requests
          // the CLI settles without cockpit are released as their tool calls
          // finish (settleToolCall), so a stale one does not hold this off.
          if (this.pendingPermissions.size > 0) {
            logDiag(this.opts.sessionId, "pty:tui-dialog-skipped-hook-pending", {
              pending: [...this.pendingPermissions.values()].map((p) => p.toolName),
            });
            return;
          }
          const tool = this.lastPreToolUse?.tool ?? "unknown";
          const requestId = `tui-${newPermissionRequestId()}`;
          this.pendingTuiDialogs.set(requestId, { kind: "permission", tool, raisedAt: Date.now() });
          logDiag(this.opts.sessionId, "pty:tui-dialog-detected", { requestId, lastTool: this.lastPreToolUse?.tool ?? null });
          this.emit([
            {
              type: "permission_request",
              requestId,
              toolName: tool,
              toolInput: this.lastPreToolUse?.input ? JSON.stringify(this.lastPreToolUse.input) : "",
              rawToolInput: this.lastPreToolUse?.input,
              interactiveOnly: true,
            },
          ]);
        }
        // Everything else the CLI notifies about (auth_success, quota_*,
        // agent_completed, model fallbacks) needs no action here.
      },
      onPermissionRequest: (payload) => this.handlePermissionRequest(payload),
    };
  }

  /**
   * The CLI's network dialog ("Network request outside of sandbox") is drawn in
   * the terminal only: no PermissionRequest reaches cockpit, and the sandboxed
   * command's connection waits on it. It is raised here as a request whose
   * answer goes back as the dialog's own keys. Its host is read off the screen,
   * given a moment to paint, since the notification can arrive first.
   */
  private async raiseNetworkAccessRequest(): Promise<void> {
    const epoch = this.dialogEpoch;
    let host = this.networkDialogHost();
    for (let i = 0; !host && i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Stop dismissed the dialog while its host was being read: raising a
      // card now would ask about nothing, and block every send behind it.
      if (this.exited || this.dialogEpoch !== epoch) return;
      host = this.networkDialogHost();
    }
    // A repeat notification for a dialog that already has a card would give the
    // user two cards the client cannot merge. Only a host no pending card names
    // is a new request.
    const pending = [...this.pendingTuiDialogs.values()].filter((d) => d.kind === "network");
    if (pending.some((d) => !host || !d.host || d.host === host)) {
      logDiag(this.opts.sessionId, "pty:network-dialog-already-raised", { host: host ?? null });
      return;
    }
    const requestId = `tui-${newPermissionRequestId()}`;
    const lastCommand = this.lastPreToolUse?.tool === "Bash" ? this.lastPreToolUse.input?.command : undefined;
    const command = typeof lastCommand === "string" ? lastCommand : undefined;
    this.pendingTuiDialogs.set(requestId, { kind: "network", host, command, raisedAt: Date.now() });
    logDiag(this.opts.sessionId, "pty:network-dialog-detected", { requestId, host: host ?? null });
    this.emitNetworkRequest(requestId, host, command);
  }

  private emitNetworkRequest(requestId: string, host: string | undefined, command: string | undefined): void {
    const input: Record<string, unknown> = { ...(host ? { host } : {}), ...(command ? { command } : {}) };
    this.emit([
      {
        type: "permission_request",
        requestId,
        toolName: NETWORK_ACCESS_TOOL,
        toolInput: JSON.stringify(input),
        rawToolInput: input,
        interactiveOnly: true,
        // Carries the card's "always" choice back to notifyPermissionDecision.
        permissionSuggestions: [
          {
            type: "addRules",
            rules: [{ toolName: NETWORK_ACCESS_TOOL, ruleContent: host ?? "" }],
            behavior: "allow",
            destination: "localSettings",
          },
        ],
      },
    ]);
  }

  /**
   * The host the network dialog on screen asks about. The TUI repaints the
   * dialog in pieces, so a single frame can come out with characters missing;
   * over the frames in the buffer the true name is the most common reading.
   */
  private networkDialogHost(): string | undefined {
    const counts = new Map<string, number>();
    for (const m of this.recentScreen(4000).matchAll(/Host:\s*([A-Za-z0-9.*[\]:-]+)/g)) {
      counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
    }
    let best: string | undefined;
    for (const [host, n] of counts) {
      const bestN = best ? (counts.get(best) ?? 0) : 0;
      if (n > bestN || (n === bestN && best && host.length > best.length)) best = host;
    }
    return best;
  }

  /** Whether the screen is showing the network dialog for `host`. Unknown on
   *  either side counts as a match: only a readable, different host refuses. */
  private networkDialogShows(host: string | undefined): boolean {
    const onScreen = this.networkDialogHost();
    return !host || !onScreen || onScreen === host;
  }

  /**
   * A Bash call asking to leave the sandbox is answered "ask", which makes the
   * CLI raise a permission prompt for it in every mode, auto included, instead
   * of deciding it without one. The prompt arrives as an ordinary
   * PermissionRequest, and cockpit never auto-approves an escape. Calls that
   * cannot actually leave (no sandbox, or unsandboxed commands disallowed) get
   * no answer, so they are not held up by a prompt about nothing.
   */
  private async sandboxEscapeAsk(toolName: string, input: unknown): Promise<HookResponse | undefined> {
    if (toolName !== "Bash" || !isSandboxEscape(input)) return undefined;
    if (!(await sandboxEscapePossible(this.opts.cwd, this.opts.sandbox?.enabled === true))) return undefined;
    logDiag(this.opts.sessionId, "pty:sandbox-escape-ask", {});
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: "Runs outside the sandbox",
        },
      }),
      exitCode: 0,
    };
  }

  /** Remember a tool call from its PreToolUse until it finishes. */
  private noteToolCall(payload: Record<string, unknown>, tool: string): void {
    const id = stringOrEmpty(payload.tool_use_id);
    if (!id) return;
    this.toolCallsInFlight.set(id, {
      tool,
      input: JSON.stringify(payload.tool_input ?? null),
      agentId: this.childAgentId(payload),
    });
    if (this.toolCallsInFlight.size > MAX_TOOL_CALLS_TRACKED) {
      const oldest = this.toolCallsInFlight.keys().next().value;
      if (oldest !== undefined) this.toolCallsInFlight.delete(oldest);
    }
  }

  /**
   * The call a PermissionRequest is about. Its payload names no tool_use_id,
   * but the call's PreToolUse, which always comes first, does and carries the
   * same input. Two unclaimed calls alike in tool and input cannot be told
   * apart, and tying the wrong one would release a request still waiting, so
   * then nothing is tied.
   */
  private callAwaitingPermission(tool: string, input: unknown): string | undefined {
    const key = JSON.stringify(input ?? null);
    const claimed = new Set([...this.pendingPermissions.values()].map((p) => p.toolUseId));
    const candidates = [...this.toolCallsInFlight].filter(([id, call]) => call.tool === tool && call.input === key && !claimed.has(id));
    return candidates.length === 1 ? candidates[0][0] : undefined;
  }

  /**
   * What to call the child that raised a permission request. A subagent's
   * launch description lives on its runtime entry once the Agent tool's
   * PostToolUse lands; a synchronous agent's early request arrives before
   * that, while the Agent call that launched it is still in flight, so the
   * call's input is the only source then. Never blank: the agent's type, then
   * "Subagent".
   */
  private permissionAgentDescription(agentId: string, agentType: string | undefined): string {
    const entry = this.agentRuntime.get(agentId);
    return entry?.description || this.inFlightAgentDescription(agentType ?? entry?.agentType) || agentType || "Subagent";
  }

  /**
   * The description carried by an in-flight Agent launch. A synchronous agent
   * blocks its parent's Agent call, so the call that launched it is still here
   * when that agent first asks for permission. Nested launches can leave more
   * than one in flight; only a single `subagent_type` match identifies the
   * launcher, because two same-type launches in one message are siblings. With
   * no such match, only an only launch is unambiguous; naming a sibling would
   * be worse than using the type.
   */
  private inFlightAgentDescription(agentType: string | undefined): string | undefined {
    const launches: Array<{ description: string; type?: string }> = [];
    for (const call of [...this.toolCallsInFlight.values()].reverse()) {
      if (call.tool !== "Agent") continue;
      try {
        const input = JSON.parse(call.input) as { description?: unknown; subagent_type?: unknown };
        if (typeof input.description !== "string" || !input.description) continue;
        launches.push({ description: input.description, type: typeof input.subagent_type === "string" ? input.subagent_type : undefined });
      } catch {
        // A malformed tool input says nothing about the agent.
      }
    }
    const matching = agentType ? launches.filter((launch) => launch.type === agentType) : [];
    if (matching.length === 1) return matching[0].description;
    return launches.length === 1 ? launches[0].description : undefined;
  }

  /**
   * A tool call has finished, so whatever permission it asked for has been
   * decided. A request of cockpit's still waiting on it was decided without
   * cockpit, in the terminal, and the CLI has stopped listening for its
   * answer. It is released so its hook bridge can exit, its card goes, and it
   * no longer counts as a dialog waiting on its hook (see onNotification).
   */
  private settleToolCall(payload: Record<string, unknown>): void {
    const id = stringOrEmpty(payload.tool_use_id);
    if (!id) return;
    this.toolCallsInFlight.delete(id);
    // A request tied to this call settles with it. An untied one (two calls
    // alike in tool and input) still settles when the same child's call ends:
    // a child waits on one call at a time, so that call is the request's. If
    // the child has another call in flight (parallel tool uses), this one is
    // not necessarily the request's and the untied request keeps waiting.
    const settledAgent = this.childAgentId(payload);
    const agentStillHasCalls =
      settledAgent !== undefined && [...this.toolCallsInFlight.values()].some((call) => call.agentId === settledAgent);
    for (const [requestId, pending] of this.pendingPermissions) {
      const tied = pending.toolUseId !== undefined && pending.toolUseId === id;
      const sameAgent = pending.toolUseId === undefined && !!pending.agentId && pending.agentId === settledAgent && !agentStillHasCalls;
      if (!tied && !sameAgent) continue;
      this.pendingPermissions.delete(requestId);
      logDiag(this.opts.sessionId, "pty:permission-settled-in-terminal", { requestId, toolName: pending.toolName });
      pending.resolve({ behavior: "deny", message: "already answered in the terminal" });
      // The terminal's answer is not reported. A call that went on to succeed
      // was allowed; one that failed may have been refused.
      this.recordAnswer(pending, "terminal", payload.hook_event_name === "PostToolUse" ? "allow" : "deny");
      this.emit([{ type: "system_message", text: `${REQUEST_SETTLED}${requestId}` }]);
    }
  }

  private handlePermissionRequest(payload: Record<string, unknown>): Promise<PermissionDecision> {
    const requestId = newPermissionRequestId();
    const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "unknown";
    const toolInput = payload.tool_input as Record<string, unknown> | undefined;
    // A PermissionRequest under an intended bypass is itself divergence — a
    // CLI genuinely in bypass mode never consults this hook.
    this.notePayloadMode(payload, "PermissionRequest");

    // The payload carries the child's own identity: the CLI spreads the base
    // hook input (agent_id, agent_type) into PermissionRequest, so it wins.
    // The tool-call tie is only for the tool-use id, and for the agent when
    // the payload names none (an older CLI, or a hook shape without it).
    const toolUseId = this.callAwaitingPermission(toolName, toolInput);
    const payloadAgentId = this.childAgentId(payload);
    const tiedAgentId = toolUseId ? this.toolCallsInFlight.get(toolUseId)?.agentId : undefined;
    const agentId = payloadAgentId ?? tiedAgentId;
    const payloadAgentType = stringOrEmpty(payload.agent_type) || undefined;
    const agentType = agentId ? (payloadAgentType ?? this.agentRuntime.get(agentId)?.agentType) : undefined;
    // Only a named agent gets a description. "Subagent" is the floor, so a
    // card never shows a blank "Subagent:" line.
    const agentDescription = agentId ? this.permissionAgentDescription(agentId, agentType) : undefined;

    const event: ParsedEvent = {
      type: "permission_request",
      requestId,
      toolName,
      toolInput: toolInput ? JSON.stringify(toolInput) : "",
      rawToolInput: toolInput,
      // The CLI's own "always" answers for this call (add this directory, stop
      // asking about edits, …), offered to the card as its alternatives. The
      // same list is what the hook's own dialog would show, and one chosen from
      // the card goes back as the decision's updatedPermissions.
      permissionSuggestions: permissionSuggestionsFrom(payload),
      ...(agentId ? { agentId, agentDescription } : {}),
      ...(agentType ? { agentType } : {}),
    };

    logDiag(this.opts.sessionId, "pty:permission-request", {
      requestId,
      toolName,
      tied: !!toolUseId,
      agentId: agentId ?? null,
      // The resolvable agent above can also come from the tool-call tie; this
      // is what the CLI's own payload carried, so a regression to the tie is
      // distinguishable.
      payloadAgentId: payloadAgentId ?? null,
    });
    return new Promise<PermissionDecision>((resolve) => {
      this.pendingPermissions.set(requestId, { resolve, toolName, toolUseId, agentId, raisedAt: Date.now() });
      try {
        this.opts.onEvents([event]);
      } catch (err) {
        this.pendingPermissions.delete(requestId);
        logDiag(this.opts.sessionId, "pty:permission-handler-error", { requestId, toolName, error: String(err) });
        resolve({ behavior: "deny", message: `cockpit handler error: ${String(err)}` });
      }
    });
  }

  private emit(events: ParsedEvent[]): void {
    if (events.length === 0) return;
    try {
      this.opts.onEvents(events);
    } catch (err) {
      console.error(`[pty-runtime] onEvents threw for session ${this.opts.sessionId.slice(0, 8)}:`, err);
      this.opts.onError(err instanceof Error ? err.message : String(err));
    }
  }

  private cancelErrorDebounce(): void {
    if (this.errorDebounce) {
      clearTimeout(this.errorDebounce);
      this.errorDebounce = null;
    }
  }

  /**
   * ANSI/control-stripped, whitespace-collapsed tail of the recent PTY output.
   * Debug aid for diagnosing why an initial prompt isn't accepted — shows what
   * the TUI is actually displaying (input box, a startup interstitial, a stuck
   * dialog) at the moment we type or time out.
   */
  private recentScreen(maxChars = 600): string {
    const clean = this.ptyOutputBuffer
      .replace(ANSI_RE, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal control chars
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{2,}/g, "\n")
      .trim();
    return clean.length > maxChars ? clean.slice(-maxChars) : clean;
  }

  private scanForErrors(chunk: string): void {
    this.ptyOutputBuffer += chunk;
    if (this.ptyOutputBuffer.length > 8 * 1024) {
      this.ptyOutputBuffer = this.ptyOutputBuffer.slice(-4 * 1024);
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal control chars
    const clean = this.ptyOutputBuffer.replace(ANSI_RE, "").replace(/[\x00-\x1f]/g, "");

    // A child's StopFailure just reported that child on its own row. The same
    // text is still on the parent's screen for a moment, and it is not the
    // session's error. The buffer keeps accumulating, so a genuine parent
    // StopFailure can still scrape it.
    if (Date.now() < this.suppressScreenErrorsUntil) return;

    // A 1M-context request on an account without usage credits (Sonnet 4.6):
    // the CLI prints this and the turn fails. It carries no HTTP code, so the
    // coded match below misses it, and it is genuinely fatal, so fire it
    // directly rather than through the hook-cancellable debounce — a trailing
    // Stop hook must not swallow it. Once per spawn.
    if (!this.oneMCreditsHandled && /Usage credits required for 1M context/i.test(clean)) {
      this.oneMCreditsHandled = true;
      this.emitApiError(ONE_M_CREDITS_REQUIRED);
      return;
    }

    const errMsg = this.apiErrorOnScreen();
    if (!errMsg) {
      // The muted child line has left the screen (or a dialog cleared the
      // buffer), so the next real error may arm again.
      this.mutedScreenErrorCode = null;
      return;
    }
    // The child's line can outlive the 1s window above; it is still not the
    // session's error while it is what the screen shows.
    if (screenErrorCode(errMsg) === this.mutedScreenErrorCode) return;
    // The child's line had not been painted when its StopFailure arrived: the
    // first one to appear is still the child's.
    if (Date.now() < this.muteNextScreenErrorUntil) {
      this.muteNextScreenErrorUntil = 0;
      this.mutedScreenErrorCode = screenErrorCode(errMsg);
      return;
    }
    this.mutedScreenErrorCode = null;
    if (this.errorDebounce) return;
    this.errorDebounce = setTimeout(() => this.emitApiError(errMsg), 10_000);
  }

  /**
   * The coded API error the CLI has printed to the screen, formatted for the
   * user, or null when there is none.
   *
   * Reads the same buffer scanForErrors accumulates, so it is also what a hook
   * consults when its own payload carries no usable message. The CLI prints the
   * upstream's sentence verbatim after the code, which for a proxied provider is
   * the only place that text appears at all.
   */
  private apiErrorOnScreen(): string | null {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal control chars
    const clean = this.ptyOutputBuffer.replace(ANSI_RE, "").replace(/[\x00-\x1f]/g, "");
    const match = clean.match(/API\s*Error:\s*(\d+)\s*([^✓✗❯]*)/) || clean.match(/APIError:\s*(\d+)\s*(.*)/);
    if (!match) return null;
    const detail = match[2].trim().slice(0, 200);
    return detail ? `${detail} (HTTP ${match[1]})` : `API Error (HTTP ${match[1]})`;
  }

  /**
   * A modal TUI dialog the CLI is waiting on, by title, or null.
   *
   * Cockpit types blind, so a dialog it cannot see eats the keystrokes: the
   * message never becomes a turn, and worse, the text drives the dialog. Caught
   * live (Mac, 2026-08-18) with the CLI's `/auto-mode-setup` wizard — the recorded
   * screens show a checkbox flipping from [ ] to [✔] between delivery attempts,
   * i.e. cockpit's own retry answering a consent dialog about scanning shell
   * history and other repositories on the user's behalf.
   *
   * The discriminator is an "Esc to cancel" AND an "Enter to <verb>" affordance
   * together, matched whitespace-blind because the TUI writes those footers a
   * character at a time with cursor moves in between, so the stripped screen has
   * no spaces left in them.
   *
   * "Esc to cancel" ALONE is not enough, though it looks like it should be: the
   * CLI puts it on its ordinary busy line too ("Accessing workspace… esc to
   * cancel"), and matching that refused every send while the CLI was merely
   * working — caught by tests/integration/turn-timing.spec.ts against the real
   * CLI, having shipped in 04281d0. Only something waiting on a decision offers
   * a way to commit one, so requiring the Enter half separates a dialog from a
   * spinner. The idle REPL footer has neither; it reads "auto mode on
   * (shift+tab to cycle) · ← for agents".
   *
   * The failure modes are not symmetric, which is why this errs strict: a false
   * negative costs a lost message (the pre-04281d0 behaviour), a false positive
   * blocks every message the session will ever send.
   */
  private blockingDialogOnScreen(): string | null {
    // The network dialog has neither footer phrase (it offers "(esc)"), and a
    // message typed into it would answer it: Enter picks "Yes". While one is
    // pending it blocks outright, until its card is answered or Stop clears it.
    if ([...this.pendingTuiDialogs.values()].some((d) => d.kind === "network")) return NETWORK_DIALOG_TITLE;
    const screen = this.recentScreen(1500);
    const flat = screen.replace(/\s+/g, "");
    // Without a pending request (Stop has just cleared them), the dialog is read
    // off the screen: its title and its question both, with no prompt footer
    // painted after them, since a reply merely quoting one of them is not it.
    const lower = flat.toLowerCase();
    const networkDialogAt = Math.min(lower.lastIndexOf("outsideofsandbox"), lower.lastIndexOf("allowthisconnection"));
    if (networkDialogAt >= 0 && !/(shift\+tabtocycle|forshortcuts)/i.test(flat.slice(networkDialogAt))) return NETWORK_DIALOG_TITLE;
    const lastFooter = flat.toLowerCase().lastIndexOf("esctocancel");
    if (lastFooter < 0 || !/enterto\w/i.test(flat)) return null;
    // A dialog that is still open is the last thing on screen. The REPL's own
    // idle footer painted after it means it has been answered and the prompt is
    // back — which is how a spawn's trust dialog, auto-answered seconds earlier,
    // otherwise reads as live.
    if (/shift\+tabtocycle/i.test(flat.slice(lastFooter))) return null;
    // The first line that is neither blank nor box-drawing is the dialog's
    // question — worth quoting back, since which dialog it is decides what the
    // user should do about it.
    const title = screen
      .split("\n")
      .map((line) => line.replace(/[─━│┌┐└┘]/g, "").trim())
      .find((line) => line.length > 3);
    return title ? title.slice(0, 120) : "an interactive prompt";
  }

  /** Force the turn idle and surface `errMsg`. Shared by the coded-error debounce and the 1M-credits path. */
  private emitApiError(errMsg: string, opts?: { keepScreen?: boolean }): void {
    this.errorDebounce = null;
    // A dialog the user has not dismissed is still on screen, and clearing the
    // buffer would blind the next send to it — which is how the keystrokes got
    // into it in the first place.
    if (!opts?.keepScreen) this.ptyOutputBuffer = "";

    console.log(`[pty-runtime] API error detected for session ${this.opts.sessionId.slice(0, 8)}: ${errMsg}`);

    const doneEvent: ParsedEvent = {
      type: "message_done",
      message: {
        id: uuidv4(),
        role: "assistant",
        content: "",
        toolUses: [],
        blocks: [],
        timestamp: Date.now(),
      },
    };

    try {
      this.opts.onEvents([doneEvent]);
    } catch {
      // best-effort
    }
    this.opts.onError(errMsg);
  }

  /** Give back what start() took. Runs on a kill, on the exit after it and
   *  when a start does not finish, so each thing is let go of once. */
  private async cleanup(): Promise<void> {
    const replaced = this.opts.hookRouter.unregister(this.opts.sessionId, this.hookToken) === false;
    if (this.telemetryToken) {
      // Its token outlives the process briefly: a CLI flushes its last batch
      // on the way out, after this runs.
      this.opts.telemetry?.endSpawn(this.telemetryToken);
      this.telemetryToken = null;
    }
    if (this.settingsPath) {
      this.settingsPath = null;
      // The file goes by the session's id, so once a newer spawn holds the id
      // it is that one's, and its CLI may not have read it yet.
      if (!replaced) await cleanupHookSettings(this.opts.sessionId).catch(() => {});
    }
  }
}
