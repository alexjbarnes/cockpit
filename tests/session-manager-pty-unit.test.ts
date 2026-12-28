import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ParsedEvent } from "@/server/event-parser";

const ptyMocks = vi.hoisted(() => ({
  isAlive: false,
  start: vi.fn().mockResolvedValue(undefined),
  sendText: vi.fn().mockResolvedValue(undefined),
  sendUserText: vi.fn().mockResolvedValue(undefined),
  kill: vi.fn().mockResolvedValue(undefined),
  interrupt: vi.fn(),
  notifyPermissionDecision: vi.fn().mockReturnValue(true),
  canTakeMidTurn: false,
  holdsMidTurn: false,
  sendMidTurnText: vi.fn().mockResolvedValue(true),
  capturedOpts: null as null | {
    sessionId: string;
    cliSessionId: string;
    cwd: string;
    extraArgs: string[];
    onEvents: (events: ParsedEvent[]) => void;
    onError: (err: string) => void;
    onExit: (info: { exitCode: number; signal?: number }) => void;
  },
}));

const mockHookRouter = vi.hoisted(() => ({
  register: vi.fn().mockReturnValue("mock-token"),
  unregister: vi.fn(),
  getUrl: vi.fn().mockReturnValue("http://localhost:9999/hooks"),
}));

// Which permission modes exist is version-gated on `claude --help`, and CI has
// no CLI to ask. Pin it so these tests assert cockpit's logic.
vi.mock("@/server/claude-bin", () => ({
  getClaudeBin: vi.fn(() => "claude"),
  supportedPermissionModes: vi.fn(() => new Set(["acceptEdits", "auto", "bypassPermissions", "manual", "plan"])),
}));

vi.mock("@/server/pty-runtime", () => ({
  PtyRuntime: class {
    constructor(opts: Record<string, unknown>) {
      ptyMocks.capturedOpts = opts as typeof ptyMocks.capturedOpts;
    }
    get pid() {
      return 12345;
    }
    get isAlive() {
      return ptyMocks.isAlive;
    }
    start(text?: string) {
      ptyMocks.isAlive = true;
      return ptyMocks.start(text);
    }
    sendText(text: string) {
      return ptyMocks.sendText(text);
    }
    sendUserText(text: string) {
      return ptyMocks.sendUserText(text);
    }
    canTakeMidTurnMessage() {
      return ptyMocks.canTakeMidTurn;
    }
    get holdsMidTurnMessages() {
      return ptyMocks.holdsMidTurn;
    }
    sendMidTurnText(text: string) {
      return ptyMocks.sendMidTurnText(text);
    }
    sendSlash() {}
    sendKey() {}
    interrupt() {
      ptyMocks.interrupt();
    }
    resize() {}
    kill() {
      ptyMocks.isAlive = false;
      return ptyMocks.kill();
    }
    notifyPermissionDecision(id: string, decision: unknown) {
      return ptyMocks.notifyPermissionDecision(id, decision);
    }
  },
}));

// The adapter builds a real TranscriptWatcher. Capture its callback so a test
// can drive transcript updates, which is the only channel that tells
// session-manager a compaction the CLI declined has resolved.
const watcherMock = vi.hoisted(() => ({
  emit: null as null | ((messages: unknown[], lastUsage: { used: number } | null) => void),
}));

vi.mock("@/server/transcript-watcher", () => ({
  TranscriptWatcher: class {
    constructor(_id: string, _cwd: string, cb: (messages: unknown[], lastUsage: { used: number } | null) => void) {
      watcherMock.emit = cb;
    }
    start() {}
    stop() {}
  },
}));

vi.mock("@/server/singleton", () => ({
  getHookRouter: vi.fn(() => mockHookRouter),
  getTelemetry: vi.fn(() => null),
  setHookRouter: vi.fn(),
  getTerminalManager: vi.fn(() => null),
  setTerminalManager: vi.fn(),
  // Every session now asks for the cockpit MCP server on spawn (Phase 1 of
  // the issue-tracker spec), not just the assistant/job cases this file used
  // to only ever exercise. null exercises the same "MCP server unavailable"
  // path spawnProcess already had to handle gracefully; this file's tests
  // are about PTY runtime mechanics, not the token lifecycle, which has its
  // own coverage in session-manager-mcp-lifecycle.test.ts.
  getCockpitMcp: vi.fn(() => null),
}));

vi.mock("@/server/debug-logger", () => ({
  debugLog: vi.fn(),
  logRawLine: vi.fn(),
  logDiag: vi.fn(),
  logParsedEvent: vi.fn(),
  logStatus: vi.fn(),
  logServerMessage: vi.fn(),
  logClientMessage: vi.fn(),
  isDebugEnabled: vi.fn(() => false),
}));

vi.mock("@/server/transcript", () => ({
  invalidateGlobalPromptHistory: vi.fn(),
  loadGlobalPromptHistory: vi.fn().mockResolvedValue([]),
  loadTranscript: vi.fn().mockResolvedValue({ messages: [], byteOffset: 0, totalSize: 0, lastUsage: null }),
  loadMoreMessages: vi.fn().mockResolvedValue({ messages: [], newByteOffset: 0 }),
  transcriptExists: vi.fn().mockReturnValue(false),
  findSessionCwd: vi.fn().mockResolvedValue(null),
  loadLastAssistantMessage: vi.fn().mockResolvedValue(null),
  getTranscriptPath: vi.fn().mockReturnValue("/tmp/fake-transcript.jsonl"),
  loadPromptHistory: vi.fn().mockResolvedValue([]),
  sumTranscriptUsage: vi.fn().mockResolvedValue({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }),
}));

vi.mock("@/server/session-prefs", () => ({
  getSessionPrefs: vi.fn(() => undefined),
  setSessionPrefs: vi.fn(),
  deleteSessionPrefs: vi.fn(),
  findChainForCliSession: vi.fn(() => null),
}));

vi.mock("@/server/defaults", () => ({
  getDefaults: () => ({
    thinkingLevel: "high",
    permissionMode: "manual",
    sandbox: { enabled: false },
    diffStyle: "split",
    dismissKeyboardOnSend: true,
    thinkingExpanded: false,
    modelSlots: { main: "sonnet" },
  }),
}));

import { TURN_CONTINUES } from "@/server/event-parser";
import { StartCancelledError } from "@/server/harness/types";
import { UntrustedWorkspaceError } from "@/server/pty-session";
import { SessionManager } from "@/server/session-manager";

// Drives processEvents to set status=idle without clearing ptyRuntime (unlike onExit).
// Keeps session.ptyRuntime alive so tests can call methods on it after a "turn".
function emitMessageDone(): void {
  ptyMocks.capturedOpts!.onEvents([
    {
      type: "message_done",
      clearPending: true,
      message: {
        id: "test-msg",
        role: "assistant",
        content: "done",
        toolUses: [],
        blocks: [],
        timestamp: Date.now(),
      },
    } as ParsedEvent,
  ]);
}

describe("SessionManager PTY runtime (unit)", () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
    ptyMocks.isAlive = false;
    ptyMocks.capturedOpts = null;
    ptyMocks.start.mockClear().mockResolvedValue(undefined);
    ptyMocks.sendText.mockClear().mockResolvedValue(undefined);
    ptyMocks.sendUserText.mockClear().mockResolvedValue(undefined);
    ptyMocks.kill.mockClear().mockResolvedValue(undefined);
    ptyMocks.interrupt.mockClear();
    ptyMocks.notifyPermissionDecision.mockClear().mockReturnValue(true);
    ptyMocks.canTakeMidTurn = false;
    ptyMocks.holdsMidTurn = false;
    ptyMocks.sendMidTurnText.mockReset().mockResolvedValue(true);
    watcherMock.emit = null;
  });

  describe("createSession", () => {
    it("accepts explicit pty runtime", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      expect(session.runtime).toBe("pty");
    });

    it("defaults to pty runtime", () => {
      const session = manager.createSession("/tmp");
      expect(session.runtime).toBe("pty");
    });

    it("honours an injected default, which is how the stream-protocol suites pin their transport", () => {
      const streamFirst = new SessionManager({ defaultRuntime: "stream" });
      expect(streamFirst.createSession("/tmp").runtime).toBe("stream");
      // An explicit per-session choice still wins over the injected default.
      expect(streamFirst.createSession("/tmp", undefined, { runtime: "pty" }).runtime).toBe("pty");
    });
  });

  describe("sendMessage", () => {
    it("constructs PtyRuntime with correct identifiers on first send", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");

      expect(ptyMocks.capturedOpts).not.toBeNull();
      expect(ptyMocks.capturedOpts?.sessionId).toBe(session.id);
      expect(ptyMocks.capturedOpts?.cliSessionId).toBe(session.id);
      expect(ptyMocks.capturedOpts?.cwd).toBe("/tmp");
    });

    it("calls start() with the initial text", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      expect(ptyMocks.start).toHaveBeenCalledWith("hello");
    });

    it("sets session status to running", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const statuses: string[] = [];
      manager.onStatus(session.id, (s) => statuses.push(s));

      manager.sendMessage(session.id, "hello");
      expect(statuses).toContain("running");
    });

    it("sends text via ptyRuntime.sendUserText when alive and session is idle", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first");
      // Simulate the PTY turn completing: status → idle, ptyRuntime stays alive
      emitMessageDone();

      manager.sendMessage(session.id, "second");
      expect(ptyMocks.sendUserText).toHaveBeenCalledWith("second");
    });

    // /compact used to deadlock: it set session.compacting to raise the
    // progress indicator, then hit its own `if (session.compacting)` queue
    // guard and was queued behind itself. The queue only flushes when
    // compacting clears, which needs a PostCompact hook that can never arrive
    // because the CLI was never told to compact. Result: a spinner forever and
    // nothing sent.
    it("delivers /compact to the CLI instead of queueing it behind its own flag", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first");
      emitMessageDone();

      manager.sendMessage(session.id, "/compact");
      expect(ptyMocks.sendUserText).toHaveBeenCalledWith("/compact");
      expect(manager.getQueuedCount(session.id)).toBe(0);
    });

    it("still raises the compacting indicator for /compact", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const systems: string[] = [];
      manager.onSystem(session.id, (text) => systems.push(text));
      manager.sendMessage(session.id, "first");
      emitMessageDone();

      manager.sendMessage(session.id, "/compact");
      expect(systems).toContain("__compact::start");
      expect(manager.isCompacting(session.id)).toBe(true);
    });

    // The guard still has to do its original job: a normal message arriving
    // while a compaction is genuinely in flight must wait, not race a respawn.
    it("still queues an ordinary message sent while compacting", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first");
      emitMessageDone();
      manager.sendMessage(session.id, "/compact");
      // No compact-done event: the compaction is still in flight, which is
      // exactly the state the guard exists for.
      expect(manager.isCompacting(session.id)).toBe(true);

      manager.sendMessage(session.id, "after");
      expect(ptyMocks.sendUserText).not.toHaveBeenCalledWith("after");
      expect(manager.getQueuedCount(session.id)).toBeGreaterThan(0);
    });

    // A message queued behind a manual /compact used to be typed at the instant
    // PostCompact fired — into a REPL still rendering the compaction, which
    // swallowed it, while sendUserText's transcript-growth confirmation
    // false-positived on the compaction's own lines and never retried. The flush
    // is deferred to the next transcript update, once the compaction has landed.
    describe("a manual /compact with a message queued behind it", () => {
      function queueBehindCompact(sessionId: string): void {
        manager.sendMessage(sessionId, "first");
        emitMessageDone();
        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
          ],
          null,
        );
        manager.sendMessage(sessionId, "/compact");
        expect(manager.isCompacting(sessionId)).toBe(true);
        manager.sendMessage(sessionId, "after the compact");
        expect(manager.getQueuedCount(sessionId)).toBe(1);
      }

      it("does not flush at the PostCompact hook, but delivers on the next transcript update", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        queueBehindCompact(session.id);
        ptyMocks.sendUserText.mockClear();

        // PostCompact fires. The message must NOT be typed yet.
        ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_done::manual" } as ParsedEvent]);
        expect(manager.isCompacting(session.id)).toBe(false);
        expect(ptyMocks.sendUserText).not.toHaveBeenCalledWith("after the compact");
        expect(manager.getQueuedCount(session.id)).toBe(1);

        // The compaction lands in the transcript: now deliver it.
        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
            { id: "m3", role: "assistant", content: "Summary." },
          ],
          null,
        );
        expect(ptyMocks.sendUserText).toHaveBeenCalledWith("after the compact");
        expect(manager.getQueuedCount(session.id)).toBe(0);
      });

      it("delivers it all the same when no transcript update follows, and only once", () => {
        vi.useFakeTimers();
        try {
          const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
          queueBehindCompact(session.id);
          ptyMocks.sendUserText.mockClear();
          ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_done::manual" } as ParsedEvent]);

          vi.advanceTimersByTime(4000);
          expect(ptyMocks.sendUserText).not.toHaveBeenCalled();
          vi.advanceTimersByTime(2000);
          expect(ptyMocks.sendUserText.mock.calls).toEqual([["after the compact"]]);

          watcherMock.emit?.([{ id: "m3", role: "assistant", timestamp: Date.now() }], null);
          expect(ptyMocks.sendUserText).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it("does not let one compaction's wait run out on the next one's message", () => {
        vi.useFakeTimers();
        try {
          const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
          queueBehindCompact(session.id);
          const done = () =>
            ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_done::manual" } as ParsedEvent]);
          done();
          vi.advanceTimersByTime(1000);
          watcherMock.emit?.([{ id: "m3", role: "assistant", timestamp: Date.now() }], null);
          emitMessageDone();
          manager.sendMessage(session.id, "/compact");
          manager.sendMessage(session.id, "after the second");
          vi.advanceTimersByTime(3500);
          done();
          ptyMocks.sendUserText.mockClear();
          // 5 s after the first compaction, half a second after the second.
          vi.advanceTimersByTime(600);
          expect(ptyMocks.sendUserText).not.toHaveBeenCalled();
          vi.advanceTimersByTime(5000);
          expect(ptyMocks.sendUserText.mock.calls).toEqual([["after the second"]]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("does not deliver a deferred flush after the user interrupts", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        queueBehindCompact(session.id);
        ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_done::manual" } as ParsedEvent]);
        ptyMocks.sendUserText.mockClear();

        manager.interrupt(session.id); // user changes their mind mid-compaction
        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
            { id: "m3", role: "assistant" },
          ],
          null,
        );

        expect(ptyMocks.sendUserText).not.toHaveBeenCalledWith("after the compact");
      });
    });

    // The CLI can accept a /compact, fire PreCompact, then decline it outright
    // ("Not enough messages to compact.") with NO PostCompact and no Stop hook
    // — verified against CLI 2.1.233 in the integration spec of the same name.
    // The refusal reaches cockpit only as a transcript update, so that is the
    // one place the flag can be released. Without this the session compacts
    // forever and every later message queues behind it.
    describe("a compaction the CLI declines", () => {
      // Get to a live idle PTY with one exchange already on the transcript,
      // then ask for a compaction the CLI will refuse.
      function requestCompact(sessionId: string) {
        manager.sendMessage(sessionId, "first");
        emitMessageDone();
        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
          ],
          null,
        );
        manager.sendMessage(sessionId, "/compact");
        expect(manager.isCompacting(sessionId)).toBe(true);
      }

      it("releases the flag when the CLI answers instead of compacting", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        const systems: string[] = [];
        manager.onSystem(session.id, (text) => systems.push(text));
        requestCompact(session.id);

        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
            { id: "m3", role: "user", content: "/compact", timestamp: Date.now() },
            { id: "m4", role: "assistant", content: "Not enough messages to compact.", timestamp: Date.now() },
          ],
          null,
        );

        expect(manager.isCompacting(session.id)).toBe(false);
        expect(systems).toContain("__compact::done");
      });

      it("delivers the message that queued behind it", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        requestCompact(session.id);
        manager.sendMessage(session.id, "after");
        expect(manager.getQueuedCount(session.id)).toBe(1);

        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
            { id: "m3", role: "assistant", content: "Not enough messages to compact.", timestamp: Date.now() },
          ],
          null,
        );

        expect(ptyMocks.sendUserText).toHaveBeenCalledWith("after");
        expect(manager.getQueuedCount(session.id)).toBe(0);
      });

      it("leaves a compaction that is genuinely in flight alone", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        requestCompact(session.id);

        // The user's own "/compact" line reaching the transcript is not the CLI
        // answering, so it must not release the flag.
        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
            { id: "m3", role: "user", content: "/compact" },
          ],
          null,
        );

        expect(manager.isCompacting(session.id)).toBe(true);
      });

      it("still takes the compaction marker as the real thing", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        requestCompact(session.id);

        watcherMock.emit?.(
          [
            { id: "m1", role: "user" },
            { id: "m2", role: "assistant" },
            { id: "c1", role: "assistant", content: "__compacted__", timestamp: Date.now() },
          ],
          null,
        );

        expect(manager.isCompacting(session.id)).toBe(false);
        // The marker path estimates post-compact usage; the declined path must
        // not, because nothing was compacted.
        expect(manager.getContextUsage(session.id)?.used).toBeGreaterThan(0);
      });

      // The watcher sends the transcript's last lines, so an earlier
      // compaction's marker and replies are still in them.
      it("takes neither an earlier compaction's marker nor an earlier reply as this one's outcome", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        requestCompact(session.id);
        manager.sendMessage(session.id, "after");

        watcherMock.emit?.(
          [
            { id: "c0", role: "system", content: "__compacted__", timestamp: Date.now() - 60_000 },
            { id: "m1", role: "user", timestamp: Date.now() - 50_000 },
            { id: "m2", role: "assistant", timestamp: Date.now() - 40_000 },
          ],
          null,
        );

        expect(manager.isCompacting(session.id)).toBe(true);
        expect(ptyMocks.sendUserText).not.toHaveBeenCalledWith("after");
        expect(manager.getQueuedCount(session.id)).toBe(1);
      });
    });

    // Claude Code compacts by itself as the context fills. It can write the
    // summary in the background: PreCompact, minutes of the turn carrying on,
    // then PostCompact when the summary is swapped in. Nothing waits for it.
    describe("a compaction the CLI starts by itself", () => {
      const hook = (text: string) => ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text } as ParsedEvent]);
      /** What Claude says next, reaching cockpit through the transcript. */
      const claudeSays = (id: string, used = 920_000) =>
        watcherMock.emit?.(
          [
            { id: "m1", role: "user", timestamp: Date.now() - 60_000 },
            { id, role: "assistant", timestamp: Date.now() },
          ],
          { used },
        );

      function midTurn() {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        const systems: string[] = [];
        const statuses: string[] = [];
        manager.sendMessage(session.id, "a long piece of work");
        manager.onSystem(session.id, (t) => systems.push(t));
        manager.onStatus(session.id, (s) => statuses.push(s));
        ptyMocks.canTakeMidTurn = true;
        return { id: session.id, systems, statuses };
      }

      it("is shown until Claude carries on, which is not the CLI declining it", () => {
        const { id, systems, statuses } = midTurn();
        hook("__compact::hook_start::auto");
        expect(manager.isCompacting(id)).toBe(true);
        expect(systems).toEqual(["__compact::start"]);

        // An update that brings nothing newer than the start says nothing.
        watcherMock.emit?.([{ id: "m2", role: "assistant", timestamp: Date.now() - 5000 }], { used: 910_000 });
        expect(manager.isCompacting(id)).toBe(true);

        claudeSays("m3");
        expect(manager.isCompacting(id)).toBe(false);
        expect(systems).toEqual(["__compact::start", "__compact::background"]);
        expect(statuses).not.toContain("idle");
      });

      it("holds no message back, and has nothing typed into the turn but the message", async () => {
        const { id, systems } = midTurn();
        hook("__compact::hook_start::auto");
        manager.sendMessage(id, "What is that key?");
        expect(ptyMocks.sendMidTurnText).toHaveBeenCalledWith("What is that key?");
        expect(manager.getQueuedCount(id)).toBe(0);

        // However full the context, and however long the turn goes on.
        for (const m of ["m3", "m4", "m5", "m6"]) claudeSays(m, 960_000);
        await Promise.resolve();
        expect(ptyMocks.sendMidTurnText).toHaveBeenCalledTimes(1);
        expect(ptyMocks.sendUserText).not.toHaveBeenCalled();
        expect(ptyMocks.sendText).not.toHaveBeenCalled();
        expect(systems).not.toContain("__compact::done");
      });

      it("takes effect at its PostCompact, however long after, with the turn still going", () => {
        const { id, systems, statuses } = midTurn();
        hook("__compact::hook_start::auto");
        claudeSays("m3");
        expect(manager.getContextUsage(id)?.used).toBe(920_000);

        hook("__compact::hook_done::auto");
        expect(systems.at(-1)).toBe("__compact::done");
        expect(manager.getContextUsage(id)!.used).toBeLessThan(920_000);
        expect(statuses).not.toContain("idle");
      });

      it("stops being shown when the turn ends first, with nothing compacted yet", () => {
        const { id, systems } = midTurn();
        watcherMock.emit?.([{ id: "m2", role: "assistant", timestamp: Date.now() - 5000 }], { used: 930_000 });
        hook("__compact::hook_start::auto");
        emitMessageDone();
        expect(manager.isCompacting(id)).toBe(false);
        expect(systems).toEqual(["__compact::start", "__compact::background"]);
        expect(manager.getContextUsage(id)?.used).toBe(930_000);

        // And the next message goes at once.
        ptyMocks.canTakeMidTurn = false;
        manager.sendMessage(id, "next");
        expect(ptyMocks.sendUserText).toHaveBeenCalledWith("next");
      });

      it("is not shown for a session that is idle, and holds nothing up there", () => {
        const { id, systems } = midTurn();
        emitMessageDone();
        ptyMocks.canTakeMidTurn = false;
        hook("__compact::hook_start::auto");
        expect(manager.isCompacting(id)).toBe(false);
        expect(systems).toEqual([]);
        manager.sendMessage(id, "back again");
        expect(ptyMocks.sendUserText).toHaveBeenCalledWith("back again");
      });

      it("goes with the turn when it is stopped, or the CLI dies", () => {
        const stopped = midTurn();
        hook("__compact::hook_start::auto");
        manager.interrupt(stopped.id);
        expect(manager.isCompacting(stopped.id)).toBe(false);
        expect(stopped.systems).toContain("__compact::cancelled");

        const died = midTurn();
        hook("__compact::hook_start::auto");
        ptyMocks.capturedOpts!.onExit({ exitCode: 1 });
        expect(manager.isCompacting(died.id)).toBe(false);
        expect(died.systems).toContain("__compact::cancelled");
        expect(died.systems).not.toContain("__compact::done");
      });

      it("gives way to a /compact, whose end is the one that counts", () => {
        const { id } = midTurn();
        hook("__compact::hook_start::auto");
        // Typed in the Claude TUI tab, say.
        hook("__compact::hook_start::manual");
        manager.sendMessage(id, "after it");
        expect(ptyMocks.sendMidTurnText).not.toHaveBeenCalled();
        hook("__compact::hook_done::auto");
        expect(manager.isCompacting(id)).toBe(true);
        hook("__compact::hook_done::manual");
        expect(manager.isCompacting(id)).toBe(false);
      });
    });

    describe("a /compact asked for while Claude is working", () => {
      it("waits for the turn to end, with what was sent after it behind it", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        const systems: string[] = [];
        const statuses: string[] = [];
        manager.sendMessage(session.id, "a long piece of work");
        manager.onSystem(session.id, (t) => systems.push(t));
        manager.onStatus(session.id, (s) => statuses.push(s));
        ptyMocks.canTakeMidTurn = true;

        manager.sendMessage(session.id, "/compact");
        manager.sendMessage(session.id, "then do this");
        expect(manager.getQueuedCount(session.id)).toBe(2);
        // Nothing is being compacted yet, and the turn's next words are not
        // the CLI declining to.
        expect(manager.isCompacting(session.id)).toBe(false);
        watcherMock.emit?.([{ id: "m2", role: "assistant", timestamp: Date.now() }], { used: 100_000 });
        expect(manager.getQueuedCount(session.id)).toBe(2);
        expect(statuses).not.toContain("idle");
        expect(systems).toEqual([]);
        expect(ptyMocks.sendUserText).not.toHaveBeenCalled();
        expect(ptyMocks.sendMidTurnText).not.toHaveBeenCalled();

        ptyMocks.canTakeMidTurn = false;
        emitMessageDone();
        expect(ptyMocks.sendUserText.mock.calls).toEqual([["/compact"]]);
        expect(manager.isCompacting(session.id)).toBe(true);
        expect(systems).toEqual(["__compact::start"]);

        ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_done::manual" } as ParsedEvent]);
        watcherMock.emit?.([{ id: "c1", role: "system", content: "__compacted__", timestamp: Date.now() }], null);
        expect(ptyMocks.sendUserText.mock.calls).toEqual([["/compact"], ["then do this"]]);
        expect(manager.getQueuedCount(session.id)).toBe(0);
      });
    });

    // Compacting before the limit is Claude Code's to do. Cockpit used to type
    // a /compact of its own ahead of any message sent past 85%.
    it("sends a message as it is, however full the context", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first");
      emitMessageDone();
      watcherMock.emit?.([{ id: "m2", role: "assistant", timestamp: Date.now() - 1000 }], { used: 199_000 });
      manager.sendMessage(session.id, "one more thing");
      expect(ptyMocks.sendUserText.mock.calls).toEqual([["one more thing"]]);
      expect(ptyMocks.sendText).not.toHaveBeenCalled();
      expect(manager.getQueuedCount(session.id)).toBe(0);
      expect(manager.isCompacting(session.id)).toBe(false);
    });

    describe("a compaction cancelled with Esc", () => {
      function compactWithQueued(sessionId: string) {
        manager.sendMessage(sessionId, "first");
        emitMessageDone();
        manager.sendMessage(sessionId, "/compact");
        ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_start" } as ParsedEvent]);
        manager.sendMessage(sessionId, "queued during compaction");
        expect(manager.getQueuedCount(sessionId)).toBe(1);
      }

      // The CLI answers Esc with nothing but its screen: no PostCompact, no
      // Stop, no transcript line the parse keeps.
      it("drops the flag and says so, so a resumed queue sends", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        const systems: string[] = [];
        manager.onSystem(session.id, (t) => systems.push(t));
        compactWithQueued(session.id);

        manager.interrupt(session.id);

        expect(manager.isCompacting(session.id)).toBe(false);
        expect(systems).toContain("__compact::cancelled");
        expect(systems).not.toContain("__compact::done");
        manager.resumeQueue(session.id);
        expect(ptyMocks.sendUserText).toHaveBeenCalledWith("queued during compaction");
        expect(manager.getQueuedCount(session.id)).toBe(0);
      });

      it("ignores a PostCompact that arrives after the Esc", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        compactWithQueued(session.id);
        manager.interrupt(session.id);
        const before = manager.getContextUsage(session.id);

        ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_done::manual" } as ParsedEvent]);

        expect(manager.isCompacting(session.id)).toBe(false);
        expect(manager.getContextUsage(session.id)).toEqual(before);
        manager.sendMessage(session.id, "next");
        expect(ptyMocks.sendUserText).toHaveBeenCalledWith("next");
      });

      it("drops the flag when the CLI is stopped mid-compaction", () => {
        const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
        const systems: string[] = [];
        manager.onSystem(session.id, (t) => systems.push(t));
        compactWithQueued(session.id);

        expect(manager.restartSession(session.id)).toBe(false); // running: refused
        manager.setPlanMode(session.id); // kills the CLI

        expect(manager.isCompacting(session.id)).toBe(false);
        expect(systems).toContain("__compact::cancelled");
      });
    });

    // PostCompact fires just before the CLI writes the boundary. An update in
    // that gap carries the pre-compaction reading.
    it("keeps the post-compact estimate once the boundary lands with no reading after it", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first");
      emitMessageDone();
      manager.sendMessage(session.id, "/compact");
      ptyMocks.capturedOpts!.onEvents([{ type: "system_message", text: "__compact::hook_done::manual" } as ParsedEvent]);
      const estimate = manager.getContextUsage(session.id)!.used;

      watcherMock.emit?.([{ id: "m2", role: "assistant", timestamp: Date.now() - 1000 }], { used: 150_000 });
      expect(manager.getContextUsage(session.id)!.used).toBe(150_000);

      watcherMock.emit?.(
        [
          { id: "m2", role: "assistant", timestamp: Date.now() - 1000 },
          { id: "c1", role: "system", content: "__compacted__", timestamp: Date.now() },
        ],
        null,
      );
      expect(manager.getContextUsage(session.id)!.used).toBe(estimate);
    });

    it("includes --permission-mode plan when plan mode active", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.setPlanMode(session.id);
      manager.sendMessage(session.id, "hello");

      expect(ptyMocks.capturedOpts?.extraArgs).toContain("--permission-mode");
      expect(ptyMocks.capturedOpts?.extraArgs).toContain("plan");
    });

    // Bypass is cockpit answering every prompt; the CLI itself stays in manual.
    it("spawns the CLI in manual when bypass is active, never native bypass", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      // Set bypass before any spawn so the next spawn picks it up
      manager.setBypassAllPermissions(session.id);
      manager.sendMessage(session.id, "hello");

      const args = ptyMocks.capturedOpts?.extraArgs as string[];
      expect(args).not.toContain("bypassPermissions");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("manual");
    });
  });

  describe("PTY lifecycle callbacks", () => {
    it("onExit sets session status to idle", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");

      const statuses: string[] = [];
      manager.onStatus(session.id, (s) => statuses.push(s));

      ptyMocks.capturedOpts!.onExit({ exitCode: 0 });
      expect(statuses).toContain("idle");
      expect(manager.listKnownSessions().find((s) => s.id === session.id)?.status).toBe("idle");
    });

    // A process that is gone reports nothing: the page shows the requested
    // mode until the next process reports.
    it("onExit forgets the mode the CLI reported, and tells the page", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      const s = (manager as any).sessions.get(session.id)!;
      s.cliPermissionMode = "auto";
      const emitted: string[] = [];
      manager.onSystem(session.id, (m) => emitted.push(m));

      ptyMocks.capturedOpts!.onExit({ exitCode: 0 });

      expect(manager.getCliPermissionMode(session.id)).toBeUndefined();
      expect(emitted).toContain("__cli_perm_mode::");
    });

    it("onExit flushes a queued message by spawning again", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "queued"); // queued while running
      ptyMocks.start.mockClear();
      ptyMocks.capturedOpts!.onExit({ exitCode: 0 });
      expect(ptyMocks.start).toHaveBeenCalledTimes(1);
    });

    it("onEvents drives stream processing without throwing", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");

      expect(() => {
        ptyMocks.capturedOpts!.onEvents([{ type: "text_delta", text: "world" }]);
      }).not.toThrow();
    });

    it("start failure resets status to idle", async () => {
      ptyMocks.start.mockImplementationOnce(async () => {
        throw new Error("PTY launch failed");
      });

      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const errors: string[] = [];
      const statuses: string[] = [];
      manager.onError(session.id, (e) => errors.push(e));
      manager.onStatus(session.id, (s) => statuses.push(s));

      manager.sendMessage(session.id, "hello");
      await new Promise((r) => setTimeout(r, 0));

      expect(statuses).toContain("idle");
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe("a message sent while Claude is working", () => {
    function runningSession() {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first");
      return session;
    }

    function recordQueued(sessionId: string) {
      const queued: Array<{ count: number; sentText?: string; midTurn?: boolean }> = [];
      manager.onQueued(sessionId, (count, sentText, midTurn) => queued.push({ count, sentText, midTurn }));
      return queued;
    }

    it("goes to the CLI's own queue when the CLI can take it", async () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = true;
      const queued = recordQueued(session.id);

      expect(manager.sendMessage(session.id, "also this")).toBe(true);

      expect(ptyMocks.sendMidTurnText).toHaveBeenCalledWith("also this");
      expect(manager.getQueuedCount(session.id)).toBe(0);
      await vi.waitFor(() => expect(queued).toEqual([{ count: 0, sentText: "also this", midTurn: true }]));
      expect(ptyMocks.sendUserText).not.toHaveBeenCalled();
    });

    it("waits in cockpit's queue when the CLI cannot take it", () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = false;

      manager.sendMessage(session.id, "later");

      expect(ptyMocks.sendMidTurnText).not.toHaveBeenCalled();
      expect(manager.getQueuedCount(session.id)).toBe(1);
    });

    it("waits for the turn's end when it is a command, a card is open, or others are already waiting", () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = true;

      manager.sendMessage(session.id, "/init");
      expect(manager.getQueuedCount(session.id)).toBe(1);
      // Behind the command, so it keeps its place.
      manager.sendMessage(session.id, "after the command");
      expect(manager.getQueuedCount(session.id)).toBe(2);

      const other = runningSession();
      manager.addPendingRequest(other.id, { type: "permission", requestId: "r1", toolName: "Write", toolInput: "{}" });
      manager.sendMessage(other.id, "while the card is up");
      expect(manager.getQueuedCount(other.id)).toBe(1);

      expect(ptyMocks.sendMidTurnText).not.toHaveBeenCalled();
    });

    it("waits in cockpit's queue when it did not go in and the turn is still going", async () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = true;
      ptyMocks.sendMidTurnText.mockResolvedValue(false);

      manager.sendMessage(session.id, "also this");

      await vi.waitFor(() => expect(manager.getQueuedCount(session.id)).toBe(1));
      expect(ptyMocks.sendUserText).not.toHaveBeenCalled();
    });

    it("is sent the ordinary way when it did not go in and the turn has ended", async () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = true;
      let settle: (ok: boolean) => void = () => {};
      ptyMocks.sendMidTurnText.mockReturnValue(new Promise<boolean>((resolve) => (settle = resolve)));

      const queued = recordQueued(session.id);
      manager.sendMessage(session.id, "also this");
      emitMessageDone();
      settle(false);

      await vi.waitFor(() => expect(ptyMocks.sendUserText).toHaveBeenCalledWith("also this"));
      expect(manager.getQueuedCount(session.id)).toBe(0);
      expect(queued).toContainEqual({ count: 0, sentText: "also this", midTurn: undefined });
    });

    it("keeps the session running through a Stop the CLI goes straight on from", () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = false;
      manager.sendMessage(session.id, "held here");
      const statuses: string[] = [];
      manager.onStatus(session.id, (s) => statuses.push(s));

      ptyMocks.capturedOpts!.onEvents([
        {
          type: "message_done",
          clearPending: true,
          message: { id: "m1", role: "assistant", content: "first answer", toolUses: [], blocks: [], timestamp: Date.now() },
        } as ParsedEvent,
        { type: "system_message", text: TURN_CONTINUES },
      ]);

      expect(statuses).not.toContain("idle");
      // Its queue waits for the end of the turn the CLI goes on to.
      expect(manager.getQueuedCount(session.id)).toBe(1);
      expect(ptyMocks.sendUserText).not.toHaveBeenCalled();

      emitMessageDone();
      expect(statuses).toContain("idle");
      expect(ptyMocks.sendUserText).toHaveBeenCalledWith("held here");
    });

    it("waits for the turn's end when sent for after the turn, though the CLI could take it now", () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = true;

      expect(manager.sendMessage(session.id, "next", undefined, undefined, { afterTurn: true })).toBe(true);

      expect(ptyMocks.sendMidTurnText).not.toHaveBeenCalled();
      expect(manager.getQueuedCount(session.id)).toBe(1);
      expect(ptyMocks.sendUserText).not.toHaveBeenCalled();

      emitMessageDone();
      expect(ptyMocks.sendUserText).toHaveBeenCalledWith("next");
      expect(manager.getQueuedCount(session.id)).toBe(0);
    });

    it("does not hold a mid-turn message back behind one waiting for the turn's end", async () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = true;
      const queued = recordQueued(session.id);

      manager.sendMessage(session.id, "after", undefined, undefined, { afterTurn: true });
      manager.sendMessage(session.id, "now");

      expect(ptyMocks.sendMidTurnText).toHaveBeenCalledWith("now");
      expect(manager.getQueuedMessages(session.id).map((m) => m.text)).toEqual(["after"]);
      await vi.waitFor(() => expect(queued).toContainEqual({ count: 1, sentText: "now", midTurn: true }));
    });

    it("still keeps a message that could not go mid-turn behind earlier ones", () => {
      const session = runningSession();
      ptyMocks.canTakeMidTurn = false;
      manager.sendMessage(session.id, "fell back");
      ptyMocks.canTakeMidTurn = true;

      manager.sendMessage(session.id, "after", undefined, undefined, { afterTurn: true });
      manager.sendMessage(session.id, "now");

      expect(ptyMocks.sendMidTurnText).not.toHaveBeenCalled();
      expect(manager.getQueuedMessages(session.id).map((m) => m.text)).toEqual(["fell back", "after", "now"]);
    });

    it("is sent at once when sent for after the turn and the turn has already ended", () => {
      const session = runningSession();
      emitMessageDone();

      manager.sendMessage(session.id, "next", undefined, undefined, { afterTurn: true });

      expect(ptyMocks.sendUserText).toHaveBeenCalledWith("next");
      expect(manager.getQueuedCount(session.id)).toBe(0);
    });

    it("stays running after Esc while the CLI takes a queued message up", () => {
      const session = runningSession();
      ptyMocks.holdsMidTurn = true;
      const statuses: string[] = [];
      manager.onStatus(session.id, (s) => statuses.push(s));

      manager.interrupt(session.id);

      expect(ptyMocks.interrupt).toHaveBeenCalled();
      expect(statuses).not.toContain("idle");
    });
  });

  describe("interrupt", () => {
    it("calls ptyRuntime.interrupt when alive", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      manager.interrupt(session.id);
      expect(ptyMocks.interrupt).toHaveBeenCalled();
    });

    it("is a no-op when pty is not alive", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.interrupt(session.id);
      expect(ptyMocks.interrupt).not.toHaveBeenCalled();
    });

    it("clears stream state so interrupted turn does not contaminate next turn", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first message");

      const events: ParsedEvent[] = [];
      manager.subscribe(session.id, (e) => events.push(e));

      ptyMocks.capturedOpts!.onEvents([{ type: "tool_use_start", toolName: "Read", toolId: "tu-1", toolInput: '{"file_path":"/tmp/x"}' }]);

      manager.interrupt(session.id);

      manager.sendMessage(session.id, "second message");

      ptyMocks.capturedOpts!.onEvents([
        {
          type: "message_done",
          message: {
            id: "msg-2",
            role: "assistant",
            content: "response to second",
            toolUses: [],
            blocks: [],
            timestamp: Date.now(),
          },
        } as ParsedEvent,
      ]);

      const messageDone = events.find((e) => e.type === "message_done" && e.message?.content === "response to second");
      expect(messageDone).toBeDefined();
      expect(messageDone!.message!.toolUses).toHaveLength(0);
    });

    it("does not merge late Stop hook from interrupted turn into next turn", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "first message");

      ptyMocks.capturedOpts!.onEvents([{ type: "tool_use_start", toolName: "Bash", toolId: "tu-old", toolInput: '{"command":"ls"}' }]);

      manager.interrupt(session.id);
      manager.sendMessage(session.id, "second message");

      const events: ParsedEvent[] = [];
      manager.subscribe(session.id, (e) => events.push(e));

      ptyMocks.capturedOpts!.onEvents([
        {
          type: "message_done",
          message: {
            id: "late-stop",
            role: "assistant",
            content: "interrupted partial",
            toolUses: [],
            blocks: [],
            timestamp: Date.now(),
          },
        } as ParsedEvent,
      ]);

      ptyMocks.capturedOpts!.onEvents([
        {
          type: "message_done",
          message: {
            id: "msg-2",
            role: "assistant",
            content: "clean response",
            toolUses: [],
            blocks: [],
            timestamp: Date.now(),
          },
        } as ParsedEvent,
      ]);

      const doneEvents = events.filter((e) => e.type === "message_done" && e.message);
      const lastDone = doneEvents[doneEvents.length - 1];
      expect(lastDone.message!.content).not.toContain("interrupted partial");
    });
  });

  describe("respondToPermission", () => {
    it("calls notifyPermissionDecision with allow + updatedInput", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");

      const toolInput = { command: "ls" };
      const result = manager.respondToPermission(session.id, "req-1", true, toolInput);

      expect(result).toBe(true);
      expect(ptyMocks.notifyPermissionDecision).toHaveBeenCalledWith("req-1", {
        behavior: "allow",
        updatedInput: toolInput,
      });
    });

    it("calls notifyPermissionDecision with deny when disallowed", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");

      const result = manager.respondToPermission(session.id, "req-1", false, undefined, undefined, "no thanks");

      expect(result).toBe(true);
      expect(ptyMocks.notifyPermissionDecision).toHaveBeenCalledWith("req-1", {
        behavior: "deny",
        message: "no thanks",
      });
    });

    it("omits updatedInput on allow when toolInput is undefined", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");

      manager.respondToPermission(session.id, "req-1", true, undefined);

      expect(ptyMocks.notifyPermissionDecision).toHaveBeenCalledWith("req-1", { behavior: "allow" });
    });

    it("returns false when pty is not alive", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const result = manager.respondToPermission(session.id, "req-1", true, undefined);
      expect(result).toBe(false);
    });
  });

  describe("setPlanMode", () => {
    it("kills alive PTY runtime", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      manager.setPlanMode(session.id);
      expect(ptyMocks.kill).toHaveBeenCalled();
    });

    it("sets status to idle after killing PTY", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");

      const statuses: string[] = [];
      manager.onStatus(session.id, (s) => statuses.push(s));

      manager.setPlanMode(session.id);
      expect(statuses).toContain("idle");
    });

    it("does not call kill when pty is not alive", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.setPlanMode(session.id);
      expect(ptyMocks.kill).not.toHaveBeenCalled();
    });
  });

  describe("clearPlanMode", () => {
    it("kills alive PTY runtime", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.setPlanMode(session.id);
      manager.sendMessage(session.id, "hello");
      manager.clearPlanMode(session.id);
      expect(ptyMocks.kill).toHaveBeenCalled();
    });
  });

  describe("scheduleRespawnForPermissions", () => {
    // Bypass is cockpit answering prompts while the CLI stays in manual, so
    // toggling it has nothing to restart. A change the CLI must be spawned
    // for (auto) still kills the idle process so the next send respawns it.
    it("kills the idle PTY for a CLI mode change, but not for bypass", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      // Drive status to idle via message_done while keeping ptyRuntime alive
      emitMessageDone();
      ptyMocks.kill.mockClear();

      manager.setBypassAllPermissions(session.id);
      expect(ptyMocks.kill).not.toHaveBeenCalled();

      manager.setPermissionMode(session.id, "auto");
      expect(ptyMocks.kill).toHaveBeenCalled();
    });

    // The exit handler skips a process cockpit killed, so the kill itself must
    // drop the mode that process reported. The page hears it before the new
    // mode, so the switch never reads as the CLI refusing it.
    it("forgets the reported mode when it kills the idle PTY, before echoing the new mode", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      emitMessageDone();
      const s = (manager as any).sessions.get(session.id)!;
      s.cliPermissionMode = "manual";
      const emitted: string[] = [];
      manager.onSystem(session.id, (m) => emitted.push(m));

      manager.setPermissionMode(session.id, "auto");

      expect(manager.getCliPermissionMode(session.id)).toBeUndefined();
      expect(emitted.indexOf("__cli_perm_mode::")).toBeGreaterThanOrEqual(0);
      expect(emitted.indexOf("__cli_perm_mode::")).toBeLessThan(emitted.indexOf("__perm_mode::auto"));
    });

    // Mid-turn the respawn waits for message_done, and until then the CLI
    // really is still in its old mode.
    it("keeps the reported mode through a deferred respawn until the turn ends", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      const s = (manager as any).sessions.get(session.id)!;
      s.cliPermissionMode = "manual";

      manager.setPermissionMode(session.id, "auto");
      expect(manager.getCliPermissionMode(session.id)).toBe("manual");

      emitMessageDone();
      expect(manager.getCliPermissionMode(session.id)).toBeUndefined();
    });

    it("says nothing on a kill when no mode was reported", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      emitMessageDone();
      const emitted: string[] = [];
      manager.onSystem(session.id, (m) => emitted.push(m));

      manager.setPermissionMode(session.id, "auto");

      expect(emitted).not.toContain("__cli_perm_mode::");
    });
  });

  describe("ensureProcess", () => {
    it("does not spawn when PTY is already alive", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello"); // spawns
      ptyMocks.start.mockClear();

      manager.ensureProcess(session.id);
      expect(ptyMocks.start).not.toHaveBeenCalled();
    });
  });

  // A session has one process. Each of these used to leave a second one
  // running, or let the first one's end be taken for the second's.
  describe("a start that fails or is stopped", () => {
    /** Starts settle when the test says, and count as alive only then. */
    function holdStarts() {
      const settle: { resolve: () => void; reject: (err: Error) => void }[] = [];
      ptyMocks.start.mockImplementation(() => {
        ptyMocks.isAlive = false;
        return new Promise<void>((resolve, reject) => {
          settle.push({ resolve, reject });
        });
      });
      return settle;
    }

    function watch(id: string) {
      const seen: string[] = [];
      manager.onSystem(id, (m) => seen.push(m));
      manager.onError(id, (e) => seen.push(`error: ${e}`));
      manager.onStatus(id, (s) => seen.push(`status: ${s}`));
      return seen;
    }

    beforeEach(() => {
      ptyMocks.isAlive = false;
      ptyMocks.kill.mockClear();
      ptyMocks.start.mockClear();
    });
    afterEach(() => {
      ptyMocks.start.mockReset().mockResolvedValue(undefined);
    });

    it("stops the CLI waiting at the trust question, and asks about the directory", async () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const seen = watch(session.id);
      ptyMocks.start.mockRejectedValueOnce(new UntrustedWorkspaceError("/tmp"));
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(seen).toContain("__untrusted_dir::/tmp"));
      expect(ptyMocks.kill).toHaveBeenCalledTimes(1);
      expect(seen.filter((m) => m.startsWith("error:"))).toEqual([]);
    });

    it("stops the one on its way up when a message starts another", () => {
      const starts = holdStarts();
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.ensureProcess(session.id);
      expect(ptyMocks.kill).not.toHaveBeenCalled();
      manager.sendMessage(session.id, "hello");
      expect(starts).toHaveLength(2);
      expect(ptyMocks.kill).toHaveBeenCalledTimes(1);
    });

    it("says nothing about one that was replaced, and leaves the new one's state alone", async () => {
      const starts = holdStarts();
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.ensureProcess(session.id);
      manager.restartSession(session.id);
      manager.sendMessage(session.id, "hello");
      expect(starts).toHaveLength(3);

      const seen = watch(session.id);
      starts[0].reject(new StartCancelledError());
      starts[1].reject(new StartCancelledError());
      await new Promise((r) => setTimeout(r, 0));
      expect(seen).toEqual([]);
      expect(manager.listKnownSessions().find((s) => s.id === session.id)?.status).toBe("running");
      // Still known to be starting, so a page connecting now adds no fourth.
      manager.ensureProcess(session.id);
      expect(starts).toHaveLength(3);
    });

    it("says so when it was carrying a message and nothing took its place", async () => {
      const starts = holdStarts();
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      manager.setThinkingLevel(session.id, "low");
      const seen = watch(session.id);
      starts[0].reject(new StartCancelledError());
      await vi.waitFor(() => expect(seen).toEqual(["The session was stopped before your message reached Claude. Send it again."]));
    });

    it("reports one that failed by itself, and stops what is left of it", async () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const seen = watch(session.id);
      ptyMocks.start.mockRejectedValueOnce(new Error("Timed out waiting for claude REPL"));
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(seen).toEqual(["error: Timed out waiting for claude REPL", "status: idle"]));
      expect(ptyMocks.kill).toHaveBeenCalledTimes(1);
    });
  });

  describe("setRuntime", () => {
    it("kills PTY runtime when switching to stream", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      manager.setRuntime(session.id, "stream");
      expect(ptyMocks.kill).toHaveBeenCalled();
    });

    it("updates session info runtime to stream", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.setRuntime(session.id, "stream");
      const info = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(info?.runtime).toBe("stream");
    });
  });

  describe("PTY-handled slash commands", () => {
    // /cost reads the transcript now. It used to read an in-memory counter fed
    // by onRawLine, which the PTY adapter never calls — so on the default
    // runtime it reported four zeros for every session, however much the
    // session had actually spent.
    it("/cost reports the transcript's totals, including the cache hit rate", async () => {
      const { sumTranscriptUsage } = await import("@/server/transcript");
      vi.mocked(sumTranscriptUsage).mockResolvedValue({ input: 250, output: 400, cacheRead: 750, cacheCreate: 0 });
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));

      expect(manager.sendMessage(session.id, "/cost")).toBe(true);
      await vi.waitFor(() => expect(msgs.some((m) => m.includes("Input tokens"))).toBe(true));

      const report = msgs.find((m) => m.includes("Input tokens")) ?? "";
      expect(report).toContain("Cache read tokens:  750");
      expect(report, "750 of 1,000 prompt tokens came from cache").toContain("Cache hit rate:     75%");
    });

    it("/cost says so rather than throwing when the transcript cannot be read", async () => {
      const { sumTranscriptUsage } = await import("@/server/transcript");
      vi.mocked(sumTranscriptUsage).mockRejectedValue(new Error("EACCES"));
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));

      expect(manager.sendMessage(session.id, "/cost")).toBe(true);
      await vi.waitFor(() => expect(msgs.some((m) => m.includes("Could not read"))).toBe(true));
    });

    it("/context emits context usage without throwing", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const msgs: string[] = [];
      manager.sendMessage(session.id, "hello"); // start a turn: /context shows the local readout while running, forwards otherwise
      manager.onSystem(session.id, (m) => msgs.push(m));
      expect(manager.sendMessage(session.id, "/context")).toBe(true);
      expect(msgs.some((m) => m.includes("Context"))).toBe(true);
    });

    it("/status emits session info without throwing", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      expect(manager.sendMessage(session.id, "/status")).toBe(true);
      expect(msgs.some((m) => m.includes("Model"))).toBe(true);
    });

    it("/status shows plan mode suffix when plan mode is active", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      manager.setPlanMode(session.id);
      expect(manager.sendMessage(session.id, "/status")).toBe(true);
      expect(msgs.some((m) => m.includes("[plan]"))).toBe(true);
    });

    it("intercepts dialog commands with warning in PTY mode", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      expect(manager.sendMessage(session.id, "/hooks")).toBe(true);
      expect(msgs.some((m) => m.includes("interactive CLI dialog"))).toBe(true);
    });

    it("does not intercept dialog commands when PTY is not alive", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello"); // spawns, PTY is alive
      ptyMocks.isAlive = false; // simulate PTY death (e.g. crash)
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      manager.sendMessage(session.id, "/hooks");
      expect(msgs.every((m) => !m.includes("interactive CLI dialog"))).toBe(true);
    });

    it("resolves aliases when blocking dialog commands in PTY mode", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      expect(manager.sendMessage(session.id, "/rc")).toBe(true); // alias for /remote-control
      expect(msgs.some((m) => m.includes("interactive CLI dialog"))).toBe(true);
    });

    it("blocks local action commands with a CLI-only warning in PTY mode", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      expect(manager.sendMessage(session.id, "/usage")).toBe(true);
      expect(msgs.some((m) => m.includes("runs in the CLI only"))).toBe(true);
    });

    it("does not block /compact in PTY mode (forwarded for compaction)", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      emitMessageDone();
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      manager.sendMessage(session.id, "/compact");
      expect(msgs).toEqual(["__compact::start"]);
      expect(ptyMocks.sendUserText).toHaveBeenCalledWith("/compact");
    });

    it("passes through prompt and custom commands in PTY mode", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      manager.sendMessage(session.id, "hello");
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      manager.sendMessage(session.id, "/init"); // prompt type
      manager.sendMessage(session.id, "/my-custom-command"); // unknown
      expect(msgs.every((m) => !m.includes("isn't available in remote mode"))).toBe(true);
    });
  });
});
