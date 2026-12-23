import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockWatch = vi.fn();
const mockWatchFile = vi.fn();
const mockUnwatchFile = vi.fn();
const mockExistsSync = vi.fn();

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    watch: mockWatch,
    watchFile: mockWatchFile,
    unwatchFile: mockUnwatchFile,
    existsSync: mockExistsSync,
  };
});

const mockLoadTranscript = vi.fn();
const mockGetTranscriptPath = vi.fn().mockReturnValue("/tmp/test-transcript.jsonl");

vi.mock("@/server/transcript", () => ({
  invalidateGlobalPromptHistory: vi.fn(),
  loadGlobalPromptHistory: vi.fn().mockResolvedValue([]),
  loadTranscript: mockLoadTranscript,
  getTranscriptPath: mockGetTranscriptPath,
}));

describe("TranscriptWatcher", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockLoadTranscript.mockResolvedValue({ messages: [], totalSize: 0, lastUsage: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses inotify when file exists", async () => {
    mockExistsSync.mockReturnValue(true);
    mockWatch.mockReturnValue({ close: vi.fn() });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    expect(mockWatch).toHaveBeenCalled();
    expect(mockWatchFile).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("falls back to polling when file does not exist", async () => {
    mockExistsSync.mockReturnValue(false);
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    expect(mockWatchFile).toHaveBeenCalled();
    expect(mockWatch).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("falls back to polling when watch throws", async () => {
    mockExistsSync.mockReturnValue(true);
    mockWatch.mockImplementation(() => {
      throw new Error("ENOSPC");
    });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    expect(mockWatchFile).toHaveBeenCalled();
    await watcher.stop();
  });

  it("reports the tail at start, so a resumed session has its baseline", async () => {
    mockExistsSync.mockReturnValue(true);
    mockWatch.mockReturnValue({ close: vi.fn() });
    const onUpdate = vi.fn();
    const messages = [{ id: "old", role: "user" }];
    // The tail holds an old agents_killed marker; the session manager needs it
    // before any new write so it is not applied to an agent a new process
    // starts.
    mockLoadTranscript.mockResolvedValue({ messages, totalSize: 42, lastUsage: null, taskNotifications: [], agentsKilledAt: 1_000 });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(onUpdate).toHaveBeenCalledWith(messages, null, [], 1_000);
    await watcher.stop();
  });

  it("debounces reload on change events", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    const onUpdate = vi.fn();
    mockLoadTranscript.mockResolvedValue({ messages: [{ id: "1" }], totalSize: 100, lastUsage: null });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();
    // The start read is the baseline; the debounce is what is being measured.
    await vi.advanceTimersByTimeAsync(0);
    onUpdate.mockClear();
    mockLoadTranscript.mockResolvedValue({ messages: [{ id: "2" }], totalSize: 200, lastUsage: null });

    changeCallback!();
    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);

    expect(onUpdate).toHaveBeenCalledTimes(1);
    await watcher.stop();
  });

  it("calls onUpdate when transcript size changes", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    const onUpdate = vi.fn();
    const messages = [{ id: "1", role: "user" }];
    const notifications = [{ taskId: "a1", toolUseId: "call_1", status: "completed", at: 5 }];
    mockLoadTranscript.mockResolvedValue({ messages: [], totalSize: 100, lastUsage: null });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();
    // Drop the start read's own report; this test is about the change event.
    await vi.advanceTimersByTimeAsync(0);
    onUpdate.mockClear();
    mockLoadTranscript.mockResolvedValue({
      messages,
      totalSize: 500,
      lastUsage: { used: 10, total: 100 },
      taskNotifications: notifications,
      agentsKilledAt: 123,
    });

    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);

    // The notifications and the killed marker ride along with the messages:
    // the session manager applies the first and applies the second.
    expect(onUpdate).toHaveBeenCalledWith(messages, { used: 10, total: 100 }, notifications, 123);
    await watcher.stop();
  });

  it("does not call onUpdate when size unchanged", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    const onUpdate = vi.fn();
    mockLoadTranscript.mockResolvedValue({ messages: [], totalSize: 0, lastUsage: null });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();
    // Even an empty transcript is reported once at start, so the session
    // manager's killed-marker baseline is established.
    await vi.advanceTimersByTimeAsync(0);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    onUpdate.mockClear();

    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);

    expect(onUpdate).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it("retries on reload error", async () => {
    mockExistsSync.mockReturnValue(true);
    let changeCallback: () => void;
    mockWatch.mockImplementation((_path: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    mockLoadTranscript
      .mockRejectedValueOnce(new Error("read fail"))
      .mockResolvedValue({ messages: [{ id: "1" }], totalSize: 100, lastUsage: null });
    const onUpdate = vi.fn();
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();
    // Stop the start read's failure from counting: the retry under test is the
    // one a change event schedules.
    await vi.advanceTimersByTimeAsync(0);
    onUpdate.mockClear();

    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(150);

    expect(onUpdate).toHaveBeenCalledTimes(1);
    await watcher.stop();
  });

  it("stop cleans up watcher and unwatches poll", async () => {
    mockExistsSync.mockReturnValue(false);
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();
    await watcher.stop();
    expect(mockUnwatchFile).toHaveBeenCalled();
  });

  it("poll callback upgrades to inotify when file appears", async () => {
    mockExistsSync.mockReturnValue(false);
    let pollCallback: () => void;
    mockWatchFile.mockImplementation((_path: string, _opts: unknown, cb: () => void) => {
      pollCallback = cb;
    });
    mockWatch.mockReturnValue({ close: vi.fn() });

    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", vi.fn());
    watcher.start();

    mockExistsSync.mockReturnValue(true);
    pollCallback!();

    expect(mockUnwatchFile).toHaveBeenCalled();
    expect(mockWatch).toHaveBeenCalled();
    await watcher.stop();
  });
  // Entering a worktree makes the CLI move the transcript to another project
  // folder, and getTranscriptPath follows it there.
  it("watches the transcript where it moved to, and reports it from there", async () => {
    mockExistsSync.mockReturnValue(true);
    const callbacks = new Map<string, () => void>();
    const closed: string[] = [];
    mockWatch.mockImplementation((p: string, cb: () => void) => {
      callbacks.set(p, cb);
      return { close: () => closed.push(p) };
    });
    mockGetTranscriptPath.mockReturnValue("/tmp/old/sess.jsonl");
    const onUpdate = vi.fn();
    const messages = [{ id: "1", role: "user" }];
    mockLoadTranscript.mockResolvedValue({ messages, totalSize: 100, lastUsage: null });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();
    callbacks.get("/tmp/old/sess.jsonl")!();
    await vi.advanceTimersByTimeAsync(300);
    expect(onUpdate).toHaveBeenCalledTimes(1);

    // Same size at the new home still counts: it is a different file.
    mockGetTranscriptPath.mockReturnValue("/tmp/new/sess.jsonl");
    callbacks.get("/tmp/old/sess.jsonl")!();
    await vi.advanceTimersByTimeAsync(300);

    expect(closed).toContain("/tmp/old/sess.jsonl");
    expect(callbacks.has("/tmp/new/sess.jsonl")).toBe(true);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    await watcher.stop();
    mockGetTranscriptPath.mockReturnValue("/tmp/test-transcript.jsonl");
  });

  it("reports nothing while the transcript is missing, and looks again", async () => {
    let changeCallback: () => void;
    mockExistsSync.mockReturnValue(true);
    mockWatch.mockImplementation((_p: string, cb: () => void) => {
      changeCallback = cb;
      return { close: vi.fn() };
    });
    const onUpdate = vi.fn();
    mockLoadTranscript.mockResolvedValue({ messages: [], totalSize: 0, lastUsage: null });
    const { TranscriptWatcher } = await import("@/server/transcript-watcher");
    const watcher = new TranscriptWatcher("sess-1", "/tmp", onUpdate);
    watcher.start();
    // The start read is the baseline; from here the file is missing.
    await vi.advanceTimersByTimeAsync(0);
    mockLoadTranscript.mockClear();
    onUpdate.mockClear();

    mockExistsSync.mockReturnValue(false);
    changeCallback!();
    await vi.advanceTimersByTimeAsync(300);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(mockLoadTranscript).not.toHaveBeenCalled();

    mockExistsSync.mockReturnValue(true);
    mockLoadTranscript.mockResolvedValue({ messages: [{ id: "1" }], totalSize: 50, lastUsage: null });
    await vi.advanceTimersByTimeAsync(600);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    await watcher.stop();
  });
});
