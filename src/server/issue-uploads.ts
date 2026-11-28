// A person's uploaded file, stored under the issue it belongs to. Shared by
// the Attachments card's route and issue creation, so both accept the same
// types and write to the same place.

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { INLINE_IMAGE_EXTENSIONS } from "@/lib/markdown-images";
import { INLINE_IMAGE_MAX_BYTES } from "./issue-images";
import { getIssueAttachmentsRoot } from "./paths";

/** What a person may attach: pictures a comment can show, plus documents the
 *  serving route already knows how to hand back. No SVG: opened by its address
 *  it would run its scripts on Cockpit's own origin. */
export const ATTACHMENT_EXTENSIONS = new Set([...INLINE_IMAGE_EXTENSIONS, ".pdf", ".txt"]);

export interface UploadedAttachment {
  title: string;
  url: string;
  inline?: boolean;
}

/** Refuse a file the Attachments card cannot take, before anything is written
 *  or, on creation, before an issue key is allocated. */
export function validateIssueUpload(file: File): void {
  const ext = extname(file.name).toLowerCase();
  if (!ATTACHMENT_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported file type "${ext || "none"}": attach ${[...ATTACHMENT_EXTENSIONS].join(", ")}`);
  }
  if (file.size === 0) throw new Error("The file is empty");
  if (file.size > INLINE_IMAGE_MAX_BYTES) throw new Error("Files are limited to 20 MB");
}

/**
 * Validate an uploaded file and write it into the issue's own folder. Returns
 * the attachment input; the caller records it on the issue and saves once.
 * The stored name is a fresh id, so nothing the uploader called the file can
 * steer where it lands; the original name is kept only as the title.
 */
export async function storeIssueUpload(issueKey: string, file: File, inline = false): Promise<UploadedAttachment> {
  validateIssueUpload(file);
  const ext = extname(file.name).toLowerCase();

  const dir = join(getIssueAttachmentsRoot(), issueKey.toUpperCase());
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `${randomUUID()}${ext}`);
  writeFileSync(dest, Buffer.from(await file.arrayBuffer()));
  return { title: file.name, url: dest, ...(inline ? { inline: true } : {}) };
}
