import { type NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { worktreeSupport } from "@/server/job-worktree";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/** Whether a job working in `cwd` can give its runs a worktree, and what one
 *  would start from. */
export async function GET(req: NextRequest) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json(await worktreeSupport(req.nextUrl.searchParams.get("cwd") ?? ""));
}
