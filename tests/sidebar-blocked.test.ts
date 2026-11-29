import { describe, expect, it } from "vitest";
import type { ProgramStatusSnapshot } from "@/lib/program-status";
import { applyProgramStatusToSessions, blockedFromSnapshot, blockedTitle } from "@/lib/session-blocked";
import type { SessionInfo } from "@/types";

function session(id: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { id, name: id, cwd: `/work/${id}`, createdAt: 1, lastActiveAt: 1, status: "idle", ...extra };
}

const blockedSnapshot: ProgramStatusSnapshot = {
  root: { id: null, state: "blocked", kind: "permission", msg: "approve Bash: touch probe-marker.txt" },
  children: [],
};

describe("the sidebar blocked dot", () => {
  it("maps a blocked root to kind and message", () => {
    expect(blockedFromSnapshot(blockedSnapshot)).toEqual({
      kind: "permission",
      msg: "approve Bash: touch probe-marker.txt",
    });
  });

  it("has no blocked state for a working, done or empty snapshot", () => {
    expect(blockedFromSnapshot({ root: { id: null, state: "working" }, children: [] })).toBeUndefined();
    expect(blockedFromSnapshot({ root: { id: null, state: "done" }, children: [] })).toBeUndefined();
    expect(blockedFromSnapshot({ root: null, children: [] })).toBeUndefined();
  });

  it("keeps a kind-less blocked report as an unnamed waiting state", () => {
    expect(blockedFromSnapshot({ root: { id: null, state: "blocked" }, children: [] })).toEqual({});
  });

  it("titles the dot with the dialog's kind and its message", () => {
    expect(blockedTitle({ kind: "permission", msg: "approve Bash: touch probe-marker.txt" })).toBe(
      "permission dialog: approve Bash: touch probe-marker.txt",
    );
    expect(blockedTitle({ kind: "question" })).toBe("Waiting on a question dialog in the terminal");
    expect(blockedTitle({ msg: "dialog open" })).toBe("dialog open");
    expect(blockedTitle({})).toBe("Waiting on a dialog in the terminal");
  });

  it("updates the matching list item and leaves the others alone", () => {
    const list = [session("a"), session("b", { status: "running" })];
    const next = applyProgramStatusToSessions(list, "a", blockedSnapshot);
    expect(next[0].blocked).toEqual({ kind: "permission", msg: "approve Bash: touch probe-marker.txt" });
    expect(next[1].blocked).toBeUndefined();
    expect(next[1]).toBe(list[1]);
  });

  it("clears the dot when the session is no longer blocked, or the snapshot empties", () => {
    const blocked = applyProgramStatusToSessions([session("a")], "a", blockedSnapshot);
    expect(blocked[0].blocked).toBeDefined();

    const done = applyProgramStatusToSessions(blocked, "a", { root: { id: null, state: "done" }, children: [] });
    expect(done[0].blocked).toBeUndefined();

    const blockedAgain = applyProgramStatusToSessions([session("a", { blocked: { kind: "auth", msg: "Sign in" } })], "a", {
      root: null,
      children: [],
    });
    expect(blockedAgain[0].blocked).toBeUndefined();
  });

  it("does not mutate the list it is given", () => {
    const original = session("a", { blocked: { kind: "auth", msg: "Sign in" } });
    const next = applyProgramStatusToSessions([original], "a", { root: null, children: [] });
    expect(original.blocked).toEqual({ kind: "auth", msg: "Sign in" });
    expect(next[0].blocked).toBeUndefined();
  });
});
