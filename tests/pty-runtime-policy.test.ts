// The PTY runtime's view of permissions. The CLI reports the mode it is in on
// every hook payload, which need not be the one cockpit spawned it in: cockpit
// applies bypass itself by keeping the CLI in manual, and answers every prompt
// that mode raises. These tests pin that reported mode reaching the session as
// `__cli_perm_mode::` and never as chat text, and the Notification-hook rescue
// of TUI-only dialogs (frontier models refuse a PermissionRequest-hook allow
// for self-modifying writes) with its keystroke answer path.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROGRAM_STATUS_QUERY_REPLY, type ProgramStatusSnapshot } from "@/lib/program-status";
import { type ParsedEvent, REQUEST_SETTLED } from "@/server/event-parser";
import { PtyRuntime } from "@/server/pty-runtime";

vi.mock("@/server/debug-logger", () => ({
  logDiag: vi.fn(),
  logRawLine: vi.fn(),
  debugLog: vi.fn(),
  isDebugEnabled: () => false,
}));

const { ptyState } = vi.hoisted(() => ({
  ptyState: {
    last: null as null | { opts: { onData?: (chunk: string) => void; onExit?: (info: { exitCode: number }) => void }; sentKeys: string[] },
  },
}));

vi.mock("@/server/pty-session", () => ({
  PtySession: class {
    pid = 4321;
    sentKeys: string[] = [];
    constructor(public opts: { onData?: (chunk: string) => void; onExit?: (info: { exitCode: number }) => void }) {
      ptyState.last = this;
    }
    start() {
      return Promise.resolve();
    }
    sendText() {
      return Promise.resolve();
    }
    kill() {}
    resize() {}
    sendSlash() {}
    sendKey(key: string) {
      this.sentKeys.push(key);
    }
  },
}));

vi.mock("@/server/claude-settings", () => ({
  prepareHookSettings: vi.fn().mockResolvedValue({ settingsPath: "/tmp/settings.json", env: {} }),
  cleanupHookSettings: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/server/cli-init-fetch", () => ({
  fetchCliInitData: vi.fn().mockResolvedValue(null),
}));

// Whether an escape can happen depends on settings files; here it is just the
// session's own switch.
vi.mock("@/server/claude-sandbox-rules", () => ({
  sandboxEscapePossible: vi.fn(async (_cwd: string, enabled: boolean) => enabled),
}));

function makeRuntime(expected: "manual" | "plan" | "auto") {
  const events: ParsedEvent[] = [];
  const runtime = new PtyRuntime({
    sessionId: "s-policy-test",
    cwd: "/tmp",
    cliSessionId: "cli-1",
    hookRouter: { register: vi.fn(), unregister: vi.fn(), getUrl: vi.fn(() => "http://127.0.0.1:1") } as never,
    onEvents: (evs) => events.push(...evs),
    onError: () => {},
    onExit: () => {},
    expectedPermissionMode: expected,
  });
  return { runtime, events };
}

function cliModeReports(events: ParsedEvent[]): string[] {
  return events
    .filter((e) => e.type === "system_message" && (e.text ?? "").startsWith("__cli_perm_mode::"))
    .map((e) => (e.text as string).slice("__cli_perm_mode::".length));
}

describe("the CLI's real permission mode", () => {
  function handlerOf(runtime: PtyRuntime) {
    return (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
  }

  it("reports the mode from SessionStart, before any message is sent", () => {
    const { runtime, events } = makeRuntime("manual");
    handlerOf(runtime).onSessionStart({ permission_mode: "manual", source: "startup" });
    expect(cliModeReports(events)).toEqual(["manual"]);
  });

  // Spawned for manual (cockpit's bypass), and reporting something else.
  it("reports each change once, whichever hook carries it", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerOf(runtime);
    handler.onSessionStart({ permission_mode: "manual" });
    handler.onUserPromptSubmit({ permission_mode: "manual", prompt: "hi" });
    handler.onPreToolUse({ permission_mode: "auto", tool_name: "Bash", tool_input: {} });
    handler.onStop({ permission_mode: "auto" });
    expect(cliModeReports(events)).toEqual(["manual", "auto"]);
  });

  it("ignores a payload that carries no mode", () => {
    const { runtime, events } = makeRuntime("manual");
    handlerOf(runtime).onSessionStart({ source: "startup" });
    expect(cliModeReports(events)).toEqual([]);
  });

  it("never puts the mode in the chat as text", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerOf(runtime);
    handler.onSessionStart({ permission_mode: "auto" });
    handler.onPreToolUse({ permission_mode: "auto", tool_name: "Bash", tool_input: {} });
    const visible = events.filter((e) => e.type === "system_message" && !(e.text ?? "").startsWith("__"));
    expect(visible).toHaveLength(0);
  });
});

describe("TUI-only permission dialog rescue", () => {
  function fire(events: ParsedEvent[], runtime: PtyRuntime): ParsedEvent | undefined {
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    handler.onPreToolUse({ permission_mode: "default", tool_name: "Write", tool_input: { file_path: "/x/.claude/skills/a/SKILL.md" } });
    handler.onNotification({ message: "Claude needs your permission to use Write", notification_type: "permission_prompt" });
    return events.find((e) => e.type === "permission_request");
  }

  it("turns the needs-your-permission notification into an interactive-only request naming the last tool", () => {
    const { runtime, events } = makeRuntime("manual");
    const req = fire(events, runtime);
    expect(req).toBeDefined();
    expect(req?.interactiveOnly).toBe(true);
    expect(req?.requestId?.startsWith("tui-")).toBe(true);
    expect(req?.toolName).toBe("Write");
    expect(req?.rawToolInput).toEqual({ file_path: "/x/.claude/skills/a/SKILL.md" });
  });

  it("answers the dialog with keystrokes: '1' for allow, Esc for deny", () => {
    const { runtime, events } = makeRuntime("manual");
    const req = fire(events, runtime);
    const sendKey = vi.fn();
    (runtime as never as { pty: unknown }).pty = { sendKey } as never;

    expect(runtime.notifyPermissionDecision(req?.requestId as string, { behavior: "allow" })).toBe(true);
    expect(sendKey).toHaveBeenCalledWith("1");

    const second = makeRuntime("manual");
    const req2 = fire(second.events, second.runtime);
    const sendKey2 = vi.fn();
    (second.runtime as never as { pty: unknown }).pty = { sendKey: sendKey2 } as never;
    expect(second.runtime.notifyPermissionDecision(req2?.requestId as string, { behavior: "deny", message: "no" })).toBe(true);
    expect(sendKey2).toHaveBeenCalledWith("\x1b");
  });

  it("ignores unrelated notifications", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    handler.onNotification({ message: "Claude is waiting for your input", notification_type: "idle_prompt" });
    expect(events.find((e) => e.type === "permission_request")).toBeUndefined();
  });

  // The type is the signal; the wording was only ever a stand-in for it.
  it("rescues on the notification type even when the message says nothing useful", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    handler.onPreToolUse({ permission_mode: "default", tool_name: "Write", tool_input: { file_path: "/x" } });
    handler.onNotification({ message: "", notification_type: "permission_prompt" });

    const req = events.find((e) => e.type === "permission_request");
    expect(req?.interactiveOnly).toBe(true);
    expect(req?.toolName).toBe("Write");
  });

  // A form, a sign-in page, a background agent's question: all dialogs the CLI
  // draws itself and no card can answer. Saying so is the point, so it must
  // reach the chat as real text rather than as a marker the client strips.
  it("says plainly that a dialog it cannot answer is waiting in the terminal", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    handler.onNotification({ message: "The linear server wants your API key", notification_type: "elicitation_dialog" });

    expect(
      events.find((e) => e.type === "permission_request"),
      "no card can answer it",
    ).toBeUndefined();
    const visible = events.filter((e) => e.type === "system_message" && !(e.text ?? "").startsWith("__"));
    expect(visible).toHaveLength(1);
    expect(visible[0].text).toContain("Claude TUI tab");
    expect(visible[0].text).toContain("API key");
  });

  it("points a blocked send at the Claude TUI tab", async () => {
    const errors: string[] = [];
    const runtime = new PtyRuntime({
      sessionId: "s-policy-test",
      cwd: "/tmp",
      cliSessionId: "cli-1",
      hookRouter: { register: vi.fn(), unregister: vi.fn(), getUrl: vi.fn(() => "http://127.0.0.1:1") } as never,
      onEvents: () => {},
      onError: (err) => errors.push(err),
      onExit: () => {},
    });
    await runtime.start();
    // What the CLI paints while a dialog is open: its question, then a footer
    // with Esc and an Enter affordance. Nothing after it, so it reads as live.
    (runtime as never as { ptyOutputBuffer: string }).ptyOutputBuffer =
      "Permission required\nDo you want to allow this?\nEsc to cancel\nEnter to confirm";

    await runtime.sendUserText("hello");

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Claude TUI tab");
  });

  it("points an Esc-refused dialog at the Claude TUI tab", async () => {
    const { runtime, events } = makeRuntime("manual");
    await runtime.start();
    // A dialog that ignores Esc: every pass still finds one.
    (runtime as never as { blockingDialogOnScreen(): string | null }).blockingDialogOnScreen = () => "Stubborn dialog";

    await (runtime as never as { clearBlockingDialogs(): Promise<void> }).clearBlockingDialogs();

    const visible = events.filter((e) => e.type === "system_message" && !(e.text ?? "").startsWith("__"));
    expect(visible.at(-1)?.text).toContain("Claude TUI tab");
  });

  // Observed live 2026-08-12 with AskUserQuestion: the PermissionRequest hook
  // raised a request, then the notification hook raised a second one for the
  // same tool six seconds later, and the two ids meant the client's per-id
  // dedupe let both through — one question rendered as two identical cards.
  // The rescue is only for a dialog cockpit has no hook channel for, so a
  // request still waiting on its hook resolver is proof this is not that.
  it("does not raise a second request while a hook request for the same tool is pending", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    const toolInput = { questions: [{ question: "Which?", header: "Pick", options: [] }] };

    handler.onPreToolUse({ permission_mode: "default", tool_name: "AskUserQuestion", tool_input: toolInput });
    handler.onPermissionRequest({ permission_mode: "default", tool_name: "AskUserQuestion", tool_input: toolInput });
    handler.onNotification({ message: "Claude needs your permission to use AskUserQuestion", notification_type: "permission_prompt" });

    const requests = events.filter((e) => e.type === "permission_request");
    expect(requests).toHaveLength(1);
    expect(requests[0].requestId?.startsWith("tui-")).toBe(false);
  });

  it("still rescues the dialog once the hook request has been answered", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    const preToolUse = { permission_mode: "default", tool_name: "Write", tool_input: { file_path: "/x/.claude/skills/a/SKILL.md" } };

    handler.onPreToolUse(preToolUse);
    handler.onPermissionRequest(preToolUse);
    const hookRequest = events.find((e) => e.type === "permission_request");
    runtime.notifyPermissionDecision(hookRequest?.requestId as string, { behavior: "allow" });

    // The CLI refused the hook's allow and is sitting on its own dialog.
    handler.onNotification({ message: "Claude needs your permission to use Write", notification_type: "permission_prompt" });

    const rescued = events.filter((e) => e.type === "permission_request").at(-1);
    expect(rescued?.requestId?.startsWith("tui-")).toBe(true);
    expect(rescued?.interactiveOnly).toBe(true);
  });

  // A background agent's Bash can run while a question waits on its hook, so
  // the last tool seen is Bash. A tui- card raised for it would be answered in
  // bypass with "1", which the question on screen takes as its first option.
  it("raises nothing while any hook request waits, whatever tool ran last", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    const question = { questions: [{ question: "Which?", header: "Pick", options: [] }] };

    handler.onPreToolUse({ tool_name: "AskUserQuestion", tool_input: question, tool_use_id: "toolu_q" });
    handler.onPermissionRequest({ tool_name: "AskUserQuestion", tool_input: question });
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_agent", agent_id: "a1" });
    handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_agent", agent_id: "a1" });
    handler.onNotification({ message: "Claude needs your permission", notification_type: "permission_prompt" });

    const requests = events.filter((e) => e.type === "permission_request");
    expect(requests.map((r) => r.toolName)).toEqual(["AskUserQuestion"]);
  });

  describe("a request answered in the terminal", () => {
    function settled(events: ParsedEvent[]): string[] {
      return events
        .filter((e) => e.type === "system_message" && (e.text ?? "").startsWith(REQUEST_SETTLED))
        .map((e) => (e.text as string).slice(REQUEST_SETTLED.length));
    }

    it("is released when its call finishes, so its card goes and later dialogs are rescued", async () => {
      const { runtime, events } = makeRuntime("manual");
      const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
      const question = { questions: [{ question: "Which?", header: "Pick", options: [] }] };

      handler.onPreToolUse({ tool_name: "AskUserQuestion", tool_input: question, tool_use_id: "toolu_q" });
      const answer = handler.onPermissionRequest({ tool_name: "AskUserQuestion", tool_input: question }) as Promise<unknown>;
      const hookRequest = events.find((e) => e.type === "permission_request");
      // Answered in the terminal: the call finishes with no decision from cockpit.
      handler.onPostToolUse({ tool_name: "AskUserQuestion", tool_input: question, tool_use_id: "toolu_q" });

      await expect(answer).resolves.toMatchObject({ behavior: "deny" });
      expect(settled(events)).toEqual([hookRequest?.requestId]);
      expect(runtime.notifyPermissionDecision(hookRequest?.requestId as string, { behavior: "allow" })).toBe(false);

      // Nothing waits on a hook any more, so the CLI's own dialog is the genuine article.
      handler.onPreToolUse({ tool_name: "Write", tool_input: { file_path: "/x/.claude/a" }, tool_use_id: "toolu_w" });
      handler.onNotification({ message: "Claude needs your permission", notification_type: "permission_prompt" });
      expect(
        events
          .filter((e) => e.type === "permission_request")
          .at(-1)
          ?.requestId?.startsWith("tui-"),
      ).toBe(true);
    });

    it("is released by a failed call too", () => {
      const { runtime, events } = makeRuntime("manual");
      const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
      handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_b" });
      void handler.onPermissionRequest({ tool_name: "Bash", tool_input: { command: "make" } });
      handler.onPostToolUseFailure({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_b", error: "exit 2" });
      expect(settled(events)).toHaveLength(1);
    });

    it("is left alone while another call finishes", () => {
      const { runtime, events } = makeRuntime("manual");
      const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
      handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_b" });
      void handler.onPermissionRequest({ tool_name: "Bash", tool_input: { command: "make" } });
      handler.onPreToolUse({ tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: "toolu_r" });
      handler.onPostToolUse({ tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: "toolu_r" });
      handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "make" } });
      expect(settled(events)).toEqual([]);
    });

    // Two waiting calls alike in tool and input cannot be told apart, and
    // releasing the wrong one would deny a request the CLI is still waiting on.
    it("is never tied to a call it cannot tell from another", () => {
      const { runtime, events } = makeRuntime("manual");
      const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
      handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_1" });
      handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_2" });
      void handler.onPermissionRequest({ tool_name: "Bash", tool_input: { command: "make" } });
      handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_1" });
      expect(settled(events)).toEqual([]);
    });

    it("keeps only the latest calls in memory", () => {
      const { runtime } = makeRuntime("manual");
      const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
      for (let i = 0; i < 250; i++) handler.onPreToolUse({ tool_name: "Read", tool_input: { n: i }, tool_use_id: `toolu_${i}` });
      const inFlight = (runtime as never as { toolCallsInFlight: Map<string, unknown> }).toolCallsInFlight;
      expect(inFlight.size).toBe(200);
      expect(inFlight.has("toolu_249")).toBe(true);
      expect(inFlight.has("toolu_0")).toBe(false);
    });
  });
});

// Telemetry times a prompt's wait but cannot say who answered it, which is the
// difference between waiting on the user and cockpit's bypass answering at
// once. The runtime records that itself, tied to the tool call.
describe("who answered a prompt", () => {
  function withTelemetry(applied = true) {
    const recorded: Array<{ sessionId: string; records: Array<{ name: string; value?: number; attrs: Record<string, unknown> }> }> = [];
    const telemetry = {
      beginSpawn: vi.fn(),
      noteOutcome: vi.fn(),
      endSpawn: vi.fn(),
      recordLocal: (sessionId: string, records: Array<{ name: string; value?: number; attrs: Record<string, unknown> }>) =>
        recorded.push({ sessionId, records }),
    };
    const runtime = new PtyRuntime({
      sessionId: "s-answers",
      cwd: "/tmp",
      cliSessionId: "cli-1",
      hookRouter: { register: vi.fn(), unregister: vi.fn(), getUrl: vi.fn(() => "http://127.0.0.1:1") } as never,
      onEvents: () => {},
      onError: () => {},
      onExit: () => {},
      telemetry: telemetry as never,
    });
    (runtime as never as { telemetryApplied: boolean }).telemetryApplied = applied;
    const handler = (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
    const answers = () =>
      recorded.flatMap((r) => r.records.map((x): Record<string, unknown> => ({ session: r.sessionId, name: x.name, ...x.attrs })));
    return { runtime, handler, answers, recorded };
  }

  const ask = (handler: Record<string, (p: Record<string, unknown>) => unknown>, tool: string, id: string) => {
    handler.onPreToolUse({ tool_name: tool, tool_input: { id }, tool_use_id: id });
    void handler.onPermissionRequest({ tool_name: tool, tool_input: { id } });
  };

  const requestIds = (runtime: PtyRuntime) => [
    ...(runtime as never as { pendingPermissions: Map<string, unknown> }).pendingPermissions.keys(),
  ];

  it("records the user's answer and the bypass's, each tied to its call", () => {
    const { runtime, handler, answers, recorded } = withTelemetry();
    ask(handler, "AskUserQuestion", "toolu_q");
    ask(handler, "Bash", "toolu_b");
    const [question, bash] = requestIds(runtime);
    runtime.notifyPermissionDecision(question, { behavior: "allow" });
    runtime.notifyPermissionDecision(bash, { behavior: "deny", message: "no" }, { answeredBy: "bypass" });
    expect(answers()).toEqual([
      {
        session: "s-answers",
        name: "cockpit.permission_answer",
        tool_name: "AskUserQuestion",
        tool_use_id: "toolu_q",
        kind: "question",
        answered_by: "you",
        decision: "allow",
      },
      {
        session: "s-answers",
        name: "cockpit.permission_answer",
        tool_name: "Bash",
        tool_use_id: "toolu_b",
        kind: "permission",
        answered_by: "bypass",
        decision: "deny",
      },
    ]);
    expect(recorded[0].records[0].value).toBeGreaterThanOrEqual(0);
  });

  it("records an answer given in the terminal, and the ones an interrupt or the end of the session leaves", async () => {
    const { runtime, handler, answers } = withTelemetry();
    (runtime as never as { pty: unknown }).pty = { sendKey: vi.fn(), kill: vi.fn() };
    ask(handler, "ExitPlanMode", "toolu_plan");
    handler.onPostToolUse({ hook_event_name: "PostToolUse", tool_name: "ExitPlanMode", tool_use_id: "toolu_plan" });
    ask(handler, "Write", "toolu_w");
    handler.onPostToolUseFailure({ hook_event_name: "PostToolUseFailure", tool_name: "Write", tool_use_id: "toolu_w" });
    ask(handler, "Edit", "toolu_e");
    runtime.interrupt();
    ask(handler, "Read", "toolu_r");
    await runtime.kill();
    expect(answers().map((a) => [a.tool_name, a.kind, a.answered_by, a.decision])).toEqual([
      ["ExitPlanMode", "plan", "terminal", "allow"],
      ["Write", "permission", "terminal", "deny"],
      ["Edit", "permission", "interrupted", "deny"],
      ["Read", "permission", "ended", "deny"],
    ]);
  });

  it("records a dialog answered with keys, naming the tool it asked about", () => {
    const { runtime, handler, answers } = withTelemetry();
    (runtime as never as { pty: unknown }).pty = { sendKey: vi.fn() };
    handler.onPreToolUse({ tool_name: "Write", tool_input: { file_path: "/x/.claude/a" }, tool_use_id: "toolu_d" });
    handler.onNotification({ message: "Claude needs your permission", notification_type: "permission_prompt" });
    const [dialog] = [...(runtime as never as { pendingTuiDialogs: Map<string, unknown> }).pendingTuiDialogs.keys()];
    runtime.notifyPermissionDecision(dialog, { behavior: "allow" }, { answeredBy: "bypass" });
    expect(answers()).toEqual([
      {
        session: "s-answers",
        name: "cockpit.permission_answer",
        tool_name: "Write",
        kind: "permission",
        answered_by: "bypass",
        decision: "allow",
      },
    ]);
  });

  it("records nothing for a spawn whose telemetry does not reach cockpit", () => {
    const { runtime, handler, answers } = withTelemetry(false);
    ask(handler, "Bash", "toolu_x");
    runtime.notifyPermissionDecision(requestIds(runtime)[0], { behavior: "allow" });
    expect(answers()).toEqual([]);
  });
});

// Status and the background-work indicator, both driven by the CLI's own
// `background_tasks` list rather than inferred from the Subagent hooks.
//
// Measured against the real CLI (harness probe, 2026-08-13) in this order:
//   SubagentStart                          agent launched
//   Stop, background_tasks:[{running}]     parent's turn ends, agent still going
//   SubagentStop, background_tasks:[{running}]   fires ~90ms later and LIES
//   Stop, background_tasks:[]              genuine completion, much later
// and live on a real box the launched agent's own stop never arrived at all,
// while stops turned up for ids that never started. So a stop proves nothing;
// only the list does.
describe("background work: status gate and reported count", () => {
  function handlerFor(runtime: PtyRuntime) {
    return (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
  }

  const statusSignals = (events: ParsedEvent[]) => events.filter((e) => e.type === "system_message" && e.text === "__tool_use_start");
  const toolStarts = (events: ParsedEvent[]) => events.filter((e) => e.type === "tool_use_start");
  const counts = (events: ParsedEvent[]) =>
    events.filter((e) => e.type === "system_message" && e.text?.startsWith("__agents::")).map((e) => e.text);

  const preToolUse = { permission_mode: "default", tool_name: "Bash", tool_input: { command: "echo hi" } };
  const task = (id: string, status = "running") => ({ id, status, agent_type: "general-purpose", description: "work" });

  it("mid-turn, a tool call always drives status, agent running or not", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events)).toHaveLength(1);

    handler.onSubagentStart({ agent_id: "agent-1", agent_type: "general-purpose" });
    events.length = 0;
    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events), "the turn has not ended, so this is the main thread working").toHaveLength(1);
  });

  it("suppresses the status signal after the turn ends while work is still listed", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1", agent_type: "general-purpose" });
    handler.onStop({ background_tasks: [task("agent-1")] });

    events.length = 0;
    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events), "the agent's tool call is not the user's turn resuming").toHaveLength(0);
    expect(toolStarts(events), "the tool itself still renders").toHaveLength(1);
  });

  it("ignores a SubagentStop whose own payload still lists the agent running", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1" });
    handler.onStop({ background_tasks: [task("agent-1")] });
    // The real sequence: the stop arrives ~90ms in, carrying a list that still
    // says running. Believing the stop released the gate and blanked the dot.
    handler.onSubagentStop({ agent_id: "agent-1", background_tasks: [task("agent-1")] });

    events.length = 0;
    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events)).toHaveLength(0);
    expect(counts(events), "nothing changed, so nothing is re-reported").toHaveLength(0);
  });

  it("does not treat an empty list on SubagentStop as final, but does on the next Stop", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1" });
    handler.onStop({ background_tasks: [task("agent-1")] });
    // Measured on a real session: SubagentStop arrives with an empty list
    // while the agents it belongs to are still working.
    handler.onSubagentStop({ agent_id: "agent-1", background_tasks: [] });
    events.length = 0;
    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events), "an empty SubagentStop list says nothing").toHaveLength(0);

    // Stop is the authoritative end of the work.
    handler.onStop({ background_tasks: [] });
    events.length = 0;
    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events)).toHaveLength(1);
  });

  it("ignores a stop for an agent that never started here", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1" });
    handler.onStop({ background_tasks: [task("agent-1")] });
    // Live: the CLI's internal agents report stops on the parent session.
    handler.onSubagentStop({ agent_id: "internal-x", background_tasks: [task("agent-1")] });

    events.length = 0;
    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events)).toHaveLength(0);
  });

  it("a payload with no task list leaves the count alone", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1" });
    handler.onStop({ background_tasks: [task("agent-1")] });
    events.length = 0;
    // Not every hook carries background_tasks; absence is not emptiness.
    handler.onSubagentStop({ agent_id: "agent-1" });

    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events)).toHaveLength(0);
    expect(counts(events)).toHaveLength(0);
  });

  it("reports the count on launch, on change, and never twice for the same value", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1" });
    handler.onSubagentStart({ agent_id: "agent-2" });
    handler.onSubagentStart({ agent_id: "agent-2" });
    handler.onStop({ background_tasks: [task("agent-1"), task("agent-2")] });
    handler.onStop({ background_tasks: [task("agent-1"), task("agent-2", "completed")] });
    handler.onStop({ background_tasks: [] });

    expect(counts(events)).toEqual(["__agents::1", "__agents::2", "__agents::1", "__agents::0"]);
  });

  it("keeps the count across a new user turn, but reopens the spinner for it", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1" });
    handler.onStop({ background_tasks: [task("agent-1")] });
    events.length = 0;

    // The user sends a message while the agent works on.
    handler.onUserPromptSubmit({ permission_mode: "default", prompt: "meanwhile" });
    expect(events.filter((e) => e.type === "system_message" && e.text === "__turn_start")).toHaveLength(1);
    expect(counts(events), "background work outlives the turn that launched it").toHaveLength(0);

    events.length = 0;
    handler.onPreToolUse(preToolUse);
    expect(statusSignals(events), "this turn's tool calls are the user's").toHaveLength(1);
  });
});

// Phase 5 of CK-103: a failed child, a killed set and the screen text they
// leave behind. A subagent's StopFailure names the child; the parent's turn,
// screen buffer and error path belong to the parent and must not be touched.
describe("a child's failure is the child's alone", () => {
  type Internals = {
    buildHandler(): Record<string, (p: Record<string, unknown>) => unknown>;
    scanForErrors(chunk: string): void;
    ptyOutputBuffer: string;
    turnInProgress: boolean;
    heldMidTurn: unknown[];
  };

  function failingRuntime() {
    const events: ParsedEvent[] = [];
    const onError = vi.fn();
    const runtime = new PtyRuntime({
      sessionId: "s-child-failure",
      cwd: "/tmp",
      cliSessionId: "cli-1",
      hookRouter: { register: vi.fn(), unregister: vi.fn(), getUrl: vi.fn(() => "http://127.0.0.1:1") } as never,
      onEvents: (evs) => events.push(...evs),
      onError,
      onExit: () => {},
      expectedPermissionMode: "manual",
    });
    return { runtime, events, onError, internals: runtime as never as Internals };
  }

  const counts = (events: ParsedEvent[]) =>
    events.filter((e) => e.type === "system_message" && e.text?.startsWith("__agents::")).map((e) => e.text);
  const failures = (events: ParsedEvent[]) => events.filter((e) => e.type === "system_message" && e.text?.startsWith("__stop_failure"));

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fails only that agent's row and reports its count, with the provider's own message", () => {
    const { events, onError, internals } = failingRuntime();
    const handler = internals.buildHandler();
    handler.onSubagentStart({ agent_id: "agent-1", agent_type: "Explore", description: "Review the README" });
    // The parent is plainly mid-turn, with a held message and a screen full of
    // its own text. None of it may be disturbed by the child's failure.
    internals.turnInProgress = true;
    internals.heldMidTurn = [{ key: "held", at: Date.now() }];
    internals.ptyOutputBuffer = "the parent is still working";
    events.length = 0;

    handler.onStopFailure({
      agent_id: "agent-1",
      agent_type: "Explore",
      error: "server_error",
      error_details: "API Error: 500 upstream boom",
    });

    const updates = events.filter((e) => e.type === "task_update");
    expect(updates.map((e) => e.taskInfo?.status)).toEqual(["failed"]);
    expect(updates[0].taskInfo).toMatchObject({
      taskId: "agent-1",
      title: "Explore",
      description: "Review the README",
    });
    expect(updates[0].taskInfo?.summary).toContain("upstream boom");
    expect(counts(events), "the child no longer counts as running").toEqual(["__agents::0"]);

    // None of the session-level failure path ran.
    expect(onError).not.toHaveBeenCalled();
    expect(failures(events)).toHaveLength(0);
    expect(events.some((e) => e.type === "message_done")).toBe(false);
    expect(internals.turnInProgress, "the parent's turn is untouched").toBe(true);
    expect(internals.heldMidTurn).toHaveLength(1);
    expect(internals.ptyOutputBuffer).toBe("the parent is still working");
  });

  // Live order (tests/pty-runtime-initial-prompt.test.ts records it): the CLI
  // paints the API error, then fires StopFailure ~40ms later. The paint has
  // already armed the 10s debounce, and the hook must take that timer down.
  it("cancels the debounce the child's own screen text armed, and keeps muting that line", async () => {
    vi.useFakeTimers();
    const { onError, internals } = failingRuntime();
    const handler = internals.buildHandler();
    handler.onSubagentStart({ agent_id: "agent-1" });

    internals.scanForErrors("API Error: 500 upstream boom");
    handler.onStopFailure({ agent_id: "agent-1", error_details: "API Error: 500 upstream boom" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onError, "the armed debounce belonged to the child").not.toHaveBeenCalled();

    // The line outlives the 1s window; a later chunk must not arm it again.
    internals.scanForErrors("more parent output");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onError).not.toHaveBeenCalled();

    // Once the screen moves on, a genuine session error still surfaces.
    internals.ptyOutputBuffer = "";
    internals.scanForErrors("API Error: 529 overloaded");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain("529");
  });

  it("mutes the child's error when it is painted after the hook", async () => {
    vi.useFakeTimers();
    const { onError, internals } = failingRuntime();
    const handler = internals.buildHandler();
    handler.onSubagentStart({ agent_id: "agent-1" });

    handler.onStopFailure({ agent_id: "agent-1", error_details: "API Error: 500 upstream boom" });
    // The paint lands during the 1s window, which suppresses its first scan.
    internals.scanForErrors("API Error: 500 upstream boom");
    await vi.advanceTimersByTimeAsync(1_500);
    internals.scanForErrors("more output");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onError, "the first line after the failure is still the child's").not.toHaveBeenCalled();
  });

  it("keeps today's session error path for a StopFailure with no agent id", () => {
    const { events, onError, internals } = failingRuntime();
    const handler = internals.buildHandler();
    internals.turnInProgress = true;
    internals.ptyOutputBuffer = "API Error: 400 the provider said no";

    handler.onStopFailure({ error_type: "unknown", error_message: "Unknown error" });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain("the provider said no");
    expect(internals.turnInProgress).toBe(false);
    expect(internals.ptyOutputBuffer, "the session path clears the screen buffer").toBe("");
    expect(failures(events)).toHaveLength(1);
  });

  it("an agents_killed clear zeroes the count, and a later hook re-adds a resumed agent", () => {
    const { runtime, events, internals } = failingRuntime();
    const handler = internals.buildHandler();
    handler.onSubagentStart({ agent_id: "agent-1" });
    handler.onSubagentStart({ agent_id: "agent-2" });
    events.length = 0;

    runtime.markAgentsKilled();
    expect(counts(events)).toEqual(["__agents::0"]);

    events.length = 0;
    handler.onPreToolUse({ permission_mode: "default", tool_name: "Bash", tool_input: {}, agent_id: "agent-1" });
    const updates = events.filter((e) => e.type === "task_update");
    expect(updates.map((e) => e.taskInfo?.status)).toEqual(["running"]);
    expect(updates[0].taskInfo?.taskId).toBe("agent-1");
    expect(counts(events)).toEqual(["__agents::1"]);
  });
});

// The CLI's "Network request outside of sandbox" question is drawn in the
// terminal only: no PermissionRequest reaches cockpit and the command's
// connection waits on it. Screens as recorded from the real CLI (2.1.282),
// including a frame whose partial repaint dropped a letter from the host.
const NETWORK_DIALOG = [
  "Network request outside of sandbox",
  "Host: example.net",
  "Do you want to allow this connection?",
  "❯ 1. Yes",
  "2. Yes, and don't ask again for example.net",
  "3. No, and tell Claude what to do differently (esc)",
].join("\n");
const GARBLED_FRAME = "Network request outside of sandbox\nHost: exmple.net\nDo you want to alow this connectin?";
const OTHER_HOST_DIALOG = NETWORK_DIALOG.replaceAll("example.net", "other.example.org");

describe("the CLI's network access dialog", () => {
  type Internals = {
    buildHandler(): Record<string, (p: Record<string, unknown>) => unknown>;
    scanForErrors(chunk: string): void;
    blockingDialogOnScreen(): string | null;
    pty: unknown;
    ptyOutputBuffer: string;
  };

  function raise() {
    const { runtime, events } = makeRuntime("manual");
    const internals = runtime as never as Internals;
    const handler = internals.buildHandler();
    handler.onPreToolUse({ permission_mode: "default", tool_name: "Bash", tool_input: { command: "curl https://example.net/" } });
    internals.scanForErrors(NETWORK_DIALOG);
    internals.scanForErrors(GARBLED_FRAME);
    internals.scanForErrors(NETWORK_DIALOG);
    handler.onNotification({ message: "A sandboxed command needs network access", notification_type: "permission_prompt" });
    const sendKey = vi.fn();
    internals.pty = { sendKey };
    return { runtime, events, internals, sendKey, request: () => events.filter((e) => e.type === "permission_request").at(-1) };
  }

  it("raises it as a request for the host on screen, reading past a garbled frame", async () => {
    const { request } = raise();
    await vi.waitFor(() => expect(request()).toBeDefined());
    expect(request()).toMatchObject({
      toolName: "SandboxNetworkAccess",
      interactiveOnly: true,
      rawToolInput: { host: "example.net", command: "curl https://example.net/" },
    });
    expect(request()?.requestId?.startsWith("tui-")).toBe(true);
    expect(request()?.permissionSuggestions).toHaveLength(1);
  });

  it("answers with the dialog's own keys: 1 allows once, 2 allows always, Esc refuses", async () => {
    for (const [decision, opts, key] of [
      [{ behavior: "allow" }, undefined, "1"],
      [{ behavior: "allow" }, { always: true }, "2"],
      [{ behavior: "deny", message: "no" }, { always: true }, "\x1b"],
    ] as const) {
      const { runtime, sendKey, request } = raise();
      await vi.waitFor(() => expect(request()).toBeDefined());
      expect(runtime.notifyPermissionDecision(request()?.requestId as string, decision, opts)).toBe(true);
      expect(sendKey).toHaveBeenCalledWith(key);
    }
  });

  it("refuses a typed message while the dialog waits, and lets messages through once it is answered", async () => {
    const { runtime, internals, request } = raise();
    await vi.waitFor(() => expect(request()).toBeDefined());
    // Enter would pick "Yes", so typing into it would answer it.
    expect(internals.blockingDialogOnScreen()).toBe("Network request outside of sandbox");
    runtime.notifyPermissionDecision(request()?.requestId as string, { behavior: "deny", message: "no" });
    expect(internals.blockingDialogOnScreen()).toBeNull();
  });

  it("reads the dialog off the screen even without a pending request, until the prompt's footer is back", () => {
    const { runtime } = makeRuntime("manual");
    const internals = runtime as never as Internals;
    internals.scanForErrors(NETWORK_DIALOG);
    expect(internals.blockingDialogOnScreen()).toBe("Network request outside of sandbox");
    internals.scanForErrors("\n❯ \n⏸ manual mode on · ? for shortcuts · ← for agents");
    expect(internals.blockingDialogOnScreen()).toBeNull();
  });

  it("will not press yes on a dialog about another host, and raises the card again", async () => {
    const { runtime, internals, sendKey, events, request } = raise();
    await vi.waitFor(() => expect(request()).toBeDefined());
    const id = request()?.requestId as string;
    internals.ptyOutputBuffer = "";
    internals.scanForErrors(OTHER_HOST_DIALOG);

    expect(runtime.notifyPermissionDecision(id, { behavior: "allow" })).toBe(false);
    expect(sendKey).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === "permission_request" && e.requestId === id)).toHaveLength(2);
    expect(events.some((e) => e.type === "system_message" && (e.text ?? "").includes("different host"))).toBe(true);
  });

  it("raises nothing for a dialog Stop dismissed while its host was still being read", async () => {
    const { runtime, events } = makeRuntime("manual");
    const internals = runtime as never as Internals;
    internals.pty = { sendKey: vi.fn() };
    // Nothing on screen yet, so the runtime waits for the host to paint.
    internals.buildHandler().onNotification({ message: "A sandboxed command needs network access" });
    runtime.interrupt();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(events.find((e) => e.type === "permission_request")).toBeUndefined();
    // No phantom request is left holding every later message back.
    internals.ptyOutputBuffer = "";
    expect(internals.blockingDialogOnScreen()).toBeNull();
  });

  it("raises one card for a dialog the CLI notifies about twice", async () => {
    const { internals, events, request } = raise();
    await vi.waitFor(() => expect(request()).toBeDefined());
    internals.buildHandler().onNotification({ message: "A sandboxed command needs network access" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.filter((e) => e.type === "permission_request")).toHaveLength(1);
  });

  it("drops a deny meant for a host the screen is not asking about, pressing nothing", async () => {
    const { runtime, internals, sendKey, events, request } = raise();
    await vi.waitFor(() => expect(request()).toBeDefined());
    internals.ptyOutputBuffer = "";
    internals.scanForErrors(OTHER_HOST_DIALOG);

    // Esc would refuse the other host's request instead.
    expect(runtime.notifyPermissionDecision(request()?.requestId as string, { behavior: "deny", message: "no" })).toBe(true);
    expect(sendKey).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === "permission_request")).toHaveLength(1);
  });

  it("does not take a reply that merely quotes the dialog's question for the dialog", () => {
    const { runtime } = makeRuntime("manual");
    const internals = runtime as never as Internals;
    internals.scanForErrors('● The prompt asks "Do you want to allow this connection?" and offers three answers.');
    expect(internals.blockingDialogOnScreen()).toBeNull();
  });

  it("names no host when none can be read, rather than guessing", async () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = (runtime as never as Internals).buildHandler();
    handler.onNotification({ message: "A sandboxed command needs network access" });
    await vi.waitFor(() => expect(events.find((e) => e.type === "permission_request")).toBeDefined(), { timeout: 2000 });
    expect(events.find((e) => e.type === "permission_request")?.rawToolInput).toEqual({});
  });
});

describe("a Bash call asking to leave the sandbox", () => {
  function runtimeWith(sandboxEnabled: boolean) {
    const runtime = new PtyRuntime({
      sessionId: "s-escape-test",
      cwd: "/tmp",
      cliSessionId: "cli-1",
      hookRouter: { register: vi.fn(), unregister: vi.fn(), getUrl: vi.fn(() => "http://127.0.0.1:1") } as never,
      onEvents: () => {},
      onError: () => {},
      onExit: () => {},
      sandbox: { enabled: sandboxEnabled },
    });
    return (runtime as never as { buildHandler(): Record<string, (p: Record<string, unknown>) => unknown> }).buildHandler();
  }
  const escapeCall = { tool_name: "Bash", tool_input: { command: "npm test", dangerouslyDisableSandbox: true } };

  it("is answered ask, so the CLI prompts for it in every mode", async () => {
    const response = (await runtimeWith(true).onPreToolUse(escapeCall)) as { stdout: string; exitCode: number };
    expect(response.exitCode).toBe(0);
    expect(JSON.parse(response.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Runs outside the sandbox" },
    });
  });

  it("gets no answer when there is no sandbox to leave, and neither does an ordinary call", async () => {
    expect(await runtimeWith(false).onPreToolUse(escapeCall)).toBeUndefined();
    expect(await runtimeWith(true).onPreToolUse({ tool_name: "Bash", tool_input: { command: "npm test" } })).toBeUndefined();
    expect(await runtimeWith(true).onPreToolUse({ tool_name: "Read", tool_input: { dangerouslyDisableSandbox: true } })).toBeUndefined();
  });
});

// Phase 2 of CK-103: tool hooks carry the child's agent_id, so each agent's
// row can show the tool it is running without waiting for another
// background_tasks list — including a nested agent or one whose SubagentStart
// was missed. An async launch that never produces any evidence is failed
// rather than spinning forever.
describe("child agent activity", () => {
  type Handler = Record<string, (p: Record<string, unknown>) => unknown>;

  function handlerFor(runtime: PtyRuntime): Handler {
    return (runtime as never as { buildHandler(): Handler }).buildHandler();
  }

  function agentUpdates(events: ParsedEvent[], agentId?: string) {
    return events
      .filter((e) => e.type === "task_update" && !!e.taskInfo)
      .map((e) => e.taskInfo as NonNullable<ParsedEvent["taskInfo"]>)
      .filter((t) => !agentId || t.taskId === agentId);
  }

  const counts = (events: ParsedEvent[]) =>
    events.filter((e) => e.type === "system_message" && e.text?.startsWith("__agents::")).map((e) => e.text);

  const launchPayload = (agentId: string, description = "Check the thing") => ({
    hook_event_name: "PostToolUse",
    tool_name: "Agent",
    tool_input: { description, prompt: "do the thing", subagent_type: "Explore" },
    tool_use_id: "toolu_launch",
    tool_response: { status: "async_launched", agentId, description, prompt: "do the thing" },
  });

  it("a new agent id on a tool hook adds a running row with the tool it runs", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1", agent_id: "agent-1" });

    expect(agentUpdates(events, "agent-1")).toMatchObject([
      {
        taskId: "agent-1",
        toolUseId: "agent-1",
        status: "running",
        title: "Agent",
        description: "Subagent running",
        activity: "Bash",
      },
    ]);
    expect(agentUpdates(events, "agent-1")[0].startedAt).toEqual(expect.any(Number));
    expect(agentUpdates(events, "agent-1")[0].lastActivityAt).toEqual(expect.any(Number));
    expect(runtime.getRunningTaskIds()).toEqual(["agent-1"]);
    expect(counts(events)).toEqual(["__agents::1"]);
  });

  it("PostToolUse clears the current tool and a second call replaces it", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1", agent_id: "agent-1" });
    const afterPre = agentUpdates(events, "agent-1").at(-1) as NonNullable<ParsedEvent["taskInfo"]>;
    handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1", agent_id: "agent-1" });
    const afterPost = agentUpdates(events, "agent-1").at(-1) as NonNullable<ParsedEvent["taskInfo"]>;
    expect(afterPost.activity).toBe("");
    expect(afterPost.lastActivityAt).toBeGreaterThanOrEqual(afterPre.lastActivityAt as number);

    handler.onPreToolUse({ tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: "toolu_2", agent_id: "agent-1" });
    expect(agentUpdates(events, "agent-1").at(-1)?.activity).toBe("Read");
    expect(agentUpdates(events, "agent-1").at(-1)?.startedAt).toBe(afterPre.startedAt);
    // The row was already there, so the count is reported once.
    expect(counts(events)).toEqual(["__agents::1"]);
  });

  it("a failed tool call clears the current tool too", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_1", agent_id: "agent-1" });
    handler.onPostToolUseFailure({ tool_name: "Bash", tool_input: { command: "make" }, tool_use_id: "toolu_1", agent_id: "agent-1" });
    expect(agentUpdates(events, "agent-1").at(-1)?.activity).toBe("");
  });

  it("a hook without an agent id changes no agent row", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" });
    handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" });

    expect(agentUpdates(events)).toHaveLength(0);
    expect(runtime.getRunningTaskIds()).toEqual([]);
  });

  it("does not take an agent id equal to the session id for a child", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPreToolUse({
      session_id: "s-policy-test",
      agent_id: "s-policy-test",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_use_id: "toolu_1",
    });

    expect(agentUpdates(events)).toHaveLength(0);
    expect(runtime.getRunningTaskIds()).toEqual([]);
  });

  it("prunes an agent the CLI no longer lists, and a later tool hook adds it back", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1", agent_id: "agent-gone" });
    expect(runtime.getRunningTaskIds()).toEqual(["agent-gone"]);

    // The authoritative list no longer names it, so its runtime state goes.
    handler.onStop({ background_tasks: [] });
    expect(runtime.getRunningTaskIds()).toEqual([]);

    // A late stop for the pruned id is the unknown-internal-agent case.
    events.length = 0;
    handler.onSubagentStop({ agent_id: "agent-gone", last_assistant_message: "late" });
    expect(agentUpdates(events, "agent-gone")).toHaveLength(0);

    // A tool hook for it again is the missed/resumed start: a row comes back.
    events.length = 0;
    handler.onPreToolUse({ tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: "toolu_2", agent_id: "agent-gone" });
    expect(agentUpdates(events, "agent-gone").at(-1)).toMatchObject({ status: "running", activity: "Read" });
    expect(runtime.getRunningTaskIds()).toEqual(["agent-gone"]);
  });

  it("SubagentStart seeds the agent type and start time", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1", agent_type: "general-purpose" });

    const [row] = agentUpdates(events, "agent-1");
    expect(row).toMatchObject({ status: "running", title: "general-purpose", description: "general-purpose" });
    expect(row.startedAt).toEqual(expect.any(Number));
    expect(row.startedAt).toBe(row.lastActivityAt);
  });

  it("a SubagentStop updates the summary and last activity but does not complete the row", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStart({ agent_id: "agent-1", agent_type: "Explore" });
    events.length = 0;
    handler.onSubagentStop({ agent_id: "agent-1", agent_type: "Explore", last_assistant_message: "found it" });

    const updates = agentUpdates(events, "agent-1");
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every((u) => u.status === "running")).toBe(true);
    expect(updates.at(-1)).toMatchObject({ status: "running", summary: "found it", activity: "" });
  });

  it("ignores a stop for an id that never started here", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onSubagentStop({ agent_id: "internal-x", last_assistant_message: "internal" });

    expect(agentUpdates(events, "internal-x")).toHaveLength(0);
  });

  describe("a launch that never starts", () => {
    async function started() {
      const { runtime, events } = makeRuntime("manual");
      await runtime.start();
      const feed = (chunk: string) => ptyState.last?.opts.onData?.(chunk);
      return { runtime, events, handler: handlerFor(runtime), feed };
    }

    it("becomes a failed row after the window, with the launch's description", async () => {
      const { runtime, events, handler } = await started();
      try {
        vi.useFakeTimers();
        handler.onPostToolUse(launchPayload("agent-never"));

        vi.advanceTimersByTime(29_999);
        expect(agentUpdates(events, "agent-never")).toHaveLength(0);
        expect(runtime.getRunningTaskIds()).toEqual([]);

        vi.advanceTimersByTime(1);
        expect(agentUpdates(events, "agent-never")).toMatchObject([
          {
            status: "failed",
            description: "Check the thing",
            summary: "The CLI reported this agent's launch but it never started.",
          },
        ]);
        expect(runtime.getRunningTaskIds()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is cleared by a SubagentStart, a tool hook, an OSC child record or noteAgentEvidence", async () => {
      vi.useFakeTimers();
      try {
        for (const evidence of ["start", "tool", "osc", "notification", "stop"] as const) {
          const { runtime, events, handler, feed } = await started();
          handler.onPostToolUse(launchPayload(`agent-${evidence}`));
          if (evidence === "start") handler.onSubagentStart({ agent_id: "agent-start", agent_type: "Explore" });
          if (evidence === "tool") {
            handler.onPreToolUse({ tool_name: "Bash", tool_input: {}, tool_use_id: "t", agent_id: "agent-tool" });
          }
          if (evidence === "osc") feed(`\x1b]7501;id=agent-osc:state=working\x07`);
          if (evidence === "notification") runtime.noteAgentEvidence("agent-notification");
          if (evidence === "stop") handler.onSubagentStop({ agent_id: "agent-stop", last_assistant_message: "done" });

          vi.advanceTimersByTime(30_000);
          expect(
            agentUpdates(events).filter((t) => t.status === "failed"),
            `${evidence} should clear the launch expectation`,
          ).toHaveLength(0);
          await runtime.kill();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("is not armed when the agent is already running", async () => {
      const { events, handler } = await started();
      try {
        vi.useFakeTimers();
        handler.onSubagentStart({ agent_id: "agent-early", agent_type: "Explore" });
        handler.onPostToolUse(launchPayload("agent-early"));
        vi.advanceTimersByTime(30_000);
        expect(agentUpdates(events).filter((t) => t.status === "failed")).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is cleared by the CLI's background_tasks list naming it running", async () => {
      // A missed SubagentStart with the agent still thinking: the only trace
      // before its first tool is the parent Stop's own list. That list is
      // proof it started, so the window must not fail it.
      const { runtime, events, handler } = await started();
      try {
        vi.useFakeTimers();
        handler.onPostToolUse(launchPayload("agent-listed"));
        handler.onStop({
          background_tasks: [{ id: "agent-listed", status: "running", agent_type: "Explore", description: "listed" }],
        });
        expect(runtime.getRunningTaskIds()).toEqual(["agent-listed"]);

        vi.advanceTimersByTime(30_000);
        expect(agentUpdates(events).filter((t) => t.status === "failed")).toHaveLength(0);
        expect(runtime.getRunningTaskIds()).toEqual(["agent-listed"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("puts the launch description on a row whose start carried none", async () => {
      const { events, handler } = await started();
      handler.onSubagentStart({ agent_id: "agent-early", agent_type: "Explore" });
      events.length = 0;
      handler.onPostToolUse(launchPayload("agent-early", "Review the README"));
      expect(agentUpdates(events, "agent-early").at(-1)?.description).toBe("Review the README");
    });

    it("arms nothing for a response that is not an async launch", async () => {
      const { events, handler } = await started();
      try {
        vi.useFakeTimers();
        handler.onPostToolUse({ ...launchPayload("x"), tool_response: "no agent metadata here" });
        handler.onPostToolUse({ ...launchPayload("x"), tool_response: { status: "async_launched" } });
        // A synchronous agent's report can quote "agentId: ..." in its text.
        handler.onPostToolUse({
          ...launchPayload("x"),
          tool_response: "The file mentions agentId: not-a-launch in this example.",
        });
        // An object with an id but not the launch status is a normal result.
        handler.onPostToolUse({
          ...launchPayload("x"),
          tool_response: { status: "completed", agentId: "not-a-launch" },
        });
        vi.advanceTimersByTime(30_000);
        expect(agentUpdates(events).filter((t) => t.status === "failed")).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to the launch text when the response is a string", async () => {
      const { events, handler } = await started();
      try {
        vi.useFakeTimers();
        handler.onPostToolUse({
          ...launchPayload("x"),
          tool_response: "Async agent launched successfully.\nagentId: agent-from-text",
        });
        vi.advanceTimersByTime(30_000);
        expect(agentUpdates(events, "agent-from-text").at(-1)?.status).toBe("failed");
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears its timer on interrupt, kill and a natural exit", async () => {
      vi.useFakeTimers();
      try {
        for (const end of ["interrupt", "kill", "exit"] as const) {
          const { runtime, events, handler } = await started();
          const launches = (runtime as never as { agentLaunches: Map<string, unknown> }).agentLaunches;
          handler.onPostToolUse(launchPayload(`agent-${end}`));
          expect(launches.size, "the launch should be pending").toBe(1);
          if (end === "interrupt") runtime.interrupt();
          else if (end === "kill") await runtime.kill();
          else ptyState.last?.opts.onExit?.({ exitCode: 0 });
          // Proves the expectation itself went, not just that the exit guard
          // kept a leaked timer quiet.
          expect(launches.size, `${end} should clear the expectation`).toBe(0);
          vi.advanceTimersByTime(30_000);
          expect(
            agentUpdates(events).filter((t) => t.status === "failed"),
            `${end} should clear the timer`,
          ).toHaveLength(0);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("OSC 7501 program status", () => {
  type Internals = {
    ptyOutputBuffer: string;
    blockingDialogOnScreen(): string | null;
    getProgramStatus(): ProgramStatusSnapshot;
  };

  async function startedRuntime() {
    const { runtime, events } = makeRuntime("manual");
    await runtime.start();
    const pty = ptyState.last;
    if (!pty?.opts.onData) throw new Error("the mock PTY was not started");
    const feed = (chunk: string) => pty.opts.onData?.(chunk);
    return { runtime, events, pty, feed };
  }

  function programStatusMessages(events: ParsedEvent[]): ProgramStatusSnapshot[] {
    return events
      .filter((e) => e.type === "system_message" && (e.text ?? "").startsWith("__program_status::"))
      .map((e) => JSON.parse((e.text as string).slice("__program_status::".length)) as ProgramStatusSnapshot);
  }

  it("answers the 7501 query with the only reply a terminal may send", async () => {
    const { pty, feed } = await startedRuntime();
    feed("\x1b]7501;?\x07");
    expect(pty.sentKeys).toEqual([PROGRAM_STATUS_QUERY_REPLY]);
    // DA1, XTVERSION, DECRQM and the kitty keyboard query get no reply: a DA1
    // reply closes the CLI's reply batch and suppresses every report.
    feed("\x1b[>0q\x1b[?u\x1b[c\x1b[?2026$p\x1b[?1016$p");
    expect(pty.sentKeys).toHaveLength(1);
  });

  it("reports a blocked root with its kind and decoded message", async () => {
    const { runtime, events, feed } = await startedRuntime();
    feed("\x1b]7501;state=idle:app=claude-code\x07");
    const msg = Buffer.from("approve Bash: touch probe-marker.txt", "utf-8").toString("base64");
    feed(`\x1b]7501;state=blocked:kind=permission:app=claude-code:msg=${msg}\x07`);
    const statuses = programStatusMessages(events);
    expect(statuses[0]).toEqual({ root: { id: null, state: "idle", app: "claude-code" }, children: [] });
    expect(statuses.at(-1)?.root).toEqual({
      id: null,
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      msg: "approve Bash: touch probe-marker.txt",
    });
    expect((runtime as never as Internals).getProgramStatus().root?.state).toBe("blocked");
  });

  it("keeps a frame split across chunks out of the screen buffer and the dialog detector", async () => {
    const { runtime, feed } = await startedRuntime();
    const msg = Buffer.from("approve Bash: touch probe-marker.txt", "utf-8").toString("base64");
    feed(`\x1b]7501;state=blocked:kind=permission:msg=${msg.slice(0, 12)}`);
    const internals = runtime as never as Internals;
    expect(internals.ptyOutputBuffer).not.toContain("state=blocked");
    expect(internals.ptyOutputBuffer).not.toContain("approve Bash");
    expect(internals.blockingDialogOnScreen()).toBeNull();
    feed(`${msg.slice(12)}\x07`);
    expect(internals.ptyOutputBuffer).not.toContain("state=blocked");
    expect(internals.ptyOutputBuffer).not.toContain("approve Bash");
    // The report was still parsed from the raw stream.
    expect(internals.getProgramStatus().root?.msg).toBe("approve Bash: touch probe-marker.txt");
  });

  it("resets its records on exit, leaving the empty snapshot to the manager's guarded callback", async () => {
    const { runtime, events, pty, feed } = await startedRuntime();
    feed("\x1b]7501;state=blocked:kind=question:msg=YWJj\x07");
    expect(programStatusMessages(events).at(-1)?.root?.state).toBe("blocked");
    const before = programStatusMessages(events).length;

    pty.opts.onExit?.({ exitCode: 0 });
    // A late exit from a replaced process must not clear a newer process's
    // state through the unguarded event path.
    expect(programStatusMessages(events)).toHaveLength(before);
    expect((runtime as never as Internals).getProgramStatus()).toEqual({ root: null, children: [] });
  });

  it("keeps an over-cap frame split across chunks out of the screen buffer", async () => {
    const { runtime, feed } = await startedRuntime();
    feed(`\x1b]7501;state=blocked:msg=${"A".repeat(4200)}`);
    feed(`${"A".repeat(800)}\x07visible`);
    const internals = runtime as never as Internals;
    expect(internals.ptyOutputBuffer).not.toContain("AAAA");
    expect(internals.ptyOutputBuffer).toContain("visible");
  });

  it("exposes the pid for a terminal attached to the same PTY", async () => {
    const { runtime } = await startedRuntime();
    expect(runtime.getPid()).toBe(4321);
  });

  it("clears a blocked status on kill", async () => {
    const { runtime, events, feed } = await startedRuntime();
    feed("\x1b]7501;state=blocked:kind=auth:msg=YWJj\x07");
    await runtime.kill();
    expect(programStatusMessages(events).at(-1)).toEqual({ root: null, children: [] });
  });
});

// Phase 4 of CK-103: a permission request raised by a child names that child.
// CLI 2.1.326 spreads the base hook input (agent_id, agent_type) into the
// PermissionRequest, so the payload is the first source; the tool-call tie is
// only for the request's tool-use id and for the agent when the payload names
// none. A request from the main thread names nobody.
describe("naming the waiting subagent", () => {
  type Handler = Record<string, (p: Record<string, unknown>) => unknown>;

  function handlerFor(runtime: PtyRuntime): Handler {
    return (runtime as never as { buildHandler(): Handler }).buildHandler();
  }

  function requestOf(events: ParsedEvent[]): ParsedEvent | undefined {
    return events.filter((e) => e.type === "permission_request").at(-1);
  }

  it("names the child from the payload even when two calls tie", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    // Two children running the same tool with the same input: the tie cannot
    // tell them apart, but the payload says which one is asking.
    handler.onPreToolUse({
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_use_id: "toolu_a",
      agent_id: "agent-a",
      agent_type: "Explore",
    });
    handler.onPreToolUse({
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_use_id: "toolu_b",
      agent_id: "agent-b",
      agent_type: "Explore",
    });

    handler.onPermissionRequest({ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "agent-b", agent_type: "Explore" });

    expect(requestOf(events)).toMatchObject({ agentId: "agent-b", agentType: "Explore", agentDescription: "Explore" });
  });

  it("falls back to the tied call's agent when the payload names none", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    handler.onSubagentStart({ agent_id: "agent-1", agent_type: "Explore" });
    handler.onPreToolUse({ tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: "toolu_1", agent_id: "agent-1" });

    handler.onPermissionRequest({ tool_name: "Read", tool_input: { file_path: "/x" } });

    expect(requestOf(events)).toMatchObject({ agentId: "agent-1", agentType: "Explore", agentDescription: "Explore" });
  });

  it("names nobody when two calls share tool and input and the payload names no agent", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_a", agent_id: "agent-a" });
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_b", agent_id: "agent-b" });

    handler.onPermissionRequest({ tool_name: "Bash", tool_input: { command: "ls" } });

    const request = requestOf(events);
    expect(request?.agentId).toBeUndefined();
    expect(request?.agentType).toBeUndefined();
    expect(request?.agentDescription).toBeUndefined();
  });

  it("leaves a main-thread request anonymous", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "touch /tmp/x" }, tool_use_id: "toolu_1" });

    handler.onPermissionRequest({ tool_name: "Bash", tool_input: { command: "touch /tmp/x" } });

    const request = requestOf(events);
    expect(request?.agentId).toBeUndefined();
    expect(request?.agentDescription).toBeUndefined();
  });

  it("uses the launch description the Agent PostToolUse stored", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    handler.onSubagentStart({ agent_id: "agent-1", agent_type: "general-purpose" });
    handler.onPostToolUse({
      tool_name: "Agent",
      tool_input: { description: "Review the README", prompt: "review", subagent_type: "general-purpose" },
      tool_use_id: "toolu_launch",
      tool_response: { status: "async_launched", agentId: "agent-1", description: "Review the README" },
    });
    handler.onPreToolUse({ tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: "toolu_1", agent_id: "agent-1" });

    handler.onPermissionRequest({ tool_name: "Read", tool_input: { file_path: "/x" }, agent_id: "agent-1", agent_type: "general-purpose" });

    expect(requestOf(events)).toMatchObject({ agentId: "agent-1", agentDescription: "Review the README" });
  });

  // A synchronous agent blocks its parent's Agent call, so its launch's
  // PostToolUse has not arrived when its first request does; the in-flight
  // tool input is the only description source.
  it("uses the in-flight Agent launch's description for a synchronous child", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    handler.onPreToolUse({
      tool_name: "Agent",
      tool_input: { description: "Run the probe", prompt: "run", subagent_type: "general-purpose" },
      tool_use_id: "toolu_launch",
    });
    handler.onSubagentStart({ agent_id: "agent-sync", agent_type: "general-purpose" });
    handler.onPreToolUse({
      tool_name: "Bash",
      tool_input: { command: "touch /tmp/x" },
      tool_use_id: "toolu_child",
      agent_id: "agent-sync",
    });

    handler.onPermissionRequest({
      tool_name: "Bash",
      tool_input: { command: "touch /tmp/x" },
      agent_id: "agent-sync",
      agent_type: "general-purpose",
    });

    expect(requestOf(events)).toMatchObject({ agentId: "agent-sync", agentDescription: "Run the probe" });
  });

  // Two nested synchronous launches are in flight and neither type matches the
  // asking agent: borrowing a sibling's launch description would name the
  // wrong agent, so the agent's own type is used instead.
  it("does not borrow a sibling launch's description", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    handler.onPreToolUse({
      tool_name: "Agent",
      tool_input: { description: "Outer review", prompt: "x", subagent_type: "Explore" },
      tool_use_id: "toolu_outer",
    });
    handler.onPreToolUse({
      tool_name: "Agent",
      tool_input: { description: "Inner review", prompt: "y", subagent_type: "Plan" },
      tool_use_id: "toolu_inner",
    });
    handler.onSubagentStart({ agent_id: "agent-typed", agent_type: "general-purpose" });

    handler.onPermissionRequest({
      tool_name: "Read",
      tool_input: { file_path: "/x" },
      agent_id: "agent-typed",
      agent_type: "general-purpose",
    });

    expect(requestOf(events)).toMatchObject({ agentId: "agent-typed", agentDescription: "general-purpose" });
  });

  // Two same-type launches in one message are siblings: neither is uniquely
  // the asking agent's launch, so the agent's own type names it.
  it("does not borrow a same-type sibling's launch description", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    for (const [id, description] of [
      ["toolu_a", "Review A"],
      ["toolu_b", "Review B"],
    ]) {
      handler.onPreToolUse({
        tool_name: "Agent",
        tool_input: { description, prompt: "x", subagent_type: "general-purpose" },
        tool_use_id: id,
      });
    }
    handler.onSubagentStart({ agent_id: "agent-typed", agent_type: "general-purpose" });

    handler.onPermissionRequest({
      tool_name: "Read",
      tool_input: { file_path: "/x" },
      agent_id: "agent-typed",
      agent_type: "general-purpose",
    });

    expect(requestOf(events)).toMatchObject({ agentId: "agent-typed", agentDescription: "general-purpose" });
  });

  it("releases an untied agent request when that agent's call finishes", async () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    // Two children run the same tool with the same input, so nothing is tied.
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_a", agent_id: "agent-a" });
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_b", agent_id: "agent-b" });
    const answer = handler.onPermissionRequest({
      tool_name: "Bash",
      tool_input: { command: "ls" },
      agent_id: "agent-a",
    }) as Promise<unknown>;
    const request = requestOf(events);

    // The CLI answered it in the terminal: that child's call finishes.
    handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_a", agent_id: "agent-a" });

    await expect(answer).resolves.toMatchObject({ behavior: "deny" });
    const settled = events.filter((e) => e.type === "system_message" && (e.text ?? "").startsWith(REQUEST_SETTLED));
    expect(settled.map((e) => e.text)).toEqual([`${REQUEST_SETTLED}${request?.requestId}`]);
  });

  // Two tool uses in one message leave two calls of the same agent in flight;
  // one finishing is not necessarily the one the request waits on, so the
  // untied request must keep waiting for the other.
  it("keeps an untied request while another call of that agent is still in flight", async () => {
    const { runtime } = makeRuntime("manual");
    const handler = handlerFor(runtime);
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1", agent_id: "agent-a" });
    handler.onPreToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_2", agent_id: "agent-a" });
    const answer = handler.onPermissionRequest({
      tool_name: "Bash",
      tool_input: { command: "ls" },
      agent_id: "agent-a",
    }) as Promise<unknown>;

    handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1", agent_id: "agent-a" });
    const pending = (runtime as never as { pendingPermissions: Map<string, unknown> }).pendingPermissions;
    expect(pending.size, "the other call is still in flight").toBe(1);

    handler.onPostToolUse({ tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_2", agent_id: "agent-a" });
    await expect(answer).resolves.toMatchObject({ behavior: "deny" });
  });

  it("always names an agent that is known, never leaving a blank description", () => {
    const { runtime, events } = makeRuntime("manual");
    const handler = handlerFor(runtime);

    handler.onPermissionRequest({ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "agent-unknown" });

    const request = requestOf(events);
    expect(request?.agentId).toBe("agent-unknown");
    expect(request?.agentDescription).toBe("Subagent");
  });
});
