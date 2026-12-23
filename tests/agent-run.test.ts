// The runner on its own: how a turn that ends while a background agent is
// blocked stays open until the agent reports.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/transcript", () => ({
  countTranscriptMessages: vi.fn(() => 0),
  readLastAssistantText: vi.fn(() => null),
  CONTINUATION_PROMPT: "Continue from where you left off.",
}));

import { type AgentRunRecord, type AgentRunSpec, startAgentRun } from "@/server/agent-run";
import { makeSessions } from "./support/run-sessions";

let sm: ReturnType<typeof makeSessions>;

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

beforeEach(() => {
  vi.useFakeTimers();
  sm = makeSessions();
});

afterEach(() => {
  vi.useRealTimers();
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
