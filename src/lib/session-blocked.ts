import type { SessionInfo } from "@/types";
import type { ProgramStatusSnapshot } from "./program-status";

export type SessionBlocked = NonNullable<SessionInfo["blocked"]>;

/**
 * The sidebar's blocked state, from an OSC 7501 snapshot. A hook request keeps
 * its own `pendingRequestCount` signal; this is only for a TUI dialog that
 * raised no hook, which is what the CLI's own `blocked` report says.
 */
export function blockedFromSnapshot(snapshot: ProgramStatusSnapshot): SessionBlocked | undefined {
  const root = snapshot.root;
  if (!root || root.state !== "blocked") return undefined;
  return {
    ...(root.kind ? { kind: root.kind } : {}),
    ...(root.msg ? { msg: root.msg } : {}),
  };
}

/** The dot's title: the dialog kind and its one-line message, whichever the
 *  CLI reported, with a plain fallback when it named neither. */
export function blockedTitle(blocked: SessionBlocked): string {
  const kind = blocked.kind ? `${blocked.kind} dialog` : "";
  if (kind && blocked.msg) return `${kind}: ${blocked.msg}`;
  if (kind) return `Waiting on a ${kind} in the terminal`;
  return blocked.msg || "Waiting on a dialog in the terminal";
}

/** Apply a live `session:program_status` snapshot to the sidebar's list. */
export function applyProgramStatusToSessions(sessions: SessionInfo[], sessionId: string, snapshot: ProgramStatusSnapshot): SessionInfo[] {
  const blocked = blockedFromSnapshot(snapshot);
  return sessions.map((session) => {
    if (session.id !== sessionId) return session;
    const next = { ...session };
    if (blocked) next.blocked = blocked;
    else delete next.blocked;
    return next;
  });
}
