// GET /api/filesystem/read?raw=true: an image file as the page loads it.
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { imageFileUrl } from "@/server/image-file";

vi.mock("@/server/auth", () => ({ validateSession: (t: string) => t === "valid" }));

import { GET } from "@/app/api/filesystem/read/route";

let root: string;

function get(url: string, token = "valid") {
  return GET(new NextRequest(`http://localhost${url}`, { headers: { cookie: `cockpit_session=${token}` } }));
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "cockpit-fs-read-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("an image file", () => {
  it("is the browser's to keep at the address made for this version of it", async () => {
    const file = path.join(root, "my shot.png");
    writeFileSync(file, "before");
    const url = imageFileUrl(file, statSync(file).mtimeMs);

    const res = await get(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.text()).toBe("before");

    // Written again: the old address serves what is there, and is not kept.
    writeFileSync(file, "after");
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const again = await get(url);
    expect(again.headers.get("Cache-Control")).toBe("no-cache");
    expect(await again.text()).toBe("after");
    expect((await get(imageFileUrl(file, statSync(file).mtimeMs))).headers.get("Cache-Control")).toContain("immutable");
  });

  it("is asked for again each time when the address names no version", async () => {
    const file = path.join(root, "a.png");
    writeFileSync(file, "x");
    expect((await get(`/api/filesystem/read?path=${encodeURIComponent(file)}&raw=true`)).headers.get("Cache-Control")).toBe("no-cache");
  });

  it("serves images only, to a signed-in user", async () => {
    const file = path.join(root, "notes.txt");
    writeFileSync(file, "x");
    expect((await get(imageFileUrl(file, 0))).status).toBe(400);
    expect((await get(imageFileUrl(file, 0), "wrong")).status).toBe(401);
  });
});
