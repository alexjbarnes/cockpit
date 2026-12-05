import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { isCwdIgnored } from "@/lib/ignored-folders";
import { CONTEXT_SIZES, type ContextSize } from "@/lib/models";
import { blockedFromSnapshot } from "@/lib/session-blocked";
import { isUserSetName, scannedSessionName } from "@/lib/session-name";
import { validateSession } from "@/server/auth";
import { debugLog } from "@/server/debug-logger";
import { getDefaults, isPermissionMode, parseSandbox } from "@/server/defaults";
import { getJobSessionIds } from "@/server/job-storage";
import { parseSessionNotifications } from "@/server/notification-settings";
import { getCockpitDir } from "@/server/paths";
import { getSessionPrefs } from "@/server/session-prefs";
import { getSessionManager } from "@/server/singleton";
import { scanAllSessions } from "@/server/transcript";
import { getWorkflowSessionIds } from "@/server/workflow-storage";
import type { SandboxConfig, SessionNotifications, SessionPermissionMode, ThinkingLevel } from "@/types";
import { THINKING_LEVELS } from "@/types";

const SESSIONS_PER_GROUP_LIMIT = 20;

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

export async function GET(req: NextRequest) {
  const t0 = performance.now();
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const groups = await scanAllSessions();
  debugLog(`[api/sessions] scanAllSessions took ${(performance.now() - t0).toFixed(0)}ms`);

  // Merge status and name from in-memory sessions
  const manager = getSessionManager();
  const active = manager.listActiveSessions();
  const known = manager.listKnownSessions();
  const activeMap = new Map(active.map((s) => [s.id, s]));
  const knownMap = new Map(known.map((s) => [s.id, s]));

  const onDiskIds = new Set<string>();
  for (const group of groups) {
    for (const session of group.sessions) {
      onDiskIds.add(session.id);
      const running = activeMap.get(session.id);
      if (running) {
        session.status = running.status;
        session.pendingRequestCount = running.pendingRequestCount;
        // Live-only, like the two above: a scan builds this from the transcript
        // file, which knows nothing about running agents. Omitting it let the
        // sidebar's poll overwrite the count the websocket had just delivered,
        // so the background-agent dot vanished within seconds of appearing.
        session.agentCount = running.agentCount;
        // Same for the blocked dot: the scan cannot know about a TUI dialog.
        const blocked = blockedFromSnapshot(manager.getProgramStatus(session.id));
        if (blocked) session.blocked = blocked;
        else delete session.blocked;
      }
      const prefs = getSessionPrefs(session.id);
      const mem = knownMap.get(session.id);
      if (mem) {
        // The scan has the stored title (or the first prompt); the memory
        // entry is often still the folder's basename. A name the user set in
        // Cockpit's /rename is in prefs and wins over both.
        const folder = path.basename(session.cwd) || session.cwd;
        const prefsName = prefs?.name;
        session.name = scannedSessionName(session.name, mem.name, isUserSetName(prefsName, folder) ? prefsName : null);
        // A sleeping session has no process, so it is absent from the live
        // merge above; the flag rides in prefs so the sidebar shows it after a
        // reload (or a server restart) too.
        if (mem.sleeping) session.sleeping = true;
        else delete session.sleeping;
      } else if (prefs?.sleeping) {
        session.sleeping = true;
      }
    }
  }

  const cockpitConfigDir = getCockpitDir();

  // Include in-memory sessions that have no transcript file yet
  for (const mem of known) {
    if (mem.cwd === cockpitConfigDir) continue;
    if (onDiskIds.has(mem.id)) continue;
    const group = groups.find((g) => g.cwd === mem.cwd);
    if (group) {
      group.sessions.push(mem);
    } else {
      const dirName = path.basename(mem.cwd) || mem.cwd;
      groups.push({ cwd: mem.cwd, dirName, sessions: [mem], totalSessionCount: 1 });
    }
  }

  // Drop folders the user has ignored, after the in-memory merge so a session
  // with no transcript file is caught too. Empty groups go with the filter
  // below; clearing here keeps totalSessionCount and the 20-row truncation
  // honest.
  const ignoredFolders = getDefaults().ignoredSessionFolders;
  for (const group of groups) {
    if (isCwdIgnored(group.cwd, ignoredFolders)) group.sessions = [];
  }

  // Filter out scheduled job sessions. The reliable signal is the run's recorded
  // sessionId (a job spawns a real session whose transcript looks like any other);
  // the name checks remain as a fallback for sessions whose run record was pruned.
  const JOB_TITLE_PREFIX = "You are running as an autonomous scheduled job";
  // A workflow's run is hidden the same way: it is reached from its issue.
  const jobSessionIds = new Set([...getJobSessionIds(), ...getWorkflowSessionIds()]);
  for (const group of groups) {
    group.sessions = group.sessions.filter(
      (s) => !jobSessionIds.has(s.id) && !s.name?.startsWith("[job] ") && !s.name?.startsWith(JOB_TITLE_PREFIX),
    );
  }

  const typeParam = req.nextUrl.searchParams.get("type");
  if (typeParam === "reviews") {
    const reviewGroups = groups.filter((g) => g.cwd.includes(".cockpit/reviews"));
    const allReviews = reviewGroups.flatMap((g) => g.sessions);
    allReviews.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    const limit = Math.min(parseInt(req.nextUrl.searchParams.get("limit") || "10", 10), 50);
    return NextResponse.json({ sessions: allReviews.slice(0, limit) });
  }

  const filtered = groups.filter((g) => g.sessions.length > 0 && !g.cwd.endsWith(".cockpit/jobs") && g.cwd !== cockpitConfigDir);

  // Re-sort after merging in-memory sessions
  for (const group of filtered) {
    group.sessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }
  filtered.sort((a, b) => {
    const aLatest = a.sessions[0]?.lastActiveAt || 0;
    const bLatest = b.sessions[0]?.lastActiveAt || 0;
    return bLatest - aLatest;
  });

  // Truncate the visible list per group; clients fetch the full list for
  // one directory via /api/sessions/group?cwd=... when the user expands it.
  for (const group of filtered) {
    group.totalSessionCount = group.sessions.length;
    if (group.sessions.length > SESSIONS_PER_GROUP_LIMIT) {
      group.sessions = group.sessions.slice(0, SESSIONS_PER_GROUP_LIMIT);
    }
  }

  return NextResponse.json({ groups: filtered });
}

export async function POST(req: NextRequest) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json();
  const cwd = body.cwd as string;
  const name = body.name as string | undefined;
  const runtimeRaw = body.runtime as string | undefined;
  // Runtime stays lenient: an unknown value means the server default, and
  // "stream" is still accepted here even when Settings hides it, since jobs,
  // scripts and existing clients create stream sessions directly.
  const runtime = runtimeRaw === "pty" || runtimeRaw === "stream" ? runtimeRaw : undefined;
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;

  if (!cwd) {
    return NextResponse.json({ error: "cwd is required" }, { status: 400 });
  }

  let contextSize: ContextSize | undefined;
  if (body.contextSize !== undefined) {
    if (typeof body.contextSize !== "string" || !(body.contextSize in CONTEXT_SIZES)) {
      return NextResponse.json({ error: "contextSize must be 200k or 1m" }, { status: 400 });
    }
    contextSize = body.contextSize as ContextSize;
  }

  let thinkingLevel: ThinkingLevel | undefined;
  if (body.thinkingLevel !== undefined) {
    if (typeof body.thinkingLevel !== "string" || !(THINKING_LEVELS as readonly string[]).includes(body.thinkingLevel)) {
      return NextResponse.json({ error: "invalid thinkingLevel" }, { status: 400 });
    }
    thinkingLevel = body.thinkingLevel as ThinkingLevel;
  }

  let permissionMode: SessionPermissionMode | undefined;
  if (body.permissionMode !== undefined) {
    if (!isPermissionMode(body.permissionMode)) {
      return NextResponse.json({ error: "invalid permissionMode" }, { status: 400 });
    }
    permissionMode = body.permissionMode;
  }

  let sandbox: SandboxConfig | undefined;
  if (body.sandbox !== undefined && body.sandbox !== null) {
    sandbox = parseSandbox(body.sandbox);
    if (!sandbox) {
      return NextResponse.json({ error: "invalid sandbox" }, { status: 400 });
    }
  }

  let notifications: SessionNotifications | undefined;
  if (body.notifications !== undefined && body.notifications !== null) {
    notifications = parseSessionNotifications(body.notifications);
    if (!notifications) {
      return NextResponse.json({ error: "invalid notifications" }, { status: 400 });
    }
  }

  const session = getSessionManager().createSession(cwd, name, {
    runtime,
    permissionMode,
    sandbox,
    model,
    contextSize,
    thinkingLevel,
    notifications,
    bypassPermissions: body.bypassPermissions === true || undefined,
    cockpitAgent: body.cockpitAgent === true || undefined,
  });
  return NextResponse.json({ sessionId: session.id });
}
