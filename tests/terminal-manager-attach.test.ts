// The Claude TUI tab attaches to a session's own PTY instead of spawning a
// shell. That changes what destroying a terminal means: cockpit must never
// kill the session, and a respawn has to move the tab to the new process.
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SessionTerminalSource, TerminalManager } from "@/server/terminal-manager";

interface FakeSource extends SessionTerminalSource {
  buffer: string;
  size: { cols: number; rows: number };
  alive: boolean;
  written: string[];
  resized: Array<[number, number]>;
  restored: Array<[number, number]>;
  emit(data: string): void;
  listenerCount(): number;
}

function makeSource(buffer = "old screen", cols = 100, rows = 30): FakeSource {
  const listeners = new Set<(data: string) => void>();
  const source: FakeSource = {
    buffer,
    size: { cols, rows },
    alive: true,
    written: [],
    resized: [],
    restored: [],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getBuffer() {
      return source.buffer;
    },
    getSize() {
      return { ...source.size };
    },
    write(data) {
      source.written.push(data);
    },
    resize(cols, rows) {
      source.resized.push([cols, rows]);
    },
    restoreSize(cols, rows) {
      source.restored.push([cols, rows]);
    },
    isAlive() {
      return source.alive;
    },
    emit(data) {
      for (const listener of listeners) listener(data);
    },
    listenerCount() {
      return listeners.size;
    },
  };
  return source;
}

function subscribeSpawn() {
  let listener: ((source: SessionTerminalSource) => void) | null = null;
  let unsubscribed = false;
  return {
    subscribe: (next: (source: SessionTerminalSource) => void) => {
      listener = next;
      return () => {
        unsubscribed = true;
      };
    },
    spawn(next: SessionTerminalSource) {
      listener?.(next);
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TerminalManager.attachSessionTerminal", () => {
  it("attaches once per session and replays the session's screen", () => {
    const manager = new TerminalManager();
    const source = makeSource("painted before attach");
    const spawn = subscribeSpawn();

    const id = manager.attachSessionTerminal("session-1", source, spawn.subscribe);
    expect(id).toBeTruthy();
    expect(manager.getTerminal(id!)?.owned).toBe(false);
    expect(manager.getBuffer(id!)).toBe("painted before attach");

    // A second tab on the same session reuses the attachment; a second PTY
    // attached to the same TUI would interleave two views of one process.
    expect(manager.attachSessionTerminal("session-1", source, spawn.subscribe)).toBe(id);
    expect(manager.listTerminals()).toHaveLength(1);
  });

  it("follows the source's output and forwards it to the connected view", () => {
    const manager = new TerminalManager();
    const source = makeSource("");
    const id = manager.attachSessionTerminal("session-1", source, subscribeSpawn().subscribe)!;
    const received: string[] = [];
    manager.attachClient(id, (data) => received.push(data));

    source.emit("live output");

    expect(received).toEqual(["live output"]);
    expect(manager.getBuffer(id)).toBe("live output");

    manager.writeToTerminal(id, "\r");
    expect(source.written).toEqual(["\r"]);
  });

  it("does not kill or reap a non-owned terminal on destroy", () => {
    vi.useFakeTimers();
    const manager = new TerminalManager();
    const source = makeSource("still here");
    const id = manager.attachSessionTerminal("session-1", source, subscribeSpawn().subscribe)!;
    const kill = vi.spyOn(process, "kill");

    // The reaper runs every 15s. A non-owned terminal's pid probe is the one
    // that would call process.kill(-1) for an adapter with no pid; it must be
    // skipped entirely.
    vi.advanceTimersByTime(15_000);
    expect(kill).not.toHaveBeenCalled();
    expect(manager.getTerminal(id)).toBeTruthy();

    expect(manager.destroyTerminal(id)).toBe(true);
    expect(manager.getTerminal(id)).toBeUndefined();
    expect(source.restored).toEqual([[100, 30]]);
  });

  it("swaps to the respawned process and resets the replay", () => {
    const manager = new TerminalManager();
    const first = makeSource("old process screen", 120, 40);
    const spawn = subscribeSpawn();
    const id = manager.attachSessionTerminal("session-1", first, spawn.subscribe)!;
    const received: string[] = [];
    manager.attachClient(id, (data) => received.push(data));

    first.alive = false;
    const second = makeSource("new process screen", 90, 25);
    spawn.spawn(second);

    expect(manager.getBuffer(id)).toBe("new process screen");
    expect(manager.getTerminal(id)).toMatchObject({ cols: 90, rows: 25 });
    // The view is told the new size and redrawn from the new buffer.
    expect(received[0]).toBe('\x01S{"cols":90,"rows":25}');
    expect(received[1]).toBe("\x1b[2J\x1b[3J\x1b[Hnew process screen");
    // And it now follows the new process, not the dead one.
    second.emit("after swap");
    expect(manager.getBuffer(id)).toBe("new process screenafter swap");
    expect(first.listenerCount()).toBe(0);
    // Input and resizes must reach the replacement too; a tab that only
    // displays it would look attached but be unable to type.
    manager.writeToTerminal(id, "typed after swap");
    manager.resizeTerminal(id, 70, 20);
    expect(second.written).toEqual(["typed after swap"]);
    expect(second.resized).toEqual([[70, 20]]);
    expect(first.written).toEqual([]);
  });

  it("swaps a dead source when a new attach finds the same session", () => {
    const manager = new TerminalManager();
    const first = makeSource("dead process", 100, 30);
    const id = manager.attachSessionTerminal("session-1", first, subscribeSpawn().subscribe)!;
    first.alive = false;

    const second = makeSource("live process", 80, 24);
    expect(manager.attachSessionTerminal("session-1", second, subscribeSpawn().subscribe)).toBe(id);
    expect(manager.getBuffer(id)).toBe("live process");
  });

  it("restores the PTY size found at attach when the view detaches", () => {
    const manager = new TerminalManager();
    const source = makeSource("screen", 100, 30);
    const id = manager.attachSessionTerminal("session-1", source, subscribeSpawn().subscribe)!;
    const send = vi.fn();
    manager.attachClient(id, send);

    // Fitting the tab resizes the session's PTY.
    expect(manager.resizeTerminal(id, 46, 22)).toBe(true);
    expect(source.resized).toEqual([[46, 22]]);

    manager.detachClient(id, send);

    expect(source.restored).toEqual([[100, 30]]);
    expect(manager.getTerminal(id)).toMatchObject({ cols: 100, rows: 30 });
  });

  it("stops following the session once the tab is destroyed", () => {
    const manager = new TerminalManager();
    const source = makeSource("");
    const spawn = subscribeSpawn();
    const id = manager.attachSessionTerminal("session-1", source, spawn.subscribe)!;

    manager.destroyTerminal(id);

    expect(source.listenerCount()).toBe(0);
    expect(spawn.unsubscribed).toBe(true);
  });
});
