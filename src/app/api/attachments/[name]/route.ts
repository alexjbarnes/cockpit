import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
import { type NextRequest, NextResponse } from "next/server";
import { chatAttachmentFile } from "@/server/attachment-links";
import { validateSession } from "@/server/auth";

function authenticate(req: NextRequest): boolean {
  const token = req.cookies.get("cockpit_session")?.value || req.headers.get("authorization")?.replace("Bearer ", "");
  return !!token && validateSession(token);
}

/**
 * Serve a picture or document from a chat, which the socket sent as a link
 * (src/server/attachment-links.ts). The name is the content's hash, so the
 * bytes behind a name never change and the browser may keep them for good.
 * Only names of that exact shape, inside the store, are served.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  if (!authenticate(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { name } = await params;
  const found = chatAttachmentFile(name);
  if (!found) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let size: number;
  try {
    size = statSync(found.file).size;
  } catch {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const stream = Readable.toWeb(createReadStream(found.file)) as ReadableStream;
  return new NextResponse(stream, {
    headers: {
      "Content-Type": found.contentType,
      "Content-Length": String(size),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=31536000, immutable",
    },
  });
}
