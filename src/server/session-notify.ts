import { basename } from "node:path";
import { issueWorkflowPath } from "@/lib/issue-keys";
import { formatToolSummary } from "@/lib/tool-summary";
import { getDefaults } from "@/server/defaults";
import { getNotificationSettings } from "@/server/notification-settings";
import { dispatchNotification } from "@/server/notifications";
import { emitSessionAttention } from "@/server/session-attention";
import { isSessionViewed } from "@/server/session-viewers";
import type { RequestAgent, SessionNotifications } from "@/types";
import { debugLog } from "./debug-logger";

/**
 * The three moments a session is worth telling the user about.
 *  - finished: the turn ended and nothing is waiting on them.
 *  - question: the model asked something (AskUserQuestion).
 *  - permission: a tool call is waiting for approval, plan approvals included.
 */
export type SessionEventKind = "finished" | "question" | "permission";

export interface SessionNotifyContext {
  sessionId: string;
  /** The session's name; falls back to the last segment of its directory. */
  name?: string;
  cwd: string;
  notifications?: SessionNotifications;
  /** A scheduled job's own session. A job reports where it was told to — its
   *  run records and the inbox, with the notify targets its author chose — so
   *  it never raises the in-app banner or a session message, whatever it does.
   *  Without this, every job finishing raised "… finished a turn" over
   *  whatever the user was actually doing. */
  isJobRun?: boolean;
  /** The issue a workflow's run is working on, for a session that is one. Its
   *  turn ending is engine business: the run moves the issue on, is nudged or
   *  has the issue held, and the workflow's own Notify setting is how that
   *  reaches the user. So is a question asked live, which fails the run on the
   *  spot. A permission it waits on still surfaces, because the run is stuck
   *  until it is answered, and leads to the issue, where it can be. */
  issueKey?: string;
}

/** The same "finished" push is not worth repeating within a few seconds — a
 *  turn that ends, is answered, and ends again is two events, but a retry loop
 *  is not two notifications. */
const FINISHED_FLOOR_MS = 5_000;
/** Requests are notified once each, so a replayed or repeated store cannot
 *  push twice. Bounded: ids are only interesting while the request is open. */
const NOTIFIED_CAP = 500;

const finishedAt = new Map<string, number>();
const notifiedRequests = new Set<string>();

/** Testing seam: forget what has been notified. */
export function resetSessionNotifyState(): void {
  finishedAt.clear();
  notifiedRequests.clear();
}

function sessionLabel(ctx: SessionNotifyContext): string {
  return ctx.name?.trim() || basename(ctx.cwd) || "Session";
}

/** The first question text out of an AskUserQuestion tool input, which is the
 *  `{questions: [{question, ...}]}` JSON the CLI passes. */
function firstQuestion(input: string | undefined): string {
  if (!input) return "";
  try {
    const parsed = JSON.parse(input) as { questions?: Array<{ question?: string }> };
    const question = parsed.questions?.[0]?.question;
    return typeof question === "string" ? question : "";
  } catch {
    return "";
  }
}

/** A notification has room for a line or two, and the second line is what
 *  makes it worth reading rather than opening: what Claude said, which
 *  question, which command where. Clipped rather than wrapped, because a
 *  desktop notification truncates mid-word on its own terms.
 *
 * The permission line gets much more room: the command *is* the decision, and
 * a summary that stops at eighty characters is one the user has to open the
 * app to judge. */
const BODY_LINE_MAX = 160;
// A sanity cap, not a display decision: Android ellipsizes a notification's
// body until the user expands it, and expanding is how they read all of it.
// The cap only stops a pathological input (a whole file pasted into a command)
// from travelling every time.
const COMMAND_LINE_MAX = 1000;

function clip(value: string, max = BODY_LINE_MAX): string {
  // Newlines collapse: a notification body is a line, not a document, and a
  // multi-line command reads better as one.
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function buildBody(kind: SessionEventKind, detail?: { toolName?: string; input?: string; summary?: string }, where?: string): string {
  if (kind === "finished") {
    const said = clip(detail?.summary ?? "");
    return said ? `Finished working\n${said}` : "Finished working";
  }
  if (kind === "question") {
    const question = firstQuestion(detail?.input);
    return `Asked a question\n${clip(question) || "Tap to answer"}`;
  }
  const summary = detail?.summary || detail?.toolName || "";
  if (!summary) return where ? `Needs approval\n${where}` : "Needs approval";
  return `Needs approval\n${clip(summary, COMMAND_LINE_MAX)}${where ? ` · ${where}` : ""}`;
}

/** What the permission is for: a caller-supplied line, else the same summary
 *  the card shows, parsed from the raw tool input. */
function permissionSummary(detail?: { toolName?: string; input?: string; summary?: string }): string {
  if (detail?.summary) return detail.summary;
  if (!detail?.input) return detail?.toolName ?? "";
  try {
    const parsed = JSON.parse(detail.input) as Record<string, unknown>;
    // No card-sized truncation: the body's own limit is the only one here.
    return formatToolSummary(detail.toolName ?? "", parsed, { maxLength: Number.MAX_SAFE_INTEGER }) || (detail.toolName ?? "");
  } catch {
    return detail.toolName ?? "";
  }
}

/**
 * Tell the user about a session event. Two independent things happen here:
 *
 *  - the in-app banner, whenever the global `sessionAlerts` default is on, for
 *    every session — it is about what you are NOT looking at;
 *  - a message to the session's chosen provider, when the session itself has
 *    been set up to send one and this kind is switched on.
 *
 * Failures are swallowed: this runs inside the PTY's event path, and a
 * notification is never a reason for a session to misbehave.
 */
export function notifySessionEvent(
  ctx: SessionNotifyContext,
  kind: SessionEventKind,
  detail?: { requestId?: string; toolName?: string; input?: string; summary?: string; agent?: RequestAgent },
): void {
  if (ctx.isJobRun) return;
  if (ctx.issueKey && kind !== "permission") return;
  // Someone is already looking at this session: they can see it end, and the
  // noise is worth less than nothing. A tab in the background does not count
  // as looking (see session-viewers).
  if (isSessionViewed(ctx.sessionId)) return;
  try {
    const name = sessionLabel(ctx);
    if (getDefaults().sessionAlerts) {
      emitSessionAttention({
        sessionId: ctx.sessionId,
        name,
        cwd: ctx.cwd,
        kind,
        requestId: detail?.requestId,
        toolName: detail?.toolName,
        input: detail?.input,
        summary: detail?.summary,
        agent: detail?.agent,
        ...(ctx.issueKey ? { issueKey: ctx.issueKey } : {}),
      });
    }

    const prefs = ctx.notifications;
    const providerId = prefs?.providerId;
    if (!providerId) return;
    if (!prefs?.events?.[kind]) return;

    if (kind !== "finished" && detail?.requestId) {
      const key = `${ctx.sessionId}:${detail.requestId}`;
      if (notifiedRequests.has(key)) return;
      if (notifiedRequests.size >= NOTIFIED_CAP) notifiedRequests.clear();
      notifiedRequests.add(key);
    }
    if (kind === "finished") {
      const last = finishedAt.get(ctx.sessionId) ?? 0;
      const now = Date.now();
      if (now - last < FINISHED_FLOOR_MS) return;
      if (finishedAt.size > NOTIFIED_CAP) finishedAt.clear();
      finishedAt.set(ctx.sessionId, now);
    }

    // A provider that was deleted or switched off since the session chose it
    // means silence, deliberately: the settings tab shows it as unavailable,
    // and pushing to a channel the user disabled would be worse.
    const entry = getNotificationSettings().providers.find((p) => p.id === providerId);
    if (!entry?.enabled) return;

    const summary = kind === "permission" ? permissionSummary(detail) : "";
    // A child's request is the child's: the body says which agent is waiting
    // before it says what for.
    const agentLine = kind !== "finished" && detail?.agent?.description ? `Subagent "${clip(detail.agent.description)}": ` : "";

    dispatchNotification({
      title: name,
      // `summary` is only rebuilt for a permission; for a finished turn the
      // caller's own line (what Claude said) is the one to keep.
      body: `${agentLine}${buildBody(kind, kind === "permission" ? { ...detail, summary } : detail, basename(ctx.cwd))}`,
      // A question or a permission is waiting on the user, so the notification
      // stays on screen until it is dealt with rather than fading like news.
      ...(kind === "finished" ? {} : { requireInteraction: true }),
      priority: kind === "finished" ? "info" : "warning",
      source: "session",
      url: ctx.issueKey ? issueWorkflowPath(ctx.issueKey) : `/sessions/${ctx.sessionId}?cwd=${encodeURIComponent(ctx.cwd)}`,
      providerIds: [providerId],
      ...(kind === "permission" && detail?.requestId ? { approval: { sessionId: ctx.sessionId, requestId: detail.requestId } } : {}),
    });
  } catch (err) {
    // Never let a notification break the turn, but leave a trace: a swallowed
    // throw here is a silent feature.
    debugLog(`[session-notify] ${kind} for ${ctx.sessionId.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
