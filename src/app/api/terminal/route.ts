import { NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import type { HarnessProcess } from "@/server/harness/types";
import { getSessionManager, getTerminalManager } from "@/server/singleton";
import type { SessionTerminalSource } from "@/server/terminal-manager";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/** The session's live process as the terminal manager's source shape. Every
 *  member is optional on HarnessProcess; the route has already checked that
 *  the process is attachable. */
function terminalSource(process: HarnessProcess): SessionTerminalSource {
  return {
    subscribe: (listener) => process.attachTerminal?.(listener) ?? (() => {}),
    getBuffer: () => process.getTerminalBuffer?.() ?? "",
    getSize: () => process.getTerminalSize?.() ?? { cols: 160, rows: 50 },
    write: (data) => process.writeTerminal?.(data),
    resize: (cols, rows) => process.resizeTerminal?.(cols, rows),
    restoreSize: (cols, rows) => process.restoreSize?.(cols, rows),
    isAlive: () => process.isAlive,
    getPid: () => process.getPid?.() ?? -1,
  };
}

export async function POST(req: NextRequest) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const manager = getTerminalManager();
  if (!manager) {
    return NextResponse.json({ error: "Terminal manager not available" }, { status: 503 });
  }

  const body = await req.json();
  const sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : null;
  const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : null;

  if (sessionId && cwd) {
    return NextResponse.json({ error: "Pass sessionId or cwd, not both" }, { status: 400 });
  }

  // A Claude TUI tab attaches to the session's own PTY instead of spawning a
  // shell. No live process means nothing to attach to: the page offers Retry
  // once a message has started one.
  if (sessionId) {
    const sessionManager = getSessionManager();
    const process = sessionManager.getTerminalSource(sessionId);
    if (!process) {
      return NextResponse.json({ error: "No live Claude process for this session" }, { status: 409 });
    }
    const terminalId = manager.attachSessionTerminal(
      sessionId,
      terminalSource(process),
      (listener) =>
        sessionManager.onSpawn(sessionId, () => {
          const live = sessionManager.getTerminalSource(sessionId);
          if (live?.attachTerminal) listener(terminalSource(live));
        }) ?? (() => {}),
    );
    if (!terminalId) {
      return NextResponse.json({ error: "No live Claude process for this session" }, { status: 409 });
    }
    return NextResponse.json({ terminalId });
  }

  if (!cwd) {
    return NextResponse.json({ error: "cwd is required" }, { status: 400 });
  }

  const terminalId = manager.createTerminal(cwd, body.shell, body.cols, body.rows);
  return NextResponse.json({ terminalId });
}
