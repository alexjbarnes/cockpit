import { existsSync } from "node:fs";
import { type NextRequest, NextResponse } from "next/server";
import { resolveProjectStatuses } from "@/lib/issue-display";
import { validateSession } from "@/server/auth";
import { getDefaults } from "@/server/defaults";
import { getIssue, getProject } from "@/server/issue-storage";
import { getWorkflowEngine } from "@/server/singleton";
import { hasWorkflowSkill } from "@/server/skills";
import { agentWork, loadWorkflowRuns, projectRunsWorkflow, workflowForProject } from "@/server/workflow-storage";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/**
 * Where an issue is in its project's workflow: what happens at each status,
 * the project's statuses in board order, the run working on it now, and the
 * runs it has had. `workflow` is null for an issue whose project has none,
 * and `active` says whether the engine is moving it.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  if (!authenticate(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const issue = getIssue((await params).key);
  if (!issue) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const project = getProject(issue.projectId);
  const workflow = workflowForProject(project);
  if (!workflow) return NextResponse.json({ workflow: null });
  const engine = getWorkflowEngine();
  const liveRunId = engine?.liveRun(issue.key)?.id ?? null;
  const asked = engine?.question(issue.key);
  const hasRepo = !!project?.repoPath && existsSync(project.repoPath);
  // The tool calls of every run are not for a status strip; the run's page has them.
  const runs = loadWorkflowRuns(issue.key).map(({ toolsUsed, ...run }) => ({ ...run, toolCount: toolsUsed.length }));
  return NextResponse.json({
    workflow: { enabled: workflow.enabled, statuses: workflow.statuses },
    order: resolveProjectStatuses(project).map((s) => s.name),
    active: projectRunsWorkflow(issue.projectId),
    liveRunId,
    paused: getDefaults().workflowsPaused,
    tellable: engine?.tellable(issue.key) ?? false,
    question: asked ? { requestId: asked.requestId, input: asked.input, at: asked.at } : null,
    attention: issue.attention ?? null,
    // Agents that cannot start because their skill is not in the repo.
    missingSkills: hasRepo
      ? agentWork(workflow)
          .filter((w) => !hasWorkflowSkill(project?.repoPath, w.rule.skill))
          .map((w) => w.workStatus)
      : [],
    runs,
  });
}
