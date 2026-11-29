import { existsSync, type FSWatcher, unwatchFile, watch, watchFile } from "node:fs";
import type { ChatMessage } from "@/types";
import { getTranscriptPath, loadTranscript, type TaskNotification } from "./transcript";

const DEBOUNCE_MS = 250;
const POLL_INTERVAL_MS = 500;

export class TranscriptWatcher {
  private watcher: FSWatcher | null = null;
  private polling = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSize = 0;
  private stopped = false;
  private filePath: string;

  constructor(
    private readonly sessionId: string,
    private readonly cwd: string,
    private readonly onUpdate: (
      messages: ChatMessage[],
      lastUsage: { used: number; total: number } | null,
      taskNotifications: TaskNotification[],
      agentsKilledAt?: number,
    ) => void,
  ) {
    this.filePath = getTranscriptPath(sessionId, cwd);
  }

  start(): void {
    if (existsSync(this.filePath)) {
      this.watchWithInotify();
    } else {
      this.watchWithPoll();
    }
    // Report the tail as it stands now. The session manager needs it as the
    // baseline for the CLI's `agents_killed` marker: a marker already in the
    // transcript belongs to an earlier process, and reading it only when the
    // next write arrives would apply it to agents this process started. The
    // size starts below any real transcript so even an empty one is reported.
    this.lastSize = -1;
    void this.reload();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.polling) {
      unwatchFile(this.filePath);
      this.polling = false;
    }
    await this.reload();
  }

  private watchWithInotify(): void {
    try {
      this.watcher = watch(this.filePath, () => this.scheduleReload());
    } catch {
      this.watchWithPoll();
    }
  }

  private watchWithPoll(): void {
    this.polling = true;
    watchFile(this.filePath, { interval: POLL_INTERVAL_MS }, () => {
      if (this.stopped) return;
      if (!this.watcher && existsSync(this.filePath)) {
        unwatchFile(this.filePath);
        this.polling = false;
        this.watchWithInotify();
      }
      this.scheduleReload();
    });
  }

  private follow(filePath: string): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.polling) {
      unwatchFile(this.filePath);
      this.polling = false;
    }
    this.filePath = filePath;
    this.lastSize = -1;
    if (this.stopped) return;
    if (existsSync(filePath)) this.watchWithInotify();
    else this.watchWithPoll();
  }

  private scheduleReload(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reload(), DEBOUNCE_MS);
  }

  private async reload(): Promise<void> {
    try {
      // The CLI can move the transcript (entering a worktree does), and
      // getTranscriptPath follows it: watch the file where it now is. While it
      // is missing there is nothing new to say, so look again shortly rather
      // than report an empty conversation.
      const current = getTranscriptPath(this.sessionId, this.cwd);
      if (current !== this.filePath) this.follow(current);
      if (!existsSync(current)) {
        if (!this.stopped) this.timer = setTimeout(() => this.reload(), POLL_INTERVAL_MS);
        return;
      }
      const result = await loadTranscript(this.sessionId, this.cwd, { tailLines: 150 });
      if (result.totalSize !== this.lastSize) {
        this.lastSize = result.totalSize;
        this.onUpdate(result.messages, result.lastUsage, result.taskNotifications, result.agentsKilledAt);
      }
    } catch {
      if (!this.stopped) {
        this.timer = setTimeout(() => this.reload(), 100);
      }
    }
  }
}
