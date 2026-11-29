// The runner on its own: how it answers an AskUserQuestion, and how a question
// stops and restarts the time limit.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/transcript", () => ({
  countTranscriptMessages: vi.fn(() => 0),
  readLastAssistantText: vi.fn(() => null),
  CONTINUATION_PROMPT: "Continue from where you left off.",
}));

import { type AgentRunRecord, type AgentRunSpec, startAgentRun } from "@/server/agent-run";
import { emitSessionQuestionAnswered, emitSessionRequestResolved } from "@/server/session-attention";
import { makeSessions } from "./support/run-sessions";

let sm: ReturnType<typeof makeSessions>;
let counter = 0;
const id = (label: string) => `${label}-${++counter}`;
const INPUT = JSON.stringify({ questions: [{ question: "Which?", header: "Q", options: [], multiSelect: false }] });

function spec(over: Partial<AgentRunSpec<AgentRunRecord>> = {}): AgentRunSpec<AgentRunRecord> {
  return {
    log: { prefix: "test", fields: {} },
    cwd: "/tmp/x",
    sessionName: "run",
    prompt: "go",
    session: { sandbox: { enabled: false } },
    permissions: { kind: "bypass" },
    mcpServers: [],
    maxDurationMinutes: 1,
    record: (session) => ({
      id: "r1",
      sessionId: session.id,
      status: "running",
      startedAt: Date.now(),
      toolsUsed: [],
      messageCount: 0,
      cwd: "/tmp/x",
    }),
    save: () => {},
    ...over,
  };
}

function questions() {
  return { asked: vi.fn(), closed: vi.fn(), answered: vi.fn() };
}

beforeEach(() => {
  vi.useFakeTimers();
  sm = makeSessions();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a question in a run", () => {
  it("is answered by the runner itself when the spec has no questions", () => {
    startAgentRun(sm as never, spec());
    const requestId = id("q");
    sm.ask("s1", requestId, INPUT);
    expect(sm.respondToPermission).toHaveBeenCalledWith("s1", requestId, true, JSON.parse(INPUT), undefined, undefined, "bypass");
  });

  it("is left for a person, and the time limit stops while it is open", () => {
    const q = questions();
    const { record, done } = startAgentRun(sm as never, spec({ questions: q }));
    void done;
    const requestId = id("q");
    vi.advanceTimersByTime(20_000);
    sm.ask("s1", requestId, INPUT);
    expect(sm.respondToPermission).not.toHaveBeenCalled();
    expect(q.asked).toHaveBeenCalledTimes(1);
    expect(q.asked).toHaveBeenCalledWith(record, { requestId, input: INPUT });

    vi.advanceTimersByTime(10 * 60_000);
    expect(record.status).toBe("running");

    emitSessionRequestResolved("s1", requestId);
    expect(q.closed).toHaveBeenCalledWith(record, requestId);
    vi.advanceTimersByTime(39_000);
    expect(record.status).toBe("running");
    vi.advanceTimersByTime(2_000);
    expect(record.status).toBe("timeout");
  });

  it("restarts the clock only once the last of two questions closes", () => {
    const q = questions();
    const { record } = startAgentRun(sm as never, spec({ questions: q }));
    const a = id("q");
    const b = id("q");
    sm.ask("s1", a, INPUT);
    sm.ask("s1", b, INPUT);
    emitSessionRequestResolved("s1", a);
    vi.advanceTimersByTime(5 * 60_000);
    expect(record.status).toBe("running");
    emitSessionRequestResolved("s1", b);
    vi.advanceTimersByTime(61_000);
    expect(record.status).toBe("timeout");
  });

  it("reports an answer for a question this run asked, and no other", () => {
    const q = questions();
    const { record } = startAgentRun(sm as never, spec({ questions: q }));
    const mine = id("q");
    sm.ask("s1", mine, INPUT);
    emitSessionRequestResolved("s1", mine);
    emitSessionQuestionAnswered({ sessionId: "s1", requestId: mine, answers: { "Which?": "A" } });
    expect(q.answered).toHaveBeenCalledTimes(1);
    expect(q.answered).toHaveBeenCalledWith(record, { sessionId: "s1", requestId: mine, answers: { "Which?": "A" } });

    emitSessionQuestionAnswered({ sessionId: "s2", requestId: mine, answers: {} });
    emitSessionQuestionAnswered({ sessionId: "s1", requestId: id("never"), answers: {} });
    expect(q.answered).toHaveBeenCalledTimes(1);
  });

  it("leaves no listener or timer behind once the owner has stopped the run", async () => {
    const q = questions();
    let stop: (r: AgentRunRecord) => void = () => {};
    const { record, done } = startAgentRun(
      sm as never,
      spec({
        questions: q,
        started: (_run, settle) => {
          stop = settle;
        },
      }),
    );
    const requestId = id("q");
    sm.ask("s1", requestId, INPUT);
    record.status = "stopped";
    stop(record);
    await done;

    emitSessionRequestResolved("s1", requestId);
    emitSessionQuestionAnswered({ sessionId: "s1", requestId, answers: { "Which?": "A" } });
    expect(q.closed).not.toHaveBeenCalled();
    expect(q.answered).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind once it ended on its own", async () => {
    const { done } = startAgentRun(sm as never, spec({ questions: questions() }));
    sm.endTurn("s1", "Done.");
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Phase 5 of CK-103: an agent waiting on a person is alive, not finished. A
// turn that ends while it is blocked must not tear down the PTY its question
// is waiting on; the run continues until the agent reports.
describe("a blocked background agent", () => {
  const blockedUpdate = (status: "running" | "blocked" | "completed") => ({
    type: "task_update",
    taskInfo: {
      taskId: "a1",
      toolUseId: "a1",
      status,
      description: "Run the probe",
      ...(status === "blocked" ? { blockedKind: "question" } : {}),
    },
  });

  it("keeps a run open when its agent is blocked, and ends it once the agent does", async () => {
    const { record, done } = startAgentRun(sm as never, spec());

    sm.get("s1").event?.(blockedUpdate("running"));
    sm.get("s1").event?.(blockedUpdate("blocked"));
    sm.endTurn("s1", "Waiting on the agent.");
    expect(record.status).toBe("running");

    sm.get("s1").event?.(blockedUpdate("completed"));
    sm.endTurn("s1", "Done.");
    await done;
    expect(record.status).toBe("success");
  });

  it("keeps a run open for a blocked row in a task sync too", async () => {
    const { record, done } = startAgentRun(sm as never, spec());

    sm.get("s1").event?.({
      type: "task_sync",
      tasks: [{ taskId: "a1", toolUseId: "a1", status: "blocked", description: "Run the probe" }],
    });
    sm.endTurn("s1", "Waiting on the agent.");
    expect(record.status).toBe("running");

    sm.get("s1").event?.({ type: "task_sync", tasks: [] });
    sm.endTurn("s1", "Done.");
    await done;
    expect(record.status).toBe("success");
  });
});
