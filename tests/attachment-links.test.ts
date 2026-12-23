import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chatAttachmentFile,
  INLINE_MAX_CHARS,
  KEEP_MS,
  linkAttachments,
  pruneChatAttachments,
  resetStoredAttachments,
} from "@/server/attachment-links";
import { getChatAttachmentsRoot } from "@/server/paths";
import type { ChatMessage, ImageAttachment, ToolUse } from "@/types";

/** Base64 of `bytes` bytes, enough to be sent as a link. */
function picture(seed: number, bytes = 20_000): string {
  const buffer = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) buffer[i] = (i * 31 + seed * 7) % 256;
  return buffer.toString("base64");
}

function message(partial: Partial<ChatMessage>): ChatMessage {
  return { id: "m1", role: "user", content: "", toolUses: [], blocks: [], timestamp: 0, ...partial };
}

const LINK = /^\/api\/attachments\/[0-9a-f]{64}\.(png|jpg|gif|webp|pdf)$/;

let dir: string;
let previous: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "cockpit-chat-attachments-"));
  previous = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = dir;
  resetStoredAttachments();
});

afterEach(() => {
  resetStoredAttachments();
  if (previous === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

describe("linkAttachments", () => {
  it("sends a pasted screenshot as a link and stores its bytes once", () => {
    const data = picture(1);
    const [linked] = linkAttachments([message({ images: [{ mediaType: "image/png", data }] })]);
    const image = linked.images?.[0] as ImageAttachment;
    expect(image.url).toMatch(LINK);
    expect(image.data).toBe("");
    expect(image.mediaType).toBe("image/png");

    const name = String(image.url).split("/").pop() as string;
    const found = chatAttachmentFile(name);
    expect(found?.contentType).toBe("image/png");
    expect(readFileSync(found?.file as string)).toEqual(Buffer.from(data, "base64"));
  });

  it("gives the same picture the same link every time", () => {
    const data = picture(2);
    const first = linkAttachments([message({ images: [{ mediaType: "image/jpeg", data }] })]);
    const second = linkAttachments([message({ id: "m2", images: [{ mediaType: "image/jpeg", data }] })]);
    expect(first[0].images?.[0].url).toBe(second[0].images?.[0].url);
    expect(first[0].images?.[0].url).toMatch(/\.jpg$/);
    expect(readdirSync(getChatAttachmentsRoot())).toHaveLength(1);
  });

  it("leaves a small picture inline, where a request would cost more than it saves", () => {
    const data = "a".repeat(INLINE_MAX_CHARS - 1);
    const messages = [message({ images: [{ mediaType: "image/png", data }] })];
    expect(linkAttachments(messages)).toBe(messages);
  });

  it("leaves a picture of a type it would not serve inline", () => {
    const messages = [message({ images: [{ mediaType: "image/svg+xml" as ImageAttachment["mediaType"], data: picture(3) }] })];
    expect(linkAttachments(messages)).toBe(messages);
  });

  it("returns the same array when there is nothing to link", () => {
    const messages = [message({ content: "hello" }), message({ id: "m2", role: "assistant", content: "hi" })];
    expect(linkAttachments(messages)).toBe(messages);
  });

  it("links a document too", () => {
    const [linked] = linkAttachments([message({ documents: [{ mediaType: "application/pdf", data: picture(4), name: "spec.pdf" }] })]);
    expect(linked.documents?.[0]).toMatchObject({ name: "spec.pdf", data: "", url: expect.stringMatching(/\.pdf$/) });
  });

  it("links a picture a tool returned, in its tool uses and its blocks alike", () => {
    const tool: ToolUse = {
      id: "t1",
      name: "Read",
      input: "{}",
      output: "",
      status: "done",
      images: [{ mediaType: "image/png", data: picture(5) }],
    };
    const [linked] = linkAttachments([message({ role: "assistant", toolUses: [tool], blocks: [{ type: "tool_use", toolUse: tool }] })]);
    expect(linked.toolUses[0].images?.[0].url).toMatch(LINK);
    const block = linked.blocks[0];
    expect(block.type === "tool_use" && block.toolUse).toBe(linked.toolUses[0]);
    // The original is untouched: the session keeps the data.
    expect(tool.images?.[0].data).not.toBe("");
  });

  it("links a picture a subagent's tool returned", () => {
    const child: ToolUse = {
      id: "c1",
      name: "Read",
      input: "{}",
      output: "",
      status: "done",
      images: [{ mediaType: "image/webp", data: picture(6) }],
    };
    const parent: ToolUse = { id: "t1", name: "Agent", input: "{}", output: "", status: "done", children: [child] };
    const [linked] = linkAttachments([message({ role: "assistant", toolUses: [parent] })]);
    expect(linked.toolUses[0].children?.[0].images?.[0].url).toMatch(/\.webp$/);
  });

  it("keeps a link it was given", () => {
    const messages = [message({ images: [{ mediaType: "image/png", data: "", url: "/api/attachments/abc.png" }] })];
    expect(linkAttachments(messages)).toBe(messages);
  });

  it("sends the picture inline when it cannot be stored", () => {
    // A file where the folder should be.
    const root = getChatAttachmentsRoot();
    mkdirSync(path.dirname(root), { recursive: true });
    writeFileSync(root, "not a folder");
    const messages = [message({ images: [{ mediaType: "image/png", data: picture(7) }] })];
    expect(linkAttachments(messages)).toBe(messages);
  });

  it("refreshes a picture stored by an earlier run, so it is not pruned while in use", () => {
    const data = picture(8);
    const [first] = linkAttachments([message({ images: [{ mediaType: "image/png", data }] })]);
    const name = String(first.images?.[0].url).split("/").pop() as string;
    const file = path.join(getChatAttachmentsRoot(), name);
    const old = new Date(Date.now() - KEEP_MS - 1000);
    utimesSync(file, old, old);

    resetStoredAttachments(); // a new process
    linkAttachments([message({ images: [{ mediaType: "image/png", data }] })]);
    expect(pruneChatAttachments()).toBe(0);
    expect(existsSync(file)).toBe(true);
  });
});

describe("chatAttachmentFile", () => {
  it("finds only names of the stored shape", () => {
    expect(chatAttachmentFile("../auth.json")).toBeNull();
    expect(chatAttachmentFile(`${"a".repeat(64)}.svg`)).toBeNull();
    expect(chatAttachmentFile(`${"a".repeat(64)}.png`)).toBeNull(); // not stored
  });
});

describe("pruneChatAttachments", () => {
  it("deletes what has not been sent for a month, and crashed writes after an hour", () => {
    const root = getChatAttachmentsRoot();
    mkdirSync(root, { recursive: true });
    const now = Date.now();
    const files = {
      old: `${"1".repeat(64)}.png`,
      fresh: `${"2".repeat(64)}.png`,
      staleTemp: `${"3".repeat(64)}.png.123.tmp`,
      freshTemp: `${"4".repeat(64)}.png.456.tmp`,
    };
    for (const name of Object.values(files)) writeFileSync(path.join(root, name), "x");
    const at = (ms: number) => new Date(now - ms);
    utimesSync(path.join(root, files.old), at(KEEP_MS + 1000), at(KEEP_MS + 1000));
    utimesSync(path.join(root, files.staleTemp), at(2 * 60 * 60 * 1000), at(2 * 60 * 60 * 1000));

    expect(pruneChatAttachments(now)).toBe(2);
    expect(readdirSync(root).sort()).toEqual([files.fresh, files.freshTemp].sort());
  });

  it("does nothing when there is no store yet", () => {
    expect(pruneChatAttachments()).toBe(0);
  });
});
