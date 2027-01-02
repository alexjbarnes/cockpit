import { NextRequest, NextResponse } from "next/server";
import { isWorktreeKept } from "@/lib/run-worktree";
import { validateSession } from "@/server/auth";
import { deleteJob, getJob, loadRuns, saveJob } from "@/server/job-storage";
import { getJobScheduler } from "@/server/singleton";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

export function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return params.then(({ id }) => {
    const job = getJob(id);
    if (!job) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const keptWorktrees = loadRuns(id).filter((run) => isWorktreeKept(run.worktree)).length;
    return NextResponse.json({ job, keptWorktrees });
  });
}

export function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return params.then(async ({ id }) => {
    const existing = getJob(id);
    if (!existing) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const body = await req.json();
    const updated = {
      ...existing,
      ...body,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: Date.now(),
    };

    try {
      saveJob(updated);
    } catch (err) {
      // saveJob is where schedules are validated; say what was wrong.
      return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
    }
    getJobScheduler()?.reloadJobs();

    return NextResponse.json({ job: updated });
  });
}

export function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return params.then(({ id }) => {
    const deleted = deleteJob(id);
    if (!deleted) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    getJobScheduler()?.reloadJobs();
    return NextResponse.json({ ok: true });
  });
}
