import { execSync } from "node:child_process";
import os from "node:os";
import { type IPty, spawn } from "node-pty";
import { v4 as uuidv4 } from "uuid";

import { userEnv } from "./child-env";
import { logDiag } from "./debug-logger";
import { appendToBuffer } from "./terminal-buffer";

function getLoginShell(): string {
  if (process.platform === "win32") {
    return process.env.COMSPEC || "cmd.exe";
  }
  try {
    const entry = execSync(`getent passwd ${os.userInfo().username}`, { encoding: "utf8" }).trim();
    const shell = entry.split(":").pop();
    if (shell) return shell;
  } catch {
    // getent not available (macOS)
  }
  try {
    const shell = execSync(`dscl . -read /Users/${os.userInfo().username} UserShell`, { encoding: "utf8" });
    const match = shell.match(/UserShell:\s*(.+)/);
    if (match) return match[1].trim();
  } catch {
    // not macOS
  }
  return process.env.SHELL || "/bin/bash";
}

/** What a Claude TUI tab needs from its session's live PTY. Deliberately a
 *  small structural shape rather than the session manager itself, so this
 *  class stays free of the singleton and can be driven by a fake in tests. */
export interface SessionTerminalSource {
  subscribe(listener: (data: string) => void): () => void;
  getBuffer(): string;
  getSize(): { cols: number; rows: number };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  restoreSize(cols: number, rows: number): void;
  isAlive(): boolean;
  getPid?(): number;
}

/** Follow the session's spawns, handing over the new source each time. The
 *  caller (the API route) builds it from SessionManager, so a respawn moves
 *  the tab to the replacement PTY without this class knowing about sessions. */
export type SessionSpawnSubscriber = (listener: (source: SessionTerminalSource) => void) => () => void;

interface TerminalInstance {
  id: string;
  pty: IPty;
  cwd: string;
  cols: number;
  rows: number;
  buffer: string;
  detachOffset: number;
  client: ((data: string) => void) | null;
  /** A shell cockpit spawned and may kill. A session TUI is `owned: false`:
   *  destroying the tab must never end the session. */
  owned: boolean;
  /** The session a non-owned terminal is attached to. */
  sessionId?: string;
  source?: SessionTerminalSource;
  /** The PTY size found at attach, restored when the view detaches so the
   *  chat's blind typing and dialog detector are not left at phone width. */
  attachSize?: { cols: number; rows: number };
  unsubscribeSource?: () => void;
  unsubscribeSpawn?: () => void;
}

/** A `pty`-shaped adapter over a session source, so the websocket protocol and
 *  the existing replay/detach paths work unchanged for an attached TUI. It
 *  reads the instance's CURRENT source on every call: after a respawn the tab
 *  must type and resize the new process, not the dead one it was attached to. */
function sourcePty(getSource: () => SessionTerminalSource | undefined): IPty {
  return {
    get pid() {
      return getSource()?.getPid?.() ?? -1;
    },
    write: (data: string) => getSource()?.write(data),
    resize: (cols: number, rows: number) => getSource()?.resize(cols, rows),
    kill: () => {},
  } as unknown as IPty;
}

export class TerminalManager {
  private terminals = new Map<string, TerminalInstance>();

  constructor() {
    setInterval(() => {
      for (const [id, term] of this.terminals) {
        // An attached session's process is not ours to probe or reap: a
        // respawn is handled by the spawn subscription, and a dead session
        // leaves the tab showing its last output until it is closed.
        if (!term.owned) continue;
        try {
          process.kill(term.pty.pid, 0);
        } catch {
          logDiag(id, "terminal:reaped", { reason: "pid-gone" });
          this.terminals.delete(id);
        }
      }
    }, 15000);
  }

  createTerminal(cwd: string, shell?: string, cols = 120, rows = 40): string {
    const id = uuidv4();
    const resolvedShell = shell || getLoginShell();
    const pty = spawn(resolvedShell, ["-l"], {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: userEnv(),
    });

    const instance: TerminalInstance = { id, pty, cwd, cols, rows, buffer: "", detachOffset: 0, client: null, owned: true };
    this.terminals.set(id, instance);
    logDiag(id, "terminal:create", { cwd });

    pty.onData((data: string) => {
      appendToBuffer(instance, data);
      if (instance.client) {
        instance.client(data);
      }
    });

    pty.onExit(() => {
      logDiag(id, "terminal:pty-exit", {});
      instance.client = null;
      this.terminals.delete(id);
    });

    return id;
  }

  /**
   * Attach a terminal view to a session's own PTY. One terminal per session:
   * a second tab gets the same id. When the process it was attached to is
   * gone, the source is swapped for the live one (a respawn), replay is reset
   * and the connected view is told the new size and redraws.
   *
   * The terminal is never killed by cockpit: closing it only detaches.
   */
  attachSessionTerminal(sessionId: string, source: SessionTerminalSource, subscribeSpawn: SessionSpawnSubscriber): string | null {
    if (!source.isAlive()) return null;
    const existing = [...this.terminals.values()].find((term) => !term.owned && term.sessionId === sessionId);
    if (existing) {
      if (!existing.source?.isAlive()) this.swapSource(existing, source);
      return existing.id;
    }

    const size = source.getSize();
    const id = uuidv4();
    let instance: TerminalInstance;
    instance = {
      id,
      pty: sourcePty(() => instance.source),
      cwd: "",
      cols: size.cols,
      rows: size.rows,
      buffer: source.getBuffer(),
      detachOffset: 0,
      client: null,
      owned: false,
      sessionId,
      attachSize: { ...size },
    };
    this.terminals.set(id, instance);
    this.bindSource(instance, source);
    instance.unsubscribeSpawn = subscribeSpawn((next) => this.swapSource(instance, next));
    logDiag(id, "terminal:attach-session", { sessionId, cols: size.cols, rows: size.rows });
    // A terminal managed by cockpit's reaper only while it is ours; the
    // session's lifecycle owns this one.
    return id;
  }

  private bindSource(instance: TerminalInstance, source: SessionTerminalSource): void {
    instance.source = source;
    instance.unsubscribeSource?.();
    instance.unsubscribeSource = source.subscribe((data) => {
      appendToBuffer(instance, data);
      instance.client?.(data);
    });
  }

  /** Move an attached terminal to a new process's PTY. The old stream is
   *  meaningless in the new TUI, so the replay is replaced rather than
   *  appended, and a connected view is cleared and redrawn at the new size. */
  private swapSource(instance: TerminalInstance, source: SessionTerminalSource): void {
    if (!source.isAlive()) return;
    this.bindSource(instance, source);
    const size = source.getSize();
    instance.buffer = source.getBuffer();
    instance.detachOffset = 0;
    instance.cols = size.cols;
    instance.rows = size.rows;
    instance.attachSize = { ...size };
    logDiag(instance.id, "terminal:attach-session-swap", { sessionId: instance.sessionId, cols: size.cols, rows: size.rows });
    if (instance.client) {
      instance.client(`\x01S${JSON.stringify({ cols: size.cols, rows: size.rows })}`);
      instance.client(`\x1b[2J\x1b[3J\x1b[H${instance.buffer}`);
    }
  }

  /** The attached view is going away: put the session's PTY back the way the
   *  terminal found it, so the chat keeps its own dimensions. */
  private restoreAttachedSize(instance: TerminalInstance): void {
    if (instance.owned || !instance.attachSize || !instance.source?.isAlive()) return;
    instance.source.restoreSize(instance.attachSize.cols, instance.attachSize.rows);
    instance.cols = instance.attachSize.cols;
    instance.rows = instance.attachSize.rows;
  }

  attachClient(id: string, sendFn: (data: string) => void): boolean {
    const term = this.terminals.get(id);
    if (!term) {
      logDiag(id, "terminal:attach", { found: false });
      return false;
    }
    console.log(
      `[terminal] attachClient ${id.slice(0, 8)} buffer=${term.buffer.length}b detachOffset=${term.detachOffset} cols=${term.cols} rows=${term.rows}`,
    );
    logDiag(id, "terminal:attach", { found: true, bufferLen: term.buffer.length, detachOffset: term.detachOffset });
    term.client = sendFn;
    return true;
  }

  getBuffer(id: string): string {
    return this.terminals.get(id)?.buffer ?? "";
  }

  getDelta(id: string): string {
    const term = this.terminals.get(id);
    if (!term) return "";
    if (term.detachOffset >= term.buffer.length) return "";
    return term.buffer.slice(term.detachOffset);
  }

  detachClient(id: string, sendFn?: (data: string) => void): void {
    const term = this.terminals.get(id);
    if (!term) return;
    if (sendFn && term.client !== sendFn) {
      logDiag(id, "terminal:detach", { stale: true }); // a newer client already attached; ignore this stale close
      return;
    }
    logDiag(id, "terminal:detach", { stale: false });
    term.detachOffset = term.buffer.length;
    term.client = null;
    if (!term.owned) {
      this.restoreAttachedSize(term);
      logDiag(id, "terminal:detach-session", { sessionId: term.sessionId });
    }
  }

  getTerminal(id: string): TerminalInstance | undefined {
    return this.terminals.get(id);
  }

  writeToTerminal(id: string, data: string): boolean {
    const term = this.terminals.get(id);
    if (!term) return false;
    term.pty.write(data);
    return true;
  }

  resizeTerminal(id: string, cols: number, rows: number): boolean {
    const term = this.terminals.get(id);
    if (!term) return false;
    if (term.cols === cols && term.rows === rows) {
      console.log(`[terminal] resize ${id.slice(0, 8)} no-op (already ${cols}x${rows})`);
      return true;
    }
    const colsChanged = term.cols !== cols;
    console.log(`[terminal] resize ${id.slice(0, 8)} ${term.cols}x${term.rows} -> ${cols}x${rows}${colsChanged ? " (cols changed)" : ""}`);
    // Keep the output across a width change. Replaying it at the new width
    // reflows rather than losing the session for the next client that
    // attaches, which is what clearing the buffer did.
    term.pty.resize(cols, rows);
    term.cols = cols;
    term.rows = rows;
    return true;
  }

  destroyTerminal(id: string): boolean {
    const term = this.terminals.get(id);
    if (!term) {
      logDiag(id, "terminal:destroy", { found: false });
      return false;
    }
    // Only fires when the client explicitly closed the tab (closeTab -> DELETE
    // /api/terminal/:id). A terminal vanishing WITHOUT this means the client
    // dropped the tab in React state/render, not a server-side kill.
    logDiag(id, "terminal:destroy", { found: true });
    term.client = null;
    if (!term.owned) {
      // A Claude TUI tab: closing it must not stop the session. Unhook the
      // source and spawn subscriptions, put the PTY's size back, and let go.
      this.restoreAttachedSize(term);
      term.unsubscribeSource?.();
      term.unsubscribeSpawn?.();
      logDiag(id, "terminal:destroy-session", { sessionId: term.sessionId });
      this.terminals.delete(id);
      return true;
    }
    try {
      term.pty.kill();
    } catch {
      // already dead
    }
    this.terminals.delete(id);
    return true;
  }

  listTerminals(): Array<{ id: string; cwd: string }> {
    return Array.from(this.terminals.values()).map((t) => ({ id: t.id, cwd: t.cwd }));
  }
}
