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
