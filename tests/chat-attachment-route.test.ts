// The route behind the links the socket sends in place of chat pictures.

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { linkAttachments, resetStoredAttachments } from "@/server/attachment-links";

vi.mock("@/server/auth", () => ({
  validateSession: (token: string) => token === "valid",
}));

import { GET } from "@/app/api/attachments/[name]/route";

function get(name: string, token: string | null = "valid") {
  const req = new NextRequest(`http://localhost/api/attachments/${name}`, {
    headers: token ? { cookie: `cockpit_session=${token}` } : {},
  });
  return GET(req, { params: Promise.resolve({ name }) });
}

beforeEach(() => {
  resetStoredAttachments();
});

describe("GET /api/attachments/[name]", () => {
  it("serves a linked picture, to keep for good", async () => {
    const bytes = Buffer.alloc(20_000, 7);
    const [linked] = linkAttachments([
      {
        id: "m1",
        role: "user",
        content: "",
        toolUses: [],
        blocks: [],
        timestamp: 0,
        images: [{ mediaType: "image/png", data: bytes.toString("base64") }],
      },
    ]);
    const name = String(linked.images?.[0].url).split("/").pop() as string;

    const res = await get(name);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Length")).toBe(String(bytes.length));
    expect(res.headers.get("Cache-Control")).toContain("immutable");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  });

  it("asks for a login first", async () => {
    expect((await get(`${"a".repeat(64)}.png`, null)).status).toBe(401);
    expect((await get(`${"a".repeat(64)}.png`, "wrong")).status).toBe(401);
  });

  it("serves nothing outside the store", async () => {
    expect((await get("..%2Fauth.json")).status).toBe(404);
    expect((await get("../auth.json")).status).toBe(404);
    expect((await get(`${"a".repeat(64)}.png`)).status).toBe(404);
  });
});
