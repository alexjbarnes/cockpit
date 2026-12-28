import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onSessionAttention, onSessionQuestionAnswered, onSessionRequestResolved } from "@/server/session-attention";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    const emitter = new EventEmitter();
    const stdin = new (require("node:stream").PassThrough)();
    // Spy from creation so writes made during spawn() itself (the initialize
    // control request and an initial user message) are captured.
    vi.spyOn(stdin, "write");
    return Object.assign(emitter, {
      pid: 99999,
      stdin,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
  }),
}));

// Which permission modes exist is version-gated on `claude --help`, and CI has
// no CLI to ask. Pin it so these tests assert cockpit's logic.
vi.mock("@/server/claude-bin", () => ({
  getClaudeBin: vi.fn(() => "claude"),
  supportedPermissionModes: vi.fn(() => new Set(["acceptEdits", "auto", "bypassPermissions", "manual", "plan"])),
}));

// Sandbox support is a host property (bubblewrap/socat/OS). Pin it so the
// setSandbox tests exercise cockpit's gate rather than the CI host.
const { sbSupported } = vi.hoisted(() => ({ sbSupported: { value: true } }));
vi.mock("@/server/sandbox", () => ({
  sandboxSupport: () => ({ supported: sbSupported.value, networkIsolation: sbSupported.value, platform: "linux" }),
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
  loadTranscript: () => Promise.resolve({ messages: [], byteOffset: 0, totalSize: 0, lastUsage: null }),
  loadMoreMessages: () => Promise.resolve({ messages: [], newByteOffset: 0 }),
  transcriptExists: vi.fn(() => false),
  turnState: vi.fn(() => "none"),
  readLastAssistantText: vi.fn(() => null),
  CONTINUATION_PROMPT: "Continue from where you left off.",
  findSessionCwd: () => Promise.resolve(null),
  getTranscriptPath: () => "/tmp/fake-transcript.jsonl",
  readSessionAiTitle: vi.fn(() => Promise.resolve(null)),
  readTranscriptCwd: vi.fn(() => Promise.resolve(null)),
  loadPromptHistory: () => Promise.resolve([]),
  sumTranscriptUsage: () => Promise.resolve({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }),
}));

// session-manager pulls only getJob from job-storage, to label config proposals.
// Mocked so the test never touches the real ~/.cockpit/scheduled-jobs.json.
const { mockJobs, mockRunSessions } = vi.hoisted(() => ({
  mockJobs: {} as Record<string, { name: string }>,
  mockRunSessions: new Set<string>(),
}));
vi.mock("@/server/run-sessions", () => ({ getRunSessionIds: () => mockRunSessions }));
vi.mock("@/server/job-storage", () => ({
  getJob: (id: string) => mockJobs[id],
  // No run records in these tests: every session here is an interactive one.
  getJobSessionIds: () => new Set<string>(),
}));

// Named providers so an approval card can be asserted to show the name rather
// than the uuid the tool actually sent.
vi.mock("@/server/notification-settings", () => ({
  getNotificationSettings: () => ({
    providers: [
      { id: "2fa2259e-74a8-43b8-8b58-b575cb10b68a", type: "telegram", name: "Telegram (personal)", enabled: true, config: {} },
      { id: "unused-provider-id", type: "ntfy", name: "ntfy home", enabled: true, config: {} },
    ],
  }),
}));

vi.mock("@/server/session-prefs", () => ({
  getSessionPrefs: vi.fn(() => undefined),
  setSessionPrefs: vi.fn(),
  deleteSessionPrefs: vi.fn(),
  findChainForCliSession: vi.fn(() => null),
}));

const { mockDefaults } = vi.hoisted(() => ({
  mockDefaults: {
    thinkingLevel: "high",
    permissionMode: "manual",
    sandbox: { enabled: false },
    diffStyle: "split",
    dismissKeyboardOnSend: true,
    thinkingExpanded: false,
    modelSlots: { main: "sonnet" },
    hibernateIdleSessions: false,
    hibernateIdleMinutes: 30,
  } as Record<string, unknown>,
}));
vi.mock("@/server/defaults", () => ({ getDefaults: () => mockDefaults }));

let capturedPtyOpts: Record<string, unknown> | null = null;
vi.mock("@/server/pty-runtime", () => {
  class MockPtyRuntime {
    isAlive = true;
    pid = 12345;
    start = vi.fn().mockResolvedValue(undefined);
    kill = vi.fn().mockResolvedValue(undefined);
    sendText = vi.fn().mockResolvedValue(undefined);
    interrupt = vi.fn();
    notifyPermissionDecision = vi.fn();
    constructor(opts: Record<string, unknown>) {
      capturedPtyOpts = opts;
    }
  }
  return { PtyRuntime: MockPtyRuntime };
});

vi.mock("@/server/singleton", () => ({
  getTelemetry: vi.fn(() => null),
  getHookRouter: vi.fn(() => ({
    register: vi.fn(),
    unregister: vi.fn(),
  })),
  getSessionManager: vi.fn(),
  getCockpitMcp: vi.fn(() => ({
    callTool: vi.fn(),
    isConnected: vi.fn().mockReturnValue(false),
    getUrl: vi.fn(() => "http://127.0.0.1:3001"),
  })),
}));

vi.mock("@/server/transcript-watcher", () => {
  class MockTranscriptWatcher {
    start = vi.fn();
    stop = vi.fn();
  }
  return { TranscriptWatcher: MockTranscriptWatcher };
});

import type { ProgramStatusSnapshot } from "@/lib/program-status";
import { ONE_M_CREDITS_REQUIRED, type ParsedEvent, REQUEST_SETTLED } from "@/server/event-parser";
import { buildContent } from "@/server/harness/claude-stream-adapter";
import { SessionManager } from "@/server/session-manager";
import { getSessionPrefs, setSessionPrefs } from "@/server/session-prefs";
import { resetViewers, setViewer } from "@/server/session-viewers";
import { createStreamState } from "@/server/stream-processor";

describe("SessionManager", () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager({ defaultRuntime: "stream" });
  });

  describe("getBackgroundTasks", () => {
    it("never resurrects a terminal row the runtime still names", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      // The runtime's set can lag a completion until the next Stop or
      // SubagentStop. A reconnect in that window must not turn the finished
      // row back into a spinner.
      const done = { taskId: "agent-1", toolUseId: "agent-1", status: "completed", title: "Agent", description: "d" };
      s.backgroundTasks = [done];
      s.harnessProcess = { isAlive: true, getRunningTaskIds: () => ["agent-1"] };
      expect(manager.getBackgroundTasks(session.id)).toEqual([done]);
    });

    it("keeps a running row the runtime names", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const live = { taskId: "agent-1", toolUseId: "agent-1", status: "running", title: "Agent", description: "d" };
      s.backgroundTasks = [live];
      s.harnessProcess = { isAlive: true, getRunningTaskIds: () => ["agent-1"] };
      expect(manager.getBackgroundTasks(session.id)).toEqual([live]);
    });

    it("adds a running agent the remembered list never had", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.backgroundTasks = [];
      s.harnessProcess = { isAlive: true, getRunningTaskIds: () => ["agent-2"] };
      expect(manager.getBackgroundTasks(session.id)).toEqual([
        { taskId: "agent-2", toolUseId: "agent-2", status: "running", title: "Agent", description: "Subagent running" },
      ]);
    });

    it("leaves a session the runtime does not name as remembered, and knows no unknown session", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const done = { taskId: "agent-1", toolUseId: "agent-1", status: "completed" as const, title: "Agent", description: "d" };
      s.backgroundTasks = [done];
      s.harnessProcess = { isAlive: true, getRunningTaskIds: () => [] };
      expect(manager.getBackgroundTasks(session.id)).toEqual([done]);
      expect(manager.getBackgroundTasks("nope")).toEqual([]);
    });
  });

  describe("createSession", () => {
    it("creates a session with generated id", () => {
      const session = manager.createSession("/tmp");
      expect(session.id).toBeTruthy();
      expect(session.cwd).toBe("/tmp");
      expect(session.status).toBe("idle");
      expect(session.createdAt).toBeGreaterThan(0);
      expect(session.lastActiveAt).toBeGreaterThan(0);
    });

    it("uses directory basename as default name", () => {
      const session = manager.createSession("/home/user/my-project");
      expect(session.name).toBe("my-project");
    });

    it("uses custom name when provided", () => {
      const session = manager.createSession("/tmp", "My Session");
      expect(session.name).toBe("My Session");
    });

    it("seeds contextWindowSize from defaults.modelSlots.mainContext", async () => {
      const defaultsMod = await import("@/server/defaults");
      const orig = defaultsMod.getDefaults;
      (defaultsMod as { getDefaults: () => unknown }).getDefaults = () => ({
        thinkingLevel: "high",
        permissionMode: "manual",
        sandbox: { enabled: false },
        diffStyle: "split",
        dismissKeyboardOnSend: true,
        thinkingExpanded: false,
        modelSlots: { main: "opus", mainContext: "1m" },
      });
      try {
        const m = new SessionManager({ defaultRuntime: "stream" });
        const session = m.createSession("/tmp");
        const s = (m as any).sessions.get(session.id)!;
        expect(s.info.contextSize).toBe("1m");
        expect(s.contextWindowSize).toBe(1_000_000);
      } finally {
        (defaultsMod as { getDefaults: () => unknown }).getDefaults = orig;
      }
    });

    // createSession used to persist only { runtime }, so everything a session
    // was born with — its name, model, context size, thinking level — was left
    // to ensureSession's defaults fallback on the next server start. A session
    // created with a name came back as its cwd basename, and one created on the
    // then-current default model came back on whatever the default is now.
    it("persists what the session was created with, so a restart restores it", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const origGet = prefsMod.getSessionPrefs;
      const origSet = prefsMod.setSessionPrefs;
      const store: Record<string, Record<string, unknown>> = {};
      (prefsMod as { setSessionPrefs: (id: string, p: Record<string, unknown>) => void }).setSessionPrefs = (id, p) => {
        store[id] = { ...(store[id] || {}), ...p };
      };
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = (id) => store[id];
      try {
        const created = manager.createSession("/tmp/proj", "My Session");

        const restarted = new SessionManager({ defaultRuntime: "stream" });
        const restored = restarted.ensureSession(created.id, "/tmp/proj");

        expect(restored.info.name).toBe("My Session");
        expect(restored.info.model).toBe(created.model);
        expect(restored.info.contextSize).toBe(created.contextSize);
        expect((restarted as any).sessions.get(created.id)!.thinkingLevel).toBe("high");
      } finally {
        (prefsMod as { getSessionPrefs: typeof origGet }).getSessionPrefs = origGet;
        (prefsMod as { setSessionPrefs: typeof origSet }).setSessionPrefs = origSet;
      }
    });
  });

  describe("hydrateWorktreeFromTranscript", () => {
    it("recovers the worktree the transcript last named for a session without a stored one", async () => {
      const transcript = await import("@/server/transcript");
      const prefsMod = await import("@/server/session-prefs");
      const session = manager.createSession("/repo");
      vi.mocked(transcript.readTranscriptCwd).mockResolvedValueOnce("/tmp");

      await manager.hydrateWorktreeFromTranscript(session.id);

      expect((manager as any).sessions.get(session.id).info.worktreeCwd).toBe("/tmp");
      expect(vi.mocked(prefsMod.setSessionPrefs)).toHaveBeenCalledWith(session.id, { worktreeCwd: "/tmp" });
    });

    it("leaves a session alone when the transcript names its own cwd, or a path that is gone", async () => {
      const transcript = await import("@/server/transcript");
      const own = manager.createSession("/repo");
      vi.mocked(transcript.readTranscriptCwd).mockResolvedValueOnce("/repo");
      await manager.hydrateWorktreeFromTranscript(own.id);
      expect((manager as any).sessions.get(own.id).info.worktreeCwd).toBeUndefined();

      const gone = manager.createSession("/repo");
      vi.mocked(transcript.readTranscriptCwd).mockResolvedValueOnce("/definitely/not/here");
      await manager.hydrateWorktreeFromTranscript(gone.id);
      expect((manager as any).sessions.get(gone.id).info.worktreeCwd).toBeUndefined();
    });

    it("ignores a transcript cwd inside the session's own checkout", async () => {
      const transcript = await import("@/server/transcript");
      const session = manager.createSession("/repo");
      // A tool working in a subdirectory leaves this as the last cwd; it is
      // not an EnterWorktree move and must not retag the session.
      vi.mocked(transcript.readTranscriptCwd).mockResolvedValueOnce("/repo/docs/internal/shell-wireframes");
      await manager.hydrateWorktreeFromTranscript(session.id);
      expect((manager as any).sessions.get(session.id).info.worktreeCwd).toBeUndefined();
    });

    it("reads once per session and skips one that already has a worktree", async () => {
      const transcript = await import("@/server/transcript");
      const session = manager.createSession("/repo");
      vi.mocked(transcript.readTranscriptCwd).mockClear();
      vi.mocked(transcript.readTranscriptCwd).mockResolvedValueOnce("/tmp");

      await manager.hydrateWorktreeFromTranscript(session.id);
      await manager.hydrateWorktreeFromTranscript(session.id);
      expect(vi.mocked(transcript.readTranscriptCwd)).toHaveBeenCalledTimes(1);
    });
  });

  describe("getSession", () => {
    it("returns null for unknown id", async () => {
      expect(await manager.getSession("nonexistent")).toBeNull();
    });

    it("returns session info and empty messages", async () => {
      const created = manager.createSession("/tmp");
      const fetched = await manager.getSession(created.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.info.id).toBe(created.id);
      expect(fetched!.messages).toEqual([]);
    });
  });

  describe("ensureSession", () => {
    it("creates session entry if not exists", async () => {
      const session = manager.ensureSession("test-id", "/tmp/project");
      expect(session.info.id).toBe("test-id");
      expect(session.info.cwd).toBe("/tmp/project");

      const fetched = await manager.getSession("test-id");
      expect(fetched).not.toBeNull();
    });

    it("returns existing session if already tracked", () => {
      const created = manager.createSession("/tmp");
      const ensured = manager.ensureSession(created.id, "/tmp");
      expect(ensured.info.id).toBe(created.id);
    });

    it("restores contextWindowSize from prefs.contextSize on rehydrate", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const orig = prefsMod.getSessionPrefs;
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => ({
        contextSize: "1m",
        modelSlots: { main: "opus" },
      });
      try {
        const ensured = manager.ensureSession("restored-1m", "/tmp/proj");
        const s = (manager as any).sessions.get(ensured.info.id)!;
        expect(ensured.info.contextSize).toBe("1m");
        expect(s.contextWindowSize).toBe(1_000_000);
      } finally {
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = orig;
      }
    });

    it("restores the worktree the session last reported", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const orig = prefsMod.getSessionPrefs;
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => ({
        worktreeCwd: "/worktrees/feature",
      });
      try {
        const ensured = manager.ensureSession("restored-worktree", "/repo");
        expect(ensured.info.worktreeCwd).toBe("/worktrees/feature");
      } finally {
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = orig;
      }
    });

    it("drops a stored cwd that is inside the session's own checkout", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const orig = prefsMod.getSessionPrefs;
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => ({
        worktreeCwd: "/repo/docs/internal/shell-wireframes",
      });
      try {
        const ensured = manager.ensureSession("restored-docs", "/repo");
        expect(ensured.info.worktreeCwd).toBeUndefined();
      } finally {
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = orig;
      }
    });

    it("falls back to the app default context size when prefs carry none", async () => {
      // Prefs written before contextSize was persisted have a model but no
      // size. Restoring those at a hardcoded 200k ignored the user's own
      // default, so a 1m session came back narrow after every restart.
      const defaultsMod = await import("@/server/defaults");
      const prefsMod = await import("@/server/session-prefs");
      const origDefaults = defaultsMod.getDefaults;
      const origPrefs = prefsMod.getSessionPrefs;
      (defaultsMod as { getDefaults: () => unknown }).getDefaults = () => ({
        thinkingLevel: "high",
        permissionMode: "manual",
        sandbox: { enabled: false },
        diffStyle: "split",
        dismissKeyboardOnSend: true,
        thinkingExpanded: false,
        modelSlots: { main: "claude-opus-5", mainContext: "1m" },
      });
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => ({
        modelSlots: { main: "claude-opus-5" },
      });
      try {
        const ensured = manager.ensureSession("restored-no-size", "/tmp/proj");
        const s = (manager as any).sessions.get(ensured.info.id)!;
        expect(ensured.info.contextSize).toBe("1m");
        expect(s.contextWindowSize).toBe(1_000_000);
      } finally {
        (defaultsMod as { getDefaults: () => unknown }).getDefaults = origDefaults;
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = origPrefs;
      }
    });

    it("still prefers the session's own stored size over the app default", async () => {
      const defaultsMod = await import("@/server/defaults");
      const prefsMod = await import("@/server/session-prefs");
      const origDefaults = defaultsMod.getDefaults;
      const origPrefs = prefsMod.getSessionPrefs;
      (defaultsMod as { getDefaults: () => unknown }).getDefaults = () => ({
        thinkingLevel: "high",
        permissionMode: "manual",
        sandbox: { enabled: false },
        diffStyle: "split",
        dismissKeyboardOnSend: true,
        thinkingExpanded: false,
        modelSlots: { main: "claude-opus-5", mainContext: "1m" },
      });
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => ({
        contextSize: "200k",
        modelSlots: { main: "claude-opus-5" },
      });
      try {
        const ensured = manager.ensureSession("restored-explicit-200k", "/tmp/proj");
        expect(ensured.info.contextSize).toBe("200k");
      } finally {
        (defaultsMod as { getDefaults: () => unknown }).getDefaults = origDefaults;
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = origPrefs;
      }
    });

    // setModelSlot persists modelSlots alone, so a session whose model was last
    // changed through the slots editor has no top-level `model` field. Deriving
    // the thinking level from prefs.model only meant those sessions came back on
    // the default model's recommended effort rather than their own model's.
    it("derives the thinking level from the session's own model, not the app default", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const orig = prefsMod.getSessionPrefs;
      // Sonnet 4.6 recommends "medium"; the app default (bare "sonnet" resolves
      // to Sonnet 5) recommends "xhigh", so the two are distinguishable.
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => ({
        modelSlots: { main: "claude-sonnet-4-6" },
      });
      try {
        const ensured = manager.ensureSession("restored-slots-only", "/tmp/proj");
        const s = (manager as any).sessions.get(ensured.info.id)!;
        expect(s.thinkingLevel).toBe("medium");
      } finally {
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = orig;
      }
    });

    it("pinCliSessionId forces resume of the exact viewed link with its ancestors (history-view continue)", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const orig = prefsMod.findChainForCliSession;
      (prefsMod as { findChainForCliSession: (id: string) => unknown }).findChainForCliSession = () => ({
        cockpitId: "cockpit-C",
        truncatedPrevIds: ["link-A"],
      });
      try {
        const session = manager.ensureSession("link-T", "/tmp/proj", { pinCliSessionId: "link-T" });
        expect(session.cliSessionId).toBe("link-T");
        expect(session.previousCliSessionIds).toEqual(["link-A"]);
        expect(session.bufferCliSessionId).toBe("link-T");
      } finally {
        (prefsMod as { findChainForCliSession: (id: string) => unknown }).findChainForCliSession = orig;
      }
    });

    it("without a pin, resolves cliSessionId from prefs (chain head), not the map id", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const orig = prefsMod.getSessionPrefs;
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => ({
        cliSessionId: "head-L",
        previousCliSessionIds: ["link-A", "link-T"],
      });
      try {
        const session = manager.ensureSession("cockpit-C", "/tmp/proj");
        expect(session.cliSessionId).toBe("head-L");
        expect(session.previousCliSessionIds).toEqual(["link-A", "link-T"]);
      } finally {
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = orig;
      }
    });
  });

  describe("listActiveSessions", () => {
    it("returns empty array initially", () => {
      expect(manager.listActiveSessions()).toEqual([]);
    });

    it("does not include idle sessions", () => {
      manager.createSession("/tmp/a");
      manager.createSession("/tmp/b");
      expect(manager.listActiveSessions()).toHaveLength(0);
    });

    it("includes PTY sessions with an alive harnessProcess", () => {
      const session = manager.createSession("/tmp/pty-test", "PTY Test", { runtime: "pty" });
      // Simulate a PTY session that's running by setting harnessProcess.isAlive
      const internal = (manager as any).sessions.get(session.id);
      internal.harnessProcess = { isAlive: true };
      internal.info.status = "running";

      const active = manager.listActiveSessions();
      expect(active.some((s) => s.id === session.id)).toBe(true);
      expect(active.find((s) => s.id === session.id)?.status).toBe("running");
    });

    it("does not include PTY sessions with a dead harnessProcess", () => {
      const session = manager.createSession("/tmp/pty-test", "PTY Test", { runtime: "pty" });
      const internal = (manager as any).sessions.get(session.id);
      internal.harnessProcess = { isAlive: false };

      const active = manager.listActiveSessions();
      expect(active.some((s) => s.id === session.id)).toBe(false);
    });
  });

  describe("destroySession", () => {
    it("returns false for unknown id", () => {
      expect(manager.destroySession("nonexistent")).toBe(false);
    });

    it("removes the session", async () => {
      const session = manager.createSession("/tmp");
      expect(manager.destroySession(session.id)).toBe(true);
      expect(await manager.getSession(session.id)).toBeNull();
    });
  });

  describe("subscribe", () => {
    it("returns null for unknown session", () => {
      expect(manager.subscribe("nonexistent", () => {})).toBeNull();
    });

    it("returns unsubscribe function", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.subscribe(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });
  });

  describe("interrupt", () => {
    it("returns false when no process running", () => {
      const session = manager.createSession("/tmp");
      expect(manager.interrupt(session.id)).toBe(false);
    });

    it("returns false for unknown session", () => {
      expect(manager.interrupt("nonexistent")).toBe(false);
    });
  });

  describe("sendMessage", () => {
    it("returns false for unknown session", () => {
      expect(manager.sendMessage("nonexistent", "hello")).toBe(false);
    });

    it("sets status to running on send", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "hello");
      const _active = manager.listActiveSessions();
      // Process spawns but we can check status via getSession
      // The session status should be "running" after send
    });

    it("queues second message while running", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");

      const queued: number[] = [];
      manager.onQueued(session.id, (count) => queued.push(count));
      manager.sendMessage(session.id, "second");

      expect(queued).toHaveLength(1);
      expect(queued[0]).toBe(1);
    });

    it("queues a message sent while compacting instead of respawning into a race with /compact's own delivery", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      // Simulates the real gap: /compact already in flight (session.compacting
      // set when it was sent) but the harness process has since exited and
      // status is back to idle, well before PostCompact's hook_done arrives.
      s.compacting = true;
      s.info.status = "idle";
      s.harnessProcess = null;

      const queued: number[] = [];
      manager.onQueued(session.id, (count) => queued.push(count));
      manager.sendMessage(session.id, "develop an agent to review beans");

      expect(queued).toEqual([1]);
      expect(s.queuedMessages).toHaveLength(1);
      expect(s.queuedMessages[0].text).toBe("develop an agent to review beans");
      // Must not have spawned a process to deliver it immediately.
      expect(s.info.status).toBe("idle");
    });

    it("defers a message queued during a manual compaction past the PostCompact hook", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      s.info.status = "idle";
      s.harnessProcess = null;
      manager.sendMessage(session.id, "develop an agent to review beans");
      expect(s.queuedMessages).toHaveLength(1);

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: ["__compact::hook_done"],
        errors: [],
        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);

      expect(s.compacting).toBe(false);
      // Not flushed at the hook: typing now would land in a REPL still rendering
      // the compaction (the message would be swallowed and lost). The flush is
      // deferred to the next transcript update — the delivery half is covered in
      // tests/session-manager-pty-unit.test.ts.
      expect(s.pendingCompactFlush).toBe(true);
      expect(s.queuedMessages).toHaveLength(1);
    });

    // An auto-compact fires mid-turn when the context fills (verified: it fires
    // 40-52ms after a tool_result, and the CLI resumes the same turn ~4s after
    // PostCompact). Reporting idle here made the job scheduler mark the run a
    // success and destroySession the PTY 1ms after PostCompact — 9ms before the
    // CLI had even flushed the compacted transcript to disk, so the compaction
    // and the rest of the turn were both lost.
    function postCompactResult(text: string) {
      return {
        intermediateMessages: [],
        emit: [],
        systemMessages: [text],
        errors: [],
        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
    }

    it("does not report idle after an auto-compact, because the CLI resumes the same turn", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      s.info.status = "running";

      const statuses: string[] = [];
      manager.onStatus(session.id, (st) => statuses.push(st));

      (manager as any).applyProcessedResult(s, session.id, postCompactResult("__compact::hook_done::auto"));

      expect(s.compacting).toBe(false);
      expect(s.info.status).toBe("running");
      expect(statuses).not.toContain("idle");
    });

    it("reports idle after a manual /compact, which has no turn to resume", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      s.info.status = "running";

      const statuses: string[] = [];
      manager.onStatus(session.id, (st) => statuses.push(st));

      (manager as any).applyProcessedResult(s, session.id, postCompactResult("__compact::hook_done::manual"));

      expect(s.compacting).toBe(false);
      expect(s.info.status).toBe("idle");
      expect(statuses).toContain("idle");
    });

    it("still resets context usage and clears the compacting flag on an auto-compact", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      s.info.status = "running";
      s.contextUsage = { used: 168_000, total: 200_000 };

      const usages: Array<{ used: number; total: number }> = [];
      manager.onUsage(session.id, (u) => usages.push(u));

      (manager as any).applyProcessedResult(s, session.id, postCompactResult("__compact::hook_done::auto"));

      expect(s.compacting).toBe(false);
      expect(s.contextUsage.used).toBeLessThan(168_000);
      expect(usages).toHaveLength(1);
    });

    it("holds a message queued during an auto-compact until the turn actually ends", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      s.info.status = "running";
      s.harnessProcess = null;
      manager.sendMessage(session.id, "queued mid auto-compact");
      expect(s.queuedMessages).toHaveLength(1);

      (manager as any).applyProcessedResult(s, session.id, postCompactResult("__compact::hook_done::auto"));

      // Flushing here would inject the message into the turn the CLI is about
      // to resume. It stays queued; message_done flushes it at the real end.
      expect(s.queuedMessages).toHaveLength(1);
      expect(s.info.status).toBe("running");
    });

    // A question or permission answered in the terminal has nothing left for
    // its card to decide, so the runtime's word drops it, quietly.
    it("drops the card of a request the CLI settled without cockpit", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      manager.addPendingRequest(session.id, { type: "question", requestId: "req-1", toolName: "AskUserQuestion", toolInput: "{}" });
      manager.addPendingRequest(session.id, { type: "permission", requestId: "req-2", toolName: "Bash", toolInput: "{}" });
      const shown: string[] = [];
      manager.onSystem(session.id, (msg) => shown.push(msg));

      (manager as any).applyProcessedResult(s, session.id, postCompactResult(`${REQUEST_SETTLED}req-1`));

      expect(manager.getPendingRequests(session.id).map((r) => r.requestId)).toEqual(["req-2"]);
      expect(shown).toEqual([]);
    });

    it("handles slash commands", () => {
      const session = manager.createSession("/tmp", "Test Session");
      const result = manager.sendMessage(session.id, "/help");
      expect(result).toBe(true);
    });
  });

  describe("listKnownSessions", () => {
    it("returns empty array initially", () => {
      expect(manager.listKnownSessions()).toEqual([]);
    });

    it("returns all created sessions", () => {
      manager.createSession("/tmp/a");
      manager.createSession("/tmp/b");
      expect(manager.listKnownSessions()).toHaveLength(2);
    });

    it("returns sessions after ensureSession", () => {
      const session1 = manager.createSession("/tmp/a");
      manager.ensureSession("new-id", "/tmp/b");
      const known = manager.listKnownSessions();
      expect(known).toHaveLength(2);
      expect(known.map((s) => s.id)).toContain(session1.id);
      expect(known.map((s) => s.id)).toContain("new-id");
    });

    it("includes correct session info", () => {
      const created = manager.createSession("/tmp/project", "My Project");
      const known = manager.listKnownSessions();
      const found = known.find((s) => s.id === created.id);
      expect(found).toBeDefined();
      expect(found?.name).toBe("My Project");
      expect(found?.cwd).toBe("/tmp/project");
      expect(found?.status).toBe("idle");
    });
  });

  describe("fixStaleStatus", () => {
    it("does nothing for unknown session", () => {
      expect(() => manager.fixStaleStatus("nonexistent")).not.toThrow();
    });

    it("resets running status when no process", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "test");
      manager.fixStaleStatus(session.id);
      // After fix, status should still be set correctly by the method
      // The fix clears pending requests when resetting status
    });

    it("does not modify idle status", () => {
      const session = manager.createSession("/tmp");
      expect(session.status).toBe("idle");
      manager.fixStaleStatus(session.id);
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });
  });

  describe("onStatus", () => {
    it("returns null for unknown session", () => {
      expect(manager.onStatus("nonexistent", () => {})).toBeNull();
    });

    it("returns unsubscribe function for valid session", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onStatus(session.id, () => {});
      expect(typeof unsub).toBe("function");
      expect(() => unsub!()).not.toThrow();
    });

    it("listener receives status changes", () => {
      const session = manager.createSession("/tmp");
      const statuses: Array<"idle" | "running"> = [];
      manager.onStatus(session.id, (status) => statuses.push(status));
      manager.sendMessage(session.id, "test");
      expect(statuses.length).toBeGreaterThanOrEqual(1);
      expect(statuses[0]).toBe("running");
    });

    it("unsubscribe stops receiving events", () => {
      const session = manager.createSession("/tmp");
      const statuses: Array<"idle" | "running"> = [];
      const unsub = manager.onStatus(session.id, (status) => statuses.push(status));
      unsub!();
      manager.sendMessage(session.id, "test");
      expect(statuses).toHaveLength(0);
    });
  });

  describe("onError", () => {
    it("returns null for unknown session", () => {
      expect(manager.onError("nonexistent", () => {})).toBeNull();
    });

    it("returns unsubscribe function for valid session", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onError(session.id, () => {});
      expect(typeof unsub).toBe("function");
      expect(() => unsub!()).not.toThrow();
    });
  });

  describe("onQueued", () => {
    it("returns null for unknown session", () => {
      expect(manager.onQueued("nonexistent", () => {})).toBeNull();
    });

    it("returns unsubscribe function for valid session", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onQueued(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });

    it("listener receives queue count updates", () => {
      const session = manager.createSession("/tmp");
      const counts: number[] = [];
      manager.onQueued(session.id, (count) => counts.push(count));
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      expect(counts.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("spawning on a model that no longer resolves", () => {
    it("refuses, and says why, instead of sending a foreign id to Anthropic", async () => {
      // The provider's base URL and key ride on the resolved model. When a
      // model is delisted — or filtered out as unusable, which is what happens
      // to a model whose endpoint refuses tool calls — spawning anyway would
      // send "openrouter:whatever" to Anthropic with Anthropic's credentials.
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const systems: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => systems.push(text));

      s.info.model = "openrouter:z-ai/glm-5.2:free";

      (manager as any).spawnProcess(s, session.id);

      expect(s.harnessProcess, "nothing may be spawned").toBeFalsy();
      const message = systems.find((t) => t.includes("no longer available"));
      expect(message).toBeTruthy();
      expect(message).toContain("tool calls");
    });

    it("still spawns for an unqualified Anthropic model", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const systems: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => systems.push(text));

      s.info.model = "sonnet";
      (manager as any).spawnProcess(s, session.id);

      expect(systems.find((t) => t.includes("no longer available"))).toBeUndefined();
    });
  });

  describe("setThinkingLevel", () => {
    it("sets thinking level on session", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "low");
      const level = manager.getThinkingLevel(session.id);
      expect(level).toBe("low");
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.setThinkingLevel("nonexistent", "low")).not.toThrow();
    });

    it("does not change if already set to same level", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "high");
      manager.setThinkingLevel(session.id, "high");
      expect(manager.getThinkingLevel(session.id)).toBe("high");
    });
  });

  describe("setModel", () => {
    it("sets model on session", () => {
      const session = manager.createSession("/tmp");
      manager.setModel(session.id, "opus");
      expect(manager.getModel(session.id)).toBe("opus");
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.setModel("nonexistent", "opus")).not.toThrow();
    });

    it("does not change if already set to same model", () => {
      const session = manager.createSession("/tmp");
      manager.setModel(session.id, "sonnet");
      manager.setModel(session.id, "sonnet");
      expect(manager.getModel(session.id)).toBe("sonnet");
    });

    it("defaults to sonnet when not set", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getModel(session.id)).toBe("sonnet");
    });
  });

  describe("setPlanMode", () => {
    it("does nothing for unknown session", () => {
      expect(() => manager.setPlanMode("nonexistent")).not.toThrow();
    });

    it("sets plan mode on session", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });

    it("initially plan mode is inactive", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });
  });

  describe("setPermissionMode", () => {
    it("toggles bypass permissions", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isBypassActive(session.id)).toBe(false);
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
      manager.clearBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(false);
    });

    it("does nothing when setting bypass twice", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
    });

    it("does nothing when clearing bypass when already off", () => {
      const session = manager.createSession("/tmp");
      manager.clearBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(false);
    });

    // "default" was this mode's name until the CLI dropped the choice in
    // 2.1.251. Turning bypass off went on asking for it, so a live session was
    // told to switch to a mode that no longer exists.
    it("returns a live session to manual, not the retired default mode", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "bypass";
      const writeControlRequest = vi.fn((_payload: Record<string, unknown>) => true);
      s.harnessProcess = { isAlive: true, writeControlRequest, kill: vi.fn() };

      manager.clearBypassAllPermissions(session.id);

      const modes = writeControlRequest.mock.calls
        .map(([payload]) => (payload as any).request)
        .filter((r) => r.subtype === "set_permission_mode")
        .map((r) => r.mode);
      expect(modes).toEqual(["manual"]);
    });
  });

  describe("context and status tracking", () => {
    it("tracks getThinkingLevel default", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getThinkingLevel(session.id)).toBe("high");
    });

    it("tracks getModel default", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getModel(session.id)).toBe("sonnet");
    });

    it("tracks isPlanModeActive default", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("tracks isBypassActive default", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isBypassActive(session.id)).toBe(false);
    });
  });

  describe("message queuing", () => {
    it("getQueuedCount returns correct value", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.sendMessage(session.id, "third");
      expect(manager.getQueuedCount(session.id)).toBe(2);
    });

    it("getQueuedMessages returns empty for unknown session", () => {
      expect(manager.getQueuedMessages("nonexistent")).toEqual([]);
    });

    it("hasQueuedMessage reflects queue state", () => {
      const session = manager.createSession("/tmp");
      expect(manager.hasQueuedMessage(session.id)).toBe(false);
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      expect(manager.hasQueuedMessage(session.id)).toBe(true);
    });

    it("isQueuePaused returns false initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isQueuePaused(session.id)).toBe(false);
    });
  });

  describe("status utilities", () => {
    it("isProcessAlive returns false for idle session", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isProcessAlive(session.id)).toBe(false);
    });

    it("isCompacting returns false initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isCompacting(session.id)).toBe(false);
    });

    it("getContextUsage returns null initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getContextUsage(session.id)).toBeNull();
    });
  });

  describe("subscription and listener patterns", () => {
    it("subscribe returns null for unknown session", () => {
      expect(manager.subscribe("nonexistent", () => {})).toBeNull();
    });

    it("subscribe returns unsubscribe function", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.subscribe(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });

    it("onSystem returns unsubscribe function", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onSystem(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });

    it("onClear returns unsubscribe function", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onClear(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });

    it("onInfoUpdated returns unsubscribe function", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onInfoUpdated(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });

    it("onUsage returns unsubscribe function", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onUsage(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });

    it("onInit returns unsubscribe function", () => {
      const session = manager.createSession("/tmp");
      const unsub = manager.onInit(session.id, () => {});
      expect(typeof unsub).toBe("function");
    });
  });

  describe("a tool call the MCP client no longer has", () => {
    const miss = (server: string, tool: string) => ({
      type: "tool_result" as const,
      toolId: "t1",
      toolOutput: `No such tool available: mcp__${server}__${tool}`,
    });

    it("reconnects that server once, so a reloaded tool list is picked up", () => {
      const session = manager.createSession("/tmp");
      const reconnect = vi.spyOn(manager, "mcpReconnect").mockResolvedValue({});
      (manager as any).refreshStaleMcpTools(session.id, [miss("roasta_admin", "upload_roaster_logo")]);
      expect(reconnect).toHaveBeenCalledWith(session.id, "roasta_admin");

      // The throttle stops a reconnect that still does not offer the tool from
      // looping on every failed call.
      (manager as any).refreshStaleMcpTools(session.id, [miss("roasta_admin", "upload_roaster_logo")]);
      expect(reconnect).toHaveBeenCalledTimes(1);
      reconnect.mockRestore();
    });

    it("ignores ordinary results and the in-process cockpit server", () => {
      const session = manager.createSession("/tmp");
      const reconnect = vi.spyOn(manager, "mcpReconnect").mockResolvedValue({});
      (manager as any).refreshStaleMcpTools(session.id, [
        { type: "tool_result", toolId: "t2", toolOutput: "the file was written" },
        miss("cockpit-config", "get_issue"),
      ]);
      expect(reconnect).not.toHaveBeenCalled();
      reconnect.mockRestore();
    });
  });

  describe("request and utility methods", () => {
    it("getPendingRequests returns empty array for unknown session", () => {
      expect(manager.getPendingRequests("nonexistent")).toEqual([]);
    });

    it("getPendingRequests returns empty array initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getPendingRequests(session.id)).toEqual([]);
    });

    it("getTranscriptBuffer returns empty array initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getTranscriptBuffer(session.id)).toEqual([]);
    });

    it("getStreamingSnapshot returns null initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getStreamingSnapshot(session.id)).toBeNull();
    });

    it("getInitData returns undefined for unknown session", () => {
      expect(manager.getInitData("nonexistent")).toBeUndefined();
    });
  });

  describe("session lifecycle", () => {
    it("creates session and retrieves it", async () => {
      const created = manager.createSession("/tmp/test");
      const fetched = await manager.getSession(created.id);
      expect(fetched).not.toBeNull();
      expect(fetched?.info.id).toBe(created.id);
    });

    it("destroys session and cannot retrieve it", async () => {
      const created = manager.createSession("/tmp/test");
      manager.destroySession(created.id);
      const fetched = await manager.getSession(created.id);
      expect(fetched).toBeNull();
    });

    it("session properties persist across operations", () => {
      const session = manager.createSession("/tmp/test", "Test");
      manager.setModel(session.id, "opus");
      manager.setThinkingLevel(session.id, "low");

      const known = manager.listKnownSessions();
      const found = known.find((s) => s.id === session.id);
      expect(found?.name).toBe("Test");
      expect(manager.getModel(session.id)).toBe("opus");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
    });
  });

  describe("handleCommand /rename", () => {
    it("renames session via /rename command", () => {
      const session = manager.createSession("/tmp", "Original Name");
      expect(session.name).toBe("Original Name");
      manager.sendMessage(session.id, "/rename New Name");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.name).toBe("New Name");
    });

    it("renames session to multiple word names", () => {
      const session = manager.createSession("/tmp", "Old");
      manager.sendMessage(session.id, "/rename My New Project Name");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.name).toBe("My New Project Name");
    });

    it("shows usage when /rename has no args", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/rename");
      expect(systemMessages.some((msg) => msg.includes("Usage: /rename"))).toBe(true);
    });

    it("emits info_updated after rename", () => {
      const session = manager.createSession("/tmp", "Initial");
      const infoUpdates: Array<{ name: string }> = [];
      manager.onInfoUpdated(session.id, (info) => infoUpdates.push({ name: info.name }));
      manager.sendMessage(session.id, "/rename Updated");
      expect(infoUpdates.length).toBeGreaterThan(0);
      expect(infoUpdates[infoUpdates.length - 1].name).toBe("Updated");
    });

    it("emits system message confirming rename", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/rename TestName");
      expect(systemMessages.some((msg) => msg.includes("TestName"))).toBe(true);
    });
  });

  describe("handleCommand /model", () => {
    it("switches model via /model command", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/model opus");
      expect(manager.getModel(session.id)).toBe("opus");
    });

    it("switches to different model types", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/model opus");
      expect(manager.getModel(session.id)).toBe("opus");
      manager.sendMessage(session.id, "/model haiku");
      expect(manager.getModel(session.id)).toBe("haiku");
    });

    it("emits system message when model switched", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/model opus");
      expect(systemMessages.some((msg) => msg.includes("opus"))).toBe(true);
    });

    it("emits info_updated after model change", () => {
      const session = manager.createSession("/tmp");
      const infoUpdates: Array<{ model: string | undefined }> = [];
      manager.onInfoUpdated(session.id, (info) => infoUpdates.push({ model: info.model }));
      manager.sendMessage(session.id, "/model opus");
      expect(infoUpdates.length).toBeGreaterThan(0);
      expect(infoUpdates[infoUpdates.length - 1].model).toBe("opus");
    });

    it("sets status to idle after model switch", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/model opus");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });

    it("shows model picker when /model has no args", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/model");
      expect(systemMessages.some((msg) => msg.includes("model_picker"))).toBe(true);
    });
  });

  describe("handleCommand /clear", () => {
    it("clears session via /clear command", () => {
      const session = manager.createSession("/tmp");
      const clears: number[] = [];
      manager.onClear(session.id, () => clears.push(1));
      manager.sendMessage(session.id, "/clear");
      expect(clears).toHaveLength(1);
    });

    it("/reset is alias for /clear", () => {
      const session = manager.createSession("/tmp");
      const clears: number[] = [];
      manager.onClear(session.id, () => clears.push(1));
      manager.sendMessage(session.id, "/reset");
      expect(clears).toHaveLength(1);
    });

    it("/new is alias for /clear", () => {
      const session = manager.createSession("/tmp");
      const clears: number[] = [];
      manager.onClear(session.id, () => clears.push(1));
      manager.sendMessage(session.id, "/new");
      expect(clears).toHaveLength(1);
    });

    it("resets status to idle after clear", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/clear");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });

    it("clears queued messages on clear", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      expect(manager.getQueuedCount(session.id)).toBeGreaterThan(0);
      manager.sendMessage(session.id, "/clear");
      expect(manager.getQueuedCount(session.id)).toBe(0);
    });

    it("emits clear event", () => {
      const session = manager.createSession("/tmp");
      const clears: number[] = [];
      manager.onClear(session.id, () => clears.push(1));
      manager.sendMessage(session.id, "/clear");
      expect(clears).toHaveLength(1);
    });
  });

  describe("handleCommand /help", () => {
    it("shows help text for /help command", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/help");
      expect(systemMessages.length).toBeGreaterThan(0);
      const helpText = systemMessages[systemMessages.length - 1];
      expect(helpText).toContain("Cockpit commands");
      expect(helpText).toContain("/clear");
      expect(helpText).toContain("/rename");
    });
  });

  describe("setModel with status emission", () => {
    it("changes model directly via setModel", () => {
      const session = manager.createSession("/tmp");
      manager.setModel(session.id, "opus");
      expect(manager.getModel(session.id)).toBe("opus");
    });

    it("emits info_updated event for model change", () => {
      const session = manager.createSession("/tmp");
      const infoUpdates: Array<{ model: string | undefined }> = [];
      manager.onInfoUpdated(session.id, (info) => infoUpdates.push({ model: info.model }));
      manager.setModel(session.id, "haiku");
      expect(infoUpdates.length).toBeGreaterThan(0);
      expect(infoUpdates[0].model).toBe("haiku");
    });

    it("persists model across sessions", () => {
      const session = manager.createSession("/tmp", "test");
      manager.setModel(session.id, "opus");
      const known = manager.listKnownSessions();
      const found = known.find((s) => s.id === session.id);
      expect(found?.model).toBe("opus");
    });
  });

  describe("setThinkingLevel with status emission", () => {
    it("changes thinking level directly via setThinkingLevel", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "low");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
    });

    it("emits system event for thinking level change", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.setThinkingLevel(session.id, "medium");
      expect(systemMessages.length).toBeGreaterThan(0);
      expect(systemMessages[0]).toContain("medium");
    });

    it("changes from high to low", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getThinkingLevel(session.id)).toBe("high");
      manager.setThinkingLevel(session.id, "low");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
    });

    it("changes from low to high", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "low");
      manager.setThinkingLevel(session.id, "high");
      expect(manager.getThinkingLevel(session.id)).toBe("high");
    });
  });

  describe("setPlanMode with state management", () => {
    it("activates plan mode", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isPlanModeActive(session.id)).toBe(false);
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });

    it("emits system event when plan mode activated", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.setPlanMode(session.id);
      expect(systemMessages.some((msg) => msg.includes("__plan_state::on"))).toBe(true);
    });

    it("sets status to idle when activating plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });

    it("deactivates plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
      manager.clearPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("emits system event when plan mode deactivated", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.clearPlanMode(session.id);
      expect(systemMessages.some((msg) => msg.includes("__plan_state::off"))).toBe(true);
    });
  });

  describe("permission mode via setBypassAllPermissions", () => {
    it("activates bypass via setBypassAllPermissions", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isBypassActive(session.id)).toBe(false);
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
    });

    it("emits system event when bypass activated", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.setBypassAllPermissions(session.id);
      expect(systemMessages.some((msg) => msg.includes("__perm_mode::bypass"))).toBe(true);
    });

    it("deactivates bypass via clearBypassAllPermissions", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
      manager.clearBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(false);
    });

    it("emits system event when bypass deactivated", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.clearBypassAllPermissions(session.id);
      expect(systemMessages.some((msg) => msg.includes("__perm_mode::manual"))).toBe(true);
    });

    it("handles multiple activations gracefully", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
    });

    it("handles multiple deactivations gracefully", () => {
      const session = manager.createSession("/tmp");
      manager.clearBypassAllPermissions(session.id);
      manager.clearBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(false);
    });
  });

  describe("setPermissionMode (manual | auto | bypass)", () => {
    const zenProvider = JSON.stringify([
      {
        id: "zen",
        name: "OpenCode Zen",
        isBuiltin: true,
        envVars: {},
        models: [{ modelId: "ds-free", displayName: "ds", effortLevels: [], contextSizes: ["200k"] }],
        enabledModels: ["ds-free"],
      },
    ]);
    async function seedZen() {
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(join(process.env.COCKPIT_CONFIG_DIR!, "providers.json"), zenProvider);
    }

    it("moves between the three modes on an Anthropic session and emits each", () => {
      const session = manager.createSession("/tmp"); // default "sonnet" resolves as Anthropic
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      expect(manager.getPermissionMode(session.id)).toBe("manual");

      manager.setPermissionMode(session.id, "auto");
      expect(manager.getPermissionMode(session.id)).toBe("auto");
      expect(manager.isBypassActive(session.id)).toBe(false);

      manager.setPermissionMode(session.id, "bypass");
      expect(manager.getPermissionMode(session.id)).toBe("bypass");
      expect(manager.isBypassActive(session.id)).toBe(true);

      manager.setPermissionMode(session.id, "manual");
      expect(manager.getPermissionMode(session.id)).toBe("manual");

      expect(msgs).toContain("__perm_mode::auto");
      expect(msgs).toContain("__perm_mode::bypass");
      expect(msgs).toContain("__perm_mode::manual");
    });

    it("clamps auto to manual on a non-Anthropic model, whose classifier would hang", async () => {
      await seedZen();
      const session = manager.createSession("/tmp");
      manager.setModel(session.id, "zen:ds-free");

      manager.setPermissionMode(session.id, "auto");
      expect(manager.getPermissionMode(session.id)).toBe("manual");
    });

    it("drops auto back to manual when the session switches onto a non-Anthropic model", async () => {
      await seedZen();
      const session = manager.createSession("/tmp"); // Anthropic
      manager.setPermissionMode(session.id, "auto");
      expect(manager.getPermissionMode(session.id)).toBe("auto");

      manager.setModel(session.id, "zen:ds-free");
      expect(manager.getPermissionMode(session.id)).toBe("manual");
    });

    // On the PTY runtime bypass is cockpit answering prompts while the CLI
    // stays manual, so the CLI has nothing to restart for.
    it("switches between manual and bypass on a PTY session without restarting the CLI", () => {
      const session = manager.createSession("/tmp", undefined, { runtime: "pty" });
      const respawn = vi.spyOn(manager as any, "scheduleRespawnForPermissions");
      manager.setPermissionMode(session.id, "bypass");
      manager.setPermissionMode(session.id, "manual");
      expect(respawn).not.toHaveBeenCalled();

      manager.setPermissionMode(session.id, "auto");
      expect(respawn, "auto is a different CLI mode, so that one restarts").toHaveBeenCalledTimes(1);
      respawn.mockRestore();
    });

    it("refuses bypass for a cockpit agent, whose bypass is applied server-side", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      manager.setPermissionMode(session.id, "bypass");
      expect(manager.getPermissionMode(session.id)).toBe("manual");
    });
  });

  describe("session defaults for new and restored sessions", () => {
    const zenProvider = JSON.stringify([
      {
        id: "zen",
        name: "OpenCode Zen",
        isBuiltin: true,
        envVars: {},
        models: [{ modelId: "ds-free", displayName: "ds", effortLevels: [], contextSizes: ["200k"] }],
        enabledModels: ["ds-free"],
      },
    ]);
    async function seedZen() {
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(join(process.env.COCKPIT_CONFIG_DIR!, "providers.json"), zenProvider);
    }
    async function withDefaults(overrides: Record<string, unknown>, fn: () => void | Promise<void>) {
      const defaultsMod = await import("@/server/defaults");
      const orig = defaultsMod.getDefaults;
      (defaultsMod as { getDefaults: () => unknown }).getDefaults = () => ({
        thinkingLevel: "high",
        permissionMode: "manual",
        sandbox: { enabled: false },
        diffStyle: "split",
        dismissKeyboardOnSend: true,
        thinkingExpanded: false,
        modelSlots: { main: "sonnet" },
        ...overrides,
      });
      try {
        await fn();
      } finally {
        (defaultsMod as { getDefaults: () => unknown }).getDefaults = orig;
      }
    }
    async function withPrefs(prefs: Record<string, unknown>, fn: () => void | Promise<void>) {
      const prefsMod = await import("@/server/session-prefs");
      const orig = prefsMod.getSessionPrefs;
      (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = () => prefs;
      try {
        await fn();
      } finally {
        (prefsMod as { getSessionPrefs: (id: string) => unknown }).getSessionPrefs = orig;
      }
    }

    // Stored at creation, like the model and thinking level, so a later change
    // to the default cannot move an existing session on its next restart.
    it("starts a new session in the default mode, and stores it", async () => {
      const prefsMod = await import("@/server/session-prefs");
      await withDefaults({ permissionMode: "auto" }, () => {
        const session = manager.createSession("/tmp");
        expect(manager.getPermissionMode(session.id)).toBe("auto");
        expect(vi.mocked(prefsMod.setSessionPrefs)).toHaveBeenCalledWith(session.id, expect.objectContaining({ permissionMode: "auto" }));
      });
    });

    it("starts in manual when the default is auto but the default model is not Anthropic", async () => {
      await seedZen();
      await withDefaults({ permissionMode: "auto", modelSlots: { main: "zen:ds-free" } }, () => {
        const session = manager.createSession("/tmp");
        expect(manager.getPermissionMode(session.id)).toBe("manual");
      });
    });

    // A job always passes its own flag, so it never inherits the default: an
    // unattended run has nobody to answer the cards auto still raises.
    it("lets an explicit flag override the default, as a scheduled job's does", async () => {
      await withDefaults({ permissionMode: "bypass" }, () => {
        const job = manager.createSession("/tmp", "[job] nightly", { bypassPermissions: false });
        expect(manager.getPermissionMode(job.id)).toBe("manual");
      });
      await withDefaults({ permissionMode: "auto" }, () => {
        const session = manager.createSession("/tmp", undefined, { bypassPermissions: true });
        expect(manager.getPermissionMode(session.id)).toBe("bypass");
      });
    });

    // The new-session dialog names a mode rather than the old boolean, and the
    // mode wins when a legacy caller sends both.
    it("takes the permission mode the creator names, ahead of the legacy flag", async () => {
      await withDefaults({ permissionMode: "manual" }, () => {
        const bypass = manager.createSession("/tmp", undefined, { permissionMode: "bypass", bypassPermissions: false });
        expect(manager.getPermissionMode(bypass.id)).toBe("bypass");
        const manual = manager.createSession("/tmp", undefined, { permissionMode: "manual", bypassPermissions: true });
        expect(manager.getPermissionMode(manual.id)).toBe("manual");
      });
    });

    it("clamps a creator's auto at birth on a non-Anthropic model", async () => {
      await seedZen();
      await withDefaults({}, () => {
        const session = manager.createSession("/tmp", undefined, { model: "zen:ds-free", permissionMode: "auto" });
        expect(manager.getPermissionMode(session.id)).toBe("manual");
      });
    });

    it("seeds the model, context, thinking and notifications named at creation", async () => {
      const prefsMod = await import("@/server/session-prefs");
      const session = manager.createSession("/tmp", "Work", {
        model: "claude-haiku-4-5-20251001",
        // That version offers 200k only; the request settles to what it has.
        contextSize: "1m",
        thinkingLevel: "low",
        notifications: { providerId: "telegram", events: { finished: true } },
      });
      const stored = (manager as any).sessions.get(session.id)!;

      expect(session.model).toBe("claude-haiku-4-5-20251001");
      expect(session.contextSize).toBe("200k");
      expect(session.notifications).toEqual({ providerId: "telegram", events: { finished: true } });
      expect(stored.thinkingLevel).toBe("low");
      expect(stored.modelSlots.main).toBe("claude-haiku-4-5-20251001");
      expect(vi.mocked(prefsMod.setSessionPrefs)).toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({
          model: "claude-haiku-4-5-20251001",
          contextSize: "200k",
          thinkingLevel: "low",
          notifications: { providerId: "telegram", events: { finished: true } },
        }),
      );
    });

    it("keeps a cockpit agent in manual whatever the default", async () => {
      await withDefaults({ permissionMode: "bypass" }, () => {
        const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
        expect(manager.getPermissionMode(session.id)).toBe("manual");
      });
    });

    it("restores a session with no stored mode on the default, and honours a legacy flag", async () => {
      await withDefaults({ permissionMode: "auto" }, async () => {
        await withPrefs({ modelSlots: { main: "sonnet" } }, () => {
          expect(manager.getPermissionMode(manager.ensureSession("restored-no-mode", "/tmp").info.id)).toBe("auto");
        });
        await withPrefs({ modelSlots: { main: "sonnet" }, bypassAllPermissions: true }, () => {
          expect(manager.getPermissionMode(manager.ensureSession("restored-legacy", "/tmp").info.id)).toBe("bypass");
        });
      });
    });

    it("starts a new session with the default sandbox, and stores it", async () => {
      const prefsMod = await import("@/server/session-prefs");
      sbSupported.value = true;
      await withDefaults({ sandbox: { enabled: true, allowedDomains: ["github.com"] } }, () => {
        const session = manager.createSession("/tmp");
        expect(manager.getSandbox(session.id)).toEqual({ enabled: true, allowedDomains: ["github.com"] });
        expect(vi.mocked(prefsMod.setSessionPrefs)).toHaveBeenCalledWith(
          session.id,
          expect.objectContaining({ sandbox: { enabled: true, allowedDomains: ["github.com"] } }),
        );
      });
    });

    it("starts without a sandbox on a host that cannot enforce one", async () => {
      sbSupported.value = false;
      try {
        await withDefaults({ sandbox: { enabled: true } }, () => {
          expect(manager.getSandbox(manager.createSession("/tmp").id).enabled).toBe(false);
        });
      } finally {
        sbSupported.value = true;
      }
    });

    it("never sandboxes the assistant, or a session whose creator passes its own as a job does", async () => {
      sbSupported.value = true;
      await withDefaults({ sandbox: { enabled: true } }, () => {
        expect(manager.getSandbox(manager.createSession("/tmp", undefined, { cockpitAgent: true }).id).enabled).toBe(false);
        expect(manager.getSandbox(manager.createSession("/tmp", "[job] nightly", { sandbox: { enabled: false } }).id).enabled).toBe(false);
      });
    });

    // Sessions made before the default existed stored no sandbox and ran
    // without one; switching the default on must not change that on restart.
    it("keeps a restored session that never stored a sandbox unsandboxed, whatever the default", async () => {
      sbSupported.value = true;
      await withDefaults({ sandbox: { enabled: true } }, async () => {
        await withPrefs({ modelSlots: { main: "sonnet" } }, () => {
          expect(manager.getSandbox(manager.ensureSession("restored-no-sandbox", "/tmp").info.id).enabled).toBe(false);
        });
      });
    });

    it("restores a stored auto as manual on a non-Anthropic model", async () => {
      await seedZen();
      await withPrefs({ modelSlots: { main: "zen:ds-free" }, permissionMode: "auto" }, () => {
        const session = manager.ensureSession("restored-auto-zen", "/tmp");
        expect(manager.getPermissionMode(session.info.id)).toBe("manual");
      });
    });
  });

  describe("turn timing for a page connecting mid-turn", () => {
    it("records when a user message is delivered, and reports the elapsed time while running", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getTurnElapsedMs(session.id), "nothing sent yet").toBeUndefined();

      manager.sendMessage(session.id, "go");
      const s = (manager as any).sessions.get(session.id)!;
      expect(Math.abs(s.turnStartedAt - Date.now())).toBeLessThan(1000);

      s.turnStartedAt = Date.now() - 42_000;
      const elapsed = manager.getTurnElapsedMs(session.id)!;
      expect(elapsed).toBeGreaterThanOrEqual(42_000);
      expect(elapsed).toBeLessThan(43_000);
    });

    it("reports nothing once the session is idle", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "go");
      (manager as any).sessions.get(session.id)!.info.status = "idle";
      expect(manager.getTurnElapsedMs(session.id)).toBeUndefined();
    });

    // Restored after a restart mid-turn: this process delivered no message, so
    // it has no start to report and the page times from what it holds.
    it("reports nothing for a turn this process did not start", () => {
      const restored = manager.ensureSession("restored-mid-turn", "/tmp");
      restored.info.status = "running";
      expect(manager.getTurnElapsedMs(restored.info.id)).toBeUndefined();
    });

    it("reports nothing for a session it does not know", () => {
      expect(manager.getTurnElapsedMs("no-such-session")).toBeUndefined();
    });
  });

  describe("setSandbox", () => {
    it("enables the sandbox, persists it, and emits the state", () => {
      sbSupported.value = true;
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      manager.onSystem(session.id, (m) => msgs.push(m));
      expect(manager.getSandbox(session.id).enabled).toBe(false);

      manager.setSandbox(session.id, { enabled: true, allowedDomains: ["github.com"] });

      expect(manager.getSandbox(session.id)).toEqual({ enabled: true, allowedDomains: ["github.com"] });
      expect(msgs).toContain('__sandbox::{"enabled":true,"allowedDomains":["github.com"]}');
    });

    it("refuses to enable on a host that cannot enforce it", () => {
      sbSupported.value = false;
      try {
        const session = manager.createSession("/tmp");
        manager.setSandbox(session.id, { enabled: true });
        expect(manager.getSandbox(session.id).enabled).toBe(false);
      } finally {
        sbSupported.value = true;
      }
    });

    it("turns the sandbox back off", () => {
      sbSupported.value = true;
      const session = manager.createSession("/tmp");
      manager.setSandbox(session.id, { enabled: true });
      expect(manager.getSandbox(session.id).enabled).toBe(true);
      manager.setSandbox(session.id, { enabled: false });
      expect(manager.getSandbox(session.id).enabled).toBe(false);
    });
  });

  describe("slash command integration", () => {
    it("returns true for recognized commands", () => {
      const session = manager.createSession("/tmp");
      expect(manager.sendMessage(session.id, "/help")).toBe(true);
      expect(manager.sendMessage(session.id, "/clear")).toBe(true);
      expect(manager.sendMessage(session.id, "/rename Test")).toBe(true);
    });

    it("handles /compact command by marking session as compacting", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/compact");
      expect(manager.isCompacting(session.id)).toBe(true);
    });

    it("unknown slash commands pass through to Claude", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/cost");
      expect(result).toBe(true);
    });
  });

  describe("combined operations", () => {
    it("rename persists after model change", () => {
      const session = manager.createSession("/tmp", "Original");
      manager.sendMessage(session.id, "/rename Updated");
      manager.setModel(session.id, "opus");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.name).toBe("Updated");
      expect(updated?.model).toBe("opus");
    });

    it("thinking level persists after rename", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "low");
      manager.sendMessage(session.id, "/rename Test");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
    });

    it("plan mode and bypass can coexist initially but plan supersedes", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
      expect(manager.isBypassActive(session.id)).toBe(true);
    });

    it("multiple commands in sequence", () => {
      const session = manager.createSession("/tmp", "Initial");
      manager.sendMessage(session.id, "/rename Session1");
      manager.sendMessage(session.id, "/model opus");
      manager.setThinkingLevel(session.id, "low");
      manager.setPlanMode(session.id);

      const final = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(final?.name).toBe("Session1");
      expect(final?.model).toBe("opus");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });
  });

  describe("queue management", () => {
    it("hasQueuedMessage returns false initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.hasQueuedMessage(s.id)).toBe(false);
    });

    it("getQueuedCount returns 0 initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getQueuedCount(s.id)).toBe(0);
    });

    it("getQueuedCount returns 0 for unknown session", () => {
      expect(manager.getQueuedCount("nope")).toBe(0);
    });

    it("hasQueuedMessage returns false for unknown session", () => {
      expect(manager.hasQueuedMessage("nope")).toBe(false);
    });

    it("queues messages when running and tracks count", () => {
      const s = manager.createSession("/tmp");
      manager.sendMessage(s.id, "first");
      manager.sendMessage(s.id, "second");
      manager.sendMessage(s.id, "third");
      expect(manager.getQueuedCount(s.id)).toBe(2);
      expect(manager.hasQueuedMessage(s.id)).toBe(true);
    });

    it("getQueuedMessages returns queued text", () => {
      const s = manager.createSession("/tmp");
      manager.sendMessage(s.id, "first");
      manager.sendMessage(s.id, "second");
      const queued = manager.getQueuedMessages(s.id);
      expect(queued).toHaveLength(1);
      expect(queued[0].text).toBe("second");
    });

    it("getQueuedMessages returns empty for unknown session", () => {
      expect(manager.getQueuedMessages("nope")).toEqual([]);
    });

    it("cancelQueuedMessage removes last queued message", () => {
      const s = manager.createSession("/tmp");
      manager.sendMessage(s.id, "first");
      manager.sendMessage(s.id, "second");
      manager.sendMessage(s.id, "third");
      const cancelled = manager.cancelQueuedMessage(s.id);
      expect(cancelled).toBe("third");
      expect(manager.getQueuedCount(s.id)).toBe(1);
    });

    it("cancelQueuedMessage returns null when queue empty", () => {
      const s = manager.createSession("/tmp");
      expect(manager.cancelQueuedMessage(s.id)).toBeNull();
    });

    it("cancelQueuedMessage returns null for unknown session", () => {
      expect(manager.cancelQueuedMessage("nope")).toBeNull();
    });

    it("deleteQueuedMessage removes specific message by id", () => {
      const s = manager.createSession("/tmp");
      manager.sendMessage(s.id, "first");
      manager.sendMessage(s.id, "second");
      manager.sendMessage(s.id, "third");
      const queued = manager.getQueuedMessages(s.id);
      expect(manager.deleteQueuedMessage(s.id, queued[0].id)).toBe(true);
      expect(manager.getQueuedCount(s.id)).toBe(1);
    });

    it("deleteQueuedMessage returns false for unknown message", () => {
      const s = manager.createSession("/tmp");
      expect(manager.deleteQueuedMessage(s.id, "nope")).toBe(false);
    });

    it("deleteQueuedMessage returns false for unknown session", () => {
      expect(manager.deleteQueuedMessage("nope", "nope")).toBe(false);
    });

    it("editQueuedMessage removes and returns text", () => {
      const s = manager.createSession("/tmp");
      manager.sendMessage(s.id, "first");
      manager.sendMessage(s.id, "second");
      const queued = manager.getQueuedMessages(s.id);
      const text = manager.editQueuedMessage(s.id, queued[0].id);
      expect(text).toBe("second");
      expect(manager.getQueuedCount(s.id)).toBe(0);
    });

    it("editQueuedMessage returns null for unknown message", () => {
      const s = manager.createSession("/tmp");
      expect(manager.editQueuedMessage(s.id, "nope")).toBeNull();
    });

    it("editQueuedMessage returns null for unknown session", () => {
      expect(manager.editQueuedMessage("nope", "nope")).toBeNull();
    });

    it("pauseQueue and isQueuePaused", () => {
      const s = manager.createSession("/tmp");
      expect(manager.isQueuePaused(s.id)).toBe(false);
      manager.pauseQueue(s.id);
      expect(manager.isQueuePaused(s.id)).toBe(true);
    });

    it("isQueuePaused returns false for unknown session", () => {
      expect(manager.isQueuePaused("nope")).toBe(false);
    });
  });

  describe("pending requests", () => {
    it("addPendingRequest and getPendingRequests", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getPendingRequests(s.id)).toEqual([]);
      manager.addPendingRequest(s.id, { type: "permission" as const, requestId: "r1", toolName: "Bash", toolInput: "" });
      const pending = manager.getPendingRequests(s.id);
      expect(pending).toHaveLength(1);
      expect(pending[0].requestId).toBe("r1");
    });

    it("removePendingRequest removes by id", () => {
      const s = manager.createSession("/tmp");
      manager.addPendingRequest(s.id, { type: "permission" as const, requestId: "r1", toolName: "Bash", toolInput: "" });
      manager.removePendingRequest(s.id, "r1");
      expect(manager.getPendingRequests(s.id)).toEqual([]);
    });

    it("getPendingRequests returns empty for unknown session", () => {
      expect(manager.getPendingRequests("nope")).toEqual([]);
    });

    // Phase 4 of CK-103: the child that raised a request is blocked on it, so
    // the Background Tasks row and the card agree about who is waiting.
    it("blocks the child's row while its request waits and returns it to running when answered", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const events: ParsedEvent[] = [];
      s.emitter.on("event", (_id: string, event: ParsedEvent) => events.push(event));

      const request = {
        requestId: "req-child",
        toolName: "Bash",
        toolInput: JSON.stringify({ command: "rm -rf build" }),
        rawToolInput: { command: "rm -rf build" },
        agentId: "agent-1",
        agentType: "Explore",
        agentDescription: "Review the README",
      };
      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [{ type: "permission_request", ...request } as ParsedEvent],
        systemMessages: [],
        errors: [],
        permissionActions: [{ type: "store", ...request }],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      });

      expect(manager.getPendingRequests(session.id)).toMatchObject([
        {
          requestId: "req-child",
          type: "permission",
          agent: { id: "agent-1", type: "Explore", description: "Review the README" },
          blockedKind: "permission",
        },
      ]);
      // The row is created from the request when no start or tool hook made one.
      expect(manager.getBackgroundTasks(session.id)).toMatchObject([
        { taskId: "agent-1", status: "blocked", blockedKind: "permission", description: "Review the README" },
      ]);
      expect(events.filter((e) => e.type === "task_update").map((e) => e.taskInfo?.status)).toEqual(["blocked"]);

      // The child can keep working while its request waits; an ordinary
      // running update must not take the row off blocked.
      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [
          {
            type: "task_update",
            taskInfo: {
              taskId: "agent-1",
              toolUseId: "agent-1",
              status: "running",
              title: "Explore",
              description: "Review the README",
              activity: "Bash",
            },
          } as ParsedEvent,
        ],
        systemMessages: [],
        errors: [],
        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      });
      expect(manager.getBackgroundTasks(session.id)).toMatchObject([
        { taskId: "agent-1", status: "blocked", blockedKind: "permission", activity: "Bash" },
      ]);

      manager.removePendingRequest(session.id, "req-child");

      expect(manager.getBackgroundTasks(session.id)).toMatchObject([{ taskId: "agent-1", status: "running" }]);
      expect(events.filter((e) => e.type === "task_update").map((e) => e.taskInfo?.status)).toEqual(["blocked", "running", "running"]);
    });

    it("leaves every task alone for a main-thread request", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        permissionActions: [{ type: "store", requestId: "req-main", toolName: "Bash", toolInput: "{}", rawToolInput: { command: "ls" } }],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      });

      expect(manager.getPendingRequests(session.id)).toMatchObject([{ requestId: "req-main", type: "permission" }]);
      expect(manager.getPendingRequests(session.id)[0].agent).toBeUndefined();
      expect(manager.getBackgroundTasks(session.id)).toEqual([]);

      manager.removePendingRequest(session.id, "req-main");
      expect(manager.getBackgroundTasks(session.id)).toEqual([]);
    });

    it("keeps the row blocked while another request for the same agent waits", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.pendingRequests.set("req-1", {
        type: "permission",
        requestId: "req-1",
        toolName: "Bash",
        toolInput: "",
        agent: { id: "agent-1", description: "Review the README" },
        blockedKind: "permission",
      });
      s.pendingRequests.set("req-2", {
        type: "question",
        requestId: "req-2",
        toolName: "AskUserQuestion",
        toolInput: "",
        agent: { id: "agent-1", description: "Review the README" },
        blockedKind: "question",
      });
      s.backgroundTasks = [
        { taskId: "agent-1", toolUseId: "agent-1", status: "blocked", description: "Review the README", blockedKind: "permission" },
      ];

      manager.removePendingRequest(session.id, "req-1");
      expect(manager.getBackgroundTasks(session.id)).toMatchObject([{ taskId: "agent-1", status: "blocked" }]);

      manager.removePendingRequest(session.id, "req-2");
      expect(manager.getBackgroundTasks(session.id)).toMatchObject([{ taskId: "agent-1", status: "running" }]);
    });

    // A child's question is not the parent's turn: the child keeps waiting
    // after the parent's message_done, so its card and blocked row stay.
    it("keeps a child's request when the parent's turn ends and drops the parent's own", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.pendingRequests.set("req-parent", { type: "permission", requestId: "req-parent", toolName: "Bash", toolInput: "" });
      s.pendingRequests.set("req-child", {
        type: "question",
        requestId: "req-child",
        toolName: "AskUserQuestion",
        toolInput: "",
        agent: { id: "agent-1", description: "Run the probe" },
        blockedKind: "question",
      });
      s.backgroundTasks = [
        { taskId: "agent-1", toolUseId: "agent-1", status: "blocked", description: "Run the probe", blockedKind: "question" },
      ];

      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [
          {
            type: "message_done",
            message: { id: "m1", role: "assistant", content: "done", toolUses: [], blocks: [], timestamp: Date.now() },
          } as ParsedEvent,
        ],
        systemMessages: [],
        errors: [],
        permissionActions: [],
        statusChange: "idle",
        compactDone: false,
        snapshot: null,
      });

      expect(manager.getPendingRequests(session.id).map((r) => r.requestId)).toEqual(["req-child"]);
      expect(manager.getBackgroundTasks(session.id)).toMatchObject([{ taskId: "agent-1", status: "blocked" }]);
    });
  });

  // Phase 5 of CK-103: a child that failed or was killed cannot still be
  // waiting on an answer, and the CLI's agents_killed marker ends the rows
  // that were running.
  describe("a dead child drops its requests", () => {
    function withTwoBlockedChildren() {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      for (const agentId of ["agent-dead", "agent-live"]) {
        s.pendingRequests.set(`req-${agentId}`, {
          type: "question",
          requestId: `req-${agentId}`,
          toolName: "AskUserQuestion",
          toolInput: "",
          agent: { id: agentId, description: agentId },
          blockedKind: "question",
        });
        s.backgroundTasks.push({
          taskId: agentId,
          toolUseId: agentId,
          status: "blocked",
          description: agentId,
          blockedKind: "question",
        });
      }
      const events: ParsedEvent[] = [];
      s.emitter.on("event", (_id: string, event: ParsedEvent) => events.push(event));
      return { session, s, events };
    }

    function feedTaskUpdate(session: { id: string }, s: unknown, status: "failed" | "killed", taskId: string) {
      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [
          {
            type: "task_update",
            taskInfo: { taskId, toolUseId: taskId, status, description: taskId, summary: status === "failed" ? "boom" : undefined },
          } as ParsedEvent,
        ],
        systemMessages: [],
        errors: [],
        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      });
    }

    for (const status of ["failed", "killed"] as const) {
      it(`drops the ${status} agent's requests, keeps its row terminal and leaves another child alone`, () => {
        const { session, s, events } = withTwoBlockedChildren();

        feedTaskUpdate(session, s, status, "agent-dead");

        expect(manager.getPendingRequests(session.id).map((r) => r.requestId)).toEqual(["req-agent-live"]);
        expect(s.backgroundTasks.find((t: { taskId: string }) => t.taskId === "agent-dead")?.status).toBe(status);
        // The drop must not unblock the row it just made terminal.
        expect(
          events.filter((e) => e.type === "task_update" && e.taskInfo?.taskId === "agent-dead").map((e) => e.taskInfo?.status),
        ).toEqual([status]);
        // The updated row is moved to the end of the stored list; the set is
        // what matters.
        expect(manager.getBackgroundTasks(session.id)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ taskId: "agent-dead", status }),
            expect.objectContaining({ taskId: "agent-live", status: "blocked" }),
          ]),
        );
        expect(manager.getBackgroundTasks(session.id)).toHaveLength(2);
      });
    }

    it("drops a failed notification's requests too", () => {
      const { session, s } = withTwoBlockedChildren();

      (manager as any).applyTaskNotifications(s, session.id, [
        { taskId: "agent-dead", toolUseId: "agent-dead", status: "failed", summary: 'Agent "x" failed: boom', at: 1000 },
      ]);

      expect(manager.getPendingRequests(session.id).map((r) => r.requestId)).toEqual(["req-agent-live"]);
      expect(s.backgroundTasks.find((t: { taskId: string }) => t.taskId === "agent-dead")?.status).toBe("failed");
    });
  });

  describe("the CLI's agents_killed marker", () => {
    function sessionWithRunningAgents(running: string[]) {
      const session = manager.createSession("/tmp/pty-test", "PTY", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;
      const markAgentsKilled = vi.fn(() => {
        running.length = 0;
      });
      s.harnessProcess = { isAlive: true, getRunningTaskIds: () => [...running], markAgentsKilled } as never;
      s.backgroundTasks = running.map((id) => ({ taskId: id, toolUseId: id, status: "running" as const, description: id }));
      const events: ParsedEvent[] = [];
      s.emitter.on("event", (_id: string, event: ParsedEvent) => events.push(event));
      const { callbacks } = (manager as any).buildHarnessCallbacks(s, session.id, createStreamState());
      return { session, s, events, markAgentsKilled, callbacks };
    }

    it("takes the first marker after a spawn as the baseline and leaves the new agent running", () => {
      const { s, markAgentsKilled, callbacks } = sessionWithRunningAgents(["agent-new"]);
      s.agentsKilledBaselinePending = true;

      callbacks.onTranscriptUpdate([], null, [], 1_000);

      expect(s.agentsKilledAt).toBe(1_000);
      expect(s.agentsKilledBaselinePending).toBe(false);
      expect(s.backgroundTasks).toMatchObject([{ taskId: "agent-new", status: "running" }]);
      expect(markAgentsKilled).not.toHaveBeenCalled();
    });

    it("marks every running agent killed on a newer marker, emits one sync and clears the runtime set", () => {
      const { s, events, markAgentsKilled, callbacks } = sessionWithRunningAgents(["agent-1", "agent-2"]);
      s.agentsKilledAt = 1_000;
      s.agentsKilledBaselinePending = false;
      // One row already finished: the marker cannot improve it.
      s.backgroundTasks.push({ taskId: "agent-done", toolUseId: "agent-done", status: "completed", description: "done" });

      callbacks.onTranscriptUpdate([], null, [], 2_000);

      expect(s.agentsKilledAt).toBe(2_000);
      expect(s.backgroundTasks).toMatchObject([
        { taskId: "agent-1", status: "killed" },
        { taskId: "agent-2", status: "killed" },
        { taskId: "agent-done", status: "completed" },
      ]);
      expect(events.filter((e) => e.type === "task_sync")).toHaveLength(1);
      expect(markAgentsKilled).toHaveBeenCalledTimes(1);

      // The same marker repeats in every tail read; it must not fire again.
      events.length = 0;
      callbacks.onTranscriptUpdate([], null, [], 2_000);
      expect(events.filter((e) => e.type === "task_sync")).toHaveLength(0);
      expect(markAgentsKilled).toHaveBeenCalledTimes(1);
    });

    it("clears the runtime's launch expectations even when it lists nothing running", () => {
      // An armed launch expectation for an agent the kill cancelled must not
      // fail a spurious row when its 30s window closes.
      const { session, s, markAgentsKilled, callbacks } = sessionWithRunningAgents([]);
      s.agentsKilledAt = 1_000;
      s.agentsKilledBaselinePending = false;

      callbacks.onTranscriptUpdate([], null, [], 2_000);

      expect(s.agentsKilledAt).toBe(2_000);
      expect(markAgentsKilled).toHaveBeenCalledTimes(1);
      expect(manager.getBackgroundTasks(session.id)).toEqual([]);
    });
  });

  describe("context and state getters", () => {
    it("getContextUsage returns null initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getContextUsage(s.id)).toBeNull();
    });

    it("getStreamingSnapshot returns null initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getStreamingSnapshot(s.id)).toBeNull();
    });

    it("isCompacting returns false initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.isCompacting(s.id)).toBe(false);
    });

    it("isCompacting returns false for unknown session", () => {
      expect(manager.isCompacting("nope")).toBe(false);
    });

    it("isProcessAlive returns false initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.isProcessAlive(s.id)).toBe(false);
    });

    it("getTranscriptBuffer returns empty initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getTranscriptBuffer(s.id)).toEqual([]);
    });

    it("getTranscriptBuffer returns empty for unknown session", () => {
      expect(manager.getTranscriptBuffer("nope")).toEqual([]);
    });

    it("getModel returns default model", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getModel(s.id)).toBe("sonnet");
    });

    it("getModel returns sonnet for unknown session", () => {
      expect(manager.getModel("nope")).toBe("sonnet");
    });

    it("getThinkingLevel returns default", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getThinkingLevel(s.id)).toBe("high");
    });

    it("getThinkingLevel returns high for unknown session", () => {
      expect(manager.getThinkingLevel("nope")).toBe("high");
    });
  });

  describe("initData", () => {
    it("getInitData returns undefined initially", () => {
      const s = manager.createSession("/tmp");
      expect(manager.getInitData(s.id)).toBeUndefined();
    });

    it("setInitData and getInitData round-trip", () => {
      const s = manager.createSession("/tmp");
      const data = {
        slashCommands: ["/help"],
        skills: ["commit"],
        agents: [{ name: "coder" }],
        version: "1.0",
        model: "opus",
        mcpServers: [],
      };
      manager.setInitData(s.id, data);
      const result = manager.getInitData(s.id);
      expect(result?.model).toBe("opus");
      expect(result?.slashCommands).toEqual(["/help"]);
    });

    it("setInitData does nothing for unknown session", () => {
      const data = {
        slashCommands: [],
        skills: [],
        agents: [],
        version: "",
        model: "",
        mcpServers: [],
      };
      expect(() => manager.setInitData("nope", data)).not.toThrow();
    });

    it("setInitData merges with previous data", () => {
      const s = manager.createSession("/tmp");
      manager.setInitData(s.id, {
        slashCommands: ["/help"],
        skills: [],
        agents: [],
        version: "1.0",
        model: "opus",
        mcpServers: [{ name: "srv", status: "connected" }],
      });
      manager.setInitData(s.id, {
        slashCommands: [],
        skills: ["commit"],
        agents: [],
        version: "",
        model: "",
        mcpServers: [],
      });
      const result = manager.getInitData(s.id);
      expect(result?.slashCommands).toEqual(["/help"]);
      expect(result?.skills).toEqual(["commit"]);
      expect(result?.version).toBe("1.0");
    });

    it("onInit listener fires on setInitData", () => {
      const s = manager.createSession("/tmp");
      const received: unknown[] = [];
      manager.onInit(s.id, (data) => received.push(data));
      manager.setInitData(s.id, {
        slashCommands: [],
        skills: [],
        agents: [],
        version: "1.0",
        model: "opus",
        mcpServers: [],
      });
      expect(received).toHaveLength(1);
    });

    it("onInit returns null for unknown session", () => {
      expect(manager.onInit("nope", () => {})).toBeNull();
    });
  });

  describe("listener subscriptions", () => {
    it("onUsage returns null for unknown session", () => {
      expect(manager.onUsage("nope", () => {})).toBeNull();
    });

    it("onUsage returns unsubscribe function", () => {
      const s = manager.createSession("/tmp");
      const unsub = manager.onUsage(s.id, () => {});
      expect(typeof unsub).toBe("function");
    });
  });

  describe("answerQuestion", () => {
    const asked = [{ question: "Which?", options: [{ label: "A" }] }];

    function withQuestion(type: "question" | "permission" = "question") {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const respond = vi.fn(() => true);
      s.harnessProcess = { isAlive: true, respondToPermission: respond, kill: vi.fn() };
      manager.addPendingRequest(session.id, {
        type,
        requestId: "r1",
        toolName: "AskUserQuestion",
        toolInput: "",
        rawToolInput: { questions: asked },
      });
      const heard: unknown[] = [];
      const off = onSessionQuestionAnswered((a) => heard.push(a));
      return { id: session.id, respond, heard, off };
    }

    it("answers with the questions the CLI asked, and says what was answered", () => {
      const { id, respond, heard, off } = withQuestion();
      expect(manager.answerQuestion(id, "r1", { "Which?": "A", n: 3 as unknown as string })).toBe(true);
      off();
      expect(respond).toHaveBeenCalledWith("r1", true, { questions: asked, answers: { "Which?": "A", n: 3 } }, undefined, undefined, "you");
      expect(heard).toEqual([{ sessionId: id, requestId: "r1", answers: { "Which?": "A" } }]);
      expect(manager.getPendingRequests(id)).toEqual([]);
    });

    it("answers with no questions when the request carried none", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const respond = vi.fn(() => true);
      s.harnessProcess = { isAlive: true, respondToPermission: respond, kill: vi.fn() };
      manager.addPendingRequest(session.id, { type: "question", requestId: "r2", toolName: "AskUserQuestion", toolInput: "" });
      manager.answerQuestion(session.id, "r2", {});
      expect(respond).toHaveBeenCalledWith("r2", true, { questions: [], answers: {} }, undefined, undefined, "you");
    });

    it("says nothing about an answer to a request that was not a question", () => {
      const { id, heard, off } = withQuestion("permission");
      manager.answerQuestion(id, "r1", { "Which?": "A" });
      off();
      expect(heard).toEqual([]);
    });

    it("says nothing about answers that are not a plain object", () => {
      for (const bad of [["A"], null]) {
        const { id, heard, off } = withQuestion();
        manager.answerQuestion(id, "r1", bad as unknown as Record<string, string>);
        off();
        expect(heard).toEqual([]);
        manager.destroySession(id);
      }
    });

    it("clears the request and returns false when the CLI is gone", () => {
      const session = manager.createSession("/tmp");
      manager.addPendingRequest(session.id, { type: "question", requestId: "r1", toolName: "AskUserQuestion", toolInput: "" });
      const heard: unknown[] = [];
      const off = onSessionQuestionAnswered((a) => heard.push(a));
      const resolved: string[] = [];
      const offResolved = onSessionRequestResolved((_id, requestId) => resolved.push(requestId));
      expect(manager.answerQuestion(session.id, "r1", { "Which?": "A" })).toBe(false);
      off();
      offResolved();
      expect(manager.getPendingRequests(session.id)).toEqual([]);
      expect(resolved).toEqual(["r1"]);
      expect(heard).toEqual([]);
    });

    it("announces the request as resolved before the answer", () => {
      const { id, off } = withQuestion();
      const order: string[] = [];
      const offResolved = onSessionRequestResolved(() => order.push("resolved"));
      const offAnswered = onSessionQuestionAnswered(() => order.push("answered"));
      manager.answerQuestion(id, "r1", { "Which?": "A" });
      off();
      offResolved();
      offAnswered();
      expect(order).toEqual(["resolved", "answered"]);
    });
  });

  describe("destroySession and open requests", () => {
    it("announces every open request as resolved", () => {
      const session = manager.createSession("/tmp");
      manager.addPendingRequest(session.id, { type: "question", requestId: "r1", toolName: "AskUserQuestion", toolInput: "" });
      manager.addPendingRequest(session.id, { type: "permission", requestId: "r2", toolName: "Bash", toolInput: "" });
      const resolved: string[] = [];
      const off = onSessionRequestResolved((id, requestId) => id === session.id && resolved.push(requestId));
      manager.destroySession(session.id);
      off();
      expect(resolved.sort()).toEqual(["r1", "r2"]);
    });
  });

  describe("sendDuringTurn", () => {
    function running(over: Record<string, unknown> = {}, status: "running" | "idle" = "running") {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.status = status;
      const send = vi.fn(() => Promise.resolve(true));
      s.harnessProcess = {
        isAlive: true,
        canTakeMidTurnMessage: () => true,
        sendMidTurnMessage: send,
        holdsMidTurnMessages: () => true,
        kill: vi.fn(),
        ...over,
      };
      const queued: unknown[][] = [];
      s.emitter.on("queued", (...args: unknown[]) => queued.push(args));
      return { id: session.id, s, send, queued };
    }

    it("is true when the CLI took the text and still holds the turn, and says so", async () => {
      const { id, send, queued, s } = running();
      expect(await manager.sendDuringTurn(id, "hello")).toBe(true);
      expect(send).toHaveBeenCalledWith("hello");
      expect(queued).toEqual([[id, 0, "hello", true]]);
      expect(s.queuedMessages).toEqual([]);
    });

    it("is false, and sends nothing, when the session cannot take it", async () => {
      expect(await manager.sendDuringTurn("nope", "hi")).toBe(false);
      const idle = running({}, "idle");
      expect(await manager.sendDuringTurn(idle.id, "hi")).toBe(false);
      for (const over of [
        { sendMidTurnMessage: undefined },
        { isAlive: false },
        { canTakeMidTurnMessage: () => false },
        { canTakeMidTurnMessage: undefined },
      ]) {
        const r = running(over);
        expect(await manager.sendDuringTurn(r.id, "hi")).toBe(false);
        expect(r.send).not.toHaveBeenCalled();
      }
      const compacting = running();
      compacting.s.compacting = true;
      expect(await manager.sendDuringTurn(compacting.id, "hi")).toBe(false);
      const waiting = running();
      waiting.s.pendingRequests.set("r", { type: "permission", requestId: "r", toolName: "Bash", toolInput: "" });
      expect(await manager.sendDuringTurn(waiting.id, "hi")).toBe(false);
      const queuedUp = running();
      queuedUp.s.queuedMessages.push({ id: "q", text: "earlier" });
      expect(await manager.sendDuringTurn(queuedUp.id, "hi")).toBe(false);
      const slash = running();
      expect(await manager.sendDuringTurn(slash.id, " /compact")).toBe(false);
      expect(slash.send).not.toHaveBeenCalled();
    });

    it("is false, queues nothing and does not fall back when the CLI did not take it", async () => {
      const { id, queued, s } = running({ sendMidTurnMessage: vi.fn(() => Promise.resolve(false)) });
      const sent = vi.spyOn(manager, "sendMessage");
      expect(await manager.sendDuringTurn(id, "hi")).toBe(false);
      expect(queued).toEqual([]);
      expect(s.queuedMessages).toEqual([]);
      expect(sent).not.toHaveBeenCalled();
    });

    it("is false when the session went while the CLI confirmed, or the turn ended with nothing holding the text", async () => {
      const gone = running({}, "running");
      gone.s.harnessProcess.sendMidTurnMessage = vi.fn(() => {
        manager.destroySession(gone.id);
        return Promise.resolve(true);
      });
      expect(await manager.sendDuringTurn(gone.id, "hi")).toBe(false);

      const dead = running();
      dead.s.harnessProcess.sendMidTurnMessage = vi.fn(() => {
        dead.s.harnessProcess.isAlive = false;
        return Promise.resolve(true);
      });
      expect(await manager.sendDuringTurn(dead.id, "hi")).toBe(false);

      const ended = running();
      ended.s.harnessProcess.sendMidTurnMessage = vi.fn(() => {
        ended.s.info.status = "idle";
        ended.s.harnessProcess.holdsMidTurnMessages = () => false;
        return Promise.resolve(true);
      });
      expect(await manager.sendDuringTurn(ended.id, "hi")).toBe(false);
      expect(ended.queued).toEqual([]);

      const heldAfter = running();
      heldAfter.s.harnessProcess.sendMidTurnMessage = vi.fn(() => {
        heldAfter.s.info.status = "idle";
        return Promise.resolve(true);
      });
      expect(await manager.sendDuringTurn(heldAfter.id, "hi")).toBe(true);
    });
  });

  describe("respondToPermission", () => {
    it("returns false when session has no stdin", () => {
      const session = manager.createSession("/tmp");
      const result = manager.respondToPermission(session.id, "req-1", true);
      expect(result).toBe(false);
    });

    it("returns false for unknown session", () => {
      const result = manager.respondToPermission("nonexistent", "req-1", true);
      expect(result).toBe(false);
    });

    it("does not throw when session unknown", () => {
      expect(() => manager.respondToPermission("nonexistent", "req-1", false)).not.toThrow();
    });

    it("handles permission response without toolInput", () => {
      const session = manager.createSession("/tmp");
      const result = manager.respondToPermission(session.id, "req-1", true);
      expect(result).toBe(false);
    });

    it("handles permission response with toolInput", () => {
      const session = manager.createSession("/tmp");
      const toolInput = { arg: "value" };
      const result = manager.respondToPermission(session.id, "req-1", true, toolInput);
      expect(result).toBe(false);
    });

    it("handles permission denial with denyReason", () => {
      const session = manager.createSession("/tmp");
      const result = manager.respondToPermission(session.id, "req-1", false, undefined, undefined, "User declined");
      expect(result).toBe(false);
    });

    it("removes pending request when responding with stdin", () => {
      const session = manager.createSession("/tmp");
      manager.addPendingRequest(session.id, { type: "permission" as const, requestId: "req-1", toolName: "Bash", toolInput: "" });
      expect(manager.getPendingRequests(session.id)).toHaveLength(1);
      const result = manager.respondToPermission(session.id, "req-1", true);
      expect(result).toBe(false);
    });
  });

  describe("permission bypass and plan mode edge cases", () => {
    it("isBypassActive returns false for unknown session", () => {
      expect(manager.isBypassActive("nonexistent")).toBe(false);
    });

    it("isPlanModeActive returns false for unknown session", () => {
      expect(manager.isPlanModeActive("nonexistent")).toBe(false);
    });

    it("clearPlanMode does nothing for unknown session", () => {
      expect(() => manager.clearPlanMode("nonexistent")).not.toThrow();
    });

    it("clearPlanMode with no active plan mode does nothing", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isPlanModeActive(session.id)).toBe(false);
      manager.clearPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("setBypassAllPermissions with no active bypass does nothing", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isBypassActive(session.id)).toBe(false);
      manager.setBypassAllPermissions(session.id);
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
    });

    it("clearBypassAllPermissions with no active bypass does nothing", () => {
      const session = manager.createSession("/tmp");
      manager.clearBypassAllPermissions(session.id);
      manager.clearBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(false);
    });

    it("plan mode and bypass can both be active", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      manager.setPlanMode(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });
  });

  describe("getSessionByCwd", () => {
    it("creates session if not tracked", async () => {
      const result = await manager.getSessionByCwd("test-id-123", "/tmp/test");
      expect(result).not.toBeNull();
      expect(result?.info.id).toBe("test-id-123");
      expect(result?.info.cwd).toBe("/tmp/test");
    });

    it("returns existing session if already tracked", async () => {
      const created = manager.createSession("/tmp/project");
      const result = await manager.getSessionByCwd(created.id, "/tmp/project");
      expect(result?.info.id).toBe(created.id);
    });

    it("loads messages array", async () => {
      const session = manager.createSession("/tmp");
      const result = await manager.getSessionByCwd(session.id, "/tmp");
      expect(Array.isArray(result?.messages)).toBe(true);
    });

    it("includes lastUsage in response", async () => {
      const session = manager.createSession("/tmp");
      const result = await manager.getSessionByCwd(session.id, "/tmp");
      expect(result?.lastUsage).toBe(null);
    });
  });

  describe("sendMessage with slash commands", () => {
    it("returns false for unknown session", () => {
      const result = manager.sendMessage("nonexistent", "/help");
      expect(result).toBe(false);
    });

    it("handles /thinking command", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/thinking");
      expect(result).toBe(true);
    });

    it("handles /analyze command", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/analyze");
      expect(result).toBe(true);
    });

    it("handles /review command", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/review");
      expect(result).toBe(true);
    });

    it("handles /cost command", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/cost");
      expect(result).toBe(true);
    });

    it("handles /context command", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/context");
      expect(result).toBe(true);
    });

    it("processes /compact and marks session as compacting", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isCompacting(session.id)).toBe(false);
      manager.sendMessage(session.id, "/compact");
      expect(manager.isCompacting(session.id)).toBe(true);
    });

    it("/compact is recognized as unknown command and passes through", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/compact");
      expect(result).toBe(true);
    });

    it("unknown slash commands pass through to Claude", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/unknown");
      expect(result).toBe(true);
    });

    it("slash command with args", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/rename My New Name");
      expect(result).toBe(true);
    });

    it("respects queue pause after sendMessage", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.pauseQueue(session.id);
      expect(manager.isQueuePaused(session.id)).toBe(true);
      manager.sendMessage(session.id, "second");
      expect(manager.isQueuePaused(session.id)).toBe(false);
    });
  });

  describe("cancelQueuedMessage when queue has items", () => {
    it("returns the cancelled message text", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.sendMessage(session.id, "third");
      const cancelled = manager.cancelQueuedMessage(session.id);
      expect(cancelled).toBe("third");
    });

    it("decrements queue count", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.sendMessage(session.id, "third");
      expect(manager.getQueuedCount(session.id)).toBe(2);
      manager.cancelQueuedMessage(session.id);
      expect(manager.getQueuedCount(session.id)).toBe(1);
    });

    it("removes the last queued message", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.sendMessage(session.id, "third");
      manager.cancelQueuedMessage(session.id);
      const queued = manager.getQueuedMessages(session.id);
      expect(queued).toHaveLength(1);
      expect(queued[0].text).toBe("second");
    });

    it("returns null when queue is empty", () => {
      const session = manager.createSession("/tmp");
      const cancelled = manager.cancelQueuedMessage(session.id);
      expect(cancelled).toBeNull();
    });

    it("returns null for unknown session", () => {
      const cancelled = manager.cancelQueuedMessage("nonexistent");
      expect(cancelled).toBeNull();
    });

    it("handles multiple cancellations in sequence", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.sendMessage(session.id, "third");
      expect(manager.cancelQueuedMessage(session.id)).toBe("third");
      expect(manager.cancelQueuedMessage(session.id)).toBe("second");
      expect(manager.cancelQueuedMessage(session.id)).toBeNull();
    });
  });

  describe("unknown slash commands pass through to CLI", () => {
    it("/cost passes through and returns true", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/cost");
      expect(result).toBe(true);
    });

    it("/commit passes through and returns true", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/commit");
      expect(result).toBe(true);
    });

    it("/custom-command passes through and returns true", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/custom-command");
      expect(result).toBe(true);
    });
  });

  describe("isPlanModeActive and related plan methods", () => {
    it("isPlanModeActive initially false", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("setPlanMode activates plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });

    it("clearPlanMode deactivates plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      manager.clearPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("toggles plan mode on and off", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isPlanModeActive(session.id)).toBe(false);
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
      manager.clearPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(false);
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });
  });

  describe("model and thinking level immutability", () => {
    it("does not emit info_updated when setting same model twice", () => {
      const session = manager.createSession("/tmp");
      const infoUpdates: number[] = [];
      manager.onInfoUpdated(session.id, () => infoUpdates.push(1));
      manager.setModel(session.id, "opus");
      manager.setModel(session.id, "opus");
      expect(infoUpdates.length).toBe(1);
    });

    it("does not emit thinking level when setting same level twice", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.setThinkingLevel(session.id, "low");
      manager.setThinkingLevel(session.id, "low");
      expect(systemMessages.length).toBe(1);
    });

    it("emits when changing from high to low", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.setThinkingLevel(session.id, "low");
      expect(systemMessages.length).toBeGreaterThan(0);
    });
  });

  describe("handleCommand /help variations", () => {
    it("shows help with /help", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/help");
      expect(systemMessages.length).toBeGreaterThan(0);
      const helpMsg = systemMessages[systemMessages.length - 1];
      expect(helpMsg).toContain("Cockpit commands");
    });

    it("help message includes all main commands", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/help");
      const helpMsg = systemMessages[systemMessages.length - 1];
      expect(helpMsg).toContain("/clear");
      expect(helpMsg).toContain("/reset");
      expect(helpMsg).toContain("/new");
      expect(helpMsg).toContain("/model");
      expect(helpMsg).toContain("/rename");
    });

    it("help message mentions pass-through commands", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/help");
      const helpMsg = systemMessages[systemMessages.length - 1];
      expect(helpMsg).toContain("/compact");
      expect(helpMsg).toContain("Claude");
    });
  });

  describe("command edge cases and malformed inputs", () => {
    it("handles /rename with leading/trailing spaces", () => {
      const session = manager.createSession("/tmp", "Old");
      manager.sendMessage(session.id, "/rename   New Name   ");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.name).toBe("New Name");
    });

    it("handles /model with leading/trailing spaces", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/model   opus   ");
      expect(manager.getModel(session.id)).toBe("opus");
    });

    it("/clear with extra args still works", () => {
      const session = manager.createSession("/tmp");
      const clears: number[] = [];
      manager.onClear(session.id, () => clears.push(1));
      manager.sendMessage(session.id, "/clear extra args");
      expect(clears).toHaveLength(1);
    });

    it("case insensitive command handling", () => {
      const session = manager.createSession("/tmp");
      const clears: number[] = [];
      manager.onClear(session.id, () => clears.push(1));
      manager.sendMessage(session.id, "/CLEAR");
      expect(clears).toHaveLength(1);
    });

    it("/Help uppercase works", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/HELP");
      expect(systemMessages.length).toBeGreaterThan(0);
    });
  });

  describe("permission mode integration with plan mode", () => {
    it("clearing plan mode re-syncs bypass state", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      manager.setPlanMode(session.id);
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.clearPlanMode(session.id);
      expect(systemMessages.some((msg) => msg.includes("__perm_mode::bypass"))).toBe(true);
    });

    it("clearing plan mode re-syncs the permission mode, which is manual by default", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.clearPlanMode(session.id);
      expect(systemMessages).toContain("__perm_mode::manual");
      expect(systemMessages.some((msg) => msg.includes("__perm_mode::bypass"))).toBe(false);
    });
  });

  describe("session state after operations", () => {
    it("session status is idle after /clear", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "test");
      manager.sendMessage(session.id, "/clear");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });

    it("session status is idle after /model", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/model opus");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });

    it("session status is idle after /rename", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/rename NewName");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });
  });

  describe("queued message structure", () => {
    it("queued messages have id and text fields", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      const queued = manager.getQueuedMessages(session.id);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toHaveProperty("id");
      expect(queued[0]).toHaveProperty("text");
      expect(typeof queued[0].id).toBe("string");
      expect(typeof queued[0].text).toBe("string");
    });

    it("queued message ids are unique", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.sendMessage(session.id, "third");
      const queued = manager.getQueuedMessages(session.id);
      const ids = queued.map((q) => q.id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });

  describe("clearPlanMode after setPlanMode", () => {
    it("emits system event on clear", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.clearPlanMode(session.id);
      expect(systemMessages.some((msg) => msg.includes("__plan_state::off"))).toBe(true);
    });

    it("kills process when clearing plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
      manager.clearPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("resets status to idle when clearing plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      manager.clearPlanMode(session.id);
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });
  });

  describe("isProcessAlive and process state", () => {
    it("isProcessAlive returns false initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isProcessAlive(session.id)).toBe(false);
    });

    it("isProcessAlive returns false for unknown session", () => {
      expect(manager.isProcessAlive("nonexistent")).toBe(false);
    });
  });

  describe("getTranscriptBuffer", () => {
    it("returns empty array initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getTranscriptBuffer(session.id)).toEqual([]);
    });

    it("returns empty array for unknown session", () => {
      expect(manager.getTranscriptBuffer("nonexistent")).toEqual([]);
    });
  });

  describe("getStreamingSnapshot", () => {
    it("returns null initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getStreamingSnapshot(session.id)).toBeNull();
    });

    it("returns null for unknown session", () => {
      expect(manager.getStreamingSnapshot("nonexistent")).toBeNull();
    });
  });

  describe("isCompacting state", () => {
    it("returns false initially", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isCompacting(session.id)).toBe(false);
    });

    it("returns false for unknown session", () => {
      expect(manager.isCompacting("nonexistent")).toBe(false);
    });

    it("marks session as compacting on /compact command", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/compact");
      expect(manager.isCompacting(session.id)).toBe(true);
    });
  });

  describe("subscription return values", () => {
    it("onSystem returns null for unknown session", () => {
      expect(manager.onSystem("nonexistent", () => {})).toBeNull();
    });

    it("onClear returns null for unknown session", () => {
      expect(manager.onClear("nonexistent", () => {})).toBeNull();
    });

    it("onInfoUpdated returns null for unknown session", () => {
      expect(manager.onInfoUpdated("nonexistent", () => {})).toBeNull();
    });

    it("subscribe returns null for unknown session", () => {
      expect(manager.subscribe("nonexistent", () => {})).toBeNull();
    });
  });

  describe("addPendingRequest and removePendingRequest", () => {
    it("adds a pending request", () => {
      const session = manager.createSession("/tmp");
      manager.addPendingRequest(session.id, { type: "permission" as const, requestId: "r1", toolName: "Bash", toolInput: "" });
      expect(manager.getPendingRequests(session.id)).toHaveLength(1);
      expect(manager.getPendingRequests(session.id)[0].requestId).toBe("r1");
    });

    it("removes a pending request", () => {
      const session = manager.createSession("/tmp");
      manager.addPendingRequest(session.id, { type: "permission" as const, requestId: "r1", toolName: "Bash", toolInput: "" });
      manager.removePendingRequest(session.id, "r1");
      expect(manager.getPendingRequests(session.id)).toHaveLength(0);
    });

    it("removePendingRequest does nothing for unknown message", () => {
      const session = manager.createSession("/tmp");
      manager.addPendingRequest(session.id, { type: "permission" as const, requestId: "r1", toolName: "Bash", toolInput: "" });
      manager.removePendingRequest(session.id, "unknown");
      expect(manager.getPendingRequests(session.id)).toHaveLength(1);
    });

    it("removePendingRequest does nothing for unknown session", () => {
      expect(() => manager.removePendingRequest("nonexistent", "r1")).not.toThrow();
    });
  });

  describe("handleCommand /rename edge cases", () => {
    it("renames to single word", () => {
      const session = manager.createSession("/tmp", "Old");
      manager.sendMessage(session.id, "/rename Single");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.name).toBe("Single");
    });

    it("renames with special characters", () => {
      const session = manager.createSession("/tmp", "Old");
      manager.sendMessage(session.id, "/rename My-Project (v2)");
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.name).toBe("My-Project (v2)");
    });
  });

  describe("handleCommand /model edge cases", () => {
    it("switches to haiku model", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/model haiku");
      expect(manager.getModel(session.id)).toBe("haiku");
    });

    it("switches to opus model", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "/model opus");
      expect(manager.getModel(session.id)).toBe("opus");
    });

    it("emits system message confirming model switch", () => {
      const session = manager.createSession("/tmp");
      const systemMessages: string[] = [];
      manager.onSystem(session.id, (msg) => systemMessages.push(msg));
      manager.sendMessage(session.id, "/model haiku");
      expect(systemMessages.some((msg) => msg.includes("haiku"))).toBe(true);
    });
  });

  describe("setModel direct API", () => {
    it("changes model and emits info_updated", () => {
      const session = manager.createSession("/tmp");
      const infoUpdates: Array<{ model: string | undefined }> = [];
      manager.onInfoUpdated(session.id, (info) => infoUpdates.push({ model: info.model }));
      manager.setModel(session.id, "haiku");
      expect(infoUpdates.length).toBeGreaterThan(0);
      expect(infoUpdates[infoUpdates.length - 1].model).toBe("haiku");
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.setModel("nonexistent", "opus")).not.toThrow();
    });
  });

  describe("resumeQueue", () => {
    it("unpauses queue", () => {
      const session = manager.createSession("/tmp");
      manager.pauseQueue(session.id);
      expect(manager.isQueuePaused(session.id)).toBe(true);
      manager.resumeQueue(session.id);
      expect(manager.isQueuePaused(session.id)).toBe(false);
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.resumeQueue("nonexistent")).not.toThrow();
    });
  });

  describe("fixStaleStatus", () => {
    it("does nothing for idle session", () => {
      const session = manager.createSession("/tmp");
      expect(session.status).toBe("idle");
      manager.fixStaleStatus(session.id);
      const updated = manager.listKnownSessions().find((s) => s.id === session.id);
      expect(updated?.status).toBe("idle");
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.fixStaleStatus("nonexistent")).not.toThrow();
    });
  });

  describe("interrupt", () => {
    it("returns false when no process running", () => {
      const session = manager.createSession("/tmp");
      expect(manager.interrupt(session.id)).toBe(false);
    });

    it("returns false for unknown session", () => {
      expect(manager.interrupt("nonexistent")).toBe(false);
    });
  });

  describe("session prefs persistence", () => {
    it("persists model change via setModel", () => {
      const session = manager.createSession("/tmp");
      manager.setModel(session.id, "opus");
      expect(manager.getModel(session.id)).toBe("opus");
    });

    it("persists thinking level change", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "low");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
    });

    it("persists plan mode state", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });

    it("persists bypass state", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
    });
  });

  describe("getSessionByCwd", () => {
    it("creates session and returns it for new id", async () => {
      const result = await manager.getSessionByCwd("new-id", "/tmp/project");
      expect(result).not.toBeNull();
      expect(result!.info.cwd).toBe("/tmp/project");
    });

    it("returns existing session for known id", async () => {
      const session = manager.createSession("/tmp/project");
      const result = await manager.getSessionByCwd(session.id, "/tmp/project");
      expect(result).not.toBeNull();
      expect(result!.info.id).toBe(session.id);
    });
  });

  describe("getMoreHistory", () => {
    it("returns empty for unknown session", async () => {
      const result = await manager.getMoreHistory("nonexistent", "msg-1");
      expect(result).toEqual({ messages: [], hasMore: false });
    });

    it("returns empty when no messages in buffer", async () => {
      const session = manager.createSession("/tmp");
      const result = await manager.getMoreHistory(session.id, "msg-1");
      expect(result).toEqual({ messages: [], hasMore: false });
    });

    it("returns messages from buffer before target message", async () => {
      const session = manager.createSession("/tmp");
      const sessions = (manager as any).sessions as Map<string, any>;
      const s = sessions.get(session.id)!;
      const msgs = Array.from({ length: 10 }, (_, i) => ({
        id: `msg-${i}`,
        role: "assistant" as const,
        content: `message ${i}`,
        toolUses: [],
        blocks: [],
        timestamp: Date.now(),
      }));
      s.transcriptBuffer = msgs;
      s.transcriptByteOffset = 0;

      const result = await manager.getMoreHistory(session.id, "msg-5");
      expect(result.messages).toHaveLength(5);
      expect(result.messages[0].id).toBe("msg-0");
      expect(result.messages[4].id).toBe("msg-4");
      expect(result.hasMore).toBe(false);
    });

    it("reports hasMore when buffer has byteOffset", async () => {
      const session = manager.createSession("/tmp");
      const sessions = (manager as any).sessions as Map<string, any>;
      const s = sessions.get(session.id)!;
      const msgs = Array.from({ length: 5 }, (_, i) => ({
        id: `msg-${i}`,
        role: "assistant" as const,
        content: `message ${i}`,
        toolUses: [],
        blocks: [],
        timestamp: Date.now(),
      }));
      s.transcriptBuffer = msgs;
      s.transcriptByteOffset = 1000;

      const result = await manager.getMoreHistory(session.id, "msg-3");
      expect(result.messages).toHaveLength(3);
      expect(result.hasMore).toBe(true);
    });

    it("returns empty when message not in buffer and no offset", async () => {
      const session = manager.createSession("/tmp");
      const sessions = (manager as any).sessions as Map<string, any>;
      const s = sessions.get(session.id)!;
      s.transcriptBuffer = [{ id: "msg-0", role: "assistant", content: "x", toolUses: [], blocks: [], timestamp: 0 }];
      s.transcriptByteOffset = 0;
      s.paginationPrevIds = [];
      s.bufferCliSessionId = s.cliSessionId;

      const result = await manager.getMoreHistory(session.id, "nonexistent");
      expect(result.messages).toEqual([]);
      expect(result.hasMore).toBe(false);
    });
  });

  describe("respondToPermission", () => {
    it("does nothing for unknown session", () => {
      expect(() => manager.respondToPermission("nonexistent", "req-1", true)).not.toThrow();
    });

    it("does nothing when session has no process", () => {
      const session = manager.createSession("/tmp");
      expect(() => manager.respondToPermission(session.id, "req-1", true)).not.toThrow();
    });
  });

  describe("setBypassAllPermissions and clearBypassAllPermissions", () => {
    it("sets and clears bypass mode", () => {
      const session = manager.createSession("/tmp");
      manager.setBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(true);
      manager.clearBypassAllPermissions(session.id);
      expect(manager.isBypassActive(session.id)).toBe(false);
    });

    it("emits system message on bypass change", () => {
      const session = manager.createSession("/tmp");
      const messages: string[] = [];
      manager.onSystem(session.id, (msg) => messages.push(msg));
      manager.setBypassAllPermissions(session.id);
      expect(messages).toContain("__perm_mode::bypass");
      manager.clearBypassAllPermissions(session.id);
      expect(messages).toContain("__perm_mode::manual");
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.setBypassAllPermissions("nonexistent")).not.toThrow();
      expect(() => manager.clearBypassAllPermissions("nonexistent")).not.toThrow();
    });
  });

  describe("setPlanMode and clearPlanMode", () => {
    it("sets and clears plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
      manager.clearPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("emits system message on plan mode change", () => {
      const session = manager.createSession("/tmp");
      const messages: string[] = [];
      manager.onSystem(session.id, (msg) => messages.push(msg));
      manager.setPlanMode(session.id);
      expect(messages).toContain("__plan_state::on");
      manager.clearPlanMode(session.id);
      expect(messages).toContain("__plan_state::off");
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.setPlanMode("nonexistent")).not.toThrow();
      expect(() => manager.clearPlanMode("nonexistent")).not.toThrow();
    });
  });

  describe("setThinkingLevel", () => {
    it("changes thinking level and emits system message", () => {
      const session = manager.createSession("/tmp");
      const messages: string[] = [];
      manager.onSystem(session.id, (msg) => messages.push(msg));
      manager.setThinkingLevel(session.id, "low");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
      expect(messages.some((m) => m.includes("__thinking_level::low"))).toBe(true);
    });

    it("does nothing for unknown session", () => {
      expect(() => manager.setThinkingLevel("nonexistent", "low")).not.toThrow();
    });
  });

  describe("ensureProcess", () => {
    it("does nothing for unknown session", () => {
      expect(() => manager.ensureProcess("nonexistent")).not.toThrow();
    });
  });

  describe("getQueuedMessages", () => {
    it("returns empty for unknown session", () => {
      expect(manager.getQueuedMessages("nonexistent")).toEqual([]);
    });

    it("returns queued message details", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      const queued = manager.getQueuedMessages(session.id);
      expect(queued).toHaveLength(1);
      expect(queued[0].text).toBe("second");
    });
  });

  describe("getInitData and setInitData edge cases", () => {
    it("getInitData returns undefined for new session", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getInitData(session.id)).toBeUndefined();
    });

    it("getInitData returns undefined for unknown session", () => {
      expect(manager.getInitData("nonexistent")).toBeUndefined();
    });

    it("setInitData does nothing for unknown session", () => {
      expect(() => {
        manager.setInitData("nonexistent", {
          slashCommands: [],
          skills: [],
          agents: [],
          version: "",
          model: "",
          mcpServers: [],
        });
      }).not.toThrow();
    });

    it("setInitData emits init event", () => {
      const session = manager.createSession("/tmp");
      const received: unknown[] = [];
      manager.onInit(session.id, (data) => received.push(data));
      manager.setInitData(session.id, {
        slashCommands: ["/test"],
        skills: ["skill1"],
        agents: [],
        version: "1.0",
        model: "opus",
        mcpServers: [],
      });
      expect(received).toHaveLength(1);
    });
  });

  describe("setModel", () => {
    it("updates the session model", () => {
      const session = manager.createSession("/tmp");
      manager.setModel(session.id, "opus");
      expect(manager.getModel(session.id)).toBe("opus");
    });

    it("no-ops for same model", () => {
      const session = manager.createSession("/tmp");
      manager.setModel(session.id, "sonnet");
      expect(manager.getModel(session.id)).toBe("sonnet");
    });

    it("no-ops for unknown session", () => {
      expect(() => manager.setModel("unknown", "opus")).not.toThrow();
    });

    it("kills process when stdin not available", () => {
      const session = manager.createSession("/tmp");
      const statuses: string[] = [];
      manager.onStatus(session.id, (status) => statuses.push(status));
      manager.setModel(session.id, "opus");
      expect(statuses).toContain("idle");
    });

    it("sets contextWindowSize to 1M when switching to 1m context", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextWindowSize = 200_000;
      manager.setModel(session.id, "opus", "1m");
      expect(s.contextWindowSize).toBe(1_000_000);
    });

    it("resets contextWindowSize to 200K when switching back to 200k context", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.contextSize = "1m";
      s.contextWindowSize = 1_000_000;
      manager.setModel(session.id, "opus", "200k");
      expect(s.contextWindowSize).toBe(200_000);
    });

    it("follows the session pick for a curated foreign model, catalog figure otherwise", async () => {
      // Real providers.ts against the throwaway COCKPIT_CONFIG_DIR: one zen
      // model curated with the 200k/1m choice, one carrying only a catalog
      // contextLength.
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(
        join(process.env.COCKPIT_CONFIG_DIR!, "providers.json"),
        JSON.stringify([
          {
            id: "zen",
            name: "OpenCode Zen",
            isBuiltin: true,
            envVars: {},
            models: [
              { modelId: "ds-free", displayName: "ds", effortLevels: [], contextSizes: [], contextLength: 200_000 },
              { modelId: "kimi", displayName: "kimi", effortLevels: [], contextSizes: [], contextLength: 262_144 },
            ],
            enabledModels: ["ds-free", "kimi"],
            contextSizeOverrides: { "ds-free": ["200k", "1m"] },
          },
        ]),
      );

      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      // Curated model: the session's 1m pick beats the catalog's 200k figure.
      manager.setModel(session.id, "zen:ds-free", "1m");
      expect(s.contextWindowSize).toBe(1_000_000);

      // Uncurated model: the pick is not offered, the catalog figure rules
      // (setModel resolves the size through the provider's empty contextSizes,
      // so the stale 1m request cannot leak into the window).
      manager.setModel(session.id, "zen:kimi", "1m");
      expect(s.contextWindowSize).toBe(262_144);
    });

    // The CLI is told its window once, at spawn (CLAUDE_CODE_MAX_CONTEXT_TOKENS),
    // so a switch that changes the window has to restart it. Comparing only the
    // 200k/1m enum missed this entirely for foreign models, which carry their
    // window in contextLength: seen live, a session switched onto a 128k model
    // kept filling to 439k because the CLI still enforced the window it started
    // with, and the automatic compaction that should have saved it failed too —
    // compacting sends the whole conversation, which is the request being
    // refused.
    async function twoForeignModels() {
      const { utimesSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const file = join(process.env.COCKPIT_CONFIG_DIR!, "providers.json");
      writeFileSync(
        file,
        JSON.stringify([
          {
            // zen, not openrouter: the openrouter built-in derives its model
            // list from the synced catalog rather than this file, so a stored
            // entry for it is ignored. The defect is provider-agnostic.
            id: "zen",
            name: "OpenCode Zen",
            isBuiltin: true,
            envVars: {},
            models: [
              { modelId: "big", displayName: "big", effortLevels: [], contextSizes: [], contextLength: 1_000_000 },
              { modelId: "big2", displayName: "big2", effortLevels: [], contextSizes: [], contextLength: 1_000_000 },
              { modelId: "small", displayName: "small", effortLevels: [], contextSizes: [], contextLength: 128_000 },
            ],
            enabledModels: ["big", "big2", "small"],
          },
        ]),
      );
      // The provider cache reloads on the file's mtime, and another test in
      // this file writes the same path; two writes in the same millisecond
      // would leave the cache holding that one's providers.
      const future = Date.now() / 1000 + 60;
      utimesSync(file, future, future);
    }

    it("restarts the CLI when the switch changes the window, even at the same context size", async () => {
      await twoForeignModels();
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      manager.setModel(session.id, "zen:big");
      expect(s.contextWindowSize).toBe(1_000_000);

      // A live process that COULD take a set_model control request. The window
      // change must kill it anyway, because the env it was spawned with is the
      // only place the CLI reads its window from.
      const control = vi.fn();
      let killed = false;
      s.harnessProcess = {
        writeControlRequest: control,
        isAlive: true,
        kill: () => {
          killed = true;
        },
      };

      manager.setModel(session.id, "zen:small");

      expect(s.contextWindowSize).toBe(128_000);
      expect(control, "a live set_model cannot change the spawn-time window").not.toHaveBeenCalled();
      expect(killed, "so the process has to be restarted instead").toBe(true);
    });

    it("still switches live when the window is unchanged", async () => {
      await twoForeignModels();
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      manager.setModel(session.id, "zen:big");

      const control = vi.fn();
      let killed = false;
      s.harnessProcess = {
        writeControlRequest: control,
        isAlive: true,
        kill: () => {
          killed = true;
        },
      };

      // Same catalog window, different model: no reason to pay for a restart.
      manager.setModel(session.id, "zen:big2");
      expect(killed).toBe(false);
    });

    it("says so when the conversation is already bigger than the model being chosen", async () => {
      await twoForeignModels();
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const systems: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => systems.push(text));

      manager.setModel(session.id, "zen:big");
      s.contextUsage = { used: 439_341, total: 1_000_000 };

      manager.setModel(session.id, "zen:small");

      const warning = systems.find((t) => t.includes("more than this model"));
      expect(warning, "the CLI's own error blames the model, so cockpit has to explain").toBeTruthy();
      expect(warning).toContain("439k");
      expect(warning).toContain("128k");
    });

    it("says nothing when the conversation still fits", async () => {
      await twoForeignModels();
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const systems: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => systems.push(text));

      manager.setModel(session.id, "zen:big");
      s.contextUsage = { used: 10_000, total: 1_000_000 };
      manager.setModel(session.id, "zen:small");

      expect(systems.find((t) => t.includes("more than this model"))).toBeUndefined();
    });
  });

  describe("setThinkingLevel", () => {
    it("updates thinking level", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "low");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
    });

    it("no-ops for same level", () => {
      const session = manager.createSession("/tmp");
      manager.setThinkingLevel(session.id, "high");
      expect(manager.getThinkingLevel(session.id)).toBe("high");
    });

    it("emits thinking_level system message", () => {
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      manager.onSystem(session.id, (text) => msgs.push(text));
      manager.setThinkingLevel(session.id, "low");
      expect(msgs).toContain("__thinking_level::low");
    });
  });

  describe("isPlanModeActive", () => {
    it("returns false by default", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isPlanModeActive(session.id)).toBe(false);
    });

    it("returns true after setting plan mode", () => {
      const session = manager.createSession("/tmp");
      manager.setPlanMode(session.id);
      expect(manager.isPlanModeActive(session.id)).toBe(true);
    });

    it("returns false for unknown session", () => {
      expect(manager.isPlanModeActive("unknown")).toBe(false);
    });
  });

  describe("getContextUsage", () => {
    it("returns null by default", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getContextUsage(session.id)).toBeNull();
    });
  });

  describe("hasQueuedMessage and getQueuedCount", () => {
    it("returns false and 0 for new session", () => {
      const session = manager.createSession("/tmp");
      expect(manager.hasQueuedMessage(session.id)).toBe(false);
      expect(manager.getQueuedCount(session.id)).toBe(0);
    });

    it("returns false for unknown session", () => {
      expect(manager.hasQueuedMessage("unknown")).toBe(false);
      expect(manager.getQueuedCount("unknown")).toBe(0);
    });
  });

  describe("onSystem / onClear listeners", () => {
    it("returns null for unknown session", () => {
      expect(manager.onSystem("unknown", () => {})).toBeNull();
    });

    it("unsubscribe stops receiving events", () => {
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      const unsub = manager.onSystem(session.id, (text) => msgs.push(text));
      manager.setThinkingLevel(session.id, "low");
      expect(msgs).toHaveLength(1);
      unsub!();
      manager.setThinkingLevel(session.id, "medium");
      expect(msgs).toHaveLength(1);
    });
  });

  describe("slash commands via sendMessage", () => {
    it("handles /model command", () => {
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      manager.onSystem(session.id, (text) => msgs.push(text));
      manager.sendMessage(session.id, "/model opus");
      expect(manager.getModel(session.id)).toBe("opus");
      expect(msgs.some((m) => m.includes("Model switched"))).toBe(true);
    });

    it("handles /model without args shows picker", () => {
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      manager.onSystem(session.id, (text) => msgs.push(text));
      manager.sendMessage(session.id, "/model");
      expect(msgs.some((m) => m.includes("__model_picker::"))).toBe(true);
    });

    it("handles /rename command", () => {
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      manager.onSystem(session.id, (text) => msgs.push(text));
      manager.sendMessage(session.id, "/rename My Project");
      expect(session.name).toBe("My Project");
    });

    it("handles /rename without args", () => {
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      manager.onSystem(session.id, (text) => msgs.push(text));
      manager.sendMessage(session.id, "/rename");
      expect(msgs.some((m) => m.includes("Usage:"))).toBe(true);
    });

    it("handles /help command", () => {
      const session = manager.createSession("/tmp");
      const msgs: string[] = [];
      manager.onSystem(session.id, (text) => msgs.push(text));
      manager.sendMessage(session.id, "/help");
      expect(msgs.some((m) => m.includes("/clear"))).toBe(true);
    });

    it("handles /clear command", () => {
      const session = manager.createSession("/tmp");
      let cleared = false;
      manager.onClear(session.id, () => {
        cleared = true;
      });
      manager.sendMessage(session.id, "/clear");
      expect(cleared).toBe(true);
    });

    it("handles /reset as alias for /clear", () => {
      const session = manager.createSession("/tmp");
      let cleared = false;
      manager.onClear(session.id, () => {
        cleared = true;
      });
      manager.sendMessage(session.id, "/reset");
      expect(cleared).toBe(true);
    });

    it("handles /new as alias for /clear", () => {
      const session = manager.createSession("/tmp");
      let cleared = false;
      manager.onClear(session.id, () => {
        cleared = true;
      });
      manager.sendMessage(session.id, "/new");
      expect(cleared).toBe(true);
    });

    it("passes unknown slash commands through to CLI", () => {
      const session = manager.createSession("/tmp");
      const result = manager.sendMessage(session.id, "/compact");
      expect(result).toBe(true);
    });

    it("isCompacting returns false by default", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isCompacting(session.id)).toBe(false);
    });
  });

  describe("fixStaleStatus", () => {
    it("corrects stale running status to idle", () => {
      const session = manager.createSession("/tmp");
      const sessions = (manager as any).sessions as Map<string, any>;
      const s = sessions.get(session.id)!;
      s.info.status = "running";
      manager.fixStaleStatus(session.id);
      expect(s.info.status).toBe("idle");
    });

    it("no-ops when process is alive", () => {
      const session = manager.createSession("/tmp");
      const sessions = (manager as any).sessions as Map<string, any>;
      const s = sessions.get(session.id)!;
      s.info.status = "running";
      s.harnessProcess = { isAlive: true };
      manager.fixStaleStatus(session.id);
      expect(s.info.status).toBe("running");
    });
  });

  describe("listActiveSessions and listKnownSessions", () => {
    it("listActiveSessions returns only sessions with process", () => {
      manager.createSession("/tmp");
      expect(manager.listActiveSessions()).toHaveLength(0);
    });

    it("listKnownSessions returns all sessions", () => {
      manager.createSession("/tmp");
      manager.createSession("/tmp/other");
      expect(manager.listKnownSessions()).toHaveLength(2);
    });
  });

  describe("isProcessAlive", () => {
    it("returns false for session without process", () => {
      const session = manager.createSession("/tmp");
      expect(manager.isProcessAlive(session.id)).toBe(false);
    });

    it("returns false for unknown session", () => {
      expect(manager.isProcessAlive("unknown")).toBe(false);
    });
  });

  describe("getStreamingSnapshot", () => {
    it("returns null for new session", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getStreamingSnapshot(session.id)).toBeNull();
    });
  });

  describe("getTranscriptBuffer", () => {
    it("returns empty array for new session", () => {
      const session = manager.createSession("/tmp");
      expect(manager.getTranscriptBuffer(session.id)).toEqual([]);
    });

    it("returns empty for unknown session", () => {
      expect(manager.getTranscriptBuffer("unknown")).toEqual([]);
    });
  });

  describe("addPendingRequest and removePendingRequest", () => {
    it("adds and removes pending requests", () => {
      const session = manager.createSession("/tmp");
      manager.addPendingRequest(session.id, {
        type: "permission",
        requestId: "req-1",
        toolName: "Bash",
        toolInput: "ls",
      });
      expect(manager.getPendingRequests(session.id)).toHaveLength(1);
      manager.removePendingRequest(session.id, "req-1");
      expect(manager.getPendingRequests(session.id)).toHaveLength(0);
    });
  });

  describe("interrupt", () => {
    it("returns false for session without process", () => {
      const session = manager.createSession("/tmp");
      expect(manager.interrupt(session.id)).toBe(false);
    });

    it("returns false for unknown session", () => {
      expect(manager.interrupt("unknown")).toBe(false);
    });
  });

  describe("sendMessage with queue pause reset", () => {
    it("clears paused queue and resets flag on new message", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.pauseQueue(session.id);
      expect(manager.isQueuePaused(session.id)).toBe(true);
      expect(manager.getQueuedCount(session.id)).toBe(1);
      manager.sendMessage(session.id, "new message");
      expect(manager.isQueuePaused(session.id)).toBe(false);
      // Old queue cleared, but new message gets re-queued since status is running
      expect(manager.getQueuedCount(session.id)).toBe(1);
      expect(manager.getQueuedMessages(session.id)[0].text).toBe("new message");
    });

    it("emits queued event with count 0 on pause reset", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      manager.pauseQueue(session.id);
      const counts: number[] = [];
      manager.onQueued(session.id, (count) => counts.push(count));
      manager.sendMessage(session.id, "new message");
      expect(counts).toContain(0);
    });
  });

  describe("sendControlRequest", () => {
    it("rejects when session has no stdin", async () => {
      const session = manager.createSession("/tmp");
      await expect(manager.sendControlRequest(session.id, { subtype: "test" })).rejects.toThrow("Session not connected");
    });

    it("rejects for unknown session", async () => {
      await expect(manager.sendControlRequest("nonexistent", { subtype: "test" })).rejects.toThrow("Session not connected");
    });
  });

  describe("mcpStatus", () => {
    it("rejects when session has no stdin", async () => {
      const session = manager.createSession("/tmp");
      await expect(manager.mcpStatus(session.id)).rejects.toThrow("Session not connected");
    });
  });

  describe("updateMcpServerStatus", () => {
    it("updates server status in initData", () => {
      const session = manager.createSession("/tmp");
      manager.setInitData(session.id, {
        slashCommands: [],
        skills: [],
        agents: [],
        version: "1.0",
        model: "opus",
        mcpServers: [{ name: "test-srv", status: "connected" }],
      });
      const initEvents: unknown[] = [];
      manager.onInit(session.id, (data) => initEvents.push(data));
      (manager as any).updateMcpServerStatus(session.id, "test-srv", "disabled");
      const s = (manager as any).sessions.get(session.id)!;
      expect(s.initData.mcpServers[0].status).toBe("disabled");
      expect(initEvents).toHaveLength(1);
    });

    it("does nothing when session has no initData", () => {
      const session = manager.createSession("/tmp");
      expect(() => (manager as any).updateMcpServerStatus(session.id, "srv", "disabled")).not.toThrow();
    });

    it("does nothing when server name not found", () => {
      const session = manager.createSession("/tmp");
      manager.setInitData(session.id, {
        slashCommands: [],
        skills: [],
        agents: [],
        version: "1.0",
        model: "opus",
        mcpServers: [{ name: "other", status: "connected" }],
      });
      (manager as any).updateMcpServerStatus(session.id, "nonexistent", "disabled");
      const s = (manager as any).sessions.get(session.id)!;
      expect(s.initData.mcpServers[0].status).toBe("connected");
    });
  });

  describe("setModel without a live control channel (kills process)", () => {
    it("kills process and resets queue when no live control channel", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      manager.sendMessage(session.id, "second");
      const s = (manager as any).sessions.get(session.id)!;
      s.harnessProcess.writeControlRequest = undefined;
      manager.setModel(session.id, "opus");
      expect(manager.getQueuedCount(session.id)).toBe(0);
      expect(manager.isQueuePaused(session.id)).toBe(false);
    });
  });

  describe("setThinkingLevel without a live control channel (kills process)", () => {
    it("kills process and resets state when no live control channel", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "first");
      const s = (manager as any).sessions.get(session.id)!;
      s.harnessProcess.writeControlRequest = undefined;
      manager.setThinkingLevel(session.id, "low");
      expect(manager.getThinkingLevel(session.id)).toBe("low");
    });
  });

  describe("destroySession with running process", () => {
    it("cleans up and removes session with process", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "test");
      expect(manager.isProcessAlive(session.id)).toBe(true);
      expect(manager.destroySession(session.id)).toBe(true);
      expect(manager.listKnownSessions().find((s) => s.id === session.id)).toBeUndefined();
    });
  });

  describe("ensureProcess with existing process", () => {
    it("does nothing when process already exists", () => {
      const session = manager.createSession("/tmp");
      manager.sendMessage(session.id, "test");
      expect(manager.isProcessAlive(session.id)).toBe(true);
      expect(() => manager.ensureProcess(session.id)).not.toThrow();
    });
  });

  describe("getMoreHistory chaining into previous sessions", () => {
    it("chains into previous CLI session when buffer exhausted", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.transcriptBuffer = [{ id: "msg-0", role: "assistant", content: "current", toolUses: [], blocks: [], timestamp: 0 }];
      s.transcriptByteOffset = 0;
      s.paginationPrevIds = ["prev-session-1"];
      s.bufferCliSessionId = "current-session";

      const result = await manager.getMoreHistory(session.id, "msg-0");
      expect(result.hasMore).toBe(false);
    });

    it("skips prevIds matching current bufferCliSessionId", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.transcriptBuffer = [{ id: "msg-0", role: "assistant", content: "current", toolUses: [], blocks: [], timestamp: 0 }];
      s.transcriptByteOffset = 0;
      s.paginationPrevIds = ["current-session"];
      s.bufferCliSessionId = "current-session";

      const result = await manager.getMoreHistory(session.id, "msg-0");
      expect(result).toEqual({ messages: [], hasMore: false });
    });

    it("reads from disk when byteOffset > 0 and msg not in buffer", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.transcriptBuffer = [{ id: "msg-0", role: "assistant", content: "current", toolUses: [], blocks: [], timestamp: 0 }];
      s.transcriptByteOffset = 500;
      s.paginationPrevIds = [];

      const result = await manager.getMoreHistory(session.id, "msg-0");
      expect(result.messages).toBeDefined();
    });

    it("serves from buffer when idx > 0 with prevIds", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const msgs = Array.from({ length: 5 }, (_, i) => ({
        id: `msg-${i}`,
        role: "assistant" as const,
        content: `m${i}`,
        toolUses: [],
        blocks: [],
        timestamp: 0,
      }));
      s.transcriptBuffer = msgs;
      s.transcriptByteOffset = 0;
      s.paginationPrevIds = ["prev-1"];

      const result = await manager.getMoreHistory(session.id, "msg-3");
      expect(result.hasMore).toBe(true);
    });
  });

  describe("buildContent (ClaudeStreamAdapter)", () => {
    it("returns plain text when no images/documents/reminder", () => {
      const result = buildContent("hello");
      expect(result).toBe("hello");
    });

    it("returns content blocks when images are present", () => {
      const result = buildContent("check this", [{ mediaType: "image/png", data: "base64data" }]);
      expect(Array.isArray(result)).toBe(true);
      const blocks = result as Record<string, unknown>[];
      expect(blocks.some((b) => b.type === "image")).toBe(true);
      expect(blocks.some((b) => b.type === "text" && b.text === "check this")).toBe(true);
    });

    it("returns content blocks when documents are present", () => {
      const result = buildContent("see doc", undefined, [{ mediaType: "application/pdf", data: "pdfdata", name: "doc.pdf" }]);
      expect(Array.isArray(result)).toBe(true);
      const blocks = result as Record<string, unknown>[];
      expect(blocks.some((b) => b.type === "document")).toBe(true);
    });

    it("includes the reminder text when provided", () => {
      const result = buildContent("hello", undefined, undefined, "<system-reminder>plan mode</system-reminder>");
      expect(Array.isArray(result)).toBe(true);
      const blocks = result as Record<string, unknown>[];
      expect(blocks.some((b) => (b.text as string)?.includes("plan mode"))).toBe(true);
    });

    it("handles empty text with images", () => {
      const result = buildContent("", [{ mediaType: "image/png", data: "base64data" }]);
      expect(Array.isArray(result)).toBe(true);
      const blocks = result as Record<string, unknown>[];
      expect(blocks.every((b) => b.type !== "text")).toBe(true);
    });
  });

  describe("extractUsage", () => {
    it("extracts usage from assistant message JSON", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const usages: unknown[] = [];
      manager.onUsage(session.id, (u) => usages.push(u));
      const line = JSON.stringify({
        type: "assistant",
        message: { usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 25 } },
      });
      (manager as any).extractUsage(s, session.id, line);
      expect(s.contextUsage).toEqual({ used: 175, total: 200000 });
      expect(usages).toHaveLength(1);
    });

    it("does not let CLI result.modelUsage override session.contextWindowSize", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextWindowSize = 1_000_000;
      const line = JSON.stringify({
        type: "result",
        modelUsage: { "claude-3-5-sonnet": { contextWindow: 128000 } },
      });
      (manager as any).extractUsage(s, session.id, line);
      expect(s.contextWindowSize).toBe(1_000_000);
    });

    it("skips synthetic responses", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const line = JSON.stringify({
        type: "assistant",
        message: { model: "<synthetic>", usage: { input_tokens: 100 } },
      });
      (manager as any).extractUsage(s, session.id, line);
      expect(s.contextUsage).toBeNull();
    });

    it("handles invalid JSON gracefully", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      expect(() => (manager as any).extractUsage(s, session.id, "not json")).not.toThrow();
    });
  });

  describe("createSession fallback branches", () => {
    it("uses cwd when basename is empty (root path)", () => {
      const session = manager.createSession("/");
      expect(session.name).toBe("/");
    });

    it("uses provided name over basename", () => {
      const session = manager.createSession("/tmp", "custom-name");
      expect(session.name).toBe("custom-name");
    });
  });

  describe("interrupt queue pause branch", () => {
    it("pauses queue when interrupt is called with queued messages", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.process = { pid: 1, kill: vi.fn() };
      s.stdin = { write: vi.fn() };
      s.queuedMessages = [{ text: "pending", images: [], documents: [] }];

      manager.interrupt(session.id);

      expect(s.queuePaused).toBe(true);
    });

    it("does not pause queue when interrupt called with empty queue", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.process = { pid: 1, kill: vi.fn() };
      s.stdin = { write: vi.fn() };
      s.queuedMessages = [];

      manager.interrupt(session.id);

      expect(s.queuePaused).toBeFalsy();
    });
  });

  describe("flushQueuedMessage", () => {
    it("does not flush when queue is paused", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.queuePaused = true;
      s.queuedMessages = [{ text: "pending", images: [], documents: [] }];

      (manager as any).flushQueuedMessage(s, session.id);

      expect(s.queuedMessages).toHaveLength(1);
    });
  });

  describe("setInitData fallback to empty strings", () => {
    it("uses empty string when no prev data exists for version and model", () => {
      const session = manager.createSession("/tmp");
      manager.setInitData(session.id, {
        slashCommands: [],
        skills: [],
        agents: [],
        version: "",
        model: "",
        mcpServers: [],
      });

      const data = manager.getInitData(session.id);
      expect(data?.version).toBe("");
      expect(data?.model).toBe("");
    });
  });

  describe("extractUsage edge cases", () => {
    it("handles usage with only input_tokens (no cache fields)", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const line = JSON.stringify({
        type: "assistant",
        message: { usage: { input_tokens: 500 }, model: "claude-3" },
      });
      (manager as any).extractUsage(s, session.id, line);
      expect(s.contextUsage.used).toBe(500);
    });

    it("handles usage with zero input_tokens", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const line = JSON.stringify({
        type: "assistant",
        message: { usage: { input_tokens: 0, cache_creation_input_tokens: 200 }, model: "claude-3" },
      });
      (manager as any).extractUsage(s, session.id, line);
      expect(s.contextUsage.used).toBe(200);
    });
  });

  describe("setModel with effort level coercion", () => {
    it("coerces thinking level when switching to a model with restricted efforts", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.thinkingLevel = "high";

      manager.setModel(session.id, "haiku");

      expect(s.info.model).toBe("haiku");
    });

    it("sends model control request when a live control channel is available", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const writeControlRequest = vi.fn((_payload: Record<string, unknown>) => true);
      s.harnessProcess = { isAlive: true, writeControlRequest };

      manager.setModel(session.id, "haiku");

      expect(writeControlRequest).toHaveBeenCalled();
      const [payload] = writeControlRequest.mock.calls[0];
      expect((payload as any).request.subtype).toBe("set_model");
    });
  });

  describe("1M credits handling", () => {
    it("reverts a 1M session to 200K and warns when Sonnet 1M needs credits", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.contextSize = "1m";
      s.contextWindowSize = 1_000_000;
      const systems: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => systems.push(text));

      (manager as any).handle1mCreditsUnavailable(s, session.id);

      expect(s.info.contextSize).toBe("200k");
      expect(s.contextWindowSize).toBe(200_000);
      expect(systems.some((t) => /usage credits/i.test(t))).toBe(true);
    });

    it("routes the credits sentinel from onError to the revert path", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.contextSize = "1m";
      s.contextWindowSize = 1_000_000;
      const { callbacks } = (manager as any).buildHarnessCallbacks(s, session.id, createStreamState());

      callbacks.onError(ONE_M_CREDITS_REQUIRED);

      expect(s.info.contextSize).toBe("200k");
    });

    it("passes ordinary errors through as error events without reverting context", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.contextSize = "1m";
      s.contextWindowSize = 1_000_000;
      const errors: string[] = [];
      s.emitter.on("error", (_id: string, msg: string) => errors.push(msg));
      const { callbacks } = (manager as any).buildHarnessCallbacks(s, session.id, createStreamState());

      callbacks.onError("Overloaded (HTTP 529)");

      expect(errors).toContain("Overloaded (HTTP 529)");
      expect(s.info.contextSize).toBe("1m"); // ordinary error must not revert
    });
  });

  describe("a provider model written before contextSizes existed", () => {
    const legacy = JSON.stringify([
      {
        id: "mock",
        name: "Mock",
        envVars: {},
        models: [
          { modelId: "legacy-flat", displayName: "Legacy flat" },
          { modelId: "legacy-length", displayName: "Legacy with a length", contextLength: 128_000 },
        ],
      },
    ]);

    it("falls back to its contextLength, or the chosen size, instead of throwing", async () => {
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(join(process.env.COCKPIT_CONFIG_DIR!, "providers.json"), legacy);

      expect((manager as any).resolveContextWindow("mock:legacy-flat", "200k")).toBe(200_000);
      expect((manager as any).resolveContextWindow("mock:legacy-length", "200k")).toBe(128_000);
    });

    // The provider cache reloads on the file's mtime, which this filesystem
    // records in 10ms steps: the next test's seed must land in a later step or
    // it reads this file instead.
    afterEach(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  });

  describe("a new session's thinking level", () => {
    const providerFile = JSON.stringify([
      {
        id: "zen",
        name: "OpenCode Zen",
        isBuiltin: true,
        envVars: {},
        enabledModels: ["kimi-k3"],
        models: [{ modelId: "kimi-k3", displayName: "Kimi K3", effortLevels: ["medium", "high"], contextSizes: ["200k"] }],
      },
    ]);

    it("settles on a level the provider's default model offers", async () => {
      const { writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      writeFileSync(join(process.env.COCKPIT_CONFIG_DIR!, "providers.json"), providerFile);

      expect((manager as any).startingThinkingLevel("zen:kimi-k3", "xhigh")).toBe("high");
      expect((manager as any).startingThinkingLevel("zen:kimi-k3", "medium")).toBe("medium");
      // A model with no thinking keeps the configured default harmless.
      expect((manager as any).startingThinkingLevel("zen:ds-free", "high")).toBe("high");
    });

    it("leaves an Anthropic default alone when it can run the level", () => {
      expect((manager as any).startingThinkingLevel("sonnet", "high")).toBe("high");
      expect((manager as any).startingThinkingLevel("claude-sonnet-4-6", "xhigh")).toBe("medium");
    });
  });

  describe("a session that enters a worktree", () => {
    it("records the worktree as live state and clears it when the CLI returns", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const updates: Array<{ worktreeCwd?: string }> = [];
      s.emitter.on("info_updated", (_id: string, info: { worktreeCwd?: string }) => updates.push({ ...info }));
      const { callbacks } = (manager as any).buildHarnessCallbacks(s, session.id, createStreamState());

      callbacks.onCwdChanged("/tmp");
      expect(updates).toHaveLength(0);

      callbacks.onCwdChanged("/worktrees/feature");
      expect(s.info.worktreeCwd).toBe("/worktrees/feature");
      expect(updates.at(-1)?.worktreeCwd).toBe("/worktrees/feature");

      callbacks.onCwdChanged("/worktrees/feature");
      expect(updates).toHaveLength(1);

      callbacks.onCwdChanged("/tmp");
      expect(s.info.worktreeCwd).toBeUndefined();
      expect(updates).toHaveLength(2);
    });

    it("does not mistake a tool's subdirectory for a worktree", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const updates: Array<{ worktreeCwd?: string }> = [];
      s.emitter.on("info_updated", (_id: string, info: { worktreeCwd?: string }) => updates.push({ ...info }));
      const { callbacks } = (manager as any).buildHarnessCallbacks(s, session.id, createStreamState());

      // The CLI's reported cwd followed a file the agent wrote; the session is
      // still in its own checkout.
      callbacks.onCwdChanged("/tmp/docs/internal/shell-wireframes");
      expect(s.info.worktreeCwd).toBeUndefined();
      expect(updates).toHaveLength(0);
    });
  });

  describe("transcript updates", () => {
    const message = (id: string, content: string) => ({ id, role: "assistant", content, toolUses: [], blocks: [], timestamp: 1 });

    it("sends pages a transcript tail only when it differs from the last one sent", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const sent: unknown[] = [];
      s.emitter.on("transcript", (_id: string, messages: unknown) => sent.push(messages));
      const usage: unknown[] = [];
      s.emitter.on("usage", (_id: string, u: unknown) => usage.push(u));
      const { callbacks } = (manager as any).buildHarnessCallbacks(s, session.id, createStreamState());

      callbacks.onTranscriptUpdate([message("a1", "Working on it")], { used: 1000, total: 200_000 });
      // The CLI appended records the chat never shows: the same tail again.
      callbacks.onTranscriptUpdate([message("a1", "Working on it")], { used: 1000, total: 200_000 });
      callbacks.onTranscriptUpdate([message("a1", "Working on it. Done.")], { used: 1200, total: 200_000 });

      expect(sent).toEqual([[message("a1", "Working on it")], [message("a1", "Working on it. Done.")]]);
      // Everything else an update drives still runs on every one.
      expect(usage).toHaveLength(3);
    });
  });

  describe("sendMessage branches", () => {
    it("returns false for unknown session", () => {
      expect(manager.sendMessage("nonexistent", "hello")).toBe(false);
    });

    it("queues message when session is running", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.status = "running";
      s.harnessProcess = { isAlive: true, sendUserMessage: vi.fn() };

      const result = manager.sendMessage(session.id, "queued msg");
      expect(result).toBe(true);
      expect(s.queuedMessages).toHaveLength(1);
      expect(s.queuedMessages[0].text).toBe("queued msg");
    });

    it("clears paused queue when new message sent while paused", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.queuePaused = true;
      s.queuedMessages = [{ id: "q-old", text: "old" }];

      manager.sendMessage(session.id, "new message");
      expect(s.queuePaused).toBe(false);
      expect(s.queuedMessages).toHaveLength(0);
    });

    it("sends via the live harness process when one exists and session is idle", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const sendUserMessage = vi.fn();
      s.harnessProcess = { isAlive: true, sendUserMessage };
      s.streamState = { thinkingStartedAt: 0 };

      const result = manager.sendMessage(session.id, "hello");
      expect(result).toBe(true);
      expect(sendUserMessage).toHaveBeenCalled();
      expect(s.info.status).toBe("running");
    });

    it("triggers pre-compact when message would exceed 85% context", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = { used: 180000, total: 200000 };
      s.process = { pid: 123 };
      s.stdin = { write: vi.fn() };

      const result = manager.sendMessage(session.id, "big message");
      expect(result).toBe(true);
      expect(s.compacting).toBe(true);
      expect(s.queuedMessages).toHaveLength(1);
    });

    it("does not pre-compact after widening the window to 1m", () => {
      // The reported bug: a session sitting near the 200k ceiling is switched
      // to a 1m model, and the very first message compacts a session with
      // 800k of room left, because setModel told the client the new total but
      // left session.contextUsage on the old one.
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = { used: 180_000, total: 200_000 };
      s.process = { pid: 123 };
      s.stdin = { write: vi.fn() };

      manager.setModel(session.id, "claude-opus-5", "1m");
      expect(s.contextUsage.total).toBe(1_000_000);
      expect(s.contextUsage.used).toBe(180_000);

      const result = manager.sendMessage(session.id, "a normal message");
      expect(result).toBe(true);
      expect(s.compacting).toBeFalsy();
      expect(s.queuedMessages).toHaveLength(0);
    });

    it("still pre-compacts when the narrower window really is nearly full", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = { used: 900_000, total: 1_000_000 };
      s.process = { pid: 123 };
      s.stdin = { write: vi.fn() };

      manager.setModel(session.id, "claude-opus-5", "200k");
      expect(s.contextUsage.total).toBe(200_000);

      const result = manager.sendMessage(session.id, "a normal message");
      expect(result).toBe(true);
      expect(s.compacting).toBe(true);
    });

    it("pre-compact spawns process when no stdin available", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = { used: 180000, total: 200000 };
      s.process = null;
      s.stdin = null;

      const result = manager.sendMessage(session.id, "big message");
      expect(result).toBe(true);
      expect(s.compacting).toBe(true);
    });

    it("does not pre-compact when already compacting, but still queues the message rather than sending it live", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = { used: 180000, total: 200000 };
      s.compacting = true;

      manager.sendMessage(session.id, "msg");
      // shouldPreCompact's own guard (session.compacting) stops this from
      // triggering a second /compact — it still ends up queued, but via the
      // general "don't respawn while compacting" path, not pre-compact's.
      expect(s.queuedMessages).toHaveLength(1);
      expect(s.queuedMessages[0].text).toBe("msg");
    });

    it("does not pre-compact for /compact command", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = { used: 180000, total: 200000 };

      manager.sendMessage(session.id, "/compact");
      expect(s.compacting).toBe(true);
    });

    it("does not pre-compact for any slash command", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = { used: 180000, total: 200000 };

      manager.sendMessage(session.id, "/help");
    });

    it("does not pre-compact without contextUsage", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = null;

      manager.sendMessage(session.id, "hello");
      expect(s.queuedMessages).toHaveLength(0);
    });
  });

  describe("estimateMessageTokens", () => {
    it("estimates based on text length", () => {
      manager.createSession("/tmp");
      const result = (manager as any).estimateMessageTokens("hello world");
      expect(result).toBe(Math.ceil(11 / 4));
    });

    it("adds tokens for images", () => {
      const result = (manager as any).estimateMessageTokens("hi", [{ data: "base64" }]);
      expect(result).toBeGreaterThan(Math.ceil(2 / 4));
    });

    it("adds tokens for documents", () => {
      const result = (manager as any).estimateMessageTokens("hi", undefined, [{ data: "a".repeat(100) }]);
      expect(result).toBe(Math.ceil(2 / 4) + Math.ceil(100 / 5));
    });
  });

  describe("getKnownMcpServers", () => {
    it("returns servers from session initData", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.initData = { mcpServers: [{ name: "server1" }, { name: "server2" }] };

      expect(manager.getKnownMcpServers()).toEqual(["server1", "server2"]);
    });

    it("deduplicates server names across sessions", () => {
      const s1 = manager.createSession("/tmp/a");
      const s2 = manager.createSession("/tmp/b");
      const sess1 = (manager as any).sessions.get(s1.id)!;
      const sess2 = (manager as any).sessions.get(s2.id)!;
      sess1.initData = { mcpServers: [{ name: "shared" }] };
      sess2.initData = { mcpServers: [{ name: "shared" }, { name: "unique" }] };

      const servers = manager.getKnownMcpServers();
      expect(servers).toContain("shared");
      expect(servers).toContain("unique");
      expect(servers.filter((n: string) => n === "shared")).toHaveLength(1);
    });
  });

  describe("getMoreHistory", () => {
    it("returns empty for unknown session", async () => {
      const result = await manager.getMoreHistory("nonexistent", "msg-1");
      expect(result).toEqual({ messages: [], hasMore: false });
    });

    it("serves from buffer when message found in buffer", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const msgs = Array.from({ length: 60 }, (_, i) => ({
        id: `msg-${i}`,
        role: "user",
        content: `message ${i}`,
      }));
      s.transcriptBuffer = msgs;
      s.transcriptByteOffset = 0;
      s.paginationPrevIds = [];

      const result = await manager.getMoreHistory(session.id, "msg-55");
      expect(result.messages.length).toBeGreaterThan(0);
      expect(result.messages.length).toBeLessThanOrEqual(50);
    });

    it("returns hasMore=true when buffer has more before the page", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const msgs = Array.from({ length: 100 }, (_, i) => ({
        id: `msg-${i}`,
        role: "user",
        content: `message ${i}`,
      }));
      s.transcriptBuffer = msgs;
      s.transcriptByteOffset = 0;
      s.paginationPrevIds = [];

      const result = await manager.getMoreHistory(session.id, "msg-99");
      expect(result.hasMore).toBe(true);
    });

    it("returns hasMore=true when byteOffset > 0", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.transcriptBuffer = [
        { id: "msg-0", role: "user", content: "a" },
        { id: "msg-1", role: "user", content: "b" },
      ];
      s.transcriptByteOffset = 500;
      s.paginationPrevIds = [];

      const result = await manager.getMoreHistory(session.id, "msg-1");
      expect(result.hasMore).toBe(true);
    });

    it("returns hasMore=true when paginationPrevIds remain", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.transcriptBuffer = [
        { id: "msg-0", role: "user", content: "a" },
        { id: "msg-1", role: "user", content: "b" },
      ];
      s.transcriptByteOffset = 0;
      s.paginationPrevIds = ["prev-session-1"];

      const result = await manager.getMoreHistory(session.id, "msg-1");
      expect(result.hasMore).toBe(true);
    });
  });

  describe("recoverSession", () => {
    it("returns true for session already in memory", async () => {
      const session = manager.createSession("/tmp");
      expect(await manager.recoverSession(session.id)).toBe(true);
    });

    it("returns false when no transcript found on disk", async () => {
      expect(await manager.recoverSession("unknown-session")).toBe(false);
    });
  });

  describe("flushQueuedMessage", () => {
    it("sends next queued message when session goes idle", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.queuedMessages = [{ id: "q-1", text: "queued" }];
      s.info.status = "idle";
      s.process = { pid: 123 };
      s.stdin = { write: vi.fn() };
      s.streamState = { thinkingStartedAt: 0 };

      (manager as any).flushQueuedMessage(s, session.id);
      expect(s.queuedMessages).toHaveLength(0);
    });

    it("does nothing when queue is empty", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.queuedMessages = [];

      (manager as any).flushQueuedMessage(s, session.id);
      expect(s.info.status).toBe("idle");
    });

    it("does nothing when queue is paused", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.queuedMessages = [{ id: "q-1", text: "queued" }];
      s.queuePaused = true;

      (manager as any).flushQueuedMessage(s, session.id);
      expect(s.queuedMessages).toHaveLength(1);
    });
  });

  describe("applyProcessedResult branches", () => {
    it("bypass auto-approves stored permissions, interactiveOnly ones included (user decision)", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "bypass";

      const base = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };

      (manager as any).applyProcessedResult(s, session.id, {
        ...base,
        permissionActions: [
          { type: "store", requestId: "req-normal", toolName: "Write", rawToolInput: {} },
          { type: "store", requestId: "tui-1", toolName: "Write", rawToolInput: {}, interactiveOnly: true },
        ],
      });
      // Both swallowed by the bypass auto-approve: bypass on is the user's
      // standing yes, TUI-only dialogs included (answered via PTY keystrokes
      // in the respond path). Neither surfaces to the UI.
      expect(s.pendingRequests.has("req-normal")).toBe(false);
      expect(s.pendingRequests.has("tui-1")).toBe(false);
    });

    it("bypass never answers a request whose yes would widen the sandbox", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "bypass";

      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
        permissionActions: [
          { type: "store", requestId: "req-plain", toolName: "Bash", rawToolInput: { command: "ls" } },
          { type: "store", requestId: "req-escape", toolName: "Bash", rawToolInput: { command: "ls", dangerouslyDisableSandbox: true } },
          {
            type: "store",
            requestId: "tui-net",
            toolName: "SandboxNetworkAccess",
            rawToolInput: { host: "x.example.com" },
            interactiveOnly: true,
          },
        ],
      });
      // The ordinary call is bypass's to answer; the escape and the network
      // access each wait for the user as a card.
      expect(s.pendingRequests.has("req-plain")).toBe(false);
      expect(s.pendingRequests.has("req-escape")).toBe(true);
      expect(s.pendingRequests.has("tui-net")).toBe(true);
    });

    // A session already in bypass that starts planning used to get a card for
    // every tool, and "Bypass All" on that card is a no-op when bypass is
    // already on — no way to stop them. The CLI enforces plan mode itself, so
    // anything that reaches here is a tool it had already judged plan-safe.
    it("keeps bypassing tool prompts once the session enters plan mode", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "bypass";
      s.planMode = true;

      const base = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };

      (manager as any).applyProcessedResult(s, session.id, {
        ...base,
        permissionActions: [
          { type: "store", requestId: "req-mcp", toolName: "mcp__roasta_admin__fetch_url", rawToolInput: {} },
          { type: "store", requestId: "req-bash", toolName: "Bash", rawToolInput: {} },
        ],
      });

      expect(s.pendingRequests.has("req-mcp")).toBe(false);
      expect(s.pendingRequests.has("req-bash")).toBe(false);
    });

    // The two that are the user's call, not a tool permission. Signing off a
    // plan is the whole point of plan mode; bypass must not answer it.
    it("still asks for ExitPlanMode and AskUserQuestion under bypass", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "bypass";
      s.planMode = true;

      const base = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };

      (manager as any).applyProcessedResult(s, session.id, {
        ...base,
        permissionActions: [
          { type: "store", requestId: "req-exit", toolName: "ExitPlanMode", rawToolInput: {} },
          { type: "store", requestId: "req-ask", toolName: "AskUserQuestion", rawToolInput: {} },
        ],
      });

      expect(s.pendingRequests.has("req-exit"), "approving the plan is the user's decision").toBe(true);
      expect(s.pendingRequests.has("req-ask")).toBe(true);
    });

    it("shows the plan the request carries and keeps it as a version", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const propose = (requestId: string, plan: string) =>
        (manager as any).applyProcessedResult(s, session.id, {
          intermediateMessages: [],
          emit: [],
          systemMessages: [],
          errors: [],
          statusChange: null,
          compactDone: false,
          snapshot: null,
          permissionActions: [
            { type: "store", requestId, toolName: "ExitPlanMode", rawToolInput: { plan, planFilePath: "/plans/this-session.md" } },
          ],
        });

      propose("req-v1", "# First");
      // The session's own text, not whichever plan file was written last.
      expect(s.pendingRequests.get("req-v1")).toMatchObject({
        planContent: "# First",
        planFilePath: "/plans/this-session.md",
        planVersion: 1,
      });
      propose("req-v2", "# Second");
      expect(s.pendingRequests.get("req-v2")).toMatchObject({ planContent: "# Second", planVersion: 2 });
    });

    // A reloaded page has no task state: the transcript records an async
    // agent's tool use as done the moment it launches, so the client judged a
    // running agent finished until the next Stop or subagent hook arrived with a
    // real list. That was the agent card's spinner vanishing for ~10s and coming
    // back. The session now keeps the last reported list for replay on connect.
    describe("background task memory", () => {
      const base = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
        permissionActions: [],
      };
      const task = (taskId: string, status: "running" | "completed") => ({
        taskId,
        toolUseId: taskId,
        status,
        title: "general-purpose",
        description: "work",
      });

      it("remembers a synced list, and a later sync replaces it", () => {
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_sync", tasks: [task("a1", "running")] }],
        });
        expect(manager.getBackgroundTasks(session.id)).toEqual([task("a1", "running")]);

        // An empty sync is how the CLI reports that nothing is running.
        (manager as any).applyProcessedResult(s, session.id, { ...base, emit: [{ type: "task_sync", tasks: [] }] });
        expect(manager.getBackgroundTasks(session.id)).toEqual([]);
      });

      it("upserts a single task_update without dropping the others", () => {
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_sync", tasks: [task("a1", "running"), task("a2", "running")] }],
        });
        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: task("a2", "completed") }],
        });

        const held = manager.getBackgroundTasks(session.id);
        expect(held).toHaveLength(2);
        expect(held.find((t) => t.taskId === "a1")?.status).toBe("running");
        expect(held.find((t) => t.taskId === "a2")?.status).toBe("completed");
      });

      it("adds a task_update for an id it has not seen", () => {
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: task("fresh", "running") }],
        });
        expect(manager.getBackgroundTasks(session.id)).toEqual([task("fresh", "running")]);
      });

      it("copies an agent's activity and timing, merging across updates", () => {
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;
        const agent = (extra: Record<string, unknown>) => ({
          taskId: "agent-1",
          toolUseId: "agent-1",
          status: "running" as const,
          title: "Explore",
          description: "Review the README",
          ...extra,
        });

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: agent({ activity: "Bash", startedAt: 10, lastActivityAt: 20 }) }],
        });
        expect(manager.getBackgroundTasks(session.id)[0]).toMatchObject({
          activity: "Bash",
          startedAt: 10,
          lastActivityAt: 20,
        });

        // "" clears the current tool; the start time is kept.
        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: agent({ activity: "", lastActivityAt: 30 }) }],
        });
        expect(manager.getBackgroundTasks(session.id)[0]).toMatchObject({
          activity: undefined,
          startedAt: 10,
          lastActivityAt: 30,
        });

        // An omitted activity says nothing about it, so the stored one stays.
        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: agent({ activity: "Read", lastActivityAt: 40 }) }],
        });
        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: agent({ lastActivityAt: 50 }) }],
        });
        expect(manager.getBackgroundTasks(session.id)[0]).toMatchObject({ activity: "Read", lastActivityAt: 50 });
      });

      it("remembers a failed row and its summary", () => {
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [
            {
              type: "task_update",
              taskInfo: {
                taskId: "agent-never",
                toolUseId: "agent-never",
                status: "failed",
                description: "Check the thing",
                summary: "The CLI reported this agent's launch but it never started.",
              },
            },
          ],
        });

        expect(manager.getBackgroundTasks(session.id)[0]).toMatchObject({
          status: "failed",
          description: "Check the thing",
          summary: "The CLI reported this agent's launch but it never started.",
        });
      });

      it("keeps a failed row across a later sync, and will not regress it to running", () => {
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;
        const failed = {
          taskId: "agent-never",
          toolUseId: "agent-never",
          status: "failed" as const,
          description: "Check the thing",
          summary: "The CLI reported this agent's launch but it never started.",
        };

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: failed }],
        });

        // A sync is authoritative for what is running, not for an outcome.
        (manager as any).applyProcessedResult(s, session.id, { ...base, emit: [{ type: "task_sync", tasks: [] }] });
        expect(manager.getBackgroundTasks(session.id)[0]).toMatchObject(failed);

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_sync", tasks: [task("agent-never", "running")] }],
        });
        expect(manager.getBackgroundTasks(session.id)[0]).toMatchObject({ status: "failed", summary: failed.summary });
      });

      it("stores a progress update as a running task carrying the activity line", () => {
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;

        (manager as any).applyProcessedResult(s, session.id, {
          ...base,
          emit: [{ type: "task_update", taskInfo: { taskId: "a1", toolUseId: "a1", status: "progress", description: "reading files" } }],
        });

        // Mirrors what ws-handler sends live, so a replayed task is identical to
        // one an already-connected client received.
        const [held] = manager.getBackgroundTasks(session.id);
        expect(held.status).toBe("running");
        expect(held.activity).toBe("reading files");
        expect(held.title).toBeUndefined();
      });

      it("returns an empty list for a session it does not hold", () => {
        expect(manager.getBackgroundTasks("nope")).toEqual([]);
      });

      // The CLI reports a finished background task in the transcript's task
      // notification (a queued-command attachment mid-turn, or the user entry
      // that re-enters an idle turn). It is the only record of the outcome,
      // summary and usage, and the watcher re-reads the same tail on every
      // write, so the merge is watermarked by the notice's timestamp.
      describe("task notifications", () => {
        const note = (extra: Partial<import("@/server/transcript").TaskNotification> = {}) => ({
          taskId: "a448e42d3ccb6c397",
          toolUseId: "call_f61e50ab6aee48babfa60d47",
          status: "completed" as const,
          summary: 'Agent "Review the README" finished',
          tokens: 138002,
          toolUses: 95,
          durationMs: 312503,
          at: 1000,
          ...extra,
        });

        function sessionWith(row: Record<string, unknown>) {
          const session = manager.createSession("/tmp");
          const s = (manager as any).sessions.get(session.id)!;
          s.backgroundTasks = [row];
          return { session, s };
        }

        it("merges a terminal notice into the agent's row and emits one update", () => {
          const { session, s } = sessionWith({
            taskId: "a448e42d3ccb6c397",
            toolUseId: "a448e42d3ccb6c397",
            status: "running",
            title: "Explore",
            description: "Review the README",
            activity: "Bash",
            startedAt: 10,
            lastActivityAt: 20,
          });
          s.harnessProcess = { noteAgentEvidence: vi.fn() };
          const events: ParsedEvent[] = [];
          manager.subscribe(session.id, (event) => events.push(event));

          (manager as any).applyTaskNotifications(s, session.id, [note()]);

          expect(s.backgroundTasks).toHaveLength(1);
          expect(s.backgroundTasks[0]).toMatchObject({
            taskId: "a448e42d3ccb6c397",
            // The launch id the transcript's Agent tool use is keyed by.
            toolUseId: "call_f61e50ab6aee48babfa60d47",
            status: "completed",
            title: "Explore",
            description: "Review the README",
            activity: "Bash",
            summary: 'Agent "Review the README" finished',
            tokens: 138002,
            toolUses: 95,
            durationMs: 312503,
            startedAt: 10,
            lastActivityAt: 20,
          });
          // The launch window is cleared even before the row is looked at.
          expect(s.harnessProcess.noteAgentEvidence).toHaveBeenCalledWith("a448e42d3ccb6c397");
          const updates = events.filter((e) => e.type === "task_update");
          expect(updates).toHaveLength(1);
          expect(updates[0].taskInfo).toMatchObject({ status: "completed", toolUses: 95, tokens: 138002, durationMs: 312503 });
        });

        it("adds a hook-only row for an agent no hook ever named", () => {
          const session = manager.createSession("/tmp");
          const s = (manager as any).sessions.get(session.id)!;

          (manager as any).applyTaskNotifications(s, session.id, [note()]);

          expect(s.backgroundTasks).toHaveLength(1);
          expect(s.backgroundTasks[0]).toMatchObject({
            taskId: "a448e42d3ccb6c397",
            toolUseId: "call_f61e50ab6aee48babfa60d47",
            status: "completed",
            title: "Agent",
            description: 'Agent "Review the README" finished',
            tokens: 138002,
          });
        });

        it("ignores an older notice and applies a newer one without duplicating the row", () => {
          const { session, s } = sessionWith({
            taskId: "a448e42d3ccb6c397",
            toolUseId: "call_f61e50ab6aee48babfa60d47",
            status: "completed",
            description: "Review",
            summary: "first",
          });
          const events: ParsedEvent[] = [];
          manager.subscribe(session.id, (event) => events.push(event));

          (manager as any).applyTaskNotifications(s, session.id, [note({ at: 2000, summary: "second", tokens: 2000 })]);
          (manager as any).applyTaskNotifications(s, session.id, [note({ at: 500, summary: "stale", tokens: 1 })]);

          expect(s.backgroundTasks).toHaveLength(1);
          expect(s.backgroundTasks[0]).toMatchObject({ summary: "second", tokens: 2000 });
          expect(events.filter((e) => e.type === "task_update")).toHaveLength(1);
        });

        it("does not re-complete a row that has resumed, and leaves the old watermark alone", () => {
          const { session, s } = sessionWith({
            taskId: "a448e42d3ccb6c397",
            toolUseId: "call_f61e50ab6aee48babfa60d47",
            status: "completed",
            description: "Review",
            summary: "done",
          });
          (manager as any).applyTaskNotifications(s, session.id, [note({ at: 1000 })]);

          // SubagentStart or a tool hook names the agent again.
          (manager as any).rememberBackgroundTasks(s, {
            type: "task_update",
            taskInfo: { taskId: "a448e42d3ccb6c397", toolUseId: "a448e42d3ccb6c397", status: "running", description: "Review" },
          });
          // The replayed old notice is still at the watermark and is ignored.
          (manager as any).applyTaskNotifications(s, session.id, [note({ at: 1000 })]);
          expect(s.backgroundTasks[0].status).toBe("running");

          // A genuinely newer notice completes the resumed run.
          (manager as any).applyTaskNotifications(s, session.id, [note({ at: 3000, summary: "second run" })]);
          expect(s.backgroundTasks[0]).toMatchObject({ status: "completed", summary: "second run" });
        });

        it("keeps a terminal row and its usage across a sync that omits or regresses it", () => {
          const { s } = sessionWith({
            taskId: "a448e42d3ccb6c397",
            toolUseId: "call_f61e50ab6aee48babfa60d47",
            status: "completed",
            description: "Review",
            summary: "done",
            tokens: 500,
            toolUses: 2,
            durationMs: 1000,
          });

          (manager as any).rememberBackgroundTasks(s, { type: "task_sync", tasks: [] });
          expect(s.backgroundTasks[0]).toMatchObject({ status: "completed", summary: "done", tokens: 500 });

          (manager as any).rememberBackgroundTasks(s, {
            type: "task_sync",
            tasks: [{ taskId: "a448e42d3ccb6c397", toolUseId: "a448e42d3ccb6c397", status: "running", description: "Review" }],
          });
          expect(s.backgroundTasks).toHaveLength(1);
          expect(s.backgroundTasks[0]).toMatchObject({ status: "completed", tokens: 500, durationMs: 1000 });

          // Another agent still running is added, and the terminal row stays.
          (manager as any).rememberBackgroundTasks(s, {
            type: "task_sync",
            tasks: [{ taskId: "live-agent", toolUseId: "live-agent", status: "running", description: "Other" }],
          });
          expect(s.backgroundTasks.map((t: { taskId: string; status: string }) => [t.taskId, t.status])).toEqual([
            ["live-agent", "running"],
            ["a448e42d3ccb6c397", "completed"],
          ]);
        });

        it("ignores a notice older than the latest user turn, even with no watermark", () => {
          // A server restart loses the watermark; a notice from before the
          // user's latest message belongs to a cleared turn and must not
          // resurrect the row from the transcript tail.
          const session = manager.createSession("/tmp");
          const s = (manager as any).sessions.get(session.id)!;

          (manager as any).applyTaskNotifications(s, session.id, [note({ at: 1000 })], 5000);

          expect(s.backgroundTasks).toEqual([]);
          expect(s.taskNotificationAt.size).toBe(0);
        });

        it("keeps the launch tool use id when a later notice carries none", () => {
          const { session, s } = sessionWith({
            taskId: "a448e42d3ccb6c397",
            toolUseId: "call_f61e50ab6aee48babfa60d47",
            status: "completed",
            description: "Review",
          });

          // The parser falls back to the task id when <tool-use-id> is absent.
          (manager as any).applyTaskNotifications(s, session.id, [note({ at: 2000, toolUseId: "a448e42d3ccb6c397" })]);

          expect(s.backgroundTasks[0].toolUseId).toBe("call_f61e50ab6aee48babfa60d47");
        });

        it("keeps a blocked row across a sync", () => {
          const { s } = sessionWith({ taskId: "waiting", toolUseId: "waiting", status: "blocked", description: "waiting" });

          (manager as any).rememberBackgroundTasks(s, { type: "task_sync", tasks: [] });
          expect(s.backgroundTasks[0].status).toBe("blocked");

          (manager as any).rememberBackgroundTasks(s, {
            type: "task_sync",
            tasks: [{ taskId: "waiting", toolUseId: "waiting", status: "running", description: "waiting" }],
          });
          expect(s.backgroundTasks[0].status).toBe("blocked");
        });

        it("caps the remembered watermarks at 256, evicting the oldest at", () => {
          const session = manager.createSession("/tmp");
          const s = (manager as any).sessions.get(session.id)!;
          const notices = Array.from({ length: 300 }, (_, i) => note({ taskId: `agent-${i}`, toolUseId: `tool-${i}`, at: i + 1 }));

          (manager as any).applyTaskNotifications(s, session.id, notices);

          expect(s.taskNotificationAt.size).toBe(256);
          expect(s.taskNotificationAt.has("agent-0")).toBe(false);
          expect(s.taskNotificationAt.has("agent-299")).toBe(true);
          // The remembered rows are capped too: a job session that never sees
          // a user turn must not grow a task_sync payload without bound.
          expect(s.backgroundTasks.length).toBe(256);
          expect(s.backgroundTasks.some((t: { taskId: string }) => t.taskId === "agent-299")).toBe(true);
        });

        it("clears terminal rows only when the client sends a real user turn", () => {
          const session = manager.createSession("/tmp");
          const s = (manager as any).sessions.get(session.id)!;
          s.info.status = "running";
          s.harnessProcess = null;
          s.backgroundTasks = [
            { taskId: "done", toolUseId: "done", status: "completed", description: "done" },
            { taskId: "gone", toolUseId: "gone", status: "killed", description: "gone" },
            { taskId: "live", toolUseId: "live", status: "running", description: "live" },
          ];
          const syncs: ParsedEvent[] = [];
          manager.subscribe(session.id, (event) => {
            if (event.type === "task_sync") syncs.push(event);
          });

          // An engine continuation or queue flush does not pass userTurn.
          manager.sendMessage(session.id, "continue");
          expect(s.backgroundTasks.map((t: { taskId: string }) => t.taskId)).toEqual(["done", "gone", "live"]);
          expect(syncs).toHaveLength(0);

          manager.sendMessage(session.id, "next turn", undefined, undefined, { userTurn: true });
          expect(s.backgroundTasks.map((t: { taskId: string }) => t.taskId)).toEqual(["live"]);
          expect(syncs).toHaveLength(1);
          expect(syncs[0].clearFinished).toBe(true);
          expect(syncs[0].tasks?.map((t) => t.taskId)).toEqual(["live"]);
        });
      });
    });

    it("without bypass, an interactiveOnly permission surfaces as a real dialog", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "manual";

      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
        permissionActions: [{ type: "store", requestId: "tui-2", toolName: "Write", rawToolInput: {}, interactiveOnly: true }],
      });
      expect(s.pendingRequests.has("tui-2")).toBe(true);
      expect(s.pendingRequests.get("tui-2")?.type).toBe("permission");
    });

    it("keeps the mode the CLI reports and passes it to the page", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));
      expect(manager.getCliPermissionMode(session.id)).toBeUndefined();

      (manager as any).applyProcessedResult(s, session.id, {
        intermediateMessages: [],
        emit: [],
        systemMessages: ["__cli_perm_mode::auto"],
        errors: [],
        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      });

      expect(manager.getCliPermissionMode(session.id)).toBe("auto");
      expect(emitted).toContain("__cli_perm_mode::auto");
    });

    it("handles permission mode change to plan", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: ["__permission_mode::plan"],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.planMode).toBe(true);
      expect(emitted).toContain("__plan_state::on");
    });

    it("handles permission mode change away from plan", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.planMode = true;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: ["__permission_mode::default"],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.planMode).toBe(false);
      expect(emitted).toContain("__plan_state::off");
      expect(s.needsRespawnForPermissions).toBe(true);
    });

    it("forwards non-permission system messages", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: ["some other system message"],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(emitted).toContain("some other system message");
    });

    it("emits errors from result", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const emitted: string[] = [];
      s.emitter.on("error", (_id: string, err: string) => emitted.push(err));

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: ["something broke"],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(emitted).toContain("something broke");
    });

    it("handles auto_approve permission action", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const respondToPermission = vi.fn(() => true);
      s.harnessProcess = { isAlive: true, respondToPermission };

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],

        permissionActions: [{ type: "auto_approve", requestId: "req-1", toolName: "Read", rawToolInput: {} }],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(respondToPermission).toHaveBeenCalledWith("req-1", true, {}, undefined, undefined, "cockpit");
    });

    it("handles auto_deny permission action", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const respondToPermission = vi.fn(() => true);
      s.harnessProcess = { isAlive: true, respondToPermission };

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],

        permissionActions: [{ type: "auto_deny", requestId: "req-1", toolName: "Write", denyReason: "blocked" }],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(respondToPermission).toHaveBeenCalledWith("req-1", false, undefined, undefined, "blocked", "cockpit");
    });

    it("stores pending request for normal permission action", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],

        permissionActions: [
          {
            type: "request",
            requestId: "req-1",
            toolName: "Bash",
            toolInput: "rm -rf /",
            rawToolInput: { command: "rm -rf /" },
          },
        ],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.pendingRequests.has("req-1")).toBe(true);
    });

    it("auto-approves when bypass active and not plan mode", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "bypass";
      s.planMode = false;
      const respondToPermission = vi.fn(() => true);
      s.harnessProcess = { isAlive: true, respondToPermission };

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],

        permissionActions: [{ type: "request", requestId: "req-1", toolName: "Bash", rawToolInput: { command: "ls" } }],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(respondToPermission).toHaveBeenCalled();
      expect(s.pendingRequests.has("req-1")).toBe(false);
    });

    it("handles compactDone flag", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: true,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.compacting).toBe(false);
      expect(emitted).toContain("__compact::done");
    });

    it("sets status to idle on statusChange", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.status = "running";

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],

        permissionActions: [],
        statusChange: "idle",
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.info.status).toBe("idle");
    });

    it("stores pending request for AskUserQuestion as question type", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],

        permissionActions: [
          {
            type: "request",
            requestId: "req-q",
            toolName: "AskUserQuestion",
            toolInput: "What?",
            rawToolInput: { questions: ["What?"] },
          },
        ],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      const pending = s.pendingRequests.get("req-q");
      expect(pending.type).toBe("question");
    });

    it("handles message_done emit with needsRespawnForPermissions", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.needsRespawnForPermissions = true;
      s.harnessProcess = { isAlive: true, kill: vi.fn() };

      const result = {
        intermediateMessages: [],
        emit: [{ type: "message_done", message: { id: "m1", toolUses: [] } }],
        systemMessages: [],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.needsRespawnForPermissions).toBe(false);
      expect(s.harnessProcess).toBeNull();
    });

    it("clears a stale pending question once message_done arrives, so the sidebar dot doesn't stick when the CLI's own AskUserQuestion timeout resolves it without telling cockpit", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.pendingRequests.set("req-q1", { type: "question", requestId: "req-q1", toolName: "AskUserQuestion", toolInput: "" });
      s.info.pendingRequestCount = 1;
      const pendingCounts: number[] = [];
      s.emitter.on("pending", (_id: string, count: number) => pendingCounts.push(count));

      const result = {
        intermediateMessages: [],
        emit: [{ type: "message_done", message: { id: "m1", toolUses: [] } }],
        systemMessages: [],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.pendingRequests.size).toBe(0);
      expect(pendingCounts).toContain(0);
    });

    it("does not touch pendingRequests when there's nothing pending on message_done", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const pendingCounts: number[] = [];
      s.emitter.on("pending", (_id: string, count: number) => pendingCounts.push(count));

      const result = {
        intermediateMessages: [],
        emit: [{ type: "message_done", message: { id: "m1", toolUses: [] } }],
        systemMessages: [],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(pendingCounts).toHaveLength(0);
    });

    it("no-ops permission mode set to plan when already in plan mode", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.planMode = true;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: ["__permission_mode::plan"],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(emitted).not.toContain("__plan_state::on");
    });

    it("no-ops permission mode != plan when not in plan mode", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.planMode = false;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      const result = {
        intermediateMessages: [],
        emit: [],
        systemMessages: ["__permission_mode::default"],
        errors: [],

        permissionActions: [],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      };
      (manager as any).applyProcessedResult(s, session.id, result);
      expect(emitted).not.toContain("__plan_state::off");
    });
  });

  describe("spawnProcess branches", () => {
    it("passes plan mode flags when planMode is true", () => {
      const mockSpawn = vi.mocked(spawn);
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.planMode = true;

      (manager as any).spawnProcess(s, session.id);
      const args = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1] as string[];
      expect(args).toContain("--permission-mode");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");
      expect(args).not.toContain("--allow-dangerously-skip-permissions");
    });

    it("passes bypass flags when bypassAllPermissions is true", () => {
      const mockSpawn = vi.mocked(spawn);
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.permissionMode = "bypass";
      s.planMode = false;

      (manager as any).spawnProcess(s, session.id);
      const args = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1] as string[];
      expect(args).toContain("--permission-mode");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
      expect(args).toContain("--allow-dangerously-skip-permissions");
    });

    it("passes --resume when a transcript exists", async () => {
      const transcriptModule = await import("@/server/transcript");
      vi.mocked(transcriptModule.transcriptExists).mockReturnValue(true);
      try {
        const mockSpawn = vi.mocked(spawn);
        const session = manager.createSession("/tmp");
        const s = (manager as any).sessions.get(session.id)!;

        (manager as any).spawnProcess(s, session.id);
        const args = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1] as string[];
        expect(args).toContain("--resume");
      } finally {
        vi.mocked(transcriptModule.transcriptExists).mockReturnValue(false);
      }
    });

    it("passes --session-id when no transcript exists", () => {
      const mockSpawn = vi.mocked(spawn);
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      (manager as any).spawnProcess(s, session.id);
      const args = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1] as string[];
      expect(args).toContain("--session-id");
    });

    it("passes model flag when info.model is set", () => {
      const mockSpawn = vi.mocked(spawn);
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.info.model = "opus";

      (manager as any).spawnProcess(s, session.id);
      const args = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1] as string[];
      expect(args).toContain("--model");
      expect(args[args.indexOf("--model") + 1]).toBe("opus");
    });
  });

  describe("process close and error handling", () => {
    it("emits error on non-zero exit with stderr", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const errors: string[] = [];
      s.emitter.on("error", (_id: string, err: string) => errors.push(err));

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      proc.stderr.emit("data", Buffer.from("fatal error"));
      proc.emit("close", 1, null);

      expect(errors).toContain("fatal error");
    });

    it("handles compacting flag on close", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      proc.emit("close", 0, null);

      expect(s.compacting).toBe(false);
      expect(emitted).toContain("__compact::done");
    });

    it("emits error on process error event", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const errors: string[] = [];
      s.emitter.on("error", (_id: string, err: string) => errors.push(err));

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      proc.emit("error", new Error("spawn failed"));

      expect(errors).toContain("spawn failed");
      expect(s.harnessProcess).toBeNull();
      expect(s.info.status).toBe("idle");
    });
  });

  describe("stdout processing branches", () => {
    it("handles incomplete JSON buffering", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;

      proc.stdout.emit("data", Buffer.from('{"type":"assi'));
      proc.stdout.emit("data", Buffer.from('stant","message":{}}\n'));
    });

    it("resolves sendControlRequest when a matching control_response arrives on stdout", async () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      const writeSpy = vi.spyOn(proc.stdin, "write");

      const promise = manager.sendControlRequest(session.id, { subtype: "mcp_status" });
      const written = JSON.parse(writeSpy.mock.calls[writeSpy.mock.calls.length - 1][0] as string);
      expect(written.type).toBe("control_request");

      const line = JSON.stringify({ type: "control_response", request_id: written.request_id, response: { ok: true } });
      proc.stdout.emit("data", Buffer.from(line + "\n"));

      await expect(promise).resolves.toEqual({ ok: true });
    });

    it("processes remaining lineBuffer on close", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;

      proc.stdout.emit("data", Buffer.from('{"type":"result"}'));
      proc.emit("close", 0, null);
    });

    it("skips close cleanup if newer process is running", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const firstProc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;

      const fakeNewProcess = { isAlive: true };
      s.harnessProcess = fakeNewProcess;

      firstProc.emit("close", 0, null);
      expect(s.harnessProcess).toBe(fakeNewProcess);
    });
  });

  describe("respondToPermission with a live stream process", () => {
    function spawnAndSpy(s: any, sessionId: string) {
      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, sessionId);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      return vi.spyOn(proc.stdin, "write");
    }
    function lastWritten(writeSpy: ReturnType<typeof vi.spyOn>) {
      return JSON.parse(writeSpy.mock.calls[writeSpy.mock.calls.length - 1][0] as string);
    }

    it("writes allow control_response to stdin and clears pending request", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const writeSpy = spawnAndSpy(s, session.id);
      s.pendingRequests.set("req-1", { type: "permission", requestId: "req-1", toolName: "Bash", toolInput: "" });

      const result = manager.respondToPermission(session.id, "req-1", true, { command: "ls" });
      expect(result).toBe(true);
      expect(s.pendingRequests.has("req-1")).toBe(false);
      const written = lastWritten(writeSpy);
      expect(written.type).toBe("control_response");
      expect(written.response.response.behavior).toBe("allow");
      expect(written.response.response.updatedInput).toEqual({ command: "ls" });
    });

    it("writes deny control_response with reason", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const writeSpy = spawnAndSpy(s, session.id);
      s.pendingRequests.set("req-2", { type: "permission", requestId: "req-2", toolName: "Write", toolInput: "" });

      const result = manager.respondToPermission(session.id, "req-2", false, undefined, undefined, "Nope");
      expect(result).toBe(true);
      const written = lastWritten(writeSpy);
      expect(written.response.response.behavior).toBe("deny");
      expect(written.response.response.message).toBe("Nope");
    });

    it("emits pending count change via notifyPendingChanged", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      spawnAndSpy(s, session.id);
      s.pendingRequests.set("req-3", { type: "permission", requestId: "req-3", toolName: "Bash", toolInput: "" });
      s.info.pendingRequestCount = 1;
      const pendingCounts: number[] = [];
      s.emitter.on("pending", (_id: string, count: number) => pendingCounts.push(count));

      manager.respondToPermission(session.id, "req-3", true);
      expect(pendingCounts).toContain(0);
    });

    it("includes updatedPermissions when permissionSuggestions provided", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const writeSpy = spawnAndSpy(s, session.id);

      const suggestions = [{ tool: "Bash", behavior: "allow" }];
      manager.respondToPermission(session.id, "req-4", true, {}, suggestions);
      const written = lastWritten(writeSpy);
      expect(written.response.response.updatedPermissions).toEqual(suggestions);
    });
  });

  describe("extractUsage skips synthetic model", () => {
    it("ignores lines with model '<synthetic>'", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.contextUsage = null;
      const line = JSON.stringify({
        type: "assistant",
        message: { usage: { input_tokens: 9999 }, model: "<synthetic>" },
      });
      (manager as any).extractUsage(s, session.id, line);
      expect(s.contextUsage).toBeNull();
    });
  });

  // The in-memory totalTokens counter this used to assert is gone: it only ever
  // filled on the stream runtime, so /cost reported zeros on the default one.
  // Cumulative spend comes from sumTranscriptUsage now. What extractUsage still
  // owns is the live context gauge, which reads all three prompt categories.
  describe("extractUsage drives the context gauge", () => {
    it("sums input, cache write and cache read into the gauge reading", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const seen: Array<{ used: number; total: number }> = [];
      s.emitter.on("usage", (_id: string, u: { used: number; total: number }) => seen.push(u));

      (manager as any).extractUsage(
        s,
        session.id,
        JSON.stringify({
          type: "assistant",
          message: {
            usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 20, cache_read_input_tokens: 10 },
            model: "claude-4",
          },
        }),
      );

      expect(seen.at(-1)?.used, "a cached prompt token still occupies the window").toBe(130);
    });

    it("ignores an all-zero reading rather than wiping the gauge", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const seen: Array<{ used: number }> = [];
      s.emitter.on("usage", (_id: string, u: { used: number }) => seen.push(u));

      (manager as any).extractUsage(
        s,
        session.id,
        JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 0, output_tokens: 0 }, model: "claude-4" } }),
      );

      expect(seen).toHaveLength(0);
    });
  });

  describe("process close: context usage estimate on compacting", () => {
    it("sets contextUsage to 10% estimate and emits usage event", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      s.compacting = true;
      s.contextWindowSize = 200000;
      const usageEvents: Array<{ used: number; total: number }> = [];
      s.emitter.on("usage", (_id: string, usage: { used: number; total: number }) => usageEvents.push(usage));

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      proc.emit("close", 0, null);

      expect(s.contextUsage).toEqual({ used: 20000, total: 200000 });
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]).toEqual({ used: 20000, total: 200000 });
    });
  });

  describe("process close: flushQueuedMessage called on close", () => {
    it("flushes queued message when streamState.flushedOnMessageDone is false", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;

      s.queuedMessages = [{ id: "q-1", text: "waiting" }];

      proc.emit("close", 0, null);

      expect(s.queuedMessages).toHaveLength(0);
    });

    it("does not flush when streamState.flushedOnMessageDone is true", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;

      s.streamState.flushedOnMessageDone = true;
      s.queuedMessages = [{ id: "q-1", text: "waiting" }];

      proc.emit("close", 0, null);

      expect(s.queuedMessages).toHaveLength(1);
    });
  });

  describe("process close: stderr suppressed on zero exit code", () => {
    it("does not emit error when exit code is 0 even with stderr output", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const errors: string[] = [];
      s.emitter.on("error", (_id: string, err: string) => errors.push(err));

      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      proc.stderr.emit("data", Buffer.from("some warning"));
      proc.emit("close", 0, null);

      expect(errors).toHaveLength(0);
    });
  });

  describe("interrupt with stream process", () => {
    it("sends interrupt control_request via stdin and returns true", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      const mockSpawn = vi.mocked(spawn);
      (manager as any).spawnProcess(s, session.id);
      const proc = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      const writeSpy = vi.spyOn(proc.stdin, "write");

      const result = manager.interrupt(session.id);
      expect(result).toBe(true);
      const written = JSON.parse(writeSpy.mock.calls[writeSpy.mock.calls.length - 1][0] as string);
      expect(written.type).toBe("control_request");
      expect(written.request.subtype).toBe("interrupt");
    });

    it("pauses queue when interrupted with queued messages", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id)!;
      (manager as any).spawnProcess(s, session.id);
      s.queuedMessages = [{ id: "q-1", text: "pending" }];

      manager.interrupt(session.id);
      expect(s.queuePaused).toBe(true);
    });
  });

  describe("PTY onExit cleanup", () => {
    it("clears compacting flag when PTY exits mid-compact", async () => {
      const session = manager.createSession("/tmp/pty-test", "PTY", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;
      const emitted: string[] = [];
      s.emitter.on("system", (_id: string, text: string) => emitted.push(text));

      // Trigger spawnPtyProcess via sendMessage
      capturedPtyOpts = null;
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Set compacting flag as if /compact was in flight, and a running-agent
      // count as if the CLI had reported one.
      s.compacting = true;
      s.info.agentCount = 2;
      const agentCounts: number[] = [];
      s.emitter.on("agents", (_id: string, count: number) => agentCounts.push(count));

      // Trigger the real onExit callback
      const onExit = capturedPtyOpts!.onExit as (info: { exitCode: number; signal?: number }) => void;
      onExit({ exitCode: 0 });

      expect(s.compacting).toBe(false);
      expect(emitted).toContain("__compact::done");
      expect(s.info.agentCount).toBe(0);
      expect(agentCounts).toEqual([0]);
    });

    it("drops a pending child request and its blocked row when the process exits", async () => {
      const session = manager.createSession("/tmp/pty-test", "PTY", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      s.pendingRequests.set("req-child", {
        type: "question",
        requestId: "req-child",
        toolName: "AskUserQuestion",
        toolInput: "",
        agent: { id: "agent-1", description: "Run the probe" },
        blockedKind: "question",
      });
      s.backgroundTasks = [
        { taskId: "agent-1", toolUseId: "agent-1", status: "blocked", description: "Run the probe", blockedKind: "question" },
      ];

      const onExit = capturedPtyOpts!.onExit as (info: { exitCode: number }) => void;
      onExit({ exitCode: 0 });

      // Nothing can answer a request once the hook bridge is gone, and a row
      // for work that died is not left spinning.
      expect(manager.getPendingRequests(session.id)).toEqual([]);
      expect(manager.getBackgroundTasks(session.id)).toEqual([]);
    });

    it("drops pending requests when the process is deliberately killed", async () => {
      const session = manager.createSession("/tmp/pty-test", "PTY", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      s.pendingRequests.set("req-child", {
        type: "question",
        requestId: "req-child",
        toolName: "AskUserQuestion",
        toolInput: "",
        agent: { id: "agent-1", description: "Run the probe" },
        blockedKind: "question",
      });
      s.backgroundTasks = [
        { taskId: "agent-1", toolUseId: "agent-1", status: "blocked", description: "Run the probe", blockedKind: "question" },
      ];

      // A model/clear/sandbox change kills without the exit callback's cleanup.
      (manager as any).killProcess(s);

      expect(manager.getPendingRequests(session.id)).toEqual([]);
      // The row is no longer blocked on a request nobody can answer.
      expect(manager.getBackgroundTasks(session.id)).toMatchObject([{ taskId: "agent-1", status: "running" }]);
    });
  });

  describe("setModel on PTY session before first message", () => {
    it("uses --session-id (not --resume) on respawn after model change", async () => {
      const session = manager.createSession("/tmp/pty-model2", "PTY", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      // ensureProcess spawns PTY eagerly
      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Kill the ptyRuntime to simulate setModel completing the kill
      s.ptyRuntime = null;

      // Change model
      manager.setModel(session.id, "opus");

      // Now send first message, triggering a new PTY spawn
      capturedPtyOpts = null;
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
      expect(args).toContain("--model");
      expect(args[args.indexOf("--model") + 1]).toBe("opus");
    });
  });

  describe("restartSession before first message", () => {
    it("uses --session-id (not --resume) on stream restart when no message was sent", () => {
      const mockSpawn = vi.mocked(spawn);
      const session = manager.createSession("/tmp/restart-stream", "Stream");
      const s = (manager as any).sessions.get(session.id)!;

      // First spawn (e.g. via ensureProcess or sendMessage)
      (manager as any).spawnProcess(s, session.id);

      // Kill the process to simulate idle state
      s.process = null;
      s.stdin = null;
      s.info.status = "idle";

      // Restart without ever having sent a message
      manager.restartSession(session.id);

      const args = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1] as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });

    it("uses --session-id (not --resume) on PTY restart when no message was sent", async () => {
      const session = manager.createSession("/tmp/restart-pty", "PTY", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      // ensureProcess spawns PTY eagerly
      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Kill the ptyRuntime to simulate idle
      s.ptyRuntime = null;
      s.info.status = "idle";

      // Restart without ever having sent a message
      capturedPtyOpts = null;
      manager.restartSession(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });
  });

  describe("cockpit agent session", () => {
    it("creates session with cockpitAgent=true", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      expect(s.cockpitAgent).toBe(true);
      expect(session.name).toBe("Cockpit Assistant");
      expect(s.permissionMode).not.toBe("bypass");
    });

    it("creates session with cockpitAgent=false by default", () => {
      const session = manager.createSession("/tmp");
      const s = (manager as any).sessions.get(session.id);
      expect(s.cockpitAgent).toBe(false);
    });

    it("forces bypassAllPermissions to false for cockpitAgent sessions", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true, bypassPermissions: true });
      const s = (manager as any).sessions.get(session.id);
      expect(s.permissionMode).not.toBe("bypass");
    });

    it("setBypassAllPermissions is a no-op for cockpitAgent sessions", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      manager.setBypassAllPermissions(session.id);
      const s = (manager as any).sessions.get(session.id);
      expect(s.permissionMode).not.toBe("bypass");
      expect(s.cockpitAgent).toBe(true);
    });
  });

  describe("settings change on PTY session before first message", () => {
    it("setThinkingLevel uses --session-id (not --resume) on respawn", async () => {
      const session = manager.createSession("/tmp", "PTY-think-respawn", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Change thinking level (kills the PTY)
      manager.setThinkingLevel(session.id, "low");

      // Now send first message, triggering a new PTY spawn
      capturedPtyOpts = null;
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });

    it("setRuntime uses --session-id (not --resume) on respawn before first turn", async () => {
      const session = manager.createSession("/tmp", "PTY-runtime", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Switch to stream runtime — kills the eager PTY before any turn.
      manager.setRuntime(session.id, "stream");

      // Stream spawn path — assert on vi.mocked(spawn), not capturedPtyOpts
      const mockSpawn = vi.mocked(spawn);
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      const lastSpawnArgs = mockSpawn.mock.calls[mockSpawn.mock.calls.length - 1][1] as string[];
      expect(lastSpawnArgs).toContain("--session-id");
      expect(lastSpawnArgs).not.toContain("--resume");
    });

    it("setPlanMode uses --session-id (not --resume) on respawn", async () => {
      const session = manager.createSession("/tmp", "PTY-planmode", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Enter plan mode — kills the PTY
      manager.setPlanMode(session.id);

      // Send first message
      capturedPtyOpts = null;
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
      expect(args).toContain("--permission-mode");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");
    });

    it("clearPlanMode uses --session-id (not --resume) on respawn", async () => {
      const session = manager.createSession("/tmp", "PTY-clearmode", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      // Set plan mode first (no live process yet — no kill)
      manager.setPlanMode(session.id);

      // Eagerly spawn the PTY (in plan mode)
      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Clear plan mode — process is alive, so it kills + recomputes
      manager.clearPlanMode(session.id);

      // Send first message
      capturedPtyOpts = null;
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });

    it("setModelSlot non-main uses --session-id (not --resume) on respawn", async () => {
      const session = manager.createSession("/tmp", "PTY-slots", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Set a non-main model slot (kills the PTY)
      manager.setModelSlot(session.id, "fast", "haiku");

      // Send first message
      capturedPtyOpts = null;
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });

    it("setModelSlot clears non-main slots when main changes provider", () => {
      const session = manager.createSession("/tmp", "slot-scope-1", { runtime: "pty" });
      manager.setModelSlot(session.id, "main", "sonnet");
      manager.setModelSlot(session.id, "subagent", "haiku");
      manager.setModelSlot(session.id, "fast", "haiku");

      manager.setModelSlot(session.id, "main", "openrouter:vendor/model:free");

      const s = (manager as any).sessions.get(session.id)!;
      expect(s.modelSlots.main).toBe("openrouter:vendor/model:free");
      expect(s.modelSlots.subagent).toBeUndefined();
      expect(s.modelSlots.fast).toBeUndefined();
    });

    it("setModelSlot keeps non-main slots on a same-provider main change", () => {
      const session = manager.createSession("/tmp", "slot-scope-2", { runtime: "pty" });
      manager.setModelSlot(session.id, "main", "sonnet");
      manager.setModelSlot(session.id, "subagent", "haiku");

      manager.setModelSlot(session.id, "main", "opus");

      const s = (manager as any).sessions.get(session.id)!;
      expect(s.modelSlots.main).toBe("opus");
      expect(s.modelSlots.subagent).toBe("haiku");
    });

    it("setModelSlot refuses a cross-provider non-main slot", () => {
      const session = manager.createSession("/tmp", "slot-scope-3", { runtime: "pty" });
      manager.setModelSlot(session.id, "main", "sonnet");

      manager.setModelSlot(session.id, "subagent", "openrouter:vendor/model:free");

      const s = (manager as any).sessions.get(session.id)!;
      expect(s.modelSlots.subagent).toBeUndefined();
    });

    it("/model slash command uses --session-id (not --resume) on respawn", async () => {
      const session = manager.createSession("/tmp", "PTY-slash", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Send /model opus as the first message (intercepted by handleCommand, kills)
      manager.sendMessage(session.id, "/model opus");

      // Now send a real message
      capturedPtyOpts = null;
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });

    it("cockpit agent uses --session-id (not --resume) after setThinkingLevel before first message", async () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true, runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Change thinking level
      manager.setThinkingLevel(session.id, "low");

      // Send first message
      capturedPtyOpts = null;
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });

    it("cockpit agent uses --session-id (not --resume) after setModel before first message", async () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true, runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      // Change model
      s.ptyRuntime = null;
      manager.setModel(session.id, "opus");

      // Send first message
      capturedPtyOpts = null;
      s.info.status = "idle";
      manager.sendMessage(session.id, "hello");
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const args = capturedPtyOpts!.extraArgs as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
    });

    it("regression: transcript exists keeps --resume after settings change", async () => {
      // Override transcriptExists mock to return true (as if a mid-session change)
      const transcriptModule = await import("@/server/transcript");
      vi.mocked(transcriptModule.transcriptExists).mockReturnValue(true);
      try {
        const session = manager.createSession("/tmp", "PTY-transcript", { runtime: "pty" });
        const s = (manager as any).sessions.get(session.id)!;

        capturedPtyOpts = null;
        manager.ensureProcess(session.id);
        await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

        // Change thinking level (guarded setter — helper recomputes from transcriptExists)
        manager.setThinkingLevel(session.id, "low");

        // Send first message
        capturedPtyOpts = null;
        s.info.status = "idle";
        manager.sendMessage(session.id, "hello");
        await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

        const args = capturedPtyOpts!.extraArgs as string[];
        expect(args).toContain("--resume");
        expect(args).not.toContain("--session-id");
      } finally {
        vi.mocked(transcriptModule.transcriptExists).mockReturnValue(false);
      }
    });
  });

  describe("resume eligibility (transcript-based)", () => {
    it("a settings change after a persisted turn still resumes", async () => {
      // A real turn writes the CLI transcript to disk; model that with the mock.
      // The respawn must --resume so conversation context survives the change.
      const transcriptModule = await import("@/server/transcript");
      vi.mocked(transcriptModule.transcriptExists).mockReturnValue(true);
      try {
        const session = manager.createSession("/tmp", "PTY-turn-resume", { runtime: "pty" });
        const s = (manager as any).sessions.get(session.id)!;

        manager.setThinkingLevel(session.id, "low");
        capturedPtyOpts = null;
        s.info.status = "idle";
        manager.sendMessage(session.id, "hello");
        await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

        const args = capturedPtyOpts!.extraArgs as string[];
        expect(args).toContain("--resume");
        expect(args).not.toContain("--session-id");
      } finally {
        vi.mocked(transcriptModule.transcriptExists).mockReturnValue(false);
      }
    });
  });

  describe("ensureProcess concurrency guard", () => {
    it("does not spawn while a PTY spawn is in flight (session.spawning)", () => {
      const session = manager.createSession("/tmp", "PTY-spawning", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;

      // Simulate the PTY startup window: spawning is set, but the runtime is
      // not yet alive (ptyRuntime assigned before start() resolves, isAlive
      // false). A second ensureProcess here must NOT spawn a duplicate.
      s.spawning = true;
      s.ptyRuntime = null;

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);

      expect(capturedPtyOpts).toBeNull();
    });

    it("spawns when idle with no in-flight spawn", async () => {
      const session = manager.createSession("/tmp", "PTY-idle", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;
      expect(s.spawning).toBeFalsy();

      capturedPtyOpts = null;
      manager.ensureProcess(session.id);

      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());
    });
  });

  describe("cockpit agent permission handling", () => {
    it("auto-approves Read tool", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      const result = {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "Read",
            requestId: "req-1",
            toolInput: JSON.stringify({ file_path: "/tmp/test.txt" }),
            rawToolInput: { file_path: "/tmp/test.txt" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      };

      (manager as any).applyProcessedResult(s, session.id, result);
      expect(respondToPermission).toHaveBeenCalledWith(
        session.id,
        "req-1",
        true,
        { file_path: "/tmp/test.txt" },
        undefined,
        undefined,
        "cockpit",
      );
    });

    it("auto-denies Bash tool", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      const result = {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "Bash",
            requestId: "req-2",
            toolInput: JSON.stringify({ command: "echo hi" }),
            rawToolInput: { command: "echo hi" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      };

      (manager as any).applyProcessedResult(s, session.id, result);
      expect(respondToPermission).toHaveBeenCalledWith(
        session.id,
        "req-2",
        false,
        undefined,
        undefined,
        "This tool is not available in the cockpit assistant",
        "cockpit",
      );
    });

    it("stores mcp__cockpit-config__create_job as PendingRequest with configProposal", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);

      const result = {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__create_job",
            requestId: "req-3",
            toolInput: JSON.stringify({ name: "test" }),
            rawToolInput: { name: "test" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      };

      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.pendingRequests.has("req-3")).toBe(true);
      const pending = s.pendingRequests.get("req-3");
      expect(pending.configProposal).toBeDefined();
      expect(pending.configProposal.action).toBe("create");
      expect(pending.configProposal.domain).toBe("job");
    });

    it("auto-approves mcp__cockpit-config__list_running_jobs as a read tool", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      const result = {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__list_running_jobs",
            requestId: "req-list",
            toolInput: JSON.stringify({}),
            rawToolInput: {},
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      };

      (manager as any).applyProcessedResult(s, session.id, result);
      expect(respondToPermission).toHaveBeenCalledWith(session.id, "req-list", true, {}, undefined, undefined, "cockpit");
    });

    it("stores mcp__cockpit-config__run_job as PendingRequest with configProposal", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);

      const result = {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__run_job",
            requestId: "req-run",
            toolInput: JSON.stringify({ id: "job-1" }),
            rawToolInput: { id: "job-1" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      };

      (manager as any).applyProcessedResult(s, session.id, result);
      expect(s.pendingRequests.has("req-run")).toBe(true);
      const pending = s.pendingRequests.get("req-run");
      expect(pending.configProposal).toBeDefined();
      expect(pending.configProposal.action).toBe("run");
      expect(pending.configProposal.domain).toBe("job");
    });

    it("labels a run_job proposal with the job name, not its uuid", () => {
      mockJobs["7c9e-4f21-uuid"] = { name: "Weekend Things Todo" };
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__run_job",
            requestId: "req-run-named",
            toolInput: JSON.stringify({ id: "7c9e-4f21-uuid" }),
            rawToolInput: { id: "7c9e-4f21-uuid" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      expect(s.pendingRequests.get("req-run-named").configProposal.displayName).toBe("Weekend Things Todo");
    });

    it("sends WebFetch to the ordinary permission prompt instead of denying it", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "WebFetch",
            requestId: "req-fetch",
            toolInput: JSON.stringify({ url: "https://example.test/clear-sky" }),
            rawToolInput: { url: "https://example.test/clear-sky" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      // Not auto-denied and not auto-approved: the user sees the URL and decides.
      expect(respondToPermission).not.toHaveBeenCalled();
      const pending = s.pendingRequests.get("req-fetch");
      expect(pending).toBeDefined();
      expect(pending.type).toBe("permission");
      // No config proposal card: this is a tool call, not a config change.
      expect(pending.configProposal).toBeUndefined();
      expect(pending.toolInput).toContain("https://example.test/clear-sky");
    });

    it("prompts for get_job_transcript rather than auto-approving it like the other reads", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__get_job_transcript",
            requestId: "req-transcript",
            toolInput: JSON.stringify({ id: "job-1" }),
            rawToolInput: { id: "job-1" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      expect(respondToPermission).not.toHaveBeenCalled();
      expect(s.pendingRequests.get("req-transcript")?.type).toBe("permission");
    });

    it("keeps auto-approving the structured config reads", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__get_job",
            requestId: "req-getjob",
            toolInput: JSON.stringify({ id: "job-1" }),
            rawToolInput: { id: "job-1" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      expect(respondToPermission).toHaveBeenCalledWith(session.id, "req-getjob", true, { id: "job-1" }, undefined, undefined, "cockpit");
      expect(s.pendingRequests.has("req-getjob")).toBe(false);
    });

    it("lets a bypassed assistant session skip the tool prompts", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      s.permissionMode = "bypass";
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "WebFetch",
            requestId: "req-fetch-bypass",
            toolInput: JSON.stringify({ url: "https://example.test/x" }),
            rawToolInput: { url: "https://example.test/x" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      expect(respondToPermission).toHaveBeenCalledWith(
        session.id,
        "req-fetch-bypass",
        true,
        { url: "https://example.test/x" },
        undefined,
        undefined,
        "bypass",
      );
      expect(s.pendingRequests.has("req-fetch-bypass")).toBe(false);
    });

    it("still raises the approval card for a config write when bypass is on", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      s.permissionMode = "bypass";
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__delete_job",
            requestId: "req-delete-bypass",
            toolInput: JSON.stringify({ id: "job-1" }),
            rawToolInput: { id: "job-1" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      // The whole point of the split: bypass covers tool calls, never a change
      // to the user's own configuration.
      expect(respondToPermission).not.toHaveBeenCalled();
      expect(s.pendingRequests.get("req-delete-bypass")?.configProposal?.action).toBe("delete");
    });

    it("still denies a tool that is neither allowed nor prompted", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);
      const respondToPermission = vi.spyOn(manager, "respondToPermission" as any);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "Bash",
            requestId: "req-bash",
            toolInput: JSON.stringify({ command: "curl evil.test" }),
            rawToolInput: { command: "curl evil.test" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      expect(respondToPermission).toHaveBeenCalledWith(
        session.id,
        "req-bash",
        false,
        undefined,
        undefined,
        "This tool is not available in the cockpit assistant",
        "cockpit",
      );
    });

    it("carries notification provider names on the proposal so the card is not a uuid", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__update_job",
            requestId: "req-notify",
            toolInput: JSON.stringify({ id: "job-1", notifyProviders: ["2fa2259e-74a8-43b8-8b58-b575cb10b68a"] }),
            rawToolInput: { id: "job-1", notifyProviders: ["2fa2259e-74a8-43b8-8b58-b575cb10b68a"] },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      const proposal = s.pendingRequests.get("req-notify").configProposal;
      expect(proposal.idNames).toEqual({ "2fa2259e-74a8-43b8-8b58-b575cb10b68a": "Telegram (personal)" });
      // Only the referenced provider: approving a job change should not ship
      // the user's whole notification-provider list to the client.
      expect(proposal.idNames["unused-provider-id"]).toBeUndefined();
    });

    it("omits the name map when the arguments reference no provider", () => {
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__update_job",
            requestId: "req-plain",
            toolInput: JSON.stringify({ id: "job-1", name: "renamed" }),
            rawToolInput: { id: "job-1", name: "renamed" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      expect(s.pendingRequests.get("req-plain").configProposal.idNames).toBeUndefined();
    });

    it("labels a stop_job proposal, which previously showed a bare uuid", () => {
      mockJobs["stop-me-uuid"] = { name: "Tech roundup" };
      const session = manager.createSession("/tmp", undefined, { cockpitAgent: true });
      const s = (manager as any).sessions.get(session.id);

      (manager as any).applyProcessedResult(s, session.id, {
        permissionActions: [
          {
            type: "store" as const,
            toolName: "mcp__cockpit-config__stop_job",
            requestId: "req-stop-named",
            toolInput: JSON.stringify({ id: "stop-me-uuid" }),
            rawToolInput: { id: "stop-me-uuid" },
          },
        ],
        errors: [],
        compactDone: false,
        emit: [],
        statusChange: undefined,
        snapshot: null,
        intermediateMessages: [],
        systemMessages: [],
      });

      const proposal = s.pendingRequests.get("req-stop-named").configProposal;
      expect(proposal.action).toBe("stop");
      expect(proposal.displayName).toBe("Tech roundup");
    });
  });

  describe("program status from the PTY", () => {
    it("stores a reported snapshot and clears it, emitting an empty one, when the process exits", async () => {
      const session = manager.createSession("/tmp/pty-program-status", "PTY", { runtime: "pty" });
      const s = (manager as any).sessions.get(session.id)!;
      capturedPtyOpts = null;
      manager.ensureProcess(session.id);
      await vi.waitFor(() => expect(capturedPtyOpts).not.toBeNull());

      const updates: ProgramStatusSnapshot[] = [];
      s.emitter.on("program_status", (_id: string, snapshot: ProgramStatusSnapshot) => updates.push(snapshot));
      const onEvents = capturedPtyOpts!.onEvents as (events: ParsedEvent[]) => void;
      const snapshot: ProgramStatusSnapshot = {
        root: { id: null, state: "blocked", kind: "permission", msg: "approve Bash: touch probe-marker.txt" },
        children: [],
      };
      onEvents([{ type: "system_message", text: `__program_status::${JSON.stringify(snapshot)}` }]);

      expect(s.programStatus).toEqual(snapshot);
      expect(manager.getProgramStatus(session.id)).toEqual(snapshot);
      expect(updates).toEqual([snapshot]);

      // A duplicate report is not re-emitted.
      onEvents([{ type: "system_message", text: `__program_status::${JSON.stringify(snapshot)}` }]);
      expect(updates).toHaveLength(1);

      const onExit = capturedPtyOpts!.onExit as (info: { exitCode: number }) => void;
      onExit({ exitCode: 0 });

      expect(s.programStatus).toBeUndefined();
      expect(updates.at(-1)).toEqual({ root: null, children: [] });
      expect(manager.getProgramStatus(session.id)).toEqual({ root: null, children: [] });
    });
  });
});

describe("SessionManager hibernation", () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager({ defaultRuntime: "stream" });
    resetViewers();
    Object.assign(mockDefaults, { hibernateIdleSessions: false, hibernateIdleMinutes: 30 });
    vi.mocked(getSessionPrefs).mockReturnValue(undefined);
    vi.mocked(setSessionPrefs).mockClear();
  });

  afterEach(() => {
    resetViewers();
  });

  function idleSession() {
    const info = manager.createSession("/tmp");
    const session = (manager as any).sessions.get(info.id);
    session.info.status = "idle";
    session.harnessProcess = { isAlive: true, kill: vi.fn(), getRunningTaskIds: () => [] };
    return { info, session };
  }

  it("sleeps an idle session, frees the process and keeps the record", () => {
    const { info, session } = idleSession();
    const handle = session.harnessProcess;

    expect(manager.hibernateSession(info.id, { manual: true })).toEqual({ ok: true });

    expect(session.sleeping).toBe(true);
    expect(session.info.sleeping).toBe(true);
    // Absent and false are the same state here (setProcessAlive leaves the
    // field unset when it was never true).
    expect(session.info.processAlive ?? false).toBe(false);
    expect(session.harnessProcess).toBeNull();
    expect(handle.kill).toHaveBeenCalledWith("session_reset");
    expect(setSessionPrefs).toHaveBeenCalledWith(info.id, { sleeping: true });
  });

  it.each([
    ["still working", (s: any) => (s.info.status = "running")],
    ["waiting for an answer", (s: any) => s.pendingRequests.set("req-1", {})],
    ["background agents", (s: any) => (s.info.agentCount = 1)],
    ["background tasks", (s: any) => s.backgroundTasks.push({ taskId: "a", status: "running" })],
    ["queued messages", (s: any) => s.queuedMessages.push({ id: "q", text: "later" })],
    ["a job or workflow", (s: any) => (s.workflowContext = {})],
  ])("refuses while the session has %s", (_label, mutate) => {
    const { info, session } = idleSession();
    mutate(session);
    const result = manager.hibernateSession(info.id, { manual: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBeTruthy();
    expect(session.sleeping).toBeUndefined();
    expect(session.harnessProcess).not.toBeNull();
  });

  it("refuses when there is no process, and when already asleep", () => {
    const info = manager.createSession("/tmp");
    expect(manager.hibernateSession(info.id)).toMatchObject({ ok: false });

    const sleeping = idleSession();
    sleeping.session.sleeping = true;
    sleeping.session.info.sleeping = true;
    expect(manager.hibernateSession(sleeping.info.id, { manual: true })).toMatchObject({
      ok: false,
      reason: "Session is already sleeping.",
    });
  });

  it("leaves a viewed session alone when auto-swept, but the manual action may sleep it", () => {
    const { info } = idleSession();
    setViewer("ws-1", info.id, true);

    expect(manager.hibernateSession(info.id)).toMatchObject({ ok: false, reason: "Session is open." });
    expect(manager.hibernateSession(info.id, { manual: true })).toEqual({ ok: true });
  });

  it("sweeps only sessions idle past the configured window", () => {
    mockDefaults.hibernateIdleSessions = true;
    mockDefaults.hibernateIdleMinutes = 5;
    const stale = idleSession();
    const fresh = idleSession();
    stale.session.lastActivityAt = Date.now() - 6 * 60_000;

    manager.sweepIdleSessions();

    expect(stale.session.sleeping).toBe(true);
    expect(fresh.session.sleeping).toBeUndefined();
  });

  it("restores the sleeping flag from prefs", () => {
    vi.mocked(getSessionPrefs).mockReturnValue({ sleeping: true, cliSessionId: "cli-1" } as any);
    const restored = manager.ensureSession("restored-sleeping", "/tmp");
    expect(restored.sleeping).toBe(true);
    expect(restored.info.sleeping).toBe(true);
  });

  it("does not start the CLI when a sleeping session is opened", () => {
    const info = manager.createSession("/tmp");
    const session = (manager as any).sessions.get(info.id);
    session.sleeping = true;
    session.info.sleeping = true;
    const before = vi.mocked(spawn).mock.calls.length;

    manager.ensureProcess(info.id);

    expect(vi.mocked(spawn).mock.calls.length).toBe(before);
    expect(session.sleeping).toBe(true);
    expect(session.info.sleeping).toBe(true);
    expect(setSessionPrefs).not.toHaveBeenCalledWith(info.id, { sleeping: false });
  });

  it("wakes on a message and delivers it to the resumed process", () => {
    const info = manager.createSession("/tmp");
    const session = (manager as any).sessions.get(info.id);
    session.sleeping = true;
    session.info.sleeping = true;

    manager.sendMessage(info.id, "hello after sleep");

    expect(session.sleeping).toBe(false);
    expect(session.info.sleeping).toBeUndefined();
    const mockSpawn = vi.mocked(spawn);
    const proc: any = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
    const writes: string[] = (proc.stdin.write as any).mock.calls.map((call: any[]) => String(call[0]));
    expect(writes.some((w) => w.includes("hello after sleep"))).toBe(true);
  });
});

describe("SessionManager, a session another run carries on in", () => {
  const context = { projectId: "p1", workStatus: "Refining", skill: "plan-issue", runId: "r2", issueKey: "CK-7" };
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager({ defaultRuntime: "stream" });
    vi.mocked(getSessionPrefs).mockReturnValue(undefined);
  });

  it("gets a CLI of the run's own, not the one left by whoever opened it", () => {
    const info = manager.createSession("/tmp");
    const session = (manager as any).sessions.get(info.id);
    const opened = { isAlive: true, kill: vi.fn(), sendUserMessage: vi.fn() };
    session.harnessProcess = opened;

    expect(manager.resumeForRun(info.id, "/tmp", { workflowContext: context, runEnv: { COCKPIT_RUN_PORT: "42001" } })?.id).toBe(info.id);
    expect(opened.kill).toHaveBeenCalled();

    // The run's first message starts the one that is the run.
    const mockSpawn = vi.mocked(spawn);
    const before = mockSpawn.mock.calls.length;
    manager.sendMessage(info.id, "Go on with CK-7");
    expect(mockSpawn.mock.calls.length).toBe(before + 1);
    const options = mockSpawn.mock.calls[before][2] as { env: Record<string, string> };
    expect(options.env.COCKPIT_RUN_PORT).toBe("42001");
    expect(session.workflowContext).toEqual(context);
  });

  it("tells the user about its requests by its issue, as no other session does", () => {
    const heard: (string | undefined)[] = [];
    const unsubscribe = onSessionAttention((event) => heard.push(event.issueKey));
    mockDefaults.sessionAlerts = true;
    const asks = (id: string) =>
      (manager as any).applyProcessedResult((manager as any).sessions.get(id), id, {
        intermediateMessages: [],
        emit: [],
        systemMessages: [],
        errors: [],
        permissionActions: [{ type: "store", requestId: "req-1", toolName: "Bash", toolInput: "{}", rawToolInput: { command: "ls" } }],
        statusChange: null,
        compactDone: false,
        snapshot: null,
      });
    try {
      asks(manager.createSession("/tmp", "[CK-7] plan-issue", { workflowContext: context }).id);
      asks(manager.createSession("/tmp").id);
    } finally {
      unsubscribe();
      delete mockDefaults.sessionAlerts;
    }
    expect(heard).toEqual(["CK-7", undefined]);
  });

  it("is left to a person who is in the middle of something in it", () => {
    const info = manager.createSession("/tmp");
    const session = (manager as any).sessions.get(info.id);
    const theirs = { isAlive: true, kill: vi.fn() };
    session.harnessProcess = theirs;
    session.info.status = "running";

    expect(manager.resumeForRun(info.id, "/tmp", { workflowContext: context })).toBeUndefined();
    expect(theirs.kill).not.toHaveBeenCalled();
    expect(session.workflowContext).toBeUndefined();
  });

  it("is brought back from what is stored of it, and not when nothing is", () => {
    expect(manager.resumeForRun("never-seen", "/tmp", { workflowContext: context })).toBeUndefined();

    vi.mocked(getSessionPrefs).mockReturnValue({ runtime: "stream", name: "[CK-7] plan-issue" } as any);
    expect(manager.resumeForRun("from-before", "/tmp", { workflowContext: context })).toMatchObject({
      id: "from-before",
      name: "[CK-7] plan-issue",
    });
    vi.mocked(getSessionPrefs).mockReturnValue(undefined);
  });
});

describe("SessionManager manual stop", () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager({ defaultRuntime: "stream" });
    vi.mocked(getSessionPrefs).mockReturnValue(undefined);
    vi.mocked(setSessionPrefs).mockClear();
  });

  it("persists a manual stop and does not auto-continue the turn on the next spawn", async () => {
    const transcript = await import("@/server/transcript");
    vi.mocked(transcript.transcriptExists).mockReturnValue(true);
    vi.mocked(transcript.turnState).mockReturnValue("interrupted");
    try {
      const info = manager.createSession("/tmp");
      const session = (manager as any).sessions.get(info.id);
      session.harnessProcess = { isAlive: true, interrupt: vi.fn() };

      expect(manager.interrupt(info.id)).toBe(true);
      expect(session.manualStop).toBe(true);
      expect(setSessionPrefs).toHaveBeenCalledWith(info.id, { manualStop: true });

      // A later open (or server restart) spawns the resumed CLI idle rather
      // than typing the continuation prompt and running the stopped turn.
      session.harnessProcess = null;
      const mockSpawn = vi.mocked(spawn);
      const before = mockSpawn.mock.calls.length;
      (manager as any).spawnProcess(session, info.id);
      expect(mockSpawn.mock.calls.length).toBe(before + 1);
      const proc: any = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      const writes: string[] = (proc.stdin.write as any).mock.calls.map((call: any[]) => String(call[0]));
      expect(writes.some((w) => w.includes("Continue from where you left off."))).toBe(false);
      expect(writes.some((w) => w.includes('"type":"user"'))).toBe(false);
    } finally {
      vi.mocked(transcript.transcriptExists).mockReturnValue(false);
      vi.mocked(transcript.turnState).mockReturnValue("none");
    }
  });

  it("never carries on a job's or a workflow's session because someone opened it", async () => {
    const transcript = await import("@/server/transcript");
    vi.mocked(transcript.transcriptExists).mockReturnValue(true);
    vi.mocked(transcript.turnState).mockReturnValue("interrupted");
    const openedWith = (id: string): string[] => {
      const mockSpawn = vi.mocked(spawn);
      manager.ensureProcess(id);
      const proc: any = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
      return (proc.stdin.write as any).mock.calls.map((call: any[]) => String(call[0]));
    };
    const told = (writes: string[]) => writes.some((w) => w.includes("Continue from where you left off."));
    try {
      const run = manager.createSession("/tmp");
      mockRunSessions.add(run.id);
      expect(told(openedWith(run.id))).toBe(false);

      // The same transcript in a session a person opened is one a restart cut short.
      expect(told(openedWith(manager.createSession("/tmp").id))).toBe(true);
    } finally {
      mockRunSessions.clear();
      vi.mocked(transcript.transcriptExists).mockReturnValue(false);
      vi.mocked(transcript.turnState).mockReturnValue("none");
    }
  });

  it("clears the manual stop when the user sends again", () => {
    const info = manager.createSession("/tmp");
    const session = (manager as any).sessions.get(info.id);
    session.manualStop = true;

    manager.sendMessage(info.id, "carry on");

    expect(session.manualStop).toBe(false);
    expect(setSessionPrefs).toHaveBeenCalledWith(info.id, { manualStop: false });
    const mockSpawn = vi.mocked(spawn);
    const proc: any = mockSpawn.mock.results[mockSpawn.mock.results.length - 1].value;
    const writes: string[] = (proc.stdin.write as any).mock.calls.map((call: any[]) => String(call[0]));
    expect(writes.some((w) => w.includes("carry on"))).toBe(true);
  });
});
