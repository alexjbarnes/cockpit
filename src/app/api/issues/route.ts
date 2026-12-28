import { rmSync } from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { addIssueAttachments, buildIssue, getProject, type IssueInput, loadIssues, loadProjects, saveIssue } from "@/server/issue-storage";
import { storeIssueUpload, validateIssueUpload } from "@/server/issue-uploads";
import { issueWorkflow } from "@/server/workflow-storage";
import type { IssueStatus } from "@/types";

/** More than this in one create form is a mistake, not an issue. */
const MAX_CREATE_ATTACHMENTS = 10;

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

export function GET(req: NextRequest) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const projectId = req.nextUrl.searchParams.get("project");
  const status = req.nextUrl.searchParams.get("status") as IssueStatus | null;

  // loadIssues is sharded per project (issue-storage.ts), so listing "all
  // issues" means reading every project's shard. A `project` filter skips
  // that and reads just the one shard.
  const issues = projectId ? loadIssues(projectId) : loadProjects().flatMap((p) => loadIssues(p.id));
  const filtered = status ? issues.filter((issue) => issue.status === status) : issues;

  return NextResponse.json({ issues: filtered });
}

/**
 * Create an issue, with pictures or files attached in the same request. The
 * browser sends multipart when it has files; the JSON form stays for every
 * existing caller. Files are validated before buildIssue allocates a key, and
 * removed again if the save fails, so a refused create leaves nothing behind.
 */
export async function POST(req: NextRequest) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let input: IssueInput;
  let files: File[] = [];
  // The id or name of one of the project's workflows. None is the main one.
  let workflow: unknown;
  if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    const form = await req.formData().catch(() => null);
    if (!form) return NextResponse.json({ error: "A form is required" }, { status: 400 });
    const field = (name: string): string | undefined => {
      const value = form.get(name);
      return typeof value === "string" ? value : undefined;
    };
    const priority = field("priority");
    input = {
      projectId: field("projectId") ?? "",
      title: field("title") ?? "",
      ...(field("description") ? { description: field("description") as string } : {}),
      ...(field("status") ? { status: field("status") as string } : {}),
      ...(priority ? { priority: Number(priority) as IssueInput["priority"] } : {}),
    };
    files = [...form.getAll("files"), ...form.getAll("file")].filter((value): value is File => value instanceof File);
    workflow = field("workflow");
  } else {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "projectId and title are required" }, { status: 400 });
    }
    const { workflow: named, ...rest } = body as Record<string, unknown>;
    input = rest as IssueInput;
    workflow = named;
  }

  if (!input.projectId || !input.title) {
    return NextResponse.json({ error: "projectId and title are required" }, { status: 400 });
  }
  if (files.length > MAX_CREATE_ATTACHMENTS) {
    return NextResponse.json({ error: `Attach at most ${MAX_CREATE_ATTACHMENTS} files` }, { status: 400 });
  }
  try {
    for (const file of files) validateIssueUpload(file);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Invalid attachment" }, { status: 400 });
  }

  const written: string[] = [];
  try {
    const project = getProject(input.projectId);
    if (project && workflow) input = { ...input, workflow: issueWorkflow(project, workflow) };
    // Shared with the MCP create_issue tool so the two paths cannot drift
    // (the create_job lesson — see issue-storage.ts). buildIssue takes no
    // `key`, so a caller cannot construct a colliding key even by accident.
    let issue = buildIssue(input, { kind: "user" });
    if (files.length > 0) {
      const uploads = [];
      for (const file of files) {
        const upload = await storeIssueUpload(issue.key, file);
        written.push(upload.url);
        uploads.push(upload);
      }
      issue = addIssueAttachments(issue, uploads, { kind: "user" });
    }
    saveIssue(issue);
    return NextResponse.json({ issue }, { status: 201 });
  } catch (err) {
    for (const url of written) rmSync(url, { force: true });
    // buildIssue throws "Unknown project" for a bad projectId before an
    // Issue is even constructed; saveIssue can also throw on a key collision.
    // Either way: a usable message, not a bare 500.
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to create issue" }, { status: 400 });
  }
}
