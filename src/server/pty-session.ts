import { existsSync, realpathSync, statSync } from "node:fs";
import { type IPty, spawn } from "node-pty";
import { userEnv } from "./child-env";
import { appendToBuffer } from "./terminal-buffer";
import { isDirectoryTrusted, trustedFolder } from "./workspace-trust";

const TEXT_TO_ENTER_DELAY_MS = 300;
// Pause between the "clear line" write and typing the text. Sent back-to-back they
// reach the CLI in one read and the REPL's paste detection occasionally inserts the
// \x15 (Ctrl-U/kill-line) literally instead of acting on it, leaving a leading NAK in
// the submitted prompt (logged to the transcript, ~1% of sends) that also defeats
// optimistic-bubble dedup and renders a duplicate user message. The pause makes the
// \x15 land as its own keystroke, processed as kill-line before any text arrives.
const CLEAR_TO_TEXT_DELAY_MS = 30;
const TRUST_DIALOG_WINDOW_MS = 5000;
const REPL_READY_MIN_BYTES = 100;
const REPL_READY_TIMEOUT_MS = 60_000;
// The REPL paints its UI in bursts: terminal setup escapes land first (~45
// bytes), the input box and footer follow a few hundred ms later, then output
// stops. Silence after that first burst is the positive signal that the paint
// finished, so readiness waits for a quiet gap instead of sleeping a flat two
// seconds. Measured on this box: ready at ~2.2s rather than ~3.5s, and a slow
// machine simply keeps waiting (up to the cap) instead of being declared ready
// mid-paint, which is what the flat sleep risked.
const REPL_QUIET_MS = 300;
const REPL_SETTLE_MAX_MS = 2000;
const REPL_POLL_MS = 50;

/**
 * The CLI is sitting on its workspace-trust dialog and cockpit cannot answer
 * it. Typed so the session layer can offer the one-click grant instead of
 * surfacing a spawn failure nobody can act on. `folder` is the one a yes would
 * be for, which is the whole repository's when the session is inside one.
 */
export class UntrustedWorkspaceError extends Error {
  constructor(readonly folder: string) {
    super(`The Claude CLI does not trust ${folder}`);
    this.name = "UntrustedWorkspaceError";
  }
}

export interface PtySessionOptions {
  cwd: string;
  settingsPath: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  bin?: string;
  cols?: number;
  rows?: number;
  onData?: (chunk: string) => void;
  onExit?: (info: { exitCode: number; signal?: number }) => void;
}

export class PtySession {
  private pty: IPty | null = null;
  /** The raw PTY stream, replayed to an attached Claude TUI tab. The same
   *  2 MB cap and line-boundary trim as a shell terminal's buffer: a long
   *  progress line spends most of its bytes on carriage returns for one
   *  visible line, so a smaller window loses what came before it. */
  private readonly replay = { buffer: "", detachOffset: 0 };
  /** A second consumer of the output (the terminal view); the constructor
   *  callback stays the runtime's own screen reader. */
  private readonly outputListeners = new Set<(data: string) => void>();
  private cols: number;
  private rows: number;
  private exited = false;
  private exitCode: number | null = null;
  private lastDataAt = 0;
  private readonly opts: PtySessionOptions;

  constructor(opts: PtySessionOptions) {
    this.opts = opts;
    this.cols = opts.cols ?? 160;
    this.rows = opts.rows ?? 50;
  }

  get pid(): number {
    return this.pty?.pid ?? -1;
  }

  /** The raw stream so far, for a terminal attaching mid-session. */
  getBuffer(): string {
    return this.replay.buffer;
  }

  /** The PTY's current size, which a terminal view changes while attached. */
  getSize(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  /** Follow raw output. The subscription is independent of the constructor
   *  callback; returns an unsubscribe. */
  subscribe(listener: (data: string) => void): () => void {
    this.outputListeners.add(listener);
    return () => {
      this.outputListeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.pty) throw new Error("PtySession already started");

    const bin = this.opts.bin ?? "claude";
    const args = ["--verbose", "--settings", this.opts.settingsPath, ...(this.opts.extraArgs ?? [])];
    // Not cockpit's whole environment: NODE_ENV, PORT and its own settings
    // belong to the server, not to what the user runs in the session.
    const env: Record<string, string> = userEnv();
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    // Drop any inherited 1M-context override BEFORE applying the caller's env, so a
    // CLAUDE_CODE_DISABLE_1M_CONTEXT sitting in cockpit's own environment can't pin
    // every session to 200k and defeat a 1m pick. The caller sets it per-session
    // via opts.env (200k → "1"; 1m → absent), which is applied on top here.
    delete env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
    // Same for the auto-compact window: the session's context size decides it,
    // so an inherited value cannot pin every session to one window.
    delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    // The interactive CLI interposes a resume picker ("❯ Resume from summary
    // (recommended)" / "Resume full session as-is") when the transcript is older
    // than 70 minutes and estimated above 100k tokens. Cockpit types keystrokes
    // blind, so the trailing Enter of the first send lands on that menu and
    // confirms the highlighted default, which executes /compact — the message is
    // swallowed and the session compacts (the "magic /compact" bug). Both
    // thresholds are env-overridable, so push them out of reach and the picker
    // never renders; cockpit always resumes the full session and drives
    // compaction itself.
    env.CLAUDE_CODE_RESUME_THRESHOLD_MINUTES = "999999999";
    env.CLAUDE_CODE_RESUME_TOKEN_THRESHOLD = "999999999";
    Object.assign(env, this.opts.env ?? {});

    const spawnFile = process.platform === "darwin" ? "/bin/zsh" : bin;
    const spawnArgs = process.platform === "darwin" ? ["-l", "-c", `exec ${[bin, ...args].map(shellQuote).join(" ")}`] : args;

    let diagInfo = `platform=${process.platform}, file=${spawnFile}, cwd=${this.opts.cwd}`;
    try {
      const exists = existsSync(spawnFile);
      diagInfo += `, exists=${exists}`;
      if (exists) {
        const real = realpathSync(spawnFile);
        const stat = statSync(real);
        const mode = `0${(stat.mode & 0o7777).toString(8)}`;
        diagInfo += `, realpath=${real}, mode=${mode}, size=${stat.size}`;
      }
    } catch (e) {
      diagInfo += `, diagError=${e instanceof Error ? e.message : String(e)}`;
    }
    console.log(`[pty-session] spawn diagnostic: ${diagInfo}`);
    console.log(`[pty-session] spawn args: ${JSON.stringify(spawnArgs).slice(0, 500)}`);
    console.log(`[pty-session] PATH: ${env.PATH?.split(":").slice(0, 10).join(":")}`);

    try {
      this.pty = spawn(spawnFile, spawnArgs, {
        name: "xterm-256color",
        cols: this.cols,
        rows: this.rows,
        cwd: this.opts.cwd,
        env,
      });
    } catch (err) {
      console.error(`[pty-session] spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`[pty-session] full diagnostic: ${diagInfo}`);
      throw err;
    }

    this.pty.onData((data) => {
      appendToBuffer(this.replay, data);
      this.lastDataAt = Date.now();
      this.opts.onData?.(data);
      // Copy before iterating: an unsubscribe during a chunk must not make
      // the Set skip the listener after it.
      for (const listener of [...this.outputListeners]) listener(data);
    });

    this.pty.onExit((info) => {
      this.exited = true;
      this.exitCode = info.exitCode;
      this.opts.onExit?.(info);
      this.pty = null;
    });

    await this.handleTrustDialog();
    await this.waitForReplReady();
  }

  async sendText(text: string): Promise<void> {
    const pty = this.requirePty();
    pty.write("\x15");
    await sleep(CLEAR_TO_TEXT_DELAY_MS);
    // Frame multi-line input as an explicit bracketed paste (\e[200~ … \e[201~) so the
    // REPL keeps every embedded newline as literal content. Written raw, a multi-line
    // burst races the REPL's heuristic paste detection and gets mis-submitted — most
    // often as "/compact" — losing the message and firing a compaction (this was the
    // reported bug). The claude REPL buffers everything between the markers into one
    // literal pasted key (verified in the 2.1.216 binary), so slash/newline parsing
    // never runs on it. Single-line text keeps the exact prior path, which the send
    // tests already prove works.
    pty.write(text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text);
    await sleep(TEXT_TO_ENTER_DELAY_MS);
    pty.write("\r");
  }

  sendSlash(command: string): void {
    const c = command.startsWith("/") ? command : `/${command}`;
    this.requirePty().write(`${c}\r`);
  }

  sendKey(key: string): void {
    this.requirePty().write(key);
  }

  resize(cols: number, rows: number): void {
    if (!this.pty) return;
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    this.pty.resize(cols, rows);
  }

  kill(signal?: string): void {
    if (!this.pty) return;
    try {
      this.pty.kill(signal);
    } catch {
      // already dead
    }
    this.pty = null;
  }

  private requirePty(): IPty {
    if (!this.pty) throw new Error("PtySession not started or already exited");
    return this.pty;
  }

  private cleanOutput(): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences
    const ansi = /\x1b\[[0-9;]*[a-zA-Z]/g;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI extras
    const extras = /\x1b[>=?][^\x1b]*/g;
    return this.replay.buffer.replace(ansi, "").replace(extras, "");
  }

  /**
   * Notice the CLI's workspace-trust dialog, or carry on if there isn't one.
   *
   * Nothing cockpit can type answers this dialog: Enter, arrow keys and a
   * pre-set `hasTrustDialogAccepted` were each measured against the real CLI.
   * Trust has to exist in the config before the spawn, which is what
   * trustDirectory does for a scheduled job's directory before it spawns, and
   * what the trust card does for a session whose directory is not yet trusted.
   *
   * Failing here is the point. Before this, start() went on to type the whole
   * prompt into the dialog, the CLI exited 1 under a second, and a scheduled
   * job reported "went idle without producing any assistant message" — no
   * transcript, no mention of trust, on a directory it had run in for weeks.
   */
  private async handleTrustDialog(): Promise<void> {
    // It is known by its words, which a resumed conversation can quote on the
    // same screen. A folder noted as trusted is not asked about, so there any
    // such words are the conversation's.
    if (isDirectoryTrusted(this.opts.cwd)) return;
    const deadline = Date.now() + TRUST_DIALOG_WINDOW_MS;
    while (Date.now() < deadline) {
      if (this.exited) return;
      if (this.trustDialogOnScreen()) {
        // Nothing is typed at it, deliberately. The dialog opens with its
        // highlight on "No, exit" (measured on 2.1.296), so an Enter chooses
        // Exit: the CLI quit with code 1 two and a half seconds in, and the
        // session reported "claude exited during startup" instead of asking
        // about trust. Cockpit cannot answer this dialog either way, so it
        // waits and then says so.
        await sleep(2000);
        if (this.exited || !this.trustDialogOnScreen()) return;
        throw new UntrustedWorkspaceError(trustedFolder(this.opts.cwd));
      }
      if (this.cleanOutput().length > REPL_READY_MIN_BYTES) return;
      await sleep(200);
    }
  }

  /** Whether the trust dialog is what is currently on screen. It asks about a
   *  folder, or about a repository when that is not opened at its top. Matched
   *  space-blind: the TUI paints each row a character at a time with cursor
   *  moves between, so the ANSI-stripped screen keeps no spaces inside a row. */
  private trustDialogOnScreen(): boolean {
    const flat = this.cleanOutput().replace(/\s+/g, "").toLowerCase();
    return /yes,itrustthis(folder|repository|directory)/.test(flat) || flat.includes("isthisaprojectyou");
  }

  private async waitForReplReady(): Promise<void> {
    const deadline = Date.now() + REPL_READY_TIMEOUT_MS;
    const failIfExited = () => {
      if (this.exited) {
        throw new Error(`claude exited during startup (code=${this.exitCode}, output=${this.cleanOutput().slice(0, 200)})`);
      }
    };
    while (Date.now() < deadline) {
      failIfExited();
      if (this.cleanOutput().length >= REPL_READY_MIN_BYTES) {
        await this.waitForPaintToSettle();
        failIfExited();
        return;
      }
      await sleep(REPL_POLL_MS);
    }
    const clean = this.cleanOutput();
    throw new Error(
      `Timed out after ${REPL_READY_TIMEOUT_MS}ms waiting for claude REPL (got ${clean.length} bytes: ${clean.slice(0, 200)})`,
    );
  }

  /** Wait for the REPL to stop emitting, capped so a chatty startup can never
   *  stall a spawn longer than the flat settle this replaced. */
  private async waitForPaintToSettle(): Promise<void> {
    const cap = Date.now() + REPL_SETTLE_MAX_MS;
    while (Date.now() < cap) {
      if (this.exited) return;
      if (Date.now() - this.lastDataAt >= REPL_QUIET_MS) return;
      await sleep(REPL_POLL_MS);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellQuote(s: string): string {
  if (!/[\s"'\\$`!#&|;()<>]/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}
