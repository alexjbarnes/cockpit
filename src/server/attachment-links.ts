// Pictures and documents in a chat reach the page by link.
//
// A pasted screenshot is hundreds of KB of base64, and the history and every
// transcript update carried each one inline: a session with a dozen of them
// sent over 3 MB each time it was opened, more than a slow link could download
// before the page gave up on the socket (GitHub #97). The socket now carries a
// link. The bytes are written once, named by their hash, under
// getChatAttachmentsRoot(), and /api/attachments/<name> serves them with a long
// cache life, so a browser fetches each picture once, and only when it shows.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatMessage, ContentBlock, ToolUse } from "@/types";
import { getChatAttachmentsRoot } from "./paths";

const EXTENSION_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

/** The content type a stored attachment is served with, by its extension. */
export const TYPE_BY_EXTENSION: Record<string, string> = Object.fromEntries(
  Object.entries(EXTENSION_BY_TYPE).map(([type, extension]) => [extension, type]),
);

/** A stored attachment's file name: its hash and extension, nothing else. */
export const ATTACHMENT_NAME = /^[0-9a-f]{64}\.(png|jpg|gif|webp|pdf)$/;

/** Base64 shorter than this stays inline: a link costs the page a request. */
export const INLINE_MAX_CHARS = 16 * 1024;

/** A stored attachment that has not been sent for this long is deleted. */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** Names this process has written or refreshed, so each costs one disk write
 *  per process however often it is sent. */
const stored = new Set<string>();

type Attachment = { mediaType: string; data: string; url?: string };

/** The link for one attachment, storing it first, or null to send it inline:
 *  too small to be worth a request, a type that is never served, or a store
 *  that cannot be written. */
function link(mediaType: string, data: string): string | null {
  const extension = EXTENSION_BY_TYPE[mediaType];
  if (!extension || typeof data !== "string" || data.length < INLINE_MAX_CHARS) return null;
  const name = `${createHash("sha256").update(data).digest("hex")}.${extension}`;
  if (!stored.has(name)) {
    try {
      const root = getChatAttachmentsRoot();
      const file = path.join(root, name);
      if (existsSync(file)) {
        // Sent again after a restart: keep it from being pruned.
        const now = new Date();
        utimesSync(file, now, now);
      } else {
        mkdirSync(root, { recursive: true });
        const temp = `${file}.${process.pid}.tmp`;
        writeFileSync(temp, Buffer.from(data, "base64"));
        renameSync(temp, file);
      }
      stored.add(name);
    } catch {
      return null;
    }
  }
  return `/api/attachments/${name}`;
}

function linkList<T extends Attachment>(list: T[] | undefined): T[] | undefined {
  if (!list?.length) return list;
  let changed = false;
  const out = list.map((item) => {
    if (item.url) return item;
    const url = link(item.mediaType, item.data);
    if (!url) return item;
    changed = true;
    return { ...item, data: "", url };
  });
  return changed ? out : list;
}

/** One tool use, linked once even when the message's blocks and its toolUses
 *  both hold it. */
function linkTool(tool: ToolUse, done: Map<ToolUse, ToolUse>): ToolUse {
  const seen = done.get(tool);
  if (seen) return seen;
  const images = linkList(tool.images);
  const children = linkTools(tool.children, done);
  const linked = images === tool.images && children === tool.children ? tool : { ...tool, images, children };
  done.set(tool, linked);
  return linked;
}

function linkTools(list: ToolUse[] | undefined, done: Map<ToolUse, ToolUse>): ToolUse[] | undefined {
  if (!list?.length) return list;
  let changed = false;
  const out = list.map((tool) => {
    const linked = linkTool(tool, done);
    if (linked !== tool) changed = true;
    return linked;
  });
  return changed ? out : list;
}

function linkBlocks(blocks: ContentBlock[] | undefined, done: Map<ToolUse, ToolUse>): ContentBlock[] | undefined {
  if (!blocks?.length) return blocks;
  let changed = false;
  const out = blocks.map((block) => {
    if (block.type !== "tool_use") return block;
    const toolUse = linkTool(block.toolUse, done);
    if (toolUse === block.toolUse) return block;
    changed = true;
    return { ...block, toolUse };
  });
  return changed ? out : blocks;
}

/**
 * `messages` with every large picture and document, on a message or returned
 * by a tool, replaced by a link. Copies only what changes, and returns
 * `messages` itself when nothing does.
 */
export function linkAttachments(messages: ChatMessage[]): ChatMessage[] {
  const done = new Map<ToolUse, ToolUse>();
  let changed = false;
  const out = messages.map((message) => {
    const images = linkList(message.images);
    const documents = linkList(message.documents);
    const toolUses = linkTools(message.toolUses, done);
    const blocks = linkBlocks(message.blocks, done);
    if (images === message.images && documents === message.documents && toolUses === message.toolUses && blocks === message.blocks) {
      return message;
    }
    changed = true;
    return { ...message, images, documents, toolUses: toolUses ?? [], blocks: blocks ?? [] };
  });
  return changed ? out : messages;
}

/** The stored attachment named `name`, or null when there is none. */
export function chatAttachmentFile(name: string): { file: string; contentType: string } | null {
  if (!ATTACHMENT_NAME.test(name)) return null;
  const file = path.join(getChatAttachmentsRoot(), name);
  if (!existsSync(file)) return null;
  const contentType = TYPE_BY_EXTENSION[name.slice(name.lastIndexOf(".") + 1)];
  return contentType ? { file, contentType } : null;
}

/** Delete stored attachments not sent for KEEP_MS, and temp files a crash
 *  left behind over an hour ago. Returns how many went. Run at startup. */
export function pruneChatAttachments(now = Date.now()): number {
  const root = getChatAttachmentsRoot();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const file = path.join(root, name);
    try {
      const keep = name.endsWith(".tmp") ? 60 * 60 * 1000 : KEEP_MS;
      if (now - statSync(file).mtimeMs < keep) continue;
      unlinkSync(file);
      stored.delete(name);
      removed++;
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return removed;
}

/** For tests: forget what this process has stored. */
export function resetStoredAttachments(): void {
  stored.clear();
}
