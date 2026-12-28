// What a session sends out when it finishes, asks, or waits for approval:
// one provider, three switches, and the banner the app raises regardless of
// whether the session itself is set up to send anything.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAttentionEvent } from "@/server/session-attention";

const h = vi.hoisted(() => ({
  dispatch: vi.fn(),
  defaults: { sessionAlerts: false },
  providers: [] as Array<{ id: string; enabled: boolean; type: string; name: string }>,
}));

vi.mock("@/server/notifications", () => ({ dispatchNotification: h.dispatch }));
vi.mock("@/server/defaults", () => ({ getDefaults: () => ({ sessionAlerts: h.defaults.sessionAlerts }) }));
vi.mock("@/server/notification-settings", () => ({
  getNotificationSettings: () => ({ providers: h.providers }),
}));

import { onSessionAttention } from "@/server/session-attention";
import { notifySessionEvent, resetSessionNotifyState } from "@/server/session-notify";
import { resetViewers, setPeeking, setViewer } from "@/server/session-viewers";

const ctx = {
  sessionId: "sess-1",
  name: "Weekly organiser",
  cwd: "/home/dev/repos/cockpit",
  notifications: {
    providerId: "push-1",
    events: { finished: true, question: true, permission: true },
  },
};

let attention: SessionAttentionEvent[] = [];
let unsubscribe: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  resetSessionNotifyState();
  resetViewers();
  h.defaults = { sessionAlerts: false };
  h.providers = [{ id: "push-1", enabled: true, type: "webpush", name: "Chrome on Pixel" }];
  attention = [];
  unsubscribe?.();
  unsubscribe = onSessionAttention((event) => attention.push(event));
});

describe("the banner the app raises", () => {
  it("goes out for a session with no notification settings of its own", () => {
    h.defaults = { sessionAlerts: true };

    notifySessionEvent({ ...ctx, notifications: undefined }, "permission", { requestId: "req-1", toolName: "Bash", input: "{}" });

    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatchObject({ sessionId: "sess-1", kind: "permission", requestId: "req-1" });
    expect(h.dispatch, "no provider, so nothing is sent").not.toHaveBeenCalled();
  });

  it("carries what Claude said on a finished turn, so the banner can be read", () => {
    h.defaults = { sessionAlerts: true };

    notifySessionEvent({ ...ctx, notifications: undefined }, "finished", { summary: "Renamed 42 listings." });

    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatchObject({ kind: "finished", summary: "Renamed 42 listings." });
  });

  it("is silent when the global switch is off", () => {
    notifySessionEvent(ctx, "question", { requestId: "req-1" });
    expect(attention).toEqual([]);
  });

  it("names the subagent that raised the request", () => {
    h.defaults = { sessionAlerts: true };

    notifySessionEvent(ctx, "permission", {
      requestId: "req-1",
      toolName: "Bash",
      input: "{}",
      agent: { id: "agent-1", type: "Explore", description: "Review the README" },
    });

    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatchObject({
      kind: "permission",
      agent: { id: "agent-1", type: "Explore", description: "Review the README" },
    });
  });
});

describe("a scheduled job's own session", () => {
  it("raises nothing in the app, not even the banner", () => {
    h.defaults = { sessionAlerts: true };

    notifySessionEvent({ ...ctx, isJobRun: true }, "finished");
    notifySessionEvent({ ...ctx, isJobRun: true }, "permission", { requestId: "req-1", toolName: "Bash", input: "{}" });

    expect(attention).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});

describe("a workflow's own run", () => {
  const run = { ...ctx, issueKey: "CK-7" };

  it("does not announce that its turn finished, nor a question that ends it", () => {
    h.defaults = { sessionAlerts: true };

    notifySessionEvent(run, "finished");
    notifySessionEvent(run, "question", { requestId: "req-1", toolName: "AskUserQuestion", input: "{}" });

    expect(attention).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("still tells the user about a permission it is waiting on, and leads to its issue", () => {
    h.defaults = { sessionAlerts: true };

    notifySessionEvent(run, "permission", { requestId: "req-1", toolName: "Bash", input: "{}" });

    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatchObject({ kind: "permission", requestId: "req-1", sessionId: "sess-1", issueKey: "CK-7" });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch.mock.calls[0][0]).toMatchObject({
      url: "/issues/CK-7#workflow",
      // Still answered through the session that asked.
      approval: { sessionId: "sess-1", requestId: "req-1" },
    });
  });

  it("is told from any other session, which leads to itself", () => {
    h.defaults = { sessionAlerts: true };

    notifySessionEvent(ctx, "permission", { requestId: "req-1", toolName: "Bash", input: "{}" });

    expect(attention[0].issueKey).toBeUndefined();
    expect(h.dispatch.mock.calls[0][0].url).toBe("/sessions/sess-1?cwd=%2Fhome%2Fdev%2Frepos%2Fcockpit");
  });
});

describe("a session someone is already watching", () => {
  it("raises nothing, push or banner", () => {
    h.defaults = { sessionAlerts: true };
    setViewer("client-1", ctx.sessionId, true);

    notifySessionEvent(ctx, "finished");
    notifySessionEvent(ctx, "permission", { requestId: "req-1", toolName: "Bash", input: "{}" });

    expect(attention).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("notifies again once that client looks elsewhere, or its tab goes quiet", () => {
    h.defaults = { sessionAlerts: true };
    setViewer("client-1", ctx.sessionId, true);
    notifySessionEvent(ctx, "finished");
    expect(attention).toEqual([]);

    // A backgrounded tab is not watching.
    setViewer("client-1", ctx.sessionId, false);
    notifySessionEvent(ctx, "finished");
    expect(attention).toHaveLength(1);

    // Nor is a client that has navigated away.
    setViewer("client-1", "another-session", true);
    notifySessionEvent(ctx, "finished");
    expect(attention).toHaveLength(2);
  });

  it("counts a peek at the session, and stops once the peek closes", () => {
    h.defaults = { sessionAlerts: true };
    setPeeking("client-1", ctx.sessionId, true);

    notifySessionEvent(ctx, "finished");
    notifySessionEvent(ctx, "permission", { requestId: "req-1", toolName: "Bash", input: "{}" });
    expect(attention).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();

    setPeeking("client-1", ctx.sessionId, false);
    notifySessionEvent(ctx, "finished");
    expect(attention).toHaveLength(1);
  });
});

describe("the message a session sends", () => {
  it("carries the provider, the session's name and where to open it", () => {
    notifySessionEvent(ctx, "permission", { requestId: "req-1", toolName: "Bash", input: JSON.stringify({ command: "rm -rf build" }) });

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const payload = h.dispatch.mock.calls[0][0];
    expect(payload).toMatchObject({
      title: "Weekly organiser",
      priority: "warning",
      source: "session",
      providerIds: ["push-1"],
      url: "/sessions/sess-1?cwd=%2Fhome%2Fdev%2Frepos%2Fcockpit",
      approval: { sessionId: "sess-1", requestId: "req-1" },
    });
    expect(payload.body).toBe("Needs approval\nrm -rf build · cockpit");
    expect(payload.requireInteraction, "a permission waits on the user").toBe(true);
  });

  it("carries what Claude said when a turn finishes", () => {
    notifySessionEvent(ctx, "finished", { summary: "Everything is green; I pushed the fix." });

    expect(h.dispatch.mock.calls[0][0].body).toBe("Finished working\nEverything is green; I pushed the fix.");
  });

  it("carries a long command whole, rather than the card's eighty characters", () => {
    const command = `git commit -m "${"x".repeat(200)}"`;
    notifySessionEvent(ctx, "permission", { requestId: "req-long", toolName: "Bash", input: JSON.stringify({ command }) });

    expect(h.dispatch.mock.calls[0][0].body).toContain(command);
  });

  it("says what was asked", () => {
    notifySessionEvent(ctx, "question", {
      requestId: "req-2",
      toolName: "AskUserQuestion",
      input: JSON.stringify({ questions: [{ question: "Which database?" }] }),
    });

    expect(h.dispatch.mock.calls[0][0].body).toBe("Asked a question\nWhich database?");
    expect(h.dispatch.mock.calls[0][0].requireInteraction).toBe(true);
  });

  it("starts a child's request with the subagent's name", () => {
    notifySessionEvent(ctx, "question", {
      requestId: "req-child",
      toolName: "AskUserQuestion",
      input: JSON.stringify({ questions: [{ question: "Which database?" }] }),
      agent: { id: "agent-1", type: "general-purpose", description: "Review the schema" },
    });

    expect(h.dispatch.mock.calls[0][0].body).toBe('Subagent "Review the schema": Asked a question\nWhich database?');
  });

  it("sends nothing for a kind that is switched off", () => {
    notifySessionEvent({ ...ctx, notifications: { providerId: "push-1", events: { finished: true } } }, "permission", {
      requestId: "req-1",
      toolName: "Bash",
      input: "{}",
    });

    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("sends nothing when the chosen provider is gone or switched off", () => {
    h.providers = [{ id: "push-1", enabled: false, type: "webpush", name: "Chrome on Pixel" }];
    notifySessionEvent(ctx, "finished");
    expect(h.dispatch).not.toHaveBeenCalled();

    h.providers = [];
    notifySessionEvent(ctx, "finished");
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("sends once per request, however often the request is seen", () => {
    const detail = { requestId: "req-9", toolName: "Bash", input: "{}" };
    notifySessionEvent(ctx, "permission", detail);
    notifySessionEvent(ctx, "permission", detail);

    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it("holds back a second 'finished' within a few seconds", () => {
    notifySessionEvent(ctx, "finished");
    notifySessionEvent(ctx, "finished");

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch.mock.calls[0][0].body).toBe("Finished working");
    expect(h.dispatch.mock.calls[0][0].requireInteraction, "news, not a task: it can fade").toBeUndefined();
  });
});
