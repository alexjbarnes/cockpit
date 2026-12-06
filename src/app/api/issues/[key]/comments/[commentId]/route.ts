import { NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { answerIssueQuestions, getIssue, saveIssue } from "@/server/issue-storage";
import { getWorkflowEngine } from "@/server/singleton";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/**
 * Save a person's answers to a question comment. UI-only: the cockpit MCP
 * server has no way to answer, because answering is the reader's job. The
 * answers live on the comment, so an agent sees them with get_issue.
 */
export function PUT(req: NextRequest, { params }: { params: Promise<{ key: string; commentId: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return params.then(async ({ key, commentId }) => {
    const existing = getIssue(key);
    if (!existing) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const comment = existing.comments.find((c) => c.id === commentId);
    if (!comment) {
      return NextResponse.json({ error: "Comment not found" }, { status: 404 });
    }
    if (!comment.questions?.length) {
      return NextResponse.json({ error: "Comment has no questions" }, { status: 400 });
    }
    if (comment.answers) {
      return NextResponse.json({ error: "These questions have already been answered" }, { status: 409 });
    }

    const body = await req.json().catch(() => ({}));
    const answers = body?.answers;
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
      return NextResponse.json({ error: "answers is required" }, { status: 400 });
    }

    // UI actions have no MCP token, so they're attributed as the "user"
    // actor kind (types/index.ts's IssueActor).
    let updated: ReturnType<typeof answerIssueQuestions>;
    try {
      updated = answerIssueQuestions(existing, commentId, answers as Record<string, unknown>, { kind: "user" });
      saveIssue(updated);
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to save answers" }, { status: 400 });
    }

    // A workflow run that stopped on these questions is held out of the
    // queue. Saving the last answer releases it; the engine starts the stage
    // again when a slot is free. No engine means the workflow is off, and the
    // issue simply keeps its answers.
    const engine = getWorkflowEngine();
    const issue = engine?.answersReceived(updated.key) ?? updated;
    return NextResponse.json({ issue });
  });
}
