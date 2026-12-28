import { NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import {
  allowedStatusesFor,
  applyIssueUpdate,
  deleteIssue,
  getIssue,
  getProject,
  type IssueUpdateInput,
  saveIssue,
} from "@/server/issue-storage";
import { getWorkflowEngine } from "@/server/singleton";
import { deleteWorkflowRuns, issueWorkflowChange } from "@/server/workflow-storage";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

export function GET(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return params.then(({ key }) => {
    const issue = getIssue(key);
    if (!issue) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ issue });
  });
}

export function PUT(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return params.then(async ({ key }) => {
    const existing = getIssue(key);
    if (!existing) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const { workflow, ...fields } = (await req.json()) as Record<string, unknown>;
    const engine = getWorkflowEngine();
    try {
      // UI actions have no MCP token, so they're attributed as the "user"
      // actor kind (types/index.ts's IssueActor) rather than
      // assistant/job/session. applyIssueUpdate now validates its own patch
      // (status/priority/labels/title/description) and throws on a bad
      // value, so it has to be inside this try too, not just saveIssue —
      // otherwise a bad value would 500 instead of 400.
      const allowed = allowedStatusesFor(getProject(existing.projectId));
      const patch: IssueUpdateInput = fields;
      if (workflow !== undefined) patch.workflow = issueWorkflowChange(existing, workflow);
      if (patch.workflow && patch.workflow.to.id !== existing.workflowId && engine?.liveRun(existing.key)) {
        throw new Error(`An agent is working on ${existing.key}. Stop it before changing the workflow.`);
      }
      const updated = applyIssueUpdate(existing, patch, { kind: "user" }, allowed);
      saveIssue(updated);
      // Its new workflow may have an agent for the status it is already in.
      if (updated.workflowId !== existing.workflowId) engine?.kick();
      return NextResponse.json({ issue: updated });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to save issue" }, { status: 400 });
    }
  });
}

export function DELETE(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return params.then(({ key }) => {
    // Permanent, and only reachable from the UI — the MCP tools have no
    // equivalent on purpose (see deleteIssue). A missing key is a 404 rather
    // than a cheerful ok, so a mistyped key does not read as a deletion.
    // A stage's session still working on the issue has nothing left to work on.
    const engine = getWorkflowEngine();
    if (engine?.liveRun(key)) {
      try {
        engine.stopRun(key);
      } catch {
        // It ended in the meantime, which is the same outcome.
      }
    }
    // Its worktree is read off the issue, so it is cleared before the issue goes.
    engine?.discard(key);
    const deleted = deleteIssue(key);
    if (!deleted) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    deleteWorkflowRuns(key);
    return NextResponse.json({ ok: true });
  });
}
