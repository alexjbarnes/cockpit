import { beforeEach, describe, expect, it, vi } from "vitest";

// Stopping a session while its CLI is still starting. start() waits on the
// telemetry store and the settings file before there is a process at all, so a
// kill() in there has nothing to kill and has to stop start() going on to make
// one: a CLI nobody holds runs until the server stops.

const pty = vi.hoisted(() => ({
  made: 0,
  start: vi.fn(),
  sendText: vi.fn().mockResolvedValue(undefined),
  kill: vi.fn(),
}));

vi.mock("@/server/pty-session", () => ({
  PtySession: class {
    pid = 4321;
    constructor() {
      pty.made++;
    }
    start = pty.start;
    sendText = pty.sendText;
    kill = pty.kill;
    sendKey() {}
    resize() {}
  },
}));

const settings = vi.hoisted(() => ({ prepare: vi.fn(), cleanup: vi.fn() }));
vi.mock("@/server/claude-settings", () => ({ prepareHookSettings: settings.prepare, cleanupHookSettings: settings.cleanup }));

const fetchInit = vi.hoisted(() => vi.fn());
vi.mock("@/server/cli-init-fetch", () => ({ fetchCliInitData: fetchInit }));

vi.mock("@/server/transcript", () => ({
  invalidateGlobalPromptHistory: vi.fn(),
  loadGlobalPromptHistory: vi.fn().mockResolvedValue([]),
  countTranscriptMessages: () => 0,
}));

import { StartCancelledError } from "@/server/harness/types";
import { HookRouter } from "@/server/hook-router";
import { PtyRuntime } from "@/server/pty-runtime";

const ID = "sess-1";
const PREPARED = { settingsPath: "/tmp/settings.json", env: {}, telemetry: { status: "applied" } };

/** A promise the test settles itself, to hold start() at one of its waits. */
function held<T>() {
  let release: (value: T) => void = () => {};
  let fail: (err: Error) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { promise, release, fail };
}

let hookRouter: HookRouter;
let telemetry: { beginSpawn: ReturnType<typeof vi.fn>; noteOutcome: ReturnType<typeof vi.fn>; endSpawn: ReturnType<typeof vi.fn> };

function makeRuntime(): PtyRuntime {
  return new PtyRuntime({
    sessionId: ID,
    cwd: "/tmp/work",
    cliSessionId: ID,
    hookRouter,
    telemetry: telemetry as never,
    onEvents: () => {},
    onError: () => {},
    onExit: () => {},
  });
}

beforeEach(() => {
  pty.made = 0;
  pty.start.mockReset().mockResolvedValue(undefined);
  pty.kill.mockReset();
  settings.prepare.mockReset().mockResolvedValue(PREPARED);
  settings.cleanup.mockReset().mockResolvedValue(undefined);
  fetchInit.mockReset().mockResolvedValue(null);
  hookRouter = new HookRouter();
  vi.spyOn(hookRouter, "getUrl").mockReturnValue("http://127.0.0.1:1");
  telemetry = { beginSpawn: vi.fn().mockResolvedValue({ token: "otel-token" }), noteOutcome: vi.fn(), endSpawn: vi.fn() };
});

describe("PtyRuntime stopped while it is starting", () => {
  it("makes no process when stopped while the telemetry store is answering", async () => {
    const wait = held<{ token: string }>();
    telemetry.beginSpawn.mockReturnValue(wait.promise);
    const runtime = makeRuntime();
    const started = runtime.start();
    await runtime.kill();
    wait.release({ token: "late-token" });

    await expect(started).rejects.toBeInstanceOf(StartCancelledError);
    expect(settings.prepare).not.toHaveBeenCalled();
    expect(pty.made).toBe(0);
    // Handed over after the kill had already given everything back.
    expect(telemetry.endSpawn).toHaveBeenCalledWith("late-token");
  });

  it("makes no process when stopped while the settings file is being written, and removes the file", async () => {
    const wait = held<typeof PREPARED>();
    settings.prepare.mockReturnValue(wait.promise);
    const runtime = makeRuntime();
    const started = runtime.start("the first message");
    await vi.waitFor(() => expect(settings.prepare).toHaveBeenCalled());
    await runtime.kill();
    expect(settings.prepare.mock.calls[0][0].signal.aborted).toBe(true);
    wait.release(PREPARED);

    await expect(started).rejects.toBeInstanceOf(StartCancelledError);
    expect(pty.made).toBe(0);
    expect(settings.cleanup).toHaveBeenCalledExactlyOnceWith(ID);
    expect(telemetry.noteOutcome).not.toHaveBeenCalled();
    expect(telemetry.endSpawn).toHaveBeenCalledExactlyOnceWith("otel-token");
  });

  it("leaves the settings file and the hooks to the spawn that replaced it", async () => {
    const wait = held<typeof PREPARED>();
    settings.prepare.mockReturnValueOnce(wait.promise);
    const first = makeRuntime();
    const firstStart = first.start();
    await vi.waitFor(() => expect(settings.prepare).toHaveBeenCalledTimes(1));
    await first.kill();

    const second = makeRuntime();
    await second.start();
    expect(pty.made).toBe(1);
    wait.release(PREPARED);
    await expect(firstStart).rejects.toBeInstanceOf(StartCancelledError);

    // Both go by the session's id. Taking either would leave the running CLI
    // with no settings to read, or its hooks refused.
    expect(settings.cleanup).not.toHaveBeenCalled();
    expect(hookRouter.unregister(ID, "not-its-token")).toBe(false);
    expect(pty.made).toBe(1);

    await second.kill();
    expect(settings.cleanup).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it("is a stop, not a crash, when the CLI was already coming up", async () => {
    const wait = held<void>();
    pty.start.mockReturnValue(wait.promise);
    const runtime = makeRuntime();
    const started = runtime.start();
    await vi.waitFor(() => expect(pty.start).toHaveBeenCalled());
    await runtime.kill();
    expect(pty.kill).toHaveBeenCalledTimes(1);
    wait.fail(new Error("claude exited during startup (code=129, output=)"));

    await expect(started).rejects.toBeInstanceOf(StartCancelledError);
  });

  it("does not carry on when the CLI came up just as it was stopped", async () => {
    const wait = held<void>();
    pty.start.mockReturnValue(wait.promise);
    const runtime = makeRuntime();
    const started = runtime.start("the first message");
    await vi.waitFor(() => expect(pty.start).toHaveBeenCalled());
    await runtime.kill();
    wait.release();

    await expect(started).rejects.toBeInstanceOf(StartCancelledError);
    expect(pty.sendText).not.toHaveBeenCalled();
    expect(fetchInit).not.toHaveBeenCalled();
  });

  it("still reports a start that failed by itself, and gives back what it took", async () => {
    pty.start.mockRejectedValue(new Error("claude exited during startup (code=1, output=)"));
    const runtime = makeRuntime();
    await expect(runtime.start()).rejects.toThrow("claude exited during startup (code=1");
    expect(settings.cleanup).toHaveBeenCalledExactlyOnceWith(ID);
    // The kill that follows a failure finds nothing left to give back.
    await runtime.kill();
    expect(settings.cleanup).toHaveBeenCalledTimes(1);
    expect(telemetry.endSpawn).toHaveBeenCalledTimes(1);
  });

  it("starts as usual when nobody stops it", async () => {
    const runtime = makeRuntime();
    await runtime.start();
    expect(pty.made).toBe(1);
    expect(telemetry.noteOutcome).toHaveBeenCalledWith("otel-token", { status: "applied" });
    expect(fetchInit).toHaveBeenCalledTimes(1);
    expect(settings.cleanup).not.toHaveBeenCalled();
  });
});
