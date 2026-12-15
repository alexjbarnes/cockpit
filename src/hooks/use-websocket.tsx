"use client";

import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { FrameAssembler } from "@/lib/ws-frames";
import { aliveAtPongDeadline, PONG_TIMEOUT_MS, replaceOnResume, socketHealth } from "@/lib/ws-health";
import type { ClientMessage, ServerMessage } from "@/types";

type MessageHandler = (msg: ServerMessage) => void;

interface WebSocketContextValue {
  connected: boolean;
  send: (msg: ClientMessage) => void;
  subscribe: (handler: MessageHandler) => () => void;
}

const WebSocketContext = createContext<WebSocketContextValue | null>(null);

export function WebSocketProvider({ children }: { children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const handlersRef = useRef<Set<MessageHandler>>(new Set());
  const reconnectTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const reconnectDelay = useRef(500);
  const queueRef = useRef<ClientMessage[]>([]);
  const connectingRef = useRef(false);
  const mountedRef = useRef(true);

  const connectRef = useRef<() => void>(undefined);
  const cachedToken = useRef<string | null>(null);
  const pongTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const awaitingPong = useRef(false);
  const healthTimer = useRef<ReturnType<typeof setInterval>>(undefined);
  /** When the current socket was created, and when anything last arrived on it. */
  const createdAt = useRef(0);
  const lastReceivedAt = useRef(0);
  /** Wall-clock time the page was hidden, or 0 while it is visible. The
   *  monotonic clock can stand still while a phone is locked. */
  const hiddenAt = useRef(0);

  const scheduleReconnect = useCallback(() => {
    if (!mountedRef.current) return;
    clearTimeout(reconnectTimer.current);
    // Cap backoff at 5s when page is visible, 30s when hidden
    const maxDelay = document.visibilityState === "visible" ? 5000 : 30000;
    const delay = Math.min(reconnectDelay.current, maxDelay);
    console.log(`[ws] reconnect scheduled in ${delay}ms`);
    reconnectTimer.current = setTimeout(() => {
      reconnectDelay.current = Math.min(reconnectDelay.current * 2, 30000);
      connectRef.current?.();
    }, delay);
  }, []);

  const connect = useCallback(async () => {
    if (connectingRef.current || wsRef.current) {
      console.log(`[ws] connect skipped (connecting=${connectingRef.current}, hasWs=${!!wsRef.current})`);
      return;
    }
    connectingRef.current = true;
    const t0 = performance.now();
    console.log("[ws] connecting...");

    let token = cachedToken.current;
    if (!token) {
      try {
        const res = await fetch("/api/auth/ws-token");
        if (!res.ok) {
          console.warn(`[ws] ws-token fetch failed (${res.status})`);
          connectingRef.current = false;
          scheduleReconnect();
          return;
        }
        const data = await res.json();
        token = data.token;
        console.log(`[ws] token fetched in ${(performance.now() - t0).toFixed(0)}ms`);
      } catch (err) {
        console.warn("[ws] ws-token fetch error:", err);
        connectingRef.current = false;
        scheduleReconnect();
        return;
      }
    } else {
      console.log("[ws] using cached token");
    }

    if (wsRef.current || !mountedRef.current) {
      console.log(`[ws] connect aborted (hasWs=${!!wsRef.current}, mounted=${mountedRef.current})`);
      connectingRef.current = false;
      return;
    }

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${window.location.host}/ws?token=${token}`;

    const ws = new WebSocket(url);
    wsRef.current = ws;
    createdAt.current = performance.now();
    connectingRef.current = false;

    ws.onopen = () => {
      console.log(`[ws] connected in ${(performance.now() - t0).toFixed(0)}ms`);
      setConnected(true);
      cachedToken.current = token;
      reconnectDelay.current = 500;
      for (const queued of queueRef.current) {
        ws.send(JSON.stringify(queued));
      }
      queueRef.current = [];
    };

    // A large message arrives in parts (ws-frames). Each part counts as
    // something received, so a slow download is not taken for a dead socket.
    const frames = new FrameAssembler();
    ws.onmessage = (event) => {
      lastReceivedAt.current = performance.now();
      const text = frames.accept(event.data);
      if (text === null) return;
      const msg: ServerMessage = JSON.parse(text);
      if (msg.type === "pong") {
        clearTimeout(pongTimer.current);
        awaitingPong.current = false;
      }
      if (msg.type === "message:ack" && inflightRef.current.length > 0) {
        inflightRef.current = [];
      }
      for (const handler of handlersRef.current) {
        handler(msg);
      }
    };

    ws.onclose = (event) => {
      console.log(`[ws] closed (code=${event.code}), reconnecting immediately`);
      setConnected(false);
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      clearTimeout(pongTimer.current);
      awaitingPong.current = false;
      if (inflightRef.current.length > 0) {
        queueRef.current.push(...inflightRef.current);
        inflightRef.current = [];
      }
      // Auth failure: clear cached token so next attempt re-fetches
      if (event.code === 1008 || event.code === 4401) {
        cachedToken.current = null;
      }
      reconnectDelay.current = 500;
      connectRef.current?.();
    };

    ws.onerror = () => {
      ws.close();
    };
  }, [scheduleReconnect]);

  connectRef.current = connect;

  useEffect(() => {
    mountedRef.current = true;
    connect();
    return () => {
      mountedRef.current = false;
      clearTimeout(reconnectTimer.current);
      clearInterval(healthTimer.current);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
      connectingRef.current = false;
    };
  }, [connect]);

  const tearDownAndReconnect = useCallback(() => {
    const ws = wsRef.current;
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
      wsRef.current = null;
    }
    clearTimeout(pongTimer.current);
    awaitingPong.current = false;
    setConnected(false);
    reconnectDelay.current = 500;
    connectRef.current?.();
  }, []);

  // Periodic health check: while page is visible, verify connection every 3s.
  // Mobile browsers aggressively kill WebSockets even for visible pages.
  useEffect(() => {
    // Ping an open socket, give one still opening time to finish, and replace
    // one that is dead. See ws-health for the limits.
    const check = () => {
      const ws = wsRef.current;
      if (!ws) return;

      const health = socketHealth(ws.readyState, createdAt.current, performance.now());
      if (health === "opening") return;
      if (health === "dead") {
        console.log(`[ws] health: dead connection (readyState=${ws.readyState}), tearing down`);
        tearDownAndReconnect();
        return;
      }

      if (awaitingPong.current) return;
      awaitingPong.current = true;
      const sentAt = performance.now();
      try {
        ws.send(JSON.stringify({ type: "ping" }));
      } catch {
        awaitingPong.current = false;
        tearDownAndReconnect();
        return;
      }

      clearTimeout(pongTimer.current);
      pongTimer.current = setTimeout(() => {
        awaitingPong.current = false;
        if (aliveAtPongDeadline(sentAt, lastReceivedAt.current)) return;
        console.log("[ws] health: no pong and nothing received, tearing down");
        tearDownAndReconnect();
      }, PONG_TIMEOUT_MS);
    };

    const startHealthCheck = () => {
      clearInterval(healthTimer.current);
      if (document.visibilityState !== "visible") return;

      healthTimer.current = setInterval(() => {
        // No connection and not connecting - reconnect now
        if (!wsRef.current && !connectingRef.current) {
          console.log("[ws] health: no connection, forcing reconnect");
          clearTimeout(reconnectTimer.current);
          reconnectDelay.current = 500;
          connectRef.current?.();
          return;
        }
        check();
      }, 3000);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        console.log(`[ws] page visible (hasWs=${!!wsRef.current}, connecting=${connectingRef.current})`);
        startHealthCheck();
        const hiddenFor = hiddenAt.current ? Date.now() - hiddenAt.current : 0;
        hiddenAt.current = 0;

        // Immediate check on becoming visible
        if (!wsRef.current && !connectingRef.current) {
          console.log("[ws] no connection on visibility, reconnecting now");
          clearTimeout(reconnectTimer.current);
          reconnectDelay.current = 500;
          connectRef.current?.();
          return;
        }
        if (wsRef.current && replaceOnResume(hiddenFor, window.matchMedia("(pointer: coarse)").matches)) {
          console.log(`[ws] back after ${Math.round(hiddenFor / 1000)}s in the background, replacing the connection`);
          tearDownAndReconnect();
          return;
        }
        check();
      } else {
        hiddenAt.current = Date.now();
        clearInterval(healthTimer.current);
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    startHealthCheck();

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearInterval(healthTimer.current);
      clearTimeout(pongTimer.current);
    };
  }, [tearDownAndReconnect]);

  // Track unacknowledged message sends for retry on reconnect
  const inflightRef = useRef<ClientMessage[]>([]);

  const send = useCallback((msg: ClientMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      if (msg.type === "message:send") {
        inflightRef.current.push(msg);
      }
      wsRef.current.send(JSON.stringify(msg));
    } else {
      queueRef.current.push(msg);
    }
  }, []);

  const subscribe = useCallback((handler: MessageHandler) => {
    handlersRef.current.add(handler);
    return () => {
      handlersRef.current.delete(handler);
    };
  }, []);

  return <WebSocketContext.Provider value={{ connected, send, subscribe }}>{children}</WebSocketContext.Provider>;
}

export function useWebSocket(): WebSocketContextValue {
  const ctx = useContext(WebSocketContext);
  if (!ctx) throw new Error("useWebSocket must be used within WebSocketProvider");
  return ctx;
}
