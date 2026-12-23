// The websocket delivery of OSC 7501 program status. The sidebar needs a
// blocked dot for a session the user is not looking at, so the watch block
// must subscribe; a page that (re)connects must be told the state that was
// reported before it arrived; and an exit must clear the dot everywhere.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { ProgramStatusSnapshot } from "@/lib/program-status";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    const emitter = new EventEmitter();
    const stdin = new (require("node:stream").PassThrough)();
    return Object.assign(emitter, { pid: 99999, stdin, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  }),
}));

vi.mock("@/server/plans", () => ({ findLatestPlanFile: () => null, readPlanFile: () => null }));

import { createSession as createAuthSession, setupPassword } from "@/server/auth";
import { SessionManager } from "@/server/session-manager";
import { TerminalManager } from "@/server/terminal-manager";
import { createWebSocketHandler } from "@/server/ws-handler";

vi.setConfig({ testTimeout: 30_000 });

beforeAll(async () => {
  await setupPassword("test-password");
});

const BLOCKED: ProgramStatusSnapshot = {
  root: { id: null, state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch probe-marker.txt" },
  children: [],
};
const EMPTY: ProgramStatusSnapshot = { root: null, children: [] };

describe("program status over the websocket", () => {
  let server: Server;
  let manager: SessionManager;
  let port: number;
  let validToken: string;
  let sandbox: string;

  beforeEach(
    () =>
      new Promise<void>((resolve) => {
        sandbox = mkdtempSync(join(tmpdir(), "program-status-ws-"));
        manager = new SessionManager({ defaultRuntime: "stream" });
        server = createServer();
        createWebSocketHandler(server, manager, new TerminalManager());
        validToken = createAuthSession();
        server.listen(0, () => {
          const addr = server.address();
          port = typeof addr === "object" && addr ? addr.port : 0;
          resolve();
        });
      }),
  );

  afterEach(() => {
    server.close();
    rmSync(sandbox, { recursive: true, force: true });
  });

  function connectWs(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${port}/ws?token=${validToken}`);
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
  }

  function collect(ws: WebSocket): Record<string, unknown>[] {
    const messages: Record<string, unknown>[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    return messages;
  }

  /** The same path the PTY runtime's `__program_status::<json>` takes. */
  function report(sessionId: string, snapshot: ProgramStatusSnapshot): void {
    const session = (manager as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId);
    const apply = (manager as unknown as { applyProgramStatus(s: unknown, id: string, json: string): void }).applyProgramStatus;
    apply.call(manager, session, sessionId, JSON.stringify(snapshot));
  }

  /** A live PTY-shaped handle, without spawning the stream transport: its
   *  quick mock exit would legitimately clear the status mid-test. */
  function newSession(): { id: string } {
    const session = manager.createSession(sandbox);
    const stored = (manager as unknown as { sessions: Map<string, { harnessProcess: unknown }> }).sessions.get(session.id);
    if (stored) stored.harnessProcess = { isAlive: true };
    (manager as unknown as { ensureProcess: () => void }).ensureProcess = vi.fn();
    return session;
  }

  async function waitFor(messages: Record<string, unknown>[], type: string, count = 1): Promise<void> {
    await vi.waitFor(() => expect(messages.filter((m) => m.type === type).length).toBeGreaterThanOrEqual(count), {
      timeout: 15_000,
      interval: 20,
    });
  }

  it("pushes a live blocked snapshot to the open session page", async () => {
    const session = newSession();
    const ws = await connectWs();
    const messages = collect(ws);
    ws.send(JSON.stringify({ type: "session:connect", sessionId: session.id, cwd: sandbox }));
    await waitFor(messages, "history");

    report(session.id, BLOCKED);
    await vi.waitFor(
      () => {
        expect(
          messages.some((m) => m.type === "session:program_status" && (m.root as { state?: string } | null)?.state === "blocked"),
        ).toBe(true);
      },
      { timeout: 15_000, interval: 20 },
    );

    const frames = messages.filter((m) => m.type === "session:program_status");
    expect(frames).toContainEqual({ type: "session:program_status", sessionId: session.id, root: BLOCKED.root, children: [] });
    ws.close();
  });

  it("replays the snapshot to a page that connects after the report", async () => {
    const session = newSession();
    report(session.id, BLOCKED);

    const ws = await connectWs();
    const messages = collect(ws);
    ws.send(JSON.stringify({ type: "session:connect", sessionId: session.id, cwd: sandbox }));
    await waitFor(messages, "session:program_status");

    const frame = messages.find((m) => m.type === "session:program_status");
    expect(frame).toMatchObject({ sessionId: session.id, root: BLOCKED.root, children: [] });
    ws.close();
  });

  it("pushes to the sidebar watch block, and an empty snapshot clears it", async () => {
    const session = newSession();
    const ws = await connectWs();
    const messages = collect(ws);
    ws.send(JSON.stringify({ type: "session:subscribe", sessionIds: [session.id] }));
    // A ping is ordered behind the subscribe, so its pong proves the
    // subscription was registered before the report is applied.
    ws.send(JSON.stringify({ type: "ping" }));
    await waitFor(messages, "pong");

    report(session.id, BLOCKED);
    await waitFor(messages, "session:program_status");
    expect(messages.filter((m) => m.type === "session:program_status").at(-1)).toMatchObject({ root: BLOCKED.root });

    report(session.id, EMPTY);
    await vi.waitFor(
      () => {
        const frame = messages.filter((m) => m.type === "session:program_status").at(-1);
        expect(frame).toMatchObject({ sessionId: session.id, root: null, children: [] });
      },
      { timeout: 15_000, interval: 20 },
    );
    ws.close();
  });
});
