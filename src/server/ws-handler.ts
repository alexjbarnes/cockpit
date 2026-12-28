import { existsSync } from "node:fs";
import type { Server as HTTPServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { splitFrame } from "@/lib/ws-frames";
import type { ClientMessage, ServerMessage } from "@/types";
import { linkAttachments } from "./attachment-links";
import { extractTokenFromQuery, validateSession } from "./auth";
import { withPictures } from "./chat-pictures";
// loadLastUsage no longer needed - usage is returned by loadTranscript
import { debugLog, logClientMessage, logDiag, logParsedEvent, logServerMessage, logStatus } from "./debug-logger";
import { watchDirectories } from "./dir-watcher";
import type { ParsedEvent } from "./event-parser";
import { permissionAnswerExtras, recordSessionPlanAnswer } from "./plans";
import { onSessionAttention, onSessionRequestResolved } from "./session-attention";
import { SessionManager } from "./session-manager";
import { getSessionPrefs } from "./session-prefs";
import { forgetViewer, setPeeking, setViewer } from "./session-viewers";
import type { TerminalManager } from "./terminal-manager";
import { findSessionCwd, readTranscriptCwd } from "./transcript";

const RESIZE_PREFIX = "\x01R";

function setupTerminalWebSocket(terminalWss: WebSocketServer, terminalManager: TerminalManager): void {
  const heartbeat = setInterval(() => {
    for (const ws of terminalWss.clients) {
      const ext = ws as WebSocket & { isAlive?: boolean };
      if (ext.isAlive === false) {
        ws.terminate();
        continue;
      }
      ext.isAlive = false;
      ws.ping();
    }
  }, 30000);

  terminalWss.on("close", () => {
    clearInterval(heartbeat);
  });

  terminalWss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const ext = ws as WebSocket & { isAlive?: boolean };
    ext.isAlive = true;
    ws.on("pong", () => {
      ext.isAlive = true;
    });

    const url = new URL(req.url || "", "http://localhost");
    const terminalId = url.searchParams.get("terminalId");
    if (!terminalId) {
      ws.close(1008, "Missing terminalId");
      return;
    }

    const terminal = terminalManager.getTerminal(terminalId);
    if (!terminal) {
      console.log(`[terminal-ws] terminal not found: ${terminalId.slice(0, 8)}`);
      // Decisive for the disappearing-terminal bug: the client tried to reconnect
      // to a pty the server no longer has -> 1008 -> client shows "Terminal
      // disconnected". Pair with terminal:pty-exit / terminal:destroy / terminal:reaped
      // to see why the pty was gone.
      logDiag(terminalId, "ws-terminal:reject", { reason: "not-found" });
      ws.close(1008, "Terminal not found");
      return;
    }

    const wantsReplay = url.searchParams.get("replay") !== "0";
    console.log(`[terminal-ws] connected: ${terminalId.slice(0, 8)} replay=${wantsReplay}`);
    logDiag(terminalId, "ws-terminal:connect", { replay: wantsReplay });

    const sendFn = (data: string) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    };
    terminalManager.attachClient(terminalId, sendFn);

    if (!wantsReplay) {
      const delta = terminalManager.getDelta(terminalId);
      if (delta) {
        console.log(`[terminal-ws] sending delta: ${delta.length}b`);
        ws.send(delta);
      }
    }

    let bufferSent = !wantsReplay;

    ws.on("message", (data: Buffer) => {
      const str = data.toString();
      if (str.startsWith(RESIZE_PREFIX)) {
        const parts = str.slice(RESIZE_PREFIX.length).split(";");
        const cols = parseInt(parts[0], 10);
        const rows = parseInt(parts[1], 10);
        const replayBuffer = !bufferSent ? terminalManager.getBuffer(terminalId) : null;
        // The buffer was written at the terminal's old size. Tell the client
        // to render it at that size before fitting to its own, so a replay
        // across a width change reflows instead of jumbling the output.
        const replayTerminal = !bufferSent ? terminalManager.getTerminal(terminalId) : undefined;
        const replaySize = replayTerminal ? { cols: replayTerminal.cols, rows: replayTerminal.rows } : undefined;
        if (cols > 0 && rows > 0) {
          terminalManager.resizeTerminal(terminalId, cols, rows);
        }
        if (!bufferSent) {
          bufferSent = true;
          if (replayBuffer && replaySize) {
            ws.send(`\x01S${JSON.stringify({ cols: replaySize.cols, rows: replaySize.rows })}`);
            ws.send("\x1b[2J\x1b[3J\x1b[H" + replayBuffer);
          }
        }
        return;
      }
      terminalManager.writeToTerminal(terminalId, str);
    });

    ws.on("close", () => {
      console.log(`[terminal-ws] disconnected: ${terminalId.slice(0, 8)}`);
      logDiag(terminalId, "ws-terminal:disconnect", {});
      terminalManager.detachClient(terminalId, sendFn);
    });
  });
}

export function createWebSocketHandler(
  server: HTTPServer,
  sessionManager: SessionManager,
  terminalManager: TerminalManager,
): WebSocketServer {
  // Compressed (permessage-deflate; browsers negotiate it themselves). With
  // pictures sent as links, what the chat socket carries is JSON text, which
  // shrinks about five times, and a slow link feels that on every history and
  // every transcript update. The terminal socket is unchanged.
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  const terminalWss = new WebSocketServer({ noServer: true });

  setupTerminalWebSocket(terminalWss, terminalManager);

  // A session needing the user goes to every connection rather than to the
  // sockets watching that session: the point is to reach someone who is
  // looking at a different one. Each client decides whether it is the session
  // on screen. Subscribed once per handler, not per socket, or every open
  // socket would multiply the events by the number of sockets.
  const broadcast = (message: ServerMessage) => {
    const parts = splitFrame(JSON.stringify(message), nextFrameId());
    for (const client of wss.clients) {
      if (client.readyState !== client.OPEN) continue;
      for (const part of parts) client.send(part);
    }
  };

  const unsubAttention = onSessionAttention((event) => {
    broadcast({ type: "session:attention", ...event });
  });

  const unsubResolved = onSessionRequestResolved((sessionId, requestId) => {
    broadcast({ type: "request:resolved", sessionId, requestId });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const ext = ws as WebSocket & { isAlive?: boolean };
      if (ext.isAlive === false) {
        ws.terminate();
        continue;
      }
      ext.isAlive = false;
      ws.ping();
    }
  }, 30000);

  wss.on("close", () => {
    clearInterval(heartbeat);
    unsubAttention();
    unsubResolved();
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = req.url || "";
    console.log(`[ws] upgrade: ${url}`);

    if (url.startsWith("/ws/terminal")) {
      const token = extractTokenFromQuery(url);
      if (!token || !validateSession(token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        terminalWss.emit("connection", ws, req);
      });
      return;
    }

    if (!url.startsWith("/ws")) {
      console.log(`[ws] upgrade: ignoring non-ws url: ${url}`);
      return;
    }

    const token = extractTokenFromQuery(url);
    if (!token || !validateSession(token)) {
      console.log(`[ws] upgrade: auth failed for ${url} (token=${token?.slice(0, 10)}...)`);
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    console.log(`[ws] upgrade: accepted for ${url}`);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket) => {
    const wsId = Math.random().toString(36).slice(2, 8);
    debugLog(`[ws:${wsId}] connected (clients=${wss.clients.size})`);
    const ext = ws as WebSocket & { isAlive?: boolean };
    ext.isAlive = true;
    ws.on("pong", () => {
      ext.isAlive = true;
    });
    // Track subscriptions per session so re-connects clean up old listeners
    const sessionCleanups = new Map<string, Array<() => void>>();
    // Lightweight status-only subscriptions for sidebar
    let watchCleanups: Array<() => void> = [];
    // Folder watches requested by the Files tree for the folders it has open
    let dirWatchCleanups: Array<() => void> = [];

    function subscribeSession(sessionId: string): void {
      const prev = sessionCleanups.get(sessionId);
      if (prev) {
        for (const fn of prev) fn();
      }
      const cleanups: Array<() => void> = [];
      sessionCleanups.set(sessionId, cleanups);

      const unsubEvent = sessionManager.subscribe(sessionId, (event: ParsedEvent) => {
        logParsedEvent(sessionId, event);
        handleParsedEvent(ws, sessionId, event, sessionManager);
      });
      if (unsubEvent) cleanups.push(unsubEvent);

      const unsubStatus = sessionManager.onStatus(sessionId, (status) => {
        console.log(`[ws] onStatus fired: ${sessionId.slice(0, 8)} -> ${status}`);
        logStatus(sessionId, status);
        send(ws, { type: "session:status", sessionId, status });
      });
      if (unsubStatus) cleanups.push(unsubStatus);

      const unsubPending = sessionManager.onPending(sessionId, (count) => {
        send(ws, { type: "session:pending", sessionId, count });
      });
      if (unsubPending) cleanups.push(unsubPending);

      const unsubAgents = sessionManager.onAgents(sessionId, (count) => {
        send(ws, { type: "session:agents", sessionId, count });
      });
      if (unsubAgents) cleanups.push(unsubAgents);

      const unsubProgramStatus = sessionManager.onProgramStatus(sessionId, (snapshot) => {
        send(ws, { type: "session:program_status", sessionId, root: snapshot.root, children: snapshot.children });
      });
      if (unsubProgramStatus) cleanups.push(unsubProgramStatus);

      const unsubError = sessionManager.onError(sessionId, (error) => {
        send(ws, { type: "session:error", sessionId, error });
      });
      if (unsubError) cleanups.push(unsubError);

      const unsubTranscript = sessionManager.onTranscript(sessionId, (messages) => {
        send(ws, { type: "session:transcript", sessionId, messages });
      });
      if (unsubTranscript) cleanups.push(unsubTranscript);

      const unsubSystem = sessionManager.onSystem(sessionId, (text) => {
        send(ws, { type: "session:system", sessionId, text });
      });
      if (unsubSystem) cleanups.push(unsubSystem);

      const unsubClear = sessionManager.onClear(sessionId, () => {
        send(ws, { type: "session:clear", sessionId });
      });
      if (unsubClear) cleanups.push(unsubClear);

      const unsubInfoUpdated = sessionManager.onInfoUpdated(sessionId, (info) => {
        send(ws, { type: "session:info_updated", sessionId, info });
      });
      if (unsubInfoUpdated) cleanups.push(unsubInfoUpdated);

      const unsubUsage = sessionManager.onUsage(sessionId, (usage) => {
        send(ws, { type: "session:usage", sessionId, usage });
      });
      if (unsubUsage) cleanups.push(unsubUsage);

      const unsubInit = sessionManager.onInit(sessionId, (data) => {
        send(ws, { type: "session:init", sessionId, data });
      });
      if (unsubInit) cleanups.push(unsubInit);

      const unsubQueued = sessionManager.onQueued(sessionId, (count, sentText, midTurn) => {
        send(ws, {
          type: "session:queued",
          sessionId,
          count,
          sentText: sentText ?? undefined,
          midTurn: midTurn || undefined,
          messages: sessionManager.getQueuedMessages(sessionId),
          paused: sessionManager.isQueuePaused(sessionId),
        });
      });
      if (unsubQueued) cleanups.push(unsubQueued);
    }

    ws.on("message", (data: Buffer) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      logClientMessage(msg);

      switch (msg.type) {
        case "ping": {
          send(ws, { type: "pong" });
          break;
        }

        case "session:connect": {
          const sid = msg.sessionId.slice(0, 8);
          const t0 = performance.now();
          debugLog(
            `[ws:${wsId}] session:connect ${sid} (cwd=${msg.cwd || "none"}, historyView=${!!msg.historyView}, process=${sessionManager.isProcessAlive(msg.sessionId)})`,
          );

          if (msg.historyView && msg.cwd) {
            const historyCwd = msg.cwd;
            sessionManager.getCliSessionView(msg.sessionId, historyCwd).then(async (result) => {
              if (!result) {
                send(ws, { type: "session:error", sessionId: msg.sessionId, error: "Session not found" });
                return;
              }
              // A session whose worktree was never stored still says where it
              // last was in its transcript; history view has no manager entry
              // for a hook to correct, so read it here. Compare against the
              // session's own first cwd, not the one the client asked with: once
              // it learns the worktree it reconnects with that cwd, and an
              // answer that differed would make the two flip back and forth.
              const originalCwd = (await findSessionCwd(msg.sessionId)) ?? historyCwd;
              const transcriptCwd = await readTranscriptCwd(msg.sessionId, originalCwd);
              if (transcriptCwd && transcriptCwd !== originalCwd && existsSync(transcriptCwd)) {
                result.info.worktreeCwd = transcriptCwd;
              }
              debugLog(`[ws:${wsId}] session ${sid} history view loaded in ${(performance.now() - t0).toFixed(0)}ms`);
              send(ws, {
                type: "history",
                sessionId: msg.sessionId,
                messages: result.messages,
                status: "idle",
                hasMore: result.hasMore,
                promptHistory: result.promptHistory,
                suggestionHistory: result.suggestionHistory,
              });
              send(ws, { type: "session:connected", sessionId: msg.sessionId });
              send(ws, { type: "session:info_updated", sessionId: msg.sessionId, info: result.info });
              send(ws, { type: "session:status", sessionId: msg.sessionId, status: "idle" });
              if (result.lastUsage) {
                send(ws, { type: "session:usage", sessionId: msg.sessionId, usage: result.lastUsage });
              }
              // Surface persisted settings so the panel doesn't show defaults
              // while in history view. Prefs are keyed by cockpit id;
              // getSessionPrefs resolves CLI ids via the chain.
              const prefs = getSessionPrefs(msg.sessionId);
              if (prefs?.model && prefs.model !== "sonnet") {
                send(ws, { type: "session:system", sessionId: msg.sessionId, text: `__model::${prefs.model}` });
              }
              if (prefs?.thinkingLevel && prefs.thinkingLevel !== "high") {
                send(ws, { type: "session:system", sessionId: msg.sessionId, text: `__thinking_level::${prefs.thinkingLevel}` });
              }
              {
                const pm = prefs?.cockpitAgent ? "manual" : (prefs?.permissionMode ?? (prefs?.bypassAllPermissions ? "bypass" : "manual"));
                if (pm !== "manual") {
                  send(ws, { type: "session:system", sessionId: msg.sessionId, text: `__perm_mode::${pm}` });
                }
              }
              if (prefs?.sandbox?.enabled) {
                send(ws, { type: "session:system", sessionId: msg.sessionId, text: `__sandbox::${JSON.stringify(prefs.sandbox)}` });
              }
              if (prefs?.planMode) {
                send(ws, { type: "session:system", sessionId: msg.sessionId, text: "__plan_state::on" });
              }
              if (prefs?.initData) {
                send(ws, { type: "session:init", sessionId: msg.sessionId, data: prefs.initData });
              }
            });
            break;
          }

          const sessionPromise = msg.cwd
            ? sessionManager.getSessionByCwd(msg.sessionId, msg.cwd)
            : sessionManager.getSession(msg.sessionId);
          sessionPromise.then(async (session) => {
            if (!session) {
              debugLog(`[ws:${wsId}] session ${sid} not found`);
              send(ws, {
                type: "session:error",
                sessionId: msg.sessionId,
                error: "Session not found",
              });
              return;
            }
            const tLoaded = performance.now();
            debugLog(
              `[ws:${wsId}] session ${sid} loaded in ${(tLoaded - t0).toFixed(0)}ms (status=${session.info.status}, messages=${session.messages.length}, process=${sessionManager.isProcessAlive(msg.sessionId)})`,
            );

            // Eagerly spawn the CLI process so initialize data (agents, models,
            // commands) is available before the user sends their first message.
            sessionManager.ensureProcess(msg.sessionId);
            const tSpawn = performance.now();
            debugLog(`[ws:${wsId}] session ${sid} ensureProcess in ${(tSpawn - tLoaded).toFixed(0)}ms`);

            // Before the info goes out: a session created before the worktree
            // was stored recovers it from its transcript. No-op when it already
            // has one, and once per session per process.
            await sessionManager.hydrateWorktreeFromTranscript(msg.sessionId);

            // Clean up previous subscriptions for this session
            const prev = sessionCleanups.get(msg.sessionId);
            if (prev) {
              for (const fn of prev) fn();
            }
            const cleanups: Array<() => void> = [];
            sessionCleanups.set(msg.sessionId, cleanups);

            // Compute status early so it can be included in the history message.
            // This ensures the client gets status atomically with history, even
            // if the WebSocket drops before subsequent messages are delivered.
            const correctedStatus = sessionManager.isProcessAlive(msg.sessionId) ? session.info.status : "idle";
            if (correctedStatus !== session.info.status) {
              sessionManager.fixStaleStatus(msg.sessionId);
            }

            // Re-emit any pending permission/question requests BEFORE the
            // history snapshot. Otherwise, on reconnect the client lands the
            // assistant message with the AskUserQuestion tool_use first, and
            // shows no card for it until question:request arrives 80+ms
            // later — the chat looks stuck.
            const pendingReqsEarly = sessionManager.getPendingRequests(msg.sessionId);
            for (const req of pendingReqsEarly) {
              if (req.type === "question") {
                send(ws, {
                  type: "question:request",
                  sessionId: msg.sessionId,
                  requestId: req.requestId,
                  questions: req.toolInput,
                  ...(req.agent ? { agent: req.agent } : {}),
                });
              } else {
                const permMsg: ServerMessage & { type: "permission:request" } = {
                  type: "permission:request",
                  sessionId: msg.sessionId,
                  requestId: req.requestId,
                  toolName: req.toolName,
                  input: req.toolInput,
                };
                if (req.agent) permMsg.agent = req.agent;
                if (req.planFilePath || req.planContent) {
                  permMsg.planFilePath = req.planFilePath;
                  permMsg.planContent = req.planContent;
                  permMsg.planVersion = req.planVersion;
                }
                if (req.configProposal) {
                  permMsg.configProposal = req.configProposal;
                }
                send(ws, permMsg);
              }
            }

            // Hand over the current background tasks too. The transcript marks
            // an async agent's tool use done at launch, so without this a
            // reloaded page judged a running agent finished until the next Stop
            // or subagent hook happened to arrive with a real list — the agent
            // card's spinner disappeared for ~10s and then came back.
            const tasksOnConnect = sessionManager.getBackgroundTasks(msg.sessionId);
            if (tasksOnConnect.length > 0) {
              send(ws, { type: "session:task_sync", sessionId: msg.sessionId, tasks: tasksOnConnect });
            }
            // A page arriving mid-turn resumes the turn counter from the user's
            // message instead of restarting it from now, which is what leaving
            // a long turn and coming back used to do.
            const turnElapsed = correctedStatus === "running" ? sessionManager.getTurnElapsedMs(msg.sessionId) : undefined;
            const turnTiming = turnElapsed !== undefined ? { turnElapsedMs: turnElapsed } : {};

            // If client already has messages, send only the delta to avoid
            // re-sending 1000+ messages on every mobile reconnect.
            // Uses the last known server message ID instead of a count, since
            // the client may have locally-generated messages with different IDs.
            const lastId = msg.lastMessageId as string | undefined;
            if (lastId) {
              const idx = session.messages.findIndex((m) => m.id === lastId);
              if (idx !== -1) {
                const delta = session.messages.slice(idx + 1);
                debugLog(
                  `[ws:${wsId}] session ${sid} sending delta (lastId=${lastId}, idx=${idx}, server=${session.messages.length}, delta=${delta.length})`,
                );
                send(ws, {
                  type: "history",
                  sessionId: msg.sessionId,
                  messages: delta,
                  delta: true,
                  status: correctedStatus,
                  hasMore: session.hasMore,
                  ...turnTiming,
                });
              } else {
                // ID not found - client has stale state, send full history
                debugLog(`[ws:${wsId}] session ${sid} lastMessageId not found, sending full history`);
                send(ws, {
                  type: "history",
                  sessionId: msg.sessionId,
                  messages: session.messages,
                  status: correctedStatus,
                  hasMore: session.hasMore,
                  promptHistory: session.promptHistory,
                  suggestionHistory: session.suggestionHistory,
                  ...turnTiming,
                });
              }
            } else {
              send(ws, {
                type: "history",
                sessionId: msg.sessionId,
                messages: session.messages,
                status: correctedStatus,
                hasMore: session.hasMore,
                promptHistory: session.promptHistory,
                suggestionHistory: session.suggestionHistory,
                ...turnTiming,
              });
            }

            // Claude's own state too, so a reloaded page knows a TUI dialog is
            // waiting even though the reports that said so were sent before it
            // connected. After history: a reconnect's first message must stay
            // the history+status snapshot.
            const programStatusOnConnect = sessionManager.getProgramStatus(msg.sessionId);
            send(ws, {
              type: "session:program_status",
              sessionId: msg.sessionId,
              root: programStatusOnConnect.root,
              children: programStatusOnConnect.children,
            });

            // Send in-progress streaming message if the CLI is mid-response.
            // Skip for PTY sessions - the transcript watcher provides message content.
            if (session.info.runtime !== "pty") {
              const snapshot = correctedStatus === "running" ? sessionManager.getStreamingSnapshot(msg.sessionId) : null;
              if (snapshot) {
                send(ws, {
                  type: "session:streaming_snapshot",
                  sessionId: msg.sessionId,
                  messageId: snapshot.messageId,
                  content: snapshot.content,
                  toolUses: snapshot.toolUses,
                  blocks: snapshot.blocks,
                });
              }
            }

            // Restore compacting indicator if compaction is in progress
            if (sessionManager.isCompacting(msg.sessionId)) {
              send(ws, {
                type: "session:system",
                sessionId: msg.sessionId,
                text: "__compact::start",
              });
            }

            send(ws, {
              type: "session:connected",
              sessionId: msg.sessionId,
            });

            send(ws, {
              type: "session:info_updated",
              sessionId: msg.sessionId,
              info: session.info,
            });

            send(ws, {
              type: "session:status",
              sessionId: msg.sessionId,
              status: correctedStatus,
            });

            {
              const pm = sessionManager.getPermissionMode(msg.sessionId);
              if (pm !== "manual") {
                send(ws, {
                  type: "session:system",
                  sessionId: msg.sessionId,
                  text: `__perm_mode::${pm}`,
                });
              }
              // The mode the CLI reports, so a page connecting mid-session
              // shows that rather than only the requested one.
              const cliMode = sessionManager.getCliPermissionMode(msg.sessionId);
              if (cliMode) {
                send(ws, { type: "session:system", sessionId: msg.sessionId, text: `__cli_perm_mode::${cliMode}` });
              }
              const sandbox = sessionManager.getSandbox(msg.sessionId);
              if (sandbox.enabled) {
                send(ws, {
                  type: "session:system",
                  sessionId: msg.sessionId,
                  text: `__sandbox::${JSON.stringify(sandbox)}`,
                });
              }
            }

            if (sessionManager.isPlanModeActive(msg.sessionId)) {
              send(ws, {
                type: "session:system",
                sessionId: msg.sessionId,
                text: "__plan_state::on",
              });
            }

            const model = sessionManager.getModel(msg.sessionId);
            if (model && model !== "sonnet") {
              send(ws, {
                type: "session:system",
                sessionId: msg.sessionId,
                text: `__model::${model}`,
              });
            }

            const thinkingLevel = sessionManager.getThinkingLevel(msg.sessionId);
            if (thinkingLevel !== "high") {
              send(ws, {
                type: "session:system",
                sessionId: msg.sessionId,
                text: `__thinking_level::${thinkingLevel}`,
              });
            }

            const runtime = session.info.runtime;
            if (runtime && runtime !== "stream") {
              send(ws, {
                type: "session:system",
                sessionId: msg.sessionId,
                text: `__runtime::${runtime}`,
              });
            }

            const currentUsage = sessionManager.getContextUsage(msg.sessionId);
            const usage = currentUsage || session.lastUsage;
            if (usage) {
              send(ws, {
                type: "session:usage",
                sessionId: msg.sessionId,
                usage,
              });
            }

            subscribeSession(msg.sessionId);

            const initData = sessionManager.getInitData(msg.sessionId);
            if (initData) {
              send(ws, {
                type: "session:init",
                sessionId: msg.sessionId,
                data: initData,
              });
            }

            send(ws, {
              type: "session:queued",
              sessionId: msg.sessionId,
              count: sessionManager.getQueuedCount(msg.sessionId),
              messages: sessionManager.getQueuedMessages(msg.sessionId),
              paused: sessionManager.isQueuePaused(msg.sessionId),
            });

            const tDone = performance.now();
            debugLog(`[ws:${wsId}] session ${sid} connect complete in ${(tDone - t0).toFixed(0)}ms`);
          });
          break;
        }

        case "history:request_more": {
          sessionManager.getMoreHistory(msg.sessionId, msg.beforeMessageId).then((result) => {
            send(ws, {
              type: "history:more",
              sessionId: msg.sessionId,
              messages: result.messages,
              hasMore: result.hasMore,
            });
          });
          break;
        }

        case "message:send": {
          send(ws, { type: "message:ack", sessionId: msg.sessionId });
          if (!sessionCleanups.has(msg.sessionId)) {
            subscribeSession(msg.sessionId);
          }
          // A page's message is a real user turn, unlike an engine nudge or a
          // queue flush: it clears the previous turn's finished task rows.
          const opts = { afterTurn: msg.afterTurn, userTurn: true };
          const sent = sessionManager.sendMessage(msg.sessionId, msg.text, msg.images, msg.documents, opts);
          if (!sent) {
            sessionManager.recoverSession(msg.sessionId, { cwd: msg.cwd, pinExact: msg.historyView }).then((recovered) => {
              if (recovered) {
                subscribeSession(msg.sessionId);
                sessionManager.sendMessage(msg.sessionId, msg.text, msg.images, msg.documents, opts);
              } else {
                send(ws, { type: "session:error", sessionId: msg.sessionId, error: "Session not found. Try refreshing the page." });
              }
            });
          }
          break;
        }

        case "message:cancel_queued": {
          const cancelledText = sessionManager.cancelQueuedMessage(msg.sessionId);
          send(ws, {
            type: "session:queued",
            sessionId: msg.sessionId,
            count: sessionManager.getQueuedCount(msg.sessionId),
            cancelledText: cancelledText ?? undefined,
            messages: sessionManager.getQueuedMessages(msg.sessionId),
            paused: sessionManager.isQueuePaused(msg.sessionId),
          });
          break;
        }

        case "message:pause_queue": {
          sessionManager.pauseQueue(msg.sessionId);
          send(ws, {
            type: "session:queued",
            sessionId: msg.sessionId,
            count: sessionManager.getQueuedCount(msg.sessionId),
            messages: sessionManager.getQueuedMessages(msg.sessionId),
            paused: true,
          });
          break;
        }

        case "message:resume_queue": {
          sessionManager.resumeQueue(msg.sessionId);
          send(ws, {
            type: "session:queued",
            sessionId: msg.sessionId,
            count: sessionManager.getQueuedCount(msg.sessionId),
            messages: sessionManager.getQueuedMessages(msg.sessionId),
            paused: false,
          });
          break;
        }

        case "message:delete_queued": {
          sessionManager.deleteQueuedMessage(msg.sessionId, msg.messageId);
          send(ws, {
            type: "session:queued",
            sessionId: msg.sessionId,
            count: sessionManager.getQueuedCount(msg.sessionId),
            messages: sessionManager.getQueuedMessages(msg.sessionId),
            paused: sessionManager.isQueuePaused(msg.sessionId),
          });
          break;
        }

        case "message:edit_queued": {
          const editText = sessionManager.editQueuedMessage(msg.sessionId, msg.messageId);
          send(ws, {
            type: "session:queued",
            sessionId: msg.sessionId,
            count: sessionManager.getQueuedCount(msg.sessionId),
            messages: sessionManager.getQueuedMessages(msg.sessionId),
            paused: sessionManager.isQueuePaused(msg.sessionId),
            editText: editText ?? undefined,
          });
          break;
        }

        case "session:interrupt": {
          sessionManager.interrupt(msg.sessionId);
          // Notify client of pause state change (interrupt auto-pauses queue)
          if (sessionManager.isQueuePaused(msg.sessionId)) {
            send(ws, {
              type: "session:queued",
              sessionId: msg.sessionId,
              count: sessionManager.getQueuedCount(msg.sessionId),
              messages: sessionManager.getQueuedMessages(msg.sessionId),
              paused: true,
            });
          }
          break;
        }

        case "permission:response": {
          const pending = sessionManager.getPendingRequest(msg.sessionId, msg.requestId);
          sessionManager.removePendingRequest(msg.sessionId, msg.requestId);

          if (msg.permissionMode === "allow_all") {
            sessionManager.setBypassAllPermissions(msg.sessionId);
          }

          let suggestions: Record<string, unknown>[] | undefined;
          if (msg.permissionMode === "allow_always" && pending?.permissionSuggestions) {
            if (
              msg.suggestionIndex !== undefined &&
              msg.suggestionIndex >= 0 &&
              msg.suggestionIndex < pending.permissionSuggestions.length
            ) {
              suggestions = [pending.permissionSuggestions[msg.suggestionIndex]];
            } else {
              suggestions = pending.permissionSuggestions;
            }
          }
          const answer = permissionAnswerExtras(pending?.toolName, pending?.rawToolInput, msg);
          if (pending?.toolName === "ExitPlanMode") recordSessionPlanAnswer(msg.sessionId, pending, msg);
          sessionManager.respondToPermission(msg.sessionId, msg.requestId, msg.allowed, answer.toolInput, suggestions, answer.denyReason);
          break;
        }

        case "question:response": {
          sessionManager.answerQuestion(msg.sessionId, msg.requestId, msg.answers);
          break;
        }

        case "session:set_thinking": {
          sessionManager.setThinkingLevel(msg.sessionId, msg.level);
          break;
        }

        case "session:set_model": {
          debugLog(
            `[ws] session:set_model received: sessionId=${msg.sessionId.slice(0, 8)} model=${msg.model} contextSize=${msg.contextSize ?? "(unspecified)"}`,
          );
          sessionManager.setModel(msg.sessionId, msg.model, msg.contextSize);
          break;
        }

        case "session:set_model_slot": {
          sessionManager.setModelSlot(msg.sessionId, msg.slot, msg.modelId);
          break;
        }

        case "permission:set_bypass": {
          if (msg.enabled) {
            sessionManager.setBypassAllPermissions(msg.sessionId);
          } else {
            sessionManager.clearBypassAllPermissions(msg.sessionId);
          }
          break;
        }

        case "permission:set_mode": {
          sessionManager.setPermissionMode(msg.sessionId, msg.mode);
          break;
        }

        case "session:set_sandbox": {
          sessionManager.setSandbox(msg.sessionId, msg.config);
          break;
        }

        case "session:set_runtime": {
          sessionManager.setRuntime(msg.sessionId, msg.runtime);
          break;
        }

        case "session:set_notifications": {
          sessionManager.setNotifications(msg.sessionId, msg.notifications);
          break;
        }

        case "session:set_viewing": {
          setViewer(wsId, msg.sessionId, msg.visible);
          break;
        }

        case "session:set_peeking": {
          setPeeking(wsId, msg.sessionId, msg.peeking);
          break;
        }

        case "session:restart": {
          sessionManager.restartSession(msg.sessionId);
          break;
        }

        case "session:set_plan_mode": {
          if (msg.enabled) {
            sessionManager.setPlanMode(msg.sessionId);
          } else {
            sessionManager.clearPlanMode(msg.sessionId);
          }
          break;
        }

        case "session:subscribe": {
          for (const fn of watchCleanups) fn();
          watchCleanups = [];

          for (const id of msg.sessionIds) {
            // An open session already holds a full subscription (session:connect);
            // watching it again would send every change twice to this socket.
            if (sessionCleanups.has(id)) continue;
            const unsubStatus = sessionManager.onStatus(id, (status) => {
              console.log(`[ws] onStatus (watch) fired: ${id.slice(0, 8)} -> ${status}`);
              send(ws, { type: "session:status", sessionId: id, status });
            });
            if (unsubStatus) {
              watchCleanups.push(unsubStatus);
            } else {
              console.log(`[ws] session:subscribe onStatus returned null for ${id.slice(0, 8)}`);
            }

            const unsubPending = sessionManager.onPending(id, (count) => {
              send(ws, { type: "session:pending", sessionId: id, count });
            });
            if (unsubPending) watchCleanups.push(unsubPending);

            const unsubAgents = sessionManager.onAgents(id, (count) => {
              send(ws, { type: "session:agents", sessionId: id, count });
            });
            if (unsubAgents) watchCleanups.push(unsubAgents);

            // The sidebar shows a blocked dot for a session it is not open on,
            // so it must hear about the report the session page would receive.
            const unsubProgramStatus = sessionManager.onProgramStatus(id, (snapshot) => {
              send(ws, { type: "session:program_status", sessionId: id, root: snapshot.root, children: snapshot.children });
            });
            if (unsubProgramStatus) watchCleanups.push(unsubProgramStatus);

            const unsubInfo = sessionManager.onInfoUpdated(id, (info) => {
              send(ws, { type: "session:info_updated", sessionId: id, info });
            });
            if (unsubInfo) watchCleanups.push(unsubInfo);
          }
          break;
        }

        case "watch:dirs": {
          // The page sends the folders it has expanded. Replacing the set on
          // every change means a socket that has moved to another session
          // cannot keep reporting changes from the one before.
          for (const fn of dirWatchCleanups) fn();
          dirWatchCleanups = [
            watchDirectories(msg.cwd, msg.dirs, () => {
              send(ws, { type: "session:fs_changed", cwd: msg.cwd });
            }),
          ];
          break;
        }
      }
    });

    ws.on("close", (code, _reason) => {
      forgetViewer(wsId);
      const sessions = Array.from(sessionCleanups.keys()).map((s) => s.slice(0, 8));
      debugLog(`[ws:${wsId}] closed (code=${code}, sessions=[${sessions.join(",")}], clients=${wss.clients.size})`);
      for (const fns of sessionCleanups.values()) {
        for (const fn of fns) fn();
      }
      sessionCleanups.clear();
      for (const fn of watchCleanups) fn();
      watchCleanups = [];
      for (const fn of dirWatchCleanups) fn();
      dirWatchCleanups = [];
    });
  });

  return wss;
}

function handleParsedEvent(ws: WebSocket, sessionId: string, event: ParsedEvent, sessionManager: SessionManager): void {
  // In PTY mode the transcript watcher is the sole source of message content.
  // Only forward non-content events (permissions, rate limits, suggestions, etc.).
  const isPty = sessionManager.getRuntime(sessionId) === "pty";

  switch (event.type) {
    case "thinking":
      if (isPty) break;
      send(ws, {
        type: "assistant:thinking",
        sessionId,
        text: event.text || "",
        tokens: event.tokens,
        durationMs: event.durationMs,
        redacted: event.redacted,
      });
      break;

    case "text_delta":
      if (isPty) break;
      send(ws, {
        type: "assistant:text",
        sessionId,
        text: event.text || "",
      });
      break;

    case "tool_use_start":
      if (isPty) break;
      send(ws, {
        type: "assistant:tool_use",
        sessionId,
        name: event.toolName || "",
        input: event.toolInput || "",
        toolId: event.toolId || "",
        isMainThread: event.isMainThread,
      });
      break;

    case "tool_done":
      if (isPty) break;
      send(ws, {
        type: "assistant:tool_use",
        sessionId,
        name: event.toolName || "",
        input: event.toolInput || "",
        toolId: event.toolId || "",
        isMainThread: event.isMainThread,
      });
      break;

    case "tool_result":
      if (isPty) break;
      send(ws, {
        type: "assistant:tool_result",
        sessionId,
        toolId: event.toolId || "",
        output: event.toolOutput || "",
        filePath: event.filePath,
      });
      break;

    case "message_done":
      if (isPty) break;
      if (event.message) {
        send(ws, {
          type: "assistant:message_done",
          sessionId,
          message: withPictures(event.message, sessionManager.getSessionCwd(sessionId) ?? undefined),
        });
      }
      break;

    case "streaming_snapshot":
      if (isPty) break;
      if (event.message) {
        send(ws, {
          type: "session:streaming_snapshot",
          sessionId,
          messageId: event.message.id,
          content: event.message.content,
          toolUses: event.message.toolUses,
          blocks: event.message.blocks,
        });
      }
      break;

    case "tool_children":
      if (isPty) break;
      send(ws, {
        type: "assistant:tool_children",
        sessionId,
        messageId: event.messageId || "",
        toolId: event.toolId || "",
        children: event.children || [],
      });
      break;

    case "tool_progress":
      if (isPty) break;
      send(ws, {
        type: "assistant:tool_progress",
        sessionId,
        toolId: event.toolId || "",
        content: event.text || "",
      });
      break;

    case "rate_limit":
      if (event.rateLimitInfo) {
        send(ws, {
          type: "session:rate_limit",
          sessionId,
          status: event.rateLimitInfo.status,
          retryAfterMs: event.rateLimitInfo.retryAfterMs,
        });
      }
      break;

    case "prompt_suggestion":
      if (event.suggestions) {
        send(ws, {
          type: "session:suggestions",
          sessionId,
          suggestions: event.suggestions,
        });
      }
      break;

    case "init":
      if (event.initData) {
        sessionManager.setInitData(sessionId, event.initData);
        send(ws, {
          type: "session:init",
          sessionId,
          data: event.initData,
        });
      }
      break;

    case "task_update":
      if (event.taskInfo) {
        const isProgress = event.taskInfo.status === "progress";
        send(ws, {
          type: "session:task_update",
          sessionId,
          ...(event.taskInfo.clearBlocked ? { clearBlocked: true } : {}),
          task: {
            taskId: event.taskInfo.taskId,
            toolUseId: event.taskInfo.toolUseId,
            status: event.taskInfo.status === "progress" ? "running" : event.taskInfo.status,
            title: isProgress ? undefined : event.taskInfo.title || event.taskInfo.description,
            description: event.taskInfo.description,
            // "" clears the row's current tool on the client; an omitted field
            // leaves it alone (JSON drops undefined).
            activity: isProgress ? event.taskInfo.description : event.taskInfo.activity,
            summary: event.taskInfo.summary,
            startedAt: event.taskInfo.startedAt,
            lastActivityAt: event.taskInfo.lastActivityAt,
            // What a blocked row waits on. Omitted when the update says
            // nothing about it (JSON drops undefined).
            blockedKind: event.taskInfo.blockedKind,
            tokens: event.taskInfo.tokens,
            toolUses: event.taskInfo.toolUses,
            durationMs: event.taskInfo.durationMs,
          },
        });
      }
      break;

    case "task_sync":
      if (event.tasks) {
        send(ws, {
          type: "session:task_sync",
          sessionId,
          tasks: event.tasks.map((task) => ({ ...task, status: task.status === "progress" ? ("running" as const) : task.status })),
          ...(event.clearFinished ? { clearFinished: true } : {}),
        });
      }
      break;

    case "permission_request": {
      const requestId = event.requestId || "";
      // auto_approve / auto_deny / cockpit-denied requests are resolved
      // synchronously in applyProcessedResult before this event is emitted,
      // which deletes their pendingRequests entry. Forward a prompt only for
      // a request the server is still waiting on.
      const pending = sessionManager.getPendingRequest(sessionId, requestId);
      if (!pending) break;
      const toolName = event.toolName || "";

      if (toolName === "AskUserQuestion") {
        send(ws, {
          type: "question:request",
          sessionId,
          requestId,
          questions: event.toolInput || "",
          ...(pending.agent ? { agent: pending.agent } : {}),
        });
      } else {
        const permMsg: ServerMessage & { type: "permission:request" } = {
          type: "permission:request",
          sessionId,
          requestId,
          toolName,
          input: event.toolInput || "",
          suggestions: event.permissionSuggestions as import("@/types").PermissionSuggestion[] | undefined,
        };
        if (pending.agent) permMsg.agent = pending.agent;
        // The plan is the one stored with the request when it arrived, so a
        // client connecting later is shown the same text as one already here.
        if (pending.planFilePath || pending.planContent) {
          permMsg.planFilePath = pending.planFilePath;
          permMsg.planContent = pending.planContent;
          permMsg.planVersion = pending.planVersion;
        }
        if (pending.configProposal) {
          permMsg.configProposal = pending.configProposal;
        }
        send(ws, permMsg);
      }
      break;
    }
  }
}

let frameId = 0;

function nextFrameId(): number {
  frameId = (frameId + 1) % Number.MAX_SAFE_INTEGER;
  return frameId;
}

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  // Pictures and documents go by link: inline, a few screenshots made every
  // history and transcript update megabytes (attachment-links).
  const out =
    "messages" in msg && (msg.type === "history" || msg.type === "history:more" || msg.type === "session:transcript")
      ? { ...msg, messages: linkAttachments(msg.messages) }
      : msg;
  logServerMessage(out);
  // In parts when large, so a slow link shows progress (ws-frames).
  for (const part of splitFrame(JSON.stringify(out), nextFrameId())) ws.send(part);
}
