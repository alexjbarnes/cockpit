// A person attaching a picture or file to an issue from the page. The agent
// path goes through the MCP tool, which names a file already on disk; here the
// bytes arrive in the request, so they are written into the issue's own
// attachment folder and recorded as an ordinary attachment.

import { NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/server/auth";
import { addIssueAttachment, getIssue, saveIssue } from "@/server/issue-storage";
import { storeIssueUpload } from "@/server/issue-uploads";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { key } = await params;
  const existing = getIssue(key);
  if (!existing) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "A file is required" }, { status: 400 });
  }

  let upload: Awaited<ReturnType<typeof storeIssueUpload>>;
  try {
    upload = await storeIssueUpload(key, file, form?.get("inline") === "1");
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not store the file" }, { status: 400 });
  }

  const before = new Set(existing.attachments.map((a) => a.id));
  const updated = addIssueAttachment(existing, upload, { kind: "user" });
  try {
    saveIssue(updated);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to save attachment" }, { status: 400 });
  }

  return NextResponse.json({ issue: updated, attachment: updated.attachments.find((a) => !before.has(a.id)) }, { status: 201 });
}
