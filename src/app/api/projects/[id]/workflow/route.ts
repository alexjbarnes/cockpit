import { type NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { getProject } from "@/server/issue-storage";
import { getWorkflowEngine } from "@/server/singleton";
import {
  addProjectWorkflow,
  addReusableWorkflow,
  deleteWorkflow,
  projectWorkflows,
  setProjectWorkflow,
  type WorkflowInput,
} from "@/server/workflow-storage";
import { workflowView } from "@/server/workflow-view";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

type Params = { params: Promise<{ id: string }> };

/** Which of the project's workflows a request is about: `?workflow=<id>`, or
 *  the main one without it. */
function wanted(req: NextRequest): string | undefined {
  return new URL(req.url).searchParams.get("workflow") || undefined;
}

/** Only the fields a workflow has, so nothing else a caller sends is stored. */
function inputOf(body: Record<string, unknown>): WorkflowInput {
  return {
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}),
    ...(body.maxParallel !== undefined ? { maxParallel: body.maxParallel as number } : {}),
    ...(body.statuses !== undefined ? { statuses: body.statuses } : {}),
    ...(body.replace === true ? { replace: true } : {}),
  };
}

function refused(err: unknown, fallback: string) {
  return NextResponse.json({ error: err instanceof Error ? err.message : fallback }, { status: 400 });
}

/** A project's workflow with what is needed to edit it: its statuses in board
 *  order, the skills in its repo, and what stops an agent starting. */
export async function GET(req: NextRequest, { params }: Params) {
  if (!authenticate(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const project = getProject((await params).id);
  const id = wanted(req);
  if (!project || (id && !projectWorkflows(project).some((w) => w.id === id))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json(workflowView(project, id));
}

/** Give the project another workflow: a new one of its own under `name`, or the
 *  reusable one `reusable` names. Its first becomes its main one. */
export async function POST(req: NextRequest, { params }: Params) {
  if (!authenticate(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const project = getProject((await params).id);
  if (!project) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "A name or a reusable workflow is required" }, { status: 400 });
  try {
    let id: string | undefined;
    if (typeof body.reusable === "string") {
      const next = addReusableWorkflow(project, body.reusable);
      if (next.reusableWorkflowId !== body.reusable) id = body.reusable;
    } else {
      id = addProjectWorkflow(project, inputOf(body)).workflow.id;
    }
    getWorkflowEngine()?.kick();
    return NextResponse.json(workflowView(getProject(project.id) ?? project, id), { status: 201 });
  } catch (err) {
    return refused(err, "Could not add the workflow");
  }
}

/** Change the workflow, or create the main one. `statuses` merges by name
 *  unless `replace` is true, when it is the whole workflow. */
export async function PUT(req: NextRequest, { params }: Params) {
  if (!authenticate(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const project = getProject((await params).id);
  if (!project) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "A workflow is required" }, { status: 400 });
  const id = wanted(req);
  try {
    const saved = setProjectWorkflow(project, inputOf(body), id);
    // Issues may now be waiting for an agent.
    getWorkflowEngine()?.kick();
    return NextResponse.json({ ...workflowView(getProject(project.id) ?? project, id), addedStatuses: saved.added });
  } catch (err) {
    return refused(err, "Could not save the workflow");
  }
}

/** Remove the workflow: its runs are stopped and nothing of it stays held. A
 *  reusable one beside the main one is only taken off the project. As the main
 *  one it is refused here, since the project has to say what it uses instead. */
export async function DELETE(req: NextRequest, { params }: Params) {
  if (!authenticate(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const project = getProject((await params).id);
  if (!project) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const id = wanted(req);
  const current = projectWorkflows(project).find((w) => w.id === id);
  if (id && !current) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!id && current?.reusableId) {
    return NextResponse.json(
      { error: `${project.name} uses the reusable workflow "${current.name}". Stop using it first, in Settings, Workflows.` },
      { status: 400 },
    );
  }
  getWorkflowEngine()?.forget(project.id, id);
  deleteWorkflow(project.id, id);
  return NextResponse.json({ ok: true });
}
