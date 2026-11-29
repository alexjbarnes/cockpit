"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { capBackgroundTasks, deriveAgentTasks, isTerminalTaskStatus } from "@/lib/agent-tasks";
import { type ContextSize, DEFAULT_CONTEXT_SIZE, resolveModel } from "@/lib/models";
import type { PlanAnswerExtras } from "@/lib/plan-review/approval";
import type { ProgramStatusSnapshot } from "@/lib/program-status";
import { turnStartFromElapsed } from "@/lib/turn-anchor";
import type {
  BackgroundTask,
  ChatMessage,
  ContentBlock,
  ContextUsage,
  DocumentAttachment,
  ImageAttachment,
  InitData,
  PermissionMode,
  SandboxConfig,
  SandboxSupport,
  SendOptions,
  ServerMessage,
  SessionNotifications,
  SessionPermissionMode,
  TextFileAttachment,
  ThinkingLevel,
  ToolUse,
} from "@/types";
import {
  applyMessageDone,
  applyTranscript,
  buildQueuedUserMessage,
  buildUserMessage,
  pushPendingQuestion,
  pushPendingRequest,
  type QueuedText,
} from "./message-ordering";
import { useWebSocket } from "./use-websocket";

export interface PendingPermission {
  requestId: string;
  toolName: string;
  input: string;
  suggestions?: import("@/types").PermissionSuggestion[];
  planFilePath?: string;
  planContent?: string;
  /** The stored version of the session's plan this request is about. */
  planVersion?: number;
  configProposal?: { toolName: string; domain: string; action: string; displayName?: string; idNames?: Record<string, string> };
  /** The subagent that raised the request, when a child did. */
  agent?: import("@/types").RequestAgent;
}

export interface PendingQuestion {
  requestId: string;
  questions: string;
  answered?: boolean;
  /** The subagent that raised the question, when a child did. */
  agent?: import("@/types").RequestAgent;
}

export interface BtwState {
  question: string;
  answer: string | null;
  loading: boolean;
  error: string | null;
}

export interface ThinkingCheck {
  pending: boolean;
  targetModel: string;
  models: string[];
  contextSize?: ContextSize;
}

interface UseSessionReturn {
  messages: ChatMessage[];
  historyLoaded: boolean;
  isResponding: boolean;
  /** Turn start on this device's clock, supplied by the server to a page that
   *  connected mid-turn; null otherwise. */
  serverTurnStartedAt: number | null;
  errorActive: boolean;
  pendingPermissions: PendingPermission[];
  pendingQuestions: PendingQuestion[];
  modelPicker: string | null;
  currentModel: string;
  currentContextSize: ContextSize;
  bypassActive: boolean;
  permissionMode: SessionPermissionMode;
  /** The mode the server last said it applied. permissionMode moves as soon
   *  as a mode is picked; this waits for the server to act on it. */
  appliedPermissionMode: SessionPermissionMode;
  /** The mode the CLI reports, from its hook payloads; null until the
   *  running process has reported one. */
  cliPermissionMode: string | null;
  sandbox: SandboxConfig;
  sandboxSupport: SandboxSupport | null;
  planMode: boolean;
  thinkingLevel: ThinkingLevel;
  contextUsage: ContextUsage | null;
  rateLimitStatus: string | null;
  apiError: string | null;
  /** Directory the CLI refuses to open until trust is granted, or null. */
  untrustedDir: string | null;
  /** Re-attach and spawn the CLI, e.g. after granting trust for the cwd. */
  connectSession: () => void;
  /** Dismiss the untrusted-directory card once its trust has been granted. */
  clearUntrustedDir: () => void;
  suggestions: string[];
  sessionName: string | null;
  initData: InitData | null;
  activeModelId: string | null;
  hasQueuedMessage: boolean;
  queuedMessages: Array<{ id: string; text: string }>;
  queuePaused: boolean;
  backgroundTasks: BackgroundTask[];
  /** Claude's own state from the CLI's OSC 7501 reports. */
  programStatus: ProgramStatusSnapshot;
  btw: BtwState | null;
  promptHistory: string[];
  /** promptHistory plus prompts from other sessions, for the composer's
   *  suggestion; recall keys and the history modal keep using promptHistory. */
  suggestionHistory: string[];
  hasMoreHistory: boolean;
  loadingMore: boolean;
  requestMoreHistory: () => void;
  sendMessage: (
    text: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
    textFiles?: TextFileAttachment[],
    opts?: SendOptions,
  ) => void;
  interrupt: () => void;
  respondToPermission: (
    requestId: string,
    allowed: boolean,
    permissionMode?: PermissionMode,
    suggestionIndex?: number,
    extras?: PlanAnswerExtras,
  ) => void;
  respondToQuestion: (requestId: string, answers: Record<string, string>) => void;
  setModel: (model: string, contextSize?: ContextSize) => void;
  setModelSlot: (slot: "main" | "subagent" | "fast", modelId: string) => void;
  setBypassAll: (enabled: boolean) => void;
  setPermissionMode: (mode: SessionPermissionMode) => void;
  setSandbox: (config: SandboxConfig) => void;
  setPlanMode: (enabled: boolean) => void;
  setThinkingLevel: (level: ThinkingLevel) => void;
  cancelQueuedMessage: () => void;
  deleteQueuedMessage: (id: string) => void;
  editQueuedMessage: (id: string) => void;
  resumeQueue: () => void;
  restoredText: string | null;
  clearRestoredText: () => void;
  dismissBtw: () => void;
  retry: () => void;
  currentRuntime: "pty" | "stream";
  setRuntime: (runtime: "pty" | "stream") => void;
  notifications: SessionNotifications | null;
  setNotifications: (notifications: SessionNotifications | null) => void;
  restartSession: () => void;
  thinkingCheck: ThinkingCheck | null;
  confirmThinkingStrip: () => Promise<void>;
  cancelThinkingCheck: () => void;
}

/** Cleared agent ids remembered per page: 256 rows, two ids each. */
const CLEARED_TASK_ID_CAP = 512;

/** Rows that survive a task_sync: a settled outcome, or a row waiting on the
 *  user (blocked). */
function survivesTaskSync(task: BackgroundTask): boolean {
  return isTerminalTaskStatus(task.status) || task.status === "blocked";
}

/** Drop terminal rows and remember their ids, so derivation cannot rebuild one
 *  before the echoed user prompt reaches this page (or during a mid-turn send,
 *  where no new user prompt will be written at all). */
function clearTerminalTasks(tasks: BackgroundTask[], cleared: Set<string>): BackgroundTask[] {
  const kept: BackgroundTask[] = [];
  for (const task of tasks) {
    if (!isTerminalTaskStatus(task.status)) {
      kept.push(task);
      continue;
    }
    cleared.add(task.taskId);
    cleared.add(task.toolUseId);
  }
  while (cleared.size > CLEARED_TASK_ID_CAP) {
    const oldest = cleared.values().next().value;
    if (oldest === undefined) break;
    cleared.delete(oldest);
  }
  return kept;
}

export function useSession(sessionId: string, cwd?: string, historyView?: boolean): UseSessionReturn {
  const { send, subscribe, connected } = useWebSocket();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isResponding, setIsResponding] = useState(false);
  // Turn start on this device's clock, when the server supplied one on connect.
  // Only a page that arrives mid-turn gets it; see turnStartAnchor.
  const [serverTurnStartedAt, setServerTurnStartedAt] = useState<number | null>(null);
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermission[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([]);
  const [modelPicker, setModelPicker] = useState<string | null>(null);
  const [currentModel, setCurrentModel] = useState("sonnet");
  const [currentContextSize, setCurrentContextSize] = useState<ContextSize>(DEFAULT_CONTEXT_SIZE);
  const [currentRuntime, setCurrentRuntime] = useState<"pty" | "stream">("stream");
  const [notifications, setNotificationsState] = useState<SessionNotifications | null>(null);
  const [permissionMode, setPermissionModeState] = useState<SessionPermissionMode>("manual");
  const [appliedPermissionMode, setAppliedPermissionMode] = useState<SessionPermissionMode>("manual");
  // The mode the CLI reports; null until it has.
  const [cliPermissionMode, setCliPermissionMode] = useState<string | null>(null);
  const bypassActive = permissionMode === "bypass";
  const [sandbox, setSandboxState] = useState<SandboxConfig>({ enabled: false });
  const [sandboxSupport, setSandboxSupport] = useState<SandboxSupport | null>(null);
  const [planMode, setPlanModeState] = useState(false);
  const [thinkingLevel, setThinkingLevelState] = useState<ThinkingLevel>("high");
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [rateLimitStatus, setRateLimitStatus] = useState<string | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [untrustedDir, setUntrustedDir] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [sessionName, setSessionName] = useState<string | null>(null);
  const [initData, setInitData] = useState<InitData | null>(null);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [hookTasks, setHookTasks] = useState<BackgroundTask[]>([]);
  // Agent ids whose terminal row a user turn cleared. Derivation must not
  // rebuild them from the transcript's Agent tool use; a resumed agent appears
  // through its hook row instead.
  const clearedTaskIdsRef = useRef<Set<string>>(new Set());
  const [programStatus, setProgramStatus] = useState<ProgramStatusSnapshot>({ root: null, children: [] });
  const [btw, setBtw] = useState<BtwState | null>(null);
  const [promptHistory, setPromptHistory] = useState<string[]>([]);
  const [suggestionHistory, setSuggestionHistory] = useState<string[]>([]);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [hasQueuedMessage, setHasQueuedMessage] = useState(false);
  const [queuedMessages, setQueuedMessages] = useState<Array<{ id: string; text: string }>>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const [restoredText, setRestoredText] = useState<string | null>(null);
  const [errorActive, setErrorActive] = useState(false);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const isRespondingRef = useRef(false);
  const messagesRef = useRef<ChatMessage[]>([]);
  const currentModelRef = useRef(currentModel);

  // Track the in-progress assistant message being streamed
  const streamingRef = useRef<{
    content: string;
    toolUses: ToolUse[];
    blocks: ContentBlock[];
  } | null>(null);

  // Track nested agent tool calls
  const agentStackRef = useRef<ToolUse[]>([]);

  // Track the last server-assigned message ID for delta history on reconnect.
  // Using IDs instead of counts avoids drift when locally-generated messages
  // (optimistic user messages, queued injections) have different IDs than
  // what the server stores.
  const lastServerMsgIdRef = useRef<string | null>(null);

  // Queue of messages sent while the session was responding.
  // Each is injected into the UI when the server confirms delivery
  // via session:queued sentText. Using an array (not a single ref)
  // so rapid-fire messages don't overwrite each other.
  const queuedTextsRef = useRef<QueuedText[]>([]);
  const loadedSessionRef = useRef<string | null>(null);

  // Reset when switching sessions
  if (loadedSessionRef.current !== null && loadedSessionRef.current !== sessionId) {
    lastServerMsgIdRef.current = null;
    queuedTextsRef.current = [];
    loadedSessionRef.current = null;
    setPromptHistory([]);
    setHasMoreHistory(false);
    setLoadingMore(false);
  }

  // Keep refs in sync for use inside callbacks
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  useEffect(() => {
    currentModelRef.current = currentModel;
  }, [currentModel]);

  /**
   * Ask the server to (re)attach and spawn the CLI. `session:connect` is what
   * calls ensureProcess, so this is also how a spawn that failed is retried —
   * without inventing a prompt for a session that never ran one.
   */
  const connectSession = useCallback(() => {
    // Clear stale client-side state before server re-sends current state
    setPendingPermissions([]);
    setPendingQuestions([]);
    const isReconnect = loadedSessionRef.current === sessionId;
    console.log(`[session] sending session:connect for ${sessionId.slice(0, 8)}`);
    (window as unknown as Record<string, unknown>).__sessionConnectTime = performance.now();
    send({
      type: "session:connect",
      sessionId,
      cwd: cwd || undefined,
      lastMessageId: isReconnect ? lastServerMsgIdRef.current : undefined,
      historyView: historyView || undefined,
    });
  }, [sessionId, cwd, historyView, send]);

  // Tell the server what this client is looking at, so a notification can skip
  // a session someone is already watching. Sent on mount, on every visibility
  // change (a backgrounded tab is not watching), and cleared on unmount.
  useEffect(() => {
    const report = () => send({ type: "session:set_viewing", sessionId, visible: document.visibilityState === "visible" });
    report();
    document.addEventListener("visibilitychange", report);
    return () => {
      document.removeEventListener("visibilitychange", report);
      send({ type: "session:set_viewing", sessionId: null, visible: false });
    };
  }, [sessionId, send]);

  // The server keeps this per connection, so a new one starts out watching
  // nothing: without saying it again, every reconnect let a notification through
  // for the session on screen.
  useEffect(() => {
    if (connected) send({ type: "session:set_viewing", sessionId, visible: document.visibilityState === "visible" });
  }, [connected, sessionId, send]);

  // Dismissed on the user's grant rather than on reaching "running": a spawn
  // with no message to send stops at an idle REPL, so waiting for a turn would
  // leave the card up over a session that had already started fine. If the
  // directory is somehow still refused, the server re-emits and it comes back.
  const clearUntrustedDir = useCallback(() => setUntrustedDir(null), []);

  // Send session:connect whenever WS (re)connects
  useEffect(() => {
    if (connected) connectSession();
  }, [connected, connectSession]);

  useEffect(() => {
    const unsub = subscribe((msg: ServerMessage) => {
      if ("sessionId" in msg && msg.sessionId !== sessionId) return;

      switch (msg.type) {
        case "history": {
          // Update last known server message ID from the history payload
          const serverMsgs = msg.messages as ChatMessage[];
          if (serverMsgs.length > 0) {
            lastServerMsgIdRef.current = serverMsgs[serverMsgs.length - 1].id;
          }

          if (msg.delta) {
            // Delta: reconnect happened. Reset streaming state so the
            // streaming_snapshot that follows starts fresh and doesn't
            // duplicate content already present in the delta messages.
            streamingRef.current = null;
            agentStackRef.current = [];
            setMessages((prev) => {
              const filtered = prev.filter((m) => m.id !== "streaming");
              if (serverMsgs.length === 0) {
                if (filtered.length === prev.length) return prev;
                return filtered;
              }
              const existingIds = new Set(filtered.map((m) => m.id));
              const newMsgs = serverMsgs.filter((m) => !existingIds.has(m.id));
              if (newMsgs.length === 0 && filtered.length === prev.length) return prev;

              // Optimistic user messages have client-generated IDs ("user-*")
              // that won't match server-assigned IDs. When the delta contains
              // the server's copy, remove the optimistic version to prevent
              // duplicate bubbles after reconnect.
              const deltaUserContents = new Set(newMsgs.filter((m) => m.role === "user").map((m) => m.content));
              const merged =
                deltaUserContents.size > 0
                  ? filtered.filter((m) => !(m.role === "user" && m.id.startsWith("user-") && deltaUserContents.has(m.content)))
                  : filtered;

              return [...merged, ...newMsgs];
            });
          } else {
            // Full history: replace everything
            const seen = new Set<string>();
            const deduped = serverMsgs.filter((m) => {
              if (seen.has(m.id)) return false;
              seen.add(m.id);
              return true;
            });
            setMessages(deduped);
            streamingRef.current = null;
            agentStackRef.current = [];

            for (let i = deduped.length - 1; i >= 0; i--) {
              const m = deduped[i];
              if (m.role === "assistant" && m.model) {
                setActiveModelId(m.model);
                break;
              }
            }
          }

          // Status is bundled with history so it arrives atomically,
          // even if the WS drops before the separate status message.
          if (msg.status) {
            const nowRunning = msg.status === "running";
            setIsResponding(nowRunning);
            isRespondingRef.current = nowRunning;
            setServerTurnStartedAt(
              nowRunning && typeof msg.turnElapsedMs === "number" ? turnStartFromElapsed(msg.turnElapsedMs, Date.now()) : null,
            );
            if (msg.status === "idle") {
              streamingRef.current = null;
              agentStackRef.current = [];
              setMessages((prev) => prev.filter((m) => m.id !== "streaming"));
              // A parent's own question dies with its turn; a child's does not.
              // The child keeps waiting while the parent's turn is over, and
              // this history (with its idle status) is also what a reconnect
              // replays just after the pending request, so clearing the child's
              // would hide a question that is still open.
              setPendingQuestions((prev) => prev.filter((q) => q.agent));
              setRateLimitStatus(null);
              // Running tasks are not cleared here: the server replays its own
              // authoritative list (session:task_sync) just before history, and
              // an agent that is still working outlives the turn that started it.
            }
          }

          if (msg.hasMore !== undefined) {
            setHasMoreHistory(msg.hasMore);
          }

          if (msg.promptHistory) {
            setPromptHistory(msg.promptHistory);
            setSuggestionHistory(msg.suggestionHistory ?? msg.promptHistory);
          }

          const connectTime = (window as unknown as Record<string, unknown>).__sessionConnectTime as number | undefined;
          if (connectTime) {
            console.log(
              `[session] history received for ${sessionId.slice(0, 8)} in ${(performance.now() - connectTime).toFixed(0)}ms (${serverMsgs.length} msgs, delta=${!!msg.delta}, hasMore=${!!msg.hasMore})`,
            );
          }
          setHistoryLoaded(true);
          loadedSessionRef.current = sessionId;
          break;
        }

        case "history:more": {
          const olderMsgs = msg.messages as ChatMessage[];
          setHasMoreHistory(msg.hasMore);
          setLoadingMore(false);
          if (olderMsgs.length > 0) {
            setMessages((prev) => {
              const existingIds = new Set(prev.map((m) => m.id));
              const deduped = olderMsgs.filter((m) => !existingIds.has(m.id));
              if (deduped.length === 0) return prev;
              return [...deduped, ...prev];
            });
          }
          break;
        }

        case "session:transcript": {
          const transcriptMsgs = msg.messages as ChatMessage[];
          if (transcriptMsgs.length > 0) {
            lastServerMsgIdRef.current = transcriptMsgs[transcriptMsgs.length - 1].id;
          }
          for (let i = transcriptMsgs.length - 1; i >= 0; i--) {
            if (transcriptMsgs[i].role === "assistant" && transcriptMsgs[i].model) {
              setActiveModelId(transcriptMsgs[i].model!);
              break;
            }
          }
          setMessages((prev) => applyTranscript(prev, transcriptMsgs));
          if (currentRuntime !== "pty") break;
          const agentDescs = new Map<string, string>();
          for (const tm of transcriptMsgs) {
            for (const tool of tm.toolUses) {
              if (tool.name !== "Agent") continue;
              try {
                const inp = JSON.parse(tool.input || "{}");
                const agentType = inp.subagent_type || "";
                const desc = inp.description || "";
                if (agentType && desc) agentDescs.set(agentType, desc);
              } catch {}
            }
          }
          if (agentDescs.size > 0) {
            setHookTasks((prev) => {
              let changed = false;
              const next = prev.map((t) => {
                if (t.title && agentDescs.has(t.title) && (!t.description || t.description === t.title)) {
                  changed = true;
                  return { ...t, description: agentDescs.get(t.title)! };
                }
                return t;
              });
              return changed ? next : prev;
            });
          }
          break;
        }

        case "session:streaming_snapshot": {
          // Restore in-progress message that wasn't in the transcript yet

          // Rebuild the agent stack from running Agent tool uses in the
          // snapshot. Without this, sub-agent events after reconnect leak
          // into the main thread because agentStackRef is empty.
          agentStackRef.current = msg.toolUses.filter((t: ToolUse) => t.name === "Agent" && t.status === "running");

          streamingRef.current = {
            content: msg.content,
            toolUses: msg.toolUses,
            blocks: msg.blocks,
          };

          const streamMsg: ChatMessage = {
            id: "streaming",
            role: "assistant",
            content: msg.content,
            toolUses: msg.toolUses,
            blocks: msg.blocks,
            timestamp: Date.now(),
          };
          setMessages((prev) => {
            const withoutStreaming = prev.filter((m) => m.id !== "streaming");
            // Only remove a stale transcript message if it belongs to the
            // CURRENT turn (appears after the last user message). Previous
            // turns' messages must survive even if their transcript ID
            // matches the snapshot's messageId during a brief JSONL race.
            const lastUserIdx = withoutStreaming.findLastIndex((m) => m.role === "user");
            const filtered = withoutStreaming.filter((m, i) => m.id !== msg.messageId || i <= lastUserIdx);
            return [...filtered, streamMsg];
          });
          break;
        }

        case "assistant:thinking": {
          if (agentStackRef.current.length > 0) break;
          setMessages((prev) => prev.filter((m) => m.id !== "compact-progress"));
          if (!streamingRef.current) {
            streamingRef.current = { content: "", toolUses: [], blocks: [] };
          }
          const tBlocks = streamingRef.current.blocks;
          const lastTBlock = tBlocks[tBlocks.length - 1];
          if (lastTBlock && lastTBlock.type === "thinking") {
            lastTBlock.text += msg.text;
            if (msg.tokens) lastTBlock.tokens = (lastTBlock.tokens ?? 0) + msg.tokens;
            if (msg.redacted) lastTBlock.redacted = true;
            if (msg.durationMs) lastTBlock.durationMs = msg.durationMs;
          } else {
            tBlocks.push({
              type: "thinking",
              text: msg.text,
              tokens: msg.tokens,
              redacted: msg.redacted,
              durationMs: msg.durationMs,
            });
          }

          const tStreaming = streamingRef.current;
          setMessages((prev) => {
            const streamMsg: ChatMessage = {
              id: "streaming",
              role: "assistant",
              content: tStreaming.content,
              toolUses: tStreaming.toolUses,
              blocks: [...tStreaming.blocks],
              timestamp: Date.now(),
            };
            const last = prev[prev.length - 1];
            if (last?.id === "streaming") {
              return [...prev.slice(0, -1), streamMsg];
            }
            return [...prev, streamMsg];
          });
          break;
        }

        case "assistant:text": {
          if (agentStackRef.current.length > 0) break;
          setMessages((prev) => prev.filter((m) => m.id !== "compact-progress"));
          if (!streamingRef.current) {
            streamingRef.current = { content: "", toolUses: [], blocks: [] };
          }
          streamingRef.current.content += msg.text;

          // Append to last text block or create new one
          const blocks = streamingRef.current.blocks;
          const lastBlock = blocks[blocks.length - 1];
          if (lastBlock && lastBlock.type === "text") {
            lastBlock.text += msg.text;
          } else {
            blocks.push({ type: "text", text: msg.text });
          }

          const streaming = streamingRef.current;
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            const streamMsg: ChatMessage = {
              id: "streaming",
              role: "assistant",
              content: streaming.content,
              toolUses: streaming.toolUses,
              blocks: [...streaming.blocks],
              timestamp: Date.now(),
            };
            if (last?.id === "streaming") {
              return [...prev.slice(0, -1), streamMsg];
            }
            return [...prev, streamMsg];
          });
          break;
        }

        case "assistant:tool_use": {
          setMessages((prev) => prev.filter((m) => m.id !== "compact-progress"));
          if (!streamingRef.current) {
            streamingRef.current = { content: "", toolUses: [], blocks: [] };
          }
          const existing = streamingRef.current.toolUses.find((t) => t.id === msg.toolId && t.status === "running");
          if (existing) {
            existing.input = msg.input;
            existing.status = "done";
          } else {
            const tool: ToolUse = {
              id: msg.toolId || msg.name + "-" + Date.now(),
              name: msg.name,
              input: msg.input || "",
              output: "",
              status: msg.input ? "done" : "running",
            };

            const isAgent = tool.name === "Agent";
            const stack = agentStackRef.current;
            const isMainThread = msg.isMainThread !== false;

            // Tools from the main thread are top-level, even when
            // agents are running in parallel. Only sub-agent tools
            // (isMainThread=false) become children.
            if (stack.length > 0 && !isMainThread) {
              const parent = stack[stack.length - 1];
              if (!parent.children) parent.children = [];
              parent.children.push(tool);
            } else {
              streamingRef.current.toolUses.push(tool);
              streamingRef.current.blocks.push({ type: "tool_use", toolUse: tool });
            }

            if (isAgent) {
              stack.push(tool);
            }
          }

          const streaming = streamingRef.current;
          setMessages((prev) => {
            const streamMsg: ChatMessage = {
              id: "streaming",
              role: "assistant",
              content: streaming.content,
              toolUses: [...streaming.toolUses],
              blocks: [...streaming.blocks],
              timestamp: Date.now(),
            };
            const last = prev[prev.length - 1];
            if (last?.id === "streaming") {
              return [...prev.slice(0, -1), streamMsg];
            }
            return [...prev, streamMsg];
          });
          break;
        }

        case "assistant:tool_result": {
          if (!streamingRef.current) break;

          const stack = agentStackRef.current;
          // Find the agent anywhere in the stack, not just the top.
          // Parallel agents complete in arbitrary order.
          const agentIdx = stack.findIndex((a) => a.id === msg.toolId);
          if (agentIdx !== -1) {
            stack[agentIdx].output = msg.output;
            if (msg.filePath) stack[agentIdx].filePath = msg.filePath;
            stack[agentIdx].status = "done";
            stack.splice(agentIdx, 1);
          } else if (stack.length > 0) {
            // Search all agents' children, not just the top agent
            for (const agent of stack) {
              const child = agent.children?.find((t) => t.id === msg.toolId);
              if (child) {
                child.output = msg.output;
                if (msg.filePath) child.filePath = msg.filePath;
                child.status = "done";
                break;
              }
            }
          } else {
            const tool = streamingRef.current.toolUses.find((t) => t.id === msg.toolId);
            if (tool) {
              tool.output = msg.output;
              if (msg.filePath) tool.filePath = msg.filePath;
              tool.status = "done";
            }
          }

          const streaming = streamingRef.current;
          setMessages((prev) => {
            const streamMsg: ChatMessage = {
              id: "streaming",
              role: "assistant",
              content: streaming.content,
              toolUses: [...streaming.toolUses],
              blocks: [...streaming.blocks],
              timestamp: Date.now(),
            };
            const last = prev[prev.length - 1];
            if (last?.id === "streaming") {
              return [...prev.slice(0, -1), streamMsg];
            }
            return [...prev, streamMsg];
          });
          break;
        }

        case "assistant:message_done": {
          const streamedToolUses = streamingRef.current?.toolUses || [];
          const streamedBlocks = streamingRef.current?.blocks || [];
          streamingRef.current = null;
          agentStackRef.current = [];
          if (msg.message.model) {
            setActiveModelId(msg.message.model);
          }
          setMessages((prev) => {
            const finalMessage = { ...msg.message };
            if (streamedToolUses.length > finalMessage.toolUses.length) {
              finalMessage.toolUses = streamedToolUses;
            }
            if (streamedBlocks.length > (finalMessage.blocks?.length ?? 0)) {
              finalMessage.blocks = streamedBlocks;
            }
            lastServerMsgIdRef.current = finalMessage.id;
            return applyMessageDone(prev, finalMessage);
          });
          break;
        }

        case "assistant:tool_progress": {
          if (!streamingRef.current) break;

          const stack = agentStackRef.current;
          // Search all agents and their children for progress updates
          const progressAgent = stack.find((a) => a.id === msg.toolId);
          if (progressAgent) {
            progressAgent.output += msg.content;
          } else if (stack.length > 0) {
            let progressFound = false;
            for (const a of stack) {
              const child = a.children?.find((t) => t.id === msg.toolId);
              if (child) {
                child.output += msg.content;
                progressFound = true;
                break;
              }
            }
            if (!progressFound) {
              const tool = streamingRef.current.toolUses.find((t) => t.id === msg.toolId);
              if (tool) tool.output += msg.content;
            }
          } else {
            const tool = streamingRef.current.toolUses.find((t) => t.id === msg.toolId);
            if (tool) tool.output += msg.content;
          }

          const streaming = streamingRef.current;
          setMessages((prev) => {
            const streamMsg: ChatMessage = {
              id: "streaming",
              role: "assistant",
              content: streaming.content,
              toolUses: [...streaming.toolUses],
              blocks: [...streaming.blocks],
              timestamp: Date.now(),
            };
            const last = prev[prev.length - 1];
            if (last?.id === "streaming") {
              return [...prev.slice(0, -1), streamMsg];
            }
            return [...prev, streamMsg];
          });
          break;
        }

        case "session:rate_limit": {
          if (msg.status === "rate_limited") {
            setRateLimitStatus(msg.status);
          } else {
            setRateLimitStatus(null);
          }
          break;
        }

        case "session:suggestions": {
          setSuggestions(msg.suggestions);
          break;
        }

        case "session:init": {
          setInitData(msg.data);
          if (msg.data?.model) {
            setActiveModelId(msg.data.model);
          }
          break;
        }

        case "session:task_update": {
          setHookTasks((prev) => {
            const existing = prev.find((t) => t.taskId === msg.task.taskId);
            if (existing) {
              return capBackgroundTasks(
                prev.map((t) =>
                  t.taskId === msg.task.taskId
                    ? {
                        ...t,
                        // The notification names the launching tool use, which is
                        // how the row joins the transcript's Agent card. A plain
                        // hook update names only the agent id and must not undo
                        // that join.
                        toolUseId: t.toolUseId === t.taskId && msg.task.toolUseId ? msg.task.toolUseId : t.toolUseId,
                        // A child keeps working while its own request waits, so
                        // an ordinary running update cannot take the row off
                        // blocked; only the request's resolution can.
                        status:
                          t.status === "blocked" && msg.task.status === "running" && msg.clearBlocked !== true
                            ? "blocked"
                            : msg.task.status,
                        title: t.title || msg.task.title,
                        description: msg.task.description || t.description,
                        // Presence, not truthiness: "" is the current tool
                        // clearing, while an absent field says nothing.
                        activity: "activity" in msg.task ? msg.task.activity || undefined : t.activity,
                        summary: msg.task.summary !== undefined ? msg.task.summary : t.summary,
                        startedAt: msg.task.startedAt ?? t.startedAt,
                        lastActivityAt: msg.task.lastActivityAt ?? t.lastActivityAt,
                        blockedKind:
                          t.status === "blocked" && msg.task.status === "running" && msg.clearBlocked !== true
                            ? t.blockedKind
                            : msg.task.blockedKind,
                        tokens: msg.task.tokens !== undefined ? msg.task.tokens : t.tokens,
                        toolUses: msg.task.toolUses !== undefined ? msg.task.toolUses : t.toolUses,
                        durationMs: msg.task.durationMs !== undefined ? msg.task.durationMs : t.durationMs,
                      }
                    : t,
                ),
              );
            }
            return capBackgroundTasks([...prev, msg.task]);
          });
          // Terminal rows now survive until the next user turn, so the result,
          // summary and usage stay readable; that clear is the only removal.
          break;
        }

        case "session:task_sync": {
          // The CLI's own view of what is in flight, so it replaces the list
          // rather than merging: an id it omits is genuinely finished. Recent
          // terminal rows are kept so a result does not vanish mid-read. The
          // sync carries no activity, timing or usage, so those are carried
          // over from the row it replaces: otherwise every Stop (which carries
          // a sync) would blank the tool an agent is in the middle of running.
          setHookTasks((prev) => {
            // A user turn sends the whole list with this flag: the rows the
            // previous turn finished are no longer the current picture, in
            // this tab and every other one.
            const clearFinished = msg.clearFinished === true;
            const base = clearFinished ? clearTerminalTasks(prev, clearedTaskIdsRef.current) : prev;
            const tasks = clearFinished ? clearTerminalTasks(msg.tasks, clearedTaskIdsRef.current) : msg.tasks;
            const synced = new Set(tasks.map((t) => t.taskId));
            // A sync is authoritative for what is running, never for an
            // outcome: a terminal or blocked row is kept even when the sync
            // omits it or still lists it running.
            const keptFinished = base.filter((t) => survivesTaskSync(t) && !synced.has(t.taskId));
            const merged = tasks.map((task) => {
              const held = base.find((t) => t.taskId === task.taskId);
              if (!held) return task;
              const heldSettled = survivesTaskSync(held);
              return {
                ...task,
                // A settled row keeps the launching tool use id the
                // notification supplied; the sync only knows the agent id.
                toolUseId: heldSettled ? held.toolUseId : task.toolUseId,
                status: heldSettled ? held.status : task.status,
                activity: task.activity ?? held.activity,
                summary: task.summary ?? held.summary,
                startedAt: task.startedAt ?? held.startedAt,
                lastActivityAt: task.lastActivityAt ?? held.lastActivityAt,
                blockedKind: heldSettled ? held.blockedKind : task.blockedKind,
                tokens: task.tokens ?? held.tokens,
                toolUses: task.toolUses ?? held.toolUses,
                durationMs: task.durationMs ?? held.durationMs,
              };
            });
            return capBackgroundTasks([...merged, ...keptFinished]);
          });
          break;
        }

        case "session:program_status": {
          setProgramStatus({ root: msg.root ?? null, children: msg.children ?? [] });
          break;
        }

        case "assistant:tool_children": {
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== msg.messageId) return m;
              const updatedToolUses = m.toolUses.map((t) => (t.id === msg.toolId ? { ...t, children: msg.children } : t));
              const updatedBlocks = m.blocks.map((b) =>
                b.type === "tool_use" && b.toolUse.id === msg.toolId ? { ...b, toolUse: { ...b.toolUse, children: msg.children } } : b,
              );
              return { ...m, toolUses: updatedToolUses, blocks: updatedBlocks };
            }),
          );
          break;
        }

        case "session:status": {
          const nowRunning = msg.status === "running";
          setIsResponding(nowRunning);
          isRespondingRef.current = nowRunning;
          if (!nowRunning) setServerTurnStartedAt(null);
          if (nowRunning) {
            setApiError(null);
            // A session that reached "running" is trusted by definition.
            setUntrustedDir(null);
            setErrorActive(false);
            clearTimeout(errorTimerRef.current);
          }
          if (msg.status === "idle") {
            streamingRef.current = null;
            agentStackRef.current = [];
            // Remove stale streaming message that may have survived a WS drop
            setMessages((prev) => prev.filter((m) => m.id !== "streaming"));
            // A child's question outlives the parent's turn: the child is
            // still waiting, so its card stays. A parent's own question cannot
            // reach idle unanswered, so only the agentless ones are cleared.
            setPendingQuestions((prev) => prev.filter((q) => q.agent));
            setRateLimitStatus(null);
            // Running tasks are NOT cleared here. A launched agent does its
            // work after the turn that launched it ends, so the turn ending
            // says nothing about the agent — clearing on idle was what emptied
            // the panel the moment an agent got going. The CLI reports the
            // real list on Stop (session:task_sync), which arrives alongside
            // this status change and is authoritative.
            // Queued messages are injected when the server confirms
            // delivery via session:queued sentText, not here.
          }
          break;
        }

        case "session:error": {
          console.error("Session error:", msg.error);
          streamingRef.current = null;
          agentStackRef.current = [];
          const err = (msg.error as string) || "Unknown error";
          const match = err.match(/"message"\s*:\s*"([^"]+)"/);
          setApiError(match ? match[1] : err.slice(0, 200));
          if (/\(HTTP 529\)/.test(err) || /API Error: 529\b/.test(err)) {
            setErrorActive(true);
            clearTimeout(errorTimerRef.current);
            errorTimerRef.current = setTimeout(() => setErrorActive(false), 15_000);
          }
          break;
        }

        case "session:queued": {
          setHasQueuedMessage(msg.count > 0);
          if (msg.messages) setQueuedMessages(msg.messages);
          if (msg.paused !== undefined) setQueuePaused(msg.paused);
          if (msg.cancelledText) {
            setRestoredText(msg.cancelledText);
            const q = queuedTextsRef.current;
            const idx = q.findIndex((m) => m.text === msg.cancelledText);
            if (idx !== -1) q.splice(idx, 1);
          }
          if (msg.editText) {
            setRestoredText(msg.editText);
          }
          // Server confirms it sent a queued message to Claude.
          // Inject the user message bubble now (after the assistant
          // response, before the next response starts streaming).
          if (msg.sentText) {
            const { message, matchedIndex } = buildQueuedUserMessage(
              msg.sentText,
              queuedTextsRef.current,
              "user-queued-" + Date.now(),
              Date.now(),
            );
            if (matchedIndex !== -1) queuedTextsRef.current.splice(matchedIndex, 1);
            // Sent mid-turn, it sits in the CLI's queue until Claude's next tool
            // result. The transcript's copy replaces this one once it has.
            setMessages((prev) => [...prev, msg.midTurn ? { ...message, awaitingRead: true } : message]);
          }
          break;
        }

        case "session:clear": {
          // Insert a visual divider instead of wiping messages so the user
          // retains scroll-back context from the previous CLI session.
          setMessages((prev) => [
            ...prev,
            {
              id: "clear-" + Date.now(),
              role: "system" as const,
              content: "__context_reset__",
              toolUses: [],
              blocks: [],
              timestamp: Date.now(),
            },
          ]);
          lastServerMsgIdRef.current = null;
          streamingRef.current = null;
          agentStackRef.current = [];
          setHookTasks([]);
          setHasQueuedMessage(false);
          setQueuedMessages([]);
          setQueuePaused(false);
          setPendingPermissions([]);
          setPendingQuestions([]);
          break;
        }

        case "session:system": {
          const pickerPrefix = "__model_picker::";
          if (msg.text.startsWith(pickerPrefix)) {
            const model = msg.text.slice(pickerPrefix.length);
            setModelPicker(model);
            setCurrentModel(model);
            break;
          }
          const modelPrefix = "__model::";
          if (msg.text.startsWith(modelPrefix)) {
            setCurrentModel(msg.text.slice(modelPrefix.length));
            break;
          }
          const permModePrefix = "__perm_mode::";
          if (msg.text.startsWith(permModePrefix)) {
            const mode = msg.text.slice(permModePrefix.length) as SessionPermissionMode;
            setPermissionModeState(mode);
            setAppliedPermissionMode(mode);
            break;
          }
          const cliModePrefix = "__cli_perm_mode::";
          if (msg.text.startsWith(cliModePrefix)) {
            setCliPermissionMode(msg.text.slice(cliModePrefix.length) || null);
            break;
          }
          const sandboxPrefix = "__sandbox::";
          if (msg.text.startsWith(sandboxPrefix)) {
            try {
              setSandboxState(JSON.parse(msg.text.slice(sandboxPrefix.length)) as SandboxConfig);
            } catch {
              /* ignore a malformed sandbox frame rather than crash the message pump */
            }
            break;
          }
          const planPrefix = "__plan_state::";
          if (msg.text.startsWith(planPrefix)) {
            setPlanModeState(msg.text.slice(planPrefix.length) === "on");
            break;
          }
          const thinkingPrefix = "__thinking_level::";
          if (msg.text.startsWith(thinkingPrefix)) {
            const level = msg.text.slice(thinkingPrefix.length) as ThinkingLevel;
            setThinkingLevelState(level);
            break;
          }
          const untrustedPrefix = "__untrusted_dir::";
          if (msg.text.startsWith(untrustedPrefix)) {
            setUntrustedDir(msg.text.slice(untrustedPrefix.length));
            break;
          }
          const runtimePrefix = "__runtime::";
          if (msg.text.startsWith(runtimePrefix)) {
            setCurrentRuntime(msg.text.slice(runtimePrefix.length) as "pty" | "stream");
            break;
          }
          if (msg.text === "__compact_boundary__") {
            setMessages((prev) => {
              const doneId = "compact-done-" + Date.now();
              const hasProgress = prev.some((m) => m.id === "compact-progress");
              if (hasProgress) {
                return prev.map((m) => (m.id === "compact-progress" ? { ...m, id: doneId, content: "__compacted__" } : m));
              }
              return [
                ...prev,
                {
                  id: doneId,
                  role: "system" as const,
                  content: "__compacted__",
                  toolUses: [],
                  blocks: [],
                  timestamp: Date.now(),
                },
              ];
            });
            break;
          }
          const compactPrefix = "__compact::";
          if (msg.text.startsWith(compactPrefix)) {
            const state = msg.text.slice(compactPrefix.length);
            if (state === "start") {
              setMessages((prev) => {
                if (prev.some((m) => m.id === "compact-progress")) return prev;
                return [
                  ...prev,
                  {
                    id: "compact-progress",
                    role: "system" as const,
                    content: "__compacting__",
                    toolUses: [],
                    blocks: [],
                    timestamp: Date.now(),
                  },
                ];
              });
            } else if (state === "done") {
              setMessages((prev) =>
                prev.map((m) => (m.id === "compact-progress" ? { ...m, id: "compact-done-" + Date.now(), content: "__compacted__" } : m)),
              );
            } else if (state === "cancelled") {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === "compact-progress" ? { ...m, id: "compact-cancelled-" + Date.now(), content: "__compact_cancelled__" } : m,
                ),
              );
            }
            break;
          }
          // Filter out internal system messages not handled above
          if (msg.text.startsWith("__")) break;
          const sysMsg: ChatMessage = {
            id: "system-" + Date.now(),
            role: "system",
            content: msg.text,
            toolUses: [],
            blocks: [],
            timestamp: Date.now(),
          };
          setMessages((prev) => [...prev, sysMsg]);
          break;
        }

        case "session:info_updated": {
          setSessionName(msg.info.name);
          if (msg.info.model) {
            setCurrentModel(msg.info.model);
          }
          if (msg.info.contextSize) {
            setCurrentContextSize(msg.info.contextSize);
          }
          if (msg.info.runtime) {
            setCurrentRuntime(msg.info.runtime);
          }
          setNotificationsState(msg.info.notifications ?? null);
          break;
        }

        case "session:usage": {
          setContextUsage(msg.usage);
          break;
        }

        case "permission:request": {
          setPendingPermissions((prev) =>
            pushPendingRequest(prev, {
              requestId: msg.requestId,
              toolName: msg.toolName,
              input: msg.input,
              suggestions: msg.suggestions,
              planFilePath: msg.planFilePath,
              planContent: msg.planContent,
              planVersion: msg.planVersion,
              configProposal: msg.configProposal,
              agent: msg.agent,
            }),
          );
          break;
        }

        case "question:request": {
          // The server can forward the same pending request more than once (the
          // live emission plus the transcript re-parse of the same tool block),
          // so never stack a second entry for a request id already held. Two
          // entries read as two unanswered questions: a duplicated card.
          setPendingQuestions((prev) =>
            pushPendingQuestion(prev, { requestId: msg.requestId, questions: msg.questions, agent: msg.agent }),
          );
          break;
        }

        case "request:resolved": {
          // Answered somewhere else: another tab, the banner, or a button on
          // the push notification. Whatever this client is showing for it goes.
          setPendingPermissions((prev) => prev.filter((p) => p.requestId !== msg.requestId));
          setPendingQuestions((prev) => prev.filter((q) => q.requestId !== msg.requestId));
          break;
        }
      }
    });

    return unsub;
  }, [sessionId, subscribe, currentRuntime]);

  const requestMoreHistory = useCallback(() => {
    if (loadingMore || !hasMoreHistory) return;
    const first = messagesRef.current[0];
    if (!first) return;
    setLoadingMore(true);
    send({
      type: "history:request_more",
      sessionId,
      beforeMessageId: first.id,
    });
  }, [loadingMore, hasMoreHistory, sessionId, send]);

  // HTTP fallback: when session is "running" but WebSocket keeps dropping,
  // poll the REST endpoint to detect if the CLI actually finished.
  // This covers the case where the "idle" status event was sent to a dead WS.
  const lastEventRef = useRef(0);

  const checkSessionViaHttp = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (cwd) params.set("cwd", cwd);
      const res = await fetch(`/api/sessions/${sessionId}?${params}`);
      if (!res.ok) {
        console.warn(`[fallback] HTTP check failed (${res.status})`);
        return;
      }
      const data = await res.json();

      if (data.session.status === "idle") {
        console.log("[fallback] session is idle, recovering");
        const seen = new Set<string>();
        const deduped = (data.messages as ChatMessage[]).filter((m: ChatMessage) => {
          if (seen.has(m.id)) return false;
          seen.add(m.id);
          return true;
        });
        setMessages(deduped);
        if (deduped.length > 0) {
          lastServerMsgIdRef.current = deduped[deduped.length - 1].id;
        }
        for (let i = deduped.length - 1; i >= 0; i--) {
          const m = deduped[i];
          if (m.role === "assistant" && m.model) {
            setActiveModelId(m.model);
            break;
          }
        }
        setIsResponding(false);
        isRespondingRef.current = false;
        streamingRef.current = null;
        agentStackRef.current = [];
      }
    } catch {
      // Network error - will retry on next interval
    }
  }, [sessionId, cwd]);

  useEffect(() => {
    if (!isResponding) {
      lastEventRef.current = 0;
      return;
    }

    // Track when we last received a streaming event
    lastEventRef.current = Date.now();
    const handler = (msg: ServerMessage) => {
      if ("sessionId" in msg && msg.sessionId === sessionId) {
        if (
          msg.type === "assistant:text" ||
          msg.type === "assistant:thinking" ||
          msg.type === "assistant:tool_use" ||
          msg.type === "assistant:tool_result" ||
          msg.type === "session:status"
        ) {
          lastEventRef.current = Date.now();
        }
      }
    };
    const unsub = subscribe(handler);

    const poll = setInterval(async () => {
      // Only poll if no events received in the last 10 seconds
      if (Date.now() - lastEventRef.current < 10000) return;
      console.log("[fallback] no events for 10s, checking session via HTTP");
      await checkSessionViaHttp();
    }, 5000);

    // Also check when page becomes visible while we think we're responding
    const onVisible = () => {
      if (document.visibilityState === "visible" && isRespondingRef.current) {
        console.log("[fallback] page visible while responding, checking session");
        checkSessionViaHttp();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      unsub();
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isResponding, sessionId, subscribe, checkSessionViaHttp]);

  const sendMessage = useCallback(
    (text: string, images?: ImageAttachment[], documents?: DocumentAttachment[], textFiles?: TextFileAttachment[], opts?: SendOptions) => {
      // Inline text file contents into the API text but keep structured data on the message for rendering
      let apiText = text;
      if (textFiles?.length) {
        const fileParts = textFiles.map((f) => `<file path="${f.name}">\n${f.content}\n</file>`);
        apiText = fileParts.join("\n\n") + (text ? "\n\n" + text : "");
      }

      const isBtw = isRespondingRef.current && /^\/btw\s/i.test(text.trim());

      // /btw: side question via separate API call, shown in overlay
      if (isBtw) {
        const btwText = text.trim().replace(/^\/btw\s+/i, "");
        if (!btwText) return;
        setBtw({ question: btwText, answer: null, loading: true, error: null });

        const context = messagesRef.current
          .filter((m) => m.role === "user" || m.role === "assistant")
          .slice(-20)
          .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));

        fetch("/api/btw", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: btwText, context, model: currentModelRef.current, cwd }),
        })
          .then((res) => res.json())
          .then((data) => {
            if (data.error) {
              setBtw((prev) => (prev ? { ...prev, loading: false, error: data.error } : null));
            } else {
              setBtw((prev) => (prev ? { ...prev, loading: false, answer: data.answer } : null));
            }
          })
          .catch((err) => {
            setBtw((prev) => (prev ? { ...prev, loading: false, error: err.message } : null));
          });
        return;
      }

      // A message opens a new user turn, so this tab drops the previous turn's
      // terminal rows at once and remembers their ids so derivation cannot
      // rebuild them before the echoed prompt arrives. Slash commands are
      // handled by the server, which sends its own clear when the command
      // actually resets the conversation.
      if (!text.trim().startsWith("/")) {
        setHookTasks((prev) => clearTerminalTasks(prev, clearedTaskIdsRef.current));
      }

      // Queue message server-side when responding
      if (isRespondingRef.current) {
        queuedTextsRef.current.push({ text, apiText, images, documents, textFiles });
        send({
          type: "message:send",
          sessionId,
          text: apiText,
          images: images?.length ? images : undefined,
          documents: documents?.length ? documents : undefined,
          afterTurn: opts?.afterTurn || undefined,
        });
        return;
      }

      // If queue was paused and user sends a new message, clear local state.
      // The server discards the paused queue when it receives the new message.
      if (queuePaused) {
        queuedTextsRef.current = [];
        setQueuedMessages([]);
        setQueuePaused(false);
        setHasQueuedMessage(false);
      }

      // Content must be the cleaned form (newlines collapsed, inline file blocks
      // stripped) so it matches the transcript parser's copy and applyTranscript
      // dedups it. Raw text here duplicated the bubble for any message with 3+
      // consecutive newlines (the transcript collapses them, so the keys differed).
      const userMsg = buildUserMessage(text, "user-" + Date.now(), Date.now(), { images, documents, textFiles });
      setMessages((prev) => [...prev, userMsg]);
      setServerTurnStartedAt(null);
      setSuggestions([]);

      const cleaned = text.replace(/^\[Attached [^\]]+\]\n*/gm, "").trim();
      if (cleaned && !cleaned.startsWith("/")) {
        const remember = (prev: string[]) => (prev[0] === cleaned ? prev : [cleaned, ...prev.filter((p) => p !== cleaned)]);
        setPromptHistory(remember);
        setSuggestionHistory(remember);
      }

      send({
        type: "message:send",
        sessionId,
        text: apiText,
        images: images?.length ? images : undefined,
        documents: documents?.length ? documents : undefined,
        cwd: cwd || undefined,
        // When sending from a history view, the server must resume the exact
        // transcript link being viewed (not the chain head) so the view and the
        // agent stay in sync.
        historyView: historyView || undefined,
      });
    },
    [send, sessionId, queuePaused, cwd, historyView],
  );

  const interrupt = useCallback(() => {
    send({ type: "session:interrupt", sessionId });
  }, [send, sessionId]);

  const respondToPermission = useCallback(
    (requestId: string, allowed: boolean, permissionMode?: PermissionMode, suggestionIndex?: number, extras?: PlanAnswerExtras) => {
      send({ type: "permission:response", sessionId, requestId, allowed, permissionMode, suggestionIndex, ...extras });
      setPendingPermissions((prev) => prev.filter((p) => p.requestId !== requestId));
    },
    [send, sessionId],
  );

  const respondToQuestion = useCallback(
    (requestId: string, answers: Record<string, string>) => {
      send({ type: "question:response", sessionId, requestId, answers });
      setPendingQuestions((prev) => prev.map((q) => (q.requestId === requestId ? { ...q, answered: true } : q)));
    },
    [send, sessionId],
  );

  const [thinkingCheck, setThinkingCheck] = useState<ThinkingCheck | null>(null);

  const applyModelSet = useCallback(
    (model: string, contextSize?: ContextSize) => {
      setModelPicker(null);
      setCurrentModel(model);
      if (contextSize !== undefined) setCurrentContextSize(contextSize);
      send({ type: "session:set_model", sessionId, model, contextSize });
    },
    [send, sessionId],
  );

  const checkAndSwitchModel = useCallback(
    async (model: string, contextSize?: ContextSize) => {
      const base = model.replace(/\[.*\]$/, "");
      const isAnthropic = base.startsWith("claude") || resolveModel(base) !== null;
      if (!isAnthropic) {
        applyModelSet(model, contextSize);
        return;
      }

      try {
        const res = await fetch(`/api/sessions/thinking?sessionId=${encodeURIComponent(sessionId)}`);
        const data = await res.json();
        if (data.hasNonAnthropicThinking) {
          setModelPicker(null);
          setThinkingCheck({ pending: true, targetModel: model, models: data.models, contextSize });
          return;
        }
      } catch {}

      applyModelSet(model, contextSize);
    },
    [sessionId, applyModelSet],
  );

  const setModel = useCallback(
    (model: string, contextSize?: ContextSize) => {
      checkAndSwitchModel(model, contextSize);
    },
    [checkAndSwitchModel],
  );

  const confirmThinkingStrip = useCallback(async () => {
    if (!thinkingCheck) return;
    const { targetModel, contextSize } = thinkingCheck;
    await fetch("/api/sessions/thinking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    setThinkingCheck(null);
    applyModelSet(targetModel, contextSize);
  }, [thinkingCheck, sessionId, applyModelSet]);

  const cancelThinkingCheck = useCallback(() => {
    setThinkingCheck(null);
  }, []);

  const setModelSlot = useCallback(
    (slot: "main" | "subagent" | "fast", modelId: string) => {
      if (slot === "main") setCurrentModel(modelId);
      send({ type: "session:set_model_slot", sessionId, slot, modelId });
    },
    [send, sessionId],
  );

  const setBypassAll = useCallback(
    (enabled: boolean) => {
      setPermissionModeState(enabled ? "bypass" : "manual");
      send({ type: "permission:set_bypass", sessionId, enabled });
    },
    [send, sessionId],
  );

  const setPermissionMode = useCallback(
    (mode: SessionPermissionMode) => {
      setPermissionModeState(mode);
      send({ type: "permission:set_mode", sessionId, mode });
    },
    [send, sessionId],
  );

  const setSandbox = useCallback(
    (config: SandboxConfig) => {
      setSandboxState(config);
      send({ type: "session:set_sandbox", sessionId, config });
    },
    [send, sessionId],
  );

  // Host sandbox capability is a machine property, fetched once so the settings
  // panel can gate the toggle instead of offering a sandbox that does nothing.
  useEffect(() => {
    let live = true;
    fetch("/api/sandbox/support", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => {
        if (live && s) setSandboxSupport(s as SandboxSupport);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const setPlanMode = useCallback(
    (enabled: boolean) => {
      setPlanModeState(enabled);
      send({ type: "session:set_plan_mode", sessionId, enabled });
    },
    [send, sessionId],
  );

  const setThinkingLevel = useCallback(
    (level: ThinkingLevel) => {
      setThinkingLevelState(level);
      setMessages((prev) => [
        ...prev,
        {
          id: "thinking-" + Date.now(),
          role: "system",
          content: `Thinking: ${level}`,
          toolUses: [],
          blocks: [],
          timestamp: Date.now(),
        },
      ]);
      send({ type: "session:set_thinking", sessionId, level });
    },
    [send, sessionId],
  );

  const cancelQueuedMessage = useCallback(() => {
    send({ type: "message:cancel_queued", sessionId });
  }, [send, sessionId]);

  const deleteQueuedMessage = useCallback(
    (id: string) => {
      send({ type: "message:delete_queued", sessionId, messageId: id });
    },
    [send, sessionId],
  );

  const editQueuedMessage = useCallback(
    (id: string) => {
      send({ type: "message:edit_queued", sessionId, messageId: id });
    },
    [send, sessionId],
  );

  const resumeQueue = useCallback(() => {
    send({ type: "message:resume_queue", sessionId });
  }, [send, sessionId]);

  const clearRestoredText = useCallback(() => {
    setRestoredText(null);
  }, []);

  const dismissBtw = useCallback(() => {
    const current = btw;
    if (current?.answer) {
      const ts = Date.now();
      setMessages((prev) => [
        ...prev,
        {
          id: `btw-q-${ts}`,
          role: "user" as const,
          content: `[side question] ${current.question}`,
          toolUses: [],
          blocks: [],
          timestamp: ts,
        },
        { id: `btw-a-${ts}`, role: "assistant" as const, content: current.answer!, toolUses: [], blocks: [], timestamp: ts + 1 },
      ]);
    }
    setBtw(null);
  }, [btw]);

  const retry = useCallback(() => {
    setApiError(null);
    send({ type: "message:send", sessionId, text: "Continue from where you left off." });
  }, [send, sessionId]);

  const setRuntime = useCallback(
    (runtime: "pty" | "stream") => {
      setCurrentRuntime(runtime);
      send({ type: "session:set_runtime", sessionId, runtime });
    },
    [send, sessionId],
  );

  const restartSession = useCallback(() => {
    send({ type: "session:restart", sessionId });
  }, [send, sessionId]);

  const setNotifications = useCallback(
    (next: SessionNotifications | null) => {
      setNotificationsState(next);
      send({ type: "session:set_notifications", sessionId, notifications: next });
    },
    [send, sessionId],
  );

  // Agents come from the message stream, not from hooks: the CLI reports a
  // subagent's completion but never its start, so a hook-only list stayed
  // empty for exactly as long as an agent was actually running.
  const backgroundTasks = useMemo(
    () => deriveAgentTasks(messages, hookTasks, isResponding, clearedTaskIdsRef.current),
    [messages, hookTasks, isResponding],
  );

  return {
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
    suggestions,
    sessionName,
    initData,
    activeModelId,
    hasQueuedMessage,
    queuedMessages,
    queuePaused,
    backgroundTasks,
    programStatus,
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
    setModelSlot,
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
    notifications,
    setNotifications,
    restartSession,
    thinkingCheck,
    confirmThinkingStrip,
    cancelThinkingCheck,
  };
}
