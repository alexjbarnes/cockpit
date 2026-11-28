// A stand-in session manager for the runner and the workflow engine: sessions
// are records, and the tests drive their events by hand.
import { vi } from "vitest";
import { emitSessionQuestionAnswered, emitSessionRequestResolved } from "@/server/session-attention";

export interface FakeSession {
  id: string;
  cwd: string;
  name: string;
  options: Record<string, unknown>;
  messages: string[];
  destroyed: boolean;
  status?: (status: string) => void;
  error?: (error: string) => void;
  event?: (event: Record<string, unknown>) => void;
  init?: (data: Record<string, unknown>) => void;
  /** Request ids of questions asked and not yet answered or dropped. */
  open: Set<string>;
}

export function makeSessions() {
  const sessions: FakeSession[] = [];
  const get = (id: string) => sessions.find((s) => s.id === id) as FakeSession;
  const hook =
    <K extends "status" | "error" | "event" | "init">(key: K) =>
    (id: string, cb: NonNullable<FakeSession[K]>) => {
      get(id)[key] = cb;
      return () => {
        get(id)[key] = undefined;
      };
    };
  return {
    sessions,
    get,
    createSession: vi.fn((cwd: string, name: string, options: Record<string, unknown>) => {
      const session: FakeSession = { id: `s${sessions.length + 1}`, cwd, name, options, messages: [], destroyed: false, open: new Set() };
      sessions.push(session);
      return { id: session.id, runtime: (options.runtime as string) ?? "pty" };
    }),
    /** A session that was used before is brought back, when it is one of ours. */
    resumeForRun: vi.fn((id: string, _cwd: string, options: Record<string, unknown>) => {
      const session = sessions.find((s) => s.id === id);
      if (!session) return undefined;
      session.destroyed = false;
      session.options = { ...session.options, ...options, resumed: true };
      return { id: session.id, runtime: "pty" };
    }),
    destroySession: vi.fn((id: string) => {
      const session = get(id);
      for (const requestId of session.open) emitSessionRequestResolved(id, requestId);
      session.open.clear();
      session.destroyed = true;
    }),
    sendMessage: vi.fn((id: string, text: string) => {
      get(id).messages.push(text);
      return true;
    }),
    setModel: vi.fn(),
    setThinkingLevel: vi.fn(),
    respondToPermission: vi.fn(),
    /** The session asks an AskUserQuestion and the request stays open. */
    ask(id: string, requestId: string, input: string) {
      get(id).open.add(requestId);
      get(id).event?.({
        type: "permission_request",
        requestId,
        toolName: "AskUserQuestion",
        toolInput: input,
        rawToolInput: JSON.parse(input),
      });
    },
    answerQuestion: vi.fn((id: string, requestId: string, answers: Record<string, string>) => {
      const session = get(id);
      if (session.destroyed) return false;
      session.open.delete(requestId);
      emitSessionRequestResolved(id, requestId);
      emitSessionQuestionAnswered({ sessionId: id, requestId, answers });
      return true;
    }),
    sendDuringTurn: vi.fn((_id: string, _text: string) => Promise.resolve(true)),
    mcpToggle: vi.fn((_id: string, _name: string, _on: boolean) => Promise.resolve()),
    hasRunningProcess: vi.fn(() => true),
    subscribe: hook("event"),
    onStatus: hook("status"),
    onError: hook("error"),
    onInit: hook("init"),
    onSystem: vi.fn(() => () => {}),
    /** The session says something and its turn ends. */
    endTurn(id: string, text = "Done.") {
      get(id).event?.({ type: "message_done", message: { content: text } });
      get(id).status?.("idle");
    },
  };
}
