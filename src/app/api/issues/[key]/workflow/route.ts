import { existsSync } from "node:fs";
import { type NextRequest, NextResponse } from "next/server";
import { resolveProjectStatuses } from "@/lib/issue-display";
import { workflowChoices } from "@/lib/workflow-display";
import { validateSession } from "@/server/auth";
import { getDefaults } from "@/server/defaults";
import { getIssue, getProject } from "@/server/issue-storage";
import { getWorkflowEngine } from "@/server/singleton";
import { hasWorkflowSkill } from "@/server/skills";
import { agentWork, issueRunsWorkflow, loadWorkflowRuns, projectWorkflows, workflowPicker } from "@/server/workflow-storage";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/**
 * Where an issue is in its workflow: what happens at each status, the
 * project's statuses in board order, the run working on it now, and the runs
 * it has had. `workflow` is null for an issue that goes through none, and
 * `active` says whether the engine is moving it. `choices` are the workflows
 * it can be given, when its project has more than the main one, and `chosen`
 * the one it has, which `choices` does not list when it has been removed.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  if (!authenticate(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const issue = getIssue((await params).key);
  if (!issue) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const project = getProject(issue.projectId);
  const all = project ? projectWorkflows(project) : [];
  const workflow = workflowPicker(all)(issue);
  const choices = workflowChoices(all.map(({ id, name }) => ({ id: id ?? null, name })));
  const choice =
    choices.length > 1 || issue.workflowId ? { choices, chosen: workflow ? (workflow.id ?? null) : (issue.workflowId ?? null) } : {};
  if (!workflow) return NextResponse.json({ workflow: null, ...choice });
  const engine = getWorkflowEngine();
  const liveRunId = engine?.liveRun(issue.key)?.id ?? null;
  const hasRepo = !!project?.repoPath && existsSync(project.repoPath);
  // The tool calls of every run are not for a status strip; the run's page has them.
  const runs = loadWorkflowRuns(issue.key).map(({ toolsUsed, ...run }) => ({ ...run, toolCount: toolsUsed.length }));
  return NextResponse.json({
    workflow: { enabled: workflow.enabled, statuses: workflow.statuses },
    ...choice,
    order: resolveProjectStatuses(project).map((s) => s.name),
    active: issueRunsWorkflow(issue),
    liveRunId,
    paused: getDefaults().workflowsPaused,
    tellable: engine?.tellable(issue.key) ?? false,
    // What its agent is waiting to be allowed, answered from here.
    approvals: (engine?.approvals(issue.key) ?? []).map((request) => ({
      requestId: request.requestId,
      toolName: request.toolName,
      input: request.toolInput,
      suggestions: request.permissionSuggestions,
      agent: request.agent,
    })),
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
