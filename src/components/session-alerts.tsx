"use client";

import { Bell, Check, ChevronDown, ChevronUp, MessageCircleQuestion, ShieldAlert, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseQuestionsFromInput, QuestionPrompt } from "@/components/question-card";
import { useOpenIssue } from "@/hooks/use-open-issue";
import { useWebSocket } from "@/hooks/use-websocket";
import { WORKFLOW_ANCHOR } from "@/lib/issue-keys";
import { formatToolSummary } from "@/lib/tool-summary";
import type { RequestAgent } from "@/types";

/** A session needing attention while you are looking at another one. */
interface Alert {
  key: string;
  sessionId: string;
  name: string;
  cwd: string;
  kind: "finished" | "question" | "permission";
  requestId?: string;
  toolName?: string;
  input?: string;
  /** A finished turn's last message: the banner shows it so the user can read
   *  the result without opening the session. */
  summary?: string;
  /** The subagent that raised the request, when a child did. */
  agent?: RequestAgent;
  /** The issue a workflow's run is working on, when the session is one. */
  issueKey?: string;
}

/** How long a "turn finished" banner lives: nothing is waiting on the user, so
 *  it is news rather than a task. The other two stay until answered or
 *  dismissed, because they are the ones that need you. */
const FINISHED_TIMEOUT_MS = 8_000;
/** With a banner up and untouched for this long, the stack folds to a strip
 *  that keeps sitting there: the point is to notice it minutes later, not to
 *  have it fill the screen while you finish what you were doing. */
const AUTO_COLLAPSE_MS = 12_000;
/** Expanded banners. More than three and they cover the page they are meant to
 *  be interrupting; the rest wait folded behind the strip. */
const MAX_EXPANDED = 3;

function alertKey(sessionId: string, kind: string, requestId?: string): string {
  return `${sessionId}:${kind}:${requestId ?? ""}`;
}

export function SessionAlerts() {
  const { subscribe, send } = useWebSocket();
  const pathname = usePathname();
  const router = useRouter();
  const openIssue = useOpenIssue();
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  // Which banners are showing their whole command rather than the first line of
  // it. A banner is deliberately small, and a command can be a whole script.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Which banners have a body too tall for the collapsed box. Measured rather
  // than guessed from the text's length: a command that fits in the three lines
  // on show is a chevron that does nothing when it is clicked.
  const [clipped, setClipped] = useState<Set<string>>(new Set());

  // Suppress the session on screen. Read from the pathname, not from the shell
  // context: that one is set by the session page and never cleared, so
  // navigating away to the inbox would keep muting that session's alerts.
  const currentSessionId = useMemo(() => {
    const match = pathname?.match(/^\/sessions\/([^/]+)/);
    return match ? match[1] : null;
  }, [pathname]);
  const currentRef = useRef(currentSessionId);
  currentRef.current = currentSessionId;

  const removeAlert = useCallback((key: string) => {
    setAlerts((prev) => prev.filter((a) => a.key !== key));
    // Drop the banner's own bookkeeping too, or a long-lived page keeps every
    // expanded key it has ever seen and the fold below never runs again.
    setExpanded((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setClipped((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  /** Record whether a body is taller than its collapsed box. Only ever called
   *  while collapsed, so a banner already open keeps its chevron to close. */
  const measureBody = useCallback((key: string, el: HTMLDivElement | null) => {
    if (!el) return;
    const overflows = el.scrollHeight > el.clientHeight + 1;
    setClipped((prev) => {
      if (overflows === prev.has(key)) return prev;
      const next = new Set(prev);
      if (overflows) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  useEffect(() => {
    return subscribe((msg) => {
      if (msg.type === "request:resolved") {
        // Answered somewhere else — another tab, or the buttons on a push
        // notification. Whatever is showing for it goes.
        setAlerts((prev) => prev.filter((a) => a.requestId !== msg.requestId));
        return;
      }
      if (msg.type !== "session:attention") return;
      if (msg.sessionId === currentRef.current) return;

      const key = alertKey(msg.sessionId, msg.kind, msg.requestId);
      setAlerts((prev) => {
        if (prev.some((a) => a.key === key)) return prev;
        const next: Alert = {
          key,
          sessionId: msg.sessionId,
          name: msg.name,
          cwd: msg.cwd,
          kind: msg.kind,
          requestId: msg.requestId,
          toolName: msg.toolName,
          input: msg.input,
          summary: msg.summary,
          agent: msg.agent,
          issueKey: msg.issueKey,
        };
        return [...prev, next];
      });
      setCollapsed(false);
    });
  }, [subscribe]);

  // Finished banners clear themselves; the others are waiting on an answer.
  // One being read does not: someone who expanded the message wants longer
  // than the news-fade, so the timer restarts if they fold it away again.
  useEffect(() => {
    const timers = alerts
      .filter((a) => a.kind === "finished" && !expanded.has(a.key))
      .map((a) => setTimeout(() => removeAlert(a.key), FINISHED_TIMEOUT_MS));
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [alerts, expanded, removeAlert]);

  // Fold the stack after a while, but leave it on screen. An open banner is
  // being read or answered, so it holds the stack open; the timer starts again
  // when the last one is closed.
  const anyExpanded = alerts.some((a) => expanded.has(a.key));
  const foldedRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    clearTimeout(foldedRef.current);
    if (collapsed || alerts.length === 0 || anyExpanded) return;
    foldedRef.current = setTimeout(() => setCollapsed(true), AUTO_COLLAPSE_MS);
    return () => clearTimeout(foldedRef.current);
  }, [alerts, collapsed, anyExpanded]);

  const respond = useCallback(
    (alert: Alert, allowed: boolean) => {
      if (!alert.requestId) return;
      send({
        type: "permission:response",
        sessionId: alert.sessionId,
        requestId: alert.requestId,
        allowed,
        permissionMode: "allow",
      });
      removeAlert(alert.key);
    },
    [send, removeAlert],
  );

  // A workflow's run belongs to its issue: that is where it is answered,
  // followed and stopped, and its session is only how it works.
  const open = useCallback(
    (alert: Alert) => {
      if (alert.issueKey) openIssue(alert.issueKey, WORKFLOW_ANCHOR);
      else router.push(`/sessions/${alert.sessionId}?cwd=${encodeURIComponent(alert.cwd)}`);
      removeAlert(alert.key);
    },
    [router, openIssue, removeAlert],
  );

  // Answering a question from the banner: the same ws message the in-session
  // prompt sends, so the session carries on as if it had been answered there.
  const answerQuestion = useCallback(
    (alert: Alert, requestId: string, answers: Record<string, string>) => {
      send({ type: "question:response", sessionId: alert.sessionId, requestId, answers });
      removeAlert(alert.key);
    },
    [send, removeAlert],
  );

  if (alerts.length === 0) return null;

  const label = (alert: Alert) => {
    if (alert.kind === "finished") return "finished a turn";
    if (alert.kind === "question") return "asked a question";
    return "needs approval";
  };

  const summary = (alert: Alert) => {
    if (alert.kind !== "permission") return "";
    try {
      // The whole command, not the card's one-line version: the banner shows
      // one line of it until the user asks for the rest.
      return formatToolSummary(alert.toolName ?? "", JSON.parse(alert.input || "{}") as Record<string, unknown>, {
        maxLength: Number.MAX_SAFE_INTEGER,
      });
    } catch {
      return "";
    }
  };

  const toggleExpanded = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={() => setCollapsed(false)}
        data-testid="session-alerts-collapsed"
        className="fixed left-1/2 top-[4.25rem] z-40 flex -translate-x-1/2 items-center gap-2 rounded-full border bg-card px-4 py-2 text-sm shadow-lg hover:bg-accent"
      >
        <Bell className="h-4 w-4 text-amber-500" />
        {alerts.length === 1 ? `${alerts[0].name} ${label(alerts[0])}` : `${alerts.length} sessions need you`}
        <ChevronDown className="h-4 w-4 text-muted-foreground" />
      </button>
    );
  }

  const shown = alerts.slice(0, MAX_EXPANDED);
  const hidden = alerts.length - shown.length;

  return (
    <div
      className="pointer-events-none fixed inset-x-0 top-[4.25rem] bottom-2 z-40 flex flex-col items-center px-2"
      data-testid="session-alerts"
    >
      {/* The stack scrolls inside the viewport. An open question with many
          options is taller than the screen, and the card used to run off the
          bottom with its Submit button unreachable. Only the card column takes
          pointer events, so the page beside it stays usable. */}
      <div
        className="pointer-events-auto flex max-h-full w-full max-w-2xl flex-col items-center gap-2 overflow-y-auto"
        data-testid="session-alerts-scroll"
      >
        {shown.map((alert) => {
          const isOpen = expanded.has(alert.key);
          const questionText = alert.kind === "question" ? firstQuestion(alert.input) : "";
          const questions = alert.kind === "question" ? parseQuestionsFromInput(alert.input ?? "") : [];
          // A finished turn's body is what Claude last said, so the banner can be
          // read rather than opened.
          const body = alert.kind === "permission" ? summary(alert) : alert.kind === "question" ? questionText : (alert.summary ?? "");
          return (
            <div
              key={alert.key}
              data-testid={`session-alert-${alert.kind}`}
              // A normal card with one rail: amber while something is waiting on
              // an answer, neutral for a finished turn, which is news rather than
              // a task. The same shape as the permission card in the chat.
              className={`pointer-events-auto w-full max-w-2xl rounded-lg border border-l-2 bg-card p-4 shadow-xl ${
                alert.kind === "finished" ? "border-l-border" : "border-l-amber-500"
              }`}
            >
              <div className="flex items-center gap-3">
                {alert.kind === "permission" ? (
                  <ShieldAlert className="h-4 w-4 shrink-0 text-amber-500" />
                ) : alert.kind === "question" ? (
                  <MessageCircleQuestion className="h-4 w-4 shrink-0 text-amber-500" />
                ) : (
                  <Check className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate font-medium">{alert.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{label(alert)}</span>
                <span className="flex-1" />
                {clipped.has(alert.key) && (
                  <button
                    type="button"
                    onClick={() => toggleExpanded(alert.key)}
                    title={isOpen ? "Show less" : "Show all of it"}
                    aria-label={isOpen ? "Show less" : "Show all of it"}
                    data-testid="session-alert-expand"
                    className="shrink-0 rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {isOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => removeAlert(alert.key)}
                  title="Dismiss"
                  data-testid="session-alert-dismiss"
                  className="shrink-0 rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* A child's request names the child, the same line the card
                  shows, so the banner says which agent is waiting. */}
              {alert.kind !== "finished" && alert.agent?.description && (
                <div className="mt-1 text-xs text-muted-foreground" data-testid="session-alert-subagent">
                  Subagent: {alert.agent.description}
                </div>
              )}

              {body && !(isOpen && alert.kind === "question") && (
                // Wrapped, not truncated: several lines of the command (or the
                // question) are what make the banner worth looking at. The open
                // question prompt repeats the question, so it goes here.
                <div
                  ref={(el) => {
                    if (!isOpen) measureBody(alert.key, el);
                  }}
                  className={`mt-2 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-muted-foreground ${
                    alert.kind === "permission" ? "font-mono text-[13px]" : "text-sm"
                  } ${isOpen && alert.kind !== "question" ? "max-h-[60vh]" : "max-h-24"}`}
                  data-testid="session-alert-command"
                >
                  {body}
                </div>
              )}

              {isOpen && alert.kind === "question" && alert.requestId && (
                <div className="mt-3">
                  {/* The banner card above already names the child, so the
                      nested prompt does not repeat the line. */}
                  <QuestionPrompt
                    questions={questions}
                    requestId={alert.requestId}
                    onSubmit={(_requestId, answers) => answerQuestion(alert, alert.requestId as string, answers)}
                  />
                </div>
              )}

              <div className="mt-3 flex items-center gap-2">
                {alert.kind === "permission" ? (
                  <>
                    <button
                      type="button"
                      onClick={() => respond(alert, false)}
                      data-testid="session-alert-deny"
                      className="rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      Deny
                    </button>
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => open(alert)}
                      data-testid="session-alert-review"
                      className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-accent"
                    >
                      Review
                    </button>
                    <button
                      type="button"
                      onClick={() => respond(alert, true)}
                      data-testid="session-alert-approve"
                      className="flex items-center gap-1.5 rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                    >
                      <Check className="h-3.5 w-3.5" />
                      Approve
                    </button>
                  </>
                ) : alert.kind === "question" ? (
                  <>
                    <button
                      type="button"
                      onClick={() => open(alert)}
                      data-testid="session-alert-open"
                      className="rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      Open
                    </button>
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => toggleExpanded(alert.key)}
                      data-testid="session-alert-answer"
                      className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                    >
                      {isOpen ? "Close" : "Answer"}
                    </button>
                  </>
                ) : (
                  <>
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => open(alert)}
                      data-testid="session-alert-open"
                      className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-accent"
                    >
                      Open
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
        <div className="pointer-events-auto flex items-center gap-2">
          {hidden > 0 && (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="rounded-full border bg-card px-3.5 py-1.5 text-xs shadow hover:bg-accent"
            >
              {hidden} more
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            title="Collapse, but keep them here"
            data-testid="session-alerts-collapse"
            className="flex items-center gap-1 rounded-full border bg-card px-3.5 py-1.5 text-xs text-muted-foreground shadow hover:bg-accent"
          >
            <ChevronUp className="h-3.5 w-3.5" />
            Hide
          </button>
        </div>
      </div>
    </div>
  );
}

/** The first question's text, for the collapsed line. */
function firstQuestion(input: string | undefined): string {
  const questions = parseQuestionsFromInput(input ?? "");
  return questions[0]?.question ?? "";
}
