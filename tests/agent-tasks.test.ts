// Shapes here mirror a real async agent launch captured from a live session:
// the Agent tool use completes immediately with "Async agent launched
// successfully ... agentId: ac6a880af087a5341" while the agent keeps running,
// and the CLI only reports it again on SubagentStop.
import { describe, expect, it } from "vitest";
import {
  agentIdFromOutput,
  capBackgroundTasks,
  clearTerminalTasks,
  deriveAgentTasks,
  isAsyncLaunchOutput,
  isTerminalTaskStatus,
  mergeTaskSync,
  reconcileBackgroundTasks,
  survivesTaskSync,
  withoutEmptyBackgroundTasks,
} from "@/lib/agent-tasks";
import type { BackgroundTask, ChatMessage, ToolUse } from "@/types";

const ASYNC_OUTPUT =
  "Async agent launched successfully. (This tool result is internal metadata)\nagentId: ac6a880af087a5341 (internal ID - do not mention to user.";

function tool(partial: Partial<ToolUse> & { id: string }): ToolUse {
  return { name: "Agent", input: "{}", output: "", status: "done", ...partial };
}

function msg(tools: ToolUse[]): ChatMessage {
  return { id: `m-${tools.map((t) => t.id).join("-")}`, role: "assistant", content: "", toolUses: tools, blocks: [], timestamp: 0 };
}

function userMsg(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: "user", content: id, toolUses: [], blocks: [], timestamp: 0, ...extra };
}

describe("launch output helpers", () => {
  it("recognises a background launch and pulls the agent id out of it", () => {
    expect(isAsyncLaunchOutput(ASYNC_OUTPUT)).toBe(true);
    expect(agentIdFromOutput(ASYNC_OUTPUT)).toBe("ac6a880af087a5341");
  });

  it("treats a real agent result as ordinary output", () => {
    const result = "The file contains the text 'hello world'.";
    expect(isAsyncLaunchOutput(result)).toBe(false);
    expect(agentIdFromOutput(result)).toBeUndefined();
    expect(isAsyncLaunchOutput(undefined)).toBe(false);
  });
});

describe("deriveAgentTasks", () => {
  it("reports a launched async agent as running even though its tool use is done", () => {
    const messages = [
      msg([
        tool({
          id: "toolu_1",
          input: JSON.stringify({ description: "Find VeRO endpoint + payload in portal", subagent_type: "Explore" }),
          output: ASYNC_OUTPUT,
          status: "done",
        }),
      ]),
    ];

    expect(deriveAgentTasks(messages, [])).toEqual([
      {
        taskId: "ac6a880af087a5341",
        toolUseId: "ac6a880af087a5341",
        status: "running",
        title: "Explore",
        description: "Find VeRO endpoint + payload in portal",
        activity: undefined,
        summary: undefined,
      },
    ]);
  });

  it("keeps a failed hook row failed when it matches the launch", () => {
    // A launch the CLI reported but that never started: the hook row is the
    // only thing that knows, so derivation must not turn it back into a
    // spinning row because its tool use is still "running".
    const messages = [msg([tool({ id: "toolu_1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })])];
    const hooks: BackgroundTask[] = [
      {
        taskId: "ac6a880af087a5341",
        toolUseId: "ac6a880af087a5341",
        status: "failed",
        description: "Ghost review",
        summary: "The CLI reported this agent's launch but it never started.",
      },
    ];

    const [task] = deriveAgentTasks(messages, hooks, true);
    expect(task.status).toBe("failed");
    expect(task.summary).toBe("The CLI reported this agent's launch but it never started.");
  });

  it("marks an async agent completed when the stop hook lands, matching on agent id", () => {
    const messages = [msg([tool({ id: "toolu_1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })])];
    const hooks: BackgroundTask[] = [
      { taskId: "session-id", toolUseId: "ac6a880af087a5341", status: "completed", description: "Subagent completed", summary: "found it" },
    ];

    const [task] = deriveAgentTasks(messages, hooks);
    expect(task.status).toBe("completed");
    expect(task.summary).toBe("found it");
  });

  it("marks an async agent completed from a stream task_notification keyed by the tool_use id", () => {
    // Stream mode (no hooks): the CLI's task_notification is keyed by the
    // launching tool_use id, not the runtime agent id the launch output
    // reports. The completion must still match, even mid-turn, or the agent
    // spins on the sessionActive fallback until the whole turn ends.
    const messages = [msg([tool({ id: "toolu_1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })])];
    const streamCompletion: BackgroundTask[] = [
      { taskId: "toolu_1", toolUseId: "toolu_1", status: "completed", description: "Explore", summary: "done" },
    ];

    // sessionActive true: the parent turn is still working, exactly the case
    // in the report.
    const tasks = deriveAgentTasks(messages, streamCompletion, true);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ taskId: "ac6a880af087a5341", status: "completed" });
  });

  it("does not double-list an agent whose completion is keyed by the tool_use id", () => {
    const messages = [msg([tool({ id: "toolu_1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })])];
    const hooks: BackgroundTask[] = [{ taskId: "toolu_1", toolUseId: "toolu_1", status: "completed", description: "Explore" }];
    expect(deriveAgentTasks(messages, hooks, true)).toHaveLength(1);
  });

  it("tracks a synchronous agent through its own tool status", () => {
    const running = deriveAgentTasks([msg([tool({ id: "t1", status: "running", input: JSON.stringify({ description: "d" }) })])], []);
    expect(running[0]).toMatchObject({ taskId: "t1", status: "running" });

    const done = deriveAgentTasks([msg([tool({ id: "t1", status: "done", output: "result text", input: "{}" })])], []);
    expect(done[0]).toMatchObject({ taskId: "t1", status: "completed" });
  });

  it("keeps concurrent agents separate instead of collapsing them", () => {
    const messages = [
      msg([
        tool({ id: "t1", output: "Async agent launched successfully.\nagentId: aaa111", input: JSON.stringify({ description: "one" }) }),
        tool({ id: "t2", output: "Async agent launched successfully.\nagentId: bbb222", input: JSON.stringify({ description: "two" }) }),
      ]),
    ];
    const hooks: BackgroundTask[] = [{ taskId: "sess", toolUseId: "aaa111", status: "completed", description: "done" }];

    const tasks = deriveAgentTasks(messages, hooks);
    expect(tasks.map((t) => [t.taskId, t.status])).toEqual([
      ["aaa111", "completed"],
      ["bbb222", "running"],
    ]);
  });

  it("finds agents nested under a parent agent", () => {
    const child = tool({ id: "child", status: "running", input: JSON.stringify({ description: "nested work" }) });
    const parent = tool({ id: "parent", status: "running", input: JSON.stringify({ description: "outer" }), children: [child] });

    expect(deriveAgentTasks([msg([parent])], []).map((t) => t.taskId)).toEqual(["parent", "child"]);
  });

  it("ignores non-agent tools and tolerates unparseable input", () => {
    const messages = [
      msg([tool({ id: "b1", name: "Bash", status: "running" }), tool({ id: "a1", status: "running", input: "{not json" })]),
    ];

    const tasks = deriveAgentTasks(messages, []);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ taskId: "a1", title: "Agent", description: "Agent" });
  });

  it("keeps a hook task whose agent is outside the loaded messages", () => {
    const hooks: BackgroundTask[] = [{ taskId: "s", toolUseId: "orphan", status: "completed", description: "older agent" }];
    expect(deriveAgentTasks([], hooks)).toEqual(hooks);
  });

  it("keeps a hook-only agent's current tool and timing", () => {
    // A nested agent, or one whose SubagentStart was missed, is known only to
    // the tool hooks: it must survive derivation with its activity and times.
    const hook: BackgroundTask = {
      taskId: "agent-1",
      toolUseId: "agent-1",
      status: "running",
      title: "Explore",
      description: "Look through the docs",
      activity: "Bash",
      startedAt: 1000,
      lastActivityAt: 2000,
    };

    expect(deriveAgentTasks([], [hook])).toEqual([hook]);
  });

  it("copies the hook's activity and timing onto a row derived from its launch", () => {
    const messages = [msg([tool({ id: "toolu_1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })])];
    const hooks: BackgroundTask[] = [
      {
        taskId: "ac6a880af087a5341",
        toolUseId: "ac6a880af087a5341",
        status: "running",
        description: "Review the README",
        activity: "Read",
        startedAt: 1000,
        lastActivityAt: 2000,
      },
    ];

    expect(deriveAgentTasks(messages, hooks)[0]).toMatchObject({ activity: "Read", startedAt: 1000, lastActivityAt: 2000 });
  });

  it("does not list one agent twice when it appears in several messages", () => {
    const messages = [
      msg([tool({ id: "t1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })]),
      msg([tool({ id: "t1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })]),
    ];
    expect(deriveAgentTasks(messages, [])).toHaveLength(1);
  });

  it("does not show a finished session's async agents as still running", () => {
    // Reopening an old transcript: the launches are recorded, the completions
    // never were, and the session is not working. Nothing is in flight.
    const messages = [
      msg([
        tool({ id: "t1", output: "Async agent launched successfully.\nagentId: aaa111", input: JSON.stringify({ description: "one" }) }),
        tool({ id: "t2", output: "Async agent launched successfully.\nagentId: bbb222", input: JSON.stringify({ description: "two" }) }),
      ]),
    ];

    expect(deriveAgentTasks(messages, [], false).every((t) => t.status === "completed")).toBe(true);
    expect(deriveAgentTasks(messages, [], true).every((t) => t.status === "running")).toBe(true);
  });

  it("keeps an agent the CLI still reports as running after the turn ended", () => {
    // The real sequence: Stop fires while the launched agent works on, and its
    // payload says so. An idle session must not override that.
    const messages = [msg([tool({ id: "t1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "d" }) })])];
    const hooks: BackgroundTask[] = [
      { taskId: "ac6a880af087a5341", toolUseId: "ac6a880af087a5341", status: "running", description: "read note" },
    ];

    expect(deriveAgentTasks(messages, hooks, false)[0].status).toBe("running");
  });

  it("truncates a long description so the panel stays readable", () => {
    const long = "x".repeat(500);
    const [task] = deriveAgentTasks([msg([tool({ id: "t1", status: "running", input: JSON.stringify({ prompt: long }) })])], []);
    expect(task.description).toHaveLength(201);
    expect(task.description.endsWith("…")).toBe(true);
  });

  it("copies the terminal summary and usage from the notification row", () => {
    // A foreground Agent's tool result is its report, not the async metadata,
    // so the row joins the tool use by the launching id the notification
    // carries. The completion's summary and usage must reach the card.
    const messages = [msg([tool({ id: "call_123", output: "The permitted report.", input: JSON.stringify({ description: "Review" }) })])];
    const hooks: BackgroundTask[] = [
      {
        taskId: "a448e42d3ccb6c397",
        toolUseId: "call_123",
        status: "completed",
        title: "Explore",
        description: "Review",
        summary: 'Agent "Review" finished',
        tokens: 138002,
        toolUses: 95,
        durationMs: 312503,
        startedAt: 1000,
        lastActivityAt: 2000,
      },
    ];

    const tasks = deriveAgentTasks(messages, hooks, false);

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      status: "completed",
      summary: 'Agent "Review" finished',
      tokens: 138002,
      toolUses: 95,
      durationMs: 312503,
      startedAt: 1000,
      lastActivityAt: 2000,
    });
  });

  it("preserves every non-running hook status instead of collapsing it", () => {
    // Phase 5: failed, killed, stopped and blocked are all first-class, and a
    // derived row keeps the hook's own state rather than inventing one from
    // the tool use.
    for (const status of ["completed", "failed", "killed", "stopped", "blocked"] as const) {
      const hooks: BackgroundTask[] = [{ taskId: "a1", toolUseId: "t1", status, description: "d" }];
      const messages = [msg([tool({ id: "t1", status: "done", output: "report", input: "{}" })])];
      expect(deriveAgentTasks(messages, hooks, false)[0].status).toBe(status);
    }
  });
});

describe("deriveAgentTasks across user turns", () => {
  it("derives only launches since the latest user turn, clearing the previous turn's finished agents", () => {
    // The user-turn clear drops the terminal row; derivation must not rebuild
    // it from the transcript's Agent tool use, or the row never leaves.
    const messages = [
      userMsg("u1"),
      msg([tool({ id: "old", status: "done", output: "report", input: JSON.stringify({ description: "old" }) })]),
      userMsg("u2"),
      msg([tool({ id: "new", status: "running", input: JSON.stringify({ description: "new" }) })]),
    ];

    expect(deriveAgentTasks(messages, [], true).map((task) => task.taskId)).toEqual(["new"]);
  });

  it("keeps an earlier turn's still-running agent through its hook row", () => {
    // Running rows are not cleared on a user turn, so an agent from the
    // previous turn that still works stays visible.
    const messages = [
      userMsg("u1"),
      msg([tool({ id: "t1", output: ASYNC_OUTPUT, input: JSON.stringify({ description: "old" }) })]),
      userMsg("u2"),
    ];
    const hooks: BackgroundTask[] = [
      { taskId: "ac6a880af087a5341", toolUseId: "ac6a880af087a5341", status: "running", description: "old" },
    ];

    expect(deriveAgentTasks(messages, hooks, true).map((task) => task.taskId)).toEqual(["ac6a880af087a5341"]);
  });

  it("does not rebuild a launch whose row the user-turn clear removed", () => {
    // The sending page and other open pages drop the terminal row before the
    // echoed user prompt reaches their message list; the cleared ids bridge
    // that gap.
    const messages = [userMsg("u1"), msg([tool({ id: "t1", status: "done", output: "report", input: "{}" })])];

    expect(deriveAgentTasks(messages, [], false, new Set(["t1"]))).toEqual([]);
  });

  it("does not treat a compaction summary as a new user turn", () => {
    const messages = [
      userMsg("u1"),
      msg([tool({ id: "t1", status: "running", input: "{}" })]),
      userMsg("compacted", { isCompactSummary: true }),
    ];

    expect(deriveAgentTasks(messages, [], true).map((task) => task.taskId)).toEqual(["t1"]);
  });
});

describe("isTerminalTaskStatus", () => {
  it("is true only for the settled outcomes", () => {
    expect(isTerminalTaskStatus("completed")).toBe(true);
    expect(isTerminalTaskStatus("failed")).toBe(true);
    expect(isTerminalTaskStatus("killed")).toBe(true);
    expect(isTerminalTaskStatus("stopped")).toBe(true);
    expect(isTerminalTaskStatus("running")).toBe(false);
    expect(isTerminalTaskStatus("blocked")).toBe(false);
  });
});

describe("capBackgroundTasks", () => {
  it("keeps the newest 256 terminal rows and never drops a running one", () => {
    const running: BackgroundTask = { taskId: "live", toolUseId: "live", status: "running", description: "d" };
    const terminal: BackgroundTask[] = Array.from({ length: 300 }, (_, i) => ({
      taskId: `t${i}`,
      toolUseId: `t${i}`,
      status: "completed",
      description: "d",
    }));

    const out = capBackgroundTasks([running, ...terminal]);

    expect(out).toHaveLength(256);
    expect(out.some((task) => task.taskId === "live")).toBe(true);
    expect(out.some((task) => task.taskId === "t0")).toBe(false);
    expect(out.some((task) => task.taskId === "t299")).toBe(true);
  });
});

describe("reconcileBackgroundTasks", () => {
  const task = (taskId: string, status: "running" | "completed") => ({
    taskId,
    toolUseId: taskId,
    status,
    title: "Agent",
    description: "d",
  });

  it("never resurrects a terminal row the runtime still names", () => {
    // The runtime's running set can lag a completion until the next Stop or
    // SubagentStop. A reconnect during that window must not turn the finished
    // row back into a spinner.
    for (const status of ["completed", "failed", "killed", "stopped"] as const) {
      const [out] = reconcileBackgroundTasks([{ ...task("a", "completed"), status }], ["a"]);
      expect(out.status).toBe(status);
    }
  });

  it("adds an agent the remembered list never had", () => {
    const out = reconcileBackgroundTasks([], ["a"]);
    expect(out).toEqual([{ taskId: "a", toolUseId: "a", status: "running", title: "Agent", description: "Subagent running" }]);
  });

  it("leaves what the runtime does not name as it was", () => {
    const done = task("b", "completed");
    expect(reconcileBackgroundTasks([done], ["a"])).toContainEqual(done);
  });

  it("keeps the remembered task's own description when it has one", () => {
    const remembered = { ...task("a", "running"), title: "general-purpose", description: "Review the README" };
    expect(reconcileBackgroundTasks([remembered], ["a"])[0]).toMatchObject({
      title: "general-purpose",
      description: "Review the README",
      status: "running",
    });
  });

  it("does not turn a blocked row into a running one", () => {
    const blocked = { ...task("a", "running"), status: "blocked" as const };
    expect(reconcileBackgroundTasks([blocked], ["a"])[0].status).toBe("blocked");
  });

  it("changes nothing without a running id", () => {
    const tasks = [task("a", "completed"), task("b", "running")];
    expect(reconcileBackgroundTasks(tasks, [])).toBe(tasks);
  });

  it("matches on either id, since a completion can be reported under the tool use id", () => {
    const remembered = { taskId: "agent-1", toolUseId: "tool-1", status: "completed" as const, title: "Agent", description: "d" };
    expect(reconcileBackgroundTasks([remembered], ["tool-1"])[0].status).toBe("completed");
    expect(reconcileBackgroundTasks([remembered], ["tool-1"])).toHaveLength(1);
  });
});

describe("withoutEmptyBackgroundTasks", () => {
  it("drops an empty list, which is not final on a SubagentStop", () => {
    expect(withoutEmptyBackgroundTasks({ agent_id: "a1", background_tasks: [] })).toEqual({ agent_id: "a1" });
  });

  it("keeps a non-empty list, and a payload with no list at all", () => {
    const tasks = [{ id: "a1", status: "running" }];
    expect(withoutEmptyBackgroundTasks({ background_tasks: tasks })).toEqual({ background_tasks: tasks });
    expect(withoutEmptyBackgroundTasks({ agent_id: "a1" })).toEqual({ agent_id: "a1" });
  });
});

const row = (taskId: string, status: BackgroundTask["status"], extra: Partial<BackgroundTask> = {}): BackgroundTask => ({
  taskId,
  toolUseId: taskId,
  status,
  title: "Agent",
  description: "d",
  ...extra,
});

// The page's half of "a sync never erases or regresses an outcome", plus the
// one place a sync may move a row: a blocked agent the CLI killed.
describe("mergeTaskSync", () => {
  const merge = (base: BackgroundTask[], tasks: BackgroundTask[], clearFinished = false) =>
    mergeTaskSync(base, tasks, { clearFinished, clearedIds: new Set() });

  it("keeps a terminal row the sync omits or still lists running", () => {
    for (const status of ["completed", "failed", "killed", "stopped"] as const) {
      const held = row("a1", status, { toolUseId: "tool-1", summary: "done" });
      expect(merge([held], [])).toEqual([held]);
      expect(merge([held], [row("a1", "running")])[0]).toMatchObject({ status, toolUseId: "tool-1" });
    }
  });

  it("keeps a blocked row while the sync still lists it running", () => {
    const held = row("a1", "blocked", { blockedKind: "question" });
    expect(merge([held], [row("a1", "running")])[0]).toMatchObject({ status: "blocked", blockedKind: "question" });
  });

  it("lets a terminal status the sync carries win over a held blocked row", () => {
    // A blocked agent killed by the CLI comes back as a killed sync; the page
    // must not keep showing it as still waiting for an answer.
    const held = row("a1", "blocked", { blockedKind: "permission" });
    const [out] = merge([held], [row("a1", "killed")]);
    expect(out.status).toBe("killed");
    expect(out.blockedKind).toBeUndefined();
  });

  it("carries activity, summary and usage from the held row, which the sync lacks", () => {
    const held = row("a1", "running", {
      activity: "Bash",
      summary: "so far",
      startedAt: 10,
      lastActivityAt: 20,
      tokens: 5,
      toolUses: 2,
      durationMs: 30,
    });
    expect(merge([held], [{ taskId: "a1", toolUseId: "a1", status: "running", description: "d" }])[0]).toMatchObject({
      activity: "Bash",
      summary: "so far",
      startedAt: 10,
      lastActivityAt: 20,
      tokens: 5,
      toolUses: 2,
      durationMs: 30,
    });
  });

  it("clearFinished drops terminal rows from both sides and remembers their ids", () => {
    const cleared = new Set<string>();
    const held = row("old", "failed");
    const tasks = [row("old", "failed"), row("new", "running")];
    const out = mergeTaskSync([held, row("new", "running")], tasks, { clearFinished: true, clearedIds: cleared });
    expect(out.map((t) => t.taskId)).toEqual(["new"]);
    expect([...cleared]).toEqual(["old"]);
  });
});

describe("survivesTaskSync", () => {
  it("keeps every settled status and blocked, and drops running", () => {
    for (const status of ["completed", "failed", "killed", "stopped", "blocked"] as const) {
      expect(survivesTaskSync({ taskId: "a", toolUseId: "a", status, description: "d" })).toBe(true);
    }
    expect(survivesTaskSync({ taskId: "a", toolUseId: "a", status: "running", description: "d" })).toBe(false);
  });
});

describe("clearTerminalTasks", () => {
  it("drops terminal rows and remembers both ids", () => {
    const cleared = new Set<string>();
    const kept = clearTerminalTasks([row("a", "failed", { toolUseId: "tool-a" }), row("b", "running")], cleared);
    expect(kept.map((t) => t.taskId)).toEqual(["b"]);
    expect([...cleared].sort()).toEqual(["a", "tool-a"]);
  });
});
