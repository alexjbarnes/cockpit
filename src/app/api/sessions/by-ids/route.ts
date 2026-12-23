import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { isCwdIgnored } from "@/lib/ignored-folders";
import { blockedFromSnapshot } from "@/lib/session-blocked";
import { isUserSetName, scannedSessionName } from "@/lib/session-name";
import { validateSession } from "@/server/auth";
import { debugLog } from "@/server/debug-logger";
import { getDefaults } from "@/server/defaults";
import { getSessionPrefs } from "@/server/session-prefs";
import { getSessionManager } from "@/server/singleton";
import { scanSessionsByIds } from "@/server/transcript";
import type { SessionInfo } from "@/types";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

export async function GET(req: NextRequest) {
  const t0 = performance.now();
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const idsParam = req.nextUrl.searchParams.get("ids") || "";
  const requested = idsParam
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (requested.length === 0) {
    return NextResponse.json({ sessions: [] });
  }

  // A pinned id is not always a transcript's name. A session that ran /clear
  // keeps its cockpit id while the conversation moves to a new CLI id, and an
  // older CLI id is no filename either, so the pin is resolved through the
  // prefs chain and answered under the id the caller asked for.
  const prefsById = new Map(requested.map((id) => [id, getSessionPrefs(id)]));
  const candidates = new Set<string>();
  for (const id of requested) {
    candidates.add(id);
    const prefs = prefsById.get(id);
    for (const c of [prefs?.cliSessionId, ...(prefs?.previousCliSessionIds ?? [])]) {
      if (c) candidates.add(c);
    }
  }
  const scanned = await scanSessionsByIds([...candidates]);
  const byScanId = new Map(scanned.map((s) => [s.id, s]));
  debugLog(
    `[api/sessions/by-ids] scanSessionsByIds(${candidates.size} ids for ${requested.length} pins) took ${(performance.now() - t0).toFixed(0)}ms`,
  );

  const manager = getSessionManager();
  const activeMap = new Map(manager.listActiveSessions().map((s) => [s.id, s]));
  const knownMap = new Map(manager.listKnownSessions().map((s) => [s.id, s]));

  const ignoredFolders = getDefaults().ignoredSessionFolders;
  const sessions: SessionInfo[] = [];
  const found = new Set<string>();
  const seen = new Set<string>();
  for (const id of requested) {
    const prefs = prefsById.get(id);
    const chain = [prefs?.cliSessionId, id, ...(prefs?.previousCliSessionIds ?? [])].filter((c): c is string => !!c);
    // A session created in this process but not yet written to a transcript is
    // only in the manager, under the id it was created with.
    const hit = chain.map((c) => byScanId.get(c) ?? knownMap.get(c)).find((s): s is SessionInfo => !!s);
    if (!hit || seen.has(hit.id)) continue;
    // Hidden, but the pin stays stored: removing the folder brings it back.
    if (isCwdIgnored(hit.cwd, ignoredFolders)) continue;
    seen.add(hit.id);
    found.add(id);

    const session: SessionInfo = { ...hit, id };
    const running = activeMap.get(hit.id) ?? activeMap.get(id);
    if (running) {
      session.status = running.status;
      session.pendingRequestCount = running.pendingRequestCount;
      // Live-only, like the two above. This route backs the sidebar's poll, so
      // leaving it out overwrote the websocket's count with undefined every few
      // seconds and the background-agent dot went out.
      session.agentCount = running.agentCount;
      // The scan cannot know about a TUI dialog; the PTY's report is the only
      // source. Key it by the live session's id: after /clear the scan's id is
      // the CLI id and the manager is keyed by the cockpit id.
      const blocked = blockedFromSnapshot(manager.getProgramStatus(running.id));
      if (blocked) session.blocked = blocked;
      else delete session.blocked;
    }
    // A live session in memory is usually still called after its folder until
    // something derives a name, while the scan has the stored title (or the
    // first prompt). Only fall back to the in-memory name when the scan has
    // nothing to say. A name the user set always wins.
    const scanned = chain.map((c) => byScanId.get(c)).find((s): s is SessionInfo => !!s);
    const mem = knownMap.get(hit.id) ?? knownMap.get(id);
    const folder = path.basename(hit.cwd) || hit.cwd;
    const userTitle = isUserSetName(prefs?.name, folder) ? prefs?.name : null;
    session.name = scannedSessionName(scanned?.name, mem?.name, userTitle);
    // A sleeping session has no live process, so it is not in activeMap; the
    // flag is carried in prefs and in the in-memory record.
    if (mem?.sleeping || prefs?.sleeping) session.sleeping = true;
    else delete session.sleeping;
    sessions.push(session);
  }

  return NextResponse.json({ sessions, foundIds: [...found] });
}
