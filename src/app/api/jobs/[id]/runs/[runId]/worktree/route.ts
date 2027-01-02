import { type NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { getJobScheduler } from "@/server/singleton";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/** Take away the worktree a run left behind, with whatever is in it. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string; runId: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const scheduler = getJobScheduler();
  if (!scheduler) {
    return NextResponse.json({ error: "Scheduler not available" }, { status: 503 });
  }
  const { id, runId } = await params;
  try {
    return NextResponse.json({ run: await scheduler.removeRunWorktree(id, runId) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not remove the worktree" }, { status: 409 });
  }
}
