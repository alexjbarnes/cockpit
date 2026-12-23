"use client";

import { AlertTriangle, ArrowDown, Loader2, RotateCcw, ShieldCheck, Square } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePlanBridgePublisher } from "@/contexts/plan-bridge";
import { useTabContext } from "@/contexts/tab-context";
import { useIsDesktop } from "@/hooks/use-is-desktop";
import { IssueKeysProvider, useIssueKeyMatcher } from "@/hooks/use-issue-keys";
import { useMessageSelection } from "@/hooks/use-message-selection";
import { useSession } from "@/hooks/use-session";
import { useSettings } from "@/hooks/use-settings";
import { useWebSocket } from "@/hooks/use-websocket";
import { formatDuration } from "@/lib/format-time";
import { pathBasename } from "@/lib/path";
import { anchorCorrection, anchorFromItems, type ReadingAnchor } from "@/lib/reading-anchor";
import { grownRenderWindow, type ListShape } from "@/lib/render-window";
import { pairQuestionBlocks, splitAtQuestion } from "@/lib/split-question-blocks";
import { turnStartAnchor } from "@/lib/turn-anchor";
import { cn } from "@/lib/utils";
import type { Provider } from "@/types";
import { useShell, useShellProcessAlive, useShellSessionModel } from "./app-shell";
import { ConfigProposalCard } from "./chat/config-proposal-card";
import { InputArea } from "./input-area";
import { MessageBubble } from "./message-bubble";
import { ModelPicker } from "./model-picker";
import { PermissionPrompt } from "./permission-prompt";
import { PlanApprovalPrompt } from "./plan-approval-prompt";
import { parseQuestionsFromInput, QuestionCard, QuestionPrompt } from "./question-card";
import { SelectionToolbar } from "./selection-toolbar";
import { ThinkingStripDialog } from "./thinking-strip-dialog";

const INITIAL_WINDOW = 50;
const WINDOW_INCREMENT = 30;

export function ChatView({
  sessionId,
  cwd,
  initialName,
  initialContext,
  historyView,
  onSendMessage,
  className,
  showPlanToggle = true,
  isCockpitAgent = false,
}: {
  sessionId: string;
  cwd?: string;
  initialName?: string;
  initialContext?: string;
  historyView?: boolean;
  onSendMessage?: (fn: (text: string) => void) => void;
  className?: string;
  showPlanToggle?: boolean;
  isCockpitAgent?: boolean;
}) {
  const {
    messages,
    historyLoaded,
    isResponding,
    serverTurnStartedAt,
    errorActive,
    pendingPermissions,
    pendingQuestions,
    modelPicker,
    currentModel,
    currentContextSize,
    bypassActive,
    permissionMode,
    appliedPermissionMode,
    cliPermissionMode,
    sandbox,
    sandboxSupport,
    planMode,
    thinkingLevel,
    contextUsage,
    rateLimitStatus,
    apiError,
    untrustedDir,
    connectSession,
    clearUntrustedDir,
    sessionName,
    initData,
    activeModelId,
    hasQueuedMessage,
    queuedMessages,
    queuePaused,
    backgroundTasks,
    btw,
    promptHistory,
    suggestionHistory,
    hasMoreHistory,
    loadingMore,
    requestMoreHistory,
    sendMessage,
    interrupt,
    respondToPermission,
    respondToQuestion,
    setModel,
    setBypassAll,
    setPermissionMode,
    setSandbox,
    setPlanMode,
    setThinkingLevel,
    cancelQueuedMessage,
    deleteQueuedMessage,
    editQueuedMessage,
    resumeQueue,
    restoredText,
    clearRestoredText,
    dismissBtw,
    retry,
    currentRuntime,
    setRuntime,
    processAlive,
    notifications,
    setNotifications,
    restartSession,
    thinkingCheck,
    confirmThinkingStrip,
    cancelThinkingCheck,
  } = useSession(sessionId, cwd, historyView);
  const { settings } = useSettings();
  // Issue keys in the chat (CK-141) become links that open the issue over it.
  const issueKeys = useIssueKeyMatcher(settings.issuesEnabled);
  const router = useRouter();
  const { setHeader, setBackgroundTasks, setInitData: setShellInitData, setRuntime: setShellRuntime } = useShell();
  // Header widgets (the usage indicator) follow this session's provider, and
  // the Claude TUI control follows whether its process is attachable.
  useShellSessionModel(historyView ? undefined : currentModel);
  useShellProcessAlive(historyView ? false : processAlive);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const ignoreScrollUntil = useRef(0);
  const [renderWindow, setRenderWindow] = useState(INITIAL_WINDOW);
  const expandThrottleRef = useRef(0);
  // Where the reader is, for when older messages land above them: recorded on
  // every scroll. Older history can arrive well after it was asked for, by
  // which time the reader may have moved on, by scrolling or by a tool card
  // scrolling itself into view; a place noted only near the top put them back
  // where they had been when it was asked for.
  const readingAnchorRef = useRef<ReadingAnchor | null>(null);
  const { selectedIds, selectionMode, enterSelection, toggleSelect, clearSelection, copySelected } = useMessageSelection();
  const expandedToolIdsRef = useRef<Set<string>>(new Set());
  const [isTouch, setIsTouch] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);
  useEffect(() => {
    setIsTouch(matchMedia("(pointer: coarse)").matches);
  }, []);
  useEffect(() => {
    fetch("/api/providers")
      .then((res) => res.json())
      .then((data) => {
        if (Array.isArray(data)) setProviders(data);
      })
      .catch(() => {});
  }, []);

  const uniqueMessages = useMemo(() => {
    const seen = new Set<string>();
    return messages.filter((msg) => {
      if (seen.has(msg.id)) return false;
      seen.add(msg.id);
      return true;
    });
  }, [messages]);

  const totalMessages = uniqueMessages.length;
  // Adjusted during render, not in an effect, so the window never commits
  // with its top messages unmounted.
  const firstMessageId = uniqueMessages[0]?.id ?? null;
  const [windowSeen, setWindowSeen] = useState<ListShape>({ total: totalMessages, firstId: firstMessageId });
  if (windowSeen.total !== totalMessages || windowSeen.firstId !== firstMessageId) {
    const next = { total: totalMessages, firstId: firstMessageId };
    setWindowSeen(next);
    setRenderWindow((w) => grownRenderWindow(w, windowSeen, next, stickToBottom.current));
  }
  const startIndex = Math.max(0, totalMessages - renderWindow);
  const visibleMessages = useMemo(() => uniqueMessages.slice(startIndex), [uniqueMessages, startIndex]);
  const hasMoreAbove = startIndex > 0;

  // One card per pending question: each unanswered question block gets the
  // request at its own position, rather than every block getting the first.
  const unansweredQuestions = useMemo(() => pendingQuestions.filter((q) => !q.answered), [pendingQuestions]);
  // Only a question the parent itself asked has a block in this transcript. A
  // child's question is never inline, so pairing skips agent-tagged requests;
  // otherwise the parent's block would render the child's question and agent.
  const inlineQuestions = useMemo(() => unansweredQuestions.filter((q) => !q.agent), [unansweredQuestions]);
  const questionPairing = useMemo(() => pairQuestionBlocks(visibleMessages), [visibleMessages]);

  // "Worked for" duration, keyed by the assistant message that ENDS a turn:
  // the next visible message is a user prompt, or it is the last message and the
  // session is idle. Duration = that message's time minus the turn's opening
  // user message. Tool results fold into tool cards (not their own bubbles), so
  // the previous user-role message is reliably the turn start.
  const workedByMessageId = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < visibleMessages.length; i++) {
      const m = visibleMessages[i];
      if (m.role !== "assistant") continue;
      const next = visibleMessages[i + 1];
      const isTurnEnd = next ? next.role === "user" : !isResponding;
      if (!isTurnEnd) continue;
      for (let j = i - 1; j >= 0; j--) {
        if (visibleMessages[j].role === "user") {
          const d = m.timestamp - visibleMessages[j].timestamp;
          if (d > 0) map.set(m.id, d);
          break;
        }
      }
    }
    return map;
  }, [visibleMessages, isResponding]);

  // Live "how long has this been going" beside the spinner. Turn start is the
  // last user message, the same anchor workedByMessageId uses above, so the
  // counter and the "Worked for" it settles into measure the same span.
  // Scans everything the page holds, not just the rendered window: a long turn
  // pushes its user message out of the last 50 while the counter still needs it.
  const turnStartedAt = useMemo(() => {
    for (let i = uniqueMessages.length - 1; i >= 0; i--) {
      if (uniqueMessages[i].role === "user") return uniqueMessages[i].timestamp;
    }
    return null;
  }, [uniqueMessages]);

  // Stopping a session whose turn is already idle changes nothing on screen, so
  // the click needs its own acknowledgement. 2.5s covers the server's bounded
  // clear (3 passes x 400ms) plus the round trip; the outcome itself arrives as
  // a system message in the chat.
  const [clearingCli, setClearingCli] = useState(false);

  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  // Latched once per turn, because the anchor moves underneath it. The bubble
  // rendered on click carries the CLIENT clock; the transcript's copy that
  // replaces it moments later carries the CLI's clock at submit, which is both
  // later and — on a phone talking to a desktop — subject to device clock skew.
  // Re-reading it made the counter sit on "1s" (a negative elapsed floors
  // there) until real time caught up with the skew, then start counting.
  // A page opened mid-turn has no client-clocked bubble either, so it takes the
  // server's measure of the turn when there is one (turnStartAnchor).
  const turnStartRef = useRef<number | null>(null);
  useEffect(() => {
    if (!isResponding) {
      turnStartRef.current = null;
      setElapsedMs(null);
      return;
    }
    if (turnStartRef.current == null) {
      turnStartRef.current = turnStartAnchor(serverTurnStartedAt, turnStartedAt, Date.now());
    }
    const startedAt = turnStartRef.current;
    const tick = () => setElapsedMs(Date.now() - startedAt);
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [isResponding, turnStartedAt, serverTurnStartedAt]);

  // Reset window on session change
  useEffect(() => {
    setRenderWindow(INITIAL_WINDOW);
  }, []);

  // Update header with session name
  const { send: wsSend } = useWebSocket();
  // The one spawn failure the user can fix from here: grant the CLI's
  // workspace trust for this directory, then start the session that could not.
  const [trusting, setTrusting] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);
  const grantTrust = useCallback(async () => {
    if (!untrustedDir) return;
    setTrusting(true);
    setTrustError(null);
    try {
      const res = await fetch("/api/trust", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: untrustedDir }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setTrustError(body?.error ?? `Could not trust the directory (HTTP ${res.status})`);
        return;
      }
      // Re-attach so the server spawns the CLI again. NOT a message: this
      // session never ran a turn, so "continue where you left off" would be a
      // prompt invented out of nothing. The card clears when it reaches
      // "running", or comes back if the directory is somehow still refused.
      clearUntrustedDir();
      connectSession();
    } catch (err) {
      setTrustError(err instanceof Error ? err.message : String(err));
    } finally {
      setTrusting(false);
    }
  }, [untrustedDir, connectSession, clearUntrustedDir]);
  const handleRename = useCallback(
    (name: string) => {
      wsSend({ type: "message:send", sessionId, text: `/rename ${name}` });
    },
    [wsSend, sessionId],
  );

  useEffect(() => {
    const title = sessionName || initialName || (cwd ? pathBasename(cwd) : "") || "Session";
    setHeader({ title, onRename: handleRename });
  }, [sessionName, initialName, cwd, setHeader, handleRename]);

  // Sync background tasks to the shell header
  useEffect(() => {
    setBackgroundTasks(backgroundTasks);
  }, [backgroundTasks, setBackgroundTasks]);

  useEffect(() => {
    setShellInitData(initData);
  }, [initData, setShellInitData]);

  useEffect(() => {
    setShellRuntime(currentRuntime);
  }, [currentRuntime, setShellRuntime]);

  const recordReadingAnchor = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nodes = el.querySelectorAll<HTMLElement>("[data-message-id]");
    const measure = (i: number) => {
      const r = nodes[i].getBoundingClientRect();
      return { id: nodes[i].dataset.messageId ?? "", top: r.top, bottom: r.bottom };
    };
    readingAnchorRef.current = anchorFromItems(nodes.length, measure, el.getBoundingClientRect().top);
  }, []);

  // Older messages landed above the reader: put the message they were reading
  // back where it was. The browser's scroll anchoring usually has, in which case
  // this measures no drift and does nothing (Chromium applies it in the forced
  // layout this effect triggers). It does not when the list sits at exactly
  // the top, where a flick on a phone always stops, and Safari never does: the
  // view then landed a screenful or more further up, at older messages.
  const firstRenderedId = visibleMessages[0]?.id ?? null;
  const topSpinner = hasMoreAbove || loadingMore;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when what sits above the reader changes
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = readingAnchorRef.current;
    if (!el || !anchor || stickToBottom.current) return;
    const node = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.id)}"]`);
    if (!node) return;
    const correction = anchorCorrection(anchor, node.getBoundingClientRect().top - el.getBoundingClientRect().top);
    if (correction !== 0) el.scrollTop += correction;
  }, [firstRenderedId, topSpinner]);

  const handleScroll = useCallback(() => {
    if (Date.now() < ignoreScrollUntil.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottom.current = distanceFromBottom < 80;
    setShowScrollDown(distanceFromBottom > 300);

    recordReadingAnchor();
    if (el.scrollTop < 800 && Date.now() > expandThrottleRef.current) {
      expandThrottleRef.current = Date.now() + 100;
      if (hasMoreAbove) {
        setRenderWindow((w) => w + WINDOW_INCREMENT);
      } else if (hasMoreHistory && !loadingMore) {
        requestMoreHistory();
      }
    }
  }, [hasMoreAbove, hasMoreHistory, loadingMore, requestMoreHistory, recordReadingAnchor]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    ignoreScrollUntil.current = Date.now() + 150;
    setShowScrollDown(false);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional re-trigger on content changes to auto-scroll
  useEffect(() => {
    if (stickToBottom.current) {
      scrollToBottom();
    }
  }, [messages, isResponding, pendingQuestions, pendingPermissions, scrollToBottom]);

  // Restore scroll position when navigating back from the file viewer
  useEffect(() => {
    if (!historyLoaded) return;
    const key = "cockpit:scrollPos:" + window.location.pathname;
    const saved = sessionStorage.getItem(key);
    if (!saved) return;
    sessionStorage.removeItem(key);
    const pos = Number(saved);
    const el = scrollRef.current;
    if (el && pos > 0) {
      stickToBottom.current = false;
      requestAnimationFrame(() => {
        el.scrollTop = pos;
      });
    }
  }, [historyLoaded]);

  // Re-scroll when virtual keyboard shows/hides (viewport resize)
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const handler = () => {
      if (stickToBottom.current) scrollToBottom();
    };
    vv.addEventListener("resize", handler);
    return () => vv.removeEventListener("resize", handler);
  }, [scrollToBottom]);

  // On Mac (and some Linux WMs), switching back to the window doesn't give
  // keyboard focus to the document, so keydown events (like Escape to
  // interrupt) don't fire until the user clicks. Fix: on pointermove and
  // window focus, ensure the scroll container (tabIndex={-1}) has focus so
  // keyboard events reach window handlers. The scroll container only gets
  // tabIndex on non-touch devices; on touch devices the entire mechanism is
  // skipped since it interferes with native focus management (dictation,
  // keyboard popups, etc).
  //
  // Also re-scroll to bottom when returning. Browsers throttle layout for
  // background apps, so scrollTop assignments may not stick. When focus
  // returns, the reconciled scrollHeight can be larger than scrollTop,
  // making the scroll handler think the user scrolled up.
  useEffect(() => {
    if (isTouch) return;
    const el = scrollRef.current;
    const handler = () => {
      if (document.activeElement?.closest("textarea, input, [contenteditable]")) return;
      if (document.activeElement === el) return;
      // A modal over the chat keeps the keys, to scroll and close it with.
      if (document.querySelector(".fixed.inset-0.z-50")) return;
      el?.focus({ preventScroll: true });
      if (stickToBottom.current) scrollToBottom();
    };
    const visHandler = () => {
      if (document.visibilityState === "visible" && stickToBottom.current) {
        scrollToBottom();
      }
    };
    el?.addEventListener("pointermove", handler);
    window.addEventListener("focus", handler);
    document.addEventListener("visibilitychange", visHandler);
    return () => {
      el?.removeEventListener("pointermove", handler);
      window.removeEventListener("focus", handler);
      document.removeEventListener("visibilitychange", visHandler);
    };
  }, [isTouch, scrollToBottom]);

  // The Plan tab is a sibling of this view, so the plan waiting for an answer
  // and the means of answering it are published for it to pick up.
  const publishPlan = usePlanBridgePublisher();
  const tabContext = useTabContext();
  const isDesktopLayout = useIsDesktop();
  const planCallbacks = useRef({ respondToPermission, sendMessage, setBypassAll, setPlanMode });
  planCallbacks.current = { respondToPermission, sendMessage, setBypassAll, setPlanMode };
  const pendingPlan = pendingPermissions.find((p) => p.toolName === "ExitPlanMode") ?? null;
  useEffect(() => {
    publishPlan?.({
      pending: pendingPlan,
      bypassActive,
      respond: (requestId, allowed, extras) =>
        planCallbacks.current.respondToPermission(requestId, allowed, allowed ? "allow" : "deny", undefined, extras),
      sendMessage: (text) => planCallbacks.current.sendMessage(text),
      setBypass: (enabled) => planCallbacks.current.setBypassAll(enabled),
      setPlanMode: (enabled) => planCallbacks.current.setPlanMode(enabled),
    });
  }, [publishPlan, pendingPlan, bypassActive]);
  useEffect(() => () => publishPlan?.(null), [publishPlan]);

  // Escape key: modal → queued message → interrupt.
  // Input area also handles Escape with stopPropagation when textarea has focus,
  // so this only fires when focus is elsewhere.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !(isResponding || errorActive)) return;
      if (document.querySelector(".fixed.inset-0.z-50")) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "TEXTAREA" || tag === "INPUT") return;
      e.preventDefault();
      interrupt();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isResponding, errorActive, interrupt]);

  const contextInjected = useRef(false);
  const handleSend = useCallback(
    (
      text: string,
      images?: import("@/types").ImageAttachment[],
      documents?: import("@/types").DocumentAttachment[],
      textFiles?: import("@/types").TextFileAttachment[],
      opts?: import("@/types").SendOptions,
    ) => {
      stickToBottom.current = true;
      if (initialContext && !contextInjected.current && messages.length === 0) {
        contextInjected.current = true;
        sendMessage(`${text}\n\n---\n${initialContext}`, images, documents, textFiles, opts);
      } else {
        sendMessage(text, images, documents, textFiles, opts);
      }
    },
    [sendMessage, initialContext, messages.length],
  );

  useEffect(() => {
    if (onSendMessage) onSendMessage((text: string) => handleSend(text));
  }, [onSendMessage, handleSend]);

  const handleCompact = useCallback(() => {
    sendMessage("/compact");
  }, [sendMessage]);

  const handleCopySelected = useCallback(() => {
    copySelected(uniqueMessages);
  }, [copySelected, uniqueMessages]);

  const handleThinkingNewSession = useCallback(async () => {
    if (!cwd) return;
    cancelThinkingCheck();
    const targetModel = thinkingCheck?.targetModel;
    // Never carry a stream runtime into a new session while Settings hides it.
    const runtime = settings.streamRuntimeEnabled && currentRuntime === "stream" ? "stream" : "pty";
    try {
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, runtime, model: targetModel }),
      });
      if (res.ok) {
        const data = await res.json();
        router.push(`/sessions/${data.sessionId}?cwd=${encodeURIComponent(cwd)}`);
      }
    } catch {}
  }, [cwd, currentRuntime, thinkingCheck?.targetModel, cancelThinkingCheck, router, settings.streamRuntimeEnabled]);

  return (
    // data-input-bounds: the height the input row must live within. InputArea
    // measures it to cap how tall the textarea may grow, which matters in the
    // assistant modal where this column is only a fraction of the viewport.
    <div data-input-bounds className={cn("flex flex-col flex-1 min-h-0", className)}>
      <div
        ref={scrollRef}
        data-chat-scroll
        tabIndex={isTouch ? undefined : -1}
        className="flex-1 min-h-0 overflow-y-auto p-4 outline-none"
        onScroll={handleScroll}
      >
        <IssueKeysProvider value={issueKeys}>
          <div className="mx-auto max-w-3xl lg:max-w-4xl xl:max-w-5xl 2xl:max-w-6xl space-y-4">
            {uniqueMessages.length === 0 && (
              <div className="flex flex-col items-center pt-20 text-sm text-muted-foreground">
                {historyLoaded ? <p>Send a message to start the conversation.</p> : <Loader2 className="h-5 w-5 animate-spin" />}
              </div>
            )}
            {(hasMoreAbove || loadingMore) && (
              <div className="flex justify-center py-2">
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              </div>
            )}
            {visibleMessages.map((msg, i) => {
              const collapsedByDefault = i > 0 && visibleMessages[i - 1].content === "__compacted__";

              // Split any assistant message at AskUserQuestion so the question
              // renders as a standalone element between content before and after it.
              // Works for both streaming and finalized messages.
              if (msg.role === "assistant") {
                const { before, questionBlock, after } = splitAtQuestion(msg.blocks || []);

                if (questionBlock) {
                  // Pair this block with its OWN pending request by position (see
                  // pairQuestionBlocks). Taking the first unanswered one for every
                  // block rendered a single request as several identical cards.
                  const slot = questionPairing.get(msg.id);
                  const pending = slot === undefined ? undefined : inlineQuestions[slot];
                  const hasOutput = !!questionBlock.toolUse.output;

                  return (
                    <div key={msg.id} data-message-id={msg.id} className="space-y-4">
                      {before.length > 0 && (
                        <MessageBubble
                          message={{ ...msg, blocks: before, content: "" }}
                          collapsedByDefault={collapsedByDefault}
                          expandedToolIds={expandedToolIdsRef}
                          selectionMode={selectionMode}
                          selected={selectedIds.has(msg.id)}
                          onEnterSelection={enterSelection}
                          onToggleSelect={toggleSelect}
                        />
                      )}
                      <div className="flex w-full justify-start">
                        <div className="max-w-[85%]">
                          {hasOutput ? (
                            <QuestionCard tool={questionBlock.toolUse} />
                          ) : pending ? (
                            <QuestionPrompt
                              questions={parseQuestionsFromInput(pending.questions)}
                              onSubmit={respondToQuestion}
                              requestId={pending.requestId}
                              agent={pending.agent}
                            />
                          ) : null}
                        </div>
                      </div>
                      {after.length > 0 && (
                        <MessageBubble
                          message={{ ...msg, blocks: after, content: "" }}
                          collapsedByDefault={false}
                          expandedToolIds={expandedToolIdsRef}
                          selectionMode={selectionMode}
                          selected={selectedIds.has(msg.id)}
                          onEnterSelection={enterSelection}
                          onToggleSelect={toggleSelect}
                          workedMs={workedByMessageId.get(msg.id)}
                        />
                      )}
                    </div>
                  );
                }
              }

              return (
                <div key={msg.id} data-message-id={msg.id} className="space-y-4">
                  <MessageBubble
                    message={msg}
                    collapsedByDefault={collapsedByDefault}
                    expandedToolIds={expandedToolIdsRef}
                    selectionMode={selectionMode}
                    selected={selectedIds.has(msg.id)}
                    onEnterSelection={enterSelection}
                    onToggleSelect={toggleSelect}
                    workedMs={workedByMessageId.get(msg.id)}
                  />
                </div>
              );
            })}
            {(isResponding || errorActive) && pendingPermissions.length === 0 && !pendingQuestions.some((q) => !q.answered) && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                {elapsedMs != null && (
                  <span className="text-xs tabular-nums" data-testid="turn-elapsed">
                    {formatDuration(elapsedMs)}
                  </span>
                )}
                {errorActive && !isResponding && <span className="text-xs text-red-500">API error, retrying...</span>}
                {rateLimitStatus && <span className="text-xs">Rate limited, retrying...</span>}
              </div>
            )}
            {untrustedDir && !isResponding && (
              <div className="flex w-full justify-start" data-testid="untrusted-dir-card">
                <div className="max-w-[85%] rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3">
                  <div className="mb-1 flex items-center gap-2 text-amber-500">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span className="text-sm font-medium">Directory not trusted</span>
                  </div>
                  <p className="mb-1 text-xs text-muted-foreground">
                    The Claude CLI will not open <span className="font-mono break-all">{untrustedDir}</span> until you say you trust it. It
                    asks in the terminal, which cockpit cannot answer for you.
                  </p>
                  <p className="mb-3 text-xs text-muted-foreground">Only trust a directory whose contents you know.</p>
                  <button
                    type="button"
                    disabled={trusting}
                    onClick={grantTrust}
                    className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs transition-colors hover:bg-muted disabled:opacity-60"
                  >
                    {trusting ? <Loader2 className="h-3 w-3 animate-spin" /> : <ShieldCheck className="h-3 w-3" />}
                    Trust this directory and start
                  </button>
                  {trustError && <p className="mt-2 text-xs text-red-500">{trustError}</p>}
                </div>
              </div>
            )}
            {apiError && !isResponding && !errorActive && (
              <div className="flex w-full justify-start">
                <div className="max-w-[85%] rounded-lg border border-red-500/30 bg-red-500/5 px-4 py-3">
                  <div className="flex items-center gap-2 text-red-500 mb-1">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span className="text-sm font-medium">API Error</span>
                  </div>
                  <p className="text-xs text-muted-foreground mb-3">{apiError}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={retry}
                      className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs hover:bg-muted transition-colors"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Retry
                    </button>
                    {/* The composer's Stop button only exists while a turn runs, and an
                      error like "the CLI is waiting on a dialog" arrives with the
                      session already idle — so this is the only way to reach the
                      interrupt that clears the CLI screen. */}
                    <button
                      onClick={() => {
                        interrupt();
                        setClearingCli(true);
                        setTimeout(() => setClearingCli(false), 2500);
                      }}
                      disabled={clearingCli}
                      data-testid="btn-clear-cli"
                      title="Stop the CLI and clear whatever dialog is on its screen"
                      className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs hover:bg-muted transition-colors disabled:opacity-60"
                    >
                      {clearingCli ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
                      {clearingCli ? "Clearing..." : "Clear the CLI"}
                    </button>
                  </div>
                </div>
              </div>
            )}
            {pendingPermissions.map((p) =>
              p.toolName === "ExitPlanMode" ? (
                <PlanApprovalPrompt
                  key={p.requestId}
                  permission={p}
                  bypassActive={bypassActive}
                  onRespond={respondToPermission}
                  onSendMessage={sendMessage}
                  onSetBypass={setBypassAll}
                  onSetPlanMode={setPlanMode}
                  onReview={tabContext ? () => tabContext.openPlan({ beside: isDesktopLayout }) : undefined}
                />
              ) : p.configProposal ? (
                <ConfigProposalCard key={p.requestId} permission={p} onRespond={respondToPermission} />
              ) : (
                <PermissionPrompt key={p.requestId} permission={p} onRespond={respondToPermission} />
              ),
            )}
            {pendingQuestions.some((q) => !q.answered) &&
              (() => {
                // Only an UNANSWERED inline block (no output) means Place1 is
                // already showing the prompt. An answered block (output set)
                // renders as a QuestionCard and must NOT suppress a new question's
                // standalone prompt — that stranded follow-up questions. A child's
                // question has no block here, so it is never covered by one.
                const hasUnansweredInline = visibleMessages.some(
                  (m) =>
                    m.role === "assistant" &&
                    (m.blocks || []).some((b) => b.type === "tool_use" && b.toolUse.name === "AskUserQuestion" && !b.toolUse.output),
                );
                return pendingQuestions.filter((q) => !q.answered && (q.agent || !hasUnansweredInline));
              })().map((q) => (
                <div key={q.requestId} className="flex w-full justify-start">
                  <div className="max-w-[85%]">
                    <QuestionPrompt
                      questions={parseQuestionsFromInput(q.questions)}
                      onSubmit={respondToQuestion}
                      requestId={q.requestId}
                      agent={q.agent}
                    />
                  </div>
                </div>
              ))}
            {modelPicker !== null && (
              <ModelPicker
                currentModel={modelPicker}
                currentContextSize={currentContextSize}
                activeModelId={activeModelId}
                onSelect={(model, contextSize) => setModel(model, contextSize)}
                providers={providers}
              />
            )}
            <ThinkingStripDialog
              open={thinkingCheck !== null}
              models={thinkingCheck?.models ?? []}
              onStrip={confirmThinkingStrip}
              onNewSession={handleThinkingNewSession}
              onCancel={cancelThinkingCheck}
            />
            <div />
          </div>
        </IssueKeysProvider>
      </div>
      {selectionMode && <SelectionToolbar count={selectedIds.size} onCopy={handleCopySelected} onCancel={clearSelection} />}
      {showScrollDown && (
        <div className="relative z-10 flex justify-center pointer-events-none" style={{ marginTop: -52 }}>
          <button
            onClick={() => {
              scrollToBottom();
              stickToBottom.current = true;
              setShowScrollDown(false);
            }}
            className="pointer-events-auto rounded-full border bg-background/90 backdrop-blur p-3 shadow-md text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowDown className="h-5 w-5" />
          </button>
        </div>
      )}
      <div className="shrink-0">
        <InputArea
          sessionId={sessionId}
          promptHistory={promptHistory}
          suggestionHistory={suggestionHistory}
          onSend={handleSend}
          onInterrupt={interrupt}
          isResponding={isResponding || errorActive}
          bypassActive={bypassActive}
          onSetBypass={setBypassAll}
          permissionMode={permissionMode}
          appliedPermissionMode={appliedPermissionMode}
          cliPermissionMode={cliPermissionMode}
          onSetPermissionMode={setPermissionMode}
          sandbox={sandbox}
          onSetSandbox={setSandbox}
          sandboxSupport={sandboxSupport}
          planMode={planMode}
          onSetPlanMode={setPlanMode}
          showPlanToggle={showPlanToggle}
          isCockpitAgent={isCockpitAgent}
          thinkingLevel={thinkingLevel}
          onSetThinking={setThinkingLevel}
          currentModel={currentModel}
          currentContextSize={currentContextSize}
          onSetModel={setModel}
          allowSonnet1m={settings.allowSonnet1m}
          contextUsage={contextUsage}
          dismissKeyboard={settings.dismissKeyboardOnSend}
          promptSuggestions={settings.promptSuggestions}
          cwd={cwd}
          onCompact={handleCompact}
          initData={initData}
          hasQueuedMessage={hasQueuedMessage}
          queuedMessages={queuedMessages}
          queuePaused={queuePaused}
          onCancelQueued={cancelQueuedMessage}
          onDeleteQueued={deleteQueuedMessage}
          onEditQueued={editQueuedMessage}
          onResumeQueue={resumeQueue}
          restoredText={restoredText}
          onClearRestoredText={clearRestoredText}
          btw={btw}
          onDismissBtw={dismissBtw}
          currentRuntime={currentRuntime}
          onSetRuntime={setRuntime}
          streamEnabled={settings.streamRuntimeEnabled}
          onRestart={restartSession}
          notifications={notifications}
          onSetNotifications={setNotifications}
          providers={providers}
        />
      </div>
    </div>
  );
}
