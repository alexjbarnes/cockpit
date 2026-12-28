import { type NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { loadProjects } from "@/server/issue-storage";
import { loadReusableWorkflows, projectsUsing } from "@/server/workflow-storage";
import { listedWorkflows } from "@/server/workflow-view";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/**
 * Every project with its workflows, its own and the reusable ones it uses, and
 * every reusable workflow, so Settings can show both without a second fetch.
 */
export function GET(req: NextRequest) {
  if (!authenticate(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const projects = loadProjects().filter((p) => !p.archived);
  return NextResponse.json({
    projects: projects.map((p) => ({
      id: p.id,
      name: p.name,
      prefix: p.prefix,
      repoPath: p.repoPath ?? null,
      workflows: listedWorkflows(p),
    })),
    reusable: loadReusableWorkflows().map((w) => ({
      id: w.id,
      name: w.name,
      enabled: w.enabled,
      maxParallel: w.maxParallel,
      statuses: w.statuses,
      usedBy: projectsUsing(w.id)
        .filter((p) => !p.archived)
        .map((p) => p.prefix),
    })),
  });
}
