import type { BackgroundTask, ChatMessage, ToolUse } from "@/types";

// The header's task list cannot be built from hooks alone. SubagentStop fires
// on completion, but no start event arrives for an async agent, so a running
// agent was never announced and the panel sat empty while work was in flight.
// Every agent is already in the message stream as an "Agent" tool use, so the
// list is derived from there and hook events are folded in on top for
// completion (and for anything the stream never saw).

/** An async launch returns immediately with the agent id it will report under;
 *  the tool use is "done" at that point while the agent keeps running. */
const ASYNC_LAUNCH_RE = /async agent launched/i;
const AGENT_ID_RE = /agentId:\s*([A-Za-z0-9_-]+)/;

/** The launch result is addressed to the model, not to a person: the CLI
 *  labels it "internal metadata" and tells the model never to quote it. It
 *  carries the agent id, a SendMessage recipe, the JSONL path and a warning
 *  not to read that path. None of it belongs on screen. */
export function isAsyncLaunchOutput(output: string | undefined): boolean {
  return ASYNC_LAUNCH_RE.test(output ?? "");
}

export function agentIdFromOutput(output: string | undefined): string | undefined {
  return output?.match(AGENT_ID_RE)?.[1];
}

function parseInput(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/** Agent tool uses anywhere in a message, including ones nested under a parent
 *  agent (an agent that launches its own agents). */
function collectAgentTools(tools: ToolUse[] | undefined, out: ToolUse[]): void {
  for (const t of tools ?? []) {
    if (t.name === "Agent") out.push(t);
    collectAgentTools(t.children, out);
  }
}

/**
 * @param sessionActive whether the session is mid-turn. An async agent leaves
 *   no completion record in the transcript, so without this every past session
 *   would reopen showing its long-finished agents as still running.
 */
/**
 * The task list to hand a page that is connecting: what the session last
 * remembered, corrected by the agents the runtime says are running right now.
 * The remembered list is built from events, and a session that has been open
 * while its page was elsewhere can hold a stale or empty one; the runtime's
 * list comes from the CLI's own background_tasks, which is the only thing that
 * knows an agent is still working after its launching turn ended. An agent the
 * runtime names is running whatever the remembered list said, and one it does
 * not name keeps what was remembered.
 */
export function reconcileBackgroundTasks(tasks: BackgroundTask[], runningIds: readonly string[]): BackgroundTask[] {
  if (runningIds.length === 0) return tasks;
  const running = new Set(runningIds);
  const known = new Set<string>();
  const reconciled = [...tasks];
  for (const task of tasks) {
    if (!running.has(task.taskId) && !running.has(task.toolUseId)) continue;
    known.add(task.taskId);
    known.add(task.toolUseId);
  }
  for (const id of running) {
    if (known.has(id)) continue;
    reconciled.push({ taskId: id, toolUseId: id, status: "running", title: "Agent", description: "Subagent running" });
  }
  return reconciled;
}

/**
 * A SubagentStop whose payload lists no background tasks says nothing about
 * the other agents: measured on a real session, the stop arrives while the
 * three agents it belongs to are still working, and its empty list used to
 * wipe the runtime's running set, so a page returning afterwards replayed
 * nothing and every card read done. Only Stop's empty list is final, so a
 * SubagentStop payload with an empty list is handed on without that field.
 */
export function withoutEmptyBackgroundTasks(payload: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(payload.background_tasks) || payload.background_tasks.length > 0) return payload;
  const { background_tasks: _dropped, ...rest } = payload;
  return rest;
}

/** A task whose outcome is settled: it no longer counts as running, and only a
 *  new user turn (or a genuine resume) may clear it. */
export function isTerminalTaskStatus(status: BackgroundTask["status"]): boolean {
  return status === "completed" || status === "failed" || status === "killed" || status === "stopped";
}

/** The remembered task rows kept for replay, matching the 256-entry cap on the
 *  other task collections. A job session can run agents all day and never
 *  receives a user turn, so terminal rows need their own cap. Running rows are
 *  never dropped: the set is small and the sidebar count depends on it. */
export const MAX_BACKGROUND_TASKS = 256;

export function capBackgroundTasks(tasks: BackgroundTask[]): BackgroundTask[] {
  if (tasks.length <= MAX_BACKGROUND_TASKS) return tasks;
  const drop = new Set<string>();
  for (const task of tasks) {
    if (tasks.length - drop.size <= MAX_BACKGROUND_TASKS) break;
    if (isTerminalTaskStatus(task.status)) drop.add(task.taskId);
  }
  return drop.size === 0 ? tasks : tasks.filter((task) => !drop.has(task.taskId));
}

export function deriveAgentTasks(
  messages: ChatMessage[],
  hookTasks: BackgroundTask[],
  sessionActive = true,
  clearedIds: ReadonlySet<string> = new Set(),
): BackgroundTask[] {
  // Hook events are keyed by the agent id the CLI reports, which is the id an
  // async launch hands back in its output — that is the join between the two
  // sources.
  // Either id can be the join: a hook row carries the agent id in both, while
  // a task-notification row carries the launching tool use id in toolUseId
  // (that is what the transcript's Agent tool use is keyed by).
  const hookById = new Map<string, BackgroundTask>();
  for (const hook of hookTasks) {
    hookById.set(hook.toolUseId, hook);
    if (!hookById.has(hook.taskId)) hookById.set(hook.taskId, hook);
  }
  const derived: BackgroundTask[] = [];
  const claimed = new Set<string>();

  // A user message opens the current turn. Only launches made since then are
  // derived: once the next turn starts, the previous turn's finished agents
  // are cleared from the list (the user-turn clear). An agent from an earlier
  // turn that is still running is carried by its hook row, which is not
  // cleared; derivation would otherwise resurrect the finished ones from the
  // transcript's Agent tool uses forever, including after a reload.
  let turnStart = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    // A compaction summary is a synthetic user message, not a new turn.
    if (message.role === "user" && !message.isCompactSummary) {
      turnStart = i;
      break;
    }
  }

  const agentTools: ToolUse[] = [];
  for (let i = turnStart; i < messages.length; i++) collectAgentTools(messages[i].toolUses, agentTools);

  for (const tool of agentTools) {
    const input = parseInput(tool.input);
    const asyncLaunch = ASYNC_LAUNCH_RE.test(tool.output || "");
    const agentId = tool.output?.match(AGENT_ID_RE)?.[1];
    const key = agentId ?? tool.id;
    if (claimed.has(key)) continue;
    // A row the user-turn clear removed must not come back from its tool use.
    // A resumed agent arrives through a hook row, not derivation.
    if (clearedIds.has(key) || clearedIds.has(tool.id)) continue;
    // Claim both ids: a completion can arrive under either (see below), and
    // both must be excluded from the hook-only pass so neither duplicates.
    claimed.add(key);
    claimed.add(tool.id);

    // A completion is reported under a different id per runtime: the PTY
    // SubagentStop uses the runtime agent id (matching `key`), while the
    // stream task_notification uses the launching tool_use id (matching
    // tool.id). Match either, or an async agent hangs on the sessionActive
    // fallback until the whole turn ends even though it finished long ago.
    const hook = hookById.get(key) ?? hookById.get(tool.id);
    // The CLI's own report wins outright when there is one: it is the only
    // source that knows an agent is still working after the turn that
    // launched it ended, and it is the only source that can say "failed" (a
    // launch the CLI reported that never started). Without it, a synchronous
    // agent is finished when its tool use is, while an async one completes
    // its tool use at launch and so is judged by whether the session is still
    // working.
    const status: BackgroundTask["status"] = hook
      ? hook.status
      : asyncLaunch
        ? sessionActive
          ? "running"
          : "completed"
        : tool.status === "done"
          ? "completed"
          : "running";

    const description = str(input.description) ?? str(input.prompt) ?? hook?.description ?? "Agent";
    derived.push({
      taskId: key,
      toolUseId: key,
      status,
      title: str(input.subagent_type) ?? hook?.title ?? "Agent",
      description: description.length > 200 ? `${description.slice(0, 200)}…` : description,
      activity: hook?.activity,
      summary: hook?.summary,
      startedAt: hook?.startedAt,
      lastActivityAt: hook?.lastActivityAt,
      blockedKind: hook?.blockedKind,
      tokens: hook?.tokens,
      toolUses: hook?.toolUses,
      durationMs: hook?.durationMs,
    });
  }

  // Hook-only tasks (a completion for an agent whose tool use is not in the
  // loaded window, or a task from some other source) still belong in the list.
  for (const t of hookTasks) {
    if (!claimed.has(t.toolUseId)) derived.push(t);
  }

  return derived;
}

/** Cleared agent ids remembered per page: 256 rows, two ids each. */
const CLEARED_TASK_ID_CAP = 512;

/** Rows that survive a task_sync: a settled outcome, or a row waiting on the
 *  user (blocked). */
export function survivesTaskSync(task: BackgroundTask): boolean {
  return isTerminalTaskStatus(task.status) || task.status === "blocked";
}

/** Drop terminal rows and remember their ids, so derivation cannot rebuild one
 *  before the echoed user prompt reaches this page (or during a mid-turn send,
 *  where no new user prompt will be written at all). */
export function clearTerminalTasks(tasks: BackgroundTask[], cleared: Set<string>): BackgroundTask[] {
  const kept: BackgroundTask[] = [];
  for (const task of tasks) {
    if (!isTerminalTaskStatus(task.status)) {
      kept.push(task);
      continue;
    }
    cleared.add(task.taskId);
    cleared.add(task.toolUseId);
  }
  while (cleared.size > CLEARED_TASK_ID_CAP) {
    const oldest = cleared.values().next().value;
    if (oldest === undefined) break;
    cleared.delete(oldest);
  }
  return kept;
}

/**
 * Merge a `session:task_sync` into the task rows this page holds.
 *
 * A sync is authoritative for what is running, never for an outcome: a stored
 * terminal row is kept when the sync omits it or lists it running, so a
 * result does not vanish mid-read. A blocked row is kept while the sync still
 * says running, but a terminal status the sync carries wins: the CLI killed
 * the agent and the row must say so. The sync carries no activity, timing or
 * usage, so those are carried over from the row it replaces.
 */
export function mergeTaskSync(
  base: BackgroundTask[],
  tasks: BackgroundTask[],
  options: { clearFinished: boolean; clearedIds: Set<string> },
): BackgroundTask[] {
  const effectiveBase = options.clearFinished ? clearTerminalTasks(base, options.clearedIds) : base;
  const incoming = options.clearFinished ? clearTerminalTasks(tasks, options.clearedIds) : tasks;
  const synced = new Set(incoming.map((t) => t.taskId));
  const keptSettled = effectiveBase.filter((t) => survivesTaskSync(t) && !synced.has(t.taskId));
  const merged = incoming.map((task) => {
    const held = effectiveBase.find((t) => t.taskId === task.taskId);
    if (!held) return task;
    const heldSettled = survivesTaskSync(held);
    // A sync is authoritative for an outcome it carries: a blocked row the
    // CLI killed must show killed, not stay blocked for the page's life. It
    // still never regresses a settled row to running.
    const keepHeldStatus = heldSettled && !isTerminalTaskStatus(task.status);
    return {
      ...task,
      // A settled row keeps the launching tool use id the notification
      // supplied; the sync only knows the agent id.
      toolUseId: heldSettled ? held.toolUseId : task.toolUseId,
      status: keepHeldStatus ? held.status : task.status,
      activity: task.activity ?? held.activity,
      summary: task.summary ?? held.summary,
      startedAt: task.startedAt ?? held.startedAt,
      lastActivityAt: task.lastActivityAt ?? held.lastActivityAt,
      blockedKind: keepHeldStatus ? held.blockedKind : task.blockedKind,
      tokens: task.tokens ?? held.tokens,
      toolUses: task.toolUses ?? held.toolUses,
      durationMs: task.durationMs ?? held.durationMs,
    };
  });
  return capBackgroundTasks([...merged, ...keptSettled]);
}
